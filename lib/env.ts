// Server-side environment validation (Zod). Secrets are read only on the
// server and never logged or sent to the client. Optional integrations are
// reported as "not configured" rather than crashing the checker: a missing
// key makes the matching check ERROR, so coverage is incomplete and the verdict
// can only go UP (never a false "no warning signs").

import { z } from "zod";

const optionalSecret = z
  .string()
  .trim()
  .min(1)
  .optional()
  .or(z.literal("").transform(() => undefined));

const EnvSchema = z.object({
  GEMINI_API_KEY: optionalSecret,
  /** Model id from env only (spec §4.1: never hardcode model ids). */
  GEMINI_MODEL_FAST: optionalSecret,
  /** Second model id tried when the first fails (provider fallback, §4.1). */
  GEMINI_MODEL_FALLBACK: optionalSecret,
  /** Model id for screenshots; falls back to GEMINI_MODEL_FAST. */
  GEMINI_MODEL_VISION: optionalSecret,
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
    confirmQuestion: !!(env.CHECK_TOKEN_KEY && env.OCR_CONFIRM_TIMEOUT_SECONDS),
    safeBrowsing: !!env.SAFE_BROWSING_API_KEY,
    registries: !!(env.SUPABASE_URL && supabaseServerKey(env)),
  };
}
