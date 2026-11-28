// WhatsApp Cloud API webhook (§5): GET handshake, POST receive. The 200 goes back immediately;
// the check runs in after() (node_modules/next/dist/docs/.../functions/after.md).
import { after } from "next/server";
import { getEnv } from "../../../../lib/env";
import { whatsappDeps } from "../../../../lib/server/deps";
import { whatsappReceive, whatsappVerify } from "../../../../lib/server/webhooks";

export async function GET(request: Request): Promise<Response> {
  const d = whatsappDeps(getEnv());
  if (!d) return new Response("not configured", { status: 503 });
  return whatsappVerify(request, d.verifyToken);
}

export async function POST(request: Request): Promise<Response> {
  const d = whatsappDeps(getEnv());
  if (!d) return new Response("not configured", { status: 503 });
  return whatsappReceive(request, d, (task) => after(task));
}
