// Registers the Telegram webhook with secret_token (Bot API setWebhook). Run once per deployment:
//   npm run telegram:webhook -- --url https://<your-deployment>/api/telegram/webhook
// Reads TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET from .env.local. Prints no secrets.
/* global process, console, AbortSignal */
import { parseArgs } from "node:util";
import { parseEnv } from "../lib/env";

const { values } = parseArgs({ options: { url: { type: "string" }, drop: { type: "boolean", default: false } }, strict: true });
const env = parseEnv(process.env);
if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
  console.error("telegram: TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET must be set in .env.local");
  process.exit(1);
}
const url = values.url;
if (!url || !URL.canParse(url) || new URL(url).protocol !== "https:" || !new URL(url).pathname.endsWith("/api/telegram/webhook")) {
  console.error("telegram: --url must be the https URL of /api/telegram/webhook");
  process.exit(1);
}
const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ url, secret_token: env.TELEGRAM_WEBHOOK_SECRET, allowed_updates: ["message", "callback_query"], drop_pending_updates: values.drop }),
  signal: AbortSignal.timeout(15_000),
});
const body = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
console.log(`setWebhook: HTTP ${res.status}, ok=${body.ok === true}${body.description ? `, ${body.description}` : ""}`);
process.exit(body.ok ? 0 : 1);
