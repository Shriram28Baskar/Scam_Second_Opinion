// G1 on real SQL (0001 rate_limit_hit on PGlite): the durable limiter counts across limiter instances
// (= server instances) because the count lives in Postgres, and stores only the keyed hash.
import { describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { createDurableRateLimiter, type RpcFn } from "../../lib/server/rateLimit";
import { asRole, freshDb } from "./pg";

function rpc(db: PGlite): RpcFn {
  return async (fn, args) => {
    if (fn !== "rate_limit_hit") throw new Error("unexpected function");
    try {
      const r = await asRole(db, "service_role", () =>
        db.query<{ r: boolean }>("select rate_limit_hit(p_key => $1, p_window_seconds => $2, p_limit => $3) as r", [args.p_key, args.p_window_seconds, args.p_limit]),
      );
      return { data: r.rows[0].r, error: null };
    } catch (e) {
      return { data: null, error: e };
    }
  };
}

describe("durable rate limiter on rate_limit_hit (G1)", () => {
  it("shares one budget across two limiter instances and stores only the hash", async () => {
    const db = await freshDb();
    const key = Buffer.alloc(32, 3);
    const a = createDurableRateLimiter(rpc(db), key);
    const b = createDurableRateLimiter(rpc(db), key);
    expect((await a("chat:198.51.100.7", 2)).allowed).toBe(true);
    expect((await b("chat:198.51.100.7", 2)).allowed).toBe(true);
    expect((await a("chat:198.51.100.7", 2)).allowed).toBe(false);
    expect((await b("chat:other", 2)).allowed).toBe(true);
    const rows = await db.query<{ key: string; count: number }>("select key, count from rate_limits order by count desc");
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows[0].count).toBe(3);
    for (const r of rows.rows) expect(r.key).toMatch(/^rl:[0-9a-f]{64}$/);
  });

  it("anon and authenticated cannot call rate_limit_hit", async () => {
    const db = await freshDb();
    for (const role of ["anon", "authenticated"]) {
      await expect(asRole(db, role, () => db.query("select rate_limit_hit('rl:x', 3600, 1)"))).rejects.toThrow();
    }
  });
});
