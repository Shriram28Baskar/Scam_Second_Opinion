// Ingest planning and the run sequence (stage → activate), against a fake PostgREST RPC endpoint.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EXTRACTOR_VERSION } from "../lib/pipeline/extract";
import { IngestRefused, planIngest, runIngest } from "../lib/registry/ingest";
import { createServerSupabase } from "../lib/server/supabase";

const RBI_URL = "https://rbi.org.in/scripts/Bs_viewcontent.aspx?Id=4235";
const rbiBytes = readFileSync(new URL("./fixtures/registries/rbi_alert_list.2026-11-28.html", import.meta.url));
// Synthetic SEBI file (made-up numbers; the real layout is unconfirmed, V2).
const sebiBytes = new TextEncoder().encode("Name,Registration No.\nAcme Research,INH000000001\n");

describe("planIngest", () => {
  it("RBI: content hash ignores per-request page noise; raw hash kept in the report", () => {
    const a = planIngest({ registry: "rbi_alert", bytes: rbiBytes, sourceUrl: RBI_URL });
    // The live page embeds a bot-protection token that changes on every request (observed 2026-11-28).
    const noisy = new TextEncoder().encode(new TextDecoder().decode(rbiBytes).replace(/f5_p:'[A-Z]+'/, "f5_p:'CHANGED'"));
    const b = planIngest({ registry: "rbi_alert", bytes: noisy, sourceUrl: RBI_URL });
    expect(b.p_file_sha256).toBe(a.p_file_sha256);
    expect(a.p_validation_report.rawSha256).toBe(createHash("sha256").update(rbiBytes).digest("hex"));
    expect(a.p_validation_report.hashBasis).toBe("canonical_content");
    // A real content change (one website) changes the hash.
    const edited = new TextEncoder().encode(new TextDecoder().decode(rbiBytes).replace("https://alpari.com", "https://alpari.net"));
    expect(planIngest({ registry: "rbi_alert", bytes: edited, sourceUrl: RBI_URL }).p_file_sha256).not.toBe(a.p_file_sha256);
  });
  it("RBI: parses the page and takes the date from the page", () => {
    const a = planIngest({ registry: "rbi_alert", bytes: rbiBytes, sourceUrl: RBI_URL });
    expect(a.p_parse_ok).toBe(true);
    expect(a.p_publisher_as_of).toBe("2025-11-19");
    expect(a.p_source_tier).toBe("PRIMARY_OFFICIAL");
    expect(a.p_extractor_version).toBeNull();
    expect(a.p_format_check_passed).toBeNull();
    expect(a.p_validation_report).toMatchObject({ entityCount: 95, publisherAsOfSource: "parsed_from_page" });
  });
  it("SEBI: format gate result and the current extractor version; as-of only if stated", () => {
    const a = planIngest({ registry: "sebi_ra", bytes: sebiBytes, sourceUrl: "https://www.sebi.gov.in/sebiweb/other/OtherAction.do?doRecognisedFpi=yes&intmId=14" });
    expect(a.p_parse_ok).toBe(true);
    expect(a.p_format_check_passed).toBe(true);
    expect(a.p_extractor_version).toBe(EXTRACTOR_VERSION);
    expect(a.p_publisher_as_of).toBeNull();
    const b = planIngest({ registry: "sebi_ra", bytes: sebiBytes, sourceUrl: "https://www.sebi.gov.in/x", statedAsOf: "2026-09-25" });
    expect(b.p_publisher_as_of).toBe("2026-09-25");
    expect(b.p_validation_report.publisherAsOfSource).toBe("stated_by_operator");
  });
  it("refuses non-official hosts (third-party copies are never a source), http, and bad dates", () => {
    expect(() => planIngest({ registry: "sebi_ra", bytes: sebiBytes, sourceUrl: "https://www.scribd.com/document/1" })).toThrow(IngestRefused);
    expect(() => planIngest({ registry: "rbi_alert", bytes: rbiBytes, sourceUrl: "http://rbi.org.in/scripts/Bs_viewcontent.aspx?Id=4235" })).toThrow(IngestRefused);
    expect(() => planIngest({ registry: "sebi_ra", bytes: sebiBytes, sourceUrl: "https://www.sebi.gov.in/x", statedAsOf: "25/09/2026" })).toThrow(IngestRefused);
  });
  it("an unparsable file is still staged (as rejected), with no rows", () => {
    const a = planIngest({ registry: "rbi_alert", bytes: new TextEncoder().encode("<html>maintenance</html>"), sourceUrl: RBI_URL });
    expect(a.p_parse_ok).toBe(false);
    expect(a.p_rows).toBeNull();
  });
});

function fakeRpc(responses: Record<string, unknown>) {
  const calls: { fn: string; body: Record<string, unknown> }[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const fn = new URL(String(input)).pathname.replace("/rest/v1/rpc/", "");
    calls.push({ fn, body: JSON.parse(String(init?.body ?? "{}")) });
    const r = responses[fn];
    if (r instanceof Response) return r;
    return new Response(JSON.stringify(r), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { db: createServerSupabase("https://p.supabase.co", "sb_secret_x", fetchImpl), calls };
}

describe("runIngest", () => {
  const args = planIngest({ registry: "rbi_alert", bytes: rbiBytes, sourceUrl: RBI_URL });
  it("validated → activate → ok only when the DB says 'activated'", async () => {
    const { db, calls } = fakeRpc({ stage_registry_snapshot: { outcome: "staged", snapshot_id: "s1", status: "validated" }, activate_registry_snapshot: "activated" });
    const out = await runIngest(db, args, { activate: true });
    expect(out.ok).toBe(true);
    expect(calls.map((c) => c.fn)).toEqual(["stage_registry_snapshot", "activate_registry_snapshot"]);
    expect(calls[1].body).toEqual({ p_snapshot: "s1", p_extractor_version: null });
    expect(calls[0].body.p_file_sha256).toBe(args.p_file_sha256);
  });
  it("a refused activation is a failed run", async () => {
    const { db } = fakeRpc({ stage_registry_snapshot: { outcome: "staged", snapshot_id: "s1", status: "validated" }, activate_registry_snapshot: "rejected_stale_baseline" });
    const out = await runIngest(db, args, { activate: true });
    expect(out.ok).toBe(false);
    expect(out.activation).toBe("rejected_stale_baseline");
  });
  it("pending_review and rejected are never activated", async () => {
    for (const status of ["pending_review", "rejected"]) {
      const { db, calls } = fakeRpc({ stage_registry_snapshot: { outcome: "staged", snapshot_id: "s1", status, pending_reason: status === "pending_review" ? "SHRINK" : null } });
      const out = await runIngest(db, args, { activate: true });
      expect(out.ok).toBe(false);
      expect(calls.map((c) => c.fn)).toEqual(["stage_registry_snapshot"]);
    }
  });
  it("duplicate file → ok without a new snapshot; previously rejected → not ok", async () => {
    expect((await runIngest(fakeRpc({ stage_registry_snapshot: { outcome: "duplicate", snapshot_id: "s0", status: "active" } }).db, args, { activate: true })).ok).toBe(true);
    expect((await runIngest(fakeRpc({ stage_registry_snapshot: { outcome: "previously_rejected", snapshot_id: "s0", status: "rejected" } }).db, args, { activate: true })).ok).toBe(false);
  });
  it("SEBI activation passes the current extractor version", async () => {
    const sebi = planIngest({ registry: "sebi_ra", bytes: sebiBytes, sourceUrl: "https://www.sebi.gov.in/x" });
    const { db, calls } = fakeRpc({ stage_registry_snapshot: { outcome: "staged", snapshot_id: "s2", status: "validated" }, activate_registry_snapshot: "activated" });
    await runIngest(db, sebi, { activate: true });
    expect(calls[1].body).toEqual({ p_snapshot: "s2", p_extractor_version: EXTRACTOR_VERSION });
  });
  it("a database error throws (the CLI exits non-zero)", async () => {
    const { db } = fakeRpc({ stage_registry_snapshot: new Response(JSON.stringify({ code: "P0001", message: "x" }), { status: 400, headers: { "content-type": "application/json" } }) });
    await expect(runIngest(db, args, { activate: true })).rejects.toThrow(/stage_registry_snapshot failed \(P0001\)/);
  });
});
