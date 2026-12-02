// Rate limiting (§10: protect LLM quotas).
// - memoryRateLimiter: fixed window per server instance (best effort on serverless; also the fallback).
// - createDurableRateLimiter: rate_limit_hit (migration 0001) in Postgres, shared by every instance.
//   The stored key is HMAC(server key, key), never a raw IP or chat id. On any store failure it falls
//   back to the per-instance limiter (never "allow by default") and logs a content-free event.
import { createHmac } from "node:crypto";

const WINDOW_MS = 3600_000;
const WINDOW_SEC = WINDOW_MS / 1000;
const MAX_KEYS = 10_000;
const hits = new Map<string, { start: number; count: number }>();

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSec: number;
}
export type RateLimiter = (key: string, limit: number) => Promise<RateLimitResult>;
export type RpcFn = (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;

export function rateLimit(key: string, limit: number, now = Date.now()): RateLimitResult {
  const entry = hits.get(key);
  if (!entry || now - entry.start >= WINDOW_MS) {
    if (hits.size >= MAX_KEYS) hits.delete(hits.keys().next().value as string);
    hits.set(key, { start: now, count: 1 });
    return { allowed: true, retryAfterSec: 0 };
  }
  entry.count++;
  if (entry.count > limit) return { allowed: false, retryAfterSec: Math.ceil((entry.start + WINDOW_MS - now) / 1000) };
  return { allowed: true, retryAfterSec: 0 };
}

export const memoryRateLimiter: RateLimiter = async (key, limit) => rateLimit(key, limit);

export function resetRateLimits(): void {
  hits.clear();
}

export function createDurableRateLimiter(
  rpc: RpcFn,
  hmacKey: Buffer,
  opts: { log?: (e: Record<string, unknown>) => void; now?: () => number; fallback?: RateLimiter; timeoutMs?: number } = {},
): RateLimiter {
  const now = opts.now ?? Date.now;
  // Runs before every check: a stalled store must never hang the request (review finding 3).
  const timeoutMs = opts.timeoutMs ?? 800;
  const fallback = opts.fallback ?? memoryRateLimiter;
  const fail = (reason: string, key: string, limit: number) => {
    opts.log?.({ event: "rate_limit_store_failed", reason });
    return fallback(key, limit);
  };
  return async (key, limit) => {
    const hashed = `rl:${createHmac("sha256", hmacKey).update(`ratelimit:${key}`).digest("hex")}`;
    let res: { data: unknown; error: unknown } | "timeout";
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      });
      res = await Promise.race([rpc("rate_limit_hit", { p_key: hashed, p_window_seconds: WINDOW_SEC, p_limit: limit }), timeout]);
    } catch (e) {
      return fail(e instanceof Error ? e.name : "unknown", key, limit);
    } finally {
      clearTimeout(timer);
    }
    if (res === "timeout") return fail("timeout", key, limit);
    if (res.error) return fail("rpc_error", key, limit);
    if (typeof res.data !== "boolean") return fail("bad_response", key, limit);
    if (res.data) return { allowed: true, retryAfterSec: 0 };
    // Same window alignment as the SQL: floor(epoch / window) * window.
    const t = now();
    const windowEnd = (Math.floor(t / WINDOW_MS) + 1) * WINDOW_MS;
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((windowEnd - t) / 1000)) };
  };
}
