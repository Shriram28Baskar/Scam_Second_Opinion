// script_similarity (§6.3 "Scam-script similarity"; provenance §6.3a.10; cap C9).
//
// The redacted, normalised message is embedded and compared (cosine, top 5) with the scam-script library.
// Best similarity ≥ 0.92 → STRONG, 0.88–0.92 → MEDIUM (U12, owner decision 2026-12-15, set from the tune
// partition only: docs/proposals/script-similarity-bounds.md; re-measure once the benign labels are reviewed). Evidence
// SCRIPT_MATCH:<type>, provenance SIMILARITY_MATCH → AI_INFERENCE, so it sits in fusion set A: it moves
// MODEL_ADJUSTED only, never FLOOR or FLOOR₀. C9: when every match ≥ the MEDIUM bound is SYNTHETIC the evidence is
// capped at MEDIUM. The SourceRef carries the best match's tier, so C11 applies too.
// Not a required check (§6.3a.5): if it can't run, the check is ERROR and coverage is unaffected.

import { redact } from "../../security/redact";
import { MatcherError, type ScriptMatcher } from "../../scripts/matcher";
import type { CheckResult, ClaimOrigin, SourceRef, ValidationFailure } from "../types";
import { makeEvidence, messageInput, result, sourceRef } from "./common";

export const SCRIPTS_VERSION = "script-similarity-1.1.0"; // 1.1.0: bounds 0.85/0.75 → 0.92/0.88 (U12)
export const CHECK_ID = "script_similarity";
export const BOUND_STRONG = 0.92;
export const BOUND_MEDIUM = 0.88;

function librarySource(checkedAt: string, failure?: string): SourceRef {
  return sourceRef("scam_script_library", "MODEL", {
    checkedAt,
    failures: failure ? [failure as ValidationFailure] : [],
  });
}

export async function checkScriptSimilarity(text: string, origin: ClaimOrigin, matcher: ScriptMatcher | undefined, checkedAt: string): Promise<CheckResult> {
  const input = messageInput(origin);
  if (!matcher) {
    return result(CHECK_ID, SCRIPTS_VERSION, input, "ERROR", { valueSensitive: false, source: librarySource(checkedAt, "MODEL_NOT_CONFIGURED") });
  }
  let matches;
  try {
    matches = await matcher.match(redact(text));
  } catch (e) {
    const code = e instanceof MatcherError ? e.code : "TRANSPORT_ERROR";
    const unusable = ["EMBEDDING_MODEL_MISMATCH", "SCHEMA_INVALID", "TRANSPORT_ERROR"].includes(code);
    return result(CHECK_ID, SCRIPTS_VERSION, input, "ERROR", {
      valueSensitive: false,
      source: librarySource(checkedAt, unusable ? code : undefined),
      errorCode: code,
    });
  }
  const qualifying = matches.filter((m) => m.similarity >= BOUND_MEDIUM);
  const source = librarySource(checkedAt);
  if (qualifying.length === 0) return result(CHECK_ID, SCRIPTS_VERSION, input, "NO_MATCH", { valueSensitive: false, source });

  const best = qualifying.reduce((a, b) => (b.similarity > a.similarity ? b : a));
  const syntheticOnly = qualifying.every((m) => m.sourceTier === "SYNTHETIC");
  const evSource: SourceRef = { ...source, tier: best.sourceTier };
  const ev = makeEvidence(
    {
      code: `SCRIPT_MATCH:${best.scamType}`,
      checkId: CHECK_ID,
      severity: best.similarity >= BOUND_STRONG ? "STRONG" : "MEDIUM",
      provenance: "SIMILARITY_MATCH",
      findingKind: "presence",
      finding: `closest library script ${best.id} (${best.scamType}, ${best.sourceTier}) at cosine ${best.similarity.toFixed(3)}; ${qualifying.length} of ${matches.length} top matches ≥ ${BOUND_MEDIUM}`,
      source: evSource,
      limitations: ["limit.script_similarity"],
      // similarity: for the eval and U12 calibration only; the report line interpolates just the type.
      params: { type: best.scamType, similarity: Math.round(best.similarity * 1000) / 1000 },
      syntheticOnly,
    },
    input,
  );
  return result(CHECK_ID, SCRIPTS_VERSION, input, "MATCH", { valueSensitive: false, source, evidence: [ev] });
}
