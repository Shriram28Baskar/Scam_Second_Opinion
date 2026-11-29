// Address encryption and invite codes (plan §A2/B2, spec §7.1, §11).
//   * Sendable addresses (WhatsApp BSUID or wa_id, Telegram chat id) and the elder's callback phone
//     number are stored only as AES-256-GCM ciphertext under ADDRESS_ENC_KEY (≥ 32 random bytes,
//     base64). The database never sees plaintext; plaintext exists only in memory while sending.
//     The AAD binds each ciphertext to its purpose, so an address can't be replayed as a phone number.
//   * Invite codes: 8 characters from a 31-letter alphabet without look-alikes (0/O, 1/I/L), so
//     ~8.5 × 10^11 codes, single-use, 24-hour expiry, attempts rate-limited. Only HMAC(code) is stored.

import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomInt } from "node:crypto";
import type { Incoming } from "../channels/types";
import type { ChannelId } from "../channels/types";

export type Address = { channel: ChannelId; to: Incoming["replyTo"] };
type Purpose = "address" | "phone";

const AAD: Record<Purpose, Buffer> = { address: Buffer.from("ssop-address-v1"), phone: Buffer.from("ssop-callback-phone-v1") };

export function decodeKey(b64: string | undefined): Buffer | null {
  if (!b64) return null;
  const k = Buffer.from(b64, "base64");
  return k.length >= 32 ? k.subarray(0, 32) : null;
}

function seal(plain: string, key: Buffer, purpose: Purpose): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(AAD[purpose]);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1.${Buffer.concat([iv, ct, c.getAuthTag()]).toString("base64url")}`;
}

function open(sealed: string | null | undefined, key: Buffer, purpose: Purpose): string | null {
  if (typeof sealed !== "string" || !sealed.startsWith("v1.") || sealed.length > 2048) return null;
  const buf = Buffer.from(sealed.slice(3), "base64url");
  if (buf.length < 12 + 16 + 1) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
    d.setAAD(AAD[purpose]);
    d.setAuthTag(buf.subarray(buf.length - 16));
    return Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]).toString("utf8");
  } catch {
    return null; // wrong key or tampered: treated as "no address", never as a crash
  }
}

const KINDS = new Set(["bsuid", "wa_id", "tg_chat"]);

export function sealAddress(a: Address, key: Buffer): string {
  return seal(JSON.stringify({ c: a.channel, k: a.to.kind, v: a.to.value }), key, "address");
}

export function openAddress(sealed: string | null | undefined, key: Buffer): Address | null {
  const plain = open(sealed, key, "address");
  if (!plain) return null;
  try {
    const p = JSON.parse(plain) as { c?: unknown; k?: unknown; v?: unknown };
    if ((p.c !== "whatsapp" && p.c !== "telegram") || !KINDS.has(p.k as string) || typeof p.v !== "string" || !p.v) return null;
    return { channel: p.c, to: { kind: p.k as Incoming["replyTo"]["kind"], value: p.v } };
  } catch {
    return null;
  }
}

export const sealPhone = (e164: string, key: Buffer) => seal(e164, key, "phone");
export const openPhone = (sealed: string | null | undefined, key: Buffer) => open(sealed, key, "phone");

/**
 * The elder's own number, as they typed or shared it, normalised to E.164. Indian mobile numbers
 * may be typed as 10 digits (leading 6–9), with 0 or +91. Other countries must be typed with "+".
 * Returns null for anything that isn't clearly a phone number: we never guess (plan §A2.3).
 */
export function normalisePhone(raw: string): string | null {
  const s = raw.normalize("NFKC").replace(/[\s().-]/g, "");
  if (/^\+[1-9]\d{7,14}$/.test(s)) return s;
  const d = s.replace(/^\+/, "");
  if (/^[6-9]\d{9}$/.test(d)) return `+91${d}`;
  if (/^0[6-9]\d{9}$/.test(d)) return `+91${d.slice(1)}`;
  if (/^91[6-9]\d{9}$/.test(d)) return `+${d}`;
  return null;
}

/** WhatsApp wa_id is the number in international format without "+". */
export const phoneFromWaId = (waId: string) => normalisePhone(`+${waId}`);

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 31 symbols, no 0/O, 1/I/L
export const INVITE_CODE_RE = /^[A-HJKMNP-Z2-9]{8}$/;

export function newInviteCode(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}

/** Canonical form of a typed code: upper-case, spaces/hyphens removed. Null if it can't be a code. */
export function canonicalInviteCode(raw: string): string | null {
  const c = raw.normalize("NFKC").toUpperCase().replace(/[\s-]/g, "");
  return INVITE_CODE_RE.test(c) ? c : null;
}

export function hashInviteCode(code: string, hmacKey: Buffer): string {
  return createHmac("sha256", hmacKey).update(`invite:${code}`).digest("hex");
}
