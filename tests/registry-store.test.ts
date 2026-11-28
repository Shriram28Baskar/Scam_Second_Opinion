// SupabaseRegistryStore against a fake PostgREST (offline). Verifies the exact queries:
// table, filters and headers, plus error handling and the snapshot cache.
import { describe, expect, it } from "vitest";
import { analyze } from "../lib/pipeline";
import { onceSnapshotStore } from "../lib/pipeline/checks/registry";
import { RegistryStoreError, SupabaseRegistryStore } from "../lib/server/registryStore";
import { createServerSupabase } from "../lib/server/supabase";
import { deps } from "./helpers";

type Row = Record<string, unknown>;

function fakePostgrest(tables: Record<string, Row[]>, opts: { fail?: boolean } = {}) {
  const calls: { table: string; params: URLSearchParams; headers: Headers }[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const table = url.pathname.replace("/rest/v1/", "");
    const headers = new Headers(init?.headers);
    calls.push({ table, params: url.searchParams, headers });
    if (opts.fail) return new Response(JSON.stringify({ message: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
    let rows = tables[table] ?? [];
    for (const [k, v] of url.searchParams) {
      if (k === "select" || k === "limit") continue;
      if (v.startsWith("eq.")) rows = rows.filter((r) => String(r[k]) === v.slice(3));
      else if (v.startsWith("in.(")) {
        const set = v.slice(4, -1).split(",").map((x) => x.replace(/^"|"$/g, ""));
        rows = rows.filter((r) => set.includes(String(r[k])));
      }
    }
    const limit = url.searchParams.get("limit");
    if (limit) rows = rows.slice(0, Number(limit));
    const cols = url.searchParams.get("select")?.split(",").map((c) => c.trim());
    const out = cols ? rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null]))) : rows;
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, calls };
}

const SNAPS: Row[] = [
  { id: "s-ra", registry: "sebi_ra", status: "active", source_url: "https://www.sebi.gov.in/x", publisher_as_of: "2026-09-25", last_retrieved_at: "2026-11-28T09:00:00Z", validated_extractor_version: "extract-1.0.0" },
  { id: "s-ra-old", registry: "sebi_ra", status: "superseded", source_url: "https://www.sebi.gov.in/x", publisher_as_of: "2026-06-01", last_retrieved_at: "2026-06-02T00:00:00Z", validated_extractor_version: "extract-1.0.0" },
  { id: "s-rbi", registry: "rbi_alert", status: "active", source_url: "https://rbi.org.in/scripts/Bs_viewcontent.aspx?Id=4235", publisher_as_of: null, last_retrieved_at: "2026-11-28T09:30:00Z", validated_extractor_version: null },
];
const TABLES = {
  registry_snapshots: SNAPS,
  registry_sebi: [{ snapshot_id: "s-ra", reg_no: "INH000000001", name: "Acme Research", category: "RA" }],
  registry_rbi_alert: [
    { snapshot_id: "s-rbi", name: "OctaFX", website: "https://www.octafx.com", name_normalised: "octafx", domain_normalised: "octafx.com" },
    { snapshot_id: "s-rbi", name: "Dream Trade", website: "Mobile Application", name_normalised: "dream trade", domain_normalised: null },
  ],
};

const store = (opts: { fail?: boolean } = {}, now = () => 0) => {
  const f = fakePostgrest(TABLES, opts);
  return { ...f, store: new SupabaseRegistryStore(createServerSupabase("https://proj.supabase.co", "sb_secret_test", f.fetchImpl), now) };
};

describe("SupabaseRegistryStore", () => {
  it("reads the single ACTIVE snapshot; asOf prefers publisher_as_of over last_retrieved_at", async () => {
    const { store: s, calls } = store();
    expect(await s.activeSnapshot("sebi_ra")).toEqual({ id: "s-ra", registry: "sebi_ra", sourceUrl: "https://www.sebi.gov.in/x", asOf: "2026-09-25T00:00:00.000Z", validatedExtractorVersion: "extract-1.0.0" });
    expect((await s.activeSnapshot("rbi_alert"))?.asOf).toBe("2026-11-28T09:30:00.000Z");
    expect(await s.activeSnapshot("sebi_ia")).toBeNull();
    expect(calls[0].table).toBe("registry_snapshots");
    expect(calls[0].params.get("status")).toBe("eq.active");
    expect(calls[0].headers.get("apikey")).toBe("sb_secret_test");
  });
  it("caches snapshots briefly, and 'no snapshot' even more briefly", async () => {
    let t = 0;
    const { store: s, calls } = store({}, () => t);
    await s.activeSnapshot("sebi_ra");
    await s.activeSnapshot("sebi_ia");
    t = 5_000;
    await s.activeSnapshot("sebi_ra");
    await s.activeSnapshot("sebi_ia");
    expect(calls.length).toBe(2);
    t = 15_000; // past the 10s no-snapshot TTL, within the 60s snapshot TTL
    await s.activeSnapshot("sebi_ra");
    await s.activeSnapshot("sebi_ia");
    expect(calls.length).toBe(3);
  });
  it("SEBI lookup is scoped to the snapshot id and exact reg_no", async () => {
    const { store: s, calls } = store();
    expect(await s.sebiLookup("s-ra", "INH000000001")).toEqual({ regNo: "INH000000001", name: "Acme Research", category: "RA" });
    expect(await s.sebiLookup("s-ra-old", "INH000000001")).toBeNull();
    expect(await s.sebiLookup("s-ra", "INH000000009")).toBeNull();
    expect(calls[0].params.get("snapshot_id")).toBe("eq.s-ra");
  });
  it("RBI match by registrable domain suffix or normalised name", async () => {
    const { store: s } = store();
    expect(await s.rbiAlertMatch("s-rbi", { domain: "hi.www.octafx.com" })).toEqual({ entity: "OctaFX", website: "https://www.octafx.com" });
    expect(await s.rbiAlertMatch("s-rbi", { domain: "notocta.fx" })).toBeNull();
    expect(await s.rbiAlertMatch("s-rbi", { name: "  DREAM   trade " })).toEqual({ entity: "Dream Trade", website: "Mobile Application" });
    expect(await s.rbiAlertMatch("s-rbi", {})).toBeNull();
  });
  it("database errors throw (never 'not found'), and the pipeline turns them into ERROR", async () => {
    const { store: s } = store({ fail: true });
    await expect(s.activeSnapshot("sebi_ra")).rejects.toBeInstanceOf(RegistryStoreError);
    await expect(s.sebiLookup("s-ra", "INH000000001")).rejects.toBeInstanceOf(RegistryStoreError);
    const r = await analyze({ text: "SEBI registered INH000000001 tips" }, deps({ registry: onceSnapshotStore(s) }));
    const sebi = r.checks.find((c) => c.checkId === "sebi_register")!;
    expect(sebi.status).toBe("ERROR");
    expect(sebi.errorCode).toBe("TRANSPORT_ERROR");
    expect(r.verdict).not.toBe("NO_SIGNS_FOUND");
  });
  it("end to end: an unregistered INH number is SEBI_REG_NOT_FOUND against the active snapshot", async () => {
    const { store: s } = store();
    const r = await analyze({ text: "We are SEBI registered (INH000012345). Join our VIP group." }, deps({ registry: s }));
    const nf = r.evidence.find((e) => e.code === "SEBI_REG_NOT_FOUND")!;
    expect(nf).toBeDefined();
    expect(nf.uncappedSeverity).toBe("HARD");
    expect(nf.source.snapshotId).toBe("s-ra");
    expect(nf.finding).toContain("2026-09-25");
  });
});
