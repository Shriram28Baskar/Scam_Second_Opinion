// Telegram Bot API adapter (P1 mirror, demo-day fallback). Per https://core.telegram.org/bots/api
// (Bot API 10.5, read 2026-11-28): setWebhook secret_token → "X-Telegram-Bot-Api-Secret-Token"
// header; sendMessage text 1-4096; callback_data 1-64 bytes; answerCallbackQuery; getFile (≤ 20 MB,
// link https://api.telegram.org/file/bot<token>/<file_path>). The bot token is part of every URL,
// so URLs are never logged.

import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { TELEGRAM_BOT_TOKEN_FORMAT } from "../env";
import { readStreamCapped } from "../security/readCapped";
import type { Incoming, Outgoing } from "./types";
import { cleanName } from "./whatsapp";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export function verifyTelegramSecret(header: string | null, secret: string): boolean {
  if (!header) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

const Chat = z.object({ id: z.number().int(), type: z.string() });
const Msg = z
  .object({
    message_id: z.number().int(),
    chat: Chat,
    from: z.object({ first_name: z.string().optional() }).passthrough().optional(),
    text: z.string().optional(),
    caption: z.string().optional(),
    photo: z.array(z.object({ file_id: z.string(), file_size: z.number().optional(), width: z.number(), height: z.number() })).optional(),
    voice: z.object({ file_id: z.string(), duration: z.number().optional(), mime_type: z.string().optional(), file_size: z.number().optional() }).optional(),
    audio: z.object({ file_id: z.string(), duration: z.number().optional(), mime_type: z.string().optional(), file_size: z.number().optional() }).optional(),
    forward_origin: z.unknown().optional(),
  })
  .passthrough();
const Update = z
  .object({
    update_id: z.number().int(),
    message: Msg.optional(),
    callback_query: z
      .object({ id: z.string(), data: z.string().max(64).optional(), from: z.object({ first_name: z.string().optional() }).passthrough().optional(), message: z.object({ chat: Chat }).passthrough().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

export function parseTelegramUpdate(body: unknown): { ok: true; messages: Incoming[] } | { ok: false } {
  const p = Update.safeParse(body);
  if (!p.success) return { ok: false };
  const u = p.data;
  const messageId = `u${u.update_id}`; // update_id is unique per bot: the idempotency key
  if (u.callback_query) {
    const chat = u.callback_query.message?.chat;
    if (!chat || chat.type !== "private" || !u.callback_query.data) return { ok: true, messages: [] };
    const id = String(chat.id);
    return { ok: true, messages: [{ channel: "telegram", messageId, userId: id, replyTo: { kind: "tg_chat", value: id }, kind: "button", buttonId: u.callback_query.data, callbackId: u.callback_query.id, profileName: cleanName(u.callback_query.from?.first_name) }] };
  }
  const m = u.message;
  if (!m || m.chat.type !== "private") return { ok: true, messages: [] }; // groups are out of scope
  const id = String(m.chat.id);
  const common = { channel: "telegram" as const, messageId, userId: id, replyTo: { kind: "tg_chat" as const, value: id }, forwarded: m.forward_origin !== undefined, profileName: cleanName(m.from?.first_name) };
  if (m.text !== undefined) return { ok: true, messages: [{ ...common, kind: "text", text: m.text }] };
  if (m.photo?.length) {
    const largest = [...m.photo].sort((a, b) => b.width * b.height - a.width * a.height)[0];
    return { ok: true, messages: [{ ...common, kind: "image", mediaId: largest.file_id, mimeType: "image/jpeg", caption: m.caption }] };
  }
  // `duration` is "as defined by the sender": untrusted, used only to route between STT engines.
  if (m.voice) return { ok: true, messages: [{ ...common, kind: "audio", mediaId: m.voice.file_id, mimeType: m.voice.mime_type, voice: true, durationSeconds: m.voice.duration }] };
  if (m.audio) return { ok: true, messages: [{ ...common, kind: "audio", mediaId: m.audio.file_id, mimeType: m.audio.mime_type, voice: false, durationSeconds: m.audio.duration }] };
  return { ok: true, messages: [{ ...common, kind: "unsupported", providerType: "other" }] };
}

const clip = (s: string, n: number) => ([...s].length <= n ? s : [...s].slice(0, n - 1).join("") + "…");

export function buildTelegramMessage(chatId: string, out: Outgoing): Record<string, unknown> {
  const body: Record<string, unknown> = { chat_id: chatId, text: clip(out.text, 4096), link_preview_options: { is_disabled: true } };
  if (out.buttons?.length) {
    body.reply_markup = {
      inline_keyboard: out.buttons.slice(0, 3).map((b) => [{ text: b.title, callback_data: Buffer.from(b.id).subarray(0, 64).toString() }]),
    };
  }
  return body;
}

export class TelegramClient {
  constructor(
    private readonly botToken: string,
    private readonly fetchImpl: FetchLike = fetch,
  ) {
    if (!TELEGRAM_BOT_TOKEN_FORMAT.test(botToken)) throw new Error("TELEGRAM_BOT_TOKEN has an unexpected format");
  }

  private call(method: string, body: Record<string, unknown>, timeoutMs = 10_000): Promise<Response> {
    return this.fetchImpl(`https://api.telegram.org/bot${this.botToken}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  async send(chatId: string, out: Outgoing): Promise<{ ok: boolean; status: number }> {
    const res = await this.call("sendMessage", buildTelegramMessage(chatId, out));
    return { ok: res.ok, status: res.status };
  }

  /** sendVoice as a multipart upload (the Bot API takes OGG/Opus, MP3 or M4A; we send MP3). */
  async sendVoice(chatId: string, bytes: Uint8Array, mimeType: string): Promise<{ ok: boolean; status: number }> {
    const form = new FormData();
    form.set("chat_id", chatId);
    form.set("voice", new Blob([bytes as BlobPart], { type: mimeType }), mimeType === "audio/mpeg" ? "verdict.mp3" : "verdict.ogg");
    const res = await this.fetchImpl(`https://api.telegram.org/bot${this.botToken}/sendVoice`, { method: "POST", body: form, signal: AbortSignal.timeout(20_000) });
    return { ok: res.ok, status: res.status };
  }

  async typing(chatId: string): Promise<void> {
    await this.call("sendChatAction", { chat_id: chatId, action: "typing" }, 5_000).catch(() => undefined);
  }

  async answerCallback(callbackId: string): Promise<void> {
    await this.call("answerCallbackQuery", { callback_query_id: callbackId }, 5_000).catch(() => undefined);
  }

  async fetchFile(fileId: string, maxBytes: number): Promise<{ bytes: Uint8Array } | null> {
    const res = await this.call("getFile", { file_id: fileId });
    if (!res.ok) return null;
    const info = (await res.json().catch(() => null)) as { ok?: boolean; result?: { file_path?: string; file_size?: number } } | null;
    const path = info?.result?.file_path;
    if (!info?.ok || !path || !/^[A-Za-z0-9_./-]{1,256}$/.test(path) || path.includes("..")) return null;
    if ((info.result?.file_size ?? 0) > maxBytes) return null;
    const file = await this.fetchImpl(`https://api.telegram.org/file/bot${this.botToken}/${path}`, { redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!file.ok) return null;
    const bytes = await readStreamCapped(file.body, maxBytes); // file_size is optional: cap while streaming
    return bytes ? { bytes } : null;
  }
}
