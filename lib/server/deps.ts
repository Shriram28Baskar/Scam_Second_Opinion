// Server-side wiring of pipeline dependencies from validated env.
import { getEnv, supabaseServerKey, type Env } from "../env";
import { GeminiProvider } from "../llm/gemini";
import type { LlmProvider } from "../llm/provider";
import type { AnalyzeDeps } from "../pipeline";
import { EMPTY_REGISTRY_STORE, type RegistryStore } from "../pipeline/checks/registry";
import { safeHop } from "../security/ssrf";
import { SupabaseRegistryStore } from "./registryStore";
import { createServerSupabase } from "./supabase";

/** Primary model, then a distinct fallback model (§4.1). Model ids come from env only. */
export function llmProviders(env: Env): LlmProvider[] {
  if (!env.GEMINI_API_KEY || !env.GEMINI_MODEL_FAST) return [];
  const ids = [env.GEMINI_MODEL_FAST, env.GEMINI_MODEL_FALLBACK].filter((m, i, a): m is string => !!m && a.indexOf(m) === i);
  return ids.map((id) => new GeminiProvider(env.GEMINI_API_KEY as string, id));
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
