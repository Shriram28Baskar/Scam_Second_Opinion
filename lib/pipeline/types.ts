// Core pipeline types. Mirrors spec §6.3a.1. Every field that the spec marks
// "evaluation only" is stored but never read by fusion (§6.5 P4).

export type Severity = "HARD" | "STRONG" | "MEDIUM" | "SOFT" | "REASSURING";
export type AdverseSeverity = Exclude<Severity, "REASSURING">;

/** Did the check run, and what did the lookup return? (not "is it a scam") */
export type CheckStatus =
  | "MATCH"
  | "NO_MATCH"
  | "NO_DATA"
  | "ERROR"
  | "SKIPPED"
  | "NOT_APPLICABLE";

/** How the value being checked was obtained. */
export type ClaimOrigin =
  | "message_text"
  | "message_metadata"
  | "ocr"
  | "stt"
  | "llm_extracted"
  | "user_typed_correction";

export type Provenance =
  | "REGISTRY_LOOKUP"
  | "DETERMINISTIC_RULE"
  | "THIRD_PARTY_API"
  | "SIMILARITY_MATCH"
  | "COMMUNITY_REPORT"
  | "CALLBACK_REPLY"
  | "LLM_ANALYSIS";

export type VerificationStatus =
  | "VERIFIED_FACT"
  | "USER_PROVIDED_CLAIM"
  | "AI_INFERENCE";

export type SourceTier =
  | "PRIMARY_OFFICIAL"
  | "AUTHORITATIVE_THIRD_PARTY"
  | "CURATED_INTERNAL"
  | "SECONDARY_REPORTING"
  | "SYNTHETIC"
  | "COMMUNITY"
  | "MODEL";

export type ValidationClass =
  | "DETERMINISTIC_RULE"
  | "CURATED_LIST"
  | "REGISTRY_LOOKUP"
  | "THIRD_PARTY_API"
  | "MODEL"
  | "COMMUNITY"
  | "CALLBACK";

/** Unusable failures: status ERROR, no evidence. */
export const UNUSABLE_FAILURES = [
  "HASH_MISMATCH",
  "NO_ACTIVE_SNAPSHOT",
  "TRANSPORT_ERROR",
  "SCHEMA_INVALID",
  "RESPONSE_SUBJECT_MISMATCH",
  "MODEL_NOT_CONFIGURED",
  "EMBEDDING_MODEL_MISMATCH",
  "KEY_UNAVAILABLE",
  "DELIVERY_FAILED",
] as const;

/** Untrusted failures: result kept, cap C8, no REASSURING, coverage incomplete. */
export const UNTRUSTED_FAILURES = [
  "RULE_BASIS_UNVERIFIED",
  "ROW_UNSOURCED",
  "SOURCE_UNVERIFIED",
  "EXTRACTOR_VERSION_MISMATCH",
  "CALLBACK_NOT_INDEPENDENT",
] as const;

export type UnusableFailure = (typeof UNUSABLE_FAILURES)[number];
export type UntrustedFailure = (typeof UNTRUSTED_FAILURES)[number];
export type ValidationFailure = UnusableFailure | UntrustedFailure;

export type InputKind =
  | "url"
  | "domain"
  | "phone"
  | "upi"
  | "sebi_reg_no"
  | "org_name"
  | "person_name"
  | "app_link"
  | "document"
  | "text";

export type Confirmation =
  | "NOT_REQUIRED"
  | "PENDING"
  | "CONFIRMED"
  | "REJECTED"
  | "TIMED_OUT";

export interface InputValue {
  kind: InputKind;
  value: string;
  origin: ClaimOrigin;
  originDetail?: { modelId?: string; selfReportedConfidence?: number };
  sourceSpan?: { start: number; end: number };
  confirmation: Confirmation;
}

export interface SourceRef {
  name: string;
  tier: SourceTier;
  validationClass: ValidationClass;
  /** Only a URL we actually retrieved from, or a fixed documented endpoint. */
  url?: string;
  snapshotId?: string;
  asOf?: string;
  checkedAt: string;
  maxAgeDays?: number;
  freshness: "FRESH" | "STALE" | "NOT_APPLICABLE";
  validation: { passed: boolean; failures: ValidationFailure[] };
}

export type CapReason =
  | "AI_INFERENCE"
  | "USER_PROVIDED_CLAIM"
  | "UNCONFIRMED_MODEL_READ_INPUT"
  | "LLM_ONLY_CLAIM"
  | "STALE_SOURCE"
  | "SOURCE_UNTRUSTED"
  | "SYNTHETIC_ONLY_MATCH"
  | "SOURCE_TIER_CEILING";

export type ClaimEstablishment = "deterministic_extractor" | "llm_only" | "none";

export interface EvidenceClaim {
  text: string;
  quote?: string;
  quoteVerified: boolean;
  origin: ClaimOrigin;
  establishedBy: ClaimEstablishment;
}

export interface Evidence {
  code: string;
  checkId: string;
  uncappedSeverity: Severity;
  /** After §6.3a.4 caps; the ONLY severity fusion uses. */
  severity: Severity;
  capReasons: CapReason[];
  provenance: Provenance;
  verificationStatus: VerificationStatus;
  /** Absence findings (e.g. "not on the register") cap lower than presence findings (C6–C8). */
  findingKind: "absence" | "presence";
  /** True when the severity depends on a claim such as "finance context" or "government" (C4). */
  claimDependent: boolean;
  /** Set by script-similarity evidence when every qualifying match is SYNTHETIC (C9). */
  syntheticOnly?: boolean;
  /** "No severity" findings (e.g. SEBI_CLAIM_WITHOUT_NUMBER): shown, never weighted by fusion. */
  informational: boolean;
  claim: EvidenceClaim;
  finding: string;
  source: SourceRef;
  reliability: "DIRECT" | "QUALIFIED" | "INFERRED";
  limitations: string[];
  /** Values interpolated into user-facing text (i18n). Already redacted. */
  params: Record<string, string | number>;
}

export interface CheckResult {
  checkId: string;
  checkVersion: string;
  input: InputValue;
  status: CheckStatus;
  required: boolean;
  valueSensitive: boolean;
  source?: SourceRef;
  resolvedFrom?: string;
  /** Reason code only; never raw upstream error text. */
  errorCode?: string;
  evidence: Evidence[];
  /** Set by sebi_register when the claimed name compares PARTIAL (§6.3a.7). */
  identityUnresolved?: boolean;
}

export type Verdict = "SCAM" | "LIKELY_SCAM" | "CANT_VERIFY" | "NO_SIGNS_FOUND";

export const VERDICT_ORDER: Record<Verdict, number> = {
  NO_SIGNS_FOUND: 0,
  CANT_VERIFY: 1,
  LIKELY_SCAM: 2,
  SCAM: 3,
};

export function maxVerdict(a: Verdict, b: Verdict): Verdict {
  return VERDICT_ORDER[a] >= VERDICT_ORDER[b] ? a : b;
}

export type IncompleteReason =
  | "ERROR"
  | "SKIPPED"
  | "NO_DATA"
  | "STALE_SOURCE"
  | "SOURCE_UNTRUSTED"
  | "UNCONFIRMED_INPUT"
  | "NOT_RUN";

export interface Coverage {
  complete: boolean;
  required: string[];
  completed: string[];
  incomplete: { checkRef: string; checkId: string; reason: IncompleteReason }[];
}

export interface Floor {
  verdict: Verdict;
  reasons: string[];
}

export type ContradictionKind =
  | "REASSURING_VS_ADVERSE"
  | "SOURCE_DISAGREEMENT"
  | "IDENTITY_UNRESOLVED"
  | "LLM_VS_DETERMINISTIC";

export interface Contradiction {
  kind: ContradictionKind;
  evidenceCodes: string[];
  tacticCodes?: string[];
  entity?: string;
  /** Whether this contradiction feeds the deterministic floor (§6.3a.6). */
  feedsFloor: boolean;
}

export interface MissingEvidence {
  checkRef: string;
  checkId: string;
  status: CheckStatus;
  required: boolean;
  userTextKey: string;
}

export interface Tactic {
  code: string;
  quote: string;
}

export interface LlmSummary {
  status: "OK" | "ERROR";
  selfReportedRisk: number;
  /** Evaluation only; never read by fusion (§6.5 P4). */
  selfReportedConfidence: number;
  scamType: string;
  provider?: string;
  modelId?: string;
  errorCode?: string;
  hasBenignExplanation: boolean;
}

export interface VersionManifest {
  pipelineVersion: string;
  promptVersion: string;
  fusionVersion: string;
  extractorVersion: string;
  checkVersions: Record<string, string>;
  registrySnapshotIds: string[];
  curatedFileHashes: Record<string, string>;
  /** §6.3a.10: hash over (id, text, source_tier) of the script library used, and its embedding model. */
  scriptLibraryVersion?: string;
  embeddingModel?: string;
  llm?: { provider: string; modelId: string };
  evidenceSchemaVersion: string;
}

/**
 * What made a case an emergency, used only to choose the wording (§6.5: any of SECRECY_ISOLATION,
 * VIDEO_CALL_CUSTODY or REMOTE_ACCESS_REQUEST makes emergency=true; the flag itself never depends on this).
 */
export type EmergencyKind = "video_call" | "remote_access" | "official_secrecy" | "secrecy";

export interface AnalysisResult {
  verdict: Verdict;
  riskScore: number;
  floor: Floor;
  floor0: Floor;
  modelAdjusted: Verdict;
  emergency: boolean;
  /** Set exactly when emergency is true. */
  emergencyKind?: EmergencyKind;
  checks: CheckResult[];
  evidence: Evidence[];
  tactics: Tactic[];
  llm?: LlmSummary;
  coverage: Coverage;
  contradictions: Contradiction[];
  missingEvidence: MissingEvidence[];
  pendingConfirmation?: InputValue[];
  language: Language;
  versions: VersionManifest;
}

export type Language = "en" | "hi" | "ta";
