// Voice-note transcription (§4.1, §6.1, plan §A8): format sniffing, OGG/Opus duration, Sarvam Saaras
// REST request shape, the Gemini audio fallback, routing (≤ 30 s → Sarvam, longer or failed → Gemini)
// and fail-closed outcomes. Offline: every provider call goes to a fake fetch. Audio bytes are synthetic.
import { describe, expect, it } from "vitest";
import { concatBytes, oggPage, opusOgg } from "./audio";
import { GeminiStt, MAX_AUDIO_BYTES, MAX_AUDIO_SECONDS, oggOpusDurationSeconds, SarvamStt, sniffAudio, STT_KEYTERMS, SttError, transcribeAudio, type SttEngine } from "../lib/voice/stt";

const concat = concatBytes;
const ascii = (s: string) => new TextEncoder().encode(s);

const MP3 = concat(ascii("ID3"), new Uint8Array([4, 0, 0, 0, 0, 0, 0]), new Uint8Array([0xff, 0xfb, 0x90, 0x64]), new Uint8Array(64));
const M4A = concat(new Uint8Array([0, 0, 0, 0x20]), ascii("ftypM4A "), new Uint8Array(40));
const AMR = concat(ascii("#!AMR\n"), new Uint8Array(40));
const AAC = concat(new Uint8Array([0xff, 0xf1, 0x50, 0x80]), new Uint8Array(40));

// ---- fake engines / fetch ----
class FakeEngine implements SttEngine {
  calls = 0;
  constructor(
    readonly name: "sarvam" | "gemini",
    readonly modelId: string,
    private readonly out: string | SttError,
    readonly maxSeconds?: number,
    private readonly mimes: string[] = ["audio/ogg", "audio/mpeg", "audio/mp4", "audio/aac", "audio/amr", "audio/wav", "audio/webm"],
  ) {}
  accepts(mime: string) {
    return this.mimes.includes(mime);
  }
  async transcribe() {
    this.calls++;
    if (this.out instanceof SttError) throw this.out;
    return { text: this.out, languageCode: "hi-IN" };
  }
}

type Call = { url: string; init?: RequestInit };
function recorder(respond: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const c = { url, init };
    calls.push(c);
    return respond(c);
  };
  return { calls, fetchImpl };
}

describe("audio format sniffing (magic bytes; the declared type is never trusted alone)", () => {
  it("recognises OGG, MP3, M4A, AMR, AAC, WAV and WebM", () => {
    expect(sniffAudio(opusOgg(5))).toBe("audio/ogg");
    expect(sniffAudio(MP3)).toBe("audio/mpeg");
    expect(sniffAudio(new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0, 0]))).toBe("audio/mpeg");
    expect(sniffAudio(M4A)).toBe("audio/mp4");
    expect(sniffAudio(AMR)).toBe("audio/amr");
    expect(sniffAudio(AAC)).toBe("audio/aac");
    expect(sniffAudio(concat(ascii("RIFF"), new Uint8Array(4), ascii("WAVE"), new Uint8Array(8)))).toBe("audio/wav");
    expect(sniffAudio(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]))).toBe("audio/webm");
  });
  it("rejects anything else (e.g. a PNG or plain text)", () => {
    expect(sniffAudio(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeNull();
    expect(sniffAudio(ascii("hello world"))).toBeNull();
    expect(sniffAudio(new Uint8Array())).toBeNull();
  });
});

describe("OGG/Opus duration (granule position of the last page minus pre-skip, at 48 kHz)", () => {
  it("reads the duration of a voice note", () => {
    expect(oggOpusDurationSeconds(opusOgg(12.5))).toBeCloseTo(12.5, 2);
    expect(oggOpusDurationSeconds(opusOgg(45, 3840))).toBeCloseTo(45, 2);
  });
  it("returns null for non-Opus or malformed streams instead of guessing", () => {
    expect(oggOpusDurationSeconds(MP3)).toBeNull();
    expect(oggOpusDurationSeconds(oggPage(0n, ascii("\x01vorbis-not-opus-header")))).toBeNull();
    expect(oggOpusDurationSeconds(opusOgg(5).subarray(0, 30))).toBeNull(); // truncated
  });
});

describe("Sarvam Saaras REST (docs.sarvam.ai speech-to-text/transcribe, read 2026-11-29)", () => {
  it("POSTs multipart to /speech-to-text with api-subscription-key (no bearer), transcribe mode and generic keyterms on v4", async () => {
    const r = recorder(() => Response.json({ request_id: "r1", transcript: "मैं CBI से बोल रहा हूँ", language_code: "hi-IN" }));
    const out = await new SarvamStt("sk-test", "saaras:v4", r.fetchImpl).transcribe(opusOgg(8), "audio/ogg");
    expect(out).toEqual({ text: "मैं CBI से बोल रहा हूँ", languageCode: "hi-IN" });
    const { url, init } = r.calls[0];
    expect(url).toBe("https://api.sarvam.ai/speech-to-text");
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("api-subscription-key")).toBe("sk-test");
    expect(headers.get("authorization")).toBeNull();
    const form = init?.body as FormData;
    expect(form.get("model")).toBe("saaras:v4");
    expect(form.get("mode")).toBe("transcribe"); // normalises spoken numbers ("nine eight four…" → digits)
    expect(form.get("language_code")).toBe("unknown"); // auto-detect hi/ta/en and code-mix
    expect(JSON.parse(String(form.get("keyterms")))).toEqual(STT_KEYTERMS);
    expect(form.get("file")).toBeInstanceOf(Blob);
    expect((form.get("file") as Blob).type).toBe("audio/ogg");
  });
  it("keyterms are generic domain terms only (never demo or eval values, plan §A8)", () => {
    expect(STT_KEYTERMS).toEqual(["SEBI", "RBI", "UPI", "CBI", "AnyDesk", "OTP"]);
    for (const k of STT_KEYTERMS) expect(k).not.toMatch(/\d/);
  });
  it("does not send keyterms to a v3 model (Sarvam returns 400 for that)", async () => {
    const r = recorder(() => Response.json({ transcript: "x", language_code: null }));
    await new SarvamStt("sk", "saaras:v3", r.fetchImpl).transcribe(MP3, "audio/mpeg");
    expect((r.calls[0].init?.body as FormData).get("keyterms")).toBeNull();
  });
  it("maps failures to typed errors and never echoes the response body", async () => {
    const cases: [Response | Error, string][] = [
      [new Response("{}", { status: 429 }), "RATE_LIMITED"],
      [new Response('{"error":{"message":"Audio longer than 30 seconds"}}', { status: 400 }), "HTTP_400"],
      [new Response("{}", { status: 403 }), "HTTP_403"],
      [Response.json({ nope: true }), "SCHEMA_INVALID"],
      [new Response("not json"), "SCHEMA_INVALID"],
      [new TypeError("fetch failed"), "TRANSPORT_ERROR"],
    ];
    for (const [res, code] of cases) {
      const engine = new SarvamStt("sk", "saaras:v4", async () => {
        if (res instanceof Error) throw res;
        return res;
      });
      const err = await engine.transcribe(MP3, "audio/mpeg").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SttError);
      expect((err as SttError).code).toBe(code);
      expect(String((err as Error).message)).not.toContain("30 seconds");
    }
  });
  it("advertises the REST 30-second limit and accepts the formats Sarvam documents", () => {
    const e = new SarvamStt("sk", "saaras:v4");
    expect(e.maxSeconds).toBe(30);
    for (const m of ["audio/ogg", "audio/mpeg", "audio/mp4", "audio/aac", "audio/amr", "audio/wav", "audio/webm"] as const) expect(e.accepts(m)).toBe(true);
  });
});

describe("Gemini audio fallback (aistudio docs transcribe.md + audio.md, read 2026-11-29)", () => {
  const ok = (text: string) => Response.json({ id: "i1", status: "completed", steps: [{ type: "user_input" }, { type: "model_output", content: [{ type: "text", text }] }] });
  it("sends inline audio with a verbatim transcription config, store:false and generic custom vocabulary", async () => {
    const r = recorder(() => ok("I am calling from CBI"));
    const out = await new GeminiStt("gk", "stt-model-from-env", r.fetchImpl).transcribe(opusOgg(40), "audio/ogg");
    expect(out.text).toBe("I am calling from CBI");
    const { url, init } = r.calls[0];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("gk");
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe("stt-model-from-env");
    expect(body.store).toBe(false);
    expect(body.input).toEqual([{ type: "audio", data: Buffer.from(opusOgg(40)).toString("base64"), mime_type: "audio/ogg" }]);
    // Verbatim, never "smart": smart mode applies spoken *editing instructions* from the audio,
    // which would let a scammer's voice note rewrite its own transcript.
    expect(body.generation_config.transcription_config.mode).toEqual({ type: "verbatim" });
    expect(body.generation_config.transcription_config.custom_vocabulary).toEqual(STT_KEYTERMS);
    expect(JSON.stringify(body)).not.toContain("smart");
  });
  it("fails closed on errors, non-completed status and unrecognised responses", async () => {
    const cases: [Response, string][] = [
      [new Response("{}", { status: 429 }), "RATE_LIMITED"],
      [new Response("{}", { status: 500 }), "HTTP_500"],
      [Response.json({ status: "failed", steps: [] }), "STT_INCOMPLETE"],
      [Response.json({ status: "completed", steps: [] }), "SCHEMA_INVALID"],
    ];
    for (const [res, code] of cases) {
      const err = await new GeminiStt("gk", "m", async () => res).transcribe(MP3, "audio/mpeg").catch((e: unknown) => e);
      expect((err as SttError).code).toBe(code);
    }
  });
  it("does not accept AMR (not in Gemini's supported audio formats); Sarvam handles those", () => {
    const g = new GeminiStt("gk", "m");
    expect(g.accepts("audio/amr")).toBe(false);
    expect(g.accepts("audio/ogg")).toBe(true);
    expect(g.maxSeconds).toBeUndefined();
  });
});

describe("transcribeAudio routing and fail-closed outcomes", () => {
  it("a note under 30 s goes to Sarvam only", async () => {
    const sarvam = new FakeEngine("sarvam", "saaras:v4", "short note", 30);
    const gemini = new FakeEngine("gemini", "g", "unused");
    const out = await transcribeAudio(opusOgg(12), {}, [sarvam, gemini]);
    expect(out).toMatchObject({ ok: true, text: "short note", provider: "sarvam", modelId: "saaras:v4", fellBack: false });
    expect(out.ok && out.durationSeconds).toBeCloseTo(12, 1);
    expect(gemini.calls).toBe(0);
  });
  it("a note of 30 s or more skips Sarvam (REST limit) and goes to Gemini", async () => {
    const sarvam = new FakeEngine("sarvam", "saaras:v4", "unused", 30);
    const gemini = new FakeEngine("gemini", "g", "long note");
    const out = await transcribeAudio(opusOgg(45), {}, [sarvam, gemini]);
    expect(out).toMatchObject({ ok: true, text: "long note", provider: "gemini", fellBack: true });
    expect(sarvam.calls).toBe(0);
  });
  it("Sarvam failure → Gemini; empty Sarvam transcript → Gemini", async () => {
    for (const first of [new FakeEngine("sarvam", "s", new SttError("HTTP_500"), 30), new FakeEngine("sarvam", "s", "   ", 30)]) {
      const gemini = new FakeEngine("gemini", "g", "from gemini");
      const out = await transcribeAudio(opusOgg(10), {}, [first, gemini]);
      expect(out).toMatchObject({ ok: true, text: "from gemini", provider: "gemini", fellBack: true });
      expect(first.calls).toBe(1);
    }
  });
  it("unknown duration (not OGG/Opus, no hint) tries Sarvam first; a sender-supplied hint is used for routing", async () => {
    const s1 = new FakeEngine("sarvam", "s", "mp3 note", 30);
    expect(await transcribeAudio(MP3, {}, [s1, new FakeEngine("gemini", "g", "x")])).toMatchObject({ ok: true, provider: "sarvam", durationSeconds: null });
    const s2 = new FakeEngine("sarvam", "s", "x", 30);
    expect(await transcribeAudio(MP3, { durationSeconds: 50 }, [s2, new FakeEngine("gemini", "g", "hinted long")])).toMatchObject({ ok: true, provider: "gemini" });
    expect(s2.calls).toBe(0);
  });
  it("the duration read from the OGG bytes wins over the sender's hint", async () => {
    const sarvam = new FakeEngine("sarvam", "s", "real short", 30);
    expect(await transcribeAudio(opusOgg(8), { durationSeconds: 300 }, [sarvam, new FakeEngine("gemini", "g", "x")])).toMatchObject({ ok: true, provider: "sarvam" });
  });
  it("AMR goes to Sarvam even though Gemini cannot take it", async () => {
    const gemini = new FakeEngine("gemini", "g", "x", undefined, ["audio/ogg"]);
    expect(await transcribeAudio(AMR, {}, [new FakeEngine("sarvam", "s", "amr note", 30), gemini])).toMatchObject({ ok: true, provider: "sarvam" });
  });
  it("fails closed with a typed code and never calls a provider for invalid input", async () => {
    const e = new FakeEngine("sarvam", "s", "x", 30);
    expect(await transcribeAudio(new Uint8Array(), {}, [e])).toEqual({ ok: false, code: "AUDIO_EMPTY" });
    expect(await transcribeAudio(new Uint8Array(MAX_AUDIO_BYTES + 1), {}, [e])).toEqual({ ok: false, code: "AUDIO_TOO_LARGE" });
    expect(await transcribeAudio(ascii("not audio at all"), {}, [e])).toEqual({ ok: false, code: "UNSUPPORTED_AUDIO" });
    expect(await transcribeAudio(opusOgg(MAX_AUDIO_SECONDS + 5), {}, [e])).toEqual({ ok: false, code: "AUDIO_TOO_LONG" });
    expect(e.calls).toBe(0);
    expect(await transcribeAudio(opusOgg(5), {}, [])).toEqual({ ok: false, code: "STT_NOT_CONFIGURED" });
  });
  it("all engines failing returns the last error; all returning nothing returns NO_SPEECH_FOUND", async () => {
    expect(await transcribeAudio(opusOgg(5), {}, [new FakeEngine("sarvam", "s", new SttError("HTTP_500"), 30), new FakeEngine("gemini", "g", new SttError("RATE_LIMITED"))])).toEqual({ ok: false, code: "RATE_LIMITED" });
    expect(await transcribeAudio(opusOgg(5), {}, [new FakeEngine("sarvam", "s", "", 30), new FakeEngine("gemini", "g", " ")])).toEqual({ ok: false, code: "NO_SPEECH_FOUND" });
  });
  it("a long note with only Sarvam configured is refused, not truncated", async () => {
    expect(await transcribeAudio(opusOgg(40), {}, [new FakeEngine("sarvam", "s", "x", 30)])).toEqual({ ok: false, code: "NO_ENGINE_FOR_AUDIO" });
  });
  it("caps the transcript length like any other input", async () => {
    const out = await transcribeAudio(opusOgg(5), {}, [new FakeEngine("sarvam", "s", "a".repeat(20_000), 30)]);
    expect(out.ok && out.text.length).toBeLessThanOrEqual(8000);
  });
});
