import { describe, expect, it } from "vitest";
import { integrationStatus, parseEnv, supabaseServerKey } from "../lib/env";
import { llmProviders } from "../lib/server/deps";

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
