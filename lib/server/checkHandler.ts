// Framework-free handlers for POST /api/check and POST /api/check/confirm so they can be
// unit-tested with a plain Request. Validates input, rate-limits, runs the pipeline and returns a
// redacted report. Never returns scores, weights or raw upstream errors.

import { createHash } from "node:crypto";
import { z } from "zod";
import type { LlmProvider } from "../llm/provider";
import { MAX_IMAGE_BYTES, transcribeImage } from "../llm/vision";
import { analyze, MAX_CORRECTIONS, type AnalyzeDeps, type AnalyzeInput } from "../pipeline";
import { inputRef } from "../pipeline/checks/common";
import { MAX_INPUT_CHARS } from "../pipeline/normalize";
import { buildReport } from "../pipeline/respond";
import type { AnalysisResult } from "../pipeline/types";
import { MAX_TOKEN_CHARS, sealCheckToken } from "../security/checkToken";
import { readStreamCapped } from "../security/readCapped";
import { redact } from "../security/redact";
import { resolveConfirmation } from "./confirmFlow";
import { memoryRateLimiter, type RateLimiter } from "./rateLimit";
import type { CheckRecorder } from "./checkRecords";

const MAX_BODY_BYTES = 64 * 1024;
const LANGS = ["en", "hi", "ta"] as const;
type Lang = (typeof LANGS)[number];

export const CheckRequest = z.object({
  text: z.string().trim().min(1, "empty").max(MAX_INPUT_CHARS, "too_long"),
  language: z.enum(LANGS).optional(),
});

export const ConfirmRequest = z.object({
  token: z.string().min(1).max(MAX_TOKEN_CHARS),
  answer: z.enum(["yes", "no", "skip"]),
  /** Values typed after "No" (§6.3a.4). */
  corrections: z.array(z.string().trim().min(1).max(200)).max(MAX_CORRECTIONS).optional(),
});

export interface CheckOptions {
  /** Vision-capable providers; screenshots are refused when empty. */
  visionProviders?: LlmProvider[];
  /** Confirm-question support (§6.3a.4). Absent → never ask; reply with the unconfirmed verdict. */
  confirm?: { key: Buffer; ttlSeconds: number };
  /** Durable limiter (G1); defaults to the per-instance limiter. */
  rateLimiter?: RateLimiter;
  /** Stored check records (G2); absent → nothing is stored. */
  recorder?: CheckRecorder;
}

/** Web checks have no user and no case; recording is bounded and never changes the reply. */
async function recordWeb(opts: CheckOptions, result: AnalysisResult, text: string, started: number, channelMessageId?: string): Promise<void> {
  await opts.recorder?.record(result, { channel: null, userKey: null, channelMessageId, inputType: "web", lang: result.language, rawText: text, latencyMs: Date.now() - started });
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export type ProxyTrust = "vercel" | "proxy" | "none";

const defaultProxyTrust = (): ProxyTrust => (process.env.VERCEL === "1" ? "vercel" : process.env.TRUST_PROXY_HEADERS === "1" ? "proxy" : "none");

/**
 * Rate-limit identity. Forwarding headers are client-controlled unless a trusted proxy sets them.
 * - "vercel": Vercel overwrites x-forwarded-for ("does not forward external IPs to prevent IP
 *   spoofing", vercel.com/docs/headers/request-headers), so its single value is the client.
 * - "proxy" (TRUST_PROXY_HEADERS=1): a generic reverse proxy APPENDS the client IP, so only the
 *   right-most entry is trustworthy; anything to its left was sent by the client.
 * - "none": all clients share one bucket.
 */
export function clientKey(req: Request, trust: ProxyTrust = defaultProxyTrust()): string {
  if (trust === "none") return "untrusted-client";
  const header = trust === "vercel" ? (req.headers.get("x-vercel-forwarded-for") ?? req.headers.get("x-forwarded-for")) : req.headers.get("x-forwarded-for");
  const parts = (header ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  const ip = trust === "vercel" ? parts[0] : parts.at(-1);
  return ip || (trust === "vercel" ? req.headers.get("x-real-ip")?.trim() : undefined) || "unknown";
}

/** Read a request body as bytes, refusing more than maxBytes without buffering it first. */
export async function readBodyBytesCapped(req: Request, maxBytes: number): Promise<{ ok: true; bytes: Uint8Array } | { ok: false }> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false };
  const bytes = await readStreamCapped(req.body, maxBytes);
  return bytes ? { ok: true, bytes } : { ok: false };
}

/** Read a request body as UTF-8 text with the same cap. */
export async function readBodyCapped(req: Request, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false }> {
  const r = await readBodyBytesCapped(req, maxBytes);
  return r.ok ? { ok: true, text: new TextDecoder().decode(r.bytes) } : { ok: false };
}

/** Public, explainable view of the checks ("Tell me more"). No weights, no scores. */
export function publicChecks(r: AnalysisResult) {
  return r.checks.map((c) => ({
    checkId: c.checkId,
    status: c.status,
    required: c.required,
    errorCode: c.errorCode,
    input: { kind: c.input.kind, value: c.input.kind === "text" ? undefined : redact(c.input.value), origin: c.input.origin },
    source: c.source ? { name: c.source.name, tier: c.source.tier, freshness: c.source.freshness, validationPassed: c.source.validation.passed, failures: c.source.validation.failures, asOf: c.source.asOf } : undefined,
  }));
}

async function runAnalyze(input: AnalyzeInput, deps: AnalyzeDeps): Promise<AnalysisResult | Response> {
  try {
    return await analyze(input, deps);
  } catch (e) {
    // Structured, content-free error event. The check never "passes" on failure.
    console.error(JSON.stringify({ event: "check_failed", error: e instanceof Error ? e.name : "unknown" }));
    return json({ error: "analysis_failed" }, 500);
  }
}

function verdictResponse(result: AnalysisResult, input: "text" | "image" | "confirm", language: Lang | undefined, started: number, extra: Record<string, unknown> = {}): Response {
  const report = buildReport(result, language ?? result.language);
  console.log(
    JSON.stringify({
      event: "verdict",
      input,
      verdict: result.verdict,
      floor: result.floor.verdict,
      emergency: result.emergency,
      coverageComplete: result.coverage.complete,
      evidenceCodes: result.evidence.map((e) => e.code),
      confirmAsked: !!extra.confirm,
      llm: result.llm?.status,
      ms: Date.now() - started,
    }),
  );
  return json({
    report,
    verdict: result.verdict,
    floorVerdict: result.floor.verdict,
    emergency: result.emergency,
    coverage: { complete: result.coverage.complete, incomplete: result.coverage.incomplete.map((i) => ({ checkId: i.checkId, reason: i.reason })) },
    checks: publicChecks(result),
    versions: { pipeline: result.versions.pipelineVersion, fusion: result.versions.fusionVersion, prompt: result.versions.promptVersion, extractor: result.versions.extractorVersion },
    ...extra,
    ms: Date.now() - started,
  });
}

function parseLanguage(v: FormDataEntryValue | null): { ok: true; lang: Lang | undefined } | { ok: false } {
  if (v === null || v === "") return { ok: true, lang: undefined };
  return typeof v === "string" && (LANGS as readonly string[]).includes(v) ? { ok: true, lang: v as Lang } : { ok: false };
}

/** Screenshot path: transcribe → analyze with origin "ocr" → at most one confirm question. The image is never stored. */
async function handleImage(req: Request, deps: AnalyzeDeps, opts: CheckOptions, started: number): Promise<Response> {
  const read = await readBodyBytesCapped(req, MAX_IMAGE_BYTES + 64 * 1024);
  if (!read.ok) return json({ error: "payload_too_large" }, 413);
  let form: FormData;
  try {
    form = await new Response(read.bytes as BodyInit, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
  } catch {
    return json({ error: "invalid_form" }, 400);
  }
  const lang = parseLanguage(form.get("language"));
  if (!lang.ok) return json({ error: "invalid_request", issues: ["language:invalid"] }, 400);
  const file = form.get("image");
  if (!(file instanceof Blob)) return json({ error: "invalid_request", issues: ["image:missing"] }, 400);

  const vision = await transcribeImage(new Uint8Array(await file.arrayBuffer()), file.type || undefined, opts.visionProviders ?? []);
  if (!vision.ok) {
    console.log(JSON.stringify({ event: "image_unreadable", code: vision.code }));
    const status = vision.code === "IMAGE_TOO_LARGE" ? 413 : vision.code === "MODEL_NOT_CONFIGURED" ? 503 : 422;
    return json({ error: "image_unreadable", code: vision.code }, status);
  }
  const result = await runAnalyze({ text: vision.text, origin: "ocr", language: lang.lang }, deps);
  if (result instanceof Response) return result;

  const pending = result.pendingConfirmation ?? [];
  let confirm: Record<string, unknown> | undefined;
  let confirmUnavailable = pending.length > 0 && !opts.confirm;
  if (pending.length && opts.confirm) {
    try {
      const token = sealCheckToken({ text: vision.text, lang: lang.lang, pending: pending.map(inputRef) }, opts.confirm.key, opts.confirm.ttlSeconds);
      confirm = { token, values: pending.map((i) => ({ kind: i.kind, value: redact(i.value) })), expiresInSeconds: opts.confirm.ttlSeconds };
    } catch (e) {
      // Values too long or too many to carry: reply with the unconfirmed (capped) verdict instead.
      console.log(JSON.stringify({ event: "confirm_not_asked", reason: e instanceof Error ? e.name : "unknown" }));
      confirmUnavailable = true;
    }
  }
  // One record per screenshot: when a question is asked, the answer records the final verdict.
  if (!confirm) await recordWeb(opts, result, vision.text, started);
  // What we read, shown back to the user (redacted): the honesty feature, never a verdict input.
  return verdictResponse(result, "image", lang.lang, started, {
    readText: redact(vision.text).slice(0, 1000),
    confirm,
    confirmUnavailable,
  });
}

export async function handleCheck(req: Request, deps: AnalyzeDeps, limitPerHour: number, opts: CheckOptions = {}): Promise<Response> {
  const started = Date.now();
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  const isImage = ct.startsWith("multipart/form-data");
  if (!isImage && !ct.includes("application/json")) return json({ error: "unsupported_media_type" }, 415);
  const limited = await (opts.rateLimiter ?? memoryRateLimiter)(clientKey(req), limitPerHour);
  if (!limited.allowed) return json({ error: "rate_limited" }, 429, { "retry-after": String(limited.retryAfterSec) });
  if (isImage) return handleImage(req, deps, opts, started);

  const read = await readBodyCapped(req, MAX_BODY_BYTES);
  if (!read.ok) return json({ error: "payload_too_large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const parsed = CheckRequest.safeParse(body);
  if (!parsed.success) return json({ error: "invalid_request", issues: parsed.error.issues.map((i) => `${i.path.join(".")}:${i.message}`) }, 400);
  const result = await runAnalyze({ text: parsed.data.text, language: parsed.data.language }, deps);
  if (result instanceof Response) return result;
  await recordWeb(opts, result, parsed.data.text, started);
  return verdictResponse(result, "text", parsed.data.language, started);
}

/** POST /api/check/confirm: re-run fusion with the user's answer (§6.3a.4). Nothing is stored server-side. */
export async function handleConfirm(req: Request, deps: AnalyzeDeps, limitPerHour: number, opts: CheckOptions = {}): Promise<Response> {
  const started = Date.now();
  if (!(req.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) return json({ error: "unsupported_media_type" }, 415);
  if (!opts.confirm) return json({ error: "confirm_unavailable" }, 503);
  const limited = await (opts.rateLimiter ?? memoryRateLimiter)(clientKey(req), limitPerHour);
  if (!limited.allowed) return json({ error: "rate_limited" }, 429, { "retry-after": String(limited.retryAfterSec) });
  const read = await readBodyCapped(req, MAX_BODY_BYTES);
  if (!read.ok) return json({ error: "payload_too_large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const parsed = ConfirmRequest.safeParse(body);
  if (!parsed.success) return json({ error: "invalid_request", issues: parsed.error.issues.map((i) => `${i.path.join(".")}:${i.message}`) }, 400);
  if (parsed.data.answer !== "no" && parsed.data.corrections?.length) return json({ error: "invalid_request", issues: ["corrections:only_with_no"] }, 400);

  let outcome;
  try {
    outcome = await resolveConfirmation(parsed.data.token, parsed.data.answer, parsed.data.corrections, deps, opts.confirm.key);
  } catch (e) {
    console.error(JSON.stringify({ event: "check_failed", error: e instanceof Error ? e.name : "unknown" }));
    return json({ error: "analysis_failed" }, 500);
  }
  if (!outcome.ok) return outcome.code === "TOKEN_EXPIRED" ? json({ error: "confirm_expired" }, 410) : json({ error: "confirm_invalid" }, 400);
  const result = outcome.result;
  // The token is stateless and accepts repeat answers: one idempotency id per question, so record_check keeps one.
  const answerId = `web:confirm:${createHash("sha256").update(parsed.data.token).digest("hex").slice(0, 32)}`;
  await recordWeb(opts, result, outcome.text, started, answerId);
  console.log(JSON.stringify({ event: "confirm_answered", answer: parsed.data.answer, corrections: parsed.data.corrections?.length ?? 0 }));
  return verdictResponse(result, "confirm", outcome.lang, started, { readText: redact(outcome.text).slice(0, 1000), answered: parsed.data.answer });
}
