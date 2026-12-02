// G1: durable rate limiter over rate_limit_hit (0001), with the per-instance limiter as fallback.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDurableRateLimiter, memoryRateLimiter, resetRateLimits, type RateLimiter } from "../lib/server/rateLimit";
import { handleCheck } from "../lib/server/checkHandler";
import { clearTacticCache } from "../lib/pipeline/tactics";
import { deps } from "./helpers";

const HMAC = Buffer.alloc(32, 7);

beforeEach(() => {
  resetRateLimits();
  clearTacticCache();
});

describe("durable rate limiter (G1)", () => {
  it("calls rate_limit_hit with a keyed hash of the key, never the raw key, and a one-hour window", async () => {
    const calls: { fn: string; args: Record<string, unknown> }[] = [];
    const rl = createDurableRateLimiter(async (fn, args) => {
      calls.push({ fn, args });
      return { data: true, error: null };
    }, HMAC);
    const out = await rl("chat:203.0.113.9", 30);
    expect(out).toEqual({ allowed: true, retryAfterSec: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0].fn).toBe("rate_limit_hit");
    expect(calls[0].args.p_key).toMatch(/^rl:[0-9a-f]{64}$/);
    expect(JSON.stringify(calls[0].args)).not.toContain("203.0.113.9");
    expect(calls[0].args).toMatchObject({ p_window_seconds: 3600, p_limit: 30 });
    // Same key → same hash; different key → different hash.
    await rl("chat:203.0.113.9", 30);
    await rl("chat:203.0.113.10", 30);
    expect(calls[1].args.p_key).toBe(calls[0].args.p_key);
    expect(calls[2].args.p_key).not.toBe(calls[0].args.p_key);
  });

  it("denies when the store says the window is spent, with retry-after up to the window end", async () => {
    const now = Date.UTC(2026, 11, 2, 10, 15, 0);
    const rl = createDurableRateLimiter(async () => ({ data: false, error: null }), HMAC, { now: () => now });
    const out = await rl("k", 1);
    expect(out.allowed).toBe(false);
    expect(out.retryAfterSec).toBe(45 * 60); // window aligned to the hour, like the SQL
  });

  it("falls back to the per-instance limiter on a store error and logs a content-free event", async () => {
    const events: Record<string, unknown>[] = [];
    const rl = createDurableRateLimiter(async () => ({ data: null, error: new Error("relation rate_limits does not exist") }), HMAC, { log: (e) => events.push(e) });
    expect((await rl("secret-client-key", 1)).allowed).toBe(true);
    expect((await rl("secret-client-key", 1)).allowed).toBe(false); // memory limit still enforced
    expect(events.map((e) => e.event)).toEqual(["rate_limit_store_failed", "rate_limit_store_failed"]);
    expect(JSON.stringify(events)).not.toContain("secret-client-key");
  });

  it("treats a thrown RPC or a non-boolean answer as a store failure, never as allowed-by-default", async () => {
    const events: Record<string, unknown>[] = [];
    const throwing = createDurableRateLimiter(async () => {
      throw new Error("network");
    }, HMAC, { log: (e) => events.push(e) });
    const weird = createDurableRateLimiter(async () => ({ data: "yes", error: null }), HMAC, { log: (e) => events.push(e) });
    await throwing("a", 1);
    expect((await throwing("a", 1)).allowed).toBe(false);
    await weird("b", 1);
    expect((await weird("b", 1)).allowed).toBe(false);
    expect(events).toHaveLength(4);
  });
});

describe("call sites use the injected limiter (G1)", () => {
  const deny: RateLimiter = async () => ({ allowed: false, retryAfterSec: 120 });

  it("POST /api/check answers 429 with retry-after from the injected limiter", async () => {
    const req = new Request("http://x/api/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hello" }) });
    const res = await handleCheck(req, deps(), 30, { rateLimiter: deny });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("120");
  });

  it("without an injected limiter the per-instance limiter is used", async () => {
    const mk = () => new Request("http://x/api/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hello" }) });
    expect((await handleCheck(mk(), deps(), 1)).status).toBe(200);
    expect((await handleCheck(mk(), deps(), 1)).status).toBe(429);
  });

  it("memoryRateLimiter keeps the old fixed-window behaviour", async () => {
    expect((await memoryRateLimiter("m", 1)).allowed).toBe(true);
    const second = await memoryRateLimiter("m", 1);
    expect(second.allowed).toBe(false);
    expect(second.retryAfterSec).toBeGreaterThan(0);
  });
});

describe("durable limiter never hangs a request (review finding 3)", () => {
  it("a store call that never answers falls back to the per-instance limiter after the timeout", async () => {
    vi.useFakeTimers();
    try {
      const events: Record<string, unknown>[] = [];
      const limiter = createDurableRateLimiter(() => new Promise(() => {}), Buffer.alloc(32, 1), { timeoutMs: 500, log: (e) => events.push(e), fallback: async () => ({ allowed: true, retryAfterSec: 0 }) });
      const p = limiter("ip:1", 30);
      await vi.advanceTimersByTimeAsync(500);
      expect(await p).toEqual({ allowed: true, retryAfterSec: 0 });
      expect(events).toEqual([{ event: "rate_limit_store_failed", reason: "timeout" }]);
    } finally {
      vi.useRealTimers();
    }
  });
});
