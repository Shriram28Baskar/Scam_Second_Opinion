// POST /api/guardian/tick handler, framework-free so it is unit-tested directly.
// One authenticated, scheduler-driven endpoint for periodic work: guardian re-alerts (§7.2) and the
// retention job (§11, G2). Either may be absent; with neither configured it answers 503.
import { timingSafeEqual } from "node:crypto";
import type { GuardianService } from "../guardian/service";
import type { RetentionRun } from "./retention";

function bearerOk(header: string | null, secret: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function tickResponse(req: Request, secret: string | undefined, g: GuardianService | null, retention?: RetentionRun): Promise<Response> {
  if (!secret || (!g && !retention)) return new Response("not configured", { status: 503 });
  if (!bearerOk(req.headers.get("authorization"), secret)) return new Response("forbidden", { status: 401 });
  let realerts = 0;
  let guardianOk = true;
  if (g) {
    try {
      realerts = (await g.tick()).realerts;
    } catch (e) {
      guardianOk = false;
      console.log(JSON.stringify({ event: "guardian_tick_failed", error: e instanceof Error ? e.name : "unknown" }));
    }
  }
  // Retention runs whatever the guardian loop did: a failing loop must not stop deletion (§11).
  const body: Record<string, unknown> = { ok: guardianOk, realerts };
  if (retention) {
    const r = await retention();
    body.retention = !r.ran ? "skipped" : r.ok ? "ran" : "failed";
  }
  return Response.json(body, { status: guardianOk ? 200 : 500 });
}
