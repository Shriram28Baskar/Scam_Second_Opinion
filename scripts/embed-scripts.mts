// Embed the scam-script library (data/scripts/*.jsonl) into data/scripts/compiled.json (spec §6.3, plan A7).
//   npm run scripts:embed            validate every row (§6.3a.10: a bad row fails the run), embed only rows whose
//                                    content hash is not cached in compiled.json, write compiled.json
//   npm run scripts:embed -- --seed  also upsert the rows into Supabase scam_scripts (migration 0006 must be
//                                    applied first; this writes to the hosted database: owner go-ahead only)
// A failed --seed exits before compiled.json is written. Needs GEMINI_API_KEY and GEMINI_EMBED_MODEL. The library text is paraphrased/composed from public advisories,
// so sending it to the free tier is within plan B4. Prints no keys.
/* global process, console */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseEnv, supabaseServerKey } from "../lib/env";
import { GeminiEmbedder } from "../lib/llm/embed";
import { cacheFrom, compileLibrary } from "../lib/scripts/compile";
import { loadLibrary } from "../lib/scripts/load";
import { createServerSupabase } from "../lib/server/supabase";

const { values } = parseArgs({ options: { seed: { type: "boolean", default: false } }, strict: true });
const env = parseEnv(process.env);
const root = join(import.meta.dirname, "..");
const out = join(root, "data/scripts/compiled.json");

const { rows, errors } = loadLibrary(root);
if (errors.length) {
  console.error(`scripts: ${errors.length} invalid row(s); nothing written:`);
  for (const e of errors) console.error(`  ${e}`);
  process.exit(1);
}
if (!env.GEMINI_API_KEY || !env.GEMINI_EMBED_MODEL) {
  console.error("scripts: set GEMINI_API_KEY and GEMINI_EMBED_MODEL");
  process.exit(1);
}

const previous = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as { rows: { key?: string; vector: string }[] }) : null;
const cache = cacheFrom(previous);
const embedder = new GeminiEmbedder({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_EMBED_MODEL, maxRetries: 6 });
const lib = await compileLibrary(rows, embedder, cache);
const reused = lib.rows.filter((r) => cache.has(r.key)).length;

if (values.seed) {
  const key = supabaseServerKey(env);
  if (!env.SUPABASE_URL || !key) {
    console.error("scripts: --seed needs SUPABASE_URL and SUPABASE_SECRET_KEY");
    process.exit(1);
  }
  const sb = createServerSupabase(env.SUPABASE_URL, key);
  const byId = new Map(lib.rows.map((r) => [r.id, r]));
  const payload = rows.map((r) => {
    const c = byId.get(r.id)!;
    const v = Buffer.from(c.vector, "base64");
    const floats = Array.from({ length: v.byteLength / 4 }, (_, i) => v.readFloatLE(i * 4));
    return {
      script_id: r.id,
      scam_type: r.scam_type,
      lang: r.lang,
      text: r.text,
      tactics: r.tactics,
      source_url: r.source_url,
      source_tier: r.source_tier,
      source_group: r.source_group,
      paraphrased: r.paraphrased,
      source_retrieved_at: r.source_retrieved_at,
      licence: r.licence ?? null,
      library_version: lib.libraryVersion,
      embedding: `[${floats.join(",")}]`,
      embedding_model: lib.embeddingModel,
    };
  });
  const up = await sb.from("scam_scripts").upsert(payload, { onConflict: "script_id" });
  if (up.error) {
    console.error(`scripts: seed failed: ${up.error.message}`);
    process.exit(1);
  }
  const del = await sb.from("scam_scripts").delete().neq("library_version", lib.libraryVersion);
  if (del.error) {
    console.error(`scripts: removing rows of older library versions failed: ${del.error.message}`);
    process.exit(1);
  }
  console.log(`scripts: seeded ${payload.length} rows into scam_scripts`);
}

// Written last: with --seed, only after the database holds the same library version, so a failed seed
// never leaves compiled.json ahead of the rows the supabase matcher would read.
writeFileSync(out, JSON.stringify(lib, null, 1) + "\n");
console.log(`scripts: ${lib.rows.length} rows, ${reused} cached, ${lib.rows.length - reused} embedded; ${lib.libraryVersion} (${lib.embeddingModel}, ${lib.dims} dims)`);
