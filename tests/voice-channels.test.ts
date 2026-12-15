// Voice over chat (plan Day 4.3–4.4): voice notes through the channel core and the real webhook
// handlers. STT failure and fallback messages, the confirm token carrying origin "stt", voice
// replies behind VOICE_REPLIES (text always sent first; any TTS or upload failure leaves the text
// reply), WhatsApp media upload + audio message, Telegram sendVoice, and content-free logs.
// Only external services are faked. Every message is synthetic.
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleIncoming, type CoreDeps } from "../lib/channels/core";
import { MemoryChannelStore } from "../lib/channels/memoryStore";
import { parseTelegramUpdate, TelegramClient } from "../lib/channels/telegram";
import { BUTTON_IDS, type Incoming } from "../lib/channels/types";
import { WhatsAppClient } from "../lib/channels/whatsapp";
import { DICTIONARIES } from "../lib/i18n";
import { clearRdapCache } from "../lib/pipeline/checks/network";
import { clearTacticCache } from "../lib/pipeline/tactics";
import { openCheckToken, sealCheckToken } from "../lib/security/checkToken";
import { resolveConfirmation } from "../lib/server/confirmFlow";
import { resetRateLimits } from "../lib/server/rateLimit";
import { telegramReceive, whatsappReceive } from "../lib/server/webhooks";
import type { SttOutcome } from "../lib/voice/stt";
import type { TtsOutcome } from "../lib/voice/tts";
import { MP3_BYTES, opusOgg } from "./audio";
import { deps, FakeProvider, memoryRegistry } from "./helpers";

const en = DICTIONARIES.en;
const OTP_SCAM = "Your SBI account will be blocked today. Share the OTP you just received to keep it active.";
const SEBI_NUMBER = "We are SEBI registered, registration number INH000012345. Join for guaranteed 30 percent returns.";
/** A heard APK link: value-sensitive (URL), HARD once confirmed, so the verdict depends on it today. */
const HEARD_APK = "Download our trading app from https://vip-trade.example/app/VIPTrade.apk and pay the joining fee.";

let logs: string[] = [];
beforeEach(() => {
  clearTacticCache();
  clearRdapCache();
  resetRateLimits();
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
});
afterEach(() => vi.restoreAllMocks());

const sttOk = (text: string): SttOutcome => ({ ok: true, text, provider: "sarvam", modelId: "saaras:v4", durationSeconds: 6, fellBack: false });

function core(over: Partial<CoreDeps> = {}) {
  const events: Record<string, unknown>[] = [];
  const sttCalls: { bytes: Uint8Array; opts: { declaredMime?: string; durationSeconds?: number } }[] = [];
  const d: CoreDeps = {
    analyze: deps({ registry: memoryRegistry({ sebi: [] }), providers: [new FakeProvider({})] }),
    store: new MemoryChannelStore(),
    userKey: (c, u) => `${c}:${u}`,
    fetchMedia: async () => ({ bytes: opusOgg(6), mimeType: "audio/ogg; codecs=opus" }),
    vision: [],
    stt: async (bytes, opts) => {
      sttCalls.push({ bytes, opts });
      return sttOk(OTP_SCAM);
    },
    confirm: { key: Buffer.alloc(32, 3), ttlSeconds: 600 },
    limitPerHour: 30,
    log: (e) => events.push(e),
    ...over,
  };
  return { d, events, sttCalls };
}

let n = 0;
const base = () => ({ channel: "whatsapp" as const, messageId: `vc${++n}`, userId: "IN.777", replyTo: { kind: "bsuid" as const, value: "IN.777" } });
const voiceMsg = (extra: Partial<Extract<Incoming, { kind: "audio" }>> = {}): Incoming => ({ ...base(), kind: "audio", mediaId: "media-a", mimeType: "audio/ogg; codecs=opus", voice: true, ...extra });
const textMsg = (t: string): Incoming => ({ ...base(), kind: "text", text: t });
const button = (id: string): Incoming => ({ ...base(), kind: "button", buttonId: id });

describe("voice notes through the channel core", () => {
  it("transcribes and checks the note like a forwarded message (origin stt)", async () => {
    const { d, sttCalls, events } = core();
    const [v] = await handleIncoming(voiceMsg({ durationSeconds: 6 }), d);
    expect(v.text.split("\n")[0]).toBe(en["verdict.SCAM.title"]);
    expect(sttCalls[0].opts).toEqual({ declaredMime: "audio/ogg; codecs=opus", durationSeconds: 6 });
    expect(events.find((e) => e.event === "voice_transcribed")).toEqual({ event: "voice_transcribed", provider: "sarvam", fellBack: false, durationSeconds: 6 });
  });
  it("no STT configured → a clear message, no media download", async () => {
    let fetched = false;
    const { d } = core({
      stt: undefined,
      fetchMedia: async () => {
        fetched = true;
        return null;
      },
    });
    expect((await handleIncoming(voiceMsg(), d))[0].text).toBe(en["chat.voiceUnavailable"]);
    expect(fetched).toBe(false);
  });
  it("media download failure, or STT failure → 'couldn't make it out', logged by code only", async () => {
    const a = core({ fetchMedia: async () => null });
    expect((await handleIncoming(voiceMsg(), a.d))[0].text).toBe(en["chat.voiceUnreadable"]);
    expect(a.events).toContainEqual({ event: "media_unavailable", channel: "whatsapp", kind: "audio" });
    const b = core({ stt: async () => ({ ok: false, code: "HTTP_500" }) });
    expect((await handleIncoming(voiceMsg(), b.d))[0].text).toBe(en["chat.voiceUnreadable"]);
    expect(b.events).toContainEqual({ event: "voice_unreadable", code: "HTTP_500" });
  });
  it("an unexpected STT exception still gets a reply (never silence), logged by error name only", async () => {
    const { d, events } = core({
      stt: async () => {
        throw new TypeError("boom with secret detail");
      },
    });
    expect((await handleIncoming(voiceMsg(), d))[0].text).toBe(en["chat.voiceUnreadable"]);
    expect(events).toContainEqual({ event: "voice_unreadable", code: "STT_EXCEPTION", error: "TypeError" });
    expect(JSON.stringify(events)).not.toContain("secret detail");
  });
  it("a note that is too long gets its own message", async () => {
    const { d } = core({ stt: async () => ({ ok: false, code: "AUDIO_TOO_LONG" }) });
    expect((await handleIncoming(voiceMsg(), d))[0].text).toBe(en["chat.voiceTooLong"]);
  });
  it("rate-limits voice notes like any other check", async () => {
    const { d } = core({ limitPerHour: 1 });
    await handleIncoming(voiceMsg(), d);
    expect((await handleIncoming(voiceMsg(), d))[0].text).toBe(en["chat.rateLimited"]);
  });
  it("a heard link gets the confirm question; the token says origin stt; Yes re-checks as stt", async () => {
    const { d } = core({ stt: async () => sttOk(HEARD_APK) });
    const [q] = await handleIncoming(voiceMsg(), d);
    expect(q.buttons?.map((b) => b.id)).toEqual([BUTTON_IDS.yes, BUTTON_IDS.no, BUTTON_IDS.skip]);
    expect(q.text).toContain("https://vip-trade.example/app/VIPTrade.apk");
    expect(q.voice).toBeUndefined(); // questions are never voiced
    const session = await d.store.getSession("whatsapp:IN.777");
    const opened = openCheckToken(session?.pendingToken as string, d.confirm!.key);
    expect(opened.ok && opened.payload.origin).toBe("stt");
    const [v] = await handleIncoming(button(BUTTON_IDS.yes), d);
    expect(v.text.split("\n")[0]).toBe(en["verdict.SCAM.title"]);
  });
  it("SEBI source verified (owner 2026-12-15): a heard SEBI number can make it SCAM, so it gets the confirm question first (C3)", async () => {
    const { d } = core({ stt: async () => sttOk(SEBI_NUMBER) });
    const [q] = await handleIncoming(voiceMsg(), d);
    expect(q.buttons?.map((b) => b.id)).toEqual([BUTTON_IDS.yes, BUTTON_IDS.no, BUTTON_IDS.skip]); // a question, not a verdict
    expect(q.text.split("\n")[0]).not.toBe(en["verdict.SCAM.title"]);
    const [v] = await handleIncoming(button(BUTTON_IDS.yes), d);
    expect(v.text.split("\n")[0]).toBe(en["verdict.SCAM.title"]);
  });
  it("old tokens without an origin still open as screenshots (ocr)", async () => {
    const key = Buffer.alloc(32, 4);
    const token = sealCheckToken({ text: SEBI_NUMBER, pending: ["sebi_reg_no:INH000012345"] }, key, 600);
    const out = await resolveConfirmation(token, "yes", undefined, deps({ registry: memoryRegistry({ sebi: [] }) }), key);
    expect(out.ok && out.result.checks.find((c) => c.checkId === "sebi_register")?.input.origin).toBe("ocr");
    expect(out.ok && out.origin).toBe("ocr");
  });
});

describe("voice replies (VOICE_REPLIES)", () => {
  const tts = async (): Promise<TtsOutcome> => ({ ok: true, bytes: MP3_BYTES, mimeType: "audio/mpeg" });
  it("off by default: no voice attached", async () => {
    const { d } = core({ tts });
    expect((await handleIncoming(voiceMsg(), d))[0].voice).toBeUndefined();
  });
  it("'voice' (VOICE_REPLIES=1): voice notes get the verdict spoken in the reply language; typed messages do not", async () => {
    const { d } = core({ tts, voiceReplies: "voice" });
    const [v] = await handleIncoming(voiceMsg(), d);
    expect(v.voice).toEqual({ script: expect.stringContaining("This is a scam."), lang: "en" });
    expect(v.voice?.script).not.toMatch(/\p{Extended_Pictographic}/u);
    expect((await handleIncoming(textMsg(OTP_SCAM), d))[0].voice).toBeUndefined();
  });
  it("'all' (VOICE_REPLIES=all, demo beat 2): every verdict is voiced, including after a confirm answer", async () => {
    const { d } = core({ tts, voiceReplies: "all", stt: async () => sttOk(HEARD_APK) });
    expect((await handleIncoming(textMsg(OTP_SCAM), d))[0].voice?.lang).toBe("en");
    await handleIncoming(voiceMsg(), d);
    const [v] = await handleIncoming(button(BUTTON_IDS.yes), d);
    expect(v.voice?.script).toContain("This is a scam.");
  });
  it("'voice': the verdict after confirming a voice note is voiced (origin carried in the token)", async () => {
    const { d } = core({ tts, voiceReplies: "voice", stt: async () => sttOk(HEARD_APK) });
    await handleIncoming(voiceMsg(), d);
    expect((await handleIncoming(button(BUTTON_IDS.yes), d))[0].voice).toBeDefined();
  });
  it("no TTS configured → never attaches voice", async () => {
    const { d } = core({ voiceReplies: "all" });
    expect((await handleIncoming(voiceMsg(), d))[0].voice).toBeUndefined();
  });
  it("command replies (help, 1930) are not voiced", async () => {
    const { d } = core({ tts, voiceReplies: "all" });
    expect((await handleIncoming(textMsg("help"), d))[0].voice).toBeUndefined();
  });
});

// ---- webhooks ----
const APP_SECRET = "voice-test-app-secret";
function whatsapp(opts: { tts?: () => Promise<TtsOutcome>; uploadStatus?: number; stt?: CoreDeps["stt"] } = {}) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const client = new WhatsAppClient({ accessToken: "tok", phoneNumberId: "123456", graphVersion: "v27.0" }, async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/media") && init?.method === "POST") return opts.uploadStatus ? new Response("{}", { status: opts.uploadStatus }) : Response.json({ id: "uploaded-media-1" });
    if (url.endsWith("/messages")) return Response.json({ messages: [{ id: "wamid.out" }] });
    if (url.includes("/media-v")) return Response.json({ url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=2", mime_type: "audio/ogg; codecs=opus", file_size: "500" });
    if (url.startsWith("https://lookaside.fbsbx.com/")) return new Response(opusOgg(7) as BodyInit);
    return new Response("", { status: 404 });
  });
  const sttSeen: { bytes: Uint8Array; opts: object }[] = [];
  const d = {
    appSecret: APP_SECRET,
    verifyToken: "verify-token-voice-1",
    client,
    core: {
      analyze: deps({ providers: [new FakeProvider({})] }),
      store: new MemoryChannelStore(),
      userKey: (c: string, u: string) => createHmac("sha256", "k").update(`${c}:${u}`).digest("hex"),
      vision: [],
      stt:
        opts.stt ??
        (async (bytes: Uint8Array, o: object) => {
          sttSeen.push({ bytes, opts: o });
          return sttOk(OTP_SCAM);
        }),
      tts: opts.tts,
      voiceReplies: "voice" as const,
      confirm: undefined,
      limitPerHour: 30,
      log: (e: Record<string, unknown>) => console.log(JSON.stringify(e)),
    },
  };
  const deliver = async () => {
    const raw = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: "1", changes: [{ field: "messages", value: { messaging_product: "whatsapp", contacts: [{ user_id: "IN.42" }], messages: [{ id: `wamid.v${++n}`, from_user_id: "IN.42", timestamp: "1764300000", type: "audio", audio: { id: "media-v", mime_type: "audio/ogg; codecs=opus", voice: true } }] } }] }],
    });
    const tasks: (() => Promise<void>)[] = [];
    const res = await whatsappReceive(new Request("https://x.test/api/whatsapp/webhook", { method: "POST", headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(raw).digest("hex")}` }, body: raw }), d, (t) => tasks.push(t));
    expect(res.status).toBe(200);
    for (const t of tasks) await t();
  };
  const sentBodies = () => calls.filter((c) => c.url.endsWith("/messages")).map((c) => JSON.parse(String(c.init?.body)) as Record<string, unknown>).filter((b) => b.type);
  return { deliver, calls, sentBodies, sttSeen };
}

describe("WhatsApp: voice note in, text (+ voice) out", () => {
  it("downloads the note, transcribes it, sends the text verdict, then uploads and sends the MP3 as audio", async () => {
    const wa = whatsapp({ tts: async () => ({ ok: true, bytes: MP3_BYTES, mimeType: "audio/mpeg" }) });
    await wa.deliver();
    expect(wa.sttSeen[0].opts).toEqual({ declaredMime: "audio/ogg; codecs=opus", durationSeconds: undefined });
    const sent = wa.sentBodies();
    expect(sent.map((b) => b.type)).toEqual(["interactive", "audio"]); // text with buttons first
    expect(sent[1]).toEqual({ messaging_product: "whatsapp", recipient_type: "individual", recipient: "IN.42", type: "audio", audio: { id: "uploaded-media-1" } });
    const upload = wa.calls.find((c) => c.url === "https://graph.facebook.com/v27.0/123456/media");
    const form = upload?.init?.body as FormData;
    expect(form.get("messaging_product")).toBe("whatsapp");
    expect(form.get("type")).toBe("audio/mpeg");
    expect((form.get("file") as Blob).type).toBe("audio/mpeg");
    expect(new Headers(upload?.init?.headers).get("authorization")).toBe("Bearer tok");
  });
  it("TTS failure → the text verdict alone, and a content-free log", async () => {
    const wa = whatsapp({ tts: async () => ({ ok: false, code: "HTTP_400" }) });
    await wa.deliver();
    expect(wa.sentBodies().map((b) => b.type)).toEqual(["interactive"]);
    expect(logs.some((l) => l.includes('"event":"tts_failed"') && l.includes("HTTP_400"))).toBe(true);
  });
  it("media upload failure → the text verdict was already sent; logged", async () => {
    const wa = whatsapp({ tts: async () => ({ ok: true, bytes: MP3_BYTES, mimeType: "audio/mpeg" }), uploadStatus: 500 });
    await wa.deliver();
    expect(wa.sentBodies().map((b) => b.type)).toEqual(["interactive"]);
    expect(logs.some((l) => l.includes('"event":"voice_send_failed"'))).toBe(true);
  });
  it("logs Meta's error code when the audio message is refused (e.g. 131062 for a BSUID recipient)", async () => {
    const calls: string[] = [];
    const client = new WhatsAppClient({ accessToken: "tok", phoneNumberId: "123456", graphVersion: "v27.0" }, async (url, init) => {
      calls.push(url);
      if (url.endsWith("/media") && init?.method === "POST") return Response.json({ id: "m1" });
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.endsWith("/messages") && body.type === "audio") return Response.json({ error: { code: 131062, message: "x" } }, { status: 400 });
      return Response.json({ messages: [{ id: "w" }] });
    });
    expect(await client.sendAudio({ kind: "bsuid", value: "IN.1" }, MP3_BYTES, "audio/mpeg")).toEqual({ ok: false, status: 400, errorCode: 131062 });
  });
  it("TTS throwing is contained (text still sent, logged)", async () => {
    const wa = whatsapp({
      tts: async () => {
        throw new Error("boom");
      },
    });
    await wa.deliver();
    expect(wa.sentBodies().map((b) => b.type)).toEqual(["interactive"]);
    expect(logs.some((l) => l.includes('"event":"tts_failed"'))).toBe(true);
  });
  it("logs never contain the transcript, the user id or the token", async () => {
    const wa = whatsapp({ tts: async () => ({ ok: true, bytes: MP3_BYTES, mimeType: "audio/mpeg" }) });
    await wa.deliver();
    const all = logs.join("\n");
    expect(all).not.toContain("OTP you just received");
    expect(all).not.toContain("IN.42");
    expect(all).not.toContain("Bearer");
  });
});

describe("Telegram: voice note in, text (+ voice) out", () => {
  const TOKEN = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef";
  const SECRET = "telegram-voice-secret-0123456789";
  it("parses voice and audio with the sender's duration", () => {
    const p = parseTelegramUpdate({ update_id: 5, message: { message_id: 1, chat: { id: 9, type: "private" }, voice: { file_id: "f1", duration: 12, mime_type: "audio/ogg" } } });
    expect(p.ok && p.messages[0]).toMatchObject({ kind: "audio", mediaId: "f1", voice: true, durationSeconds: 12 });
    const a = parseTelegramUpdate({ update_id: 6, message: { message_id: 2, chat: { id: 9, type: "private" }, audio: { file_id: "f2", duration: 40, mime_type: "audio/mpeg" } } });
    expect(a.ok && a.messages[0]).toMatchObject({ kind: "audio", voice: false, durationSeconds: 40 });
  });
  it("sends the text verdict, then the MP3 with sendVoice (multipart)", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = new TelegramClient(TOKEN, async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "voice/file_1.oga", file_size: 400 } });
      if (url.includes("/file/bot")) return new Response(opusOgg(5) as BodyInit);
      return Response.json({ ok: true, result: {} });
    });
    const d = {
      secret: SECRET,
      client,
      core: { analyze: deps({ providers: [new FakeProvider({})] }), store: new MemoryChannelStore(), userKey: (c: string, u: string) => `${c}:${u}`, vision: [], stt: async () => sttOk(OTP_SCAM), tts: async (): Promise<TtsOutcome> => ({ ok: true, bytes: MP3_BYTES, mimeType: "audio/mpeg" }), voiceReplies: "voice" as const, limitPerHour: 30 },
    };
    const body = JSON.stringify({ update_id: 77, message: { message_id: 3, chat: { id: 9, type: "private" }, voice: { file_id: "f9", duration: 5, mime_type: "audio/ogg" } } });
    const tasks: (() => Promise<void>)[] = [];
    const res = await telegramReceive(new Request("https://x.test/api/telegram/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": SECRET }, body }), d, (t) => tasks.push(t));
    expect(res.status).toBe(200);
    for (const t of tasks) await t();
    const methods = calls.map((c) => c.url.split("/").pop());
    expect(methods.filter((m) => m === "sendMessage" || m === "sendVoice")).toEqual(["sendMessage", "sendVoice"]);
    const voice = calls.find((c) => c.url.endsWith("/sendVoice"));
    const form = voice?.init?.body as FormData;
    expect(form.get("chat_id")).toBe("9");
    expect((form.get("voice") as Blob).type).toBe("audio/mpeg");
  });
});
