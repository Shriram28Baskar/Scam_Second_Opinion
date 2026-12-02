// Server-side wiring of pipeline dependencies from validated env.
import { getEnv, supabaseServerKey, type Env } from "../env";
import { GeminiProvider } from "../llm/gemini";
import type { LlmProvider } from "../llm/provider";
import type { AnalyzeDeps } from "../pipeline";
import { EMPTY_REGISTRY_STORE, type RegistryStore } from "../pipeline/checks/registry";
import { safeHop } from "../security/ssrf";
import { decodeTokenKey } from "../security/checkToken";
import type { CheckOptions } from "./checkHandler";
import { createHmac } from "node:crypto";
import type { CoreDeps } from "../channels/core";
import { MemoryChannelStore } from "../channels/memoryStore";
import { SupabaseChannelStore } from "../channels/supabaseStore";
import { TelegramClient } from "../channels/telegram";
import type { ChannelId, ChannelStore } from "../channels/types";
import { WhatsAppClient } from "../channels/whatsapp";
import { SupabaseRegistryStore } from "./registryStore";
import type { TelegramWebhookDeps, WhatsAppWebhookDeps } from "./webhooks";
import { createServerSupabase } from "./supabase";
import { sttEngines, ttsEngine, voiceRepliesMode } from "../voice/config";
import { transcribeAudio } from "../voice/stt";
import { parseTemplateLangs } from "../env";
import { decodeKey } from "../guardian/crypto";
import { GuardianService, type Messenger } from "../guardian/service";
import { MemoryGuardianStore, RpcGuardianStore, type GuardianStore } from "../guardian/store";
import { createDurableRateLimiter, memoryRateLimiter, type RateLimiter, type RpcFn } from "./rateLimit";
import { createCheckRecorder, type CheckRecorder } from "./checkRecords";
import { createRetention, type RetentionRun } from "./retention";

export { sttEngines, ttsEngine, voiceRepliesMode };

/** Primary model, then a distinct fallback model (§4.1). Model ids come from env only. */
export function llmProviders(env: Env): LlmProvider[] {
  if (!env.GEMINI_API_KEY || !env.GEMINI_MODEL_FAST) return [];
  const ids = [env.GEMINI_MODEL_FAST, env.GEMINI_MODEL_FALLBACK].filter((m, i, a): m is string => !!m && a.indexOf(m) === i);
  return ids.map((id) => new GeminiProvider(env.GEMINI_API_KEY as string, id));
}

/** Vision model first (or the fast model), then the fallback. */
export function visionProviders(env: Env): LlmProvider[] {
  if (!env.GEMINI_API_KEY) return [];
  const first = env.GEMINI_MODEL_VISION ?? env.GEMINI_MODEL_FAST;
  if (!first) return [];
  const ids = [first, env.GEMINI_MODEL_FALLBACK].filter((m, i, a): m is string => !!m && a.indexOf(m) === i);
  return ids.map((id) => new GeminiProvider(env.GEMINI_API_KEY as string, id));
}

/** PostgREST RPC on the server's Supabase client, or null without Supabase. */
function supabaseRpc(env: Env): RpcFn | null {
  const key = supabaseServerKey(env);
  if (!env.SUPABASE_URL || !key) return null;
  const db = createServerSupabase(env.SUPABASE_URL, key);
  return async (fn, args) => {
    const { data, error } = await db.rpc(fn, args);
    return { data, error };
  };
}

let recorderSingleton: CheckRecorder | null | undefined;
/** G2: redacted check records (migration 0005). Needs Supabase and USER_ID_HMAC_KEY (case keys are keyed hashes). */
export function checkRecorder(env: Env): CheckRecorder | null {
  if (recorderSingleton !== undefined) return recorderSingleton;
  const rpc = supabaseRpc(env);
  const hmacKey = decodeKey(env.USER_ID_HMAC_KEY);
  recorderSingleton = rpc && hmacKey ? createCheckRecorder(rpc, hmacKey, env.DATA_RETENTION_DAYS, { log: (e) => console.log(JSON.stringify(e)) }) : null;
  return recorderSingleton;
}

let retentionSingleton: RetentionRun | null | undefined;
/** G2: the §11 retention job, run from the tick endpoint at most hourly. Needs Supabase. */
export function retentionJob(env: Env): RetentionRun | null {
  if (retentionSingleton !== undefined) return retentionSingleton;
  const rpc = supabaseRpc(env);
  retentionSingleton = rpc ? createRetention(rpc, env.DATA_RETENTION_DAYS, { log: (e) => console.log(JSON.stringify(e)) }) : null;
  return retentionSingleton;
}

let rateLimiterSingleton: RateLimiter | undefined;
/**
 * G1: Postgres-backed limiter (rate_limit_hit, migration 0001) when Supabase and USER_ID_HMAC_KEY are set,
 * so the budget holds across serverless instances; otherwise (or on any store error) per-instance memory.
 */
export function rateLimiter(env: Env): RateLimiter {
  if (rateLimiterSingleton) return rateLimiterSingleton;
  const key = supabaseServerKey(env);
  const hmacKey = decodeKey(env.USER_ID_HMAC_KEY);
  if (!env.SUPABASE_URL || !key || !hmacKey) return (rateLimiterSingleton = memoryRateLimiter);
  const db = createServerSupabase(env.SUPABASE_URL, key);
  rateLimiterSingleton = createDurableRateLimiter(
    async (fn, args) => {
      const { data, error } = await db.rpc(fn, args);
      return { data, error };
    },
    hmacKey,
    { log: (e) => console.log(JSON.stringify(e)) },
  );
  return rateLimiterSingleton;
}

/** Screenshot + confirm-question options. Confirm needs BOTH the token key and the U2 timeout. */
export function checkOptions(env: Env): CheckOptions {
  const key = env.CHECK_TOKEN_KEY ? decodeTokenKey(env.CHECK_TOKEN_KEY) : null;
  return {
    visionProviders: visionProviders(env),
    confirm: key && env.OCR_CONFIRM_TIMEOUT_SECONDS ? { key, ttlSeconds: env.OCR_CONFIRM_TIMEOUT_SECONDS } : undefined,
    rateLimiter: rateLimiter(env),
    recorder: checkRecorder(env) ?? undefined,
  };
}

/** Keyed hash of a chat user id. Never a plain hash: ids are low-entropy and enumerable. */
export function userKeyFn(env: Env): ((channel: ChannelId, userId: string) => string) | null {
  if (!env.USER_ID_HMAC_KEY) return null;
  const key = Buffer.from(env.USER_ID_HMAC_KEY, "base64");
  return (channel, userId) => createHmac("sha256", key).update(`user:${channel}:${userId}`).digest("hex");
}

let channelStoreSingleton: ChannelStore | undefined;
/** Supabase when configured (needs migrations 0001 + 0003); otherwise per-instance memory. */
export function channelStore(env: Env): ChannelStore {
  const key = supabaseServerKey(env);
  channelStoreSingleton ??= env.SUPABASE_URL && key ? new SupabaseChannelStore(createServerSupabase(env.SUPABASE_URL, key)) : new MemoryChannelStore();
  return channelStoreSingleton;
}

function whatsappClient(env: Env): WhatsAppClient | null {
  if (!env.WHATSAPP_ACCESS_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID) return null;
  return new WhatsAppClient({ accessToken: env.WHATSAPP_ACCESS_TOKEN, phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID, graphVersion: env.WHATSAPP_GRAPH_VERSION });
}

let guardianStoreSingleton: GuardianStore | undefined;
/** Supabase (migration 0004) when configured; otherwise per-instance memory, for development only. */
export function guardianStore(env: Env): GuardianStore {
  const key = supabaseServerKey(env);
  if (!guardianStoreSingleton) {
    if (env.SUPABASE_URL && key) {
      const db = createServerSupabase(env.SUPABASE_URL, key);
      guardianStoreSingleton = new RpcGuardianStore(async (fn, args) => {
        const { data, error } = await db.rpc(fn, args);
        return { data, error };
      });
    } else guardianStoreSingleton = new MemoryGuardianStore();
  }
  return guardianStoreSingleton;
}

let guardianSingleton: GuardianService | null | undefined;
/** The guardian loop: needs USER_ID_HMAC_KEY (invite hashing) and ADDRESS_ENC_KEY (stored addresses). */
export function guardianService(env: Env): GuardianService | null {
  if (guardianSingleton !== undefined) return guardianSingleton;
  const addressKey = decodeKey(env.ADDRESS_ENC_KEY);
  const hmacKey = decodeKey(env.USER_ID_HMAC_KEY);
  if (!addressKey || !hmacKey) return (guardianSingleton = null);
  const messengers: Partial<Record<ChannelId, Messenger>> = {};
  const wa = whatsappClient(env);
  if (wa) messengers.whatsapp = { send: (to, out) => wa.send(to, out), sendTemplate: (to, tpl) => wa.sendTemplate(to, tpl) };
  const tg = env.TELEGRAM_BOT_TOKEN ? new TelegramClient(env.TELEGRAM_BOT_TOKEN) : null;
  if (tg) messengers.telegram = { send: (to, out) => tg.send(to.value, out) };
  const langs = env.WHATSAPP_ALERT_TEMPLATE_LANGS ? parseTemplateLangs(env.WHATSAPP_ALERT_TEMPLATE_LANGS) : null;
  guardianSingleton = new GuardianService({
    store: guardianStore(env),
    addressKey,
    hmacKey,
    messengers,
    template: env.WHATSAPP_ALERT_TEMPLATE ? { name: env.WHATSAPP_ALERT_TEMPLATE, languageCodes: langs ?? { en: "en", hi: "hi", ta: "ta" } } : undefined,
    links: { whatsappNumber: env.WHATSAPP_BUSINESS_NUMBER, telegramBot: env.TELEGRAM_BOT_USERNAME },
    realertMs: env.GUARDIAN_REALERT_MINUTES * 60_000,
    inviteTtlMs: env.GUARDIAN_INVITE_HOURS * 3600_000,
    maxGuardians: env.GUARDIAN_MAX,
    log: (e) => console.log(JSON.stringify(e)),
  });
  return guardianSingleton;
}

function coreDeps(env: Env): Omit<CoreDeps, "fetchMedia"> | null {
  const userKey = userKeyFn(env);
  if (!userKey) return null;
  const opts = checkOptions(env);
  const engines = sttEngines(env);
  const tts = ttsEngine(env);
  return {
    analyze: serverDeps(),
    store: channelStore(env),
    userKey,
    vision: opts.visionProviders ?? [],
    stt: engines.length ? (bytes, o) => transcribeAudio(bytes, o, engines) : undefined,
    tts: tts ? (script, lang) => tts.synthesize(script, lang) : undefined,
    voiceReplies: voiceRepliesMode(env),
    confirm: opts.confirm,
    limitPerHour: env.CHANNEL_RATE_LIMIT_PER_HOUR,
    rateLimiter: rateLimiter(env),
    recorder: checkRecorder(env) ?? undefined,
    log: (e) => console.log(JSON.stringify(e)),
    guardian: guardianService(env) ?? undefined,
  };
}

export function whatsappDeps(env: Env): WhatsAppWebhookDeps | null {
  const core = coreDeps(env);
  if (!core || !env.WHATSAPP_ACCESS_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID || !env.WHATSAPP_APP_SECRET || !env.WHATSAPP_VERIFY_TOKEN) return null;
  const client = whatsappClient(env) as WhatsAppClient;
  return { appSecret: env.WHATSAPP_APP_SECRET, verifyToken: env.WHATSAPP_VERIFY_TOKEN, client, core };
}

export function telegramDeps(env: Env): TelegramWebhookDeps | null {
  const core = coreDeps(env);
  if (!core || !env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) return null;
  return { secret: env.TELEGRAM_WEBHOOK_SECRET, client: new TelegramClient(env.TELEGRAM_BOT_TOKEN), core };
}

let registrySingleton: RegistryStore | undefined;

/**
 * Supabase-backed registry when configured; otherwise every registry check is
 * ERROR (NO_ACTIVE_SNAPSHOT): an honest "couldn't check", never a guess.
 */
export function registryStore(env: Env): RegistryStore {
  const key = supabaseServerKey(env);
  if (!env.SUPABASE_URL || !key) return EMPTY_REGISTRY_STORE;
  registrySingleton ??= new SupabaseRegistryStore(createServerSupabase(env.SUPABASE_URL, key));
  return registrySingleton;
}

export function serverDeps(): AnalyzeDeps {
  const env = getEnv();
  return {
    providers: llmProviders(env),
    registry: registryStore(env),
    fetch: (input, init) => fetch(input, init),
    hop: safeHop,
    safeBrowsingKey: env.SAFE_BROWSING_API_KEY,
  };
}
