import { describe, expect, it, vi } from "vitest";
import { integrationStatus, parseEnv, supabaseServerKey } from "../lib/env";
import { checkOptions, llmProviders, sttEngines, ttsEngine, visionProviders, voiceRepliesMode } from "../lib/server/deps";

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

describe("voice environment (Day 4: Sarvam STT/TTS, Gemini audio fallback, VOICE_REPLIES)", () => {
  const sarvam = { SARVAM_API_KEY: "sarvam-secret-value", SARVAM_STT_MODEL: "saaras:v4" };
  it("STT engines: Sarvam first (≤ 30 s), then Gemini; each needs its key AND a model id from env", () => {
    expect(sttEngines(parseEnv({}))).toEqual([]);
    expect(sttEngines(parseEnv({ SARVAM_API_KEY: "s" }))).toEqual([]); // no model id → not configured
    expect(sttEngines(parseEnv(sarvam)).map((e) => [e.name, e.modelId])).toEqual([["sarvam", "saaras:v4"]]);
    expect(sttEngines(parseEnv({ ...sarvam, GEMINI_API_KEY: "g", GEMINI_MODEL_STT: "stt-model" })).map((e) => [e.name, e.modelId])).toEqual([
      ["sarvam", "saaras:v4"],
      ["gemini", "stt-model"],
    ]);
    expect(sttEngines(parseEnv({ GEMINI_API_KEY: "g", GEMINI_MODEL_STT: "stt-model" })).map((e) => e.name)).toEqual(["gemini"]);
  });
  it("TTS needs the key, a model id and a speaker; VOICE_REPLIES is off unless set to 1 or all", () => {
    const tts = { SARVAM_API_KEY: "s", SARVAM_TTS_MODEL: "bulbul:v4-flash", SARVAM_TTS_SPEAKER: "en:simran_en_customer,ta:gokul_ta_narration" };
    expect(ttsEngine(parseEnv(tts))).not.toBeNull();
    expect(ttsEngine(parseEnv({ ...tts, SARVAM_TTS_SPEAKER: undefined }))).toBeNull();
    expect(voiceRepliesMode(parseEnv(tts))).toBe("off");
    expect(voiceRepliesMode(parseEnv({ ...tts, VOICE_REPLIES: "1" }))).toBe("voice");
    expect(voiceRepliesMode(parseEnv({ ...tts, VOICE_REPLIES: "all" }))).toBe("all");
    expect(voiceRepliesMode(parseEnv({ ...tts, VOICE_REPLIES: "0" }))).toBe("off");
    expect(voiceRepliesMode(parseEnv({ VOICE_REPLIES: "1" }))).toBe("off"); // flag without TTS → text only
  });
  it("rejects malformed voice settings, naming only the variable", () => {
    expect(() => parseEnv({ VOICE_REPLIES: "yes" })).toThrow(/VOICE_REPLIES/);
    expect(() => parseEnv({ SARVAM_TTS_SPEAKER: "en:Simran Customer" })).toThrow(/SARVAM_TTS_SPEAKER/);
    expect(() => parseEnv({ SARVAM_STT_MODEL: "saaras v4" })).toThrow(/SARVAM_STT_MODEL/);
    try {
      parseEnv({ ...sarvam, VOICE_REPLIES: "yes" });
    } catch (e) {
      expect(String(e)).not.toContain("sarvam-secret-value");
    }
  });
  it("/api/status reports voice as booleans only", () => {
    const s = integrationStatus(parseEnv({ ...sarvam, SARVAM_TTS_MODEL: "bulbul:v4-flash", SARVAM_TTS_SPEAKER: "simran_en_customer", VOICE_REPLIES: "1", GEMINI_API_KEY: "g", GEMINI_MODEL_STT: "m" }));
    expect(s).toMatchObject({ stt: true, sttFallback: true, voiceReplies: true });
    expect(JSON.stringify(s)).not.toContain("sarvam-secret-value");
    expect(integrationStatus(parseEnv({}))).toMatchObject({ stt: false, sttFallback: false, voiceReplies: false });
    expect(integrationStatus(parseEnv(sarvam))).toMatchObject({ stt: true, sttFallback: false });
  });
});

describe("guardian environment (Day 5)", () => {
  const k32 = Buffer.alloc(32, 9).toString("base64");
  it("validates keys, template names and link settings, naming only the variable on error", () => {
    expect(() => parseEnv({ ADDRESS_ENC_KEY: Buffer.alloc(16).toString("base64") })).toThrow(/ADDRESS_ENC_KEY/);
    expect(() => parseEnv({ WHATSAPP_ALERT_TEMPLATE: "Scam Alert!" })).toThrow(/WHATSAPP_ALERT_TEMPLATE/);
    expect(() => parseEnv({ WHATSAPP_BUSINESS_NUMBER: "+15550001234" })).toThrow(/WHATSAPP_BUSINESS_NUMBER/);
    expect(() => parseEnv({ GUARDIAN_TICK_SECRET: "short" })).toThrow(/GUARDIAN_TICK_SECRET/);
    expect(() => parseEnv({ WHATSAPP_ALERT_TEMPLATE_LANGS: "hi:hi" })).toThrow(/WHATSAPP_ALERT_TEMPLATE_LANGS/); // en is required
    const e = parseEnv({ ADDRESS_ENC_KEY: k32, WHATSAPP_ALERT_TEMPLATE: "scam_alert_v1" });
    expect(e).toMatchObject({ GUARDIAN_REALERT_MINUTES: 10, GUARDIAN_MAX: 3, GUARDIAN_INVITE_HOURS: 24 });
  });
  it("template languages: missing ones fall back to the en code", async () => {
    const { parseTemplateLangs } = await import("../lib/env");
    expect(parseTemplateLangs("en:en_US,ta:ta")).toEqual({ en: "en_US", hi: "en_US", ta: "ta" });
    expect(parseTemplateLangs("en:en,xx:yy")).toBeNull();
  });
  it("status booleans: guardian needs both keys; durable needs Supabase; never echoes a value", () => {
    expect(integrationStatus(parseEnv({ ADDRESS_ENC_KEY: k32 }))).toMatchObject({ guardian: false });
    const s = integrationStatus(parseEnv({ ADDRESS_ENC_KEY: k32, USER_ID_HMAC_KEY: k32, WHATSAPP_ALERT_TEMPLATE: "scam_alert_v1" }));
    expect(s).toMatchObject({ guardian: true, guardianDurable: false, alertTemplate: true });
    expect(JSON.stringify(s)).not.toContain(k32);
  });
});

describe("retention environment (G2, §11)", () => {
  it("DATA_RETENTION_DAYS defaults to 30 and is bounded", () => {
    expect(parseEnv({}).DATA_RETENTION_DAYS).toBe(30);
    expect(parseEnv({ DATA_RETENTION_DAYS: "7" }).DATA_RETENTION_DAYS).toBe(7);
    expect(() => parseEnv({ DATA_RETENTION_DAYS: "0" })).toThrow(/DATA_RETENTION_DAYS/);
    expect(() => parseEnv({ DATA_RETENTION_DAYS: "abc" })).toThrow(/DATA_RETENTION_DAYS/);
  });
});

describe("privacy contact (M8, DPDP grievance contact)", () => {
  it("PRIVACY_CONTACT is optional; when set it must be one plain email address", () => {
    expect(parseEnv({}).PRIVACY_CONTACT).toBeUndefined();
    expect(parseEnv({ PRIVACY_CONTACT: "" }).PRIVACY_CONTACT).toBeUndefined();
    expect(parseEnv({ PRIVACY_CONTACT: " privacy@example.org " }).PRIVACY_CONTACT).toBe("privacy@example.org");
    // Anything that could break out of a mailto: link or carry extra headers is refused.
    for (const bad of ["not-an-email", "a@b", "x@example.org?cc=y@example.org", "javascript:alert(1)@x.org", "a b@example.org", "<a@example.org>", "a@example.org,b@example.org"]) {
      expect(() => parseEnv({ PRIVACY_CONTACT: bad }), bad).toThrow(/PRIVACY_CONTACT/);
    }
  });
});

describe("script-similarity environment (Day 6, §6.3)", () => {
  const lib = { libraryVersion: "scripts-0000000000000001", embeddingModel: "gemini-embedding-2", dims: 2, taskFormat: "sentence-similarity-v1", rows: [] };
  const on = { GEMINI_API_KEY: "g", GEMINI_EMBED_MODEL: "gemini-embedding-2", SCRIPT_SIMILARITY: "on" };
  it("GEMINI_EMBED_MODEL is a model id; SCRIPT_MATCHER memory|supabase (default memory); SCRIPT_SIMILARITY on|off (default off)", () => {
    expect(() => parseEnv({ GEMINI_EMBED_MODEL: "gemini embedding" })).toThrow(/GEMINI_EMBED_MODEL/);
    expect(() => parseEnv({ SCRIPT_MATCHER: "pinecone" })).toThrow(/SCRIPT_MATCHER/);
    expect(() => parseEnv({ SCRIPT_SIMILARITY: "yes" })).toThrow(/SCRIPT_SIMILARITY/);
    expect(parseEnv({}).SCRIPT_MATCHER).toBe("memory");
    expect(parseEnv({ SCRIPT_SIMILARITY: "" }).SCRIPT_SIMILARITY).toBe("off");
  });
  it("off by default (bounds uncalibrated, U12): no matcher even with key and model", async () => {
    const { scriptMatcher } = await import("../lib/server/scripts");
    expect(scriptMatcher(parseEnv({ GEMINI_API_KEY: "g", GEMINI_EMBED_MODEL: "gemini-embedding-2" }), lib)).toBeUndefined();
  });
  it("on: needs the key and the embed model; a model mismatch is still built so the check reports it", async () => {
    const { scriptMatcher } = await import("../lib/server/scripts");
    expect(scriptMatcher(parseEnv({ ...on, GEMINI_API_KEY: "" }), lib)).toBeUndefined();
    expect(scriptMatcher(parseEnv({ ...on, GEMINI_EMBED_MODEL: "" }), lib)).toBeUndefined();
    const m = scriptMatcher(parseEnv(on), lib)!;
    expect([m.libraryVersion, m.embeddingModel]).toEqual(["scripts-0000000000000001", "gemini-embedding-2"]);
    const other = scriptMatcher(parseEnv({ ...on, GEMINI_EMBED_MODEL: "gemini-embedding-001" }), lib)!;
    await expect(other.match("x")).rejects.toMatchObject({ code: "EMBEDDING_MODEL_MISMATCH" });
    expect(scriptMatcher(parseEnv({ ...on, SCRIPT_MATCHER: "supabase" }), lib)).toBeUndefined();
  });
  it("built once per configuration, not per request", async () => {
    const { scriptMatcher } = await import("../lib/server/scripts");
    expect(scriptMatcher(parseEnv(on), lib)).toBe(scriptMatcher(parseEnv(on), lib));
  });
  it("a broken compiled library never breaks a check: no matcher, one log line", async () => {
    const { scriptMatcher } = await import("../lib/server/scripts");
    const logs: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((l: string) => void logs.push(l));
    const broken = { ...lib, libraryVersion: "scripts-broken", rows: [{ id: "a-en-001", scam_type: "kyc_block", lang: "en", source_tier: "SYNTHETIC", vector: "AAA" }] };
    expect(scriptMatcher(parseEnv(on), broken as never)).toBeUndefined();
    spy.mockRestore();
    expect(logs.some((l) => l.includes("script_matcher_unavailable"))).toBe(true);
  });
  it("status reports scripts as a boolean, true only when a matcher would actually run", () => {
    expect(integrationStatus(parseEnv(on))).toMatchObject({ scripts: true });
    expect(integrationStatus(parseEnv({ ...on, SCRIPT_SIMILARITY: "off" }))).toMatchObject({ scripts: false });
    expect(integrationStatus(parseEnv({ ...on, SCRIPT_MATCHER: "supabase" }))).toMatchObject({ scripts: false });
    expect(integrationStatus(parseEnv({ GEMINI_API_KEY: "g" }))).toMatchObject({ scripts: false });
  });
});
