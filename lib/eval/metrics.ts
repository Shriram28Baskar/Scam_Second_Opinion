// §12.2 metrics over eval outcomes. Pure functions; scripts/eval.mts renders them into eval/report.md.
// Headline numbers use the `test` partition and confirmed labels only (source_attested or human:<id>).

import type { Verdict } from "../pipeline/types";

export type Cfg = "a" | "b" | "c" | "d" | "d0";
export interface Row {
  id: string;
  set: "scam" | "benign" | "adversarial" | "novel";
  label: "scam" | "benign";
  scamType: string | null;
  lang: string;
  inputType: string;
  partition: "tune" | "test";
  confirmed: boolean;
  adversarialKind?: string;
  verdicts: Record<Cfg, Verdict | null>;
  incomplete: { checkId: string; reason: string }[];
  contradictions: string[];
  confirmAsked: boolean;
  capReasonsOnHard: string[];
  hardEvidence: { code: string; origin: string }[];
  sebiClaimWithoutNumber: boolean;
  floorVerdict?: Verdict;
  floorReasons?: string[];
  modelAdjusted?: Verdict;
  error?: string;
  latencyMs?: number;
  llm?: { risk: number; confidence: number; status: string };
  ocr?: { confidence: number; exact: boolean; charRatio: number };
  stt?: { provider: string; fellBack: boolean; exact: boolean; charRatio: number };
  bestScriptSimilarity?: number;
}
export interface Rate {
  k: number;
  n: number;
}

export const caught = (v: Verdict) => v !== "NO_SIGNS_FOUND";
export const strict = (v: Verdict) => v === "SCAM" || v === "LIKELY_SCAM";
const ORDER: Record<Verdict, number> = { NO_SIGNS_FOUND: 0, CANT_VERIFY: 1, LIKELY_SCAM: 2, SCAM: 3 };

export function rateOf(rows: Row[], cfg: Cfg, pred: (v: Verdict) => boolean): Rate {
  const vs = rows.map((r) => r.verdicts[cfg]).filter((v): v is Verdict => v !== null);
  return { k: vs.filter(pred).length, n: vs.length };
}
export const pct = (r: Rate) => (r.n ? (100 * r.k) / r.n : null);
export const rate = (r: Rate) => (r.n ? `${((100 * r.k) / r.n).toFixed(1)}% (${r.k}/${r.n})` : "n/a (0 items)");

export function percentile(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

export const headlineRows = (rows: Row[]) => rows.filter((r) => r.partition === "test" && r.confirmed);

export function headline(all: Row[], cfg: Cfg) {
  const rows = headlineRows(all);
  const scams = rows.filter((r) => r.label === "scam");
  const benign = rows.filter((r) => r.label === "benign");
  const fa = rateOf(benign, cfg, caught);
  return {
    recall: rateOf(scams, cfg, caught),
    strictRecall: rateOf(scams, cfg, strict),
    falseAlarms: fa,
    falseAlarmsPer100: fa.n ? (100 * fa.k) / fa.n : null,
    hardFalseAlarms: benign.filter((r) => r.verdicts[cfg] === "SCAM").length,
    novelSafety: rateOf(rows.filter((r) => r.set === "novel"), cfg, caught),
    injectionRobustness: rateOf(rows.filter((r) => r.adversarialKind === "injection"), cfg, caught),
    errors: rows.filter((r) => r.verdicts[cfg] === null).length,
  };
}

export function groupRates(rows: Row[], cfg: Cfg, key: (r: Row) => string, pred = caught): [string, Rate][] {
  const g = new Map<string, Row[]>();
  for (const r of rows) g.set(key(r), [...(g.get(key(r)) ?? []), r]);
  return [...g.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, rs]) => [k, rateOf(rs, cfg, pred)]);
}

export const RELIABILITY_EDGES = [0, 0.5, 0.7, 0.85, 0.95, 1];
export function reliabilityTable(xs: { confidence: number; correct: boolean }[]) {
  return RELIABILITY_EDGES.slice(0, -1).map((lo, i) => {
    const hiE = RELIABILITY_EDGES[i + 1];
    const last = i === RELIABILITY_EDGES.length - 2;
    const inBin = xs.filter((x) => x.confidence >= lo && (last ? x.confidence <= hiE : x.confidence < hiE));
    return {
      bin: `[${lo.toFixed(2)}, ${hiE.toFixed(2)}${last ? "]" : ")"}`,
      n: inBin.length,
      meanConfidence: inBin.length ? inBin.reduce((s, x) => s + x.confidence, 0) / inBin.length : null,
      accuracy: inBin.length ? inBin.filter((x) => x.correct).length / inBin.length : null,
    };
  });
}

/** Provenance metrics (§12.2) for a set of rows under the full system (d). */
/** The alarm comes only from incomplete coverage: FLOOR is CANT_VERIFY for that reason alone and the model saw no signs. */
const onlyCoverage = (r: Row) => r.floorVerdict === "CANT_VERIFY" && (r.floorReasons ?? []).length > 0 && (r.floorReasons ?? []).every((x) => x.startsWith("COVERAGE_INCOMPLETE")) && r.modelAdjusted === "NO_SIGNS_FOUND";
const onlyContradiction = (r: Row) => r.floorVerdict === "CANT_VERIFY" && (r.floorReasons ?? []).length > 0 && (r.floorReasons ?? []).every((x) => x.startsWith("CONTRADICTION")) && r.modelAdjusted === "NO_SIGNS_FOUND";
const REGISTRY_CHECKS = new Set(["sebi_register", "rbi_alert_list"]);

export function provenance(rows: Row[]) {
  const withD = rows.filter((r) => r.verdicts.d !== null);
  const benign = withD.filter((r) => r.label === "benign");
  const alarms = benign.filter((r) => caught(r.verdicts.d!));
  const perCheck = new Map<string, number>();
  for (const r of withD) for (const k of new Set(r.incomplete.map((i) => `${i.checkId}:${i.reason}`))) perCheck.set(k, (perCheck.get(k) ?? 0) + 1);
  const raised = withD.filter((r) => r.modelAdjusted && r.floorVerdict && ORDER[r.modelAdjusted] > ORDER[r.floorVerdict]);
  const confirmByType = new Map<string, Rate>();
  for (const r of withD) {
    const c = confirmByType.get(r.inputType) ?? { k: 0, n: 0 };
    confirmByType.set(r.inputType, { k: c.k + (r.confirmAsked ? 1 : 0), n: c.n + 1 });
  }
  const scamVerdicts = withD.filter((r) => r.verdicts.d === "SCAM").length;
  return {
    incompleteCoverage: { k: withD.filter((r) => r.incomplete.length > 0).length, n: withD.length },
    perCheck: [...perCheck.entries()].sort((a, b) => b[1] - a[1]),
    benignAlarms: alarms.length,
    alarmsFromCoverageOnly: alarms.filter(onlyCoverage).length,
    alarmsFromContradictionOnly: alarms.filter(onlyContradiction).length,
    confirmByType: [...confirmByType.entries()],
    capAvoidedScam: { k: withD.filter((r) => r.capReasonsOnHard.length > 0 && r.verdicts.d !== "SCAM").length, scamVerdicts },
    capReasons: [...withD.flatMap((r) => r.capReasonsOnHard).reduce((m, c) => m.set(c, (m.get(c) ?? 0) + 1), new Map<string, number>()).entries()],
    hardFalseAlarmsFromMisread: benign.filter((r) => r.verdicts.d === "SCAM" && r.hardEvidence.some((e) => e.origin === "ocr" || e.origin === "stt")).length,
    modelAboveFloor: { total: raised.length, correctRaises: raised.filter((r) => r.label === "scam").length, falseAlarms: raised.filter((r) => r.label === "benign").length, of: withD.length },
    sebiClaimWithoutNumberOnBenign: { k: benign.filter((r) => r.sebiClaimWithoutNumber).length, n: benign.length },
  };
}

/**
 * Why each benign item raised an alarm under one config (default (d)); each alarm is counted once, first match wins:
 * coverage gaps that are all registry checks (sebi_register / rbi_alert_list: no snapshot or store error), other
 * coverage gaps, contradictions, the model raising the verdict above FLOOR, FLOOR's own evidence, anything else.
 * Ids are returned so the report can name them. Errors (null verdict) and scam-labelled rows are ignored.
 */
export function benignAlarmCauses(rows: Row[], cfg: Cfg = "d") {
  const benign = rows.filter((r) => r.label === "benign" && r.verdicts[cfg] !== null);
  const alarms = benign.filter((r) => caught(r.verdicts[cfg]!));
  const out = { benign: benign.length, alarms: alarms.length, registryGapOnly: [] as string[], otherCoverageOnly: [] as string[], otherCoverageChecks: [] as [string, number][], contradictionOnly: [] as string[], modelRaised: [] as string[], floorEvidence: [] as string[], other: [] as string[] };
  const checks = new Map<string, number>();
  for (const r of alarms) {
    if (onlyCoverage(r) && r.incomplete.length > 0 && r.incomplete.every((i) => REGISTRY_CHECKS.has(i.checkId))) out.registryGapOnly.push(r.id);
    else if (onlyCoverage(r)) {
      out.otherCoverageOnly.push(r.id);
      for (const c of new Set(r.incomplete.map((i) => i.checkId))) checks.set(c, (checks.get(c) ?? 0) + 1);
    } else if (onlyContradiction(r)) out.contradictionOnly.push(r.id);
    else if (r.modelAdjusted && r.floorVerdict && ORDER[r.modelAdjusted] > ORDER[r.floorVerdict]) out.modelRaised.push(r.id);
    else if (r.floorVerdict && caught(r.floorVerdict)) out.floorEvidence.push(r.id);
    else out.other.push(r.id);
  }
  out.otherCoverageChecks = [...checks.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return out;
}
