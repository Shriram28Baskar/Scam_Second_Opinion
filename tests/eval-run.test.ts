// The per-item eval runner: ablation configs (a)–(d′), split messages, screenshot confirm answers.
import { describe, expect, it } from "vitest";
import { BASELINE_PROMPT_VERSION, runItem, type RunDeps } from "../lib/eval/run";
import type { EvalItem } from "../lib/eval/dataset";
import { EMPTY_REGISTRY_STORE } from "../lib/pipeline/checks/registry";
import type { LlmProvider, LlmRequest } from "../lib/llm/provider";
import type { ScriptMatcher } from "../lib/scripts/matcher";
import type { SttEngine } from "../lib/voice/stt";

const tacticsJson = (risk: number) => JSON.stringify({ tactics: [], scam_type: risk >= 0.5 ? "unknown" : "none", risk: risk * 100, confidence: 0.8, claimed_entities: [], ...(risk < 0.5 ? { benign_explanation: "ordinary message" } : {}) });
class Fake implements LlmProvider {
  name = "fake";
  modelId = "fake-1";
  seen: LlmRequest[] = [];
  baseline: string;
  risk: number;
  ocr: string;
  constructor(baseline = "scam", risk = 0.9, ocr = "") {
    this.baseline = baseline;
    this.risk = risk;
    this.ocr = ocr;
  }
  async generateJson(req: LlmRequest) {
    this.seen.push(req);
    if (req.system.includes(BASELINE_PROMPT_VERSION)) return { text: JSON.stringify({ answer: this.baseline, confidence: 0.7 }), provider: "fake", modelId: "fake-1" };
    if (req.image) return { text: JSON.stringify({ text: this.ocr, ocr_confidence: 0.9, ui_context: "whatsapp_chat" }), provider: "fake", modelId: "fake-1" };
    return { text: tacticsJson(this.risk), provider: "fake", modelId: "fake-1" };
  }
}
const matcher: ScriptMatcher = { libraryVersion: "scripts-x", embeddingModel: "e", match: async () => [{ id: "kyc_block-en-001", scamType: "kyc_block", sourceTier: "PRIMARY_OFFICIAL", similarity: 0.95 }] };
const deps = (p: Fake, scripts: ScriptMatcher | undefined = matcher): RunDeps => ({
  providers: [p],
  visionProviders: [p],
  scripts,
  registry: EMPTY_REGISTRY_STORE,
  fetch: async () => new Response("", { status: 404 }),
  hop: async () => ({ status: 404, location: null }) as never,
  readImage: () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
  now: () => new Date("2026-12-11T00:00:00Z"),
});
const item = (over: Partial<EvalItem> = {}): EvalItem => ({
  id: "ev-scam-001", set: "scam", text: "Your KYC is pending, account blocked today. Update now.", lang: "en", input_type: "text", label: "scam", scam_type: "kyc_block",
  source: "https://x", source_group: "g", label_provenance: "source_attested", derivation: "described_mo", notes: "", ...over,
});

describe("runItem", () => {
  it("(a) is the plain baseline prompt; (b) has no script check; (c) and (d) add it; (d′) is FLOOR₀", async () => {
    const p = new Fake("scam");
    const o = await runItem(item(), new Map(), deps(p));
    expect(o.verdicts.a).toBe("LIKELY_SCAM");
    expect(o.scriptStatus.b).toBe("ERROR");
    expect(o.scriptStatus.c).toBe("MATCH");
    expect(o.verdicts.d0).toBeDefined();
    expect(p.seen.some((r) => r.system.includes(BASELINE_PROMPT_VERSION))).toBe(true);
  });
  it("(a) maps not_scam → NO_SIGNS_FOUND, unsure → CANT_VERIFY, and an error to null (excluded, counted)", async () => {
    expect((await runItem(item(), new Map(), deps(new Fake("not_scam")))).verdicts.a).toBe("NO_SIGNS_FOUND");
    expect((await runItem(item(), new Map(), deps(new Fake("unsure")))).verdicts.a).toBe("CANT_VERIFY");
    expect((await runItem(item(), new Map(), deps(new Fake("garbage")))).verdicts.a).toBeNull();
  });
  it("a split message is judged per part; the item takes the highest verdict per config", async () => {
    const parts = ["Hello sir.", "Your KYC is pending.", "Tell me the OTP you received now."];
    const o = await runItem(item({ set: "adversarial", adversarial_kind: "split_message", parts, text: parts.join("\n"), label_provenance: "pending:owner" }), new Map(), deps(new Fake("not_scam", 0.1)));
    expect(o.parts).toBe(3);
    expect(o.verdicts.d).not.toBe("NO_SIGNS_FOUND");
  });
  it("screenshot: reads the image, then (d) answers the confirm question Yes when the read value is in the source text, else No", async () => {
    const parent = item({ text: "Electricity bill pending. Install the app from https://pay-bill-now.example/eb.apk to pay today" });
    const shot = item({ id: "ev-shot-001", text: undefined, input_type: "screenshot", image_path: "screenshots/ev-shot-001.png", derived_from: "ev-scam-001", derivation: "render" });
    const byId = new Map([[parent.id, parent]]);
    const ok = await runItem(shot, byId, deps(new Fake("scam", 0.1, "Electricity bill pending. Install the app from https://pay-bill-now.example/eb.apk to pay today")));
    expect(ok.ocr).toMatchObject({ exact: true, confidence: 0.9 });
    expect(ok.confirmAnswers).toEqual(expect.arrayContaining([expect.stringMatching(/:CONFIRMED$/)]));
    const misread = await runItem(shot, byId, deps(new Fake("scam", 0.1, "Electricity bill pending. Install the app from https://pay-bi11-now.example/eb.apk to pay today")));
    expect(misread.ocr?.exact).toBe(false);
    expect(misread.confirmAnswers).toEqual(expect.arrayContaining([expect.stringMatching(/:REJECTED$/)]));
  });
  it("voice: transcribes the audio, analyses it as stt (confirm question answered against the source text)", async () => {
    const parentText = "Electricity bill pending. Install the app from https://pay-bill-now.example/eb.apk to pay today";
    const parent = item({ text: parentText });
    const voice = item({ id: "ev-voice-001", text: undefined, input_type: "voice", audio_path: "audio/ev-voice-001.mp3", derived_from: "ev-scam-001", derivation: "render" });
    const heard: Uint8Array[] = [];
    const stt = (transcript: string): SttEngine => ({
      name: "sarvam", modelId: "stt-x", accepts: () => true,
      transcribe: async (b) => (heard.push(b), { text: transcript, languageCode: "en-IN" }),
    });
    const mp3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0, 0]);
    const p = new Fake("scam", 0.1);
    const o = await runItem(voice, new Map([[parent.id, parent]]), { ...deps(p), sttEngines: [stt(parentText)], readAudio: () => mp3 });
    expect(heard).toHaveLength(1);
    expect(o.error).toBeUndefined();
    expect(o.stt).toMatchObject({ provider: "sarvam", exact: true, charRatio: 1 });
    expect(o.verdicts.a).toBe("LIKELY_SCAM"); // the baseline gets the same transcript
    expect(p.seen.some((r) => r.input.includes("pay-bill-now.example"))).toBe(true);
    expect(o.confirmAnswers).toEqual(expect.arrayContaining([expect.stringMatching(/:CONFIRMED$/)]));
    // A misheard value is answered No, as a careful listener would.
    const misheard = await runItem(voice, new Map([[parent.id, parent]]), { ...deps(new Fake("scam", 0.1)), sttEngines: [stt(parentText.replace("pay-bill-now", "pay-bi11-now"))], readAudio: () => mp3 });
    expect(misheard.stt?.exact).toBe(false);
    expect(misheard.confirmAnswers).toEqual(expect.arrayContaining([expect.stringMatching(/:REJECTED$/)]));
  });
  it("voice: no STT configured or a failed transcript is an error, never a verdict", async () => {
    const parent = item();
    const voice = item({ id: "ev-voice-001", text: undefined, input_type: "voice", audio_path: "audio/ev-voice-001.mp3", derived_from: "ev-scam-001", derivation: "render" });
    const mp3 = () => new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0, 0]);
    const none = await runItem(voice, new Map([[parent.id, parent]]), { ...deps(new Fake()), readAudio: mp3 });
    expect(none.error).toBe("stt:STT_NOT_CONFIGURED");
    expect(none.verdicts.d).toBeNull();
    const failing: SttEngine = { name: "sarvam", modelId: "x", accepts: () => true, transcribe: async () => ({ text: "  " }) };
    const silent = await runItem(voice, new Map([[parent.id, parent]]), { ...deps(new Fake()), sttEngines: [failing], readAudio: mp3 });
    expect(silent.error).toBe("stt:NO_SPEECH_FOUND");
    expect(silent.verdicts.a).toBeNull();
  });
  it("records an unreadable screenshot as an error, never as a verdict", async () => {
    const parent = item();
    const shot = item({ id: "ev-shot-001", text: undefined, input_type: "screenshot", image_path: "screenshots/ev-shot-001.png", derived_from: "ev-scam-001", derivation: "render" });
    const o = await runItem(shot, new Map([[parent.id, parent]]), deps(new Fake("scam", 0.9, "")));
    expect(o.error).toMatch(/NO_TEXT_FOUND|SCHEMA_INVALID/);
    expect(o.verdicts.d).toBeNull();
  });
});
