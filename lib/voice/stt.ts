// Voice-note transcription (§4.1, §6.1, plan §A8). The transcript goes through the SAME deterministic
// extractors with origin "stt", so cap C3 and the confirm question (§6.3a.4) apply to every value
// heard in the note, exactly as for screenshots. Audio is processed in memory and never stored by us.
//
// Routing: Sarvam Saaras REST for notes under 30 s (its REST limit) or of unknown length; Gemini audio
// understanding for longer notes, and whenever Sarvam fails or hears nothing. Fails closed with a
// typed code, like lib/llm/vision.ts.
//
// Sources (read 2026-11-29):
//   Sarvam  https://docs.sarvam.ai/api-reference-docs/speech-to-text/transcribe (multipart `file`,
//           `api-subscription-key` header, model/mode/language_code/keyterms; keyterms are saaras:v4
//           only; OGG/OPUS, MP3, AAC, M4A, AMR, WAV, WebM, FLAC accepted; REST "under 30 seconds";
//           mode "transcribe" normalises spoken numbers to digits).
//   Gemini  https://aistudio.google.com/docs/transcribe.md and /docs/audio.md (inline
//           {type:"audio", data, mime_type}; request ≤ 20 MB in total; generation_config.
//           transcription_config {mode, custom_vocabulary}; supported formats exclude AMR).

import { z } from "zod";
import { extractInteractionText, INTERACTIONS_ENDPOINT } from "../llm/gemini";
import { LlmError } from "../llm/provider";
import { MAX_INPUT_CHARS } from "../pipeline/normalize";

/** Gemini's inline request cap is 20 MB after base64 (×4/3), so raw audio stays at 14 MB. */
export const MAX_AUDIO_BYTES = 14 * 1024 * 1024;
/** Upper bound per note: bounds cost and latency. A longer note gets a clear "too long" reply. */
export const MAX_AUDIO_SECONDS = 600;
/** Sarvam REST: "for quick responses under 30 seconds". */
export const SARVAM_REST_MAX_SECONDS = 30;
/**
 * Generic domain terms only (plan §A8), to bias recognition toward words scams use. Never demo- or
 * eval-specific values (names, numbers, domains): that would game V11 and the eval.
 */
export const STT_KEYTERMS = ["SEBI", "RBI", "UPI", "CBI", "AnyDesk", "OTP"];

export type AudioMime = "audio/ogg" | "audio/mpeg" | "audio/mp4" | "audio/aac" | "audio/amr" | "audio/wav" | "audio/webm" | "audio/flac";

const at = (b: Uint8Array, offset: number, s: string) => b.length >= offset + s.length && [...s].every((c, i) => b[offset + i] === c.charCodeAt(0));

/** Identify the audio container from its magic bytes. The declared type is never trusted on its own. */
export function sniffAudio(b: Uint8Array): AudioMime | null {
  if (at(b, 0, "OggS")) return "audio/ogg";
  if (at(b, 0, "ID3")) return "audio/mpeg";
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return "audio/aac"; // ADTS: 12-bit sync, layer 00
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return "audio/mpeg"; // MPEG audio frame sync
  if (at(b, 4, "ftyp")) return "audio/mp4";
  if (at(b, 0, "#!AMR")) return "audio/amr";
  if (at(b, 0, "RIFF") && at(b, 8, "WAVE")) return "audio/wav";
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "audio/webm";
  if (at(b, 0, "fLaC")) return "audio/flac";
  return null;
}

/**
 * Duration of an Ogg/Opus stream: the last page's granule position minus the OpusHead pre-skip, at
 * Opus's fixed 48 kHz granule rate (RFC 7845). Returns null rather than guessing for anything else.
 * Only used for routing and the length limit; the bytes are untrusted, so a wrong value can at most
 * send the note to the other engine.
 */
export function oggOpusDurationSeconds(b: Uint8Array): number | null {
  if (b.length < 47 || !at(b, 0, "OggS")) return null;
  const dataStart = 27 + b[26];
  if (!at(b, dataStart, "OpusHead") || b.length < dataStart + 19) return null;
  const preSkip = b[dataStart + 10] | (b[dataStart + 11] << 8);
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let i = b.length - 27; i >= dataStart; i--) {
    if (b[i] !== 0x4f || !at(b, i, "OggS") || b[i + 4] !== 0) continue;
    const granule = view.getBigInt64(i + 6, true);
    if (granule < 0n) continue; // -1: no packet ends on this page
    const samples = Number(granule) - preSkip;
    return Number.isFinite(samples) && samples >= 0 ? samples / 48_000 : null;
  }
  return null;
}

export class SttError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export interface SttEngine {
  readonly name: "sarvam" | "gemini";
  readonly modelId: string;
  /** Notes at or above this length are not sent to this engine (Sarvam REST: 30 s). */
  readonly maxSeconds?: number;
  accepts(mime: AudioMime): boolean;
  /** Throws SttError with a typed code; never returns provider error text. */
  transcribe(bytes: Uint8Array, mime: AudioMime): Promise<{ text: string; languageCode?: string }>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

async function post(fetchImpl: FetchLike, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  try {
    return await fetchImpl(url, { ...init, method: "POST", signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new SttError(e instanceof Error && e.name === "TimeoutError" ? "TIMEOUT" : "TRANSPORT_ERROR");
  }
}

function statusError(res: Response): SttError {
  return new SttError(res.status === 429 ? "RATE_LIMITED" : `HTTP_${res.status}`);
}

const EXT: Record<AudioMime, string> = { "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/amr": "amr", "audio/wav": "wav", "audio/webm": "webm", "audio/flac": "flac" };

const SarvamResponse = z.object({ transcript: z.string(), language_code: z.string().nullable().optional() });

export class SarvamStt implements SttEngine {
  readonly name = "sarvam" as const;
  readonly maxSeconds = SARVAM_REST_MAX_SECONDS;
  readonly modelId: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;
  constructor(apiKey: string, modelId: string, fetchImpl: FetchLike = fetch) {
    this.apiKey = apiKey;
    this.modelId = modelId;
    this.fetchImpl = fetchImpl;
  }

  accepts(mime: AudioMime): boolean {
    return mime in EXT; // every format we sniff is in Sarvam's documented list
  }

  async transcribe(bytes: Uint8Array, mime: AudioMime): Promise<{ text: string; languageCode?: string }> {
    const form = new FormData();
    form.set("file", new Blob([bytes as BlobPart], { type: mime }), `voice.${EXT[mime]}`);
    form.set("model", this.modelId);
    form.set("mode", "transcribe");
    form.set("language_code", "unknown"); // auto-detect hi / ta / en and code-mix
    if (this.modelId.startsWith("saaras:v4")) form.set("keyterms", JSON.stringify(STT_KEYTERMS)); // v3 answers 400
    const res = await post(this.fetchImpl, "https://api.sarvam.ai/speech-to-text", { headers: { "api-subscription-key": this.apiKey }, body: form }, 20_000);
    if (!res.ok) throw statusError(res);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new SttError("SCHEMA_INVALID");
    }
    const parsed = SarvamResponse.safeParse(body);
    if (!parsed.success) throw new SttError("SCHEMA_INVALID");
    return { text: parsed.data.transcript, languageCode: parsed.data.language_code ?? undefined };
  }
}

/** Gemini's documented audio MIME types (no AMR). */
const GEMINI_MIME: Partial<Record<AudioMime, string>> = { "audio/ogg": "audio/ogg", "audio/mpeg": "audio/mpeg", "audio/mp4": "audio/m4a", "audio/aac": "audio/aac", "audio/wav": "audio/wav", "audio/webm": "audio/webm", "audio/flac": "audio/flac" };

export class GeminiStt implements SttEngine {
  readonly name = "gemini" as const;
  readonly maxSeconds = undefined;
  readonly modelId: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;
  constructor(apiKey: string, modelId: string, fetchImpl: FetchLike = fetch) {
    this.apiKey = apiKey;
    this.modelId = modelId;
    this.fetchImpl = fetchImpl;
  }

  accepts(mime: AudioMime): boolean {
    return mime in GEMINI_MIME;
  }

  async transcribe(bytes: Uint8Array, mime: AudioMime): Promise<{ text: string }> {
    const mimeType = GEMINI_MIME[mime];
    if (!mimeType) throw new SttError("UNSUPPORTED_AUDIO");
    const res = await post(
      this.fetchImpl,
      INTERACTIONS_ENDPOINT,
      {
        headers: { "x-goog-api-key": this.apiKey, "content-type": "application/json" },
        body: JSON.stringify({
          model: this.modelId,
          input: [{ type: "audio", data: Buffer.from(bytes).toString("base64"), mime_type: mimeType }],
          store: false,
          // Verbatim, never "smart": smart mode applies spoken editing instructions found in the audio,
          // so a scammer's voice note could rewrite its own transcript.
          generation_config: { transcription_config: { mode: { type: "verbatim" }, custom_vocabulary: STT_KEYTERMS } },
        }),
      },
      45_000,
    );
    if (!res.ok) throw statusError(res);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new SttError("SCHEMA_INVALID");
    }
    const status = (body as { status?: unknown } | null)?.status;
    if (status !== undefined && status !== "completed") throw new SttError("STT_INCOMPLETE");
    try {
      return { text: extractInteractionText(body) };
    } catch (e) {
      throw new SttError(e instanceof LlmError ? e.code : "SCHEMA_INVALID");
    }
  }
}

export interface SttOptions {
  /** The type the channel declared (logged nowhere; the bytes decide). */
  declaredMime?: string;
  /** Sender-supplied length (Telegram `duration`). The OGG/Opus bytes win when readable. */
  durationSeconds?: number;
}

export type SttOutcome =
  | {
      ok: true;
      text: string;
      /** BCP-47 code the engine detected, if any. Evaluation only. */
      languageCode?: string;
      provider: "sarvam" | "gemini";
      modelId: string;
      durationSeconds: number | null;
      /** True when an engine other than the first configured one produced the transcript. */
      fellBack: boolean;
    }
  | { ok: false; code: string };

export async function transcribeAudio(bytes: Uint8Array, opts: SttOptions, engines: SttEngine[]): Promise<SttOutcome> {
  if (bytes.byteLength === 0) return { ok: false, code: "AUDIO_EMPTY" };
  if (bytes.byteLength > MAX_AUDIO_BYTES) return { ok: false, code: "AUDIO_TOO_LARGE" };
  const mime = sniffAudio(bytes);
  if (!mime) return { ok: false, code: "UNSUPPORTED_AUDIO" };
  const hint = opts.durationSeconds !== undefined && Number.isFinite(opts.durationSeconds) && opts.durationSeconds >= 0 ? opts.durationSeconds : null;
  const duration = (mime === "audio/ogg" ? oggOpusDurationSeconds(bytes) : null) ?? hint;
  if (duration !== null && duration > MAX_AUDIO_SECONDS) return { ok: false, code: "AUDIO_TOO_LONG" };
  if (engines.length === 0) return { ok: false, code: "STT_NOT_CONFIGURED" };

  const eligible = engines.filter((e) => e.accepts(mime) && !(e.maxSeconds !== undefined && duration !== null && duration >= e.maxSeconds));
  if (eligible.length === 0) return { ok: false, code: "NO_ENGINE_FOR_AUDIO" };
  let lastCode = "NO_SPEECH_FOUND";
  for (const engine of eligible) {
    let out: { text: string; languageCode?: string };
    try {
      out = await engine.transcribe(bytes, mime);
    } catch (e) {
      lastCode = e instanceof SttError ? e.code : "PROVIDER_ERROR";
      continue; // next engine; the code is returned if every engine fails
    }
    const text = out.text.trim().slice(0, MAX_INPUT_CHARS);
    if (!text) {
      lastCode = "NO_SPEECH_FOUND";
      continue;
    }
    return { ok: true, text, languageCode: out.languageCode, provider: engine.name, modelId: engine.modelId, durationSeconds: duration, fellBack: engine !== engines[0] };
  }
  return { ok: false, code: lastCode };
}
