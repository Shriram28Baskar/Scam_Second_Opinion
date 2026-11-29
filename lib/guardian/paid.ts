// "I already paid": golden-hour flow (spec §7.5, §13 beat 5). Pure functions; the chat core keeps
// the state in the (server-side, expiring) chat session.
//   1. 1930 first, always, before any question (the core sends it; this module never delays it).
//   2. Five short, skippable prompts: bank/app, amount, date/time, 12-digit UTR, who got the money.
//   3. A ready-to-paste complaint summary for cybercrime.gov.in (English + the user's language),
//      an attachments checklist, the 1930 acknowledgement reminder and a bank script.
//   4. Never ask for a PIN, OTP or password. Anything that looks like one is dropped, never stored,
//      and the user is warned. All free text is redacted (OTPs, cards, Aadhaar, PAN, accounts).
// We don't name a bank's phone number (we can't verify one); the script says where to find it.

import { t } from "../i18n";
import type { Language } from "../pipeline/types";
import { redact } from "../security/redact";

export type PaidField = "bank" | "amount" | "time" | "utr" | "payee";
export const PAID_STEPS: PaidField[] = ["bank", "amount", "time", "utr", "payee"];

export interface PaidState {
  step: number;
  answers: Partial<Record<PaidField, string>>;
  startedAt: number;
  /** Scammer details from the message checked just before (UPI ids, numbers, links), already redacted. */
  prefill?: string[];
}

/** PIN / OTP / password / CVV words in en, hi, ta (and common transliterations). */
const SECRET_WORDS = /(\b(?:m?pin|otp|password|passcode|passwd|cvv|cvc)\b|पिन|ओटीपी|पासवर्ड|பின்|ஓடிபி|கடவுச்சொல்)/iu;

/** True when the text names a secret AND carries a code-like value, or is a bare "PIN 1234"-style reply. */
export function looksLikeSecret(text: string): boolean {
  return SECRET_WORDS.test(text) && /\d{3,}|\S{6,}/u.test(text.replace(SECRET_WORDS, ""));
}

const clip = (s: string, n: number) => {
  const x = s.replace(/\s+/g, " ").trim();
  return [...x].length <= n ? x : [...x].slice(0, n - 1).join("") + "…";
};

export type AnswerResult = { ok: true; value: string } | { ok: false; reason: "secret" | "invalid" };

/** Amount in rupees: "₹ 50,000", "Rs.5000", "50000 rupees", "1.5 lakh". */
export function parseAmount(text: string): number | null {
  const s = text.normalize("NFKC").toLowerCase().replace(/,/g, "");
  const lakh = s.match(/(\d+(?:\.\d+)?)\s*(?:lakh|lac|लाख|லட்சம்)/u);
  if (lakh) return Math.round(Number(lakh[1]) * 100_000);
  const m = s.match(/(\d+(?:\.\d{1,2})?)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 && n < 1e10 ? Math.round(n) : null;
}

export const formatRupees = (n: number) => `₹${new Intl.NumberFormat("en-IN").format(n)}`;

export function acceptAnswer(field: PaidField, text: string): AnswerResult {
  if (looksLikeSecret(text)) return { ok: false, reason: "secret" };
  switch (field) {
    case "amount": {
      const n = parseAmount(text);
      return n === null ? { ok: false, reason: "invalid" } : { ok: true, value: formatRupees(n) };
    }
    case "utr": {
      // A UTR is 12 digits. Kept verbatim (not run through Aadhaar redaction): the user typed it as a UTR.
      const d = text.normalize("NFKC").replace(/[\s-]/g, "");
      return /^\d{12}$/.test(d) ? { ok: true, value: d } : { ok: false, reason: "invalid" };
    }
    case "payee":
      return { ok: true, value: clip(redact(text), 200) };
    default:
      return { ok: true, value: clip(redact(text), 60) };
  }
}

export function promptFor(lang: Language, step: number): string {
  return t(lang, `paid.q.${PAID_STEPS[step]}`);
}

function complaintIn(lang: Language, s: PaidState): string {
  const a = s.answers;
  const unknown = t(lang, "paid.unknown");
  const payee = [a.payee, ...(s.prefill ?? [])].filter(Boolean).join("; ");
  return [
    t(lang, "paid.complaint.title"),
    t(lang, "paid.complaint.intro"),
    `• ${t(lang, "paid.f.bank")}: ${a.bank ?? unknown}`,
    `• ${t(lang, "paid.f.amount")}: ${a.amount ?? unknown}`,
    `• ${t(lang, "paid.f.time")}: ${a.time ?? unknown}`,
    `• ${t(lang, "paid.f.utr")}: ${a.utr ?? unknown}`,
    `• ${t(lang, "paid.f.payee")}: ${payee || unknown}`,
    t(lang, "paid.complaint.ack"),
  ].join("\n");
}

/** The final messages: complaint (en, plus the user's language), checklist and bank script. */
export function paidSummary(lang: Language, s: PaidState): string[] {
  const out = [complaintIn("en", s)];
  if (lang !== "en") out.push(complaintIn(lang, s));
  const utr = s.answers.utr ?? t(lang, "paid.utrPlaceholder");
  out.push([t(lang, "paid.next"), t(lang, "paid.checklist"), "", t(lang, "paid.bankScript", { utr }), "", t(lang, "paid.ackReminder")].join("\n"));
  return out;
}

/** Short, redacted lines for the guardian's URGENT page (only what the elder chose to give). */
export function paidDetailLines(lang: Language, s: PaidState): string[] {
  const a = s.answers;
  const rows: [PaidField, string | undefined][] = [["bank", a.bank], ["amount", a.amount], ["time", a.time], ["utr", a.utr], ["payee", a.payee]];
  return rows.filter(([, v]) => v).map(([f, v]) => `${t(lang, `paid.f.${f}`)}: ${v}`);
}
