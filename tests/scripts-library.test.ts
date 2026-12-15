// M4 script library (spec §6.3 "Scam-script similarity", §6.3a.10, §6.7, C9 in §6.3a.4).
// Everything here runs offline: the embedder is driven by a fake fetch, the matcher by fixed vectors.
import { describe, expect, it } from "vitest";
import { EmbedError, GeminiEmbedder, embedRequestFor, EMBED_TASK_FORMAT } from "../lib/llm/embed";
import { loadLibrary } from "../lib/scripts/load";
import { cacheFrom, compileLibrary, vectorKey, type CompiledLibraryFile } from "../lib/scripts/compile";
import { COMPILED_LIBRARY } from "../lib/server/scripts";
import { libraryVersion, parseScriptRows, parseSourceRegister, SCAM_TYPES, textHash, type ScriptRow, type SourceRegister } from "../lib/scripts/library";
import { MemoryScriptMatcher, MatcherError, decodeVector, encodeVector, type CompiledLibrary, type ScriptMatcher } from "../lib/scripts/matcher";
import { BOUND_MEDIUM, BOUND_STRONG, checkScriptSimilarity } from "../lib/pipeline/checks/scripts";
import { capAll } from "../lib/pipeline/provenance";
import { deps, NOW } from "./helpers";
import { analyze } from "../lib/pipeline";
import { buildReport } from "../lib/pipeline/respond";
import { clearTacticCache } from "../lib/pipeline/tactics";
import { t } from "../lib/i18n";

const at = NOW.toISOString();

const REGISTER_RAW = {
  sources: [
    { id: "lib_a", url: "https://www.rbi.org.in/a", title: "A", publisher: "RBI", published: "2024-02-02", retrieved_at: "2026-12-11", tier: "PRIMARY_OFFICIAL", pool: "library", read_via: "web-fetch", excerpts: ["x"], notes: "" },
    { id: "lib_news", url: "https://news.example.in/b", title: "B", publisher: "News", published: null, retrieved_at: "2026-12-11", tier: "SECONDARY_REPORTING", pool: "library", read_via: "web-fetch", excerpts: ["y"], notes: "" },
    { id: "eval_c", url: "https://www.sebi.gov.in/c", title: "C", publisher: "SEBI", published: null, retrieved_at: "2026-12-11", tier: "PRIMARY_OFFICIAL", pool: "eval", read_via: "pdftotext", excerpts: ["z"], notes: "" },
  ],
};
const REGISTER: SourceRegister = parseSourceRegister(REGISTER_RAW);

function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "kyc_block-en-001",
    scam_type: "kyc_block",
    lang: "en",
    text: "Dear customer, your account will be blocked today. Update KYC at the link.",
    tactics: ["KYC_BLOCK_THREAT", "URGENCY"],
    source_url: "https://www.rbi.org.in/a",
    source_group: "lib_a",
    source_tier: "SYNTHETIC",
    derivation: "described_mo",
    paraphrased: true,
    source_retrieved_at: "2026-12-11",
    licence: "project-authored",
    ...over,
  };
}
const parse = (rows: Record<string, unknown>[]) => parseScriptRows(rows.map((r, i) => ({ where: `t.jsonl:${i + 1}`, value: r })), REGISTER);

describe("script rows are rejected at seed time when provenance is missing (§6.3a.10)", () => {
  it("accepts a complete row", () => {
    const r = parse([row()]);
    expect(r.errors).toEqual([]);
    expect(r.rows).toHaveLength(1);
  });
  it.each(["source_url", "source_tier", "paraphrased", "source_retrieved_at", "source_group", "scam_type", "lang", "text", "derivation"])("rejects a row without %s", (field) => {
    const bad = row();
    delete bad[field];
    const r = parse([bad]);
    expect(r.rows).toHaveLength(0);
    expect(r.errors.join("\n")).toContain(field);
  });
  it("rejects a SYNTHETIC row without a licence (0006 constraint scam_scripts_synthetic_licence)", () => {
    expect(parse([row({ licence: null })]).errors.join()).toMatch(/licence/);
  });
  it("rejects a dataset-derived row without a licence", () => {
    expect(parse([row({ source_tier: "PRIMARY_OFFICIAL", derivation: "quoted_sample", dataset: true, licence: null })]).errors.join()).toMatch(/licence/);
  });
  it("never accepts a URL that is not in the source register (no invented URLs)", () => {
    expect(parse([row({ source_url: "https://www.rbi.org.in/made-up" })]).errors.join()).toMatch(/source_url/);
    expect(parse([row({ source_group: "nope" })]).errors.join()).toMatch(/source_group/);
  });
  it("rejects a library row that cites an eval-pool source (§12.1a source-disjoint)", () => {
    expect(parse([row({ source_url: "https://www.sebi.gov.in/c", source_group: "eval_c" })]).errors.join()).toMatch(/pool/);
  });
  it("a script written from a described modus operandi must be SYNTHETIC; a paraphrased quoted sample inherits the source tier", () => {
    expect(parse([row({ source_tier: "PRIMARY_OFFICIAL", derivation: "described_mo" })]).errors.join()).toMatch(/SYNTHETIC/);
    expect(parse([row({ source_tier: "SECONDARY_REPORTING", derivation: "quoted_sample", licence: null })]).errors.join()).toMatch(/tier/);
    expect(parse([row({ source_tier: "PRIMARY_OFFICIAL", derivation: "quoted_sample", licence: null })]).errors).toEqual([]);
  });
  it("rejects unknown types, languages, tiers, bad dates, http URLs and over-long text", () => {
    expect(parse([row({ scam_type: "pyramid" })]).errors.join()).toMatch(/scam_type/);
    expect(parse([row({ lang: "fr" })]).errors.join()).toMatch(/lang/);
    expect(parse([row({ source_tier: "MODEL" })]).errors.join()).toMatch(/source_tier/);
    expect(parse([row({ source_retrieved_at: "11/12/2026" })]).errors.join()).toMatch(/source_retrieved_at/);
    expect(parse([row({ text: "x".repeat(2001) })]).errors.join()).toMatch(/text/);
  });
  it("rejects duplicate ids and duplicate normalised texts", () => {
    const a = row();
    const b = row({ id: "kyc_block-en-002", text: "  DEAR customer,  your account will be blocked today. Update KYC at the link. " });
    expect(parse([a, row()]).errors.join()).toMatch(/duplicate id/);
    expect(parse([a, b]).errors.join()).toMatch(/duplicate text/);
  });
  it("knows the 12 taxonomy types of §6.7", () => {
    expect(SCAM_TYPES).toHaveLength(12);
    expect(SCAM_TYPES).toContain("forex_crypto_platform");
  });
});

describe("source register", () => {
  it("rejects entries without a URL, publisher, pool or excerpts, and duplicate ids or URLs", () => {
    const base = REGISTER_RAW.sources[0];
    expect(() => parseSourceRegister({ sources: [{ ...base, url: "" }] })).toThrow();
    expect(() => parseSourceRegister({ sources: [{ ...base, excerpts: [] }] })).toThrow();
    expect(() => parseSourceRegister({ sources: [{ ...base, pool: "both" }] })).toThrow();
    expect(() => parseSourceRegister({ sources: [base, { ...base, url: "https://x.in/2" }] })).toThrow(/duplicate/);
    expect(() => parseSourceRegister({ sources: [base, { ...base, id: "other" }] })).toThrow(/duplicate/);
  });
  it("only allows a verified flag set by a person, never by the system", () => {
    const base = REGISTER_RAW.sources[0];
    expect(() => parseSourceRegister({ sources: [{ ...base, verification_status: "verified" }] })).toThrow(/verified_by/);
  });
});

describe("scriptLibraryVersion (§6.3a.10: hash over id, text, source_tier)", () => {
  const rows = parse([row(), row({ id: "kyc_block-en-002", text: "Another message about KYC." })]).rows;
  it("is deterministic and order-independent", () => {
    expect(libraryVersion(rows)).toBe(libraryVersion([...rows].reverse()));
    expect(libraryVersion(rows)).toMatch(/^scripts-[0-9a-f]{16}$/);
  });
  it("changes with text or tier, not with notes", () => {
    const v = libraryVersion(rows);
    expect(libraryVersion([{ ...rows[0], text: rows[0].text + "!" }, rows[1]])).not.toBe(v);
    expect(libraryVersion([{ ...rows[0], source_tier: "PRIMARY_OFFICIAL" }, rows[1]])).not.toBe(v);
    expect(libraryVersion([{ ...rows[0], notes: "changed" }, rows[1]])).toBe(v);
  });
  it("textHash ignores case, spacing and zero-width characters", () => {
    expect(textHash("Share  your ​OTP")).toBe(textHash("share your otp"));
    expect(textHash("Share your O​TP")).toBe(textHash("share your otp"));
  });
});

// ---------------------------------------------------------------- embedder

function unit(...xs: number[]): number[] {
  const n = Math.hypot(...xs);
  return xs.map((x) => x / n);
}

interface Call { url: string; headers: Record<string, string>; body: { requests: { model: string; content: { parts: { text: string }[] }; outputDimensionality: number; taskType?: string }[] } }

function embedFetch(responses: (Response | ((c: Call) => Response))[]) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const call = { url, headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) } as Call;
    calls.push(call);
    const next = responses.shift();
    if (!next) throw new Error("unexpected call");
    return typeof next === "function" ? next(call) : next;
  };
  return { calls, fetchImpl };
}
const ok = (vectors: number[][]) => new Response(JSON.stringify({ embeddings: vectors.map((values) => ({ values })) }), { status: 200 });
const echo = (dims: number) => (c: Call) => ok(c.body.requests.map((_, i) => unit(...Array.from({ length: dims }, (__, j) => (j === i % dims ? 1 : 0.1)))));

describe("GeminiEmbedder (REST batchEmbedContents; docs read 2026-12-11)", () => {
  it("sends the documented request: batch endpoint, key header, task prefix, 768 dims", async () => {
    const f = embedFetch([echo(3)]);
    const e = new GeminiEmbedder({ apiKey: "k", model: "gemini-embedding-2", dims: 3, fetchImpl: f.fetchImpl });
    const out = await e.embed(["hello"]);
    expect(out).toHaveLength(1);
    expect(f.calls[0].url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:batchEmbedContents");
    expect(f.calls[0].headers["x-goog-api-key"]).toBe("k");
    expect(f.calls[0].url).not.toContain("key=");
    const req = f.calls[0].body.requests[0];
    expect(req.model).toBe("models/gemini-embedding-2");
    expect(req.content.parts[0].text).toBe("task: sentence similarity | query: hello");
    expect(req.outputDimensionality).toBe(3);
    expect(req.taskType).toBeUndefined();
  });
  it("uses taskType instead of a prefix for gemini-embedding-001, and normalises its vectors", async () => {
    const f = embedFetch([ok([[3, 4]])]);
    const e = new GeminiEmbedder({ apiKey: "k", model: "gemini-embedding-001", dims: 2, fetchImpl: f.fetchImpl });
    const [v] = await e.embed(["hi"]);
    expect(f.calls[0].body.requests[0].taskType).toBe("SEMANTIC_SIMILARITY");
    expect(f.calls[0].body.requests[0].content.parts[0].text).toBe("hi");
    expect(Array.from(v).map((x) => Number(x.toFixed(3)))).toEqual([0.6, 0.8]);
    expect(embedRequestFor("gemini-embedding-001", "x").taskType).toBe("SEMANTIC_SIMILARITY");
    expect(EMBED_TASK_FORMAT).toMatch(/similarity/);
  });
  it("splits more than 50 texts into batches (API cap is 100 per batch)", async () => {
    const f = embedFetch([echo(2), echo(2), echo(2)]);
    const e = new GeminiEmbedder({ apiKey: "k", model: "gemini-embedding-2", dims: 2, fetchImpl: f.fetchImpl });
    const out = await e.embed(Array.from({ length: 120 }, (_, i) => `t${i}`));
    expect(out).toHaveLength(120);
    expect(f.calls.map((c) => c.body.requests.length)).toEqual([50, 50, 20]);
  });
  it("retries 429 using the server's retryDelay, up to maxRetries", async () => {
    const slept: number[] = [];
    const rate = () => new Response(JSON.stringify({ error: { code: 429, details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "7s" }] } }), { status: 429 });
    const f = embedFetch([rate(), echo(2)]);
    const e = new GeminiEmbedder({ apiKey: "k", model: "gemini-embedding-2", dims: 2, fetchImpl: f.fetchImpl, maxRetries: 2, sleep: async (ms) => void slept.push(ms) });
    await e.embed(["a"]);
    expect(slept).toEqual([7000]);
    const g = embedFetch([rate(), rate()]);
    const once = new GeminiEmbedder({ apiKey: "k", model: "gemini-embedding-2", dims: 2, fetchImpl: g.fetchImpl, maxRetries: 1, sleep: async () => undefined });
    await expect(once.embed(["a"])).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });
  it("fails closed with a typed error on transport errors, bad JSON, wrong count or wrong dims", async () => {
    const mk = (r: Response | (() => never)) => new GeminiEmbedder({ apiKey: "k", model: "gemini-embedding-2", dims: 2, fetchImpl: async () => (typeof r === "function" ? r() : r), maxRetries: 0 });
    await expect(mk(() => { throw new Error("boom"); }).embed(["a"])).rejects.toMatchObject({ code: "TRANSPORT_ERROR" });
    await expect(mk(new Response("not json", { status: 200 })).embed(["a"])).rejects.toMatchObject({ code: "SCHEMA_INVALID" });
    await expect(mk(ok([])).embed(["a"])).rejects.toMatchObject({ code: "SCHEMA_INVALID" });
    await expect(mk(ok([[1, 0, 0]])).embed(["a"])).rejects.toMatchObject({ code: "SCHEMA_INVALID" });
    await expect(mk(new Response("{}", { status: 500 })).embed(["a"])).rejects.toMatchObject({ code: "HTTP_500" });
    await expect(mk(ok([[0, 0]])).embed(["a"])).rejects.toBeInstanceOf(EmbedError);
  });
  it("never sends the API key in an error message", async () => {
    const e = new GeminiEmbedder({ apiKey: "SECRET-KEY", model: "gemini-embedding-2", dims: 2, fetchImpl: async () => new Response("{}", { status: 403 }), maxRetries: 0 });
    const err: unknown = await e.embed(["a"]).then(() => null, (x: unknown) => x);
    expect(err).toBeInstanceOf(EmbedError);
    expect((err as Error).message).not.toContain("SECRET-KEY");
  });
});

// ---------------------------------------------------------------- matcher + check

function compiled(entries: { id: string; scamType: string; sourceTier: ScriptRow["source_tier"]; vector: number[] }[], model = "fake-embed"): CompiledLibrary {
  return {
    libraryVersion: "scripts-0000000000000001",
    embeddingModel: model,
    dims: entries[0]?.vector.length ?? 2,
    taskFormat: EMBED_TASK_FORMAT,
    rows: entries.map((e) => ({ id: e.id, scam_type: e.scamType, lang: "en", source_tier: e.sourceTier, vector: encodeVector(unit(...e.vector)) })),
  };
}
class FixedEmbedder {
  readonly model: string;
  readonly dims: number;
  seen: string[] = [];
  constructor(private readonly v: number[], model = "fake-embed", private readonly fail?: string) {
    this.model = model;
    this.dims = v.length;
  }
  async embed(texts: string[]): Promise<Float32Array[]> {
    this.seen.push(...texts);
    if (this.fail) throw new EmbedError(this.fail);
    return texts.map(() => Float32Array.from(unit(...this.v)));
  }
}
/** A query vector with cosine `c` to the unit vector [1, 0]. */
const at_cos = (c: number) => [c, Math.sqrt(1 - c * c)];

describe("MemoryScriptMatcher", () => {
  it("round-trips vectors and returns the top 5 by cosine, highest first", async () => {
    expect(Array.from(decodeVector(encodeVector([0.25, -0.5])))).toEqual([0.25, -0.5]);
    const lib = compiled(Array.from({ length: 7 }, (_, i) => ({ id: `s${i}`, scamType: "kyc_block", sourceTier: "SYNTHETIC" as const, vector: at_cos(1 - i * 0.05) })));
    const m = new MemoryScriptMatcher(lib, new FixedEmbedder([1, 0]));
    const out = await m.match("anything");
    expect(out.map((x) => x.id)).toEqual(["s0", "s1", "s2", "s3", "s4"]);
    expect(out[0].similarity).toBeCloseTo(1, 5);
    expect(out[1].similarity).toBeCloseTo(0.95, 5);
  });
  it("refuses to compare vectors from a different embedding model (EMBEDDING_MODEL_MISMATCH)", async () => {
    const m = new MemoryScriptMatcher(compiled([{ id: "a", scamType: "kyc_block", sourceTier: "SYNTHETIC", vector: [1, 0] }]), new FixedEmbedder([1, 0], "other-model"));
    await expect(m.match("x")).rejects.toMatchObject({ code: "EMBEDDING_MODEL_MISMATCH" });
    expect(new MatcherError("X").code).toBe("X");
  });
});

function matcherFor(entries: Parameters<typeof compiled>[0], query: number[], fail?: string): ScriptMatcher & { seen: string[] } {
  const embedder = new FixedEmbedder(query, "fake-embed", fail);
  const m = new MemoryScriptMatcher(compiled(entries), embedder);
  return { libraryVersion: m.libraryVersion, embeddingModel: m.embeddingModel, match: (t) => m.match(t), seen: embedder.seen };
}

describe("script_similarity check (U12 owner decision 2026-12-15: ≥ 0.92 STRONG, 0.88–0.92 MEDIUM; AI inference; C9)", () => {
  const primary = (id: string, type: string, c: number) => ({ id, scamType: type, sourceTier: "PRIMARY_OFFICIAL" as const, vector: at_cos(c) });
  const synthetic = (id: string, type: string, c: number) => ({ id, scamType: type, sourceTier: "SYNTHETIC" as const, vector: at_cos(c) });
  const run = async (m: ScriptMatcher | undefined, text = "msg") => capAll([await checkScriptSimilarity(text, "message_text", m, at)])[0];

  it("uses the owner-approved bounds (U12, from the tune partition only)", () => {
    expect([BOUND_MEDIUM, BOUND_STRONG]).toEqual([0.88, 0.92]);
  });
  it("≥ 0.92 → SCRIPT_MATCH:<type> STRONG, AI_INFERENCE, INFERRED, not required, not value-sensitive", async () => {
    const r = await run(matcherFor([primary("a", "digital_arrest", 0.95)], [1, 0]));
    expect(r.status).toBe("MATCH");
    expect(r.required).toBe(false);
    expect(r.valueSensitive).toBe(false);
    expect(r.evidence).toHaveLength(1);
    const e = r.evidence[0];
    expect(e.code).toBe("SCRIPT_MATCH:digital_arrest");
    expect(e.uncappedSeverity).toBe("STRONG");
    expect(e.severity).toBe("STRONG");
    expect(e.provenance).toBe("SIMILARITY_MATCH");
    expect(e.verificationStatus).toBe("AI_INFERENCE");
    expect(e.reliability).toBe("INFERRED");
    expect(e.capReasons).toContain("AI_INFERENCE");
    expect(e.params.type).toBe("digital_arrest");
  });
  it("just above 0.92 is STRONG, just below is MEDIUM; just above 0.88 is MEDIUM, just below is NO_MATCH", async () => {
    // Library vectors are float32, so a reported cosine is never exactly a bound: test 1e-4 either side.
    expect((await run(matcherFor([primary("a", "kyc_block", 0.9201)], [1, 0]))).evidence[0].uncappedSeverity).toBe("STRONG");
    expect((await run(matcherFor([primary("a", "kyc_block", 0.9199)], [1, 0]))).evidence[0].uncappedSeverity).toBe("MEDIUM");
  });
  it("records the best similarity (3 decimals) in the evidence params, for the eval and calibration (U12)", async () => {
    expect((await run(matcherFor([primary("a", "kyc_block", 0.9012)], [1, 0]))).evidence[0].params).toMatchObject({ type: "kyc_block", similarity: 0.901 });
    expect((await run(matcherFor([primary("a", "kyc_block", 0.9)], [1, 0]))).evidence[0].uncappedSeverity).toBe("MEDIUM");
    expect((await run(matcherFor([primary("a", "kyc_block", 0.8801)], [1, 0]))).evidence[0].uncappedSeverity).toBe("MEDIUM");
    const none = await run(matcherFor([primary("a", "kyc_block", 0.8799)], [1, 0]));
    expect(none.status).toBe("NO_MATCH");
    expect(none.evidence).toEqual([]);
  });
  it("C9: when every match at or above the MEDIUM bound is SYNTHETIC, the evidence is capped at MEDIUM (SYNTHETIC_ONLY_MATCH)", async () => {
    const r = await run(matcherFor([synthetic("a", "kyc_block", 0.95), synthetic("b", "kyc_block", 0.9), primary("c", "kyc_block", 0.6)], [1, 0]));
    const e = r.evidence[0];
    expect(e.uncappedSeverity).toBe("STRONG");
    expect(e.syntheticOnly).toBe(true);
    expect(e.severity).toBe("MEDIUM");
    expect(e.capReasons).toContain("SYNTHETIC_ONLY_MATCH");
  });
  it("C9 does not apply when any qualifying match is non-synthetic", async () => {
    const r = await run(matcherFor([synthetic("a", "kyc_block", 0.95), primary("b", "lottery_prize", 0.89)], [1, 0]));
    const e = r.evidence[0];
    expect(e.syntheticOnly).toBe(false);
    expect(e.capReasons).not.toContain("SYNTHETIC_ONLY_MATCH");
    expect(e.code).toBe("SCRIPT_MATCH:kyc_block");
  });
  it("emits one evidence item, for the best match's type, never one per match", async () => {
    const r = await run(matcherFor([primary("a", "kyc_block", 0.95), primary("b", "lottery_prize", 0.9), primary("c", "loan_app", 0.88)], [1, 0]));
    expect(r.evidence).toHaveLength(1);
    expect(r.evidence[0].finding).toContain("a");
  });
  it("the library source is not believed until the owner verifies it (C8 recorded; never HARD)", async () => {
    const r = await run(matcherFor([primary("a", "kyc_block", 0.99)], [1, 0]));
    expect(r.evidence[0].source.validation.failures).toContain("SOURCE_UNVERIFIED");
    expect(r.evidence[0].severity).not.toBe("HARD");
  });
  it("embeds the redacted text, so an OTP never leaves the server", async () => {
    const m = matcherFor([primary("a", "kyc_block", 0.9)], [1, 0]);
    await run(m, "Your OTP is 482913, share it with the officer");
    expect(m.seen.join()).not.toContain("482913");
  });
  it("no matcher → ERROR MODEL_NOT_CONFIGURED; embed failure → ERROR with its code; never evidence", async () => {
    const none = await run(undefined);
    expect([none.status, none.errorCode, none.evidence.length]).toEqual(["ERROR", "MODEL_NOT_CONFIGURED", 0]);
    const failed = await run(matcherFor([primary("a", "kyc_block", 0.9)], [1, 0], "RATE_LIMITED"));
    expect([failed.status, failed.errorCode, failed.evidence.length]).toEqual(["ERROR", "RATE_LIMITED", 0]);
    const mismatch = await run(new MemoryScriptMatcher(compiled([primary("a", "kyc_block", 0.9)]), new FixedEmbedder([1, 0], "other")));
    expect([mismatch.status, mismatch.errorCode]).toEqual(["ERROR", "EMBEDDING_MODEL_MISMATCH"]);
  });
});

// ---------------------------------------------------------------- pipeline wiring

describe("analyze() with a script matcher (§6.3, §6.5 fusion set A, §6.3a.12 versions)", () => {
  const benignText = "Hi, the society meeting is moved to Sunday 6 pm in the clubhouse. Please bring your maintenance receipts.";
  const lib = [{ id: "digital_arrest-en-001", scamType: "digital_arrest", sourceTier: "PRIMARY_OFFICIAL" as const, vector: at_cos(0.99) }];

  it("SCRIPT_MATCH moves MODEL_ADJUSTED only: FLOOR and FLOOR₀ are unchanged, and the check is not required", async () => {
    clearTacticCache();
    const without = await analyze({ text: benignText }, deps());
    clearTacticCache();
    const withScripts = await analyze({ text: benignText }, deps({ scripts: matcherFor(lib, [1, 0]) }));
    const sm = withScripts.evidence.find((e) => e.code === "SCRIPT_MATCH:digital_arrest")!;
    expect(sm.verificationStatus).toBe("AI_INFERENCE");
    expect(withScripts.floor).toEqual(without.floor);
    expect(withScripts.floor0).toEqual(without.floor0);
    expect(withScripts.floor.reasons.join()).not.toContain("SCRIPT_MATCH");
    expect(withScripts.riskScore).toBeGreaterThan(without.riskScore);
    expect(withScripts.checks.find((c) => c.checkId === "script_similarity")!.required).toBe(false);
    expect(withScripts.coverage.incomplete.map((i) => i.checkId)).not.toContain("script_similarity");
  });

  it("records scriptLibraryVersion and embeddingModel in the version manifest", async () => {
    const r = await analyze({ text: benignText }, deps({ scripts: matcherFor(lib, [1, 0]) }));
    expect(r.versions.scriptLibraryVersion).toBe("scripts-0000000000000001");
    expect(r.versions.embeddingModel).toBe("fake-embed");
    expect(r.versions.checkVersions.script_similarity).toBe("script-similarity-1.1.0");
    expect(r.versions.registrySnapshotIds).not.toContain("scripts-0000000000000001");
  });

  it("without a matcher the check is ERROR (MODEL_NOT_CONFIGURED) and coverage is unaffected", async () => {
    const r = await analyze({ text: benignText }, deps());
    const c = r.checks.find((x) => x.checkId === "script_similarity")!;
    expect([c.status, c.errorCode]).toEqual(["ERROR", "MODEL_NOT_CONFIGURED"]);
    expect(r.coverage.incomplete.map((i) => i.checkId)).not.toContain("script_similarity");
    expect(r.versions.scriptLibraryVersion).toBeUndefined();
  });

  it("the report shows the match as an AI-hedged warning sign with the localised type, never as proof", async () => {
    const r = await analyze({ text: benignText }, deps({ scripts: matcherFor(lib, [1, 0]) }));
    for (const lang of ["en", "hi", "ta"] as const) {
      const rep = buildReport(r, lang);
      expect(rep.proof.map((p) => p.code)).not.toContain("SCRIPT_MATCH:digital_arrest");
      const line = rep.warningSigns.find((w) => w.code === "SCRIPT_MATCH:digital_arrest")!;
      expect(line.text).toContain(t(lang, "scamType.digital_arrest"));
      expect(line.text).not.toContain("scamType.");
      expect(line.text).not.toContain("evidence.");
    }
  });
});

// ---------------------------------------------------------------- the committed library (data/scripts)

describe("committed script library (§6.7 coverage, §6.3a.10 provenance)", () => {
  const { rows, errors, register } = loadLibrary();

  it("every row validates against the source register: no errors", () => {
    expect(errors).toEqual([]);
  });
  it("has ≥ 120 rows, ≥ 10 per §6.7 type, each type in en, hi and ta", () => {
    expect(rows.length).toBeGreaterThanOrEqual(120);
    for (const t of SCAM_TYPES) {
      const of = rows.filter((r) => r.scam_type === t);
      expect(of.length, t).toBeGreaterThanOrEqual(10);
      expect(new Set(of.map((r) => r.lang)), t).toEqual(new Set(["en", "hi", "ta"]));
    }
  });
  it("cites only library-pool sources, and no source is in both pools (§12.1a)", () => {
    const lib = new Set(register.entries.filter((s) => s.pool === "library").map((s) => s.id));
    for (const r of rows) expect(lib.has(r.source_group), r.id).toBe(true);
    const ids = register.entries.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it("never marks a source verified (only a person may)", () => {
    expect(register.entries.every((s) => s.verification_status === "unverified" && s.verified_by === null)).toBe(true);
  });
  it("contains no real-looking phone numbers or URLs (placeholders only)", () => {
    for (const r of rows) {
      expect(r.text, r.id).not.toMatch(/https?:\/\//);
      expect(r.text, r.id).not.toMatch(/(?<![X\d])[6-9]\d{9}(?!\d)/);
    }
  });
});

// ---------------------------------------------------------------- compile (embed with a content-hash cache)

describe("compileLibrary: content-hash vector cache (plan A7)", () => {
  const rows = parse([row(), row({ id: "kyc_block-en-002", text: "Another message about KYC block today." })]).rows;
  it("embeds every row once, stamps libraryVersion/model/dims/taskFormat, and keys each vector by content", async () => {
    const e = new FixedEmbedder([1, 0]);
    const lib = await compileLibrary(rows, e, new Map());
    expect(e.seen).toHaveLength(2);
    expect(lib).toMatchObject({ libraryVersion: libraryVersion(rows), embeddingModel: "fake-embed", dims: 2, taskFormat: EMBED_TASK_FORMAT });
    expect(lib.rows.map((r) => r.id)).toEqual(["kyc_block-en-001", "kyc_block-en-002"]);
    expect(lib.rows[0].key).toBe(vectorKey("fake-embed", 2, rows[0].text));
  });
  it("reuses cached vectors and embeds only new or changed texts", async () => {
    const first = await compileLibrary(rows, new FixedEmbedder([1, 0]), new Map());
    const e = new FixedEmbedder([0, 1]);
    const changed = [rows[0], { ...rows[1], text: rows[1].text + " Now." }];
    const second = await compileLibrary(changed, e, cacheFrom(first));
    expect(e.seen).toEqual([changed[1].text]);
    expect(second.rows[0].vector).toBe(first.rows[0].vector);
    expect(second.rows[1].vector).not.toBe(first.rows[1].vector);
  });
  it("a cache built with another model is not reused", async () => {
    const first = await compileLibrary(rows, new FixedEmbedder([1, 0], "model-a"), new Map());
    const e = new FixedEmbedder([1, 0], "model-b");
    await compileLibrary(rows, e, cacheFrom(first));
    expect(e.seen).toHaveLength(2);
  });
});

describe("data/scripts/compiled.json is in step with the library", () => {
  const { rows } = loadLibrary();
  it("has the current libraryVersion, every row with its content key, unit vectors of the stated dims", () => {
    const lib = COMPILED_LIBRARY as CompiledLibraryFile;
    expect(lib.libraryVersion, "run npm run scripts:embed").toBe(libraryVersion(rows));
    expect(lib.taskFormat).toBe(EMBED_TASK_FORMAT);
    expect(lib.rows.map((r) => r.id).sort()).toEqual(rows.map((r) => r.id).sort());
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const r of lib.rows) {
      const src = byId.get(r.id)!;
      expect(r.key, r.id).toBe(vectorKey(lib.embeddingModel, lib.dims, src.text));
      expect([r.scam_type, r.source_tier]).toEqual([src.scam_type, src.source_tier]);
      const v = decodeVector(r.vector);
      expect(v.length).toBe(lib.dims);
      expect(Math.hypot(...v)).toBeCloseTo(1, 3);
    }
  });
});
