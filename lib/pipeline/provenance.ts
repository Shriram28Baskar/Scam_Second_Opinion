// §6.3a provenance rules as pure functions: severity caps (C1–C11), derived
// reliability (§6.3a.2), required checks (§6.3a.5), coverage, contradictions
// (§6.3a.6) and missing evidence. No numeric confidence thresholds.

import { UNTRUSTED_FAILURES } from "./types";
import type {
  AdverseSeverity,
  CapReason,
  CheckResult,
  Contradiction,
  Coverage,
  Evidence,
  IncompleteReason,
  InputValue,
  LlmSummary,
  MissingEvidence,
  Severity,
  SourceTier,
  Tactic,
} from "./types";
import { inputRef } from "./checks/common";

export const SEVERITY_RANK: Record<AdverseSeverity, number> = { SOFT: 1, MEDIUM: 2, STRONG: 3, HARD: 4 };

function lower(a: AdverseSeverity, b: AdverseSeverity): AdverseSeverity {
  return SEVERITY_RANK[a] <= SEVERITY_RANK[b] ? a : b;
}

const TIER_CEILING: Record<SourceTier, AdverseSeverity> = {
  PRIMARY_OFFICIAL: "HARD",
  AUTHORITATIVE_THIRD_PARTY: "HARD",
  CURATED_INTERNAL: "HARD",
  SECONDARY_REPORTING: "STRONG",
  COMMUNITY: "STRONG",
  MODEL: "STRONG",
  SYNTHETIC: "MEDIUM",
};

const UNTRUSTED = new Set<string>(UNTRUSTED_FAILURES);

/**
 * Apply §6.3a.4 caps to one evidence item. Returns null when the item must not
 * be emitted (C10 for REASSURING; claim-dependent evidence with no established claim).
 * capReasons records EVERY C1–C10 condition that holds, even if it does not lower
 * the severity; C11 is recorded only when it actually lowers it (§6.3a.2).
 */
export function applyCaps(ev: Evidence, input: InputValue, valueSensitive: boolean): Evidence | null {
  if (ev.claimDependent && ev.claim.establishedBy === "none") return null;
  const caps: [CapReason, AdverseSeverity][] = [];
  if (ev.verificationStatus === "AI_INFERENCE") caps.push(["AI_INFERENCE", "STRONG"]); // C1
  if (ev.verificationStatus === "USER_PROVIDED_CLAIM") caps.push(["USER_PROVIDED_CLAIM", "STRONG"]); // C2
  if (valueSensitive && (input.origin === "ocr" || input.origin === "stt") && input.confirmation !== "CONFIRMED") {
    caps.push(["UNCONFIRMED_MODEL_READ_INPUT", "STRONG"]); // C3
  }
  if (ev.claimDependent && ev.claim.establishedBy === "llm_only") caps.push(["LLM_ONLY_CLAIM", "STRONG"]); // C4
  if (input.origin === "llm_extracted") caps.push(["LLM_ONLY_CLAIM", "STRONG"]); // C5
  if (ev.source.freshness === "STALE") caps.push(["STALE_SOURCE", ev.findingKind === "absence" ? "MEDIUM" : "STRONG"]); // C6 / C7
  if (ev.source.validation.failures.some((f) => UNTRUSTED.has(f))) {
    caps.push(["SOURCE_UNTRUSTED", ev.findingKind === "absence" ? "MEDIUM" : "STRONG"]); // C8
  }
  if (ev.syntheticOnly) caps.push(["SYNTHETIC_ONLY_MATCH", "MEDIUM"]); // C9

  const reasons = [...new Set(caps.map(([r]) => r))];

  if (ev.uncappedSeverity === "REASSURING") {
    // C10: REASSURING with any cap reason, or from a source that failed validation, is not emitted.
    if (reasons.length > 0 || !ev.source.validation.passed) return null;
    return { ...ev, severity: "REASSURING", capReasons: [], reliability: derivedReliability(ev.verificationStatus, []) };
  }

  let severity: AdverseSeverity = ev.uncappedSeverity;
  for (const [, cap] of caps) severity = lower(severity, cap); // lowest cap wins
  const ceiling = TIER_CEILING[ev.source.tier];
  if (SEVERITY_RANK[ceiling] < SEVERITY_RANK[severity]) {
    severity = ceiling; // C11, recorded only when it lowers
    reasons.push("SOURCE_TIER_CEILING");
  }
  return { ...ev, severity, capReasons: reasons, reliability: derivedReliability(ev.verificationStatus, reasons) };
}

/** §6.3a.2: INFERRED for AI; DIRECT for verified facts with no C1–C10 reason; else QUALIFIED. */
export function derivedReliability(vs: Evidence["verificationStatus"], reasons: CapReason[]): Evidence["reliability"] {
  if (vs === "AI_INFERENCE") return "INFERRED";
  const c1to10 = reasons.filter((r) => r !== "SOURCE_TIER_CEILING");
  return vs === "VERIFIED_FACT" && c1to10.length === 0 ? "DIRECT" : "QUALIFIED";
}

export function capAll(results: CheckResult[]): CheckResult[] {
  return results.map((r) => ({
    ...r,
    evidence: r.evidence.map((e) => applyCaps(e, r.input, r.valueSensitive)).filter((e): e is Evidence => e !== null),
  }));
}

// ---- Required checks (§6.3a.5) ----

const ALWAYS_REQUIRED = new Set(["otp_request", "remote_access_request", "tactic_analysis", "sebi_register", "rbi_alert_list", "fake_gov_domain", "callback_verification", "document_content"]);
const REQUIRED_FOR_URL = new Set(["lookalike_domain", "safe_browsing", "sideload_app"]);

export function isRequired(r: CheckResult): boolean {
  if (r.status === "NOT_APPLICABLE") return false;
  if (ALWAYS_REQUIRED.has(r.checkId)) return true;
  return REQUIRED_FOR_URL.has(r.checkId) && r.input.kind === "url";
}

export function markRequired(results: CheckResult[]): CheckResult[] {
  return results.map((r) => ({ ...r, required: isRequired(r) }));
}

// ---- Coverage (§6.3a.5) ----

function incompleteReason(r: CheckResult): IncompleteReason | null {
  if (r.status === "ERROR" || r.status === "SKIPPED" || r.status === "NO_DATA") return r.status;
  if (r.status !== "MATCH" && r.status !== "NO_MATCH") return "ERROR";
  if (r.source?.freshness === "STALE") return "STALE_SOURCE";
  if (r.source && !r.source.validation.passed) return "SOURCE_UNTRUSTED";
  const c = r.input.origin === "user_typed_correction" ? "NOT_REQUIRED" : r.input.confirmation;
  if (r.valueSensitive && c !== "NOT_REQUIRED" && c !== "CONFIRMED") return "UNCONFIRMED_INPUT";
  return null;
}

export function computeCoverage(results: CheckResult[]): Coverage {
  const required: string[] = [];
  const completed: string[] = [];
  const incomplete: Coverage["incomplete"] = [];
  for (const r of results) {
    if (!r.required) continue;
    const ref = `${r.checkId}@${inputRef(r.input)}`;
    required.push(ref);
    const reason = incompleteReason(r);
    if (reason) incomplete.push({ checkRef: ref, checkId: r.checkId, reason });
    else completed.push(ref);
  }
  return { complete: incomplete.length === 0, required, completed, incomplete };
}

// ---- Contradictions (§6.3a.6) ----

function isStrongHard(s: Severity): boolean {
  return s === "HARD" || s === "STRONG";
}

export function findContradictions(results: CheckResult[], tactics: Tactic[], llm: LlmSummary | undefined): Contradiction[] {
  const evidence = results.flatMap((r) => r.evidence).filter((e) => !e.informational);
  const reassuring = evidence.filter((e) => e.severity === "REASSURING");
  const adverseNonModel = evidence.filter((e) => e.verificationStatus !== "AI_INFERENCE" && isStrongHard(e.severity));
  const adverseModel = evidence.filter((e) => e.verificationStatus === "AI_INFERENCE" && isStrongHard(e.severity));
  const realTactics = tactics.filter((t) => t.code !== "NONE");
  const out: Contradiction[] = [];

  if (reassuring.length && (adverseNonModel.length || adverseModel.length || realTactics.length)) {
    out.push({
      kind: "REASSURING_VS_ADVERSE",
      evidenceCodes: [...reassuring, ...adverseNonModel, ...adverseModel].map((e) => e.code),
      tacticCodes: realTactics.map((t) => t.code),
      feedsFloor: adverseNonModel.length > 0,
    });
  }

  // Same normalised entity: one check adverse, another reassuring.
  const byEntity = new Map<string, { adverse: string[]; reassuring: string[] }>();
  for (const r of results) {
    const key = inputRef(r.input);
    const slot = byEntity.get(key) ?? { adverse: [], reassuring: [] };
    for (const e of r.evidence) {
      if (e.informational) continue;
      if (e.severity === "REASSURING") slot.reassuring.push(`${r.checkId}:${e.code}`);
      else slot.adverse.push(`${r.checkId}:${e.code}`);
    }
    byEntity.set(key, slot);
  }
  for (const [entity, s] of byEntity) {
    const checksA = new Set(s.adverse.map((x) => x.split(":")[0]));
    const checksR = new Set(s.reassuring.map((x) => x.split(":")[0]));
    const differentChecks = [...checksA].some((c) => [...checksR].some((d) => d !== c));
    if (s.adverse.length && s.reassuring.length && differentChecks) {
      out.push({ kind: "SOURCE_DISAGREEMENT", evidenceCodes: [...s.adverse, ...s.reassuring].map((x) => x.split(":")[1]), entity, feedsFloor: true });
    }
  }

  for (const r of results) {
    if (r.identityUnresolved) {
      out.push({ kind: "IDENTITY_UNRESOLVED", evidenceCodes: r.evidence.map((e) => e.code), entity: inputRef(r.input), feedsFloor: true });
    }
  }

  if (llm && llm.status === "OK" && (llm.scamType === "none" || llm.hasBenignExplanation) && adverseNonModel.length) {
    out.push({ kind: "LLM_VS_DETERMINISTIC", evidenceCodes: adverseNonModel.map((e) => e.code), feedsFloor: false });
  }
  return out;
}

export function missingEvidence(results: CheckResult[]): MissingEvidence[] {
  return results
    .filter((r) => r.status === "ERROR" || r.status === "SKIPPED" || r.status === "NO_DATA")
    .map((r) => ({ checkRef: `${r.checkId}@${inputRef(r.input)}`, checkId: r.checkId, status: r.status, required: r.required, userTextKey: `missing.${r.checkId}` }));
}
