// Registry ingest CLI (§6.3a.3). Run through npm so .env.local and the TS hooks load:
//
//   npm run ingest -- --registry rbi_alert --fetch                 # download from sources.json source_url
//   npm run ingest -- --registry sebi_ra --file <path> --source-url <url> [--as-of yyyy-mm-dd]
//   npm run ingest -- ... --dry-run                                # parse + gates preview, no database
//   npm run ingest -- ... --no-activate                            # stage + validate only
//   npm run ingest -- --approve <snapshot-id> --by <name>          # record a person's SHRINK approval, then activate
//
// Exit code 0 only when the run ends in a defined good state (activated, duplicate, or validated with
// --no-activate). The secret key is read from env and never printed.
/* global process, console, AbortSignal */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import sourcesFile from "../data/registries/sources.json";
import { parseEnv, supabaseServerKey } from "../lib/env";
import { EXTRACTOR_VERSION } from "../lib/pipeline/extract";
import type { RegistryId } from "../lib/pipeline/checks/registry";
import { IngestRefused, planIngest, runIngest } from "../lib/registry/ingest";
import { createServerSupabase } from "../lib/server/supabase";

const REGISTRIES: RegistryId[] = ["sebi_ia", "sebi_ra", "sebi_broker", "sebi_pms", "rbi_alert"];
const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024;

function die(msg: string, code = 1): never {
  console.error(`ingest: ${msg}`);
  process.exit(code);
}

const { values } = parseArgs({
  options: {
    registry: { type: "string" },
    file: { type: "string" },
    fetch: { type: "boolean", default: false },
    "source-url": { type: "string" },
    "as-of": { type: "string" },
    "dry-run": { type: "boolean", default: false },
    "no-activate": { type: "boolean", default: false },
    approve: { type: "string" },
    by: { type: "string" },
  },
  strict: true,
});

function db() {
  const env = parseEnv(process.env);
  const key = supabaseServerKey(env);
  if (!env.SUPABASE_URL || !key) die("SUPABASE_URL and SUPABASE_SECRET_KEY must be set in .env.local");
  return createServerSupabase(env.SUPABASE_URL, key);
}

async function approve(id: string, by: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) die("--approve needs a snapshot uuid");
  if (!by.trim()) die("--by <name> is required: approvals are recorded against a person (D4)");
  const client = db();
  const { data: snap, error } = await client.from("registry_snapshots").select("id, registry, status, pending_reason").eq("id", id).maybeSingle();
  if (error || !snap) die("snapshot not found");
  if (snap.status !== "pending_review" || snap.pending_reason !== "SHRINK") die(`only SHRINK snapshots can be approved (this one is ${snap.status}/${snap.pending_reason ?? "-"})`);
  const sebi = String(snap.registry).startsWith("sebi_");
  const patch: Record<string, unknown> = { status: "validated", approved_by: by.trim(), approved_at: new Date().toISOString() };
  if (sebi) Object.assign(patch, { format_check_passed: true, validated_extractor_version: EXTRACTOR_VERSION });
  const upd = await client.from("registry_snapshots").update(patch).eq("id", id).eq("status", "pending_review");
  if (upd.error) die(`approval refused by the database (${upd.error.code ?? "error"})`);
  const act = await client.rpc("activate_registry_snapshot", { p_snapshot: id, p_extractor_version: sebi ? EXTRACTOR_VERSION : null });
  if (act.error) die(`activation failed (${act.error.code ?? "error"})`);
  console.log(`snapshot ${id}: approved by ${by.trim()}; activation: ${act.data}`);
  process.exit(act.data === "activated" ? 0 : 1);
}

async function download(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000), headers: { "user-agent": "ScamSecondOpinion-ingest/1.0" } });
  if (!res.ok) die(`download failed: HTTP ${res.status}`);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > MAX_DOWNLOAD_BYTES) die("download larger than 5 MB; refusing");
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > MAX_DOWNLOAD_BYTES) die("download larger than 5 MB; refusing");
  return buf;
}

async function main() {
  if (values.approve) return approve(values.approve, values.by ?? "");
  const registry = values.registry as RegistryId | undefined;
  if (!registry || !REGISTRIES.includes(registry)) die(`--registry must be one of ${REGISTRIES.join(", ")}`);
  if (!!values.file === values.fetch) die("give exactly one of --file <path> or --fetch");

  let sourceUrl = values["source-url"];
  let bytes: Uint8Array;
  if (values.fetch) {
    if (registry !== "rbi_alert") die("--fetch is only supported for rbi_alert; download SEBI lists in a browser and use --file");
    sourceUrl ??= (sourcesFile.sources.rbi_alert_list.source_url as string | null) ?? undefined;
    if (!sourceUrl) die("sources.json has no source_url for rbi_alert_list");
    bytes = await download(sourceUrl);
  } else {
    if (!sourceUrl) die("--source-url <the URL you downloaded the file from> is required with --file");
    bytes = new Uint8Array(readFileSync(values.file as string));
  }

  let args;
  try {
    args = planIngest({ registry, bytes, sourceUrl, statedAsOf: values["as-of"] });
  } catch (e) {
    if (e instanceof IngestRefused) die(`refused: ${e.message}`);
    throw e;
  }
  const report = args.p_validation_report as { rowCount?: number; entityCount?: number; errors?: string[]; formatFailures?: unknown[] };
  console.log(
    JSON.stringify(
      {
        registry,
        source_url: args.p_source_url,
        file_sha256: args.p_file_sha256,
        publisher_as_of: args.p_publisher_as_of,
        parse_ok: args.p_parse_ok,
        rows: args.p_rows?.length ?? 0,
        format_check_passed: args.p_format_check_passed,
        report: { entityCount: report.entityCount, errors: report.errors, formatFailures: report.formatFailures?.length },
      },
      null,
      2,
    ),
  );
  if (values["dry-run"]) {
    console.log("dry run: nothing written");
    process.exit(args.p_parse_ok ? 0 : 1);
  }
  const out = await runIngest(db(), args, { activate: !values["no-activate"] });
  console.log(out.message);
  process.exit(out.ok ? 0 : 1);
}

main().catch((e: unknown) => die(e instanceof Error ? e.message : "unexpected error"));
