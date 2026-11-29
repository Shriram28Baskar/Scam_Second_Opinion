// WhatsApp and Telegram adapters + webhook handlers (§5, §12.4 "webhook signature, idempotency").
// Payloads follow the shapes in Meta's and Telegram's docs; all ids and texts are synthetic.
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { MemoryChannelStore } from "../lib/channels/memoryStore";
import { buildTelegramMessage, parseTelegramUpdate, TelegramClient, verifyTelegramSecret } from "../lib/channels/telegram";
import { buildWhatsAppMessage, parseWhatsAppWebhook, verifyWhatsAppChallenge, verifyWhatsAppSignature, WhatsAppClient } from "../lib/channels/whatsapp";
import { clearRdapCache } from "../lib/pipeline/checks/network";
import { clearTacticCache } from "../lib/pipeline/tactics";
import { resetRateLimits } from "../lib/server/rateLimit";
import { telegramReceive, whatsappReceive, whatsappVerify } from "../lib/server/webhooks";
import { deps } from "./helpers";

beforeEach(() => {
  clearTacticCache();
  clearRdapCache();
  resetRateLimits();
});

const SECRET = "app-secret-for-tests";
const sign = (raw: string, secret = SECRET) => `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;

function waPayload(messages: unknown[], contacts: unknown[] = [{ profile: { name: "A" }, user_id: "IN.1234567890" }]) {
  return {
    object: "whatsapp_business_account",
    entry: [{ id: "102290129340398", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: "123456" }, contacts, messages } }] }],
  };
}
const textMsg = (id: string, body: string, extra: Record<string, unknown> = {}) => ({ id, from_user_id: "IN.1234567890", timestamp: "1764300000", type: "text", text: { body }, ...extra });

describe("WhatsApp signature and handshake", () => {
  const raw = JSON.stringify(waPayload([textMsg("wamid.1", "hi")]));
  it("accepts only an exact HMAC-SHA256 of the raw body", () => {
    expect(verifyWhatsAppSignature(raw, sign(raw), SECRET)).toBe(true);
    expect(verifyWhatsAppSignature(raw + " ", sign(raw), SECRET)).toBe(false); // body changed after signing
    expect(verifyWhatsAppSignature(raw, sign(raw, "other"), SECRET)).toBe(false);
    expect(verifyWhatsAppSignature(raw, null, SECRET)).toBe(false);
    expect(verifyWhatsAppSignature(raw, "sha256=abc", SECRET)).toBe(false);
    expect(verifyWhatsAppSignature(raw, sign(raw).replace("sha256=", "sha1="), SECRET)).toBe(false);
  });
  it("GET handshake echoes the challenge only for the right token", () => {
    const p = (mode: string, token: string, ch = "1158201444") => new URLSearchParams({ "hub.mode": mode, "hub.verify_token": token, "hub.challenge": ch });
    expect(verifyWhatsAppChallenge(p("subscribe", "verify-token-123456"), "verify-token-123456")).toBe("1158201444");
    expect(verifyWhatsAppChallenge(p("subscribe", "wrong"), "verify-token-123456")).toBeNull();
    expect(verifyWhatsAppChallenge(p("unsubscribe", "verify-token-123456"), "verify-token-123456")).toBeNull();
    expect(verifyWhatsAppChallenge(p("subscribe", "verify-token-123456", "<script>"), "verify-token-123456")).toBeNull();
  });
  it("route-level GET returns 200 + challenge or 403", async () => {
    const ok = whatsappVerify(new Request("https://x.test/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=verify-token-123456&hub.challenge=42"), "verify-token-123456");
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("42");
    expect(whatsappVerify(new Request("https://x.test/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=no&hub.challenge=42"), "verify-token-123456").status).toBe(403);
  });
});

describe("WhatsApp parsing (BSUID-first)", () => {
  it("text with BSUID and no phone → reply via recipient=BSUID", () => {
    const r = parseWhatsAppWebhook(waPayload([textMsg("wamid.1", "Share OTP")]));
    expect(r.ok && r.messages[0]).toMatchObject({ kind: "text", text: "Share OTP", userId: "IN.1234567890", replyTo: { kind: "bsuid", value: "IN.1234567890" } });
  });
  it("phone present → reply to the phone, but key the user on the BSUID", () => {
    const r = parseWhatsAppWebhook(waPayload([textMsg("wamid.2", "x", { from: "919876543210" })], [{ wa_id: "919876543210", user_id: "IN.1234567890" }]));
    expect(r.ok && r.messages[0]).toMatchObject({ userId: "IN.1234567890", replyTo: { kind: "wa_id", value: "919876543210" } });
  });
  it("image, voice note, button reply and forwarded flags", () => {
    const r = parseWhatsAppWebhook(
      waPayload([
        { id: "wamid.3", from_user_id: "IN.1234567890", type: "image", image: { id: "media-9", mime_type: "image/jpeg", sha256: "x" }, context: { frequently_forwarded: true } },
        { id: "wamid.4", from_user_id: "IN.1234567890", type: "audio", audio: { id: "media-8", mime_type: "audio/ogg; codecs=opus", voice: true } },
        { id: "wamid.5", from_user_id: "IN.1234567890", type: "interactive", interactive: { type: "button_reply", button_reply: { id: "cf:yes", title: "Yes, correct" } } },
        { id: "wamid.6", from_user_id: "IN.1234567890", type: "sticker", sticker: { id: "s" } },
      ]),
    );
    expect(r.ok && r.messages.map((m) => m.kind)).toEqual(["image", "audio", "button", "unsupported"]);
    expect(r.ok && r.messages[0].forwarded).toBe(true);
    expect(r.ok && r.messages[2]).toMatchObject({ buttonId: "cf:yes" });
  });
  it("status-only payloads yield no messages; foreign or malformed payloads are rejected", () => {
    const statuses = { object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { messaging_product: "whatsapp", statuses: [{ id: "wamid.x", status: "delivered" }] } }] }] };
    expect(parseWhatsAppWebhook(statuses)).toMatchObject({ ok: true, messages: [], statuses: [{ id: "wamid.x", status: "delivered" }] });
    expect(parseWhatsAppWebhook({ object: "page", entry: [] }).ok).toBe(false);
    expect(parseWhatsAppWebhook({ object: "whatsapp_business_account" }).ok).toBe(false);
    expect(parseWhatsAppWebhook(null).ok).toBe(false);
  });
});

describe("WhatsApp outbound", () => {
  it("BSUID uses `recipient`; phone uses `to`; buttons are clipped to Meta's limits", () => {
    expect(buildWhatsAppMessage({ kind: "bsuid", value: "IN.1" }, { text: "hi" })).toMatchObject({ recipient: "IN.1", type: "text" });
    expect(buildWhatsAppMessage({ kind: "wa_id", value: "91" }, { text: "hi" })).not.toHaveProperty("recipient");
    const m = buildWhatsAppMessage({ kind: "wa_id", value: "91" }, { text: "x".repeat(2000), buttons: [1, 2, 3, 4].map((i) => ({ id: `b${i}`, title: "A very long button title here" })) }) as { interactive: { body: { text: string }; action: { buttons: { reply: { title: string } }[] } } };
    expect([...m.interactive.body.text].length).toBe(1024);
    expect(m.interactive.action.buttons).toHaveLength(3);
    for (const b of m.interactive.action.buttons) expect([...b.reply.title].length).toBeLessThanOrEqual(20);
  });
  it("media: bearer only to Meta hosts, size-capped, ids validated", async () => {
    const seen: { url: string; auth?: string }[] = [];
    const mk = (mediaUrl: string, fileSize = 10, body = new Uint8Array(10)) =>
      new WhatsAppClient({ accessToken: "tok", phoneNumberId: "123456", graphVersion: "v27.0" }, async (url, init) => {
        seen.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.authorization });
        if (url.startsWith("https://graph.facebook.com/v27.0/media-1")) return Response.json({ url: mediaUrl, mime_type: "image/jpeg", file_size: String(fileSize), id: "media-1" });
        return new Response(body as BodyInit);
      });
    expect(await mk("https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1").fetchMedia("media-1", 100)).toMatchObject({ mimeType: "image/jpeg" });
    expect(seen[1].auth).toBe("Bearer tok");
    seen.length = 0;
    expect(await mk("https://evil.example/steal").fetchMedia("media-1", 100)).toBeNull();
    expect(seen.map((s) => s.url)).not.toContain("https://evil.example/steal"); // token never sent there
    expect(await mk("https://lookaside.fbsbx.com/x", 1000).fetchMedia("media-1", 100)).toBeNull(); // declared too big
    expect(await mk("https://lookaside.fbsbx.com/x", 10, new Uint8Array(500)).fetchMedia("media-1", 100)).toBeNull(); // actual too big
    expect(await mk("https://lookaside.fbsbx.com/x").fetchMedia("../me", 100)).toBeNull();
  });
});

function waDeps() {
  const sent: { to: unknown; body: Record<string, unknown> }[] = [];
  const client = new WhatsAppClient({ accessToken: "tok", phoneNumberId: "123456", graphVersion: "v27.0" }, async (url, init) => {
    if (url.endsWith("/messages")) {
      const body = JSON.parse(String(init?.body));
      if (body.type) sent.push({ to: body.recipient ?? body.to, body });
      return Response.json({ messages: [{ id: "wamid.out" }] });
    }
    return new Response("", { status: 404 });
  });
  const store = new MemoryChannelStore();
  return { sent, store, d: { appSecret: SECRET, verifyToken: "verify-token-123456", client, core: { analyze: deps(), store, userKey: (c: string, u: string) => `${c}:${u}`, vision: [], limitPerHour: 30 } } };
}

async function runScheduled(fn: (s: (t: () => Promise<void>) => void) => Promise<Response>) {
  const tasks: (() => Promise<void>)[] = [];
  const res = await fn((t) => tasks.push(t));
  for (const t of tasks) await t();
  return res;
}

describe("WhatsApp webhook POST", () => {
  const post = (raw: string, sig: string | null) => new Request("https://x.test/api/whatsapp/webhook", { method: "POST", headers: sig ? { "x-hub-signature-256": sig } : {}, body: raw });
  it("bad or missing signature → 401 and nothing runs", async () => {
    const { d, sent } = waDeps();
    const raw = JSON.stringify(waPayload([textMsg("wamid.10", "Share the OTP")]));
    expect((await runScheduled((s) => whatsappReceive(post(raw, null), d, s))).status).toBe(401);
    expect((await runScheduled((s) => whatsappReceive(post(raw, sign(raw, "wrong")), d, s))).status).toBe(401);
    expect(sent).toHaveLength(0);
  });
  it("valid → 200, a verdict reply with buttons; a replay of the same message id is ignored", async () => {
    const { d, sent } = waDeps();
    const raw = JSON.stringify(waPayload([textMsg("wamid.11", "Your SBI account is blocked. Share the OTP sent to your phone now.")]));
    expect((await runScheduled((s) => whatsappReceive(post(raw, sign(raw)), d, s))).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("IN.1234567890");
    expect(sent[0].body.type).toBe("interactive");
    expect(JSON.stringify(sent[0].body)).toContain("This is a scam");
    expect((await runScheduled((s) => whatsappReceive(post(raw, sign(raw)), d, s))).status).toBe(200); // Meta retry
    expect(sent).toHaveLength(1);
  });
  it("valid signature but unexpected JSON → 400; oversize → 413", async () => {
    const { d } = waDeps();
    const raw = JSON.stringify({ object: "page" });
    expect((await runScheduled((s) => whatsappReceive(post(raw, sign(raw)), d, s))).status).toBe(400);
    const big = "x".repeat(1024 * 1024 + 1);
    expect((await runScheduled((s) => whatsappReceive(post(big, sign(big)), d, s))).status).toBe(413);
  });
});

describe("Telegram", () => {
  const SECRET_TG = "tg_secret_abcdefghijklmnopqrstuvwxyz";
  it("secret header must match exactly", () => {
    expect(verifyTelegramSecret(SECRET_TG, SECRET_TG)).toBe(true);
    expect(verifyTelegramSecret(SECRET_TG + "x", SECRET_TG)).toBe(false);
    expect(verifyTelegramSecret(null, SECRET_TG)).toBe(false);
  });
  it("private text, largest photo, voice and callback; groups ignored", () => {
    const chat = { id: 777, type: "private" };
    expect(parseTelegramUpdate({ update_id: 1, message: { message_id: 1, chat, text: "hi" } })).toMatchObject({ ok: true, messages: [{ kind: "text", messageId: "u1", userId: "777" }] });
    const photo = parseTelegramUpdate({ update_id: 2, message: { message_id: 2, chat, photo: [{ file_id: "small", width: 90, height: 90 }, { file_id: "big", width: 1280, height: 720 }] } });
    expect(photo.ok && photo.messages[0]).toMatchObject({ kind: "image", mediaId: "big" });
    expect(parseTelegramUpdate({ update_id: 3, message: { message_id: 3, chat, voice: { file_id: "v" } } })).toMatchObject({ messages: [{ kind: "audio", voice: true }] });
    expect(parseTelegramUpdate({ update_id: 4, callback_query: { id: "cb1", data: "cf:yes", message: { message_id: 9, chat } } })).toMatchObject({ messages: [{ kind: "button", buttonId: "cf:yes", callbackId: "cb1" }] });
    expect(parseTelegramUpdate({ update_id: 5, message: { message_id: 5, chat: { id: -1, type: "group" }, text: "hi" } })).toEqual({ ok: true, messages: [] });
    expect(parseTelegramUpdate({ nope: true }).ok).toBe(false);
  });
  it("inline keyboard: one button per row, callback_data ≤ 64 bytes", () => {
    const m = buildTelegramMessage("777", { text: "q", buttons: [{ id: "x".repeat(100), title: "Yes" }] }) as { reply_markup: { inline_keyboard: { callback_data: string }[][] } };
    expect(Buffer.byteLength(m.reply_markup.inline_keyboard[0][0].callback_data)).toBeLessThanOrEqual(64);
  });
  it("webhook: wrong secret → 401; valid → reply sent once (update_id dedupe)", async () => {
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const client = new TelegramClient("123456:ABCdefGhIJKlmNoPQRstuVWXyz0123456", async (url, init) => {
      calls.push({ method: url.split("/").pop() as string, body: JSON.parse(String(init?.body ?? "{}")) });
      return Response.json({ ok: true, result: {} });
    });
    const d = { secret: SECRET_TG, client, core: { analyze: deps(), store: new MemoryChannelStore(), userKey: (c: string, u: string) => `${c}:${u}`, vision: [], limitPerHour: 30 } };
    const body = JSON.stringify({ update_id: 99, message: { message_id: 1, chat: { id: 777, type: "private" }, text: "Share the OTP to unblock your account" } });
    const req = (secret: string) => new Request("https://x.test/api/telegram/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": secret }, body });
    expect((await runScheduled((s) => telegramReceive(req("wrong"), d, s))).status).toBe(401);
    expect((await runScheduled((s) => telegramReceive(req(SECRET_TG), d, s))).status).toBe(200);
    expect((await runScheduled((s) => telegramReceive(req(SECRET_TG), d, s))).status).toBe(200);
    const sends = calls.filter((c) => c.method === "sendMessage");
    expect(sends).toHaveLength(1);
    expect(String(sends[0].body.text)).toContain("This is a scam");
    expect(calls.some((c) => c.method === "sendChatAction")).toBe(true);
  });
});
