// §6.5 fusion: verdict = max(FLOOR, MODEL_ADJUSTED). FLOOR uses non-model
// evidence and deterministic state only; model output can never lower it.
// Weights and bounds are existing, uncalibrated values (U12); tune on the
// eval `tune` partition only and bump FUSION_VERSION when they change.

import type { Contradiction, Coverage, EmergencyKind, Evidence, Floor, LlmSummary, Tactic, Verdict } from "./types";
import { maxVerdict } from "./types";

export const FUSION_VERSION = "fusion-1.0.0";

export const WEIGHTS = { HARD: 60, STRONG: 30, MEDIUM: 15, SOFT: 5 } as const;
export const BOUND_LIKELY = 60;
export const BOUND_CANT_VERIFY = 30;
const REASSURE_WEIGHT = 15;
const LLM_RISK_FACTOR = 0.4;

export const EMERGENCY_TACTICS = new Set(["SECRECY_ISOLATION", "VIDEO_CALL_CUSTODY", "REMOTE_ACCESS_REQUEST"]);

/**
 * Which emergency wording fits (most specific first). Only the copy depends on this: a digital-arrest
 * line ("never arrest anyone on a video call") on a KYC message asking for secrecy would be wrong.
 * officialClaim = a deterministic government/law-enforcement claim (data/keywords/claimed_authority.json).
 */
export function emergencyKindOf(
  tactics: { code: string }[],
  evidence: { code: string }[],
  officialClaim: boolean,
): EmergencyKind | undefined {
  const has = (code: string) => tactics.some((t) => t.code === code);
  if (has("VIDEO_CALL_CUSTODY")) return "video_call";
  if (has("REMOTE_ACCESS_REQUEST") || evidence.some((e) => e.code === "REMOTE_ACCESS_REQUEST")) return "remote_access";
  if (has("SECRECY_ISOLATION")) return officialClaim ? "official_secrecy" : "secrecy";
  return undefined;
}

export interface FusionInput {
  evidence: Evidence[];
  coverage: Coverage;
  contradictions: Contradiction[];
  tactics: Tactic[];
  llm?: LlmSummary;
  /** Deterministic case-thread escalation adds (§6.6); 0 until case threads exist. */
  caseAdds?: number;
  caseEndgame?: boolean;
  callbackDenied?: boolean;
}

export interface FusionOutput {
  verdict: Verdict;
  floor: Floor;
  modelAdjusted: Verdict;
  riskScore: number;
  emergency: boolean;
  scores: { detScore: number; detScoreNoR: number; fullScore: number; fullScoreNoR: number };
}

const clamp = (n: number) => Math.max(0, Math.min(100, n));

function weight(evs: Evidence[]): number {
  let sum = 0;
  for (const e of evs) if (e.severity !== "REASSURING") sum += WEIGHTS[e.severity];
  return sum;
}

export function fuse(input: FusionInput): FusionOutput {
  const scored = input.evidence.filter((e) => !e.informational);
  const D = scored.filter((e) => e.verificationStatus !== "AI_INFERENCE" && e.severity !== "REASSURING");
  const A = scored.filter((e) => e.verificationStatus === "AI_INFERENCE" && e.severity !== "REASSURING");
  const reassuringCount = scored.filter((e) => e.severity === "REASSURING").length;
  const strongHard = [...D, ...A].some((e) => e.severity === "HARD" || e.severity === "STRONG");
  // No offsetting (§6.3a.7 rule 5): reassurance only without STRONG/HARD and without contradictions.
  const reassure = reassuringCount && !strongHard && input.contradictions.length === 0 ? -REASSURE_WEIGHT * reassuringCount : 0;
  const llmRisk = input.llm?.status === "OK" ? clamp(input.llm.selfReportedRisk) : 0;
  const caseAdds = input.caseAdds ?? 0;

  const detScore = clamp(weight(D) + caseAdds + reassure);
  const detScoreNoR = clamp(weight(D) + caseAdds);
  const fullScore = clamp(weight(D) + weight(A) + caseAdds + reassure + LLM_RISK_FACTOR * llmRisk);
  const fullScoreNoR = clamp(weight(D) + weight(A) + caseAdds + LLM_RISK_FACTOR * llmRisk);

  // FLOOR (first match wins)
  const reasons: string[] = [];
  let floor: Verdict = "NO_SIGNS_FOUND";
  const hard = D.filter((e) => e.severity === "HARD");
  const floorContradictions = input.contradictions.filter((c) => c.feedsFloor);
  if (hard.length) {
    floor = "SCAM";
    reasons.push(...hard.map((e) => `HARD:${e.code}`));
  } else if (detScore >= BOUND_LIKELY || input.caseEndgame || input.callbackDenied) {
    floor = "LIKELY_SCAM";
    if (detScore >= BOUND_LIKELY) reasons.push(`DET_SCORE:${detScore}`);
    if (input.caseEndgame) reasons.push("CASE_ENDGAME");
    if (input.callbackDenied) reasons.push("CALLBACK_DENIED");
  } else if (detScoreNoR >= BOUND_CANT_VERIFY || !input.coverage.complete || floorContradictions.length) {
    floor = "CANT_VERIFY";
    if (detScoreNoR >= BOUND_CANT_VERIFY) reasons.push(`DET_SCORE:${detScoreNoR}`);
    for (const i of input.coverage.incomplete) reasons.push(`COVERAGE_INCOMPLETE:${i.checkId}:${i.reason}`);
    for (const c of floorContradictions) reasons.push(`CONTRADICTION:${c.kind}`);
  }

  // MODEL_ADJUSTED (first match wins); can never produce SCAM (P2).
  let modelAdjusted: Verdict = "NO_SIGNS_FOUND";
  const injection = input.tactics.some((t) => t.code === "INJECTION_ATTEMPT");
  if (fullScore >= BOUND_LIKELY) modelAdjusted = "LIKELY_SCAM";
  else if (fullScoreNoR >= BOUND_CANT_VERIFY || input.contradictions.length > 0 || injection || input.llm?.scamType === "unknown") {
    modelAdjusted = "CANT_VERIFY";
  }

  const emergency =
    input.tactics.some((t) => EMERGENCY_TACTICS.has(t.code)) || D.some((e) => e.code === "REMOTE_ACCESS_REQUEST");

  return {
    verdict: maxVerdict(floor, modelAdjusted),
    floor: { verdict: floor, reasons },
    modelAdjusted,
    riskScore: fullScore,
    emergency,
    scores: { detScore, detScoreNoR, fullScore, fullScoreNoR },
  };
}
