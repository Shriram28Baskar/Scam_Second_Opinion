// Voice replies (§7.3, plan Day 4.4): the spoken script (verdict title, ≤ 2 reasons, the one action),
// Sarvam Bulbul REST request shape (docs.sarvam.ai text-to-speech/convert, read 2026-11-29),
// per-language speakers and fail-closed outcomes. Offline: provider calls go to a fake fetch.
import { describe, expect, it } from "vitest";
import type { Report } from "../lib/pipeline/respond";
import { MAX_TTS_CHARS, parseSpeakerSpec, SarvamTts, voiceScript } from "../lib/voice/tts";

const MP3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x64, ...new Array(32).fill(0)]);

function report(over: Partial<Report> = {}): Report {
  return {
    verdict: "SCAM",
    language: "en",
    title: "🛑 This is a scam.",
    body: "Do not pay.",
    reasons: ["The registration number is not on SEBI's list.", "The app is a direct download, not from Play Store.", "A third reason that must not be spoken."],
    action: "Do not install the app.",
    proof: [],
    warningSigns: [],
    couldntCheck: [],
    conflicting: [],
    pendingConfirmation: [],
    readFromImageLabel: "",
    labels: { more: "Tell me more", proof: "Proof", warningSigns: "Warning signs", couldntCheck: "Couldn't check", conflicting: "Conflicting signals" },
    paidHelp: "",
    footer: "",
    ...over,
  };
}

describe("voiceScript: what the voice reply says", () => {
  it("speaks the verdict, at most two reasons and the one action, without emoji", () => {
    expect(voiceScript(report())).toBe("This is a scam. The registration number is not on SEBI's list. The app is a direct download, not from Play Store. Do not install the app.");
  });
  it("puts the emergency line first", () => {
    const s = voiceScript(report({ emergency: "🚨 Someone may be pressuring you. Stop and call your family now." }));
    expect(s.startsWith("Someone may be pressuring you.")).toBe(true);
  });
  it("adds a full stop where a line has none, and keeps Indic text intact", () => {
    expect(voiceScript(report({ title: "🛑 இது ஒரு மோசடி", reasons: ["பதிவு எண் SEBI பட்டியலில் இல்லை"], action: "பணம் செலுத்த வேண்டாம்।" }))).toBe("இது ஒரு மோசடி. பதிவு எண் SEBI பட்டியலில் இல்லை. பணம் செலுத்த வேண்டாம்।");
  });
  it("never exceeds the Bulbul REST text limit", () => {
    expect(voiceScript(report({ reasons: ["x".repeat(4000)] })).length).toBeLessThanOrEqual(MAX_TTS_CHARS);
  });
});

describe("speaker configuration (SARVAM_TTS_SPEAKER)", () => {
  it("one id applies to every language; a per-language map applies per language", () => {
    expect(parseSpeakerSpec("simran_en_customer")).toEqual({ en: "simran_en_customer", hi: "simran_en_customer", ta: "simran_en_customer" });
    expect(parseSpeakerSpec("en:simran_en_customer, hi:aparna_hi_customer,ta:gokul_ta_narration")).toEqual({ en: "simran_en_customer", hi: "aparna_hi_customer", ta: "gokul_ta_narration" });
    expect(parseSpeakerSpec("ta:gokul_ta_narration")).toEqual({ ta: "gokul_ta_narration" });
  });
  it("rejects malformed specs instead of guessing", () => {
    for (const bad of ["", "Simran", "en:", "xx:simran_en_customer", "en:a b", "en:a,en:b", "en:a;hi:b"]) expect(parseSpeakerSpec(bad), bad).toBeNull();
  });
});

describe("Sarvam Bulbul REST", () => {
  const speakers = { en: "simran_en_customer", ta: "gokul_ta_narration" };
  it("POSTs JSON to /text-to-speech with the language's speaker, MP3 output and number normalisation", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const tts = new SarvamTts("sk-test", "bulbul:v4-flash", speakers, async (url, init) => {
      calls.push({ url, init });
      return Response.json({ request_id: "r", audios: [Buffer.from(MP3).toString("base64")] });
    });
    const out = await tts.synthesize("இது ஒரு மோசடி.", "ta");
    expect(out).toEqual({ ok: true, bytes: MP3, mimeType: "audio/mpeg" });
    expect(calls[0].url).toBe("https://api.sarvam.ai/text-to-speech");
    const headers = new Headers(calls[0].init?.headers);
    expect(headers.get("api-subscription-key")).toBe("sk-test");
    expect(headers.get("authorization")).toBeNull();
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      text: "இது ஒரு மோசடி.",
      language_code: "ta-IN",
      model: "bulbul:v4-flash",
      speaker: "gokul_ta_narration",
      output_audio_codec: "mp3",
      enable_preprocessing: true,
    });
  });
  it("no speaker for the reply language → no call, text only (never a mismatched voice)", async () => {
    let called = false;
    const tts = new SarvamTts("sk", "bulbul:v4-flash", speakers, async () => {
      called = true;
      return Response.json({});
    });
    expect(await tts.synthesize("नमस्ते", "hi")).toEqual({ ok: false, code: "NO_SPEAKER_FOR_LANGUAGE" });
    expect(called).toBe(false);
  });
  it("fails closed with typed codes and never echoes the provider's response", async () => {
    const cases: [Response | Error, string][] = [
      [new Response('{"error":{"message":"Speaker x is not valid"}}', { status: 400 }), "HTTP_400"],
      [new Response("{}", { status: 429 }), "RATE_LIMITED"],
      [Response.json({ audios: [] }), "SCHEMA_INVALID"],
      [new Response("not json"), "SCHEMA_INVALID"],
      [Response.json({ audios: [Buffer.from("plain text, not audio").toString("base64")] }), "AUDIO_INVALID"],
      [new TypeError("fetch failed"), "TRANSPORT_ERROR"],
    ];
    for (const [res, code] of cases) {
      const tts = new SarvamTts("sk", "bulbul:v4-flash", speakers, async () => {
        if (res instanceof Error) throw res;
        return res;
      });
      expect(await tts.synthesize("Hello.", "en")).toEqual({ ok: false, code });
    }
    expect(await new SarvamTts("sk", "m", speakers, async () => Response.json({})).synthesize("  ", "en")).toEqual({ ok: false, code: "TEXT_EMPTY" });
  });
});
