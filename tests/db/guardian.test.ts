// Migration 0004 (guardian loop) on PGlite: the shared GuardianStore contract through the real SQL
// functions, plus constraints and least privilege. Two-session concurrency (two ticks claiming the
// same re-alert at once) needs a real Postgres; the claim's per-incident advisory lock is exercised
// here only single-session.
import type { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { RpcGuardianStore, type RpcFn } from "../../lib/guardian/store";
import { guardianStoreContract } from "../guardian-store.contract";
import { asRole, freshDb } from "./pg";

/** PostgREST-like RPC on PGlite: named arguments, jsonb for objects. */
export function pgRpc(db: PGlite): RpcFn {
  return async (fn, args) => {
    if (!/^g_[a-z_]+$/.test(fn)) throw new Error("bad function name");
    const names = Object.keys(args);
    const values = names.map((n) => {
      const v = args[n];
      return v !== null && typeof v === "object" ? JSON.stringify(v) : v;
    });
    const sql = `select ${fn}(${names.map((n, i) => `${n} => $${i + 1}${args[n] !== null && typeof args[n] === "object" ? "::jsonb" : ""}`).join(", ")}) as r`;
    try {
      const res = await db.query<{ r: unknown }>(sql, values);
      return { data: res.rows[0]?.r ?? null, error: null };
    } catch (e) {
      return { data: null, error: e };
    }
  };
}

guardianStoreContract("SQL (0004 on PGlite)", async () => new RpcGuardianStore(pgRpc(await freshDb())));

describe("0004 constraints and privileges", () => {
  it("rejects raw ids as keys, control characters in names and unknown alert actions", async () => {
    const db = await freshDb();
    const rpc = pgRpc(db);
    expect((await rpc("g_ensure_user", { p_channel: "whatsapp", p_key: "919876543210", p_address_enc: "v1.x", p_name: null, p_lang: null, p_now: new Date().toISOString() })).error).toBeTruthy();
    expect((await rpc("g_ensure_user", { p_channel: "whatsapp", p_key: "a".repeat(64), p_address_enc: "v1.x", p_name: "Amma\u0007", p_lang: null, p_now: new Date().toISOString() })).error).toBeTruthy();
    await expect(db.query("insert into alerts (action) values ('deleted')")).rejects.toThrow(/alerts_action_known/);
  });
  it("anon and authenticated can neither read guardian tables nor call guardian functions; service_role can", async () => {
    const db = await freshDb();
    for (const role of ["anon", "authenticated"]) {
      await asRole(db, role, async () => {
        await expect(db.query("select * from invites")).rejects.toThrow(/permission denied/);
        await expect(db.query("select * from alerts")).rejects.toThrow(/permission denied/);
        await expect(db.query("select g_find_user('whatsapp', repeat('a', 64))")).rejects.toThrow(/permission denied/);
        await expect(db.query("select g_claim_realerts(now(), interval '10 minutes', 10)")).rejects.toThrow(/permission denied/);
      });
    }
    await asRole(db, "service_role", async () => {
      expect((await db.query("select g_find_user('whatsapp', repeat('a', 64)) as r")).rows).toEqual([{ r: null }]);
    });
  });
  it("purge removes expired invites and alerts older than the retention period", async () => {
    const db = await freshDb();
    const s = new RpcGuardianStore(pgRpc(db));
    const t0 = Date.parse("2026-11-01T00:00:00Z");
    const elder = await s.ensureUser({ channel: "whatsapp", key: "a".repeat(64), addressEnc: "v1.e", now: t0 });
    await s.createInvite(elder, "1".repeat(64), t0, t0 + 3600_000, 3);
    const r = await db.query<{ r: { invites: number; alerts: number } }>("select g_purge($1, interval '30 days') as r", [new Date(t0 + 3 * 86400_000).toISOString()]);
    expect(r.rows[0].r).toEqual({ invites: 1, alerts: 0 });
  });
});
