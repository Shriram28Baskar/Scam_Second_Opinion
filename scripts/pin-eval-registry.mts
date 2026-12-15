// npm run eval:pin-registry (§12.1a.5). Exports each registry's ACTIVE snapshot from the hosted database into
// eval/registry/<registry>.json, read-only (PostgREST SELECTs only; lib/eval/registry.ts exportPinned). Run it
// when the eval should move to newer snapshots; `npm run eval` itself never touches the database.
// The secret key is read from .env.local and never printed.
/* global process, console */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv, supabaseServerKey } from "../lib/env";
import { exportPinned, PINNED_REGISTRIES, PINNED_REGISTRY_DIR, serializePinned, type PinnedFile } from "../lib/eval/registry";
import { createServerSupabase } from "../lib/server/supabase";

const env = parseEnv(process.env);
const key = supabaseServerKey(env);
if (!env.SUPABASE_URL || !key) {
  console.error("eval:pin-registry: SUPABASE_URL and SUPABASE_SECRET_KEY must be set in .env.local");
  process.exit(1);
}
const db = createServerSupabase(env.SUPABASE_URL, key);
const exportedAt = new Date().toISOString();
const out: [string, PinnedFile | null][] = [];
try {
  // Export everything first: a failure part-way writes nothing.
  for (const registry of PINNED_REGISTRIES) out.push([registry, await exportPinned(db, registry, exportedAt)]);
} catch (e) {
  console.error(`eval:pin-registry: ${e instanceof Error ? e.message : "export failed"}; nothing written`);
  process.exit(1);
}
const dir = join(import.meta.dirname, "..", PINNED_REGISTRY_DIR);
mkdirSync(dir, { recursive: true });
for (const [registry, f] of out) {
  const path = join(dir, `${registry}.json`);
  if (!f) {
    rmSync(path, { force: true }); // no active snapshot now: the eval must not keep using an old one
    console.log(`eval:pin-registry: ${registry}: no active snapshot (its checks will end in ERROR)`);
    continue;
  }
  writeFileSync(path, serializePinned(f));
  console.log(`eval:pin-registry: ${registry}: snapshot ${f.snapshot.id}, ${f.row_count} rows, as of ${f.snapshot.publisher_as_of ?? f.snapshot.last_retrieved_at}, rows sha256 ${f.rows_sha256.slice(0, 12)}`);
}
