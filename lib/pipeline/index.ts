// Pipeline orchestrator: analyze(input, deps) → AnalysisResult.
// The bot, the web checker and the eval all call this one function.
// All I/O is injected through `deps`, so tests and eval run offline.

import { establishClaims, isEstablished, withLlmClaim, type Claims } from "./claims";
import { EXTRACTOR_VERSION, extractEntities } from "./extract";
import { detectLanguage, normalizeText } from "./normalize";
import { capAll, computeCoverage, findContradictions, markRequired, missingEvidence } from "./provenance";
import { emergencyKindOf, fuse, FUSION_VERSION, type FusionOutput } from "./fuse";
import { analyzeTactics, TACTICS_VERSION } from "./tactics";
import { PROMPT_VERSION } from "./prompts";
import { inputRef, result } from "./checks/common";
import { checkFakeGovDomain, checkOtpRequest, checkPhoneOrigin, checkRemoteAccess, checkSideload, checkUpiValidRule, RULES_VERSION } from "./checks/rules";
import { checkLookalike, LOOKALIKE_VERSION } from "./checks/lookalike";
import { checkRbiAlertList, checkSebiRegister, onceSnapshotStore, REGISTRY_VERSION, sebiClaimWithoutNumber, type RegistryStore } from "./checks/registry";
import { checkDomainAge, checkSafeBrowsing, NETWORK_VERSION, resolveRedirects, type FetchLike } from "./checks/network";
import { checkScriptSimilarity } from "./checks/scripts";
import type { ScriptMatcher } from "../scripts/matcher";
import type { HopFetcher } from "../security/ssrf";
import type { LlmProvider } from "../llm/provider";
import manifest from "../../data/manifest.json";
import type { AnalysisResult, CheckResult, Confirmation, InputValue, Language, LlmSummary, Tactic } from "./types";

export const PIPELINE_VERSION = "pipeline-1.0.0";
export const EVIDENCE_SCHEMA_VERSION = "evidence-1.0.0";

export interface AnalyzeInput {
  text: string;
  origin?: "message_text" | "ocr" | "stt";
  /** Confirmation outcomes for model-read values, keyed by `${kind}:${value}`. */
  confirmations?: Record<string, Confirmation>;
  /**
   * Values the user typed after answering "No" to a confirm question (§6.3a.4). Each is run through
   * the same deterministic extractors with origin `user_typed_correction`. Add-only (P5).
   */
  corrections?: string[];
  /**
   * Text the user typed next to a screenshot or voice note (a caption). Analysed with origin
   * message_text alongside the model-read text, so its links and numbers need no confirmation. Add-only.
   */
  supplementText?: string;
  /** Reply-language preference; defaults to the detected language. */
  language?: Language;
  /**
   * The message came with an attachment whose content we did not read (e.g. a PDF). Adds a required
   * `document_content` check that couldn't run, so coverage stays incomplete: never NO_SIGNS_FOUND (G3).
   */
  unreadAttachment?: boolean;
}

export const MAX_CORRECTIONS = 5;
export const ATTACHMENT_CHECK_VERSION = "attachment-1.0.0";

export interface AnalyzeDeps {
  providers: LlmProvider[];
  registry: RegistryStore;
  fetch: FetchLike;
  hop: HopFetcher;
  safeBrowsingKey?: string;
  /** Scam-script similarity (§6.3). Absent → the check is ERROR MODEL_NOT_CONFIGURED (not required). */
  scripts?: ScriptMatcher;
  now?: () => Date;
}

const SHORTENER_SKIPPED = new Set(["lookalike_domain", "safe_browsing", "sideload_app", "rbi_alert_list", "fake_gov_domain"]);

/** Add llm_only claims (raise-only) from verified tactics and scam type. Deterministic claims are never removed. */
function llmClaims(base: Claims, tactics: Tactic[], llm: LlmSummary): Claims {
  const c = { ...base };
  const auth = tactics.find((t) => t.code === "AUTHORITY_IMPERSONATION" || t.code === "VIDEO_CALL_CUSTODY");
  if (auth) c.government = withLlmClaim(c.government, auth.quote);
  const invest = tactics.find((t) => t.code === "GUARANTEED_RETURNS" || t.code === "UNREALISTIC_RETURNS");
  if (invest) c.investment = withLlmClaim(c.investment, invest.quote);
  if (llm.status === "OK" && (llm.scamType === "stock_tip_group" || llm.scamType === "forex_crypto_platform") && tactics[0]) {
    c.investment = withLlmClaim(c.investment, tactics[0].quote);
  }
  const kyc = tactics.find((t) => t.code === "KYC_BLOCK_THREAT");
  if (kyc) c.kycBanking = withLlmClaim(c.kycBanking, kyc.quote);
  return c;
}

function ruleChecks(text: string, inputs: InputValue[], urls: InputValue[], claims: Claims, origin: InputValue["origin"], at: string): CheckResult[] {
  return [
    checkOtpRequest(text, origin, at),
    checkRemoteAccess(text, origin, at),
    ...checkSideload(text, urls, claims, origin, at),
    ...checkPhoneOrigin(inputs.filter((i) => i.kind === "phone"), claims, at),
    ...checkUpiValidRule(inputs.filter((i) => i.kind === "upi"), claims, at),
    ...checkFakeGovDomain(urls, claims, at),
    ...checkLookalike(urls, text, at),
  ];
}

export interface Evaluation extends FusionOutput {
  checks: CheckResult[];
  coverage: AnalysisResult["coverage"];
  contradictions: AnalysisResult["contradictions"];
}

/** Steps 7: required → caps → coverage → contradictions → fusion. Pure; re-run for confirm decisions. */
export function evaluate(raw: CheckResult[], tactics: Tactic[], llm: LlmSummary | undefined): Evaluation {
  const checks = capAll(markRequired(raw));
  const coverage = computeCoverage(checks);
  const contradictions = findContradictions(checks, tactics, llm);
  const fused = fuse({ evidence: checks.flatMap((c) => c.evidence), coverage, contradictions, tactics, llm });
  return { ...fused, checks, coverage, contradictions };
}

function withConfirmation(results: CheckResult[], refs: Set<string>, refOf: (i: InputValue) => string = inputRef): CheckResult[] {
  return results.map((r) => (refs.has(refOf(r.input)) ? { ...r, input: { ...r.input, confirmation: "CONFIRMED" as const } } : r));
}

export async function analyze(req: AnalyzeInput, deps: AnalyzeDeps): Promise<AnalysisResult> {
  const at = (deps.now ? deps.now() : new Date()).toISOString();
  const origin = req.origin ?? "message_text";
  const supplement = req.supplementText ? normalizeText(req.supplementText).slice(0, 1000) : "";
  // Keyword rules, claims and the LLM see both texts; extracted values keep their own origin.
  const text = supplement ? `${normalizeText(req.text)}\n${supplement}` : normalizeText(req.text);
  const modelReadText = normalizeText(req.text);
  const language = req.language ?? detectLanguage(text).language;

  const extraction = extractEntities(modelReadText, origin);
  const supplementInputs = supplement ? extractEntities(supplement, "message_text").inputs : [];
  const typed = (req.corrections ?? [])
    .slice(0, MAX_CORRECTIONS)
    .flatMap((t) => extractEntities(normalizeText(t).slice(0, 500), "user_typed_correction").inputs);
  const inputs = [
    ...extraction.inputs.map((i) => {
      const c = req.confirmations?.[inputRef(i)];
      return c ? { ...i, confirmation: c } : i;
    }),
    ...supplementInputs,
    ...typed,
  ];
  // "No" to a confirm question: checks on that value still run (so they stay required and coverage
  // stays incomplete) but become SKIPPED with no evidence (§6.3a.4).
  const rejected = new Set(inputs.filter((i) => i.confirmation === "REJECTED").map(inputRef));
  const claims = establishClaims(text);

  // LLM analysis runs in parallel with network checks.
  const tacticPromise = analyzeTactics(text, deps.providers, at, origin);
  // Script similarity is AI inference: full path only, never FLOOR₀ (§6.5).
  const scriptPromise = checkScriptSimilarity(text, origin, deps.scripts, at);

  // Redirects first: downstream URL checks run on the final URL (§6.3).
  const rawUrls = inputs.filter((i) => i.kind === "url");
  const redirects = await Promise.all(rawUrls.map((u) => resolveRedirects(u, deps.hop, at)));
  const finals: InputValue[] = redirects.map((r, i) => (r.finalUrl ? { ...rawUrls[i], value: r.finalUrl } : rawUrls[i]));
  // URL checks run on the final URL AND on the URL actually sent when it redirected: a cloaking site
  // can redirect our fetcher to the real bank while serving victims a phishing page (raise-only).
  const redirectedOriginals = rawUrls.filter((_, i) => !!redirects[i].finalUrl);
  const urls: InputValue[] = [...finals, ...redirectedOriginals];
  const unresolvedShort = new Set(redirects.flatMap((r, i) => (r.shortenerUnresolved ? [inputRef(finals[i])] : [])));
  const resolvedFrom = new Map(redirects.flatMap((r, i) => (r.finalUrl ? [[inputRef(finals[i]), rawUrls[i].value] as const] : [])));
  /** The ref of the value the user saw: a final URL maps back to the URL in the message. */
  const sourceRefOf = (i: InputValue) => {
    const ref = inputRef(i);
    const from = resolvedFrom.get(ref);
    return from !== undefined ? `url:${from}` : ref;
  };

  const regNos = inputs.filter((i) => i.kind === "sebi_reg_no");
  const [domainAge, safeBrowsing, tactic, scriptCheck] = await Promise.all([
    checkDomainAge(urls, deps.fetch, at),
    checkSafeBrowsing(urls, deps.safeBrowsingKey, deps.fetch, at),
    tacticPromise,
    scriptPromise,
  ]);
  const claimedNames = tactic.claimedInputs; // origin llm_extracted (C5)
  const registry = onceSnapshotStore(deps.registry); // both paths see the same snapshots
  const [sebiFull, sebiDet, rbiFull, rbiDet] = await Promise.all([
    checkSebiRegister(regNos, claimedNames, registry, at),
    checkSebiRegister(regNos, [], registry, at),
    checkRbiAlertList([...urls, ...claimedNames.filter((c) => c.kind === "org_name")], registry, at),
    checkRbiAlertList(urls, registry, at),
  ]);

  const fullClaims = llmClaims(claims, tactic.tactics, tactic.llm);
  const sebiNoNumber = (c: Claims): CheckResult[] =>
    regNos.length === 0 && c.sebiKeyword.establishedBy !== "none" ? [sebiClaimWithoutNumber({ kind: "text", value: "(sebi claim)", origin, confirmation: "NOT_REQUIRED" }, c.sebiKeyword.quote ?? "", at)] : [];

  const shared = [...redirects.map((r) => r.result), ...domainAge, ...safeBrowsing];
  const applyShortenerRule = (rs: CheckResult[]) =>
    rs.map((r) => {
      const ref = inputRef(r.input);
      const withFrom = resolvedFrom.has(ref) ? { ...r, resolvedFrom: resolvedFrom.get(ref) } : r;
      if (rejected.has(ref) || rejected.has(`url:${resolvedFrom.get(ref) ?? ""}`)) {
        return { ...withFrom, status: "SKIPPED" as const, errorCode: "INPUT_REJECTED_BY_USER", evidence: [], identityUnresolved: false };
      }
      return unresolvedShort.has(ref) && SHORTENER_SKIPPED.has(r.checkId) ? { ...withFrom, status: "SKIPPED" as const, errorCode: "SHORTENER_UNRESOLVED", evidence: [] } : withFrom;
    });

  const unread: CheckResult[] = req.unreadAttachment
    ? [result("document_content", ATTACHMENT_CHECK_VERSION, { kind: "document", value: "(attachment)", origin: "message_metadata", confirmation: "NOT_REQUIRED" }, "ERROR", { valueSensitive: false, errorCode: "CONTENT_NOT_READ" })]
    : [];
  shared.push(...unread);
  const rawFull = applyShortenerRule([...ruleChecks(text, inputs, urls, fullClaims, origin, at), ...shared, ...sebiFull, ...sebiNoNumber(fullClaims), ...rbiFull, tactic.result, scriptCheck]);
  // FLOOR₀: all model content removed, model availability held (§6.5).
  const tacticNoContent: CheckResult = { ...tactic.result, evidence: [] };
  const rawDet = applyShortenerRule([...ruleChecks(text, inputs, urls, claims, origin, at), ...shared, ...sebiDet, ...sebiNoNumber(claims), ...rbiDet, tacticNoContent]);

  const full = evaluate(rawFull, tactic.tactics, tactic.llm);
  const det = evaluate(rawDet, [], undefined);

  // Confirm-question decision (§6.3a.4): ask only when confirming would change the verdict.
  const pendingInputs = inputs.filter((i) => (i.origin === "ocr" || i.origin === "stt") && i.confirmation === "PENDING");
  let pendingConfirmation: InputValue[] | undefined;
  if (pendingInputs.length) {
    const refs = new Set(pendingInputs.map(inputRef));
    const confirmed = evaluate(withConfirmation(rawFull, refs, sourceRefOf), tactic.tactics, tactic.llm);
    if (confirmed.verdict !== full.verdict) {
      const affecting = new Set(full.checks.filter((c) => c.valueSensitive && refs.has(sourceRefOf(c.input))).map((c) => sourceRefOf(c.input)));
      pendingConfirmation = pendingInputs.filter((i) => affecting.has(inputRef(i)));
    }
  }

  const checkVersions: Record<string, string> = {};
  for (const c of full.checks) checkVersions[c.checkId] = c.checkVersion;
  const snapshotIds = [...new Set(full.checks.map((c) => c.source?.snapshotId).filter((s): s is string => !!s))];

  return {
    verdict: full.verdict,
    riskScore: full.riskScore,
    floor: full.floor,
    floor0: det.floor,
    modelAdjusted: full.modelAdjusted,
    emergency: full.emergency,
    emergencyKind: full.emergency
      ? (emergencyKindOf(tactic.tactics, full.checks.flatMap((c) => c.evidence), isEstablished(claims.government)) ?? "secrecy")
      : undefined,
    checks: full.checks,
    evidence: full.checks.flatMap((c) => c.evidence),
    tactics: tactic.tactics,
    llm: tactic.llm,
    coverage: full.coverage,
    contradictions: full.contradictions,
    missingEvidence: missingEvidence(full.checks),
    pendingConfirmation,
    language,
    versions: {
      pipelineVersion: PIPELINE_VERSION,
      promptVersion: PROMPT_VERSION,
      fusionVersion: FUSION_VERSION,
      extractorVersion: EXTRACTOR_VERSION,
      checkVersions: { ...checkVersions, rules: RULES_VERSION, lookalike: LOOKALIKE_VERSION, registry: REGISTRY_VERSION, network: NETWORK_VERSION, tactics: TACTICS_VERSION },
      registrySnapshotIds: snapshotIds,
      curatedFileHashes: (manifest as { files: Record<string, string> }).files,
      scriptLibraryVersion: deps.scripts?.libraryVersion,
      embeddingModel: deps.scripts?.embeddingModel,
      llm: tactic.llm.provider && tactic.llm.modelId ? { provider: tactic.llm.provider, modelId: tactic.llm.modelId } : undefined,
      evidenceSchemaVersion: EVIDENCE_SCHEMA_VERSION,
    },
  };
}
