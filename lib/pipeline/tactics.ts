// Step 6 (§6.4): LLM tactic analysis with structured output and quote
// verification. Tactics whose quote is not in the source text are discarded;
// claimed entities survive only if their value appears verbatim. All output is
// AI_INFERENCE (capped at STRONG by C1). Self-reported confidence is stored for
// evaluation only and never read by fusion (§6.5 P4).

import { createHash } from "node:crypto";
import { z } from "zod";
import { generateWithFallback, LlmError, type LlmProvider } from "../llm/provider";
import { PROMPT_VERSION, SCAM_TYPES, TACTIC_CODES, TACTICS_JSON_SCHEMA, TACTICS_SYSTEM_PROMPT, wrapForwarded } from "./prompts";
import type { AdverseSeverity, CheckResult, Evidence, InputValue, LlmSummary, SourceRef, Tactic } from "./types";
import { makeEvidence, messageInput, result } from "./checks/common";
import { redact } from "../security/redact";

export const TACTICS_VERSION = "tactics-check-1.0.0";

const LlmOutput = z.object({
  tactics: z.array(z.object({ code: z.enum(TACTIC_CODES), quote: z.string().max(400) })).max(20),
  scam_type: z.enum([...SCAM_TYPES, "none", "unknown"]),
  claimed_entities: z.array(z.object({ kind: z.enum(["person_name", "org_name", "group_name", "platform_name"]), value: z.string().max(200) })).max(20),
  risk: z.number().min(0).max(100),
  confidence: z.number().min(0).max(1),
  benign_explanation: z.string().max(2000).optional(),
});

/**
 * Uncapped severity per tactic. C1 caps all of them at STRONG anyway. These are
 * existing, uncalibrated values (U12); tune on the eval `tune` partition only.
 */
export const TACTIC_SEVERITY: Record<string, AdverseSeverity> = {
  OTP_OR_CREDENTIAL_REQUEST: "STRONG",
  REMOTE_ACCESS_REQUEST: "STRONG",
  VIDEO_CALL_CUSTODY: "STRONG",
  SECRECY_ISOLATION: "STRONG",
  GUARANTEED_RETURNS: "MEDIUM",
  UNREALISTIC_RETURNS: "MEDIUM",
  AUTHORITY_IMPERSONATION: "MEDIUM",
  PAYMENT_TO_PERSONAL_ACCOUNT: "MEDIUM",
  ADVANCE_FEE: "MEDIUM",
  FAMILY_IMPERSONATION: "MEDIUM",
  KYC_BLOCK_THREAT: "MEDIUM",
  JOB_TASK_SCHEME: "MEDIUM",
  REFUND_OR_REVERSAL_BAIT: "MEDIUM",
  LOAN_APP: "MEDIUM",
  LOTTERY_PRIZE: "MEDIUM",
  PARCEL_CUSTOMS: "MEDIUM",
  ELECTRICITY_DISCONNECT: "MEDIUM",
  ROMANCE_GROOMING: "MEDIUM",
  INJECTION_ATTEMPT: "MEDIUM",
  URGENCY: "SOFT",
  FEAR_THREAT: "SOFT",
  FAKE_SOCIAL_PROOF: "SOFT",
};

const squash = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/** Quote verification: the quote must occur in the normalised source text. */
export function quoteVerified(source: string, quote: string): boolean {
  const q = squash(quote).replace(/^["'“”‘’]+|["'“”‘’.…]+$/g, "");
  return q.length >= 2 && squash(source).includes(q);
}

export interface TacticOutcome {
  result: CheckResult;
  tactics: Tactic[];
  llm: LlmSummary;
  /** LLM-extracted entities (origin llm_extracted), verbatim-verified. Add-only (P5). */
  claimedInputs: InputValue[];
}

const CACHE_MAX = 500;
const cache = new Map<string, { text: string; provider: string; modelId: string }>();

export function clearTacticCache(): void {
  cache.clear();
}

function modelSource(checkedAt: string, passed: boolean, failure?: "SCHEMA_INVALID" | "MODEL_NOT_CONFIGURED"): SourceRef {
  return {
    name: "LLM tactic analysis",
    tier: "MODEL",
    validationClass: "MODEL",
    checkedAt,
    freshness: "NOT_APPLICABLE",
    validation: { passed, failures: failure ? [failure] : [] },
  };
}

function errorOutcome(code: string, checkedAt: string, origin: InputValue["origin"]): TacticOutcome {
  const failure = code === "MODEL_NOT_CONFIGURED" ? "MODEL_NOT_CONFIGURED" : "SCHEMA_INVALID";
  const input = messageInput(origin);
  const source = modelSource(checkedAt, false, failure);
  return {
    result: { ...result("tactic_analysis", TACTICS_VERSION, input, "ERROR", { valueSensitive: false, source, errorCode: code }), status: "ERROR", errorCode: code, evidence: [] },
    tactics: [],
    llm: { status: "ERROR", selfReportedRisk: 0, selfReportedConfidence: 0, scamType: "unknown", errorCode: code, hasBenignExplanation: false },
    claimedInputs: [],
  };
}

export async function analyzeTactics(
  text: string,
  providers: LlmProvider[],
  checkedAt: string,
  origin: InputValue["origin"] = "message_text",
): Promise<TacticOutcome> {
  if (providers.length === 0) return errorOutcome("MODEL_NOT_CONFIGURED", checkedAt, origin);
  // Secrets (OTPs, card/Aadhaar/PAN/account numbers) never leave the server (§10, §11).
  // Registration numbers, URLs and UPI ids are kept: they are not secrets and quotes may cite them.
  // Quotes and claimed entities are verified against this redacted text, which is what the model saw.
  const llmText = redact(text);
  const key = `${PROMPT_VERSION}|${providers.map((p) => `${p.name}:${p.modelId}`).join(",")}|${createHash("sha256").update(llmText).digest("hex")}`;
  let raw = cache.get(key);
  if (!raw) {
    try {
      raw = await generateWithFallback(providers, { system: TACTICS_SYSTEM_PROMPT, input: wrapForwarded(llmText), jsonSchema: TACTICS_JSON_SCHEMA });
    } catch (e) {
      return errorOutcome(e instanceof LlmError ? e.code : "PROVIDER_ERROR", checkedAt, origin);
    }
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw.text);
  } catch {
    return errorOutcome("SCHEMA_INVALID", checkedAt, origin);
  }
  const parsed = LlmOutput.safeParse(parsedJson);
  if (!parsed.success) return errorOutcome("SCHEMA_INVALID", checkedAt, origin);
  if (!cache.has(key)) {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(key, raw);
  }
  const out = parsed.data;
  const input = messageInput(origin);
  const source = modelSource(checkedAt, true);
  const tactics: Tactic[] = [];
  const seen = new Set<string>();
  for (const t of out.tactics) {
    if (t.code === "NONE" || seen.has(t.code)) continue;
    if (!quoteVerified(llmText, t.quote)) continue; // discard hallucinated tactics
    seen.add(t.code);
    tactics.push({ code: t.code, quote: t.quote });
  }
  const evidence: Evidence[] = tactics.map((t) =>
    makeEvidence(
      {
        code: `TACTIC_${t.code}`,
        checkId: "tactic_analysis",
        severity: TACTIC_SEVERITY[t.code] ?? "SOFT",
        provenance: "LLM_ANALYSIS",
        findingKind: "presence",
        claim: { text: t.code, quote: t.quote, quoteVerified: true, establishedBy: "llm_only" },
        finding: `AI analysis found the tactic ${t.code} ("${t.quote}").`,
        source,
        limitations: ["limit.tactic_analysis"],
        params: { tactic: t.code, quote: t.quote },
      },
      input,
    ),
  );
  const claimedInputs: InputValue[] = out.claimed_entities
    .filter((e) => quoteVerified(llmText, e.value))
    .map((e) => ({
      kind: e.kind === "person_name" ? "person_name" : "org_name",
      value: e.value.trim(),
      origin: "llm_extracted",
      originDetail: { modelId: raw.modelId },
      confirmation: "NOT_REQUIRED",
    }));
  return {
    result: result("tactic_analysis", TACTICS_VERSION, input, tactics.length ? "MATCH" : "NO_MATCH", { valueSensitive: false, source, evidence }),
    tactics,
    llm: {
      status: "OK",
      selfReportedRisk: out.risk,
      selfReportedConfidence: out.confidence,
      scamType: out.scam_type,
      provider: raw.provider,
      modelId: raw.modelId,
      hasBenignExplanation: !!out.benign_explanation, // never shown (§6.3a.6)
    },
    claimedInputs,
  };
}
