// Guardian alert content (spec §7.2, §6.3a.11). Built from the same Report the elder's reply uses
// (lib/pipeline/respond.ts), so the presentation rules hold in one place:
//   * Proof = DIRECT HARD evidence only; everything else is a Warning sign, hedged unless DIRECT.
//   * Couldn't check = every incomplete required check (omitted when empty).
//   * Conflicting signals = every contradiction (omitted when empty).
//   * Never the LLM's benign_explanation (it isn't in the Report), never scores or weights.
//   * Summary + evidence only. Raw forwarded text appears only when the elder allowed it at setup
//     (share_raw_content), and then redacted and clipped.
// The content is stored (alerts.content) in the guardian's language, so re-alerts and
// [See details] don't need the original message.

import { t } from "../i18n";
import { buildReport, emergencyKey } from "../pipeline/respond";
import type { AnalysisResult, EmergencyKind, Evidence, Language, Verdict } from "../pipeline/types";
import { redact, redactEvidence } from "../security/redact";
import type { AlertLevel } from "./store";

export type InputKind = "text" | "image" | "audio" | "paid" | "manual";

/** What survives from a check for alerting later ([Tell <guardian>] can come minutes after the verdict). */
export interface AlertSeed {
  verdict: Verdict;
  emergency: boolean;
  /** Chooses the emergency wording only; absent on seeds stored before it existed. */
  emergencyKind?: EmergencyKind;
  language: Language;
  inputKind: InputKind;
  checkedAt: number;
  evidence: Evidence[];
  incomplete: string[];
  contradictions: string[];
  /** Redacted, clipped forwarded text: present only when the circle allows raw sharing. */
  excerpt?: string;
  /** The stored case this verdict joined (G2); alerts raised from it carry alerts.case_id. */
  caseId?: string;
}

export interface AlertContent {
  v: 1;
  lang: Language;
  level: AlertLevel;
  verdict: Verdict | null;
  emergency: boolean;
  emergencyKind?: EmergencyKind;
  paid: boolean;
  elderName: string | null;
  elderLang: Language;
  inputKind: InputKind;
  checkedAt: number;
  proof: string[];
  warning: string[];
  couldnt: string[];
  conflicting: string[];
  told: string;
  excerpt?: string;
  /** Golden-hour details the elder chose to give (§7.5), already redacted. */
  paidDetails?: string[];
  reminder?: boolean;
  /** G4: the redacted seed it was rendered from, so a re-alert can be re-rendered in another guardian's language. */
  seed?: AlertSeed;
}

export const MAX_EXCERPT = 300;

export function seedFromResult(r: AnalysisResult, inputKind: InputKind, checkedAt: number, rawText: string | undefined, shareRaw: boolean): AlertSeed {
  return {
    verdict: r.verdict,
    emergency: r.emergency,
    emergencyKind: r.emergencyKind,
    language: r.language,
    inputKind,
    checkedAt,
    evidence: redactEvidence(r.evidence), // the seed is stored (chat session, alerts.content)
    incomplete: [...new Set(r.coverage.incomplete.map((i) => i.checkId))],
    contradictions: [...new Set(r.contradictions.map((c) => c.kind))],
    excerpt: shareRaw && rawText ? redact(rawText).replace(/\s+/g, " ").trim().slice(0, MAX_EXCERPT) : undefined,
  };
}

/** The Report for a seed, without re-running the pipeline. */
function reportFor(seed: AlertSeed, lang: Language) {
  const r = {
    verdict: seed.verdict,
    emergency: seed.emergency,
    emergencyKind: seed.emergencyKind,
    evidence: seed.evidence,
    coverage: { complete: seed.incomplete.length === 0, incomplete: seed.incomplete.map((checkId) => ({ checkId })) },
    contradictions: seed.contradictions.map((kind) => ({ kind })),
    language: seed.language,
  } as unknown as AnalysisResult;
  return buildReport(r, lang);
}

const line = (l: { text: string; source: { name: string; asOf?: string } }) => `${l.text} (${l.source.name}${l.source.asOf ? `, ${l.source.asOf.slice(0, 10)}` : ""})`;

/** Stored content budget: alerts.content has CHECK pg_column_size(content) < 32768 (0004). */
export const MAX_CONTENT_BYTES = 24_000;

export function contentFromSeed(seed: AlertSeed, level: AlertLevel, guardianLang: Language, elderName: string | null, elderLang: Language, told: string): AlertContent {
  const report = reportFor(seed, guardianLang);
  const content: AlertContent = {
    v: 1,
    lang: guardianLang,
    level,
    verdict: seed.verdict,
    emergency: seed.emergency,
    emergencyKind: seed.emergencyKind,
    paid: false,
    elderName,
    elderLang,
    inputKind: seed.inputKind,
    checkedAt: seed.checkedAt,
    proof: report.proof.map(line),
    warning: report.warningSigns.filter((w) => w.severity !== "REASSURING").map(line),
    couldnt: report.couldntCheck,
    conflicting: report.conflicting,
    told,
    excerpt: seed.excerpt,
    seed: { ...seed, evidence: redactEvidence(seed.evidence), caseId: undefined },
  };
  // Without the seed a re-alert is resent as rendered (in this guardian's language) instead of failing to store.
  if (Buffer.byteLength(JSON.stringify(content)) > MAX_CONTENT_BYTES) delete content.seed;
  return content;
}

export function paidContent(guardianLang: Language, elderName: string | null, elderLang: Language, at: number, told: string, details: string[] = []): AlertContent {
  return { v: 1, lang: guardianLang, level: "URGENT", verdict: null, emergency: false, paid: true, elderName, elderLang, inputKind: "paid", checkedAt: at, proof: [], warning: [], couldnt: [], conflicting: [], told, paidDetails: details.length ? details : undefined };
}

/** Parse stored content defensively (it round-trips through jsonb). */
export function asContent(raw: Record<string, unknown>): AlertContent | null {
  if (raw.v !== 1 || typeof raw.lang !== "string" || typeof raw.checkedAt !== "number") return null;
  const arr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const lang = (["en", "hi", "ta"].includes(raw.lang) ? raw.lang : "en") as Language;
  return {
    v: 1,
    lang,
    level: (["URGENT", "HIGH", "INFO"].includes(raw.level as string) ? raw.level : "HIGH") as AlertLevel,
    verdict: (["SCAM", "LIKELY_SCAM", "CANT_VERIFY", "NO_SIGNS_FOUND"].includes(raw.verdict as string) ? raw.verdict : null) as Verdict | null,
    emergency: raw.emergency === true,
    emergencyKind: (["video_call", "remote_access", "official_secrecy", "secrecy"].includes(raw.emergencyKind as string) ? (raw.emergencyKind as EmergencyKind) : undefined),
    paid: raw.paid === true,
    elderName: typeof raw.elderName === "string" ? raw.elderName : null,
    elderLang: (["en", "hi", "ta"].includes(raw.elderLang as string) ? raw.elderLang : "en") as Language,
    inputKind: (["text", "image", "audio", "paid", "manual"].includes(raw.inputKind as string) ? raw.inputKind : "text") as InputKind,
    checkedAt: raw.checkedAt,
    proof: arr(raw.proof),
    warning: arr(raw.warning),
    couldnt: arr(raw.couldnt),
    conflicting: arr(raw.conflicting),
    told: typeof raw.told === "string" ? raw.told : "",
    excerpt: typeof raw.excerpt === "string" ? raw.excerpt : undefined,
    paidDetails: arr(raw.paidDetails).length ? arr(raw.paidDetails) : undefined,
    reminder: raw.reminder === true,
    seed: asSeed(raw.seed),
  };
}

const VERDICTS = ["SCAM", "LIKELY_SCAM", "CANT_VERIFY", "NO_SIGNS_FOUND"];
/** A stored seed, or undefined when it is missing or malformed (the alert is then resent as rendered). */
function asSeed(raw: unknown): AlertSeed | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const s = raw as Record<string, unknown>;
  const strs = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null);
  const incomplete = strs(s.incomplete);
  const contradictions = strs(s.contradictions);
  if (!VERDICTS.includes(s.verdict as string) || typeof s.checkedAt !== "number" || !Array.isArray(s.evidence) || !incomplete || !contradictions) return undefined;
  return {
    verdict: s.verdict as Verdict,
    emergency: s.emergency === true,
    emergencyKind: (["video_call", "remote_access", "official_secrecy", "secrecy"].includes(s.emergencyKind as string) ? (s.emergencyKind as EmergencyKind) : undefined),
    language: (["en", "hi", "ta"].includes(s.language as string) ? s.language : "en") as Language,
    inputKind: (["text", "image", "audio", "paid", "manual"].includes(s.inputKind as string) ? s.inputKind : "text") as InputKind,
    checkedAt: s.checkedAt,
    evidence: s.evidence as Evidence[],
    incomplete,
    contradictions,
    excerpt: typeof s.excerpt === "string" ? s.excerpt : undefined,
  };
}

/** The same alert for a guardian with another language (G4): re-rendered from the seed; paid alerts only relabel. */
export function inLanguage(c: AlertContent, lang: Language): AlertContent {
  if (c.lang === lang) return c;
  if (c.paid) return { ...c, lang };
  if (!c.seed) return c; // stored before G4: resent as rendered
  return { ...contentFromSeed(c.seed, c.level, lang, c.elderName, c.elderLang, c.told), reminder: c.reminder };
}

export const elderLabel = (c: Pick<AlertContent, "elderName" | "lang">) => c.elderName ?? t(c.lang, "guardian.elderFallback");

/** "14:02 IST". India only (the service's scope); the timezone is fixed, not inferred. */
export function timeLabel(at: number): string {
  return `${new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(at))} IST`;
}

function header(c: AlertContent): string {
  const p = { elder: elderLabel(c), language: t(c.lang, `lang.${c.elderLang}`) };
  if (c.paid) return t(c.lang, "guardian.header.paid", p);
  if (c.emergency) return t(c.lang, "guardian.header.emergency", p);
  if (c.inputKind === "manual" || c.level === "INFO") return t(c.lang, "guardian.header.info", p);
  return t(c.lang, "guardian.header.high", p);
}

export interface RenderOptions {
  /** Plaintext E.164 number, only if the elder shared it for this (§7.1). */
  callbackPhone: string | null;
  /** Section caps (interactive WhatsApp bodies are ≤ 1024 characters). Couldn't-check is never capped. */
  compact?: boolean;
}

/** Free-form alert text (inside the 24-hour window, and always on Telegram). */
export function renderAlert(c: AlertContent, o: RenderOptions): string {
  const L = c.lang;
  const out: string[] = [];
  if (c.reminder) out.push(t(L, "guardian.reminder"), "");
  out.push(header(c));
  const p = { elder: elderLabel(c), time: timeLabel(c.checkedAt) };
  out.push(t(L, `guardian.what.${c.inputKind}`, p));
  if (c.verdict) out.push(`${t(L, "guardian.verdictLabel")}: ${t(L, `guardian.verdict.${c.verdict}`)}`);
  const cap = (xs: string[], n: number) => (o.compact ? xs.slice(0, n).map((x) => ([...x].length > 180 ? [...x].slice(0, 179).join("") + "…" : x)) : xs);
  const section = (title: string, xs: string[]) => {
    if (xs.length) out.push("", `${title}:`, ...xs.map((x) => `• ${x}`));
  };
  section(t(L, "ui.proof"), cap(c.proof, 3));
  section(t(L, "ui.warningSigns"), cap(c.warning, 3));
  section(t(L, "ui.couldntCheck"), c.couldnt);
  section(t(L, "ui.conflicting"), cap(c.conflicting, 2));
  if (c.paidDetails?.length) section(t(L, "guardian.paidDetails"), c.paidDetails);
  if (c.excerpt) out.push("", `${t(L, "guardian.excerpt", p)}: "${c.excerpt}"`);
  if (c.told) out.push("", `${t(L, "guardian.told", p)}: "${c.told}"`);
  out.push("", o.callbackPhone ? t(L, "guardian.call", { ...p, phone: o.callbackPhone }) : t(L, "guardian.noPhone", p));
  return out.join("\n");
}

/** Template variables must be single-line; Meta's exact rule for newlines is not confirmed, so we flatten. */
const flat = (s: string, n: number) => {
  const x = s.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
  return [...x].length <= n ? x : [...x].slice(0, n - 1).join("") + "…";
};

/**
 * Body variables for the approved utility template (docs/guardian-templates.md):
 * {{1}} elder, {{2}} verdict, {{3}} main reason, {{4}} time, {{5}} callback number or "not shared".
 */
export function templateParams(c: AlertContent, callbackPhone: string | null): string[] {
  const L = c.lang;
  const verdict = c.paid ? t(L, "guardian.verdict.PAID") : c.verdict ? t(L, `guardian.verdict.${c.verdict}`) : "";
  const reason = c.paid ? t(L, "guardian.paidReason") : c.emergency ? t(L, emergencyKey(c.emergencyKind, "guardian.emergencyReason")) : (c.proof[0] ?? c.warning[0] ?? c.couldnt[0] ?? t(L, "guardian.seeDetails"));
  return [flat(elderLabel(c), 40), flat(verdict, 60), flat(reason, 200), timeLabel(c.checkedAt), callbackPhone ?? flat(t(L, "guardian.phoneNotShared"), 40)];
}
