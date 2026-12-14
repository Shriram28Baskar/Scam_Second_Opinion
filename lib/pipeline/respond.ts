// Presentation (§6.3a.11, §7.2, §7.3, §9). Turns an AnalysisResult into user
// text. Rules: "Proof" only for DIRECT HARD evidence; everything else is a
// warning sign, hedged unless DIRECT; never the word "safe"; a "Couldn't check"
// line per incomplete required check; a "Conflicting signals" line per
// contradiction; LLM benign_explanation is never shown; weights are never shown.

import { t } from "../i18n";
import { redact } from "../security/redact";
import type { AnalysisResult, EmergencyKind, Evidence, Language, Verdict } from "./types";
import { SEVERITY_RANK } from "./provenance";

/**
 * The i18n key for an emergency line by trigger ("emergency", "todo.emergency", "guardian.emergencyReason").
 * No kind (a session or alert stored before kinds existed) keeps the original digital-arrest wording.
 */
export function emergencyKey(kind: EmergencyKind | undefined, base = "emergency"): string {
  return !kind || kind === "video_call" ? base : `${base}.${kind}`;
}

export interface ReportLine {
  code: string;
  text: string;
  reliability: Evidence["reliability"];
  severity: Evidence["severity"];
  /** Machine-readable finding scoped to its source, for "Tell me more". */
  finding: string;
  source: { name: string; asOf?: string; url?: string; snapshotId?: string };
  limitations: string[];
}

export interface Report {
  verdict: Verdict;
  language: Language;
  title: string;
  body: string;
  /** Elder-side: at most 2 reasons (§7.3). */
  reasons: string[];
  action: string;
  emergency?: string;
  proof: ReportLine[];
  warningSigns: ReportLine[];
  couldntCheck: string[];
  conflicting: string[];
  pendingConfirmation: { kind: string; value: string }[];
  /** Localised confirm-question texts (§6.3a.4); present only when a question is pending. */
  confirmPrompt?: { question: string; yes: string; no: string; skip: string; typeHint: string };
  readFromImageLabel: string;
  /** Localised section labels for the web report (so a Hindi verdict isn't framed in English). */
  labels: { more: string; proof: string; warningSigns: string; couldntCheck: string; conflicting: string };
  paidHelp: string;
  footer: string;
}

function evidenceText(e: Evidence, lang: Language): string {
  const params = Object.fromEntries(Object.entries(e.params).map(([k, v]) => [k, typeof v === "string" ? redact(v) : v]));
  if (e.checkId === "tactic_analysis") {
    const code = String(e.params.tactic ?? e.code.replace(/^TACTIC_/, ""));
    return t(lang, "ui.aiHedge", { text: t(lang, `tactic.${code}`) });
  }
  if (e.checkId === "script_similarity") {
    // AI inference (§6.3): always the AI hedge, with the localised type name.
    return t(lang, "ui.aiHedge", { text: t(lang, "evidence.SCRIPT_MATCH", { type: t(lang, `scamType.${String(e.params.type)}`) }) });
  }
  const base = t(lang, `evidence.${e.code}`, params);
  if (e.reliability === "DIRECT" || e.informational || e.severity === "REASSURING") return base;
  return t(lang, "ui.hedge", { text: base });
}

function line(e: Evidence, lang: Language): ReportLine {
  return {
    code: e.code,
    text: evidenceText(e, lang),
    reliability: e.reliability,
    severity: e.severity,
    finding: redact(e.finding),
    source: { name: e.source.name, asOf: e.source.asOf, url: e.source.url, snapshotId: e.source.snapshotId },
    limitations: e.limitations.map((k) => t(lang, k)),
  };
}

const rank = (e: Evidence) => (e.severity === "REASSURING" ? 0 : SEVERITY_RANK[e.severity] + (e.reliability === "DIRECT" ? 0.5 : 0));

function chooseAction(evidence: Evidence[], lang: Language): string {
  const codes = new Set(evidence.map((e) => e.code));
  if (codes.has("SIDELOAD_APP") || codes.has("REMOTE_ACCESS_REQUEST")) return t(lang, "action.dontInstall");
  if (codes.has("TACTIC_FAMILY_IMPERSONATION")) return t(lang, "action.callFamily");
  if (codes.has("LOOKALIKE_DOMAIN") || codes.has("SAFE_BROWSING_HIT") || codes.has("FAKE_GOV_DOMAIN")) return t(lang, "action.dontClick");
  return t(lang, "action.dontPay");
}

export function buildReport(r: AnalysisResult, lang: Language = r.language): Report {
  const shown = r.evidence.filter((e) => e.severity !== "REASSURING" || r.verdict !== "NO_SIGNS_FOUND");
  const proofEv = shown.filter((e) => !e.informational && e.reliability === "DIRECT" && e.severity === "HARD");
  const warnEv = shown.filter((e) => !proofEv.includes(e)).sort((a, b) => rank(b) - rank(a));
  const proof = proofEv.map((e) => line(e, lang));
  const warningSigns = warnEv.map((e) => line(e, lang));
  const couldntCheckKeys = [...new Set(r.coverage.incomplete.map((i) => `missing.${i.checkId}`))];
  const evidenceReasons = [...proofEv, ...warnEv.filter((e) => e.severity !== "REASSURING")].slice(0, 2).map((e) => evidenceText(e, lang));
  // A "can't confirm" answer must say why: fall back to the first thing we couldn't check.
  const reasons = evidenceReasons.length === 0 && r.verdict === "CANT_VERIFY" && couldntCheckKeys.length ? [t(lang, couldntCheckKeys[0])] : evidenceReasons;
  return {
    verdict: r.verdict,
    language: lang,
    title: t(lang, `verdict.${r.verdict}.title`),
    body: t(lang, `verdict.${r.verdict}.body`),
    reasons,
    action: r.verdict === "NO_SIGNS_FOUND" ? "" : chooseAction(r.evidence, lang),
    emergency: r.emergency ? t(lang, emergencyKey(r.emergencyKind)) : undefined,
    proof,
    warningSigns,
    couldntCheck: couldntCheckKeys.map((k) => t(lang, k)),
    conflicting: [...new Set(r.contradictions.map((c) => t(lang, `contradiction.${c.kind}`)))],
    pendingConfirmation: (r.pendingConfirmation ?? []).map((i) => ({ kind: i.kind, value: redact(i.value) })),
    confirmPrompt: r.pendingConfirmation?.length
      ? { question: t(lang, "ui.confirmQuestion"), yes: t(lang, "ui.confirmYes"), no: t(lang, "ui.confirmNo"), skip: t(lang, "ui.confirmSkip"), typeHint: t(lang, "ui.confirmTypeHint") }
      : undefined,
    readFromImageLabel: t(lang, "ui.readFromImage"),
    labels: { more: t(lang, "btn.more"), proof: t(lang, "ui.proof"), warningSigns: t(lang, "ui.warningSigns"), couldntCheck: t(lang, "ui.couldntCheck"), conflicting: t(lang, "ui.conflicting") },
    paidHelp: t(lang, "ui.paid"),
    footer: t(lang, "ui.footer"),
  };
}
