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

/** Screenshot + confirm-question options. Confirm needs BOTH the token key and the U2 timeout. */
export function checkOptions(env: Env): CheckOptions {
  const key = env.CHECK_TOKEN_KEY ? decodeTokenKey(env.CHECK_TOKEN_KEY) : null;
  return {
    visionProviders: visionProviders(env),
    confirm: key && env.OCR_CONFIRM_TIMEOUT_SECONDS ? { key, ttlSeconds: env.OCR_CONFIRM_TIMEOUT_SECONDS } : undefined,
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
    log: (e) => console.log(JSON.stringify(e)),
  };
}

export function whatsappDeps(env: Env): WhatsAppWebhookDeps | null {
  const core = coreDeps(env);
  if (!core || !env.WHATSAPP_ACCESS_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID || !env.WHATSAPP_APP_SECRET || !env.WHATSAPP_VERIFY_TOKEN) return null;
  const client = new WhatsAppClient({ accessToken: env.WHATSAPP_ACCESS_TOKEN, phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID, graphVersion: env.WHATSAPP_GRAPH_VERSION });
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
