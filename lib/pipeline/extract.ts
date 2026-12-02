// Step 3 (§6.2): deterministic entity extraction. Regex first; the LLM may
// only ADD inputs later (§6.5 P5), never remove or override these.
// All spans are offsets into the normalised text.

import { domainToASCII } from "node:url";
import { isValidHostname } from "./domain";
import type { ClaimOrigin, InputValue } from "./types";

/**
 * An Android app filename in text: any run of letters (any script, with combining marks), digits,
 * "_", "-", "()" or "[]" before ".apk" (so "SBI KYC (1).apk" and "बैंक.apk" count), not followed by
 * a letter or digit. Shared by the extractor, the sideload rule and the chat core (one definition).
 */
export const APK_FILENAME = /[\p{L}\p{M}\p{N}_\-()[\]]+\.apk(?![\p{L}\p{M}\p{N}_])/iu;

export const EXTRACTOR_VERSION = "extract-1.0.0";

const TRACKING_PARAMS = /^(utm_[a-z]+|fbclid|gclid|igshid|mc_eid|mc_cid|ref_src)$/i;

// TLDs accepted for BARE domains (no scheme, no www). Avoids "e.g", "Rs.500", "a.m".
const BARE_TLDS = new Set([
  "com", "in", "net", "org", "co", "info", "biz", "xyz", "top", "live", "online", "site", "club", "app", "io",
  "me", "ly", "gl", "cc", "id", "sbi", "shop", "store", "vip", "icu", "buzz", "link", "click", "today", "pro",
  "tech", "win", "bet", "fun", "space", "website", "life", "world", "cfd", "sbs", "rest", "bond", "gd", "at", "to",
]);

export interface ExtractedAmount {
  rupees: number;
  text: string;
  span: { start: number; end: number };
}

export interface Extraction {
  inputs: InputValue[];
  amounts: ExtractedAmount[];
  /** True when any URL path or filename ends in .apk. */
  apkMentioned: boolean;
  extractorVersion: string;
}

function input(kind: InputValue["kind"], value: string, start: number, end: number, origin: ClaimOrigin): InputValue {
  return {
    kind,
    value,
    origin,
    sourceSpan: { start, end },
    // Values read by a model from an image/voice note need confirmation (§6.3a.4).
    confirmation: origin === "ocr" || origin === "stt" ? "PENDING" : "NOT_REQUIRED",
  };
}

/** Normalise a URL: lower-case host (punycode), strip tracking params and fragment. Returns null when unusable. */
export function normalizeUrl(raw: string): string | null {
  const trimmed = raw.replace(/[),.;:!?'"\]]+$/, "");
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = domainToASCII(u.hostname.toLowerCase());
  if (!host || !isValidHostname(host)) return null;
  u.hostname = host;
  u.hash = "";
  u.username = "";
  u.password = "";
  for (const key of [...u.searchParams.keys()]) if (TRACKING_PARAMS.test(key)) u.searchParams.delete(key);
  return u.toString();
}

const URL_WITH_SCHEME = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const URL_WWW = /\bwww\.[^\s<>"'`]+/gi;
const BARE_DOMAIN = /(?<![@\w.\-/])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24}))(\/[^\s<>"'`]*)?(?![\w@-])/gi;

function extractUrls(text: string, origin: ClaimOrigin, out: InputValue[]): void {
  const taken: [number, number][] = [];
  const overlaps = (s: number, e: number) => taken.some(([a, b]) => s < b && e > a);
  for (const re of [URL_WITH_SCHEME, URL_WWW]) {
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (overlaps(start, end)) continue;
      const norm = normalizeUrl(m[0]);
      if (!norm) continue;
      taken.push([start, end]);
      out.push(input("url", norm, start, end, origin));
    }
  }
  for (const m of text.matchAll(BARE_DOMAIN)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlaps(start, end)) continue;
    if (!BARE_TLDS.has(m[2].toLowerCase())) continue;
    const norm = normalizeUrl(m[0]);
    if (!norm) continue;
    taken.push([start, end]);
    out.push(input("url", norm, start, end, origin));
  }
}

// Indian mobile: optional +91 / 91 / 0, then [6-9] + 9 digits, allowing one space or hyphen after 5 digits.
const IN_PHONE = /(?<![\d+])(?:(?:\+|00)?91[\s-]?|0)?([6-9]\d{4})[\s-]?(\d{5})(?!\d)/g;
// International (non-+91): +CC then 6–12 digits with optional separators.
const INTL_PHONE = /(?<![\d+])(?:\+|00)(?!91)([1-9]\d{0,2})[\s-]?((?:\d[\s-]?){6,12}\d)(?!\d)/g;

function extractPhones(text: string, origin: ClaimOrigin, out: InputValue[]): void {
  const seen = new Set<string>();
  const spans: [number, number][] = [];
  for (const m of text.matchAll(INTL_PHONE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const value = `+${m[1]}${m[2].replace(/[\s-]/g, "")}`;
    spans.push([start, end]);
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(input("phone", value, start, end, origin));
  }
  for (const m of text.matchAll(IN_PHONE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (spans.some(([a, b]) => start < b && end > a)) continue;
    const value = `+91${m[1]}${m[2]}`;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(input("phone", value, start, end, origin));
  }
}

// UPI VPA: handle@psp. Excludes e-mail addresses (psp followed by ".tld").
const UPI = /(?<![\w.-])([a-z0-9][a-z0-9._-]{1,255})@([a-z][a-z0-9]{1,63})(?![\w.@-]*\.[a-z]{2,})(?![\w@-])/gi;

function extractUpi(text: string, origin: ClaimOrigin, out: InputValue[]): void {
  for (const m of text.matchAll(UPI)) {
    const start = m.index ?? 0;
    out.push(input("upi", `${m[1]}@${m[2]}`.toLowerCase(), start, start + m[0].length, origin));
  }
}

// SEBI registration numbers: IA (INA), RA (INH), stock broker (INZ), PMS (INP) + 9 digits.
// ⚠ NEEDS VERIFICATION: exact formats against the live SEBI list during ingest (§6.2).
const SEBI_REG = /(?<![A-Z0-9])(IN[AHZP])\s?(\d{9})(?![0-9])/gi;

/** The same §6.2 format as a whole-value test, used by the registry ingest format gate (§6.3a.3). */
export const SEBI_REG_EXACT = /^(IN[AHZP])(\d{9})$/;

function extractSebi(text: string, origin: ClaimOrigin, out: InputValue[]): void {
  for (const m of text.matchAll(SEBI_REG)) {
    const start = m.index ?? 0;
    out.push(input("sebi_reg_no", `${m[1].toUpperCase()}${m[2]}`, start, start + m[0].length, origin));
  }
}

const MULTIPLIER: [RegExp, number][] = [
  [/^(crore|cr|करोड़|करोड|கோடி)$/i, 1e7],
  [/^(lakh|lakhs|lac|lacs|लाख|லட்சம்|லட்சம)$/i, 1e5],
  [/^(k|thousand|हज़ार|हजार|ஆயிரம்)$/i, 1e3],
];
const AMOUNT =
  /(?:(₹|rs\.?|inr|rupees?)\s?([\d,]+(?:\.\d+)?)\s?(crore|cr|lakhs?|lacs?|k|thousand|करोड़|करोड|लाख|हज़ार|हजार|கோடி|லட்சம்|ஆயிரம்)?)|(?:([\d,]+(?:\.\d+)?)\s?(crore|cr|lakhs?|lacs?|करोड़|करोड|लाख|கோடி|லட்சம்)?\s?(rupees?|रुपये|रुपए|ரூபாய்|ரூ))/giu;

function extractAmounts(text: string): ExtractedAmount[] {
  const out: ExtractedAmount[] = [];
  for (const m of text.matchAll(AMOUNT)) {
    const num = Number((m[2] ?? m[4] ?? "").replace(/,/g, ""));
    if (!Number.isFinite(num) || num <= 0) continue;
    const word = (m[3] ?? m[5] ?? "").trim();
    const mult = word ? (MULTIPLIER.find(([re]) => re.test(word))?.[1] ?? 1) : 1;
    const start = m.index ?? 0;
    out.push({ rupees: Math.round(num * mult), text: m[0].trim(), span: { start, end: start + m[0].length } });
  }
  return out;
}

/** Run every deterministic extractor over normalised text. */
export function extractEntities(text: string, origin: ClaimOrigin = "message_text"): Extraction {
  const inputs: InputValue[] = [];
  extractUrls(text, origin, inputs);
  extractUpi(text, origin, inputs);
  extractPhones(text, origin, inputs);
  extractSebi(text, origin, inputs);
  const apkMentioned =
    inputs.some((i) => i.kind === "url" && /\.apk$/i.test(new URL(i.value).pathname)) || APK_FILENAME.test(text);
  return { inputs, amounts: extractAmounts(text), apkMentioned, extractorVersion: EXTRACTOR_VERSION };
}
