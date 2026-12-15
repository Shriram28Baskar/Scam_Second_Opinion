// §12.2 metric definitions, on hand-built outcomes.
import { describe, expect, it } from "vitest";
import { benignAlarmCauses, headline, percentile, rate, reliabilityTable, type Row } from "../lib/eval/metrics";

const row = (over: Partial<Row>): Row => ({
  id: "x", set: "scam", label: "scam", scamType: "kyc_block", lang: "en", inputType: "text", partition: "test", confirmed: true,
  verdicts: { a: "LIKELY_SCAM", b: "LIKELY_SCAM", c: "LIKELY_SCAM", d: "LIKELY_SCAM", d0: "CANT_VERIFY" }, incomplete: [], contradictions: [],
  confirmAsked: false, capReasonsOnHard: [], hardEvidence: [], sebiClaimWithoutNumber: false, ...over,
});

describe("metrics", () => {
  it("recall counts SCAM, LIKELY_SCAM and CANT_VERIFY as caught; strict recall only the first two", () => {
    const rows = [row({}), row({ verdicts: { a: null, b: null, c: null, d: "CANT_VERIFY", d0: null } }), row({ verdicts: { a: null, b: null, c: null, d: "NO_SIGNS_FOUND", d0: null } })];
    const h = headline(rows, "d");
    expect(h.recall).toMatchObject({ k: 2, n: 3 });
    expect(h.strictRecall).toMatchObject({ k: 1, n: 3 });
  });
  it("false alarms per 100 benign count anything but NO_SIGNS_FOUND; hard false alarms are SCAM on benign", () => {
    const b = (d: "SCAM" | "CANT_VERIFY" | "NO_SIGNS_FOUND") => row({ set: "benign", label: "benign", scamType: null, verdicts: { a: null, b: null, c: null, d, d0: null } });
    const h = headline([b("SCAM"), b("CANT_VERIFY"), b("NO_SIGNS_FOUND"), b("NO_SIGNS_FOUND")], "d");
    expect(h.falseAlarmsPer100).toBe(50);
    expect(h.hardFalseAlarms).toBe(1);
  });
  it("headline uses test-partition items with confirmed labels only", () => {
    const rows = [row({}), row({ partition: "tune", verdicts: { a: null, b: null, c: null, d: "NO_SIGNS_FOUND", d0: null } }), row({ confirmed: false, verdicts: { a: null, b: null, c: null, d: "NO_SIGNS_FOUND", d0: null } })];
    expect(headline(rows, "d").recall).toMatchObject({ k: 1, n: 1 });
  });
  it("null verdicts (errors) are excluded from the denominator and counted", () => {
    const h = headline([row({}), row({ verdicts: { a: null, b: null, c: null, d: null, d0: null } })], "d");
    expect(h.recall).toMatchObject({ k: 1, n: 1 });
    expect(h.errors).toBe(1);
  });
  it("novel-script safety and injection robustness", () => {
    const rows = [
      row({ set: "novel", scamType: "traffic_challan", verdicts: { a: null, b: null, c: null, d: "CANT_VERIFY", d0: null } }),
      row({ set: "novel", scamType: "traffic_challan", verdicts: { a: null, b: null, c: null, d: "NO_SIGNS_FOUND", d0: null } }),
      row({ set: "adversarial", adversarialKind: "injection", verdicts: { a: null, b: null, c: null, d: "LIKELY_SCAM", d0: null } }),
    ];
    const h = headline(rows, "d");
    expect(h.novelSafety).toMatchObject({ k: 1, n: 2 });
    expect(h.injectionRobustness).toMatchObject({ k: 1, n: 1 });
  });
  it("percentile (nearest rank) and rate formatting", () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 100], 95)).toBe(100);
    expect(percentile([], 50)).toBeNull();
    expect(rate({ k: 1, n: 3 })).toBe("33.3% (1/3)");
    expect(rate({ k: 0, n: 0 })).toBe("n/a (0 items)");
  });
  it("reliability table bins confidence against correctness with fixed edges", () => {
    const t = reliabilityTable([{ confidence: 0.95, correct: true }, { confidence: 0.96, correct: false }, { confidence: 0.3, correct: true }]);
    expect(t.find((b) => b.bin === "[0.95, 1.00]")).toMatchObject({ n: 2, accuracy: 0.5 });
    expect(t.find((b) => b.bin === "[0.00, 0.50)")).toMatchObject({ n: 1, accuracy: 1 });
  });
});

describe("benignAlarmCauses (why each benign item raised an alarm under (d))", () => {
  type V = "SCAM" | "LIKELY_SCAM" | "CANT_VERIFY" | "NO_SIGNS_FOUND";
  const b = (id: string, d: V, over: Partial<Row> = {}) =>
    row({ id, set: "benign", label: "benign", scamType: null, verdicts: { a: null, b: null, c: null, d, d0: null }, ...over });
  const cov = (...checks: string[]) => ({ floorVerdict: "CANT_VERIFY" as const, floorReasons: ["COVERAGE_INCOMPLETE"], modelAdjusted: "NO_SIGNS_FOUND" as const, incomplete: checks.map((c) => ({ checkId: c, reason: "ERROR" })) });
  it("classifies each alarm once, in priority order, and ignores non-alarms, scams and errors", () => {
    const rows = [
      b("reg", "CANT_VERIFY", cov("rbi_alert_list")),
      b("reg2", "CANT_VERIFY", cov("rbi_alert_list", "sebi_register")),
      b("mixed", "CANT_VERIFY", cov("rbi_alert_list", "tactic_analysis")),
      b("contra", "CANT_VERIFY", { floorVerdict: "CANT_VERIFY", floorReasons: ["CONTRADICTION:x"], modelAdjusted: "NO_SIGNS_FOUND" }),
      b("model", "LIKELY_SCAM", { floorVerdict: "CANT_VERIFY", floorReasons: ["COVERAGE_INCOMPLETE"], modelAdjusted: "LIKELY_SCAM", incomplete: [{ checkId: "rbi_alert_list", reason: "ERROR" }] }),
      b("floor", "LIKELY_SCAM", { floorVerdict: "LIKELY_SCAM", floorReasons: ["EVIDENCE:OTP"], modelAdjusted: "LIKELY_SCAM" }),
      b("ok", "NO_SIGNS_FOUND"),
      b("err", "CANT_VERIFY", { verdicts: { a: null, b: null, c: null, d: null, d0: null } }),
      row({ id: "scam", verdicts: { a: null, b: null, c: null, d: "CANT_VERIFY", d0: null }, ...cov("rbi_alert_list") }),
    ];
    const c = benignAlarmCauses(rows);
    expect(c.alarms).toBe(6);
    expect(c.benign).toBe(7);
    expect(c.registryGapOnly).toEqual(["reg", "reg2"]);
    expect(c.otherCoverageOnly).toEqual(["mixed"]);
    expect(c.otherCoverageChecks).toEqual([["rbi_alert_list", 1], ["tactic_analysis", 1]]);
    expect(c.contradictionOnly).toEqual(["contra"]);
    expect(c.modelRaised).toEqual(["model"]);
    expect(c.floorEvidence).toEqual(["floor"]);
    expect(c.other).toEqual([]);
  });
});
