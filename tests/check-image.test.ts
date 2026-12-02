// Screenshot → confirm question → answer, through the HTTP handlers (offline; vision is faked).
// Text in the fake transcripts is synthetic; registration numbers and domains are made up.
import { beforeEach, describe, expect, it } from "vitest";
import type { LlmProvider, LlmRequest } from "../lib/llm/provider";
import { clearRdapCache } from "../lib/pipeline/checks/network";
import { clearTacticCache } from "../lib/pipeline/tactics";
import { handleCheck, handleConfirm, type CheckOptions } from "../lib/server/checkHandler";
import { resetRateLimits } from "../lib/server/rateLimit";
import { deps } from "./helpers";

beforeEach(() => {
  clearTacticCache();
  clearRdapCache();
  resetRateLimits();
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const APK = "https://vip-trade.example/app/VIPTrade.apk";

class FakeVision implements LlmProvider {
  readonly name = "fake-vision";
  readonly modelId = "fake-vision-1";
  calls: LlmRequest[] = [];
  constructor(private readonly text: string) {}
  async generateJson(req: LlmRequest) {
    this.calls.push(req);
    return { text: JSON.stringify({ text: this.text, ocr_confidence: 0.97, ui_context: "whatsapp_chat" }), provider: this.name, modelId: this.modelId };
  }
}

const opts = (text: string): CheckOptions => ({ visionProviders: [new FakeVision(text)], confirm: { key: Buffer.alloc(32, 3), ttlSeconds: 600 } });

function upload(bytes: Uint8Array, type = "image/png", language?: string): Request {
  const form = new FormData();
  form.set("image", new Blob([bytes as BlobPart], { type }), "shot.png");
  if (language) form.set("language", language);
  return new Request("http://localhost/api/check", { method: "POST", body: form });
}

const confirmReq = (body: unknown) => new Request("http://localhost/api/check/confirm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("POST /api/check with a screenshot", () => {
  it("asks one confirm question when the verdict depends on a value read from the image", async () => {
    const res = await handleCheck(upload(PNG), deps(), 30, opts(`Download our trading app ${APK}`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.confirm.values).toEqual([{ kind: "url", value: APK }]);
    expect(typeof body.confirm.token).toBe("string");
    expect(body.readText).toContain("Download our trading app");
    expect(body.verdict).not.toBe("SCAM"); // never HARD while unconfirmed (C3)
    expect(JSON.stringify(body)).not.toContain("0.97"); // self-reported confidence never leaves the server
  });
  it("does not ask when the verdict does not depend on the read value", async () => {
    const body = await (await handleCheck(upload(PNG), deps(), 30, opts("Share the OTP to unblock your account"))).json();
    expect(body.verdict).toBe("SCAM");
    expect(body.confirm).toBeUndefined();
  });
  it("without confirm support, replies with the unconfirmed verdict and says so", async () => {
    const body = await (await handleCheck(upload(PNG), deps(), 30, { visionProviders: [new FakeVision(`Download our trading app ${APK}`)] })).json();
    expect(body.confirm).toBeUndefined();
    expect(body.confirmUnavailable).toBe(true);
  });
  it("refuses non-images, mislabelled files, missing parts and oversized bodies", async () => {
    expect((await handleCheck(upload(new TextEncoder().encode("<svg/>"), "image/svg+xml"), deps(), 30, opts("x"))).status).toBe(422);
    expect((await handleCheck(upload(PNG, "image/jpeg"), deps(), 30, opts("x"))).status).toBe(422);
    expect((await handleCheck(new Request("http://localhost/api/check", { method: "POST", body: new FormData() }), deps(), 30, opts("x"))).status).toBe(400);
    expect((await handleCheck(upload(PNG, "image/png", "fr"), deps(), 30, opts("x"))).status).toBe(400);
    const huge = new Request("http://localhost/api/check", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(10 * 1024 * 1024) }, body: "x" });
    expect((await handleCheck(huge, deps(), 30, opts("x"))).status).toBe(413);
    expect((await handleCheck(upload(PNG), deps(), 30, { visionProviders: [] })).status).toBe(503);
  });
});

describe("POST /api/check/confirm", () => {
  async function ask(): Promise<string> {
    const body = await (await handleCheck(upload(PNG), deps(), 30, opts(`Download our trading app ${APK}`))).json();
    return body.confirm.token;
  }
  it("Yes → the value is CONFIRMED and HARD evidence is allowed", async () => {
    const res = await handleConfirm(confirmReq({ token: await ask(), answer: "yes" }), deps(), 30, opts(""));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.verdict).toBe("SCAM");
    expect(body.answered).toBe("yes");
  });
  it("No + typed value → the typed value is checked; No alone → SKIPPED and never NO_SIGNS_FOUND", async () => {
    const corrected = await (await handleConfirm(confirmReq({ token: await ask(), answer: "no", corrections: ["https://vip-trade.example/app/Real.apk"] }), deps(), 30, opts(""))).json();
    expect(corrected.checks.some((c: { input: { origin: string } }) => c.input.origin === "user_typed_correction")).toBe(true);
    expect(corrected.verdict).toBe("SCAM");
    const silent = await (await handleConfirm(confirmReq({ token: await ask(), answer: "no" }), deps(), 30, opts(""))).json();
    expect(silent.verdict).not.toBe("NO_SIGNS_FOUND");
    expect(silent.checks.filter((c: { status: string; errorCode?: string }) => c.errorCode === "INPUT_REJECTED_BY_USER").length).toBeGreaterThan(0);
  });
  it("Skip → the unconfirmed verdict, and no new question", async () => {
    const body = await (await handleConfirm(confirmReq({ token: await ask(), answer: "skip" }), deps(), 30, opts(""))).json();
    expect(body.verdict).not.toBe("SCAM");
    expect(body.confirm).toBeUndefined();
  });
  it("rejects tampered or foreign tokens, corrections without 'no', and works only when configured", async () => {
    const token = await ask();
    expect((await handleConfirm(confirmReq({ token: token.slice(0, -4) + "AAAA", answer: "yes" }), deps(), 30, opts(""))).status).toBe(400);
    expect((await handleConfirm(confirmReq({ token, answer: "yes" }), deps(), 30, { confirm: { key: Buffer.alloc(32, 9), ttlSeconds: 600 } })).status).toBe(400);
    expect((await handleConfirm(confirmReq({ token, answer: "yes", corrections: ["x"] }), deps(), 30, opts(""))).status).toBe(400);
    expect((await handleConfirm(confirmReq({ token, answer: "maybe" }), deps(), 30, opts(""))).status).toBe(400);
    expect((await handleConfirm(confirmReq({ token, answer: "yes" }), deps(), 30, {})).status).toBe(503);
  });
  it("expired tokens → 410", async () => {
    const o: CheckOptions = { visionProviders: [new FakeVision(`Download our trading app ${APK}`)], confirm: { key: Buffer.alloc(32, 3), ttlSeconds: -1 } };
    const body = await (await handleCheck(upload(PNG), deps(), 30, o)).json();
    expect((await handleConfirm(confirmReq({ token: body.confirm.token, answer: "yes" }), deps(), 30, o)).status).toBe(410);
  });
});

describe("web screenshot checks are recorded once (review finding 10)", () => {
  const recording = () => {
    const seen: { messageId?: string }[] = [];
    const recorder = { record: async (_r: unknown, c: { channelMessageId?: string }) => (seen.push({ messageId: c.channelMessageId }), null), forget: async () => true };
    return { seen, recorder: recorder as unknown as NonNullable<CheckOptions["recorder"]> };
  };
  it("a screenshot that asks a question is recorded at the answer, and repeat answers carry one idempotency id", async () => {
    const { seen, recorder } = recording();
    const o = { ...opts(`Download our trading app ${APK}`), recorder };
    const body = await (await handleCheck(upload(PNG), deps(), 30, o)).json();
    expect(body.confirm).toBeTruthy();
    expect(seen).toEqual([]); // not yet: the answer will record it
    await handleConfirm(confirmReq({ token: body.confirm.token, answer: "yes" }), deps(), 30, o);
    await handleConfirm(confirmReq({ token: body.confirm.token, answer: "skip" }), deps(), 30, o);
    expect(seen).toHaveLength(2);
    expect(seen[0].messageId).toMatch(/^web:confirm:[0-9a-f]{32}$/);
    expect(seen[1].messageId).toBe(seen[0].messageId); // record_check keeps the first
  });
  it("a screenshot with no question is recorded straight away", async () => {
    const { seen, recorder } = recording();
    await handleCheck(upload(PNG), deps(), 30, { ...opts("Share the OTP to unblock your account"), recorder });
    expect(seen).toHaveLength(1);
  });
});
