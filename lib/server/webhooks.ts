// Framework-free webhook handlers for WhatsApp and Telegram. The route files pass Next's after()
// as `schedule`, so the provider gets its 200 immediately and the check runs afterwards (§5.3).
// Order per message: verify → parse → claim (idempotency) → typing → core → send.
// Logs are structured and content-free: no message text, no user ids, no tokens.

import { handleIncoming, type CoreDeps } from "../channels/core";
import { parseTelegramUpdate, verifyTelegramSecret, type TelegramClient } from "../channels/telegram";
import type { ChannelId, ChannelStore, Incoming, Outgoing } from "../channels/types";
import { parseWhatsAppWebhook, verifyWhatsAppChallenge, verifyWhatsAppSignature, type WhatsAppClient } from "../channels/whatsapp";
import { MAX_IMAGE_BYTES } from "../llm/vision";
import { MAX_AUDIO_BYTES } from "../voice/stt";
import { readBodyBytesCapped } from "./checkHandler";

export type Schedule = (task: () => Promise<void>) => void;

const MAX_WEBHOOK_BYTES = 1024 * 1024;

const log = (e: Record<string, unknown>) => console.log(JSON.stringify(e));

export interface WhatsAppWebhookDeps {
  appSecret: string;
  verifyToken: string;
  client: WhatsAppClient;
  core: Omit<CoreDeps, "fetchMedia">;
}

export function whatsappVerify(req: Request, verifyToken: string): Response {
  const challenge = verifyWhatsAppChallenge(new URL(req.url).searchParams, verifyToken);
  return challenge ? new Response(challenge, { status: 200, headers: { "content-type": "text/plain" } }) : new Response("forbidden", { status: 403 });
}

export async function whatsappReceive(req: Request, d: WhatsAppWebhookDeps, schedule: Schedule): Promise<Response> {
  const read = await readBodyBytesCapped(req, MAX_WEBHOOK_BYTES);
  if (!read.ok) return new Response("too large", { status: 413 });
  // Signature over the RAW bytes, before any JSON parsing.
  if (!verifyWhatsAppSignature(read.bytes, req.headers.get("x-hub-signature-256"), d.appSecret)) {
    log({ event: "webhook_rejected", channel: "whatsapp", reason: "signature" });
    return new Response("invalid signature", { status: 401 });
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(read.bytes));
  } catch {
    return new Response("invalid json", { status: 400 });
  }
  const parsed = parseWhatsAppWebhook(body);
  if (!parsed.ok) {
    log({ event: "webhook_rejected", channel: "whatsapp", reason: "schema" });
    return new Response("unexpected payload", { status: 400 });
  }
  const core: CoreDeps = {
    ...d.core,
    fetchMedia: async (m) => d.client.fetchMedia(m.mediaId, m.kind === "image" ? MAX_IMAGE_BYTES : MAX_AUDIO_BYTES),
  };
  for (const msg of parsed.messages) {
    schedule(async () => {
      if (!(await claim(d.core.store, "whatsapp", msg.messageId))) {
        log({ event: "duplicate_delivery", channel: "whatsapp" });
        return;
      }
      await d.client.markReadTyping(msg.messageId);
      await deliver(msg, core, (out) => d.client.send(msg.replyTo, out), (bytes, mime) => d.client.sendAudio(msg.replyTo, bytes, mime));
    });
  }
  return new Response("ok", { status: 200 });
}

export interface TelegramWebhookDeps {
  secret: string;
  client: TelegramClient;
  core: Omit<CoreDeps, "fetchMedia">;
}

export async function telegramReceive(req: Request, d: TelegramWebhookDeps, schedule: Schedule): Promise<Response> {
  if (!verifyTelegramSecret(req.headers.get("x-telegram-bot-api-secret-token"), d.secret)) {
    log({ event: "webhook_rejected", channel: "telegram", reason: "secret" });
    return new Response("forbidden", { status: 401 });
  }
  const read = await readBodyBytesCapped(req, MAX_WEBHOOK_BYTES);
  if (!read.ok) return new Response("too large", { status: 413 });
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(read.bytes));
  } catch {
    return new Response("invalid json", { status: 400 });
  }
  const parsed = parseTelegramUpdate(body);
  if (!parsed.ok) return new Response("unexpected payload", { status: 400 });
  const core: CoreDeps = {
    ...d.core,
    fetchMedia: async (m) => {
      const f = await d.client.fetchFile(m.mediaId, m.kind === "image" ? MAX_IMAGE_BYTES : MAX_AUDIO_BYTES);
      return f ? { bytes: f.bytes, mimeType: m.mimeType } : null;
    },
  };
  for (const msg of parsed.messages) {
    schedule(async () => {
      if (!(await claim(d.core.store, "telegram", msg.messageId))) {
        log({ event: "duplicate_delivery", channel: "telegram" });
        return;
      }
      if (msg.kind === "button" && msg.callbackId) await d.client.answerCallback(msg.callbackId);
      await d.client.typing(msg.replyTo.value);
      await deliver(msg, core, (out) => d.client.send(msg.replyTo.value, out), (bytes, mime) => d.client.sendVoice(msg.replyTo.value, bytes, mime));
    });
  }
  return new Response("ok", { status: 200 });
}

/** Idempotency claim. If the store is down, process anyway: a duplicate reply beats silence for an elder. */
async function claim(store: ChannelStore, channel: ChannelId, messageId: string): Promise<boolean> {
  try {
    return await store.claimMessage(channel, messageId);
  } catch {
    log({ event: "idempotency_unavailable", channel });
    return true;
  }
}

type SendResult = Promise<{ ok: boolean; status: number; errorCode?: number }>;
type SendAudio = (bytes: Uint8Array, mimeType: string) => SendResult;

async function deliver(msg: Incoming, core: CoreDeps, send: (out: Outgoing) => SendResult, sendAudio: SendAudio): Promise<void> {
  const started = Date.now();
  let outs;
  try {
    outs = await handleIncoming(msg, core);
  } catch (e) {
    log({ event: "check_failed", channel: msg.channel, error: e instanceof Error ? e.name : "unknown" });
    return;
  }
  for (const out of outs) {
    const r = await send(out).catch(() => ({ ok: false, status: 0 }));
    if (!r.ok) log({ event: "send_failed", channel: msg.channel, status: r.status });
    if (out.voice) await sendVoiceReply(msg, core, out.voice, sendAudio);
  }
  log({ event: "reply_sent", channel: msg.channel, kind: msg.kind, messages: outs.length, ms: Date.now() - started });
}

/** Voice goes AFTER the text (VOICE_REPLIES): any failure is logged by code, and the text reply stands. */
async function sendVoiceReply(msg: Incoming, core: CoreDeps, voice: NonNullable<Outgoing["voice"]>, sendAudio: SendAudio): Promise<void> {
  if (!core.tts) return;
  const started = Date.now();
  const audio = await core.tts(voice.script, voice.lang).catch((e: unknown) => ({ ok: false as const, code: e instanceof Error ? e.name : "unknown" }));
  if (!audio.ok) {
    log({ event: "tts_failed", channel: msg.channel, code: audio.code });
    return;
  }
  const r: Awaited<SendResult> = await sendAudio(audio.bytes, audio.mimeType).catch(() => ({ ok: false, status: 0 }));
  // Meta's numeric error code is content-free and tells a BSUID refusal (131062) from a bad file.
  if (!r.ok) log({ event: "voice_send_failed", channel: msg.channel, status: r.status, errorCode: r.errorCode });
  else log({ event: "voice_reply_sent", channel: msg.channel, lang: voice.lang, ms: Date.now() - started });
}
