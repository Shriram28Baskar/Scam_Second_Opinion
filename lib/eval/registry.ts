// Pinned registry snapshots for `npm run eval` (§12.1a.5: "Registry snapshots are pinned per run").
//
// `npm run eval:pin-registry` exports each registry's ACTIVE snapshot from the hosted database, read-only
// (SELECT through PostgREST, nothing else), into eval/registry/<registry>.json. The eval then loads those files
// into an in-memory RegistryStore whose lookups mirror SupabaseRegistryStore query for query: same snapshot
// metadata (snapshotFromRow), exact reg_no within the snapshot, RBI match on the stored *_normalised columns.
// A run therefore never depends on the database, and re-runs see the same rows until someone re-pins.
// A registry with no pinned file has no snapshot: its checks end in ERROR (NO_ACTIVE_SNAPSHOT), as in production.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { canonicalHash } from "../pipeline/checks/common";
import type { RbiRow, RegistryId, RegistrySnapshot, RegistryStore, SebiRow } from "../pipeline/checks/registry";
import { domainCandidates, normaliseEntityName } from "../registry/normalise";
import { snapshotFromRow } from "../server/registryStore";

export const PINNED_REGISTRY_DIR = "eval/registry";
export const PINNED_FORMAT = "pinned-registry-1";
export const PINNED_REGISTRIES: RegistryId[] = ["sebi_ia", "sebi_ra", "sebi_broker", "sebi_pms", "rbi_alert"];
const PAGE_SIZE = 1000; // PostgREST's default max rows per request

const SnapshotMeta = z
  .object({
    id: z.string().min(1),
    source_url: z.string().url(),
    publisher_as_of: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
    last_retrieved_at: z.string().min(1),
    validated_extractor_version: z.string().nullable(),
  })
  .strict();
const SebiPinnedRow = z.object({ reg_no: z.string().min(1), name: z.string().nullable(), category: z.string().nullable() }).strict();
const RbiPinnedRow = z.object({ name: z.string(), website: z.string().nullable(), name_normalised: z.string(), domain_normalised: z.string().nullable() }).strict();
export type SebiPinnedRow = z.infer<typeof SebiPinnedRow>;
export type RbiPinnedRow = z.infer<typeof RbiPinnedRow>;

const Header = {
  format: z.literal(PINNED_FORMAT),
  registry: z.enum(["sebi_ia", "sebi_ra", "sebi_broker", "sebi_pms", "rbi_alert"]),
  exported_at: z.string().min(1),
  snapshot: SnapshotMeta,
  row_count: z.number().int().nonnegative(),
  rows_sha256: z.string().regex(/^[0-9a-f]{64}$/),
};
const SebiFile = z.object({ ...Header, rows: z.array(SebiPinnedRow).min(1) }).strict();
const RbiFile = z.object({ ...Header, rows: z.array(RbiPinnedRow).min(1) }).strict();

export type PinnedFile = z.infer<typeof SebiFile> | z.infer<typeof RbiFile>;

const isRbi = (r: RegistryId) => r === "rbi_alert";

export function parsePinnedFile(registry: RegistryId, value: unknown): { ok: true; file: PinnedFile } | { ok: false; error: string } {
  const parsed = (isRbi(registry) ? RbiFile : SebiFile).safeParse(value);
  if (!parsed.success) return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") };
  const f = parsed.data;
  if (f.registry !== registry) return { ok: false, error: `registry is ${f.registry}, expected ${registry}` };
  if (f.row_count !== f.rows.length) return { ok: false, error: `row_count ${f.row_count} but ${f.rows.length} rows` };
  if (canonicalHash(f.rows) !== f.rows_sha256) return { ok: false, error: "rows_sha256 does not match the rows (edited after export?)" };
  if (!isRbi(registry)) {
    const seen = new Set<string>();
    for (const r of f.rows as SebiPinnedRow[]) {
      if (seen.has(r.reg_no)) return { ok: false, error: `duplicate reg_no ${r.reg_no}` }; // (snapshot_id, reg_no) is the primary key
      seen.add(r.reg_no);
    }
  }
  return { ok: true, file: f };
}

/** One header line per field, then one row per line: small diffs when a snapshot is re-pinned. */
export function serializePinned(f: PinnedFile): string {
  const { rows, ...head } = f;
  const headLines = Object.entries(head).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
  const rowLines = rows.map((r) => `    ${JSON.stringify(r)}`);
  return `{\n${headLines.join(",\n")},\n  "rows": [\n${rowLines.join(",\n")}\n  ]\n}\n`;
}

/** In-memory store over pinned files. Lookups mirror SupabaseRegistryStore (lib/server/registryStore.ts). */
export function pinnedStore(files: PinnedFile[]): RegistryStore {
  const snaps = new Map<RegistryId, RegistrySnapshot>();
  const sebi = new Map<string, Map<string, SebiPinnedRow>>();
  const rbi = new Map<string, RbiPinnedRow[]>();
  for (const f of files) {
    snaps.set(f.registry, snapshotFromRow({ ...f.snapshot, registry: f.registry }));
    if (isRbi(f.registry)) rbi.set(f.snapshot.id, f.rows as RbiPinnedRow[]);
    else sebi.set(f.snapshot.id, new Map((f.rows as SebiPinnedRow[]).map((r) => [r.reg_no, r])));
  }
  return {
    activeSnapshot: async (registry) => snaps.get(registry) ?? null,
    sebiLookup: async (snapshotId, regNo): Promise<SebiRow | null> => {
      const r = sebi.get(snapshotId)?.get(regNo);
      return r ? ({ regNo: r.reg_no, name: r.name, category: r.category } as SebiRow) : null;
    },
    rbiAlertMatch: async (snapshotId, query): Promise<RbiRow | null> => {
      const rows = rbi.get(snapshotId) ?? [];
      let hit: RbiPinnedRow | undefined;
      if (query.domain) {
        const candidates = domainCandidates(query.domain);
        if (candidates.length === 0) return null;
        hit = rows.find((r) => r.domain_normalised !== null && candidates.includes(r.domain_normalised));
      } else if (query.name) {
        const n = normaliseEntityName(query.name);
        if (!n) return null;
        hit = rows.find((r) => r.name_normalised === n);
      } else {
        return null;
      }
      return hit ? { entity: hit.name, website: hit.website ?? undefined } : null;
    },
  };
}

export interface LoadedPinned {
  store: RegistryStore;
  files: PinnedFile[];
  /** Registries with no pinned file: their checks end in ERROR (NO_ACTIVE_SNAPSHOT). */
  missing: RegistryId[];
  /** Unreadable or invalid files. The eval fails on any. */
  errors: string[];
}

export function loadPinnedRegistry(dir: string): LoadedPinned {
  const files: PinnedFile[] = [];
  const missing: RegistryId[] = [];
  const errors: string[] = [];
  for (const registry of PINNED_REGISTRIES) {
    const path = join(dir, `${registry}.json`);
    if (!existsSync(path)) {
      missing.push(registry);
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(path, "utf8"));
    } catch (e) {
      errors.push(`${registry}.json: not valid JSON (${e instanceof Error ? e.message : "parse error"})`);
      continue;
    }
    const r = parsePinnedFile(registry, value);
    if (r.ok) files.push(r.file);
    else errors.push(`${registry}.json: ${r.error}`);
  }
  return { store: pinnedStore(files), files, missing, errors };
}

/**
 * Export one registry's ACTIVE snapshot, read-only. Returns null when the registry has no active snapshot.
 * Throws on any database error, on more than one active snapshot, and when the rows read differ in number
 * from the snapshot's recorded row_count: a partial export is never written.
 */
export async function exportPinned(db: SupabaseClient, registry: RegistryId, exportedAt: string, pageSize = PAGE_SIZE): Promise<PinnedFile | null> {
  const { data, error } = await db
    .from("registry_snapshots")
    .select("id, source_url, publisher_as_of, last_retrieved_at, validated_extractor_version, row_count")
    .eq("registry", registry)
    .eq("status", "active")
    .limit(2);
  if (error || !Array.isArray(data)) throw new Error(`pin ${registry}: reading registry_snapshots failed`);
  if (data.length > 1) throw new Error(`pin ${registry}: more than one active snapshot`);
  if (data.length === 0) return null;
  const { row_count: expected, ...meta } = data[0] as z.infer<typeof SnapshotMeta> & { row_count: number | null };
  const table = isRbi(registry) ? "registry_rbi_alert" : "registry_sebi";
  const cols = isRbi(registry) ? "name, website, name_normalised, domain_normalised" : "reg_no, name, category";
  const orderBy = isRbi(registry) ? "id" : "reg_no";
  const rows: unknown[] = [];
  for (let from = 0; ; from += pageSize) {
    const page = await db.from(table).select(cols).eq("snapshot_id", meta.id).order(orderBy, { ascending: true }).range(from, from + pageSize - 1);
    if (page.error || !Array.isArray(page.data)) throw new Error(`pin ${registry}: reading ${table} failed`);
    rows.push(...page.data);
    if (page.data.length < pageSize) break;
  }
  if (expected !== rows.length) throw new Error(`pin ${registry}: read ${rows.length} rows but the snapshot's row_count is ${expected}`);
  const file = { format: PINNED_FORMAT, registry, exported_at: exportedAt, snapshot: meta, row_count: rows.length, rows_sha256: canonicalHash(rows), rows };
  const checked = parsePinnedFile(registry, file);
  if (!checked.ok) throw new Error(`pin ${registry}: exported file is invalid: ${checked.error}`);
  return checked.file;
}
