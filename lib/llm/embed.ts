// Gemini text embeddings over REST (no SDK dependency), for the scam-script library (§6.3).
//
// Sources, read 2026-12-11:
// - https://aistudio.google.com/docs/embeddings.md: POST /v1beta/models/{model}:batchEmbedContents with
//   x-goog-api-key; body {requests:[{model:"models/{model}", content:{parts:[{text}]}, outputDimensionality}]};
//   default 3072 dims, supported 128–3072, recommended 768/1536/3072; gemini-embedding-2 rejects task_type and
//   takes a text prefix instead (symmetric: "task: sentence similarity | query: {content}"); gemini-embedding-001
//   takes taskType (SEMANTIC_SIMILARITY) and its truncated vectors must be normalised by the client.
// - https://aistudio.google.com/docs/models/gemini-embedding-2.md and …/gemini-embedding-001.md (input limits
//   8,192 / 2,048 tokens; free tier "used to improve our products": synthetic/eval data only, plan B4).
// - Live synthetic probe 2026-12-11 (not in the docs): response {embeddings:[{values}]}; "at most 100 requests can
//   be in one batch" (400 above that); free-tier 429 on a 100-item batch; gemini-embedding-2 returned unit-norm
//   768-d vectors, gemini-embedding-001 did not (norm ≈ 0.59).
//
// The model id comes from env (GEMINI_EMBED_MODEL), never from code.

export const EMBED_ENDPOINT_BASE = "https://generativelanguage.googleapis.com/v1beta/models/";
/** Version of the task formatting below; part of the vector cache key. */
export const EMBED_TASK_FORMAT = "sentence-similarity-v1";
export const DEFAULT_EMBED_DIMS = 768;
/** We send at most this many texts per request (the API's cap is 100). */
export const EMBED_BATCH = 50;
const TIMEOUT_MS = 5_000;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class EmbedError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export interface Embedder {
  readonly model: string;
  readonly dims: number;
  embed(texts: string[]): Promise<Float32Array[]>;
}

/** The per-text request part for this model: a task prefix (gemini-embedding-2) or taskType (-001). */
export function embedRequestFor(model: string, text: string): { content: { parts: { text: string }[] }; taskType?: string } {
  if (model.startsWith("gemini-embedding-001")) return { content: { parts: [{ text }] }, taskType: "SEMANTIC_SIMILARITY" };
  return { content: { parts: [{ text: `task: sentence similarity | query: ${text}` }] } };
}

function retryDelayMs(body: unknown): number | null {
  const details = (body as { error?: { details?: unknown[] } })?.error?.details;
  if (!Array.isArray(details)) return null;
  for (const d of details) {
    const delay = (d as { retryDelay?: unknown })?.retryDelay;
    if (typeof delay === "string" && /^\d+(\.\d+)?s$/.test(delay)) return Math.ceil(parseFloat(delay) * 1000);
  }
  return null;
}

function normalise(values: number[], dims: number): Float32Array {
  if (values.length !== dims || values.some((x) => typeof x !== "number" || !Number.isFinite(x))) throw new EmbedError("SCHEMA_INVALID");
  const n = Math.hypot(...values);
  if (!(n > 0)) throw new EmbedError("SCHEMA_INVALID");
  return Float32Array.from(values, (x) => x / n);
}

export interface GeminiEmbedderOptions {
  apiKey: string;
  model: string;
  dims?: number;
  fetchImpl?: FetchLike;
  /** 429 retries. 0 at request time (latency); the seed and eval scripts pass more. */
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class GeminiEmbedder implements Embedder {
  readonly model: string;
  readonly dims: number;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(o: GeminiEmbedderOptions) {
    this.apiKey = o.apiKey;
    this.model = o.model;
    this.dims = o.dims ?? DEFAULT_EMBED_DIMS;
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.maxRetries = o.maxRetries ?? 0;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH) out.push(...(await this.batch(texts.slice(i, i + EMBED_BATCH))));
    return out;
  }

  private async batch(texts: string[]): Promise<Float32Array[]> {
    const body = JSON.stringify({
      requests: texts.map((t) => ({ model: `models/${this.model}`, ...embedRequestFor(this.model, t), outputDimensionality: this.dims })),
    });
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(`${EMBED_ENDPOINT_BASE}${this.model}:batchEmbedContents`, {
          method: "POST",
          headers: { "x-goog-api-key": this.apiKey, "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (e) {
        throw new EmbedError(e instanceof Error && e.name === "TimeoutError" ? "TIMEOUT" : "TRANSPORT_ERROR");
      }
      if (res.status === 429) {
        if (attempt >= this.maxRetries) throw new EmbedError("RATE_LIMITED");
        let delay: number | null;
        try {
          delay = retryDelayMs(await res.json());
        } catch {
          delay = null; // a 429 without a JSON body: use exponential backoff instead
        }
        await this.sleep(delay ?? 2_000 * 2 ** attempt);
        continue;
      }
      if (!res.ok) throw new EmbedError(`HTTP_${res.status}`);
      let parsed: unknown;
      try {
        parsed = await res.json();
      } catch {
        throw new EmbedError("SCHEMA_INVALID");
      }
      const embeddings = (parsed as { embeddings?: unknown })?.embeddings;
      if (!Array.isArray(embeddings) || embeddings.length !== texts.length) throw new EmbedError("SCHEMA_INVALID");
      return embeddings.map((e) => {
        const values = (e as { values?: unknown })?.values;
        if (!Array.isArray(values)) throw new EmbedError("SCHEMA_INVALID");
        return normalise(values as number[], this.dims);
      });
    }
  }
}
