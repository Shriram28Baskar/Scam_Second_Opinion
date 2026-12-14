// Server-side scam-script matcher (§6.3). Off (undefined → the check is ERROR MODEL_NOT_CONFIGURED, which
// does not affect coverage) unless SCRIPT_SIMILARITY=on, GEMINI_API_KEY and GEMINI_EMBED_MODEL are set. It is
// off by default while the bounds are uncalibrated (U12). A model that differs from the one the library was
// built with still gets a matcher, so the check reports EMBEDDING_MODEL_MISMATCH. Built once per
// configuration; a broken compiled library logs once and leaves the check off rather than failing requests.

import { createHash } from "node:crypto";
import compiledFile from "../../data/scripts/compiled.json";
import { supabaseServerKey, type Env } from "../env";
import { GeminiEmbedder } from "../llm/embed";
import { MemoryScriptMatcher, SupabaseScriptMatcher, type CompiledLibrary, type ScriptMatcher } from "../scripts/matcher";
import { createServerSupabase } from "./supabase";

export const COMPILED_LIBRARY = compiledFile as CompiledLibrary;

const built = new Map<string, ScriptMatcher | undefined>();

export function scriptMatcher(env: Env, lib: CompiledLibrary = COMPILED_LIBRARY): ScriptMatcher | undefined {
  if (env.SCRIPT_SIMILARITY !== "on" || !env.GEMINI_API_KEY || !env.GEMINI_EMBED_MODEL) return undefined;
  const key = supabaseServerKey(env);
  if (env.SCRIPT_MATCHER === "supabase" && (!env.SUPABASE_URL || !key)) return undefined;
  const id = createHash("sha256")
    .update(JSON.stringify([env.GEMINI_API_KEY, env.GEMINI_EMBED_MODEL, env.SCRIPT_MATCHER, env.SUPABASE_URL ?? null, key ?? null, lib.libraryVersion, lib.embeddingModel, lib.dims]))
    .digest("hex");
  if (built.has(id)) return built.get(id);
  let m: ScriptMatcher | undefined;
  try {
    // Request path: no 429 retries (latency); a rate-limited embed makes the check ERROR.
    const embedder = new GeminiEmbedder({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_EMBED_MODEL, dims: lib.dims, maxRetries: 0 });
    m =
      env.SCRIPT_MATCHER === "supabase"
        ? new SupabaseScriptMatcher(createServerSupabase(env.SUPABASE_URL as string, key as string), embedder, { libraryVersion: lib.libraryVersion, embeddingModel: lib.embeddingModel })
        : new MemoryScriptMatcher(lib, embedder);
  } catch (e) {
    console.error(JSON.stringify({ event: "script_matcher_unavailable", error: e instanceof Error ? e.name : "unknown", code: (e as { code?: unknown }).code ?? null }));
    m = undefined;
  }
  built.set(id, m);
  return m;
}
