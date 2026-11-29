// Channel-neutral message types. WhatsApp and Telegram adapters convert to and from these; the
// core (lib/channels/core.ts) never sees provider payloads.

import type { Language } from "../pipeline/types";

export type ChannelId = "whatsapp" | "telegram";

export interface IncomingBase {
  channel: ChannelId;
  /** Provider message id (WhatsApp wamid, Telegram update/callback id). Idempotency key. */
  messageId: string;
  /** Stable per-user id from the provider: WhatsApp BSUID (or wa_id when absent), Telegram chat id. Never logged. */
  userId: string;
  /** Where to send the reply (may differ from userId, e.g. WhatsApp wa_id vs BSUID). Never logged. */
  replyTo: { kind: "bsuid" | "wa_id" | "tg_chat"; value: string };
  forwarded?: boolean;
}

export type Incoming =
  | (IncomingBase & { kind: "text"; text: string })
  | (IncomingBase & { kind: "image"; mediaId: string; mimeType?: string; caption?: string })
  | (IncomingBase & { kind: "audio"; mediaId: string; mimeType?: string; voice: boolean; /** Sender-supplied (Telegram); untrusted, routing only. */ durationSeconds?: number })
  | (IncomingBase & { kind: "button"; buttonId: string; callbackId?: string })
  | (IncomingBase & { kind: "unsupported"; providerType: string });

export interface Button {
  /** Short, ≤ 64 bytes (Telegram callback_data limit). */
  id: string;
  /** ≤ 20 characters (WhatsApp reply-button title limit). */
  title: string;
}

export interface Outgoing {
  text: string;
  /** At most 3 (WhatsApp reply-button limit). */
  buttons?: Button[];
  /**
   * Also say this as a voice message, AFTER the text is sent (VOICE_REPLIES). Synthesised by the
   * delivery step, so a TTS or upload failure can never delay or replace the text reply.
   */
  voice?: { script: string; lang: Language };
}

export interface ChatSession {
  lang?: Language;
  /** Encrypted confirm token (lib/security/checkToken.ts) for the open screenshot question. */
  pendingToken?: string;
  awaitingCorrection?: boolean;
  /** Redacted "Tell me more" text for the last verdict. */
  more?: string;
  updatedAt: number;
}

/** Server-side state for chat channels. Memory for dev/tests; Supabase in production. */
export interface ChannelStore {
  /** true the first time a provider message id is seen; false on replays (Meta and Telegram retry). */
  claimMessage(channel: ChannelId, messageId: string): Promise<boolean>;
  getSession(userKey: string): Promise<ChatSession | null>;
  putSession(userKey: string, session: ChatSession): Promise<void>;
  deleteSession(userKey: string): Promise<void>;
}

export const BUTTON_IDS = {
  more: "more",
  paid: "paid",
  yes: "cf:yes",
  no: "cf:no",
  skip: "cf:skip",
  lang: (l: Language) => `lang:${l}`,
} as const;
