// A malformed setting for one optional feature (a channel, voice, the alert template, ...) must switch
// that feature off, not take down unrelated routes. On 2026-12-15 a TELEGRAM_BOT_TOKEN holding a
// Cyrillic letter made every channel route and the guardian tick answer 500 (IMPLEMENTATION_PLAN.md log).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseEnv, parseEnvIsolated } from "../lib/env";

const k32 = (fill: number) => Buffer.alloc(32, fill).toString("base64");
const VALID = {
  USER_ID_HMAC_KEY: k32(1),
  ADDRESS_ENC_KEY: k32(2),
  GUARDIAN_TICK_SECRET: "t".repeat(32),
  WHATSAPP_ACCESS_TOKEN: "wa-access-token",
  WHATSAPP_PHONE_NUMBER_ID: "123456789",
  WHATSAPP_APP_SECRET: "wa-app-secret",
  WHATSAPP_VERIFY_TOKEN: "verify-token-123456",
  TELEGRAM_BOT_TOKEN: `123456:${"A".repeat(30)}`,
  TELEGRAM_WEBHOOK_SECRET: "s".repeat(24),
};
// The 2026-12-15 incident: a Cyrillic М (U+041C) in place of a Latin M.
const CYRILLIC_TOKEN = `123456:${"A".repeat(10)}М${"A".repeat(19)}`;

describe("parseEnvIsolated: a bad optional setting disables only its feature", () => {
  it("drops the whole feature group (never half-configured) and names only the variables", () => {
    const { env, disabled } = parseEnvIsolated({ ...VALID, TELEGRAM_WEBHOOK_SECRET: "short-secret-value" });
    expect(env.TELEGRAM_WEBHOOK_SECRET).toBeUndefined();
    expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined(); // same group: dropped too
    expect(env.WHATSAPP_ACCESS_TOKEN).toBe("wa-access-token"); // other channels untouched
    expect(disabled).toEqual([{ group: "telegram", variables: ["TELEGRAM_WEBHOOK_SECRET"] }]);
    expect(JSON.stringify(disabled)).not.toContain("short-secret-value");
  });
  it("rejects a Telegram bot token the client would refuse (the 2026-12-15 Cyrillic letter)", () => {
    expect(() => parseEnv({ TELEGRAM_BOT_TOKEN: CYRILLIC_TOKEN })).toThrow(/TELEGRAM_BOT_TOKEN/);
    expect(parseEnvIsolated({ ...VALID, TELEGRAM_BOT_TOKEN: CYRILLIC_TOKEN }).disabled.map((d) => d.group)).toEqual(["telegram"]);
  });
  it("isolates WhatsApp, voice and the alert template independently", () => {
    expect(parseEnvIsolated({ ...VALID, WHATSAPP_PHONE_NUMBER_ID: "abc" }).disabled.map((d) => d.group)).toEqual(["whatsapp"]);
    expect(parseEnvIsolated({ ...VALID, VOICE_REPLIES: "yes" }).disabled.map((d) => d.group)).toEqual(["voice"]);
    expect(parseEnvIsolated({ ...VALID, WHATSAPP_ALERT_TEMPLATE: "Scam Alert!" }).disabled.map((d) => d.group)).toEqual(["alertTemplate"]);
    const both = parseEnvIsolated({ ...VALID, WHATSAPP_PHONE_NUMBER_ID: "abc", TELEGRAM_WEBHOOK_SECRET: "short" });
    expect(both.disabled.map((d) => d.group).sort()).toEqual(["telegram", "whatsapp"]);
  });
  it("a bad guardian setting turns the guardian loop off rather than falling back to a default", () => {
    const { env, disabled } = parseEnvIsolated({ ...VALID, GUARDIAN_REALERT_MINUTES: "0" });
    expect(disabled.map((d) => d.group)).toEqual(["guardian"]);
    expect(env.ADDRESS_ENC_KEY).toBeUndefined();
  });
  it("shared settings still fail loudly: they are not optional features", () => {
    expect(() => parseEnvIsolated({ ...VALID, SUPABASE_URL: "http://x.supabase.co" })).toThrow(/SUPABASE_URL/);
    expect(() => parseEnvIsolated({ ...VALID, USER_ID_HMAC_KEY: k32(1).slice(0, 8) })).toThrow(/USER_ID_HMAC_KEY/);
  });
  it("a clean environment disables nothing", () => {
    expect(parseEnvIsolated(VALID).disabled).toEqual([]);
  });
});

// Route-level: load the real route modules against a process env with one channel broken.
type Routes = Awaited<ReturnType<typeof loadRoutes>>;
async function loadRoutes(env: Record<string, string>) {
  vi.resetModules(); // fresh getEnv cache and deps singletons
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return {
    check: (await import("../app/api/check/route")).POST,
    whatsapp: await import("../app/api/whatsapp/webhook/route"),
    telegram: (await import("../app/api/telegram/webhook/route")).POST,
    tick: (await import("../app/api/guardian/tick/route")).POST,
  };
}
const checkReq = () =>
  new Request("http://localhost/api/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Hello, your parcel is on its way." }) });
const waVerifyReq = () => new Request(`http://localhost/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${VALID.WHATSAPP_VERIFY_TOKEN}&hub.challenge=4242`);
const tgReq = () => new Request("http://localhost/api/telegram/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": "wrong" }, body: "{}" });
const tickReq = () => new Request("http://localhost/api/guardian/tick", { method: "POST", headers: { authorization: `Bearer ${VALID.GUARDIAN_TICK_SECRET}` } });

describe("routes survive another feature's bad configuration", () => {
  let logs: string[];
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, "log").mockImplementation((s: unknown) => void logs.push(String(s)));
    vi.spyOn(console, "error").mockImplementation((s: unknown) => void logs.push(String(s)));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function expectWebAndTickUp(r: Routes) {
    expect((await r.check(checkReq())).status).toBe(200);
    const tick = await r.tick(tickReq());
    expect(tick.status).toBe(200);
  }

  it("bad TELEGRAM_BOT_TOKEN (the incident): /api/check, WhatsApp and the tick still work; Telegram is 503", async () => {
    const r = await loadRoutes({ ...VALID, TELEGRAM_BOT_TOKEN: CYRILLIC_TOKEN });
    await expectWebAndTickUp(r);
    const wa = await r.whatsapp.GET(waVerifyReq());
    expect(wa.status).toBe(200);
    expect(await wa.text()).toBe("4242");
    expect((await r.telegram(tgReq())).status).toBe(503);
    // The owner learns which variable to fix, never its value.
    const line = logs.find((l) => l.includes("env_feature_disabled"));
    expect(line).toContain("TELEGRAM_BOT_TOKEN");
    expect(logs.join("\n")).not.toContain(CYRILLIC_TOKEN);
  });
  it("bad TELEGRAM_WEBHOOK_SECRET: everything but Telegram still works", async () => {
    const r = await loadRoutes({ ...VALID, TELEGRAM_WEBHOOK_SECRET: "short" });
    await expectWebAndTickUp(r);
    expect((await r.whatsapp.GET(waVerifyReq())).status).toBe(200);
    expect((await r.telegram(tgReq())).status).toBe(503);
  });
  it("bad WhatsApp setting: /api/check, Telegram and the tick still work; WhatsApp is 503", async () => {
    const r = await loadRoutes({ ...VALID, WHATSAPP_PHONE_NUMBER_ID: "not-digits" });
    await expectWebAndTickUp(r);
    expect((await r.telegram(tgReq())).status).toBe(401); // deps built; the wrong secret is refused
    expect((await r.whatsapp.GET(waVerifyReq())).status).toBe(503);
  });
  it("bad voice setting: both channels and the tick still work", async () => {
    const r = await loadRoutes({ ...VALID, VOICE_REPLIES: "yes" });
    await expectWebAndTickUp(r);
    expect((await r.whatsapp.GET(waVerifyReq())).status).toBe(200);
    expect((await r.telegram(tgReq())).status).toBe(401);
  });
  it("bad GUARDIAN_TICK_SECRET: the tick is 503 (not configured) and the channels still work", async () => {
    const r = await loadRoutes({ ...VALID, GUARDIAN_TICK_SECRET: "short" });
    expect((await r.check(checkReq())).status).toBe(200);
    expect((await r.tick(tickReq())).status).toBe(503);
    expect((await r.whatsapp.GET(waVerifyReq())).status).toBe(200);
    expect((await r.telegram(tgReq())).status).toBe(401);
  });
});
