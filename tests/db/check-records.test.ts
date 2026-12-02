// G2 on real SQL (0005 on PGlite): redacted check records, case threads (§6.6 case key), registry
// snapshot links (§6.3a.12), alerts.case_id, "delete my data" with checks present, and retention (§11).
import { describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { activate, asRole, freshDb, hex, rbiRows, stage } from "./pg";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const ek = (c: string) => `ek:${c.repeat(64)}`;

function check(over: Record<string, unknown> = {}) {
  return {
    channel_message_id: null,
    input_type: "text",
    lang: "en",
    forwarded: false,
    text_redacted: "Share the OTP [redacted] now",
    verdict: "SCAM",
    floor_verdict: "SCAM",
    floor_reasons: ["HARD:OTP_REQUEST"],
    risk_score: 90,
    llm_self_confidence: 0.9,
    emergency: false,
    evidence: [],
    tactics: [],
    model_info: { provider: "gemini", modelId: "m" },
    check_results: [],
    coverage: { complete: true, incomplete: [] },
    coverage_complete: true,
    contradictions: [],
    missing_evidence: [],
    versions: { pipelineVersion: "p", registrySnapshotIds: [] },
    evidence_schema_version: "e1",
    awaiting_confirmation: false,
    latency_ms: 120,
    scam_type: "kyc_block",
    ...over,
  };
}

async function record(db: PGlite, args: { channel?: string | null; key?: string | null; check?: Record<string, unknown>; keys?: string[]; now?: number; days?: number }) {
  return asRole(db, "service_role", async () => {
    const r = await db.query<{ r: { check_id: string; case_id: string | null; user_id: string | null } }>(
      "select record_check(p_channel => $1, p_user_key => $2, p_check => $3::jsonb, p_entity_keys => $4::text[], p_now => $5::timestamptz, p_retention_days => $6) as r",
      [args.channel ?? null, args.key ?? null, JSON.stringify(args.check ?? check()), args.keys ?? [], iso(args.now ?? T0), args.days ?? 30],
    );
    return r.rows[0].r;
  });
}

const count = async (db: PGlite, sql: string) => Number((await db.query<{ n: number }>(sql)).rows[0].n);

describe("record_check (G2)", () => {
  it("stores a web check without a user or case, with its manifest", async () => {
    const db = await freshDb();
    const r = await record(db, { check: check({ input_type: "web" }) });
    expect(r.user_id).toBeNull();
    expect(r.case_id).toBeNull();
    const row = (await db.query<{ verdict: string; floor_verdict: string; versions: unknown; expires_at: Date }>("select verdict, floor_verdict, versions, expires_at from checks")).rows[0];
    expect(row.verdict).toBe("SCAM");
    expect(row.versions).toMatchObject({ pipelineVersion: "p" });
    expect(new Date(row.expires_at).getTime()).toBe(T0 + 30 * DAY);
  });

  it("creates the chat user on first check and threads checks that share an entity key into one case", async () => {
    const db = await freshDb();
    const key = "a".repeat(64);
    const a = await record(db, { channel: "whatsapp", key, keys: [ek("1"), ek("2")] });
    const b = await record(db, { channel: "whatsapp", key, keys: [ek("2"), ek("3")], now: T0 + DAY, check: check({ verdict: "LIKELY_SCAM", floor_verdict: "CANT_VERIFY", risk_score: 95 }) });
    const c = await record(db, { channel: "whatsapp", key, keys: [ek("9")], now: T0 + 2 * DAY });
    expect(a.user_id).toBeTruthy();
    expect(b.user_id).toBe(a.user_id);
    expect(b.case_id).toBe(a.case_id);
    expect(c.case_id).not.toBe(a.case_id);
    const kase = (await db.query<{ entity_keys: string[]; verdict: string; max_score: number }>("select entity_keys, verdict, max_score from cases where id = $1", [a.case_id])).rows[0];
    expect([...kase.entity_keys].sort()).toEqual([ek("1"), ek("2"), ek("3")]);
    expect(kase.verdict).toBe("SCAM"); // the case keeps its highest verdict
    expect(kase.max_score).toBe(95);
  });

  it("never joins another elder's case, a case older than 30 days, or a closed case", async () => {
    const db = await freshDb();
    const a = await record(db, { channel: "whatsapp", key: "a".repeat(64), keys: [ek("1")] });
    const other = await record(db, { channel: "whatsapp", key: "b".repeat(64), keys: [ek("1")] });
    expect(other.case_id).not.toBe(a.case_id);
    const late = await record(db, { channel: "whatsapp", key: "a".repeat(64), keys: [ek("1")], now: T0 + 31 * DAY });
    expect(late.case_id).not.toBe(a.case_id);
    await db.query("update cases set status = 'closed' where id = $1", [late.case_id]);
    const afterClose = await record(db, { channel: "whatsapp", key: "a".repeat(64), keys: [ek("1")], now: T0 + 32 * DAY });
    expect(afterClose.case_id).not.toBe(late.case_id);
  });

  it("is idempotent on channel_message_id (webhook retries)", async () => {
    const db = await freshDb();
    const a = await record(db, { channel: "telegram", key: "c".repeat(64), check: check({ channel_message_id: "u42" }), keys: [ek("1")] });
    const b = await record(db, { channel: "telegram", key: "c".repeat(64), check: check({ channel_message_id: "u42" }), keys: [ek("1")] });
    expect(b.check_id).toBe(a.check_id);
    expect(await count(db, "select count(*) as n from checks")).toBe(1);
  });

  it("links the registry snapshots the verdict used, which then cannot be deleted (§6.3a.12, D6)", async () => {
    const db = await freshDb();
    const s = await stage(db, "rbi_alert", hex("1"), rbiRows(3));
    expect(await activate(db, s.snapshot_id)).toBe("activated");
    const r = await record(db, { check: check({ versions: { pipelineVersion: "p", registrySnapshotIds: [s.snapshot_id] } }) });
    expect((await db.query("select * from check_registry_snapshots where check_id = $1 and snapshot_id = $2", [r.check_id, s.snapshot_id])).rows).toHaveLength(1);
    await expect(db.query("delete from registry_snapshots where id = $1", [s.snapshot_id])).rejects.toThrow();
  });

  it("refuses a verdict below its floor and unknown verdict strings (spec §8.1 constraints)", async () => {
    const db = await freshDb();
    await expect(record(db, { check: check({ verdict: "CANT_VERIFY", floor_verdict: "SCAM" }) })).rejects.toThrow();
    await expect(record(db, { check: check({ verdict: "SAFE" }) })).rejects.toThrow();
    await expect(record(db, { check: check({ input_type: "fax" }) })).rejects.toThrow();
  });

  it("refuses a malformed user key or entity key (never a raw id)", async () => {
    const db = await freshDb();
    await expect(record(db, { channel: "whatsapp", key: "919876543210" })).rejects.toThrow();
    await expect(record(db, { channel: "whatsapp", key: "a".repeat(64), keys: ["9876543210"] })).rejects.toThrow();
  });

  it("anon and authenticated cannot call record_check or purge_expired", async () => {
    const db = await freshDb();
    for (const role of ["anon", "authenticated"]) {
      await expect(asRole(db, role, () => db.query("select record_check(null, null, '{}'::jsonb, '{}'::text[], now(), 30)"))).rejects.toThrow();
      await expect(asRole(db, role, () => db.query("select purge_expired(now(), 30)"))).rejects.toThrow();
    }
  });
});

describe("alerts.case_id (G2)", () => {
  it("g_insert_alert stores the case, and a re-alert of the same incident inherits it", async () => {
    const db = await freshDb();
    const r = await record(db, { channel: "whatsapp", key: "a".repeat(64), keys: [ek("1")] });
    const guardian = (await db.query<{ id: string }>("insert into users (channel, channel_user_key) values ('telegram', $1) returning id", ["d".repeat(64)])).rows[0].id;
    const circle = (await db.query<{ id: string }>("insert into circles (elder_id) values ($1) returning id", [r.user_id])).rows[0].id;
    const incident = "11111111-1111-4111-8111-111111111111";
    const ins = (id: string, attempt: number, kase: string | null) =>
      asRole(db, "service_role", () =>
        db.query(
          "select g_insert_alert(p_id => $1, p_incident => $2, p_circle => $3, p_guardian => $4, p_level => 'URGENT', p_attempt => $5, p_channel => 'telegram', p_mode => 'freeform', p_provider_message_id => null, p_error_code => null, p_sent_at => now(), p_latency_ms => 10, p_content => '{}'::jsonb, p_case => $6)",
          [id, incident, circle, guardian, attempt, kase],
        ),
      );
    await ins("22222222-2222-4222-8222-222222222222", 1, r.case_id);
    await ins("33333333-3333-4333-8333-333333333333", 2, null);
    const rows = (await db.query<{ case_id: string }>("select case_id from alerts order by attempt")).rows;
    expect(rows.map((x) => x.case_id)).toEqual([r.case_id, r.case_id]);
  });
});

describe("delete my data and retention (G2, §11)", () => {
  it("g_delete_user removes the user's checks and cases (it failed on the FK before 0005)", async () => {
    const db = await freshDb();
    await record(db, { channel: "whatsapp", key: "a".repeat(64), keys: [ek("1")] });
    await record(db, { channel: "whatsapp", key: "b".repeat(64), keys: [ek("1")] });
    const ok = await asRole(db, "service_role", () => db.query<{ r: boolean }>("select g_delete_user('whatsapp', $1) as r", ["a".repeat(64)]));
    expect(ok.rows[0].r).toBe(true);
    expect(await count(db, "select count(*) as n from checks")).toBe(1);
    expect(await count(db, "select count(*) as n from cases")).toBe(1);
  });

  it("purge_expired deletes expired checks, then empty cases, old rate-limit windows and old alerts; keeps the rest", async () => {
    const db = await freshDb();
    const s = await stage(db, "rbi_alert", hex("2"), rbiRows(2));
    await activate(db, s.snapshot_id);
    const old = await record(db, { channel: "whatsapp", key: "a".repeat(64), keys: [ek("1")], check: check({ versions: { registrySnapshotIds: [s.snapshot_id] } }) });
    const fresh = await record(db, { channel: "whatsapp", key: "a".repeat(64), keys: [ek("7")], now: T0 + 20 * DAY });
    await db.query("insert into rate_limits (key, window_start, count) values ('rl:old', $1, 1), ('rl:new', $2, 1)", [iso(T0 + 29 * DAY), iso(T0 + 31 * DAY - 60_000)]);
    const out = await asRole(db, "service_role", () => db.query<{ r: Record<string, number> }>("select purge_expired($1::timestamptz, 30) as r", [iso(T0 + 31 * DAY)]));
    expect(out.rows[0].r).toMatchObject({ checks: 1, cases: 1, rate_limits: 1 });
    expect((await db.query("select id from checks")).rows).toEqual([{ id: fresh.check_id }]);
    expect((await db.query("select id from cases")).rows).toEqual([{ id: fresh.case_id }]);
    expect((await db.query("select key from rate_limits")).rows).toEqual([{ key: "rl:new" }]);
    // The link rows went with the check, so the snapshot is no longer pinned by it.
    expect(await count(db, `select count(*) as n from check_registry_snapshots where check_id = '${old.check_id}'`)).toBe(0);
  });
});

describe("plain checkers stay minimal (review findings 4, 5, 8)", () => {
  const touch = (db: PGlite, key: string) =>
    asRole(db, "service_role", () => db.query<{ r: string | null }>("select g_touch_user('whatsapp', $1, 'sealed-address', 'Amma', null, now()) as r", [key]));

  it("g_touch_user leaves a plain checker's row alone (no address, name or last-seen); circle members are still refreshed", async () => {
    const db = await freshDb();
    const plain = await record(db, { channel: "whatsapp", key: "a".repeat(64) });
    expect((await touch(db, "a".repeat(64))).rows[0].r).toBeNull();
    const row = (await db.query<Record<string, unknown>>("select channel_address_enc, display_name, last_inbound_at from users where id = $1", [plain.user_id])).rows[0];
    expect(row).toEqual({ channel_address_enc: null, display_name: null, last_inbound_at: null });
    // The same user once they have a circle (elder) is refreshed as before.
    await db.query("insert into circles (elder_id) values ($1)", [plain.user_id]);
    expect((await touch(db, "a".repeat(64))).rows[0].r).toBe(plain.user_id);
    expect((await db.query<{ display_name: string }>("select display_name from users where id = $1", [plain.user_id])).rows[0].display_name).toBe("Amma");
  });

  it("the users row takes only an explicitly chosen language, never the language of a forwarded message", async () => {
    const db = await freshDb();
    const a = await record(db, { channel: "whatsapp", key: "a".repeat(64), check: check({ lang: "hi" }) });
    const b = await record(db, { channel: "whatsapp", key: "b".repeat(64), check: check({ lang: "hi", user_lang: "ta" }) });
    const langOf = async (id: string | null) => (await db.query<{ lang: string }>("select lang from users where id = $1", [id])).rows[0].lang;
    expect(await langOf(a.user_id)).toBe("en");
    expect(await langOf(b.user_id)).toBe("ta");
    expect((await db.query<{ lang: string }>("select lang from checks where user_id = $1", [a.user_id])).rows[0].lang).toBe("hi"); // the check keeps its reply language
  });

  it("purge_expired removes a plain checker's row once nothing of theirs remains; keeps circle members and users with live checks", async () => {
    const db = await freshDb();
    const gone = await record(db, { channel: "whatsapp", key: "a".repeat(64) });
    const live = await record(db, { channel: "whatsapp", key: "b".repeat(64), now: T0 + 20 * DAY });
    const elder = (await db.query<{ id: string }>("insert into users (channel, channel_user_key) values ('whatsapp', $1) returning id", ["c".repeat(64)])).rows[0].id;
    await db.query("insert into circles (elder_id) values ($1)", [elder]);
    const out = await asRole(db, "service_role", () => db.query<{ r: Record<string, number> }>("select purge_expired($1::timestamptz, 30) as r", [iso(T0 + 31 * DAY)]));
    expect(out.rows[0].r).toMatchObject({ users: 1 });
    const ids = (await db.query<{ id: string }>("select id from users")).rows.map((r) => r.id).sort();
    expect(ids).toEqual([live.user_id, elder].sort());
    expect(ids).not.toContain(gone.user_id);
  });
});
