// SARVAM_TTS_SPEAKER parsing, dependency-free so lib/env.ts can validate it without importing the
// voice providers.
import type { Language } from "../pipeline/types";

export type SpeakerMap = Partial<Record<Language, string>>;
const SPEAKER_ID = /^[a-z0-9_]{2,64}$/;

/**
 * SARVAM_TTS_SPEAKER: one speaker id for every language ("simran_en_customer"), or a per-language
 * list ("en:simran_en_customer,hi:aparna_hi_customer,ta:gokul_ta_narration"). Bulbul v4 personas are
 * per language, so a list is the normal setting. Returns null for anything malformed.
 */
export function parseSpeakerSpec(spec: string): SpeakerMap | null {
  const s = spec.trim();
  if (SPEAKER_ID.test(s)) return { en: s, hi: s, ta: s };
  const out: SpeakerMap = {};
  for (const part of s.split(",")) {
    const m = /^(en|hi|ta):([a-z0-9_]{2,64})$/.exec(part.trim());
    if (!m || out[m[1] as Language]) return null;
    out[m[1] as Language] = m[2];
  }
  return Object.keys(out).length ? out : null;
}
