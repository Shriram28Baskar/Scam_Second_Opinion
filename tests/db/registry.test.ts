// Spec §8.1 database tests (lifecycle, immutability, floor constraint, RLS/privileges), run on
// PGlite (Postgres 17). Concurrency tests need two real sessions and are NOT covered here.
import { readFileSync } from "node:fs";
import type { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { planIngest } from "../../lib/registry/ingest";
import { domainCandidates, normaliseEntityName } from "../../lib/registry/normalise";
import { activate, asRole, freshDb, hex, rbiRows, sebiRows, stage } from "./pg";

let db: PGlite;
beforeEach(async () => {
  db = await freshDb();
});

const status = async (id: string) => (await db.query<{ status: string }>("select status from registry_snapshots where id=$1", [id])).rows[0]?.status;
const SEBI = { url: "https://www.sebi.gov.in/x", extractor: "extract-1.0.0" };

describe("lifecycle (§6.3a.3)", () => {
  it("fresh → validated → activated; same content → duplicate", async () => {
    const a = await stage(db, "rbi_alert", hex("a"), rbiRows(3));
    expect(a).toMatchObject({ outcome: "staged", status: "validated", baseline_snapshot_id: null });
    expect(await activate(db, a.snapshot_id)).toBe("activated");
    expect((await stage(db, "rbi_alert", hex("a"), rbiRows(3))).outcome).toBe("duplicate");
  });
  it("shrink → pending_review SHRINK; activation refused; approval needs a person", async () => {
    const a = await stage(db, "rbi_alert", hex("a"), rbiRows(3));
    await activate(db, a.snapshot_id);
    const s = await stage(db, "rbi_alert", hex("b"), rbiRows(2));
    expect(s).toMatchObject({ status: "pending_review", pending_reason: "SHRINK", baseline_snapshot_id: a.snapshot_id });
    await expect(activate(db, s.snapshot_id)).rejects.toThrow(/expected validated/);
    await expect(db.query("update registry_snapshots set status='validated' where id=$1", [s.snapshot_id])).rejects.toThrow(/approval/);
    await db.query("update registry_snapshots set status='validated', approved_by='owner', approved_at=now() where id=$1", [s.snapshot_id]);
    expect(await activate(db, s.snapshot_id)).toBe("activated");
    expect(await status(a.snapshot_id)).toBe("superseded");
  });
  it("empty or unparsable → rejected; the same rejected content → previously_rejected", async () => {
    expect((await stage(db, "rbi_alert", hex("c"), [])).status).toBe("rejected");
    expect((await stage(db, "rbi_alert", hex("d"), null, { parseOk: false })).status).toBe("rejected");
    expect((await stage(db, "rbi_alert", hex("d"), null, { parseOk: false })).outcome).toBe("previously_rejected");
  });
  it("JSON null rows are treated as no rows", async () => {
    const r = await db.query<{ r: { status: string } }>(
      `select stage_registry_snapshot('rbi_alert','https://rbi.org.in/x','PRIMARY_OFFICIAL','h',null,$1,true,'null'::jsonb,null,null,'{}'::jsonb,'t') as r`,
      [hex("e")],
    );
    expect(r.rows[0].r.status).toBe("rejected");
  });
  it("rejects unknown registries and malformed hashes", async () => {
    await expect(stage(db, "sebi_xx", hex("a"), [])).rejects.toThrow(/unknown registry/);
    await expect(stage(db, "rbi_alert", "ABC", [])).rejects.toThrow(/sha256/);
  });
});

describe("SEBI format gate and extractor version", () => {
  it("format-invalid → pending_review FORMAT_CHECK_FAILED, never approvable", async () => {
    const f = await stage(db, "sebi_ra", hex("e"), sebiRows(2), { ...SEBI, format: false });
    expect(f).toMatchObject({ status: "pending_review", pending_reason: "FORMAT_CHECK_FAILED" });
    await expect(db.query("update registry_snapshots set status='validated', approved_by='o', approved_at=now() where id=$1", [f.snapshot_id])).rejects.toThrow(/not approvable/);
  });
  it("extractor mismatch → rejected_extractor_mismatch; missing extractor raises and changes nothing", async () => {
    const s1 = await stage(db, "sebi_ra", hex("f"), sebiRows(2), { ...SEBI, format: true });
    expect(s1.status).toBe("validated");
    expect(await activate(db, s1.snapshot_id, "extract-2.0.0")).toBe("rejected_extractor_mismatch");
    expect(await status(s1.snapshot_id)).toBe("rejected");
    const s2 = await stage(db, "sebi_ra", hex("1"), sebiRows(2), { ...SEBI, format: true });
    await expect(activate(db, s2.snapshot_id, null)).rejects.toThrow(/extractor version is required/);
    expect(await status(s2.snapshot_id)).toBe("validated");
    expect(await activate(db, s2.snapshot_id, "extract-1.0.0")).toBe("activated");
  });
  it("validated_extractor_version cannot change without a passing format check", async () => {
    const f = await stage(db, "sebi_ra", hex("2"), sebiRows(1), { ...SEBI, format: false });
    await expect(db.query("update registry_snapshots set validated_extractor_version='x', format_check_passed=false where id=$1", [f.snapshot_id])).rejects.toThrow();
  });
});

describe("stale baseline", () => {
  it("C validated against A; B activated first → C rejected_stale_baseline, B stays active", async () => {
    const a = await stage(db, "rbi_alert", hex("a"), rbiRows(3));
    await activate(db, a.snapshot_id);
    const c = await stage(db, "rbi_alert", hex("b"), rbiRows(5));
    const b = await stage(db, "rbi_alert", hex("c"), rbiRows(6));
    expect(await activate(db, b.snapshot_id)).toBe("activated");
    expect(await activate(db, c.snapshot_id)).toBe("rejected_stale_baseline");
    expect([await status(c.snapshot_id), await status(b.snapshot_id), await status(a.snapshot_id)]).toEqual(["rejected", "active", "superseded"]);
    const why = await db.query<{ r: string }>("select validation_report->'activation_refused'->>'reason' r from registry_snapshots where id=$1", [c.snapshot_id]);
    expect(why.rows[0].r).toBe("rejected_stale_baseline");
    const n = await db.query<{ n: number }>("select count(*)::int n from registry_snapshots where registry='rbi_alert' and status='active'");
    expect(n.rows[0].n).toBe(1);
  });
});

describe("immutability (D6)", () => {
  it("illegal transitions, deletes, identity edits, row writes and TRUNCATE all raise", async () => {
    const a = await stage(db, "rbi_alert", hex("a"), rbiRows(3));
    await activate(db, a.snapshot_id);
    const b = await stage(db, "rbi_alert", hex("b"), rbiRows(4));
    await activate(db, b.snapshot_id);
    await expect(db.query("update registry_snapshots set status='validated' where id=$1", [b.snapshot_id])).rejects.toThrow(/illegal/);
    await expect(db.query("update registry_snapshots set status='active' where id=$1", [a.snapshot_id])).rejects.toThrow(/illegal/);
    await expect(db.query("delete from registry_snapshots where id=$1", [b.snapshot_id])).rejects.toThrow(/cannot be deleted/);
    await expect(db.query("update registry_snapshots set file_sha256=$2 where id=$1", [b.snapshot_id, hex("9")])).rejects.toThrow(/immutable/);
    await expect(db.query("insert into registry_rbi_alert (snapshot_id, name, name_normalised) values ($1,'x','x')", [b.snapshot_id])).rejects.toThrow(/staged/);
    await expect(db.query("update registry_rbi_alert set name='y' where snapshot_id=$1", [b.snapshot_id])).rejects.toThrow();
    await expect(db.query("delete from registry_rbi_alert where snapshot_id=$1", [b.snapshot_id])).rejects.toThrow(/immutable/);
    await db.query("delete from registry_rbi_alert where snapshot_id=$1", [a.snapshot_id]); // unreferenced superseded: allowed
    for (const t of ["registry_snapshots", "registry_rbi_alert", "registry_sebi", "check_registry_snapshots"]) {
      await expect(db.query(`truncate ${t} cascade`)).rejects.toThrow(/not allowed/);
    }
  });
});

describe("checks floor constraint (§6.5 P1 in the database)", () => {
  const cols = "input_type, verdict, floor_verdict, coverage, coverage_complete, versions, evidence_schema_version";
  const ins = (v: string | null, f: string, extra = "") =>
    db.query<{ id: string }>(`insert into checks (${cols}${extra ? ", awaiting_confirmation" : ""}) values ('text', $1, $2, '{}'::jsonb, true, '{}'::jsonb, 'ev-1'${extra}) returning id`, [v, f]);
  it("verdict ≥ floor; unknown or NULL verdicts raise", async () => {
    await ins("SCAM", "LIKELY_SCAM");
    await expect(ins("CANT_VERIFY", "SCAM")).rejects.toThrow(/checks_verdict_ge_floor/);
    await expect(ins("SAFE", "NO_SIGNS_FOUND")).rejects.toThrow(/check constraint/);
    await expect(ins(null, "NO_SIGNS_FOUND")).rejects.toThrow(/null value/);
  });
  it("awaiting-confirmation rows and the single resolving UPDATE satisfy every constraint", async () => {
    const { rows } = await ins("LIKELY_SCAM", "LIKELY_SCAM", ", true");
    await db.query("update checks set verdict='SCAM', floor_verdict='SCAM', awaiting_confirmation=false where id=$1", [rows[0].id]);
    await expect(db.query("update checks set verdict='CANT_VERIFY' where id=$1", [rows[0].id])).rejects.toThrow(/checks_verdict_ge_floor/);
  });
  it("rows of a snapshot referenced by a check cannot be deleted", async () => {
    const a = await stage(db, "rbi_alert", hex("a"), rbiRows(1));
    await activate(db, a.snapshot_id);
    const b = await stage(db, "rbi_alert", hex("b"), rbiRows(2));
    await activate(db, b.snapshot_id); // a is now superseded
    const { rows } = await ins("SCAM", "SCAM");
    await db.query("insert into check_registry_snapshots values ($1,$2)", [rows[0].id, a.snapshot_id]);
    await expect(db.query("delete from registry_rbi_alert where snapshot_id=$1", [a.snapshot_id])).rejects.toThrow(/referenced by checks/);
  });
});

describe("least privilege", () => {
  const tables = ["registry_snapshots", "registry_sebi", "registry_rbi_alert", "check_registry_snapshots", "checks", "cases", "users", "circles", "circle_members", "alerts", "processed_messages", "rate_limits"];
  for (const role of ["anon", "authenticated"]) {
    it(`${role}: every table and function is denied`, async () => {
      for (const t of tables) await expect(asRole(db, role, () => db.query(`select 1 from ${t} limit 1`))).rejects.toThrow(/permission denied/);
      for (const fn of ["activate_registry_snapshot('00000000-0000-0000-0000-000000000000'::uuid, null)", "rate_limit_hit('k', 60, 1)"]) {
        await expect(asRole(db, role, () => db.query(`select ${fn}`))).rejects.toThrow(/permission denied/);
      }
      await expect(asRole(db, role, () => stage(db, "rbi_alert", hex("a"), []))).rejects.toThrow(/permission denied/);
    });
  }
  it("service_role can ingest and activate, but cannot TRUNCATE registry tables", async () => {
    await asRole(db, "service_role", async () => {
      const a = await stage(db, "rbi_alert", hex("a"), rbiRows(2));
      expect(await activate(db, a.snapshot_id)).toBe("activated");
      await expect(db.query("truncate registry_sebi")).rejects.toThrow(/permission denied|not allowed/);
    });
  });
  it("exactly one overload of each function, all with a pinned search_path", async () => {
    const r = await db.query<{ proname: string; n: number; pinned: boolean }>(
      `select proname, count(*)::int n, bool_and(coalesce(array_to_string(proconfig, ','), '') like '%search_path=public%') pinned
         from pg_proc where pronamespace = 'public'::regnamespace group by proname order by proname`,
    );
    for (const row of r.rows) {
      expect(row.n, row.proname).toBe(1);
      expect(row.pinned, row.proname).toBe(true);
    }
  });
  it("rate_limit_hit allows up to the limit, then refuses", async () => {
    const r = await db.query<{ a: boolean; b: boolean; c: boolean }>("select rate_limit_hit('z', 3600, 2) a, rate_limit_hit('z', 3600, 2) b, rate_limit_hit('z', 3600, 2) c");
    expect(r.rows[0]).toEqual({ a: true, b: true, c: false });
  });
});

describe("end to end: live RBI page → planIngest → SQL → lookups", () => {
  it("stages, activates, dedupes and answers the store's queries", async () => {
    const bytes = readFileSync(new URL("../fixtures/registries/rbi_alert_list.2026-11-28.html", import.meta.url));
    const a = planIngest({ registry: "rbi_alert", bytes, sourceUrl: "https://rbi.org.in/scripts/Bs_viewcontent.aspx?Id=4235" });
    const run = () =>
      db.query<{ r: { outcome: string; snapshot_id: string; status: string } }>(`select stage_registry_snapshot($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11::jsonb,$12) as r`, [
        a.p_registry, a.p_source_url, a.p_source_tier, a.p_sources_json_hash, a.p_publisher_as_of, a.p_file_sha256, a.p_parse_ok, JSON.stringify(a.p_rows), a.p_format_check_passed, a.p_extractor_version, JSON.stringify(a.p_validation_report), a.p_ingest_script_version,
      ]);
    const s = (await run()).rows[0].r;
    expect(s.status).toBe("validated");
    expect(await activate(db, s.snapshot_id)).toBe("activated");
    expect((await run()).rows[0].r.outcome).toBe("duplicate");
    const hdr = (await db.query<{ row_count: number; d: string }>("select row_count, publisher_as_of::text d from registry_snapshots where id=$1", [s.snapshot_id])).rows[0];
    expect(hdr).toEqual({ row_count: 97, d: "2025-11-19" });
    const byDomain = async (h: string) => (await db.query<{ name: string }>("select name from registry_rbi_alert where snapshot_id=$1 and domain_normalised = any($2::text[]) limit 1", [s.snapshot_id, domainCandidates(h)])).rows[0]?.name ?? null;
    expect(await byDomain("hi.octafx.com")).toBe("OctaFX");
    expect(await byDomain("zerodha.com")).toBeNull();
    const byName = await db.query<{ name: string }>("select name from registry_rbi_alert where snapshot_id=$1 and name_normalised=$2", [s.snapshot_id, normaliseEntityName("dream TRADE")]);
    expect(byName.rows[0]?.name).toBe("Dream Trade");
  });
});

describe("0003 chat state", () => {
  it("chat_sessions: keyed by a 64-hex user key, server-only, purged after expiry", async () => {
    await expect(db.query("insert into chat_sessions (user_key, session, expires_at) values ('919876543210', '{}'::jsonb, now())")).rejects.toThrow(/check constraint/);
    await db.query("insert into chat_sessions (user_key, session, expires_at) values ($1, '{\"lang\":\"ta\"}'::jsonb, now() - interval '1 hour')", [hex("a")]);
    await db.query("insert into chat_sessions (user_key, session, expires_at) values ($1, '{}'::jsonb, now() + interval '1 hour')", [hex("b")]);
    await db.query("insert into processed_messages (provider, message_id, received_at) values ('whatsapp','old', now() - interval '30 days'), ('whatsapp','new', now())");
    const purged = await db.query<{ r: { sessions: number; processed_messages: number } }>("select purge_expired_chat_state() as r");
    expect(purged.rows[0].r).toEqual({ sessions: 1, processed_messages: 1 });
    for (const role of ["anon", "authenticated"]) {
      await expect(asRole(db, role, () => db.query("select 1 from chat_sessions"))).rejects.toThrow(/permission denied/);
      await expect(asRole(db, role, () => db.query("select purge_expired_chat_state()"))).rejects.toThrow(/permission denied/);
    }
  });
  it("processed_messages: the same provider message id can be claimed once", async () => {
    await db.query("insert into processed_messages (provider, message_id) values ('telegram','u1')");
    await expect(db.query("insert into processed_messages (provider, message_id) values ('telegram','u1')")).rejects.toThrow(/duplicate key/);
  });
});
