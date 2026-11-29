// Server-side environment validation (Zod). Secrets are read only on the
// server and never logged or sent to the client. Optional integrations are
// reported as "not configured" rather than crashing the checker: a missing
// key makes the matching check ERROR, so coverage is incomplete and the verdict
// can only go UP (never a false "no warning signs").

import { z } from "zod";
import { parseSpeakerSpec } from "./voice/speakers";

const optionalSecret = z
  .string()
  .trim()
  .min(1)
  .optional()
  .or(z.literal("").transform(() => undefined));

/** Provider model ids from env (spec §4.1): letters, digits and : . _ / - only. */
const modelId = optionalSecret.refine((v) => v === undefined || /^[A-Za-z0-9:._/-]{1,100}$/.test(v), "not a model id");

const EnvSchema = z.object({
  GEMINI_API_KEY: optionalSecret,
  /** Model id from env only (spec §4.1: never hardcode model ids). */
  GEMINI_MODEL_FAST: optionalSecret,
  /** Second model id tried when the first fails (provider fallback, §4.1). */
  GEMINI_MODEL_FALLBACK: optionalSecret,
  /** Model id for screenshots; falls back to GEMINI_MODEL_FAST. */
  GEMINI_MODEL_VISION: optionalSecret,
  /** Model id for the voice-note fallback (Gemini audio, plan §A8), e.g. a transcribe model. */
  GEMINI_MODEL_STT: modelId,
  // Sarvam (§4.1 STT/TTS). Server-only key, sent as the api-subscription-key header.
  SARVAM_API_KEY: optionalSecret,
  /** Saaras model id for voice notes under 30 s (e.g. saaras:v4). STT is off without it. */
  SARVAM_STT_MODEL: modelId,
  /** Bulbul model id for voice replies (e.g. bulbul:v4-flash). */
  SARVAM_TTS_MODEL: modelId,
  /** One speaker id, or "en:<id>,hi:<id>,ta:<id>". A language without a speaker gets text only. */
  SARVAM_TTS_SPEAKER: optionalSecret.refine((v) => v === undefined || parseSpeakerSpec(v) !== null, "one speaker id, or en:<id>,hi:<id>,ta:<id>"),
  /** Voice replies: unset/0 off; 1 = reply in voice to voice notes (§7.3); all = every verdict (§13 beat 2). */
  VOICE_REPLIES: z.enum(["0", "1", "all"]).optional().or(z.literal("").transform(() => undefined)),
  /** AES-256-GCM key for confirm-question tokens: at least 32 random bytes, base64. */
  CHECK_TOKEN_KEY: optionalSecret.refine((v) => v === undefined || Buffer.from(v, "base64").length >= 32, "must decode to >= 32 bytes"),
  /** U2 (§6.3a.4): required for the confirm question, no default. Unset → never ask. */
  OCR_CONFIRM_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(3600).optional().or(z.literal("").transform(() => undefined)),
  SAFE_BROWSING_API_KEY: optionalSecret,
  SUPABASE_URL: z
    .string()
    .url()
    .refine((u) => u.startsWith("https://"), "https only")
    .optional()
    .or(z.literal("").transform(() => undefined)),
  /** Server-only secret key (sb_secret_...). Legacy service_role JWT keys stop working at the end of 2026. */
  SUPABASE_SECRET_KEY: optionalSecret,
  /** Deprecated name, accepted as a fallback for SUPABASE_SECRET_KEY. */
  SUPABASE_SERVICE_ROLE_KEY: optionalSecret,
  CHECK_RATE_LIMIT_PER_HOUR: z.coerce.number().int().positive().max(10_000).default(30),
  CHANNEL_RATE_LIMIT_PER_HOUR: z.coerce.number().int().positive().max(10_000).default(30),
  /** HMAC key for chat user ids (WhatsApp BSUID / Telegram chat id): ≥ 32 random bytes, base64. Channels are off without it. */
  USER_ID_HMAC_KEY: optionalSecret.refine((v) => v === undefined || Buffer.from(v, "base64").length >= 32, "must decode to >= 32 bytes"),
  // WhatsApp Cloud API (§5). All four are needed to enable the webhook.
  WHATSAPP_ACCESS_TOKEN: optionalSecret,
  WHATSAPP_PHONE_NUMBER_ID: optionalSecret.refine((v) => v === undefined || /^\d{5,32}$/.test(v), "digits only"),
  WHATSAPP_APP_SECRET: optionalSecret,
  WHATSAPP_VERIFY_TOKEN: optionalSecret.refine((v) => v === undefined || v.length >= 16, "use at least 16 characters"),
  /** Graph API version; Meta's docs used v27.0 on 2026-11-28. */
  WHATSAPP_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/).default("v27.0"),
  // Telegram mirror (P1). secret_token: 1-256 chars of A-Z a-z 0-9 _ - (Bot API); we require ≥ 24.
  TELEGRAM_BOT_TOKEN: optionalSecret,
  TELEGRAM_WEBHOOK_SECRET: optionalSecret.refine((v) => v === undefined || /^[A-Za-z0-9_-]{24,256}$/.test(v), "24-256 chars of A-Z a-z 0-9 _ -"),
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | undefined;

/** Parse an environment object. Errors name the variables only, never their values. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((i) => i.path.join(".")))].join(", ");
    throw new Error(`Invalid environment configuration: ${names}`);
  }
  return parsed.data;
}

export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}

/** The server-only Supabase key: the new secret key, else the legacy service_role key. */
export function supabaseServerKey(env: Env = getEnv()): string | undefined {
  return env.SUPABASE_SECRET_KEY ?? env.SUPABASE_SERVICE_ROLE_KEY;
}

/** Which integrations are configured (booleans only; safe to expose). */
export function integrationStatus(env: Env = getEnv()) {
  return {
    llm: !!(env.GEMINI_API_KEY && env.GEMINI_MODEL_FAST),
    vision: !!(env.GEMINI_API_KEY && (env.GEMINI_MODEL_VISION ?? env.GEMINI_MODEL_FAST)),
    stt: !!((env.SARVAM_API_KEY && env.SARVAM_STT_MODEL) || (env.GEMINI_API_KEY && env.GEMINI_MODEL_STT)),
    sttFallback: !!(env.SARVAM_API_KEY && env.SARVAM_STT_MODEL && env.GEMINI_API_KEY && env.GEMINI_MODEL_STT),
    voiceReplies: !!((env.VOICE_REPLIES === "1" || env.VOICE_REPLIES === "all") && env.SARVAM_API_KEY && env.SARVAM_TTS_MODEL && env.SARVAM_TTS_SPEAKER),
    confirmQuestion: !!(env.CHECK_TOKEN_KEY && env.OCR_CONFIRM_TIMEOUT_SECONDS),
    safeBrowsing: !!env.SAFE_BROWSING_API_KEY,
    registries: !!(env.SUPABASE_URL && supabaseServerKey(env)),
    whatsapp: !!(env.USER_ID_HMAC_KEY && env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_APP_SECRET && env.WHATSAPP_VERIFY_TOKEN),
    telegram: !!(env.USER_ID_HMAC_KEY && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_WEBHOOK_SECRET),
  };
}
