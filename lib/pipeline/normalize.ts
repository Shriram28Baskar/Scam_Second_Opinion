// Step 1–2 (§6.1): normalise untrusted text and detect script/language.
// Pure functions. The normalised text is the single source for extraction and
// for quote verification, so every offset (sourceSpan) refers to it.

import type { Language } from "./types";

const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;
// Devanagari (U+0966–096F) and Tamil (U+0BE6–0BEF) digits → ASCII.
const INDIC_DIGIT = /[०-९௦-௯]/g;

function indicDigitToAscii(ch: string): string {
  const cp = ch.codePointAt(0) ?? 0;
  const base = cp >= 0x0be6 ? 0x0be6 : 0x0966;
  return String(cp - base);
}

/** Maximum input length processed (characters). Longer input is truncated, never rejected. */
export const MAX_INPUT_CHARS = 8000;

export function normalizeText(raw: string): string {
  return raw
    .slice(0, MAX_INPUT_CHARS)
    .normalize("NFKC")
    .replace(ZERO_WIDTH, "")
    .replace(INDIC_DIGIT, indicDigitToAscii)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Collapse letter-spacing obfuscation ("O T P", "o.t.p") so keyword rules can
 * match it. Used ONLY for keyword rules, never for extraction offsets.
 */
export function deobfuscateForKeywords(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b([a-z])(?:[\s.\-_*]+([a-z]))(?:[\s.\-_*]+([a-z]))\b/g, (_m, a, b, c) => `${a}${b}${c}`)
    .replace(/\s+/g, " ");
}

export interface ScriptProfile {
  devanagari: number;
  tamil: number;
  latin: number;
}

export function scriptProfile(text: string): ScriptProfile {
  let devanagari = 0;
  let tamil = 0;
  let latin = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x0900 && cp <= 0x097f) devanagari++;
    else if (cp >= 0x0b80 && cp <= 0x0bff) tamil++;
    else if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) latin++;
  }
  return { devanagari, tamil, latin };
}

// Romanised Hindi / Tamil markers (Hinglish / Tanglish). Small, deterministic.
const HINGLISH = /\b(hai|hain|aap|apna|apne|kya|karo|kijiye|bhejo|paisa|paise|nahi|turant|abhi|aapka|aapki|mera|meri|beta|jaldi)\b/gi;
const TANGLISH = /\b(enna|ungal|unga|panunga|anuppunga|seekiram|ippo|illa|vanakkam|amma|appa|kandippa|romba)\b/gi;

export interface LanguageGuess {
  language: Language;
  mix: "none" | "hinglish" | "tanglish";
}

/** Detect the reply language from the text. Code-mixed Latin text maps to its base language. */
export function detectLanguage(text: string): LanguageGuess {
  const p = scriptProfile(text);
  if (p.tamil > 0 && p.tamil >= p.devanagari) return { language: "ta", mix: "none" };
  if (p.devanagari > 0) return { language: "hi", mix: "none" };
  const hi = text.match(HINGLISH)?.length ?? 0;
  const ta = text.match(TANGLISH)?.length ?? 0;
  if (hi >= 2 && hi > ta) return { language: "hi", mix: "hinglish" };
  if (ta >= 2 && ta >= hi) return { language: "ta", mix: "tanglish" };
  return { language: "en", mix: "none" };
}
