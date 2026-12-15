// §12.1a.5: the eval's registry snapshots are pinned per run. Rows are exported once, read-only, from the hosted
// active snapshots into eval/registry/<registry>.json; the eval loads them into an in-memory store that must answer
// exactly as the production SupabaseRegistryStore does. Offline: a fake PostgREST stands in for Supabase.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exportPinned, loadPinnedRegistry, parsePinnedFile, pinnedStore, serializePinned, type PinnedFile } from "../lib/eval/registry";
import { analyze } from "../lib/pipeline";
import { canonicalHash } from "../lib/pipeline/checks/common";
import type { RegistryId } from "../lib/pipeline/checks/registry";
import { SupabaseRegistryStore } from "../lib/server/registryStore";
import { createServerSupabase } from "../lib/server/supabase";
import { deps } from "./helpers";

type Row = Record<string, unknown>;

/** Fake PostgREST: eq / in filters, order, offset, limit; records every request (method and table). */
function fakePostgrest(tables: Record<string, Row[]>, opts: { fail?: string } = {}) {
  const calls: { method: string; table: string; params: URLSearchParams }[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const table = url.pathname.replace("/rest/v1/", "");
    calls.push({ method: init?.method ?? "GET", table, params: url.searchParams });
    if (opts.fail === table) return new Response(JSON.stringify({ message: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
    let rows = [...(tables[table] ?? [])];
    for (const [k, v] of url.searchParams) {
      if (["select", "limit", "offset", "order"].includes(k)) continue;
      if (v.startsWith("eq.")) rows = rows.filter((r) => String(r[k]) === v.slice(3));
      else if (v.startsWith("in.(")) {
        const set = v.slice(4, -1).split(",").map((x) => x.replace(/^"|"$/g, ""));
        rows = rows.filter((r) => set.includes(String(r[k])));
      }
    }
    const order = url.searchParams.get("order");
    if (order) {
      const col = order.split(".")[0];
      rows.sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : String(a[col]) > String(b[col]) ? 1 : 0));
    }
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limit = url.searchParams.get("limit");
    rows = rows.slice(offset, limit ? offset + Number(limit) : undefined);
    const cols = url.searchParams.get("select")?.split(",").map((c) => c.trim());
    const out = cols ? rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null]))) : rows;
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, calls, db: createServerSupabase("https://proj.supabase.co", "sb_secret_test", fetchImpl) };
}

const SNAPS: Row[] = [
  { id: "s-ra", registry: "sebi_ra", status: "active", source_url: "https://www.sebi.gov.in/x", publisher_as_of: "2026-09-25", last_retrieved_at: "2026-11-28T09:00:00Z", validated_extractor_version: "extract-1.0.0", row_count: 3 },
  { id: "s-ra-old", registry: "sebi_ra", status: "superseded", source_url: "https://www.sebi.gov.in/x", publisher_as_of: "2026-06-01", last_retrieved_at: "2026-06-02T00:00:00Z", validated_extractor_version: "extract-1.0.0", row_count: 1 },
  { id: "s-rbi", registry: "rbi_alert", status: "active", source_url: "https://rbi.org.in/scripts/Bs_viewcontent.aspx?Id=4235", publisher_as_of: null, last_retrieved_at: "2026-11-28T09:30:00Z", validated_extractor_version: null, row_count: 3 },
];
const TABLES: Record<string, Row[]> = {
  registry_snapshots: SNAPS,
  registry_sebi: [
    { snapshot_id: "s-ra", reg_no: "INH000000003", name: "Gamma Research", category: "RA" },
    { snapshot_id: "s-ra", reg_no: "INH000000001", name: "Acme Research", category: "RA" },
    { snapshot_id: "s-ra", reg_no: "INH000000002", name: "Beta Advisors | Beta Adv", category: "RA" },
    { snapshot_id: "s-ra-old", reg_no: "INH000000009", name: "Old Only", category: "RA" },
  ],
  registry_rbi_alert: [
    { id: 2, snapshot_id: "s-rbi", name: "Dream Trade", website: "Mobile Application", name_normalised: "dream trade", domain_normalised: null },
    { id: 1, snapshot_id: "s-rbi", name: "OctaFX", website: "https://www.octafx.com", name_normalised: "octafx", domain_normalised: "octafx.com" },
    { id: 3, snapshot_id: "s-rbi", name: "Alpari", website: "https://alpari.com", name_normalised: "alpari", domain_normalised: "alpari.com" },
  ],
};
const AT = "2026-12-15T10:00:00.000Z";

async function exportAll(tables = TABLES, pageSize?: number) {
  const f = fakePostgrest(tables);
  const files: PinnedFile[] = [];
  for (const r of ["sebi_ia", "sebi_ra", "sebi_broker", "sebi_pms", "rbi_alert"] as RegistryId[]) {
    const p = await exportPinned(f.db, r, AT, pageSize);
    if (p) files.push(p);
  }
  return { files, calls: f.calls };
}

describe("exportPinned (read-only export of the hosted active snapshots)", () => {
  it("exports only the ACTIVE snapshot's rows, in a stable order, with a row hash", async () => {
    const { files } = await exportAll();
    expect(files.map((f) => f.registry)).toEqual(["sebi_ra", "rbi_alert"]);
    const ra = files[0];
    expect(ra.snapshot.id).toBe("s-ra");
    expect(ra.rows.map((r) => (r as { reg_no: string }).reg_no)).toEqual(["INH000000001", "INH000000002", "INH000000003"]);
    expect(ra.row_count).toBe(3);
    expect(ra.rows_sha256).toBe(canonicalHash(ra.rows));
    expect(ra.exported_at).toBe(AT);
    expect(files[1].rows.map((r) => (r as { name: string }).name)).toEqual(["OctaFX", "Dream Trade", "Alpari"]); // by id
  });
  it("pages through large snapshots", async () => {
    const { files, calls } = await exportAll(TABLES, 2);
    expect(files[0].rows).toHaveLength(3);
    expect(calls.filter((c) => c.table === "registry_sebi").length).toBeGreaterThanOrEqual(2);
  });
  it("only ever reads (GET): never writes to the hosted database", async () => {
    const { calls } = await exportAll();
    expect(calls.length).toBeGreaterThan(0);
    expect(new Set(calls.map((c) => c.method))).toEqual(new Set(["GET"]));
  });
  it("refuses an export whose row count differs from the snapshot's recorded row_count", async () => {
    const short = { ...TABLES, registry_sebi: TABLES.registry_sebi.slice(1) };
    const f = fakePostgrest(short);
    await expect(exportPinned(f.db, "sebi_ra", AT)).rejects.toThrow(/row_count/);
  });
  it("database errors throw; they are never an empty export", async () => {
    const f = fakePostgrest(TABLES, { fail: "registry_sebi" });
    await expect(exportPinned(f.db, "sebi_ra", AT)).rejects.toThrow();
  });
});

describe("parsePinnedFile", () => {
  const good = async () => (await exportAll()).files[0];
  it("accepts an exported file round-tripped through JSON", async () => {
    const f = await good();
    expect(parsePinnedFile("sebi_ra", JSON.parse(serializePinned(f)))).toEqual({ ok: true, file: f });
  });
  it.each([
    ["a file for another registry", (f: PinnedFile) => f, "sebi_ia" as RegistryId, /registry/],
    ["edited rows (hash mismatch)", (f: PinnedFile) => ({ ...f, rows: [...f.rows.slice(1), f.rows[0]] }), "sebi_ra" as RegistryId, /rows_sha256/],
    ["a dropped row (count mismatch)", (f: PinnedFile) => { const rows = f.rows.slice(1); return { ...f, rows, rows_sha256: canonicalHash(rows) }; }, "sebi_ra" as RegistryId, /row_count/],
    ["a duplicate reg_no", (f: PinnedFile) => { const rows = [...f.rows, f.rows[0]]; return { ...f, rows, row_count: rows.length, rows_sha256: canonicalHash(rows) }; }, "sebi_ra" as RegistryId, /duplicate/],
    ["an unknown format", (f: PinnedFile) => ({ ...f, format: "other" }), "sebi_ra" as RegistryId, /format/],
    ["an empty snapshot", (f: PinnedFile) => ({ ...f, rows: [], row_count: 0, rows_sha256: canonicalHash([]) }), "sebi_ra" as RegistryId, /rows/],
  ])("rejects %s", async (_name, mutate, registry, msg) => {
    const r = parsePinnedFile(registry, JSON.parse(JSON.stringify(mutate(await good()))));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(msg);
  });
  it("rejects RBI rows in a SEBI file", async () => {
    const rbi = (await exportAll()).files[1];
    const r = parsePinnedFile("sebi_ra", { ...rbi, registry: "sebi_ra" });
    expect(r.ok).toBe(false);
  });
});

describe("pinnedStore answers exactly like SupabaseRegistryStore", () => {
  it("same snapshot metadata and lookups for the same rows", async () => {
    const live = new SupabaseRegistryStore(fakePostgrest(TABLES).db);
    const pinned = pinnedStore((await exportAll()).files);
    for (const r of ["sebi_ia", "sebi_ra", "sebi_broker", "sebi_pms", "rbi_alert"] as RegistryId[]) {
      expect(await pinned.activeSnapshot(r), r).toEqual(await live.activeSnapshot(r));
    }
    for (const [id, reg] of [["s-ra", "INH000000001"], ["s-ra", "INH000000002"], ["s-ra", "INH000000404"], ["nope", "INH000000001"]]) {
      expect(await pinned.sebiLookup(id, reg), `${id} ${reg}`).toEqual(await live.sebiLookup(id, reg));
    }
    // The one intended difference: only the active snapshot is pinned. Production can still read a superseded
    // snapshot's rows (its id may come from the short snapshot cache); the eval only ever looks up the pinned id.
    expect(await live.sebiLookup("s-ra-old", "INH000000009")).not.toBeNull();
    expect(await pinned.sebiLookup("s-ra-old", "INH000000009")).toBeNull();
    const queries = [{ domain: "hi.www.octafx.com" }, { domain: "https://alpari.com/x" }, { domain: "notocta.fx" }, { domain: "Mobile Application" }, { name: "  DREAM   trade " }, { name: "octa fx" }, { name: "" }, {}];
    for (const q of queries) {
      expect(await pinned.rbiAlertMatch("s-rbi", q), JSON.stringify(q)).toEqual(await live.rbiAlertMatch("s-rbi", q));
      expect(await pinned.rbiAlertMatch("other", q), JSON.stringify(q)).toBeNull();
    }
  });
  it("end to end: the pipeline finds an unregistered INH number against the pinned snapshot", async () => {
    const pinned = pinnedStore((await exportAll()).files);
    const r = await analyze({ text: "We are SEBI registered (INH000012345). Join our VIP group." }, deps({ registry: pinned }));
    const nf = r.evidence.find((e) => e.code === "SEBI_REG_NOT_FOUND")!;
    expect(nf.source.snapshotId).toBe("s-ra");
    expect(r.checks.find((c) => c.checkId === "sebi_register")?.status).not.toBe("ERROR");
  });
});

describe("loadPinnedRegistry", () => {
  const dirWith = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "pinned-"));
    mkdirSync(dir, { recursive: true });
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    return dir;
  };
  it("loads the files present and lists the registries with no pinned file", async () => {
    const { files } = await exportAll();
    const dir = dirWith(Object.fromEntries(files.map((f) => [`${f.registry}.json`, serializePinned(f)])));
    const r = loadPinnedRegistry(dir);
    expect(r.errors).toEqual([]);
    expect(r.files.map((f) => f.registry).sort()).toEqual(["rbi_alert", "sebi_ra"]);
    expect(r.missing).toEqual(["sebi_ia", "sebi_broker", "sebi_pms"]);
    expect((await r.store.activeSnapshot("sebi_ra"))?.id).toBe("s-ra");
    expect(await r.store.activeSnapshot("sebi_ia")).toBeNull(); // → NO_ACTIVE_SNAPSHOT ERROR, as in production
  });
  it("reports invalid JSON and invalid files as errors (the eval fails on them)", async () => {
    const { files } = await exportAll();
    const dir = dirWith({ "sebi_ra.json": "{not json", "rbi_alert.json": serializePinned({ ...files[1], rows_sha256: "0".repeat(64) }) });
    const r = loadPinnedRegistry(dir);
    expect(r.errors).toHaveLength(2);
    expect(r.errors.join("\n")).toMatch(/sebi_ra\.json/);
    expect(r.errors.join("\n")).toMatch(/rbi_alert\.json/);
  });
  it("a missing directory means nothing is pinned (every registry missing), not a crash", () => {
    const r = loadPinnedRegistry(join(tmpdir(), "does-not-exist-pinned-registry"));
    expect(r.errors).toEqual([]);
    expect(r.missing).toHaveLength(5);
  });
});
