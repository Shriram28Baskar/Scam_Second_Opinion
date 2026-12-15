// §12.1a item 4: the eval has its own LLM-response cache namespace, keyed by prompt and model; plus a
// concurrency limit and 429 backoff (plan A7: the free tier is for synthetic and eval data only, B4).
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CachingEmbedder, CachingProvider, CachingSttEngine } from "../lib/eval/cache";
import { SttError, type AudioMime, type SttEngine } from "../lib/voice/stt";
import { LlmError, type LlmProvider, type LlmRequest } from "../lib/llm/provider";

class FakeProvider implements LlmProvider {
  name = "fake";
  modelId: string;
  calls = 0;
  active = 0;
  maxActive = 0;
  fail: string[];
  constructor(modelId = "m1", fail: string[] = []) {
    this.modelId = modelId;
    this.fail = fail;
  }
  async generateJson(req: LlmRequest) {
    this.calls++;
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    await new Promise((r) => setTimeout(r, 5));
    this.active--;
    const f = this.fail.shift();
    if (f) throw new LlmError(f);
    return { text: JSON.stringify({ echo: req.input }), provider: this.name, modelId: this.modelId };
  }
}
const req = (input: string): LlmRequest => ({ system: "sys-v1", input, jsonSchema: {} });
const dir = () => mkdtempSync(join(tmpdir(), "evalcache-"));
const noSleep = { sleep: async () => {} };

describe("eval LLM cache", () => {
  it("a second identical call is served from disk; a different prompt, model or namespace misses", async () => {
    const d = dir();
    const p = new FakeProvider();
    const c = new CachingProvider(p, { dir: d, namespace: "eval-v1", ...noSleep });
    await c.generateJson(req("a"));
    await c.generateJson(req("a"));
    expect(p.calls).toBe(1);
    expect(c.stats).toMatchObject({ hits: 1, misses: 1 });
    await c.generateJson({ ...req("a"), system: "sys-v2" });
    expect(p.calls).toBe(2);
    await new CachingProvider(new FakeProvider("m2"), { dir: d, namespace: "eval-v1", ...noSleep }).generateJson(req("a"));
    const other = new FakeProvider();
    await new CachingProvider(other, { dir: d, namespace: "eval-v2", ...noSleep }).generateJson(req("a"));
    expect(other.calls).toBe(1);
    expect(readdirSync(d)).toEqual(expect.arrayContaining(["eval-v1", "eval-v2"]));
  });
  it("retries RATE_LIMITED with backoff and counts the wait; other errors are not cached or retried", async () => {
    const waits: number[] = [];
    const p = new FakeProvider("m1", ["RATE_LIMITED", "RATE_LIMITED"]);
    const c = new CachingProvider(p, { dir: dir(), namespace: "n", sleep: async (ms) => void waits.push(ms) });
    await c.generateJson(req("x"));
    expect(waits).toEqual([10_000, 20_000]);
    expect(c.stats.backoffMs).toBe(30_000);
    const bad = new FakeProvider("m1", ["HTTP_500"]);
    const cb = new CachingProvider(bad, { dir: dir(), namespace: "n", ...noSleep });
    await expect(cb.generateJson(req("y"))).rejects.toMatchObject({ code: "HTTP_500" });
    await cb.generateJson(req("y"));
    expect(bad.calls).toBe(2);
  });
  it("a provider still rate-limited after its retries is marked exhausted: later calls fail fast with QUOTA_EXHAUSTED, no waiting", async () => {
    const waits: number[] = [];
    const p = new FakeProvider("m1", Array(10).fill("RATE_LIMITED"));
    const c = new CachingProvider(p, { dir: dir(), namespace: "n", maxRetries: 2, sleep: async (ms) => void waits.push(ms) });
    await expect(c.generateJson(req("x"))).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(p.calls).toBe(3);
    await expect(c.generateJson(req("y"))).rejects.toMatchObject({ code: "QUOTA_EXHAUSTED" });
    expect(p.calls).toBe(3);
    expect(waits).toHaveLength(2);
    expect(c.exhausted).toBe(true);
    expect(c.errorCodes).toMatchObject({ RATE_LIMITED: 1, QUOTA_EXHAUSTED: 1 });
  });
  it("never runs more than `concurrency` calls at once", async () => {
    const p = new FakeProvider();
    const c = new CachingProvider(p, { dir: dir(), namespace: "n", concurrency: 2, ...noSleep });
    await Promise.all(["1", "2", "3", "4", "5"].map((i) => c.generateJson(req(i))));
    expect(p.maxActive).toBeLessThanOrEqual(2);
  });
});

describe("eval embedding cache", () => {
  it("embeds only texts it has not seen for this model", async () => {
    const seen: string[][] = [];
    const inner = { model: "e1", dims: 2, embed: async (t: string[]) => (seen.push(t), t.map(() => new Float32Array([1, 0]))) };
    const d = dir();
    const e = new CachingEmbedder(inner, { dir: d, namespace: "eval-v1" });
    await e.embed(["a", "b"]);
    const out = await new CachingEmbedder(inner, { dir: d, namespace: "eval-v1" }).embed(["b", "c"]);
    expect(seen).toEqual([["a", "b"], ["c"]]);
    expect(Array.from(out[0])).toEqual([1, 0]);
  });
  it("the cache file is keyed by model, dims and the task format (a new prompt format never reuses old vectors)", async () => {
    const { EMBED_TASK_FORMAT } = await import("../lib/llm/embed");
    const d = dir();
    const inner = { model: "e1", dims: 2, embed: async (t: string[]) => t.map(() => new Float32Array([1, 0])) };
    const e = new CachingEmbedder(inner, { dir: d, namespace: "n" });
    expect(e.file).toContain(createHash("sha256").update(JSON.stringify(["e1", 2, EMBED_TASK_FORMAT])).digest("hex").slice(0, 16));
  });
});

describe("eval STT cache", () => {
  const audio = (n: number) => new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0, n]);
  class FakeStt implements SttEngine {
    readonly name = "sarvam" as const;
    readonly modelId: string;
    readonly maxSeconds = 30;
    calls = 0;
    fail: string[];
    constructor(modelId = "stt-1", fail: string[] = []) {
      this.modelId = modelId;
      this.fail = fail;
    }
    accepts(mime: AudioMime) {
      return mime === "audio/mpeg";
    }
    async transcribe(b: Uint8Array) {
      this.calls++;
      const f = this.fail.shift();
      if (f) throw new SttError(f);
      return { text: `heard ${b[11]}`, languageCode: "en-IN" };
    }
  }
  it("caches transcripts by engine, model and audio bytes; keeps the engine's routing limits", async () => {
    const d = dir();
    const s = new FakeStt();
    const c = new CachingSttEngine(s, { dir: d, namespace: "eval-v1" });
    expect(c.name).toBe("sarvam");
    expect(c.maxSeconds).toBe(30);
    expect(c.accepts("audio/ogg")).toBe(false);
    expect(await c.transcribe(audio(1), "audio/mpeg")).toEqual({ text: "heard 1", languageCode: "en-IN" });
    expect(await c.transcribe(audio(1), "audio/mpeg")).toEqual({ text: "heard 1", languageCode: "en-IN" });
    expect(s.calls).toBe(1);
    await c.transcribe(audio(2), "audio/mpeg");
    expect(s.calls).toBe(2);
    await new CachingSttEngine(new FakeStt("stt-2"), { dir: d, namespace: "eval-v1" }).transcribe(audio(1), "audio/mpeg");
    expect(c.stats).toEqual({ hits: 1, misses: 2 });
  });
  it("never caches a failure: the error is thrown and the next call retries", async () => {
    const s = new FakeStt("stt-1", ["RATE_LIMITED"]);
    const c = new CachingSttEngine(s, { dir: dir(), namespace: "eval-v1" });
    await expect(c.transcribe(audio(1), "audio/mpeg")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(await c.transcribe(audio(1), "audio/mpeg")).toMatchObject({ text: "heard 1" });
    expect(s.calls).toBe(2);
  });
});
