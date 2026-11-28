// Screenshot transcription (§6.1): input validation, fail-closed parsing, and the hand-off to
// analyze() with origin "ocr" (cap C3, confirm question). Offline: the vision model is faked.
import { describe, expect, it } from "vitest";
import { LlmError, type LlmProvider, type LlmRequest } from "../lib/llm/provider";
import { MAX_IMAGE_BYTES, sniffImage, transcribeImage } from "../lib/llm/vision";
import { analyze } from "../lib/pipeline";
import { deps } from "./helpers";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

class FakeVision implements LlmProvider {
  readonly name = "fake-vision";
  readonly modelId = "fake-vision-1";
  calls: LlmRequest[] = [];
  constructor(private readonly out: unknown) {}
  async generateJson(req: LlmRequest) {
    this.calls.push(req);
    if (this.out instanceof LlmError) throw this.out;
    return { text: typeof this.out === "string" ? this.out : JSON.stringify(this.out), provider: this.name, modelId: this.modelId };
  }
}

describe("image validation", () => {
  it("sniffs PNG, JPEG and WebP from magic bytes only", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(JPEG)).toBe("image/jpeg");
    expect(sniffImage(WEBP)).toBe("image/webp");
    expect(sniffImage(new TextEncoder().encode("<svg onload=alert(1)>"))).toBeNull();
    expect(sniffImage(new TextEncoder().encode("GIF89a......"))).toBeNull();
  });
  it("refuses empty, oversized, unknown and mislabelled files before calling the model", async () => {
    const p = new FakeVision({ text: "x", ocr_confidence: 1, ui_context: "other" });
    expect(await transcribeImage(new Uint8Array(), "image/png", [p])).toEqual({ ok: false, code: "IMAGE_EMPTY" });
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
    big.set(PNG);
    expect(await transcribeImage(big, "image/png", [p])).toEqual({ ok: false, code: "IMAGE_TOO_LARGE" });
    expect(await transcribeImage(new TextEncoder().encode("hello"), "image/png", [p])).toEqual({ ok: false, code: "UNSUPPORTED_IMAGE" });
    expect(await transcribeImage(JPEG, "image/png", [p])).toEqual({ ok: false, code: "IMAGE_TYPE_MISMATCH" });
    expect(p.calls).toHaveLength(0);
    expect(await transcribeImage(PNG, "image/png", [])).toEqual({ ok: false, code: "MODEL_NOT_CONFIGURED" });
  });
});

describe("transcription", () => {
  it("sends the image inline with the sniffed type and returns the text", async () => {
    const p = new FakeVision({ text: "  Join VIP group INH000012345  ", ocr_confidence: 0.9, ui_context: "whatsapp_chat", sender_header: "Stock Gurus" });
    const out = await transcribeImage(JPEG, "image/jpg", [p]);
    expect(out).toMatchObject({ ok: true, text: "Join VIP group INH000012345", selfReportedConfidence: 0.9, uiContext: "whatsapp_chat", senderHeader: "Stock Gurus", modelId: "fake-vision-1" });
    expect(p.calls[0].image).toEqual({ mimeType: "image/jpeg", base64: Buffer.from(JPEG).toString("base64") });
  });
  it("fails closed on invalid JSON, schema violations, empty text and provider errors", async () => {
    expect(await transcribeImage(PNG, undefined, [new FakeVision("{not json")])).toEqual({ ok: false, code: "SCHEMA_INVALID" });
    expect(await transcribeImage(PNG, undefined, [new FakeVision({ text: "x", ocr_confidence: 7, ui_context: "other" })])).toEqual({ ok: false, code: "SCHEMA_INVALID" });
    expect(await transcribeImage(PNG, undefined, [new FakeVision({ text: "   ", ocr_confidence: 0.5, ui_context: "other" })])).toEqual({ ok: false, code: "NO_TEXT_FOUND" });
    expect(await transcribeImage(PNG, undefined, [new FakeVision(new LlmError("RATE_LIMITED"))])).toEqual({ ok: false, code: "RATE_LIMITED" });
  });
});

describe("OCR text through the pipeline (M3 acceptance shape)", () => {
  // Synthetic text; the registration number is made up.
  const text = "SEBI registered research analyst INH000012345. Download app https://vip-trade.example/app/VIPTrade.apk";
  it("values read from an image are never HARD until confirmed (C3), and the confirm question lists them", async () => {
    const r = await analyze({ text, origin: "ocr" }, deps());
    for (const e of r.evidence.filter((e) => e.checkId === "sideload_app" || e.checkId === "sebi_register")) expect(e.severity).not.toBe("HARD");
    expect(r.verdict).not.toBe("NO_SIGNS_FOUND");
    expect(r.pendingConfirmation?.map((i) => i.value)).toContain("https://vip-trade.example/app/VIPTrade.apk");
  });
});
