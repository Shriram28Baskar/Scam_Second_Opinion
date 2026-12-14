// In-process Postgres 17 (PGlite, WASM) with Supabase's API roles and every migration applied.
// Single connection: the spec §8.1 *concurrency* tests (two sessions) cannot run here and need a
// real Postgres (hosted project or branch). Everything else in §8.1's DB test table runs offline.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";

const MIGRATIONS = join(import.meta.dirname, "../../supabase/migrations");

export async function freshDb(): Promise<PGlite> {
  // pgvector for 0006_scripts.sql (scam_scripts embeddings), as on Supabase.
  const db = new PGlite({ extensions: { vector } });
  // Roles that exist on Supabase. Default privileges mimic the platform's grants to API roles,
  // so the explicit revokes in the migrations are what is being tested.
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
    -- Supabase ships an "extensions" schema that every API role can use (pgvector lives there).
    create schema extensions;
    grant usage on schema extensions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  `);
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    await db.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
  }
  return db;
}

export const hex = (c: string) => c.repeat(64);

export interface StageResult {
  outcome: string;
  snapshot_id: string;
  status: string;
  pending_reason: string | null;
  baseline_snapshot_id: string | null;
}

export async function stage(
  db: PGlite,
  registry: string,
  sha: string,
  rows: unknown[] | null,
  opts: { parseOk?: boolean; format?: boolean | null; extractor?: string | null; url?: string; asOf?: string | null } = {},
): Promise<StageResult> {
  const r = await db.query<{ r: StageResult }>(
    `select stage_registry_snapshot($1,$2,'PRIMARY_OFFICIAL','test-sources-hash',$3,$4,$5,$6::jsonb,$7,$8,'{}'::jsonb,'ingest-test') as r`,
    [registry, opts.url ?? "https://rbi.org.in/scripts/Bs_viewcontent.aspx?Id=4235", opts.asOf ?? null, sha, opts.parseOk ?? true, rows === null ? null : JSON.stringify(rows), opts.format ?? null, opts.extractor ?? null],
  );
  return r.rows[0].r;
}

export async function activate(db: PGlite, id: string, extractor: string | null = null): Promise<string> {
  return (await db.query<{ r: string }>("select activate_registry_snapshot($1, $2) as r", [id, extractor])).rows[0].r;
}

export const rbiRows = (n: number, prefix = "Entity") =>
  Array.from({ length: n }, (_, i) => ({ name: `${prefix} ${i}`, website: `https://e${i}.example`, name_normalised: `${prefix.toLowerCase()} ${i}`, domain_normalised: `e${i}.example` }));

export const sebiRows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ reg_no: `INH${String(i).padStart(9, "0")}`, name: `RA ${i}`, category: "RA", name_normalised: `ra ${i}` }));

export async function asRole<T>(db: PGlite, role: string, fn: () => Promise<T>): Promise<T> {
  await db.exec(`set role ${role}`);
  try {
    return await fn();
  } finally {
    await db.exec("reset role");
  }
}
