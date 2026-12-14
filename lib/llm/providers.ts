// Gemini providers from env (spec §4.1: model ids from env only). Kept free of server-only imports so
// node scripts (npm run eval) can build the same providers as the server.
import type { Env } from "../env";
import { GeminiProvider } from "./gemini";
import type { LlmProvider } from "./provider";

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
