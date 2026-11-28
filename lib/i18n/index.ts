// Minimal i18n: flat key → template maps for en/hi/ta. Every key must exist in
// all three (enforced by a test). Missing keys fall back to English, never to
// an empty string.

import en from "./en.json";
import hi from "./hi.json";
import ta from "./ta.json";
import type { Language } from "../pipeline/types";

const DICTS: Record<Language, Record<string, string>> = { en, hi, ta };

export function hasKey(key: string): boolean {
  return key in en;
}

export function t(lang: Language, key: string, params: Record<string, string | number> = {}): string {
  const template = DICTS[lang][key] ?? DICTS.en[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m));
}

export const LANGUAGES: Language[] = ["en", "hi", "ta"];
export const DICTIONARIES = DICTS;
