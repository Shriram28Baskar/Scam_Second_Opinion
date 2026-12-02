// Retention job (spec §11 DATA_RETENTION_DAYS; plan gap G2): purge_expired (migration 0005) deletes
// expired checks (their snapshot links cascade), empty cases, old rate-limit windows, invites, old
// alerts and expired chat state. Runs from POST /api/guardian/tick at most once an hour per instance;
// a failed run is retried at the next tick. Logs counts only.
import type { RpcFn } from "./rateLimit";

const MIN_INTERVAL_MS = 3600_000;

export type RetentionRun = () => Promise<{ ran: boolean; ok: boolean }>;

export function createRetention(
  rpc: RpcFn,
  retentionDays: number,
  opts: { log?: (e: Record<string, unknown>) => void; now?: () => number } = {},
): RetentionRun {
  const now = opts.now ?? Date.now;
  let lastOk = -Infinity;
  return async () => {
    const t = now();
    if (t - lastOk < MIN_INTERVAL_MS) return { ran: false, ok: true };
    let res: { data: unknown; error: unknown };
    try {
      res = await rpc("purge_expired", { p_now: new Date(t).toISOString(), p_retention_days: retentionDays });
    } catch (e) {
      opts.log?.({ event: "retention_failed", reason: e instanceof Error ? e.name : "unknown" });
      return { ran: true, ok: false };
    }
    if (res.error || !res.data || typeof res.data !== "object") {
      opts.log?.({ event: "retention_failed", reason: res.error ? "rpc_error" : "bad_response" });
      return { ran: true, ok: false };
    }
    lastOk = t;
    const counts = Object.fromEntries(Object.entries(res.data as Record<string, unknown>).filter(([, v]) => typeof v === "number"));
    opts.log?.({ event: "retention_purged", ...counts });
    return { ran: true, ok: true };
  };
}
