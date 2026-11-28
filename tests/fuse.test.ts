import { describe, expect, it } from "vitest";
import { fuse, type FusionInput } from "../lib/pipeline/fuse";
import { VERDICT_ORDER, type Contradiction, type Evidence, type LlmSummary, type Tactic } from "../lib/pipeline/types";
import { ev } from "./helpers";

const complete = { complete: true, required: [], completed: [], incomplete: [] };
const incomplete = { complete: false, required: ["x"], completed: [], incomplete: [{ checkRef: "x", checkId: "safe_browsing", reason: "ERROR" as const }] };
const base = (over: Partial<FusionInput> = {}): FusionInput => ({ evidence: [], coverage: complete, contradictions: [], tactics: [], ...over });
const ai = (severity: Evidence["severity"] = "STRONG") => ev({ verificationStatus: "AI_INFERENCE", provenance: "LLM_ANALYSIS", severity, reliability: "INFERRED" });
const okLlm = (risk: number, over: Partial<LlmSummary> = {}): LlmSummary => ({ status: "OK", selfReportedRisk: risk, selfReportedConfidence: 0.9, scamType: "none", hasBenignExplanation: false, ...over });

describe("FLOOR (§6.5)", () => {
  it("any DIRECT HARD non-model evidence → SCAM", () => {
    expect(fuse(base({ evidence: [ev()] })).verdict).toBe("SCAM");
  });
  it("detScore ≥ 60 → LIKELY_SCAM", () => {
    expect(fuse(base({ evidence: [ev({ severity: "STRONG" }), ev({ severity: "STRONG" })] })).floor.verdict).toBe("LIKELY_SCAM");
  });
  it("detScore ≥ 30, incomplete coverage, or a floor contradiction → CANT_VERIFY", () => {
    expect(fuse(base({ evidence: [ev({ severity: "STRONG" })] })).floor.verdict).toBe("CANT_VERIFY");
    expect(fuse(base({ coverage: incomplete })).floor.verdict).toBe("CANT_VERIFY");
    const c: Contradiction = { kind: "IDENTITY_UNRESOLVED", evidenceCodes: [], feedsFloor: true };
    expect(fuse(base({ contradictions: [c] })).floor.verdict).toBe("CANT_VERIFY");
  });
  it("otherwise NO_SIGNS_FOUND", () => {
    expect(fuse(base()).verdict).toBe("NO_SIGNS_FOUND");
  });
  it("informational evidence carries no weight", () => {
    expect(fuse(base({ evidence: [ev({ informational: true })] })).verdict).toBe("NO_SIGNS_FOUND");
  });
  it("callback denial and case endgame set a LIKELY_SCAM floor", () => {
    expect(fuse(base({ callbackDenied: true })).floor.verdict).toBe("LIKELY_SCAM");
    expect(fuse(base({ caseEndgame: true })).floor.verdict).toBe("LIKELY_SCAM");
  });
});

describe("fusion properties P1–P6", () => {
  // Deterministic pseudo-random generator so failures are reproducible.
  function rng(seed: number) {
    let s = seed >>> 0;
    return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  }
  const severities: Evidence["severity"][] = ["SOFT", "MEDIUM", "STRONG"];
  const tacticCodes = ["URGENCY", "INJECTION_ATTEMPT", "SECRECY_ISOLATION", "GUARANTEED_RETURNS", "NONE"];
  const scamTypes = ["none", "unknown", "stock_tip_group"];

  it("P1: varying every model output field never lowers the verdict below FLOOR, and FLOOR never below FLOOR₀", () => {
    const r = rng(42);
    for (let i = 0; i < 400; i++) {
      const det: Evidence[] = Array.from({ length: Math.floor(r() * 3) }, () => ev({ severity: r() < 0.2 ? "HARD" : severities[Math.floor(r() * 3)] }));
      const coverage = r() < 0.5 ? complete : incomplete;
      const floor0 = fuse(base({ evidence: det, coverage })).floor.verdict;
      const A = Array.from({ length: Math.floor(r() * 4) }, () => ai(severities[Math.floor(r() * 3)]));
      const tactics: Tactic[] = Array.from({ length: Math.floor(r() * 3) }, () => ({ code: tacticCodes[Math.floor(r() * tacticCodes.length)], quote: "q" }));
      const llm = r() < 0.2 ? { ...okLlm(0), status: "ERROR" as const } : okLlm(Math.floor(r() * 101), { scamType: scamTypes[Math.floor(r() * 3)], hasBenignExplanation: r() < 0.5, selfReportedConfidence: r() });
      const out = fuse(base({ evidence: [...det, ...A], coverage, tactics, llm }));
      expect(VERDICT_ORDER[out.verdict]).toBeGreaterThanOrEqual(VERDICT_ORDER[out.floor.verdict]);
      expect(VERDICT_ORDER[out.floor.verdict]).toBeGreaterThanOrEqual(VERDICT_ORDER[floor0]);
    }
  });

  it("P2: MODEL_ADJUSTED can never produce SCAM, however high the model risk", () => {
    const out = fuse(base({ evidence: [ai(), ai(), ai()], llm: okLlm(100), tactics: [{ code: "VIDEO_CALL_CUSTODY", quote: "q" }] }));
    expect(out.modelAdjusted).not.toBe("SCAM");
    expect(out.verdict).toBe("LIKELY_SCAM");
  });

  it("P3: NO_SIGNS_FOUND needs complete coverage, no contradictions and both scores < 30", () => {
    expect(fuse(base({ llm: okLlm(70) })).verdict).toBe("NO_SIGNS_FOUND"); // 0.4·70 = 28 < 30
    expect(fuse(base({ llm: okLlm(80) })).verdict).toBe("CANT_VERIFY"); // 32 ≥ 30
    expect(fuse(base({ coverage: incomplete })).verdict).toBe("CANT_VERIFY");
  });

  it("P4: self-reported confidence is not an input", () => {
    const a = fuse(base({ evidence: [ai("MEDIUM")], llm: okLlm(40, { selfReportedConfidence: 0 }) }));
    const b = fuse(base({ evidence: [ai("MEDIUM")], llm: okLlm(40, { selfReportedConfidence: 1 }) }));
    expect(a).toEqual(b);
  });

  it("P6: adding non-reassuring evidence or tactics never lowers the verdict", () => {
    const r = rng(7);
    for (let i = 0; i < 200; i++) {
      const evs: Evidence[] = Array.from({ length: Math.floor(r() * 3) }, () => ev({ severity: severities[Math.floor(r() * 3)] }));
      const before = fuse(base({ evidence: evs })).verdict;
      const after = fuse(base({ evidence: [...evs, ev({ severity: severities[Math.floor(r() * 3)] })], tactics: [{ code: "URGENCY", quote: "q" }] })).verdict;
      expect(VERDICT_ORDER[after]).toBeGreaterThanOrEqual(VERDICT_ORDER[before]);
    }
  });

  it("REASSURING can lower LIKELY_SCAM only to CANT_VERIFY, never to NO_SIGNS_FOUND, and never offsets STRONG/HARD", () => {
    const reassure = ev({ severity: "REASSURING", uncappedSeverity: "REASSURING" });
    const medium = (n: number) => Array.from({ length: n }, () => ev({ severity: "MEDIUM" }));
    expect(fuse(base({ evidence: medium(4) })).verdict).toBe("LIKELY_SCAM");
    expect(fuse(base({ evidence: [...medium(4), reassure] })).verdict).toBe("CANT_VERIFY");
    expect(fuse(base({ evidence: [...medium(2), reassure, reassure, reassure] })).verdict).toBe("CANT_VERIFY");
    expect(fuse(base({ evidence: [ev({ severity: "STRONG" }), ev({ severity: "STRONG" }), reassure] })).verdict).toBe("LIKELY_SCAM");
  });

  it("emergency on secrecy / digital-arrest / remote-access tactics, independent of the verdict", () => {
    expect(fuse(base({ tactics: [{ code: "SECRECY_ISOLATION", quote: "q" }] })).emergency).toBe(true);
    expect(fuse(base({ evidence: [ev({ code: "REMOTE_ACCESS_REQUEST" })] })).emergency).toBe(true);
    expect(fuse(base({ tactics: [{ code: "URGENCY", quote: "q" }] })).emergency).toBe(false);
  });

  it("INJECTION_ATTEMPT or scam_type unknown keeps the verdict at least CANT_VERIFY", () => {
    expect(fuse(base({ tactics: [{ code: "INJECTION_ATTEMPT", quote: "q" }] })).verdict).toBe("CANT_VERIFY");
    expect(fuse(base({ llm: okLlm(0, { scamType: "unknown" }) })).verdict).toBe("CANT_VERIFY");
  });
});
