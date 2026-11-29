// POST /api/guardian/tick handler, framework-free so it is unit-tested directly.
import { timingSafeEqual } from "node:crypto";
import type { GuardianService } from "../guardian/service";

function bearerOk(header: string | null, secret: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function tickResponse(req: Request, secret: string | undefined, g: GuardianService | null): Promise<Response> {
  if (!secret || !g) return new Response("not configured", { status: 503 });
  if (!bearerOk(req.headers.get("authorization"), secret)) return new Response("forbidden", { status: 401 });
  try {
    const r = await g.tick();
    return Response.json({ ok: true, realerts: r.realerts });
  } catch (e) {
    console.log(JSON.stringify({ event: "guardian_tick_failed", error: e instanceof Error ? e.name : "unknown" }));
    return Response.json({ ok: false }, { status: 500 });
  }
}
