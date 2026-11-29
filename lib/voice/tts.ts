// Voice replies (§7.3 "Voice reply if the elder sent voice", §13 beat 2), behind VOICE_REPLIES.
// Sarvam Bulbul REST: POST https://api.sarvam.ai/text-to-speech, `api-subscription-key` header,
// JSON {text ≤ 2,500 chars, language_code, model, speaker, output_audio_codec}; response
// {audios: [base64]} (docs.sarvam.ai text-to-speech/convert, read 2026-11-29).
// MP3 output, because WhatsApp accepts audio/mpeg as an audio message and Telegram's sendVoice
// accepts MP3, so no conversion dependency is needed.
// Voice is always IN ADDITION to the text reply: any failure here just means the text stands alone.

import { z } from "zod";
import type { Report } from "../pipeline/respond";
import type { Language } from "../pipeline/types";
import type { SpeakerMap } from "./speakers";
import { sniffAudio } from "./stt";

export { parseSpeakerSpec, type SpeakerMap } from "./speakers";

export const MAX_TTS_CHARS = 2500;
/** A spoken verdict is well under a minute; anything bigger is not what we asked for. */
const MAX_TTS_AUDIO_BYTES = 5 * 1024 * 1024;
const BCP47: Record<Language, string> = { en: "en-IN", hi: "hi-IN", ta: "ta-IN" };

const clean = (s: string) =>
  s
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();

/** What the voice reply says: the emergency line, the verdict, at most two reasons, the one action. */
export function voiceScript(report: Report): string {
  const lines = [report.emergency, report.title, ...report.reasons.slice(0, 2), report.action].map((l) => clean(l ?? "")).filter(Boolean);
  const script = lines.map((l) => (/[.!?।॥]$/u.test(l) ? l : `${l}.`)).join(" ");
  return [...script].slice(0, MAX_TTS_CHARS).join("");
}

export type TtsOutcome = { ok: true; bytes: Uint8Array; mimeType: "audio/mpeg" } | { ok: false; code: string };

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const TtsResponse = z.object({ audios: z.array(z.string().min(1)).min(1) });

export class SarvamTts {
  readonly modelId: string;
  private readonly apiKey: string;
  private readonly speakers: SpeakerMap;
  private readonly fetchImpl: FetchLike;
  constructor(apiKey: string, modelId: string, speakers: SpeakerMap, fetchImpl: FetchLike = fetch) {
    this.apiKey = apiKey;
    this.modelId = modelId;
    this.speakers = speakers;
    this.fetchImpl = fetchImpl;
  }

  async synthesize(text: string, lang: Language): Promise<TtsOutcome> {
    const input = [...text.trim()].slice(0, MAX_TTS_CHARS).join("");
    if (!input) return { ok: false, code: "TEXT_EMPTY" };
    const speaker = this.speakers[lang];
    if (!speaker) return { ok: false, code: "NO_SPEAKER_FOR_LANGUAGE" }; // never a voice for another language
    let res: Response;
    try {
      res = await this.fetchImpl("https://api.sarvam.ai/text-to-speech", {
        method: "POST",
        headers: { "api-subscription-key": this.apiKey, "content-type": "application/json" },
        body: JSON.stringify({ text: input, language_code: BCP47[lang], model: this.modelId, speaker, output_audio_codec: "mp3", enable_preprocessing: true }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      return { ok: false, code: e instanceof Error && e.name === "TimeoutError" ? "TIMEOUT" : "TRANSPORT_ERROR" };
    }
    if (res.status === 429) return { ok: false, code: "RATE_LIMITED" };
    if (!res.ok) return { ok: false, code: `HTTP_${res.status}` };
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { ok: false, code: "SCHEMA_INVALID" };
    }
    const parsed = TtsResponse.safeParse(body);
    if (!parsed.success) return { ok: false, code: "SCHEMA_INVALID" };
    const bytes = new Uint8Array(Buffer.from(parsed.data.audios[0], "base64"));
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_TTS_AUDIO_BYTES || sniffAudio(bytes) !== "audio/mpeg") return { ok: false, code: "AUDIO_INVALID" };
    return { ok: true, bytes, mimeType: "audio/mpeg" };
  }
}
