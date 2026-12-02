// WhatsApp Cloud API adapter (§5). Shapes per Meta's docs (read 2026-11-28):
//   webhooks/create-webhook-endpoint, webhooks/reference/messages (+ /image, /audio),
//   messages/text-messages, messages/interactive-reply-buttons-messages, messages/send-messages,
//   messages/mark-message-as-read, typing-indicators, business-phone-numbers/media,
//   business-scoped-user-ids.
// Day 5 (read 2026-11-29): templates/overview + utility-templates (template send body, BSUID via
//   `recipient`), webhooks/reference/messages/status (statuses[]: id, status sent|delivered|read|
//   failed|played, timestamp, errors[].code), webhooks/reference/messages/button (a template
//   quick-reply tap: type "button", button.payload = label text, context.id = template message id).
// Users are identified by BSUID (from_user_id / contacts[].user_id), because `from` / `wa_id` can be
// omitted since 2026. Nothing here logs message content or user ids.

import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { readStreamCapped } from "../security/readCapped";
import type { Button, Incoming, Outgoing } from "./types";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type SendResult = { ok: boolean; status: number; errorCode?: number; messageId?: string };

// ---- Webhook verification ----

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** X-Hub-Signature-256: "sha256=<hex HMAC-SHA256 of the RAW body, keyed with the app secret>". */
export function verifyWhatsAppSignature(rawBody: Uint8Array | string, header: string | null, appSecret: string): boolean {
  if (!header || !header.startsWith("sha256=")) return false;
  const given = header.slice(7).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest("hex");
  return safeEqual(given, expected);
}

/** GET handshake: echo hub.challenge only when hub.mode=subscribe and the verify token matches. */
export function verifyWhatsAppChallenge(params: URLSearchParams, verifyToken: string): string | null {
  const mode = params.get("hub.mode");
  const token = params.get("hub.verify_token") ?? "";
  const challenge = params.get("hub.challenge");
  if (mode !== "subscribe" || !challenge || !/^[A-Za-z0-9_-]{1,512}$/.test(challenge)) return null;
  return safeEqual(token, verifyToken) ? challenge : null;
}

// ---- Inbound parsing ----

const Contact = z.object({ wa_id: z.string().optional(), user_id: z.string().optional(), profile: z.object({ name: z.string().optional() }).passthrough().optional() }).passthrough();
const Status = z
  .object({
    id: z.string().min(1).max(256),
    status: z.string().max(32),
    timestamp: z.union([z.string(), z.number()]).optional(),
    errors: z.array(z.object({ code: z.number().optional() }).passthrough()).optional(),
  })
  .passthrough();
const Message = z
  .object({
    id: z.string().min(1).max(256),
    from: z.string().optional(),
    from_user_id: z.string().optional(),
    type: z.string(),
    text: z.object({ body: z.string() }).optional(),
    image: z.object({ id: z.string(), mime_type: z.string().optional(), caption: z.string().optional() }).passthrough().optional(),
    audio: z.object({ id: z.string(), mime_type: z.string().optional(), voice: z.boolean().optional() }).passthrough().optional(),
    interactive: z.object({ type: z.string(), button_reply: z.object({ id: z.string(), title: z.string().optional() }).optional() }).passthrough().optional(),
    button: z.object({ payload: z.string().optional(), text: z.string().optional() }).passthrough().optional(),
    document: z.object({ id: z.string().optional(), filename: z.string().optional(), mime_type: z.string().optional(), caption: z.string().optional() }).passthrough().optional(),
    // Shared contact cards: only phone numbers are read (names, emails, addresses are ignored).
    contacts: z.array(z.object({ phones: z.array(z.object({ phone: z.string().optional() }).passthrough()).optional() }).passthrough()).optional(),
    context: z.object({ forwarded: z.boolean().optional(), frequently_forwarded: z.boolean().optional(), id: z.string().max(256).optional() }).passthrough().optional(),
  })
  .passthrough();
const Webhook = z.object({
  object: z.literal("whatsapp_business_account"),
  entry: z.array(
    z.object({
      changes: z.array(
        z.object({
          field: z.string(),
          value: z
            .object({
              messaging_product: z.literal("whatsapp").optional(),
              contacts: z.array(Contact).optional(),
              messages: z.array(Message).optional(),
              statuses: z.array(Status).optional(),
            })
            .passthrough(),
        }),
      ),
    }),
  ),
});

export interface StatusUpdate {
  /** The sent message id (wamid) this status is about. */
  id: string;
  status: string;
  at: number;
  errorCode?: number;
}

export type ParseResult = { ok: true; messages: Incoming[]; statuses: StatusUpdate[] } | { ok: false };

/** Profile names are display hints only: control characters removed, never a link, at most 40 characters. */
export function cleanName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const s = raw.normalize("NFKC").replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim();
  if (!s || /https?:|www\.|@|\.[a-z]{2,}\b/i.test(s)) return undefined;
  return [...s].slice(0, 40).join("");
}

/** Sender-supplied text kept for analysis (filenames, captions): control characters removed, clipped. */
function cleanText(raw: string | undefined, max: number): string | undefined {
  if (!raw) return undefined;
  const s = raw.normalize("NFKC").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  return s ? [...s].slice(0, max).join("") : undefined;
}
const MAX_CARDS = 5;
const MAX_PHONES = 5;

/** Parse a verified webhook body. Status updates and other fields are ignored (not errors). */
export function parseWhatsAppWebhook(body: unknown): ParseResult {
  const parsed = Webhook.safeParse(body);
  if (!parsed.success) return { ok: false };
  const out: Incoming[] = [];
  const statuses: StatusUpdate[] = [];
  for (const entry of parsed.data.entry) {
    for (const change of entry.changes) {
      if (change.field !== "messages") continue;
      for (const st of change.value.statuses ?? []) {
        const sec = Number(st.timestamp);
        statuses.push({ id: st.id, status: st.status, at: Number.isFinite(sec) && sec > 0 ? sec * 1000 : Date.now(), errorCode: st.errors?.[0]?.code });
      }
      const contacts = change.value.contacts ?? [];
      for (const m of change.value.messages ?? []) {
        const contact = contacts.find((c) => (m.from_user_id && c.user_id === m.from_user_id) || (m.from && c.wa_id === m.from)) ?? (contacts.length === 1 ? contacts[0] : undefined);
        const bsuid = m.from_user_id ?? contact?.user_id;
        const phone = m.from ?? contact?.wa_id;
        const userId = bsuid ?? phone;
        if (!userId) continue; // no way to identify or answer the sender
        // Reply to the phone number when we have it, else to the BSUID (`recipient`).
        const replyTo = phone ? { kind: "wa_id" as const, value: phone } : { kind: "bsuid" as const, value: bsuid as string };
        const common = { channel: "whatsapp" as const, messageId: m.id, userId, replyTo, forwarded: !!(m.context?.forwarded || m.context?.frequently_forwarded), profileName: cleanName(contact?.profile?.name) };
        if (m.type === "text" && m.text) out.push({ ...common, kind: "text", text: m.text.body });
        else if (m.type === "image" && m.image) out.push({ ...common, kind: "image", mediaId: m.image.id, mimeType: m.image.mime_type, caption: m.image.caption });
        else if (m.type === "audio" && m.audio) out.push({ ...common, kind: "audio", mediaId: m.audio.id, mimeType: m.audio.mime_type, voice: !!m.audio.voice });
        else if (m.type === "interactive" && m.interactive?.button_reply) out.push({ ...common, kind: "button", buttonId: m.interactive.button_reply.id });
        else if (m.type === "button" && m.button?.payload) out.push({ ...common, kind: "button", buttonId: m.button.payload.slice(0, 256), contextId: m.context?.id });
        else if (m.type === "document" && m.document) out.push({ ...common, kind: "document", filename: cleanText(m.document.filename, 200), mimeType: cleanText(m.document.mime_type, 100), caption: cleanText(m.document.caption, 1000) });
        else if (m.type === "contacts" && m.contacts)
          out.push({ ...common, kind: "contacts", contacts: m.contacts.slice(0, MAX_CARDS).map((c) => ({ phones: (c.phones ?? []).map((p) => cleanText(p.phone, 32)).filter((p): p is string => !!p).slice(0, MAX_PHONES) })) });
        else out.push({ ...common, kind: "unsupported", providerType: m.type.slice(0, 32) });
      }
    }
  }
  return { ok: true, messages: out, statuses };
}

export interface TemplateSend {
  name: string;
  languageCode: string;
  bodyParams: string[];
}

/** Template message (outside the 24-hour window). Quick-reply buttons need no send-time parameters. */
export function buildWhatsAppTemplate(to: Incoming["replyTo"], tpl: TemplateSend): Record<string, unknown> {
  const addressing = to.kind === "bsuid" ? { recipient: to.value } : { to: to.value };
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    ...addressing,
    type: "template",
    template: { name: tpl.name, language: { code: tpl.languageCode }, components: [{ type: "body", parameters: tpl.bodyParams.map((text) => ({ type: "text", text })) }] },
  };
}

// ---- Outbound ----

const clip = (s: string, n: number) => ([...s].length <= n ? s : [...s].slice(0, n - 1).join("") + "…");

/** Build the Messages API body. Limits: text ≤ 4096; interactive body ≤ 1024, ≤ 3 buttons, title ≤ 20, id ≤ 256. */
export function buildWhatsAppMessage(to: Incoming["replyTo"], out: Outgoing): Record<string, unknown> {
  const addressing = to.kind === "bsuid" ? { recipient: to.value } : { to: to.value };
  const base = { messaging_product: "whatsapp", recipient_type: "individual", ...addressing };
  if (!out.buttons?.length) return { ...base, type: "text", text: { preview_url: false, body: clip(out.text, 4096) } };
  const buttons = out.buttons.slice(0, 3).map((b: Button) => ({ type: "reply", reply: { id: b.id.slice(0, 256), title: clip(b.title, 20) } }));
  return { ...base, type: "interactive", interactive: { type: "button", body: { text: clip(out.text, 1024) }, action: { buttons } } };
}

export interface WhatsAppConfig {
  accessToken: string;
  phoneNumberId: string;
  graphVersion: string;
}

/** Media URLs come from Meta's API; the bearer token is only ever sent to Meta-owned hosts. */
const MEDIA_HOST_SUFFIXES = [".fbsbx.com", ".facebook.com", ".whatsapp.net", ".fbcdn.net"];

export class WhatsAppClient {
  private readonly base: string;
  constructor(
    private readonly cfg: WhatsAppConfig,
    private readonly fetchImpl: FetchLike = fetch,
  ) {
    if (!/^v\d+\.\d+$/.test(cfg.graphVersion)) throw new Error("WHATSAPP_GRAPH_VERSION must look like v27.0");
    this.base = `https://graph.facebook.com/${cfg.graphVersion}`;
  }

  private auth(): Record<string, string> {
    return { authorization: `Bearer ${this.cfg.accessToken}` };
  }

  async send(to: Incoming["replyTo"], out: Outgoing): Promise<SendResult> {
    return this.post(buildWhatsAppMessage(to, out));
  }

  async sendTemplate(to: Incoming["replyTo"], tpl: TemplateSend): Promise<SendResult> {
    if (!/^[a-z0-9_]{1,512}$/.test(tpl.name) || !/^[A-Za-z_]{2,15}$/.test(tpl.languageCode)) return { ok: false, status: 0 };
    return this.post(buildWhatsAppTemplate(to, tpl));
  }

  /** POST /messages; returns the sent message id (messages[0].id), which status webhooks refer to. */
  private async post(body: Record<string, unknown>): Promise<SendResult> {
    const res = await this.fetchImpl(`${this.base}/${encodeURIComponent(this.cfg.phoneNumberId)}/messages`, {
      method: "POST",
      headers: { ...this.auth(), "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => null)) as { messages?: { id?: unknown }[]; error?: { code?: number } } | null;
    if (res.ok) {
      const id = json?.messages?.[0]?.id;
      return { ok: true, status: res.status, messageId: typeof id === "string" && id.length <= 256 ? id : undefined };
    }
    return { ok: false, status: res.status, errorCode: json?.error?.code };
  }

  /**
   * Voice reply: upload the audio (POST /<PHONE_NUMBER_ID>/media, multipart file/type/messaging_product;
   * Meta keeps uploaded media for 30 days), then send it as a basic audio message. audio/mpeg is a
   * supported audio type; a WhatsApp "voice message" proper needs OGG/Opus, which we don't produce.
   */
  async sendAudio(to: Incoming["replyTo"], bytes: Uint8Array, mimeType: string): Promise<{ ok: boolean; status: number; errorCode?: number }> {
    const form = new FormData();
    form.set("messaging_product", "whatsapp");
    form.set("type", mimeType);
    form.set("file", new Blob([bytes as BlobPart], { type: mimeType }), mimeType === "audio/mpeg" ? "verdict.mp3" : "verdict.ogg");
    const up = await this.fetchImpl(`${this.base}/${encodeURIComponent(this.cfg.phoneNumberId)}/media`, { method: "POST", headers: this.auth(), body: form, signal: AbortSignal.timeout(15_000) });
    const info = (await up.json().catch(() => null)) as { id?: unknown; error?: { code?: number } } | null;
    if (!up.ok || typeof info?.id !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(info.id)) return { ok: false, status: up.status, errorCode: info?.error?.code };
    const addressing = to.kind === "bsuid" ? { recipient: to.value } : { to: to.value };
    const res = await this.fetchImpl(`${this.base}/${encodeURIComponent(this.cfg.phoneNumberId)}/messages`, {
      method: "POST",
      headers: { ...this.auth(), "content-type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", ...addressing, type: "audio", audio: { id: info.id } }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return { ok: true, status: res.status };
    const err = (await res.json().catch(() => null)) as { error?: { code?: number } } | null;
    return { ok: false, status: res.status, errorCode: err?.error?.code };
  }

  /** Mark as read and show "typing…" (dismissed on reply or after 25 s). Best effort. */
  async markReadTyping(messageId: string): Promise<void> {
    await this.fetchImpl(`${this.base}/${encodeURIComponent(this.cfg.phoneNumberId)}/messages`, {
      method: "POST",
      headers: { ...this.auth(), "content-type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", status: "read", message_id: messageId, typing_indicator: { type: "text" } }),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => undefined);
  }

  /** GET /<MEDIA_ID> → short-lived url → bytes (bearer), refusing more than maxBytes. */
  async fetchMedia(mediaId: string, maxBytes: number): Promise<{ bytes: Uint8Array; mimeType?: string } | null> {
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(mediaId)) return null;
    const meta = await this.fetchImpl(`${this.base}/${mediaId}?phone_number_id=${encodeURIComponent(this.cfg.phoneNumberId)}`, { headers: this.auth(), signal: AbortSignal.timeout(10_000) });
    if (!meta.ok) return null;
    const info = (await meta.json().catch(() => null)) as { url?: string; mime_type?: string; file_size?: number | string } | null;
    if (!info?.url || !URL.canParse(info.url)) return null;
    const u = new URL(info.url);
    if (u.protocol !== "https:" || !MEDIA_HOST_SUFFIXES.some((s) => u.hostname.endsWith(s))) return null;
    if (Number(info.file_size ?? 0) > maxBytes) return null;
    const res = await this.fetchImpl(u.toString(), { headers: this.auth(), redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!res.ok || !res.body) return null;
    const bytes = await readStreamCapped(res.body, maxBytes);
    return bytes ? { bytes, mimeType: info.mime_type } : null;
  }
}
