// Server-side wiring of pipeline dependencies from validated env.
import { getEnv, supabaseServerKey, type Env } from "../env";
import { GeminiProvider } from "../llm/gemini";
import type { LlmProvider } from "../llm/provider";
import type { AnalyzeDeps } from "../pipeline";
import { EMPTY_REGISTRY_STORE, type RegistryStore } from "../pipeline/checks/registry";
import { safeHop } from "../security/ssrf";
import { decodeTokenKey } from "../security/checkToken";
import type { CheckOptions } from "./checkHandler";
import { SupabaseRegistryStore } from "./registryStore";
import { createServerSupabase } from "./supabase";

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
