// Redaction before storage, logging or display to a third party (§10):
// OTPs near "OTP" words, card numbers (Luhn), Aadhaar-like numbers (Verhoeff),
// PAN, and bank account numbers near account keywords.

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return digits.length >= 13 && sum % 10 === 0;
}

const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5], [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7], [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3], [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4], [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7], [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

export function verhoeffValid(digits: string): boolean {
  let c = 0;
  const rev = digits.split("").reverse();
  for (let i = 0; i < rev.length; i++) c = VERHOEFF_D[c][VERHOEFF_P[i % 8][Number(rev[i])]];
  return c === 0;
}

/**
 * A bank account number (9–18 digits, §6.2) within 20 non-digit characters after an account word
 * (a/c, acct, account as substrings, so "BankAccount"/"accountNo" count; "acc" as a whole word; खाता,
 * கணக்கு). Shared by redact() and the §6.2 extractor so both agree.
 */
export const ACCOUNT_NEAR_KEYWORD = /((?:a\/c|acct|account|\bacc\b|खाता|கணக்கு)[^0-9\n]{0,20})(\d{9,18})(?!\d)/giu;

export const mask = (s: string) => (s.length <= 4 ? "****" : `${"*".repeat(Math.max(4, s.length - 4))}${s.slice(-4)}`);

export function redact(text: string): string {
  return (
    text
      // OTP-like codes within ~30 chars after an OTP / code / PIN word.
      .replace(/((?:otp|one[\s-]?time password|verification code|code|pin|ओटीपी|ஓடிபி)[^0-9\n]{0,30})(\d{4,8})(?!\d)/gi, (_m, pre: string) => `${pre}[OTP]`)
      // Card numbers (13–19 digits, optional spaces/hyphens), Luhn-valid only.
      .replace(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, (m) => {
        const d = m.replace(/[ -]/g, "");
        return luhnValid(d) ? `[CARD ${mask(d)}]` : m;
      })
      // Aadhaar-like 12 digits (first digit 2–9), Verhoeff-valid only.
      .replace(/(?<!\d)([2-9]\d{3})[ -]?(\d{4})[ -]?(\d{4})(?!\d)/g, (m, a: string, b: string, c: string) =>
        verhoeffValid(a + b + c) ? "[AADHAAR ****]" : m,
      )
      // PAN: 5 letters, 4 digits, 1 letter.
      .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, "[PAN]")
      // Account numbers near account keywords.
      .replace(ACCOUNT_NEAR_KEYWORD, (_m, pre: string, n: string) => `${pre}[A/C ${mask(n)}]`)
  );
}

/** Evidence with its claim quote redacted: a quote can carry the sentence with the OTP (storage, alerts). */
export function redactEvidence<T extends { claim?: { quote?: string } }>(evidence: T[]): T[] {
  return evidence.map((e) => (e.claim?.quote ? { ...e, claim: { ...e.claim, quote: redact(e.claim.quote) } } : e));
}
