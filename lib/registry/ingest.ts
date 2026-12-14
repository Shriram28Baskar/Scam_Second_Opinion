// Registry ingest (§6.3a.3). planIngest() is pure: hash, parse, format-check, and build the
// stage_registry_snapshot() arguments. runIngest() calls the two database functions, and
// activates only a 'validated' snapshot. Activation returning anything but 'activated' is a
// failed run (spec §6.3a.3 step 4).

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import sourcesFile from "../../data/registries/sources.json";
import { canonicalHash, sourceEntry } from "../pipeline/checks/common";
import { EXTRACTOR_VERSION } from "../pipeline/extract";
import type { RegistryId } from "../pipeline/checks/registry";
import { parseRbiAlertList } from "./rbi";
import { parseSebiList, parseSebiXls, type SebiRegistryId } from "./sebi";
import { isOle2 } from "./xls";

export const INGEST_SCRIPT_VERSION = "ingest-registry-1.0.0";

export interface IngestInput {
  registry: RegistryId;
  /** Raw file bytes exactly as downloaded (hashed before any decoding). */
  bytes: Uint8Array;
  /** The URL the file was actually downloaded from (§8.1 source_url). */
  sourceUrl: string;
  /**
   * SEBI only: the date the publisher states for this list, typed by a person from the page.
   * Never inferred. RBI's date is parsed from the page itself; a SEBI .xls states it in its title
   * row, and a typed date must then agree with the file.
   */
  statedAsOf?: string;
}

export interface StageArgs {
  p_registry: RegistryId;
  p_source_url: string;
  p_source_tier: string;
  p_sources_json_hash: string;
  p_publisher_as_of: string | null;
  p_file_sha256: string;
  p_parse_ok: boolean;
  p_rows: unknown[] | null;
  p_format_check_passed: boolean | null;
  p_extractor_version: string | null;
  p_validation_report: Record<string, unknown>;
  p_ingest_script_version: string;
}

export class IngestRefused extends Error {}

/**
 * file_sha256 identifies the publisher's DATA, so "same file" dedupe works (§6.3a.3 step 1).
 * Deviation (documented in docs/IMPLEMENTATION_PLAN.md): when the file parses, we hash a canonical
 * serialisation of what we extracted (publisher date + rows), because the live RBI page embeds a
 * bot-protection token that changes on every request (observed 2026-11-28). The raw-bytes hash is
 * kept in validation_report.rawSha256. An unparsable file falls back to the raw hash.
 */
export function contentHash(registry: RegistryId, publisherAsOf: string | null, rows: unknown[]): string {
  return createHash("sha256").update(JSON.stringify({ registry, publisherAsOf, rows })).digest("hex");
}

const sourceIdFor = (r: RegistryId) => (r === "rbi_alert" ? "rbi_alert_list" : "sebi_register");

export function planIngest(input: IngestInput): StageArgs {
  const entry = sourceEntry(sourceIdFor(input.registry));
  if (!URL.canParse(input.sourceUrl)) throw new IngestRefused("source URL is not a URL");
  const host = new URL(input.sourceUrl).hostname;
  if (new URL(input.sourceUrl).protocol !== "https:") throw new IngestRefused("source URL must be https");
  if (!entry.official_hosts.includes(host)) {
    // A PRIMARY_OFFICIAL tier claim needs the official host (C11). Third-party copies are never a source.
    throw new IngestRefused(`source host ${host} is not an official host for ${input.registry}`);
  }
  if (input.statedAsOf !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(input.statedAsOf)) throw new IngestRefused("stated as-of must be yyyy-mm-dd");

  const rawSha256 = createHash("sha256").update(input.bytes).digest("hex");
  const text = new TextDecoder("utf-8", { fatal: false }).decode(input.bytes);
  const base = {
    p_registry: input.registry,
    p_source_url: input.sourceUrl,
    p_source_tier: entry.tier,
    p_sources_json_hash: canonicalHash(sourcesFile),
    p_ingest_script_version: INGEST_SCRIPT_VERSION,
  };
  const hashOf = (ok: boolean, asOf: string | null, rows: unknown[] | null) =>
    ok && rows ? { p_file_sha256: contentHash(input.registry, asOf, rows), hashBasis: "canonical_content" } : { p_file_sha256: rawSha256, hashBasis: "raw_bytes" };

  if (input.registry === "rbi_alert") {
    const r = parseRbiAlertList(text);
    const h = hashOf(r.ok, r.publisherAsOf, r.rows);
    return {
      ...base,
      p_file_sha256: h.p_file_sha256,
      p_publisher_as_of: r.publisherAsOf,
      p_parse_ok: r.ok,
      p_rows: r.ok ? r.rows : null,
      p_format_check_passed: null,
      p_extractor_version: null,
      p_validation_report: { ...r.report, publisherAsOfSource: r.publisherAsOf ? "parsed_from_page" : "not_stated", rawSha256, hashBasis: h.hashBasis },
    };
  }
  const r = isOle2(input.bytes) ? parseSebiXls(input.bytes, input.registry as SebiRegistryId) : parseSebiList(text, input.registry as SebiRegistryId);
  if (r.publisherAsOf && input.statedAsOf && r.publisherAsOf !== input.statedAsOf) {
    throw new IngestRefused(`--as-of ${input.statedAsOf} disagrees with the date in the file (${r.publisherAsOf})`);
  }
  const asOf = r.publisherAsOf ?? input.statedAsOf ?? null;
  const h = hashOf(r.ok, asOf, r.rows);
  return {
    ...base,
    p_file_sha256: h.p_file_sha256,
    p_publisher_as_of: asOf,
    p_parse_ok: r.ok,
    p_rows: r.ok ? r.rows : null,
    p_format_check_passed: r.ok ? r.formatCheckPassed : false,
    p_extractor_version: EXTRACTOR_VERSION,
    p_validation_report: { ...r.report, extractorVersion: EXTRACTOR_VERSION, publisherAsOfSource: r.publisherAsOf ? "parsed_from_file" : input.statedAsOf ? "stated_by_operator" : "not_stated", rawSha256, hashBasis: h.hashBasis },
  };
}

export interface StageResult {
  outcome: "duplicate" | "previously_rejected" | "staged";
  snapshot_id: string;
  status: string;
  pending_reason?: string | null;
  baseline_snapshot_id?: string | null;
}

export interface IngestOutcome {
  stage: StageResult;
  activation: string | null;
  /** True only when the run ended in a defined, non-error state. */
  ok: boolean;
  message: string;
}

export async function runIngest(db: SupabaseClient, args: StageArgs, opts: { activate: boolean }): Promise<IngestOutcome> {
  const { data, error } = await db.rpc("stage_registry_snapshot", args);
  if (error || !data) throw new Error(`stage_registry_snapshot failed${error?.code ? ` (${error.code})` : ""}`);
  const stage = data as StageResult;
  if (stage.outcome === "duplicate") {
    return { stage, activation: null, ok: true, message: `same file as snapshot ${stage.snapshot_id} (${stage.status}); recorded last_retrieved_at` };
  }
  if (stage.outcome === "previously_rejected") {
    return { stage, activation: null, ok: false, message: `this exact file was rejected before (snapshot ${stage.snapshot_id}); delete that snapshot to retry` };
  }
  if (stage.status !== "validated") {
    const why = stage.status === "pending_review" ? `pending_review (${stage.pending_reason})` : stage.status;
    return { stage, activation: null, ok: false, message: `snapshot ${stage.snapshot_id} is ${why}; not activated` };
  }
  if (!opts.activate) return { stage, activation: null, ok: true, message: `snapshot ${stage.snapshot_id} validated; activation skipped (--no-activate)` };
  const act = await db.rpc("activate_registry_snapshot", {
    p_snapshot: stage.snapshot_id,
    p_extractor_version: args.p_registry === "rbi_alert" ? null : EXTRACTOR_VERSION,
  });
  if (act.error) throw new Error(`activate_registry_snapshot failed${act.error.code ? ` (${act.error.code})` : ""}`);
  const activation = String(act.data);
  return { stage, activation, ok: activation === "activated", message: `snapshot ${stage.snapshot_id}: ${activation}` };
}
