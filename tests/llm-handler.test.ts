import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { extractInteractionText, GeminiProvider } from "../lib/llm/gemini";
import { analyzeTactics, clearTacticCache, quoteVerified } from "../lib/pipeline/tactics";
import { handleCheck } from "../lib/server/checkHandler";
import { resetRateLimits } from "../lib/server/rateLimit";
import { clearRdapCache } from "../lib/pipeline/checks/network";
import { deps, FakeProvider, NOW } from "./helpers";

beforeEach(() => {
  clearTacticCache();
  clearRdapCache();
  resetRateLimits();
});

describe("Gemini response parsing fails closed", () => {
  it("reads output_text or the last model_output step", () => {
    expect(extractInteractionText({ output_text: "{}" })).toBe("{}");
    expect(extractInteractionText({ steps: [{ type: "user_input" }, { type: "model_output", content: [{ type: "text", text: '{"a":' }, { type: "text", text: "1}" }] }] })).toBe('{"a":1}');
  });
  it("throws SCHEMA_INVALID on an unrecognised shape", () => {
    expect(() => extractInteractionText({ foo: 1 })).toThrow("SCHEMA_INVALID");
  });
  it("sends the key in a header (never the URL), store:false and a JSON schema", async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const p = new GeminiProvider("k-123", "model-x", async (url, init) => {
      seen = { url, init };
      return Response.json({ output_text: "{}" });
    });
    await p.generateJson({ system: "s", input: "i", jsonSchema: { type: "object" } });
    expect(seen!.url).not.toContain("k-123");
    expect((seen!.init!.headers as Record<string, string>)["x-goog-api-key"]).toBe("k-123");
    const body = JSON.parse(String(seen!.init!.body));
    expect(body.store).toBe(false);
    expect(body.model).toBe("model-x");
    expect(body.response_format.mime_type).toBe("application/json");
  });
  it("sends an image as an inline content part next to the text (image-understanding docs)", async () => {
    let body: Record<string, unknown> = {};
    const p = new GeminiProvider("k", "vision-model", async (_url, init) => {
      body = JSON.parse(String(init!.body));
      return Response.json({ steps: [{ type: "model_output", content: [{ type: "text", text: "{}" }] }] });
    });
    await p.generateJson({ system: "s", input: "Transcribe", jsonSchema: { type: "object" }, image: { mimeType: "image/png", base64: "iVBORw0KGgo=" } });
    expect(body.input).toEqual([
      { type: "text", text: "Transcribe" },
      { type: "image", data: "iVBORw0KGgo=", mime_type: "image/png" },
    ]);
    expect(body.store).toBe(false);
  });
  it("parses a recorded live response (tests/fixtures/gemini-interaction.json): thought step skipped, quotes verify", async () => {
    // Recorded 2026-12-02 from the real Interactions API with store:false and the production prompt
    // (synthetic input; only the opaque thought signature redacted).
    const { _meta, response } = JSON.parse(readFileSync(new URL("./fixtures/gemini-interaction.json", import.meta.url), "utf8"));
    expect(response.steps.map((s: { type: string }) => s.type)).toEqual(["thought", "model_output"]);
    expect(response.id).toBeUndefined(); // store:false → no retrievable interaction id
    expect(() => JSON.parse(extractInteractionText(response))).not.toThrow();
    const p = new GeminiProvider("k", response.model, async () => Response.json(response));
    const out = await analyzeTactics(_meta.input_text, [p], NOW.toISOString());
    expect(out.llm.status).toBe("OK");
    expect(out.tactics.map((t) => t.code)).toEqual(expect.arrayContaining(["OTP_OR_CREDENTIAL_REQUEST", "KYC_BLOCK_THREAT", "SECRECY_ISOLATION"]));
    expect(out.result.status).toBe("MATCH");
    for (const e of out.result.evidence) expect(e.provenance).toBe("LLM_ANALYSIS");
  });
  it("maps HTTP 429 to RATE_LIMITED", async () => {
    const p = new GeminiProvider("k", "m", async () => new Response("", { status: 429 }));
    await expect(p.generateJson({ system: "", input: "", jsonSchema: {} })).rejects.toThrow("RATE_LIMITED");
  });
});

describe("tactic analysis", () => {
  it("quote verification is whitespace/case tolerant but exact in content", () => {
    expect(quoteVerified("Send   the MONEY now", "send the money")).toBe(true);
    expect(quoteVerified("Send the money now", "send the cash")).toBe(false);
  });
  it("invalid JSON or schema → ERROR status, no evidence", async () => {
    const out = await analyzeTactics("hello", [new FakeProvider("garbage")], NOW.toISOString());
    expect(out.result.status).toBe("ERROR");
    expect(out.result.errorCode).toBe("SCHEMA_INVALID");
    expect(out.llm.status).toBe("ERROR");
  });
  it("no provider configured → MODEL_NOT_CONFIGURED", async () => {
    const out = await analyzeTactics("hello", [], NOW.toISOString());
    expect(out.result.errorCode).toBe("MODEL_NOT_CONFIGURED");
  });
  it("redacts OTPs, cards and account numbers before the text reaches the LLM (§10)", async () => {
    const p = new FakeProvider({ tactics: [{ code: "OTP_OR_CREDENTIAL_REQUEST", quote: "share OTP [OTP]" }] });
    const text = "Bank alert: share OTP 482913 now. Card 4111 1111 1111 1111, a/c 123456789012. Reg INH000012345 https://x.example.com";
    const out = await analyzeTactics(text, [p], NOW.toISOString());
    const sent = p.calls[0].input;
    expect(sent).not.toContain("482913");
    expect(sent).not.toContain("4111 1111 1111 1111");
    expect(sent).not.toContain("123456789012");
    // Values the checks need and that are not secrets are kept.
    expect(sent).toContain("INH000012345");
    expect(sent).toContain("https://x.example.com");
    // Quotes are verified against the redacted text the model actually saw.
    expect(out.tactics.map((t) => t.code)).toEqual(["OTP_OR_CREDENTIAL_REQUEST"]);
  });
  it("claimed entities survive only when they appear verbatim", async () => {
    const out = await analyzeTactics(
      "Rahul Sharma Advisory, SEBI registered",
      [new FakeProvider({ claimed_entities: [{ kind: "org_name", value: "Rahul Sharma Advisory" }, { kind: "person_name", value: "Invented Person" }] })],
      NOW.toISOString(),
    );
    expect(out.claimedInputs.map((i) => i.value)).toEqual(["Rahul Sharma Advisory"]);
    expect(out.claimedInputs[0].origin).toBe("llm_extracted");
  });
});

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://localhost/api/check", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "1.2.3.4", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("POST /api/check handler", () => {
  it("returns a report without scores or weights", async () => {
    const res = await handleCheck(post({ text: "Share the OTP now to unblock your account" }), deps(), 30);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.verdict).toBe("SCAM");
    expect(body.report.proof[0].code).toBe("OTP_REQUEST");
    const s = JSON.stringify(body);
    expect(s).not.toMatch(/riskScore|detScore|fullScore|DET_SCORE/);
  });
  it("validates input", async () => {
    expect((await handleCheck(post({ text: "" }), deps(), 30)).status).toBe(400);
    expect((await handleCheck(post("{bad"), deps(), 30)).status).toBe(400);
    expect((await handleCheck(post({ text: "x".repeat(9000) }), deps(), 30)).status).toBe(400);
    expect((await handleCheck(post({ text: "hi" }, { "content-type": "text/plain" }), deps(), 30)).status).toBe(415);
    expect((await handleCheck(post({ text: "hi", language: "fr" }), deps(), 30)).status).toBe(400);
  });
  it("rate-limits per client", async () => {
    expect((await handleCheck(post({ text: "hi" }), deps(), 1)).status).toBe(200);
    const res = await handleCheck(post({ text: "hi" }), deps(), 1);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
  });
  it("redacts OTP digits from returned check inputs and findings", async () => {
    const res = await handleCheck(post({ text: "Your OTP is 482913, share the OTP with our agent now" }), deps(), 30);
    expect(JSON.stringify(await res.json())).not.toContain("482913");
  });
});
