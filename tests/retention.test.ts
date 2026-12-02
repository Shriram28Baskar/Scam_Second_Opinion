// G2 retention job (§11): purge_expired via the tick endpoint, at most hourly per instance.
import { describe, expect, it } from "vitest";
import { createRetention } from "../lib/server/retention";
import { tickResponse } from "../lib/server/guardianTick";

const SECRET = "tick-secret-aaaaaaaaaaaaaaaa";
const req = (auth?: string) => new Request("http://x/api/guardian/tick", { method: "POST", headers: auth ? { authorization: auth } : {} });

describe("retention runner (G2)", () => {
  it("calls purge_expired with the retention days, then waits an hour before the next run", async () => {
    let t = Date.UTC(2026, 11, 2, 10);
    const calls: Record<string, unknown>[] = [];
    const events: Record<string, unknown>[] = [];
    const run = createRetention(async (fn, args) => {
      calls.push({ fn, ...args });
      return { data: { checks: 2, cases: 1 }, error: null };
    }, 30, { now: () => t, log: (e) => events.push(e) });
    expect(await run()).toEqual({ ran: true, ok: true });
    expect(calls[0]).toMatchObject({ fn: "purge_expired", p_retention_days: 30, p_now: new Date(t).toISOString() });
    t += 59 * 60_000;
    expect(await run()).toEqual({ ran: false, ok: true });
    t += 60_000;
    expect((await run()).ran).toBe(true);
    expect(calls).toHaveLength(2);
    expect(events[0]).toEqual({ event: "retention_purged", checks: 2, cases: 1 }); // counts only
  });

  it("a failure is logged, returns ok:false, and is retried at the next tick (not an hour later)", async () => {
    let fail = true;
    const events: Record<string, unknown>[] = [];
    const run = createRetention(async () => (fail ? { data: null, error: new Error("x") } : { data: {}, error: null }), 30, { log: (e) => events.push(e) });
    expect(await run()).toEqual({ ran: true, ok: false });
    expect(events).toEqual([{ event: "retention_failed", reason: "rpc_error" }]);
    fail = false;
    expect(await run()).toEqual({ ran: true, ok: true });
  });
});

describe("tick endpoint runs retention (G2)", () => {
  it("needs the bearer secret; runs retention even without the guardian loop; 503 when neither is configured", async () => {
    let runs = 0;
    const retention = async () => (runs++, { ran: true, ok: true });
    expect((await tickResponse(req(), SECRET, null, retention)).status).toBe(401);
    expect(runs).toBe(0);
    const ok = await tickResponse(req(`Bearer ${SECRET}`), SECRET, null, retention);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, realerts: 0, retention: "ran" });
    expect(runs).toBe(1);
    expect((await tickResponse(req(`Bearer ${SECRET}`), SECRET, null)).status).toBe(503);
  });
  it("a retention failure doesn't hide the re-alert result", async () => {
    const res = await tickResponse(req(`Bearer ${SECRET}`), SECRET, null, async () => ({ ran: true, ok: false }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, realerts: 0, retention: "failed" });
  });
});

describe("retention is independent of the guardian loop (review finding 7)", () => {
  it("a failing guardian tick still lets retention run; the response is 500 and says both", async () => {
    let runs = 0;
    const g = { tick: async () => { throw new Error("store down"); } } as unknown as Parameters<typeof tickResponse>[2];
    const res = await tickResponse(req(`Bearer ${SECRET}`), SECRET, g, async () => (runs++, { ran: true, ok: true }));
    expect(runs).toBe(1);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, realerts: 0, retention: "ran" });
  });
});
