// Script matchers (§6.3 "Scam-script similarity": embed the normalised text, top-5 by cosine).
//
// Two implementations behind one interface:
// - MemoryScriptMatcher: cosine over the committed, compiled library (data/scripts/compiled.json, written by
//   scripts/embed-scripts.mts). Used by the eval and by the server by default: ~150 rows, no database needed.
// - SupabaseScriptMatcher: the match_scripts RPC of migration 0006 (pgvector HNSW, cosine). Used when
//   SCRIPT_MATCHER=supabase, after the migration is applied and the rows seeded (owner go-ahead).
// Both refuse to compare vectors from different embedding models (EMBEDDING_MODEL_MISMATCH, an unusable failure).

import { EMBED_TASK_FORMAT, EmbedError, type Embedder } from "../llm/embed";
import type { ScriptTier } from "./library";

export const TOP_K = 5;

export class MatcherError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export interface ScriptMatch {
  id: string;
  scamType: string;
  sourceTier: ScriptTier;
  similarity: number;
}

export interface ScriptMatcher {
  readonly libraryVersion: string;
  readonly embeddingModel: string;
  /** Top-5 matches for already-redacted, normalised text, highest similarity first. */
  match(text: string): Promise<ScriptMatch[]>;
}

export interface CompiledRow {
  id: string;
  scam_type: string;
  lang: string;
  source_tier: ScriptTier;
  /** base64 of a little-endian Float32Array, unit length. */
  vector: string;
}

export interface CompiledLibrary {
  libraryVersion: string;
  embeddingModel: string;
  dims: number;
  taskFormat: string;
  rows: CompiledRow[];
}

export function encodeVector(v: ArrayLike<number>): string {
  const f = Float32Array.from(v as ArrayLike<number>);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength).toString("base64");
}

export function decodeVector(b64: string): Float32Array {
  const buf = Buffer.from(b64, "base64");
  if (buf.byteLength % 4 !== 0) throw new MatcherError("SCHEMA_INVALID");
  const out = new Float32Array(buf.byteLength / 4);
  for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
  return out;
}

function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

async function embedOne(embedder: Embedder, text: string): Promise<Float32Array> {
  try {
    const [v] = await embedder.embed([text]);
    return v;
  } catch (e) {
    throw new MatcherError(e instanceof EmbedError ? e.code : "TRANSPORT_ERROR");
  }
}

export class MemoryScriptMatcher implements ScriptMatcher {
  readonly libraryVersion: string;
  readonly embeddingModel: string;
  private readonly rows: { id: string; scamType: string; sourceTier: ScriptTier; v: Float32Array }[];
  private readonly embedder: Embedder;
  private readonly dims: number;
  private readonly taskFormat: string;

  constructor(lib: CompiledLibrary, embedder: Embedder) {
    this.libraryVersion = lib.libraryVersion;
    this.embeddingModel = lib.embeddingModel;
    this.dims = lib.dims;
    this.taskFormat = lib.taskFormat;
    this.embedder = embedder;
    this.rows = lib.rows.map((r) => ({ id: r.id, scamType: r.scam_type, sourceTier: r.source_tier, v: decodeVector(r.vector) }));
    if (this.rows.some((r) => r.v.length !== lib.dims)) throw new MatcherError("SCHEMA_INVALID");
  }

  async match(text: string): Promise<ScriptMatch[]> {
    if (this.embedder.model !== this.embeddingModel || this.embedder.dims !== this.dims || this.taskFormat !== EMBED_TASK_FORMAT) {
      throw new MatcherError("EMBEDDING_MODEL_MISMATCH");
    }
    const q = await embedOne(this.embedder, text);
    return this.rows
      .map((r) => ({ id: r.id, scamType: r.scamType, sourceTier: r.sourceTier, similarity: dot(q, r.v) }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, TOP_K);
  }
}

/** The subset of a Supabase client the RPC matcher needs. */
export interface RpcClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string } | null }>;
}

const TIERS = new Set<string>(["PRIMARY_OFFICIAL", "SECONDARY_REPORTING", "SYNTHETIC"]);

export class SupabaseScriptMatcher implements ScriptMatcher {
  readonly libraryVersion: string;
  readonly embeddingModel: string;
  private readonly client: RpcClient;
  private readonly embedder: Embedder;

  constructor(client: RpcClient, embedder: Embedder, expected: { libraryVersion: string; embeddingModel: string }) {
    this.client = client;
    this.embedder = embedder;
    this.libraryVersion = expected.libraryVersion;
    this.embeddingModel = expected.embeddingModel;
  }

  async match(text: string): Promise<ScriptMatch[]> {
    if (this.embedder.model !== this.embeddingModel) throw new MatcherError("EMBEDDING_MODEL_MISMATCH");
    const q = await embedOne(this.embedder, text);
    const { data, error } = await this.client.rpc("match_scripts", { query_embedding: `[${Array.from(q).join(",")}]`, match_count: TOP_K });
    if (error) throw new MatcherError("TRANSPORT_ERROR");
    if (!Array.isArray(data)) throw new MatcherError("SCHEMA_INVALID");
    return data.map((r) => {
      const row = r as Record<string, unknown>;
      if (typeof row.id !== "string" || typeof row.scam_type !== "string" || typeof row.similarity !== "number" || !TIERS.has(String(row.source_tier))) {
        throw new MatcherError("SCHEMA_INVALID");
      }
      // Rows from another library build or embedding model must not be compared with this query.
      if (row.library_version !== this.libraryVersion || row.embedding_model !== this.embeddingModel) throw new MatcherError("EMBEDDING_MODEL_MISMATCH");
      return { id: row.id, scamType: row.scam_type, sourceTier: row.source_tier as ScriptTier, similarity: row.similarity };
    });
  }
}
