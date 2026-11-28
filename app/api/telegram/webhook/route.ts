// Telegram mirror webhook (P1, demo-day fallback). Register it with scripts/telegram-set-webhook.mts.
import { after } from "next/server";
import { getEnv } from "../../../../lib/env";
import { telegramDeps } from "../../../../lib/server/deps";
import { telegramReceive } from "../../../../lib/server/webhooks";

export async function POST(request: Request): Promise<Response> {
  const d = telegramDeps(getEnv());
  if (!d) return new Response("not configured", { status: 503 });
  return telegramReceive(request, d, (task) => after(task));
}
