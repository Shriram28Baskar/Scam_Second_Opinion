// Channel-neutral message types. WhatsApp and Telegram adapters convert to and from these; the
// core (lib/channels/core.ts) never sees provider payloads.

import type { AlertSeed } from "../guardian/alert";
import type { PaidState } from "../guardian/paid";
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
  /** Provider profile name (WhatsApp contacts[].profile.name, Telegram first_name), cleaned. Display only; never logged. */
  profileName?: string;
}

export type Incoming =
  | (IncomingBase & { kind: "text"; text: string })
  | (IncomingBase & { kind: "image"; mediaId: string; mimeType?: string; caption?: string })
  | (IncomingBase & { kind: "audio"; mediaId: string; mimeType?: string; voice: boolean; /** Sender-supplied (Telegram); untrusted, routing only. */ durationSeconds?: number })
  | (IncomingBase & { kind: "button"; buttonId: string; callbackId?: string; /** WhatsApp template tap: the template message id. */ contextId?: string })
  /** WhatsApp document (§5): only the sender-supplied filename/caption are used; the file is never downloaded. */
  | (IncomingBase & { kind: "document"; filename?: string; mimeType?: string; caption?: string })
  /** WhatsApp contact card(s) (§5): only the phone numbers are kept, to be checked. */
  | (IncomingBase & { kind: "contacts"; contacts: { phones: string[] }[] })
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
  /** The last verdict, for [Tell <guardian>] and [What should I do?] (redacted evidence, no raw text unless shared). */
  seed?: AlertSeed;
  /** True once the last verdict was sent to a guardian, so [Tell <guardian>] isn't offered twice. */
  told?: boolean;
  /** Golden-hour prompts in progress (§7.5). */
  paid?: PaidState;
  /** When guardians were last paged for "I already paid" (no repeat page within 30 minutes). */
  paidPagedAt?: number;
  /** "I already paid" without consent: [Tell <guardian>] pages the guardians about the payment. */
  paidAsk?: boolean;
  /** The elder tapped [Share my number] and we're waiting for them to type it. */
  awaitingPhone?: boolean;
  /** Scammer details (UPI ids, phone numbers, links) from the last check, to prefill the complaint. */
  lastEntities?: string[];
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
  tell: "tell",
  todo: "todo",
  addFamily: "addg",
  paidSkip: "pd:skip",
  paidDone: "pd:done",
  lang: (l: Language) => `lang:${l}`,
} as const;
