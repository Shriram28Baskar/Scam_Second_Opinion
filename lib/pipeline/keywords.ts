// Deterministic keyword matching over normalised text (§6.2). Latin phrases
// match on word boundaries; Indic phrases match as substrings (JS \b is ASCII-only).

import { deobfuscateForKeywords } from "./normalize";

export type PhraseLists = Partial<Record<"en" | "hi" | "ta", string[]>>;

export interface PhraseHit {
  phrase: string;
  index: number;
}

const LATIN = /^[\x20-\x7e]+$/;
const cache = new Map<string, RegExp>();

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function latinRegex(phrase: string): RegExp {
  let re = cache.get(phrase);
  if (!re) {
    const body = escapeRegex(phrase.toLowerCase()).replace(/\s+/g, "\\s+");
    re = new RegExp(`(?<![a-z0-9])${body}(?![a-z0-9])`, "i");
    cache.set(phrase, re);
  }
  return re;
}

export function flatten(lists: PhraseLists): string[] {
  return [...(lists.en ?? []), ...(lists.hi ?? []), ...(lists.ta ?? [])];
}

/** First phrase that occurs in `text`, or null. Checks the de-obfuscated form too ("O T P" → "otp"). */
export function findPhrase(text: string, phrases: string[]): PhraseHit | null {
  const lower = text.toLowerCase();
  const deob = deobfuscateForKeywords(text);
  for (const phrase of phrases) {
    if (LATIN.test(phrase)) {
      const re = latinRegex(phrase);
      const m = re.exec(lower) ?? re.exec(deob);
      if (m) return { phrase, index: m.index };
    } else {
      const i = lower.indexOf(phrase.toLowerCase());
      if (i >= 0) return { phrase, index: i };
    }
  }
  return null;
}

export function containsAny(text: string, phrases: string[]): boolean {
  return findPhrase(text, phrases) !== null;
}

const stemCache = new Map<string, RegExp>();
/**
 * Like containsAny, but a Latin phrase also matches with trailing letters ("call" → "calls", "called",
 * "calling"). For deny-lists that must fail closed: over-matching is safe, a missed inflection is not.
 * Indic phrases already match as substrings.
 */
export function containsAnyStem(text: string, phrases: string[]): boolean {
  const lower = text.toLowerCase();
  const deob = deobfuscateForKeywords(text);
  for (const phrase of phrases) {
    if (LATIN.test(phrase)) {
      let re = stemCache.get(phrase);
      if (!re) {
        re = new RegExp(`(?<![a-z0-9])${escapeRegex(phrase.toLowerCase()).replace(/\s+/g, "\\s+")}`, "i");
        stemCache.set(phrase, re);
      }
      if (re.test(lower) || re.test(deob)) return true;
    } else if (lower.includes(phrase.toLowerCase())) {
      return true;
    }
  }
  return false;
}

// A Tamil or Devanagari word that ends in a dead consonant (pulli U+0BCD / halant U+094D) loses that
// sign when a case ending is added: நபர் → நபரிடம், நபருக்கு, நபரை. The ending starts with a dependent
// vowel sign (or the virama itself, as in நபர்கள்).
const FINAL_VIRAMA = /[्்]$/u;
const VOWEL_SIGN_OR_VIRAMA = /^[ा-्ா-்]$/u;

/**
 * Like containsAny, for ALLOWLISTS that must stay strict: an Indic phrase ending in a pulli/halant also
 * matches when a vowel sign takes that sign's place (a case ending), and in no other way. A phrase with
 * no final virama matches as a substring (it already covers suffixes such as Hindi एजेंट → एजेंटों), and
 * Latin phrases keep whole-word matching.
 */
export function containsAnyInflected(text: string, phrases: string[]): boolean {
  const lower = text.toLowerCase();
  for (const phrase of phrases) {
    if (LATIN.test(phrase) || !FINAL_VIRAMA.test(phrase)) {
      if (containsAny(text, [phrase])) return true;
      continue;
    }
    const stem = phrase.slice(0, -1).toLowerCase();
    for (let i = lower.indexOf(stem); i >= 0; i = lower.indexOf(stem, i + 1)) {
      const next = lower[i + stem.length];
      if (next !== undefined && VOWEL_SIGN_OR_VIRAMA.test(next)) return true;
    }
  }
  return false;
}

/** Split into sentences on . ! ? । (Devanagari danda) and newlines. */
export function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?।])\s+|\n+/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * A sentence-level rule: some sentence contains a `subject` phrase AND a `request`
 * phrase, and does NOT contain a negation phrase. Returns the matching sentence.
 */
export function sentenceRule(
  text: string,
  subject: string[],
  request: string[],
  negations: string[] = [],
): { sentence: string; subject: string; request: string } | null {
  for (const s of sentences(text)) {
    const subj = findPhrase(s, subject);
    if (!subj) continue;
    const req = findPhrase(s, request);
    if (!req) continue;
    if (negations.length && containsAny(s, negations)) continue;
    return { sentence: s, subject: subj.phrase, request: req.phrase };
  }
  return null;
}
