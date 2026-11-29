// Stateless confirm-question token (§6.3a.4, plan 2.2). It carries the OCR/STT transcript and the values
// awaiting confirmation, so the server stores nothing between "I read X, is that right?" and the
// answer. AES-256-GCM, not just a signature: the transcript can contain personal details, so the
// token must be confidential as well as tamper-proof. The key comes from env (CHECK_TOKEN_KEY,
// ≥ 32 random bytes, base64) and is never logged. Expiry = OCR_CONFIRM_TIMEOUT_SECONDS (U2).

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";

const AAD = Buffer.from("ssop-check-token-v1");
/** Largest token accepted anywhere (opening, the confirm API, chat session storage). */
export const MAX_TOKEN_CHARS = 48_000;

export const CheckTokenPayload = z.object({
  v: z.literal(1),
  text: z.string().max(8000),
  lang: z.enum(["en", "hi", "ta"]).optional(),
  /** Where the text came from: a screenshot (ocr) or a voice note (stt). Older tokens have none → ocr. */
  origin: z.enum(["ocr", "stt"]).optional(),
  /** Text typed next to the image (caption), analysed as message_text. */
  supplement: z.string().max(1000).optional(),
  /** inputRef()s of the values the user is asked to confirm. URLs can legitimately be ~2,000 chars. */
  pending: z.array(z.string().max(2100)).min(1).max(20),
  iat: z.number().int(),
  exp: z.number().int(),
});
export type CheckTokenPayload = z.infer<typeof CheckTokenPayload>;

export function decodeTokenKey(b64: string): Buffer | null {
  const key = Buffer.from(b64, "base64");
  return key.length >= 32 ? key.subarray(0, 32) : null;
}

export class TokenPayloadError extends Error {
  constructor() {
    super("confirm token payload out of bounds");
  }
}

/** Seal a token. Validates with the SAME schema openCheckToken uses, so an issued token always opens. */
export function sealCheckToken(data: Omit<CheckTokenPayload, "v" | "iat" | "exp">, key: Buffer, ttlSeconds: number, nowMs = Date.now()): string {
  const iat = Math.floor(nowMs / 1000);
  const parsed = CheckTokenPayload.safeParse({ v: 1, ...data, iat, exp: iat + ttlSeconds });
  if (!parsed.success) throw new TokenPayloadError();
  const payload = parsed.data;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AAD);
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const token = Buffer.concat([iv, ct, cipher.getAuthTag()]).toString("base64url");
  if (token.length > MAX_TOKEN_CHARS) throw new TokenPayloadError(); // would be refused when opened
  return token;
}

export type OpenResult = { ok: true; payload: CheckTokenPayload } | { ok: false; code: "TOKEN_INVALID" | "TOKEN_EXPIRED" };

export function openCheckToken(token: string, key: Buffer, nowMs = Date.now()): OpenResult {
  if (typeof token !== "string" || token.length > MAX_TOKEN_CHARS || !/^[A-Za-z0-9_-]+$/.test(token)) return { ok: false, code: "TOKEN_INVALID" };
  const buf = Buffer.from(token, "base64url");
  if (buf.length < 12 + 16 + 2) return { ok: false, code: "TOKEN_INVALID" };
  let json: string;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
    decipher.setAAD(AAD);
    decipher.setAuthTag(buf.subarray(buf.length - 16));
    json = Buffer.concat([decipher.update(buf.subarray(12, buf.length - 16)), decipher.final()]).toString("utf8");
  } catch {
    return { ok: false, code: "TOKEN_INVALID" }; // wrong key or tampered
  }
  let parsed;
  try {
    parsed = CheckTokenPayload.safeParse(JSON.parse(json));
  } catch {
    return { ok: false, code: "TOKEN_INVALID" };
  }
  if (!parsed.success) return { ok: false, code: "TOKEN_INVALID" };
  if (Math.floor(nowMs / 1000) > parsed.data.exp) return { ok: false, code: "TOKEN_EXPIRED" };
  return { ok: true, payload: parsed.data };
}
