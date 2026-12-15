// RegistryStore backed by Supabase (spec §8.1 tables). Reads only; ingest goes through
// stage_registry_snapshot() / activate_registry_snapshot() (scripts/ingest-registry.ts).
//
// Consistency: callers wrap this in onceSnapshotStore(), so each request reads each registry's
// active snapshot once. Rows of a superseded snapshot are immutable and retained, so a lookup by a
// slightly old snapshot id (from the short cache below) still reads exactly that snapshot's rows.
// Errors are thrown (never swallowed into "not found"): the checks turn them into ERROR/TRANSPORT_ERROR.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { RbiRow, RegistryId, RegistrySnapshot, RegistryStore, SebiRow } from "../pipeline/checks/registry";
import { domainCandidates, normaliseEntityName } from "../registry/normalise";

const SNAPSHOT_TTL_MS = 60_000;
const NO_SNAPSHOT_TTL_MS = 10_000;

export class RegistryStoreError extends Error {
  readonly op: string;
  constructor(op: string) {
    super(`registry store: ${op} failed`);
    this.op = op;
  }
}

export interface SnapshotRow {
  id: string;
  registry: RegistryId;
  source_url: string;
  publisher_as_of: string | null;
  last_retrieved_at: string;
  validated_extractor_version: string | null;
}

/** A registry_snapshots row as the checks see it. Shared with the eval's pinned store (lib/eval/registry.ts). */
export function snapshotFromRow(row: SnapshotRow): RegistrySnapshot {
  return {
    id: row.id,
    registry: row.registry,
    sourceUrl: row.source_url,
    // §6.3a.3: asOf = publisher_as_of ?? last_retrieved_at. A bare date is the start of that day (UTC).
    asOf: row.publisher_as_of ? `${row.publisher_as_of}T00:00:00.000Z` : new Date(row.last_retrieved_at).toISOString(),
    validatedExtractorVersion: row.validated_extractor_version ?? undefined,
  };
}

export class SupabaseRegistryStore implements RegistryStore {
  private readonly cache = new Map<RegistryId, { at: number; snap: RegistrySnapshot | null }>();

  private readonly db: SupabaseClient;
  private readonly now: () => number;
  constructor(db: SupabaseClient, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  async activeSnapshot(registry: RegistryId): Promise<RegistrySnapshot | null> {
    const hit = this.cache.get(registry);
    if (hit && this.now() - hit.at < (hit.snap ? SNAPSHOT_TTL_MS : NO_SNAPSHOT_TTL_MS)) return hit.snap;
    const { data, error } = await this.db
      .from("registry_snapshots")
      .select("id, registry, source_url, publisher_as_of, last_retrieved_at, validated_extractor_version")
      .eq("registry", registry)
      .eq("status", "active")
      .limit(2);
    if (error || !Array.isArray(data)) throw new RegistryStoreError("activeSnapshot");
    if (data.length > 1) throw new RegistryStoreError("activeSnapshot: more than one active snapshot"); // the unique index forbids this
    const row = data[0] as SnapshotRow | undefined;
    const snap: RegistrySnapshot | null = row ? snapshotFromRow(row) : null;
    this.cache.set(registry, { at: this.now(), snap });
    return snap;
  }

  async sebiLookup(snapshotId: string, regNo: string): Promise<SebiRow | null> {
    const { data, error } = await this.db.from("registry_sebi").select("reg_no, name, category").eq("snapshot_id", snapshotId).eq("reg_no", regNo).limit(1);
    if (error || !Array.isArray(data)) throw new RegistryStoreError("sebiLookup");
    const r = data[0] as { reg_no: string; name: string; category: string } | undefined;
    return r ? { regNo: r.reg_no, name: r.name, category: r.category } : null;
  }

  async rbiAlertMatch(snapshotId: string, query: { name?: string; domain?: string }): Promise<RbiRow | null> {
    let q = this.db.from("registry_rbi_alert").select("name, website").eq("snapshot_id", snapshotId);
    if (query.domain) {
      const candidates = domainCandidates(query.domain);
      if (candidates.length === 0) return null;
      q = q.in("domain_normalised", candidates);
    } else if (query.name) {
      const n = normaliseEntityName(query.name);
      if (!n) return null;
      q = q.eq("name_normalised", n);
    } else {
      return null;
    }
    const { data, error } = await q.limit(1);
    if (error || !Array.isArray(data)) throw new RegistryStoreError("rbiAlertMatch");
    const r = data[0] as { name: string; website: string | null } | undefined;
    return r ? { entity: r.name, website: r.website ?? undefined } : null;
  }
}
