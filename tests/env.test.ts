import { describe, expect, it } from "vitest";
import { integrationStatus, parseEnv, supabaseServerKey } from "../lib/env";
import { checkOptions, llmProviders, visionProviders } from "../lib/server/deps";

describe("environment", () => {
  it("prefers the new Supabase secret key and falls back to the legacy name", () => {
    expect(supabaseServerKey(parseEnv({ SUPABASE_SECRET_KEY: "sb_secret_a", SUPABASE_SERVICE_ROLE_KEY: "legacy" }))).toBe("sb_secret_a");
    expect(supabaseServerKey(parseEnv({ SUPABASE_SERVICE_ROLE_KEY: "legacy" }))).toBe("legacy");
    expect(integrationStatus(parseEnv({ SUPABASE_URL: "https://x.supabase.co", SUPABASE_SECRET_KEY: "k" })).registries).toBe(true);
    expect(integrationStatus(parseEnv({ SUPABASE_URL: "https://x.supabase.co" })).registries).toBe(false);
  });
  it("rejects a non-https Supabase URL and names only the variable", () => {
    expect(() => parseEnv({ SUPABASE_URL: "http://x.supabase.co", SUPABASE_SECRET_KEY: "super-secret-value" })).toThrow(/SUPABASE_URL/);
    try {
      parseEnv({ SUPABASE_URL: "http://x.supabase.co", SUPABASE_SECRET_KEY: "super-secret-value" });
    } catch (e) {
      expect(String(e)).not.toContain("super-secret-value");
    }
  });
  it("builds the primary then a distinct fallback provider from env", () => {
    expect(llmProviders(parseEnv({}))).toEqual([]);
    expect(llmProviders(parseEnv({ GEMINI_API_KEY: "k" }))).toEqual([]);
    expect(llmProviders(parseEnv({ GEMINI_API_KEY: "k", GEMINI_MODEL_FAST: "m1", GEMINI_MODEL_FALLBACK: "m2" })).map((p) => p.modelId)).toEqual(["m1", "m2"]);
    expect(llmProviders(parseEnv({ GEMINI_API_KEY: "k", GEMINI_MODEL_FAST: "m1", GEMINI_MODEL_FALLBACK: "m1" })).map((p) => p.modelId)).toEqual(["m1"]);
  });
});

describe("screenshot and confirm options", () => {
  const key = Buffer.alloc(32, 1).toString("base64");
  it("confirm needs both the token key and the U2 timeout (no default)", () => {
    expect(checkOptions(parseEnv({ CHECK_TOKEN_KEY: key })).confirm).toBeUndefined();
    expect(checkOptions(parseEnv({ OCR_CONFIRM_TIMEOUT_SECONDS: "600" })).confirm).toBeUndefined();
    expect(checkOptions(parseEnv({ CHECK_TOKEN_KEY: key, OCR_CONFIRM_TIMEOUT_SECONDS: "600" })).confirm?.ttlSeconds).toBe(600);
  });
  it("rejects short keys and out-of-range timeouts, naming only the variable", () => {
    expect(() => parseEnv({ CHECK_TOKEN_KEY: Buffer.alloc(8).toString("base64") })).toThrow(/CHECK_TOKEN_KEY/);
    expect(() => parseEnv({ OCR_CONFIRM_TIMEOUT_SECONDS: "5" })).toThrow(/OCR_CONFIRM_TIMEOUT_SECONDS/);
  });
  it("vision uses GEMINI_MODEL_VISION, else the fast model, then the fallback", () => {
    expect(visionProviders(parseEnv({ GEMINI_API_KEY: "k", GEMINI_MODEL_FAST: "f", GEMINI_MODEL_VISION: "v", GEMINI_MODEL_FALLBACK: "b" })).map((p) => p.modelId)).toEqual(["v", "b"]);
    expect(visionProviders(parseEnv({ GEMINI_API_KEY: "k", GEMINI_MODEL_FAST: "f" })).map((p) => p.modelId)).toEqual(["f"]);
    expect(visionProviders(parseEnv({ GEMINI_MODEL_VISION: "v" }))).toEqual([]);
  });
});
