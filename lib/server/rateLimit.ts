// Fixed-window in-memory rate limiter (§10: protect LLM quotas).
// Limitation: per server instance. On serverless hosting each instance has its
// own window, so this is a best-effort guard; a shared store (Supabase) is the
// durable version.

const WINDOW_MS = 3600_000;
const MAX_KEYS = 10_000;
const hits = new Map<string, { start: number; count: number }>();

export function rateLimit(key: string, limit: number, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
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

export function resetRateLimits(): void {
  hits.clear();
}
