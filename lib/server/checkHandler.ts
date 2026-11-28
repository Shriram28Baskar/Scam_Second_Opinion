// Framework-free handler for POST /api/check so it can be unit-tested with a
// plain Request. Validates input, rate-limits, runs the pipeline and returns a
// redacted report. Never returns scores, weights or raw upstream errors.

import { z } from "zod";
import { analyze, type AnalyzeDeps } from "../pipeline";
import { MAX_INPUT_CHARS } from "../pipeline/normalize";
import { buildReport } from "../pipeline/respond";
import type { AnalysisResult } from "../pipeline/types";
import { redact } from "../security/redact";
import { rateLimit } from "./rateLimit";

const MAX_BODY_BYTES = 64 * 1024;

export const CheckRequest = z.object({
  text: z.string().trim().min(1, "empty").max(MAX_INPUT_CHARS, "too_long"),
  language: z.enum(["en", "hi", "ta"]).optional(),
});

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function clientKey(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return fwd || req.headers.get("x-real-ip") || "unknown";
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

export async function handleCheck(req: Request, deps: AnalyzeDeps, limitPerHour: number): Promise<Response> {
  const started = Date.now();
  if (!(req.headers.get("content-type") ?? "").includes("application/json")) return json({ error: "unsupported_media_type" }, 415);
  const limited = rateLimit(clientKey(req), limitPerHour);
  if (!limited.allowed) return json({ error: "rate_limited" }, 429, { "retry-after": String(limited.retryAfterSec) });

  const raw = await req.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return json({ error: "payload_too_large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const parsed = CheckRequest.safeParse(body);
  if (!parsed.success) return json({ error: "invalid_request", issues: parsed.error.issues.map((i) => `${i.path.join(".")}:${i.message}`) }, 400);

  let result: AnalysisResult;
  try {
    result = await analyze({ text: parsed.data.text, language: parsed.data.language }, deps);
  } catch (e) {
    // Structured, content-free error event. The check never "passes" on failure.
    console.error(JSON.stringify({ event: "check_failed", error: e instanceof Error ? e.name : "unknown" }));
    return json({ error: "analysis_failed" }, 500);
  }
  const report = buildReport(result, parsed.data.language ?? result.language);
  console.log(
    JSON.stringify({
      event: "verdict",
      verdict: result.verdict,
      floor: result.floor.verdict,
      emergency: result.emergency,
      coverageComplete: result.coverage.complete,
      evidenceCodes: result.evidence.map((e) => e.code),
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
    ms: Date.now() - started,
  });
}
