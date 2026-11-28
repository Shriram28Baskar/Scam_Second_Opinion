// Shared plumbing for checks: source references (§6.3a.3), evidence factory,
// curated-file integrity against the build manifest.

import { createHash } from "node:crypto";
import sourcesFile from "../../../data/registries/sources.json";
import ruleBasisFile from "../../../data/rules/rule_basis.json";
import manifestFile from "../../../data/manifest.json";
import type {
  CheckResult,
  CheckStatus,
  Evidence,
  EvidenceClaim,
  InputValue,
  Provenance,
  Severity,
  SourceRef,
  SourceTier,
  ValidationClass,
  ValidationFailure,
  VerificationStatus,
} from "../types";

type SourceEntry = {
  name: string;
  source_url: string | null;
  official_hosts: string[];
  tier: string;
  max_age_days: number;
  reviewed_at?: string;
  verification_status: string;
  verified_by: string | null;
  verified_at: string | null;
};

const SOURCES = sourcesFile.sources as Record<string, SourceEntry>;
const RULES = ruleBasisFile.rules as Record<string, { verification_status: string; verified_by: string | null; verified_at: string | null }>;
const MANIFEST = manifestFile as { files: Record<string, string> };

export function sourceEntry(id: string): SourceEntry {
  const e = SOURCES[id];
  if (!e) throw new Error(`sources.json has no entry '${id}'`);
  return e;
}

/** An entry counts as verified only with status, verified_by and verified_at all set (§6.3a.3). */
export function isSourceVerified(id: string): boolean {
  const e = sourceEntry(id);
  return e.verification_status === "verified" && !!e.verified_by && !!e.verified_at;
}

export function isRuleBasisVerified(ruleId: string): boolean {
  const r = RULES[ruleId];
  return !!r && r.verification_status === "verified" && !!r.verified_by && !!r.verified_at;
}

/** Canonical content hash used by both the build manifest script and runtime checks. */
export function canonicalHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Curated/keyword files must match the hash recorded at build time (HASH_MISMATCH otherwise). */
export function curatedHashOk(fileKey: string, content: unknown): boolean {
  const expected = MANIFEST.files[fileKey];
  return expected !== undefined && expected === canonicalHash(content);
}

const MS_PER_DAY = 86_400_000;

export function computeFreshness(
  validationClass: ValidationClass,
  checkedAt: string,
  asOf: string | undefined,
  maxAgeDays: number | undefined,
): SourceRef["freshness"] {
  if (validationClass === "DETERMINISTIC_RULE" || validationClass === "MODEL" || validationClass === "COMMUNITY") {
    return "NOT_APPLICABLE";
  }
  if (!asOf || maxAgeDays === undefined) return "STALE";
  const age = (Date.parse(checkedAt) - Date.parse(asOf)) / MS_PER_DAY;
  if (!Number.isFinite(age)) return "STALE";
  return age <= maxAgeDays ? "FRESH" : "STALE";
}

export interface SourceOptions {
  checkedAt: string;
  asOf?: string;
  /** Only a URL actually retrieved from, or a fixed documented endpoint. Never constructed. */
  url?: string;
  snapshotId?: string;
  failures?: ValidationFailure[];
  nameOverride?: string;
}

/** Build a SourceRef from a sources.json entry. Unverified entries add SOURCE_UNVERIFIED (C8/C11). */
export function sourceRef(id: string, validationClass: ValidationClass, opts: SourceOptions): SourceRef {
  const e = sourceEntry(id);
  const failures = [...(opts.failures ?? [])];
  if (!isSourceVerified(id) && !failures.includes("SOURCE_UNVERIFIED")) failures.push("SOURCE_UNVERIFIED");
  if (opts.url && e.tier === "PRIMARY_OFFICIAL") {
    const host = URL.canParse(opts.url) ? new URL(opts.url).hostname : "";
    if (!e.official_hosts.includes(host) && !failures.includes("SOURCE_UNVERIFIED")) failures.push("SOURCE_UNVERIFIED");
  }
  return {
    name: opts.nameOverride ?? e.name,
    tier: e.tier as SourceTier,
    validationClass,
    url: opts.url,
    snapshotId: opts.snapshotId,
    asOf: opts.asOf,
    checkedAt: opts.checkedAt,
    maxAgeDays: e.max_age_days,
    freshness: computeFreshness(validationClass, opts.checkedAt, opts.asOf, e.max_age_days),
    validation: { passed: failures.length === 0, failures },
  };
}

/** Source for a deterministic rule implemented in this codebase. */
export function ruleSource(
  name: string,
  checkedAt: string,
  opts: { ruleBasisId?: string; hashOk?: boolean } = {},
): SourceRef {
  const failures: ValidationFailure[] = [];
  if (opts.hashOk === false) failures.push("HASH_MISMATCH");
  if (opts.ruleBasisId && !isRuleBasisVerified(opts.ruleBasisId)) failures.push("RULE_BASIS_UNVERIFIED");
  return {
    name,
    tier: "CURATED_INTERNAL",
    validationClass: "DETERMINISTIC_RULE",
    checkedAt,
    freshness: "NOT_APPLICABLE",
    validation: { passed: failures.length === 0, failures },
  };
}

export const VERIFICATION_BY_PROVENANCE: Record<Provenance, VerificationStatus> = {
  REGISTRY_LOOKUP: "VERIFIED_FACT",
  DETERMINISTIC_RULE: "VERIFIED_FACT",
  THIRD_PARTY_API: "VERIFIED_FACT",
  COMMUNITY_REPORT: "USER_PROVIDED_CLAIM",
  CALLBACK_REPLY: "USER_PROVIDED_CLAIM",
  SIMILARITY_MATCH: "AI_INFERENCE",
  LLM_ANALYSIS: "AI_INFERENCE",
};

export interface EvidenceSpec {
  code: string;
  checkId: string;
  severity: Severity;
  provenance: Provenance;
  findingKind: "absence" | "presence";
  claimDependent?: boolean;
  claim?: Partial<EvidenceClaim>;
  finding: string;
  source: SourceRef;
  limitations: string[];
  params?: Record<string, string | number>;
  syntheticOnly?: boolean;
  informational?: boolean;
}

/** Evidence with uncapped severity. provenance.applyCaps() sets severity, capReasons and reliability. */
export function makeEvidence(spec: EvidenceSpec, input: InputValue): Evidence {
  return {
    code: spec.code,
    checkId: spec.checkId,
    uncappedSeverity: spec.severity,
    severity: spec.severity,
    capReasons: [],
    provenance: spec.provenance,
    verificationStatus: VERIFICATION_BY_PROVENANCE[spec.provenance],
    findingKind: spec.findingKind,
    claimDependent: spec.claimDependent ?? false,
    syntheticOnly: spec.syntheticOnly,
    informational: spec.informational ?? false,
    claim: {
      text: spec.claim?.text ?? "",
      quote: spec.claim?.quote,
      quoteVerified: spec.claim?.quoteVerified ?? false,
      origin: spec.claim?.origin ?? input.origin,
      establishedBy: spec.claim?.establishedBy ?? "none",
    },
    finding: spec.finding,
    source: spec.source,
    reliability: "QUALIFIED",
    limitations: spec.limitations,
    params: spec.params ?? {},
  };
}

export function result(
  checkId: string,
  checkVersion: string,
  input: InputValue,
  status: CheckStatus,
  opts: {
    valueSensitive: boolean;
    source?: SourceRef;
    evidence?: Evidence[];
    errorCode?: string;
    resolvedFrom?: string;
    identityUnresolved?: boolean;
  },
): CheckResult {
  // An unusable validation failure always means ERROR with no evidence (§6.3a.3).
  const unusable = opts.source?.validation.failures.some((f) =>
    ["HASH_MISMATCH", "NO_ACTIVE_SNAPSHOT", "TRANSPORT_ERROR", "SCHEMA_INVALID", "RESPONSE_SUBJECT_MISMATCH", "MODEL_NOT_CONFIGURED", "EMBEDDING_MODEL_MISMATCH", "KEY_UNAVAILABLE", "DELIVERY_FAILED"].includes(f),
  );
  return {
    checkId,
    checkVersion,
    input,
    status: unusable ? "ERROR" : status,
    required: false,
    valueSensitive: opts.valueSensitive,
    source: opts.source,
    errorCode: unusable ? (opts.errorCode ?? opts.source?.validation.failures[0]) : opts.errorCode,
    evidence: unusable ? [] : (opts.evidence ?? []),
    resolvedFrom: opts.resolvedFrom,
    identityUnresolved: opts.identityUnresolved,
  };
}

/** The whole-message pseudo-input used by text rules (otp_request, tactic_analysis, ...). */
export function messageInput(origin: InputValue["origin"]): InputValue {
  return { kind: "text", value: "(message)", origin, confirmation: "NOT_REQUIRED" };
}

export function inputRef(input: InputValue): string {
  return `${input.kind}:${input.value}`;
}
