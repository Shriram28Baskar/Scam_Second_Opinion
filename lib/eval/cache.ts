// Eval-only caches (spec §12.1a item 4): LLM responses and embeddings on disk under eval/.cache/<namespace>/,
// keyed by everything that changes the answer (provider, model, system prompt, input, schema, image). The eval
// never reads the dev/prod in-process tactic cache. Also a concurrency cap and 429 backoff (plan A7).
// Plain fields only (Node type stripping: no parameter properties).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EMBED_TASK_FORMAT, type Embedder } from "../llm/embed";
import { LlmError, type LlmProvider, type LlmRequest, type LlmResponse } from "../llm/provider";
import { decodeVector, encodeVector } from "../scripts/matcher";
import type { AudioMime, SttEngine } from "../voice/stt";

const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

export interface CacheOptions {
  dir: string;
  namespace: string;
  concurrency?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

class Semaphore {
  free: number;
  queue: (() => void)[] = [];
  constructor(n: number) {
    this.free = n;
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((r) => this.queue.push(r));
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.free++;
    }
  }
}

export class CachingProvider implements LlmProvider {
  readonly name: string;
  readonly modelId: string;
  inner: LlmProvider;
  dir: string;
  maxRetries: number;
  sleep: (ms: number) => Promise<void>;
  gate: Semaphore;
  stats = { hits: 0, misses: 0, backoffMs: 0, errors: 0 };
  errorCodes: Record<string, number> = {};
  /** Set once a call is still rate-limited after all retries (e.g. a free-tier daily quota): fail fast after. */
  exhausted = false;

  constructor(inner: LlmProvider, o: CacheOptions) {
    this.inner = inner;
    this.name = inner.name;
    this.modelId = inner.modelId;
    this.dir = join(o.dir, o.namespace, "llm");
    this.maxRetries = o.maxRetries ?? 6;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.gate = new Semaphore(o.concurrency ?? 2);
    mkdirSync(this.dir, { recursive: true });
  }

  async generateJson(req: LlmRequest): Promise<LlmResponse> {
    const image = req.image ? createHash("sha256").update(req.image.base64).digest("hex") : null;
    const file = join(this.dir, sha([this.inner.name, this.inner.modelId, req.system, req.input, req.jsonSchema, image]) + ".json");
    if (existsSync(file)) {
      this.stats.hits++;
      return JSON.parse(readFileSync(file, "utf8")) as LlmResponse;
    }
    this.stats.misses++;
    if (this.exhausted) {
      this.stats.errors++;
      this.errorCodes.QUOTA_EXHAUSTED = (this.errorCodes.QUOTA_EXHAUSTED ?? 0) + 1;
      throw new LlmError("QUOTA_EXHAUSTED");
    }
    const res = await this.gate.run(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.inner.generateJson(req);
        } catch (e) {
          if (!(e instanceof LlmError) || e.code !== "RATE_LIMITED" || attempt >= this.maxRetries) {
            this.stats.errors++;
            const code = e instanceof LlmError ? e.code : "UNKNOWN";
            if (code === "RATE_LIMITED") this.exhausted = true;
            this.errorCodes[code] = (this.errorCodes[code] ?? 0) + 1;
            throw e;
          }
          const wait = 10_000 * 2 ** attempt;
          this.stats.backoffMs += wait;
          await this.sleep(wait);
        }
      }
    });
    writeFileSync(file, JSON.stringify(res));
    return res;
  }
}

export class CachingEmbedder implements Embedder {
  readonly model: string;
  readonly dims: number;
  inner: Embedder;
  file: string;
  map: Map<string, string>;
  stats = { hits: 0, misses: 0 };

  constructor(inner: Embedder, o: Pick<CacheOptions, "dir" | "namespace">) {
    this.inner = inner;
    this.model = inner.model;
    this.dims = inner.dims;
    const d = join(o.dir, o.namespace, "embed");
    mkdirSync(d, { recursive: true });
    this.file = join(d, sha([inner.model, inner.dims, EMBED_TASK_FORMAT]).slice(0, 16) + ".json");
    this.map = new Map(existsSync(this.file) ? (Object.entries(JSON.parse(readFileSync(this.file, "utf8"))) as [string, string][]) : []);
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    const keys = texts.map((t) => sha(t));
    const missing = [...new Set(texts.filter((_, i) => !this.map.has(keys[i])))];
    this.stats.hits += texts.length - missing.length;
    this.stats.misses += missing.length;
    if (missing.length) {
      const vecs = await this.inner.embed(missing);
      missing.forEach((t, i) => this.map.set(sha(t), encodeVector(vecs[i])));
      writeFileSync(this.file, JSON.stringify(Object.fromEntries(this.map)));
    }
    return keys.map((k) => decodeVector(this.map.get(k)!));
  }
}

/**
 * Voice-note transcripts on disk (eval only), keyed by engine, model and the audio bytes. A failure is never
 * cached: the error is thrown and the next run retries. Routing limits (accepts, maxSeconds) pass through, so
 * transcribeAudio routes exactly as it would with the bare engine.
 */
export class CachingSttEngine implements SttEngine {
  readonly name: SttEngine["name"];
  readonly modelId: string;
  readonly maxSeconds?: number;
  inner: SttEngine;
  dir: string;
  stats = { hits: 0, misses: 0 };

  constructor(inner: SttEngine, o: Pick<CacheOptions, "dir" | "namespace">) {
    this.inner = inner;
    this.name = inner.name;
    this.modelId = inner.modelId;
    this.maxSeconds = inner.maxSeconds;
    this.dir = join(o.dir, o.namespace, "stt");
    mkdirSync(this.dir, { recursive: true });
  }

  accepts(mime: AudioMime): boolean {
    return this.inner.accepts(mime);
  }

  async transcribe(bytes: Uint8Array, mime: AudioMime): Promise<{ text: string; languageCode?: string }> {
    const audio = createHash("sha256").update(bytes).digest("hex");
    const file = join(this.dir, sha([this.inner.name, this.inner.modelId, mime, audio]) + ".json");
    if (existsSync(file)) {
      this.stats.hits++;
      return JSON.parse(readFileSync(file, "utf8")) as { text: string; languageCode?: string };
    }
    this.stats.misses++;
    const out = await this.inner.transcribe(bytes, mime);
    writeFileSync(file, JSON.stringify({ text: out.text, ...(out.languageCode ? { languageCode: out.languageCode } : {}) }));
    return out;
  }
}
