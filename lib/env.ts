// Server-side environment validation (Zod). Secrets are read only on the
// server and never logged or sent to the client. Optional integrations are
// reported as "not configured" rather than crashing the checker: a missing
// key makes the matching check ERROR, so coverage is incomplete and the verdict
// can only go UP (never a false "no warning signs").

import { z } from "zod";
import { parseSpeakerSpec } from "./voice/speakers";

/** Bot API token shape; shared with TelegramClient so the two checks cannot drift apart. */
export const TELEGRAM_BOT_TOKEN_FORMAT = /^\d{5,16}:[A-Za-z0-9_-]{20,64}$/;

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
  /** Embedding model for scam-script similarity (§6.3), e.g. gemini-embedding-2. The check is off without it. */
  GEMINI_EMBED_MODEL: modelId,
  /** Where script similarity runs: the committed compiled library in memory (default) or the 0006 match_scripts RPC. */
  SCRIPT_MATCHER: z.preprocess((v) => (v === "" ? undefined : v), z.enum(["memory", "supabase"]).default("memory")),
  /**
   * Script similarity in production replies: off by default. Its bounds (0.92/0.88, U12) were set from the eval
   * tune partition with benign labels not yet reviewed, so it stays off until the owner re-measures them with
   * confirmed labels and turns it on (owner decision 2026-12-15). `npm run eval` always runs it.
   */
  SCRIPT_SIMILARITY: z.preprocess((v) => (v === "" ? undefined : v), z.enum(["on", "off"]).default("off")),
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
  /** Same format check as TelegramClient: a token the client would refuse is rejected here, where it can be isolated. */
  TELEGRAM_BOT_TOKEN: optionalSecret.refine((v) => v === undefined || TELEGRAM_BOT_TOKEN_FORMAT.test(v), "<digits>:<20-64 chars of A-Z a-z 0-9 _ ->"),
  TELEGRAM_WEBHOOK_SECRET: optionalSecret.refine((v) => v === undefined || /^[A-Za-z0-9_-]{24,256}$/.test(v), "24-256 chars of A-Z a-z 0-9 _ -"),
  // Guardian loop (§7, plan Day 5). Off unless ADDRESS_ENC_KEY and USER_ID_HMAC_KEY are both set.
  /** AES-256-GCM key for stored send addresses and the elder's callback number: ≥ 32 random bytes, base64 (plan B2). */
  ADDRESS_ENC_KEY: optionalSecret.refine((v) => v === undefined || Buffer.from(v, "base64").length >= 32, "must decode to >= 32 bytes"),
  /** Approved WhatsApp utility template for alerts outside the 24-hour window (§5.7); unset → free-form only. */
  WHATSAPP_ALERT_TEMPLATE: optionalSecret.refine((v) => v === undefined || /^[a-z0-9_]{1,512}$/.test(v), "lower-case letters, digits and _"),
  /** Template language codes per reply language, e.g. "en:en,hi:hi,ta:ta" (must match the approved translations). */
  WHATSAPP_ALERT_TEMPLATE_LANGS: optionalSecret.refine((v) => v === undefined || parseTemplateLangs(v) !== null, "en:<code>,hi:<code>,ta:<code>"),
  /** The business number (digits, international format) for wa.me invite links. */
  WHATSAPP_BUSINESS_NUMBER: optionalSecret.refine((v) => v === undefined || /^[1-9]\d{7,14}$/.test(v), "digits in international format, no +"),
  /** The Telegram bot's username, for t.me deep links (without @). */
  TELEGRAM_BOT_USERNAME: optionalSecret.refine((v) => v === undefined || /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(v), "a Telegram bot username"),
  /** Re-alert an unacted emergency after this many minutes (§7.2: 10). */
  GUARDIAN_REALERT_MINUTES: z.coerce.number().int().min(1).max(120).default(10),
  /** Guardians per elder. */
  GUARDIAN_MAX: z.coerce.number().int().min(1).max(5).default(3),
  /** Invite code lifetime in hours. */
  GUARDIAN_INVITE_HOURS: z.coerce.number().int().min(1).max(72).default(24),
  /** Bearer secret for POST /api/guardian/tick (an external scheduler runs re-alerts with it). */
  GUARDIAN_TICK_SECRET: optionalSecret.refine((v) => v === undefined || /^[A-Za-z0-9_-]{24,256}$/.test(v), "24-256 chars of A-Z a-z 0-9 _ -"),
  /** §11: stored (redacted) checks, cases and alerts are deleted after this many days (G2). */
  DATA_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  /**
   * M8: the privacy/grievance contact shown on /privacy (DPDP Act 2023). Optional: unset, the page says a contact
   * will be added before launch. One plain address only, since it goes into a mailto: link.
   */
  PRIVACY_CONTACT: optionalSecret.refine(
    (v) => v === undefined || (v.length <= 254 && /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/.test(v)),
    "one plain email address",
  ),
});

/** "en:en,hi:hi,ta:ta" → per-language template codes; missing languages fall back to the en code. */
export function parseTemplateLangs(spec: string): Record<"en" | "hi" | "ta", string> | null {
  const out: Partial<Record<"en" | "hi" | "ta", string>> = {};
  for (const part of spec.split(",")) {
    const m = part.trim().match(/^(en|hi|ta):([A-Za-z_]{2,15})$/);
    if (!m) return null;
    out[m[1] as "en" | "hi" | "ta"] = m[2];
  }
  if (!out.en) return null;
  return { en: out.en, hi: out.hi ?? out.en, ta: out.ta ?? out.en };
}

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

/**
 * Optional features and the variables that configure them. A malformed value in one of these switches the
 * whole feature off (every variable of its group is treated as unset, so it is never half-configured) instead
 * of failing every route: a bad Telegram token must not take down WhatsApp, the web checker or the tick.
 * Shared settings (Supabase, USER_ID_HMAC_KEY, Gemini, rate limits, retention) are not listed: they still fail loudly.
 */
const FEATURE_GROUPS = {
  whatsapp: ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN", "WHATSAPP_GRAPH_VERSION", "WHATSAPP_BUSINESS_NUMBER"],
  telegram: ["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET", "TELEGRAM_BOT_USERNAME"],
  alertTemplate: ["WHATSAPP_ALERT_TEMPLATE", "WHATSAPP_ALERT_TEMPLATE_LANGS"],
  voice: ["SARVAM_API_KEY", "SARVAM_STT_MODEL", "SARVAM_TTS_MODEL", "SARVAM_TTS_SPEAKER", "VOICE_REPLIES", "GEMINI_MODEL_STT"],
  scripts: ["GEMINI_EMBED_MODEL", "SCRIPT_MATCHER", "SCRIPT_SIMILARITY"],
  confirm: ["CHECK_TOKEN_KEY", "OCR_CONFIRM_TIMEOUT_SECONDS"],
  guardian: ["ADDRESS_ENC_KEY", "GUARDIAN_REALERT_MINUTES", "GUARDIAN_MAX", "GUARDIAN_INVITE_HOURS"],
  tick: ["GUARDIAN_TICK_SECRET"],
  privacy: ["PRIVACY_CONTACT"],
} as const satisfies Record<string, readonly (keyof Env)[]>;

export type FeatureGroup = keyof typeof FEATURE_GROUPS;
/** A feature switched off by a malformed setting: the invalid variable names, never their values. */
export interface DisabledFeature {
  group: FeatureGroup;
  variables: string[];
}

const groupOf = new Map<string, FeatureGroup>(
  Object.entries(FEATURE_GROUPS).flatMap(([g, vars]) => vars.map((v) => [v, g as FeatureGroup] as const)),
);

/**
 * Parse for the running server: malformed optional-feature settings disable that feature (reported in
 * `disabled`); a malformed shared setting still throws, naming only the variables.
 */
export function parseEnvIsolated(source: Record<string, string | undefined>): { env: Env; disabled: DisabledFeature[] } {
  const first = EnvSchema.safeParse(source);
  if (first.success) return { env: first.data, disabled: [] };
  const bad = new Map<FeatureGroup, Set<string>>();
  for (const issue of first.error.issues) {
    const name = issue.path.join(".");
    const group = groupOf.get(name);
    if (!group) return { env: parseEnv(source), disabled: [] }; // a shared setting: throws with every bad name
    bad.set(group, (bad.get(group) ?? new Set()).add(name));
  }
  const rest: Record<string, string | undefined> = { ...source };
  for (const group of bad.keys()) for (const v of FEATURE_GROUPS[group]) delete rest[v];
  return { env: parseEnv(rest), disabled: [...bad].map(([group, vars]) => ({ group, variables: [...vars].sort() })) };
}

export function getEnv(): Env {
  if (!cached) {
    const { env, disabled } = parseEnvIsolated(process.env);
    if (disabled.length) console.error(JSON.stringify({ event: "env_feature_disabled", disabled }));
    cached = env;
  }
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
    scripts: !!(env.SCRIPT_SIMILARITY === "on" && env.GEMINI_API_KEY && env.GEMINI_EMBED_MODEL && (env.SCRIPT_MATCHER === "memory" || (env.SUPABASE_URL && supabaseServerKey(env)))),
    registries: !!(env.SUPABASE_URL && supabaseServerKey(env)),
    whatsapp: !!(env.USER_ID_HMAC_KEY && env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_APP_SECRET && env.WHATSAPP_VERIFY_TOKEN),
    telegram: !!(env.USER_ID_HMAC_KEY && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_WEBHOOK_SECRET),
    guardian: !!(env.USER_ID_HMAC_KEY && env.ADDRESS_ENC_KEY),
    guardianDurable: !!(env.USER_ID_HMAC_KEY && env.ADDRESS_ENC_KEY && env.SUPABASE_URL && supabaseServerKey(env)),
    alertTemplate: !!env.WHATSAPP_ALERT_TEMPLATE,
  };
}
