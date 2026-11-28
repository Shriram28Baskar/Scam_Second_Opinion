import { describe, expect, it } from "vitest";
import { applyCaps, computeCoverage, derivedReliability, findContradictions, markRequired } from "../lib/pipeline/provenance";
import { check, ev, inp, src } from "./helpers";

const cap = (e = ev(), input = inp(), valueSensitive = true) => applyCaps(e, input, valueSensitive);

describe("severity caps C1–C11 (§6.3a.4)", () => {
  it("leaves clean DIRECT HARD evidence uncapped", () => {
    const out = cap()!;
    expect(out.severity).toBe("HARD");
    expect(out.capReasons).toEqual([]);
    expect(out.reliability).toBe("DIRECT");
  });

  it("C1 caps AI inference at STRONG and marks it INFERRED", () => {
    const out = cap(ev({ verificationStatus: "AI_INFERENCE", provenance: "LLM_ANALYSIS" }))!;
    expect(out.severity).toBe("STRONG");
    expect(out.capReasons).toContain("AI_INFERENCE");
    expect(out.reliability).toBe("INFERRED");
  });

  it("C2 caps user-provided claims at STRONG", () => {
    expect(cap(ev({ verificationStatus: "USER_PROVIDED_CLAIM" }))!.severity).toBe("STRONG");
  });

  it("C3 caps value-sensitive findings on unconfirmed OCR input, but not once confirmed", () => {
    expect(cap(ev(), inp({ origin: "ocr", confirmation: "PENDING" }))!.capReasons).toContain("UNCONFIRMED_MODEL_READ_INPUT");
    expect(cap(ev(), inp({ origin: "ocr", confirmation: "PENDING" }))!.severity).toBe("STRONG");
    expect(cap(ev(), inp({ origin: "ocr", confirmation: "CONFIRMED" }))!.severity).toBe("HARD");
    // keyword rules are not value-sensitive: OCR text needs no confirmation
    expect(cap(ev(), inp({ origin: "ocr", confirmation: "PENDING" }), false)!.severity).toBe("HARD");
  });

  it("C4 caps claim-dependent evidence established only by the LLM; no claim at all → not emitted", () => {
    const llmOnly = ev({ claimDependent: true, claim: { text: "", quoteVerified: true, origin: "message_text", establishedBy: "llm_only" } });
    expect(cap(llmOnly)!.severity).toBe("STRONG");
    const none = ev({ claimDependent: true, claim: { text: "", quoteVerified: false, origin: "message_text", establishedBy: "none" } });
    expect(cap(none)).toBeNull();
  });

  it("C5 caps evidence about an llm_extracted input", () => {
    expect(cap(ev(), inp({ origin: "llm_extracted" }))!.severity).toBe("STRONG");
  });

  it("C6/C7 cap stale sources: absence → MEDIUM, presence → STRONG", () => {
    expect(cap(ev({ findingKind: "absence", source: src({ freshness: "STALE" }) }))!.severity).toBe("MEDIUM");
    expect(cap(ev({ findingKind: "presence", source: src({ freshness: "STALE" }) }))!.severity).toBe("STRONG");
  });

  it("C8 caps untrusted validation failures: absence → MEDIUM, presence → STRONG", () => {
    const untrusted = src({ validation: { passed: false, failures: ["SOURCE_UNVERIFIED"] } });
    expect(cap(ev({ findingKind: "absence", source: untrusted }))!.severity).toBe("MEDIUM");
    expect(cap(ev({ findingKind: "presence", source: untrusted }))!.severity).toBe("STRONG");
  });

  it("C9 caps synthetic-only script matches at MEDIUM", () => {
    expect(cap(ev({ syntheticOnly: true }))!.severity).toBe("MEDIUM");
  });

  it("C10 drops REASSURING evidence with any cap reason or a failed source", () => {
    const r = ev({ uncappedSeverity: "REASSURING", severity: "REASSURING" });
    expect(cap(r)!.severity).toBe("REASSURING");
    expect(cap(r, inp({ origin: "llm_extracted" }))).toBeNull();
    expect(cap({ ...r, source: src({ validation: { passed: false, failures: ["EXTRACTOR_VERSION_MISMATCH"] } }) })).toBeNull();
  });

  it("C11 applies the source-tier ceiling and records it only when it lowers", () => {
    const synth = cap(ev({ source: src({ tier: "SYNTHETIC" }) }))!;
    expect(synth.severity).toBe("MEDIUM");
    expect(synth.capReasons).toEqual(["SOURCE_TIER_CEILING"]);
    expect(synth.reliability).toBe("DIRECT"); // C11 alone does not affect reliability
    const already = cap(ev({ uncappedSeverity: "SOFT", source: src({ tier: "SYNTHETIC" }) }))!;
    expect(already.capReasons).toEqual([]);
  });

  it("lowest cap wins when several apply", () => {
    const out = cap(ev({ findingKind: "absence", source: src({ freshness: "STALE" }), verificationStatus: "USER_PROVIDED_CLAIM" }))!;
    expect(out.severity).toBe("MEDIUM");
    expect(out.capReasons).toEqual(expect.arrayContaining(["USER_PROVIDED_CLAIM", "STALE_SOURCE"]));
  });

  it("records a C1–C10 condition even when it does not lower the severity (QUALIFIED)", () => {
    const out = cap(ev({ uncappedSeverity: "STRONG" }), inp({ origin: "ocr", confirmation: "PENDING" }))!;
    expect(out.severity).toBe("STRONG");
    expect(out.capReasons).toContain("UNCONFIRMED_MODEL_READ_INPUT");
    expect(out.reliability).toBe("QUALIFIED");
  });

  it("only DIRECT evidence can be HARD", () => {
    const inputs = [inp({ origin: "ocr", confirmation: "PENDING" }), inp({ origin: "llm_extracted" }), inp()];
    for (const vs of ["VERIFIED_FACT", "USER_PROVIDED_CLAIM", "AI_INFERENCE"] as const) {
      for (const i of inputs) {
        const out = cap(ev({ verificationStatus: vs }), i);
        if (out?.severity === "HARD") expect(out.reliability).toBe("DIRECT");
      }
    }
  });
});

describe("derivedReliability (§6.3a.2)", () => {
  it("derives INFERRED / DIRECT / QUALIFIED", () => {
    expect(derivedReliability("AI_INFERENCE", [])).toBe("INFERRED");
    expect(derivedReliability("VERIFIED_FACT", [])).toBe("DIRECT");
    expect(derivedReliability("VERIFIED_FACT", ["SOURCE_TIER_CEILING"])).toBe("DIRECT");
    expect(derivedReliability("VERIFIED_FACT", ["STALE_SOURCE"])).toBe("QUALIFIED");
    expect(derivedReliability("USER_PROVIDED_CLAIM", [])).toBe("QUALIFIED");
  });
});

describe("required checks and coverage (§6.3a.5)", () => {
  it("marks message checks and URL checks required; NOT_APPLICABLE never is", () => {
    const rs = markRequired([
      check({ checkId: "otp_request" }),
      check({ checkId: "lookalike_domain", input: inp() }),
      check({ checkId: "domain_age", input: inp() }),
      check({ checkId: "fake_gov_domain", input: inp(), status: "NOT_APPLICABLE" }),
    ]);
    expect(rs.map((r) => r.required)).toEqual([true, true, false, false]);
  });

  it("is complete only when every required check is MATCH/NO_MATCH, validated, fresh and confirmed", () => {
    const ok = markRequired([check({ checkId: "otp_request" })]);
    expect(computeCoverage(ok).complete).toBe(true);
    const cases: [Partial<Parameters<typeof check>[0]>, string][] = [
      [{ status: "ERROR" }, "ERROR"],
      [{ status: "SKIPPED" }, "SKIPPED"],
      [{ status: "NO_DATA" }, "NO_DATA"],
      [{ source: src({ freshness: "STALE" }) }, "STALE_SOURCE"],
      [{ source: src({ validation: { passed: false, failures: ["SOURCE_UNVERIFIED"] } }) }, "SOURCE_UNTRUSTED"],
      [{ valueSensitive: true, input: inp({ origin: "ocr", confirmation: "PENDING" }) }, "UNCONFIRMED_INPUT"],
    ];
    for (const [over, reason] of cases) {
      const cov = computeCoverage(markRequired([check({ checkId: "otp_request", ...over })]));
      expect(cov.complete).toBe(false);
      expect(cov.incomplete[0].reason).toBe(reason);
    }
  });

  it("counts user_typed_correction as NOT_REQUIRED confirmation", () => {
    const cov = computeCoverage(markRequired([check({ checkId: "otp_request", valueSensitive: true, input: inp({ origin: "user_typed_correction", confirmation: "PENDING" }) })]));
    expect(cov.complete).toBe(true);
  });

  it("failures of non-required checks never block coverage", () => {
    expect(computeCoverage(markRequired([check({ checkId: "domain_age", input: inp(), status: "ERROR" })])).complete).toBe(true);
  });
});

describe("contradictions (§6.3a.6)", () => {
  const reassuring = ev({ code: "SEBI_REG_FOUND", severity: "REASSURING", uncappedSeverity: "REASSURING", checkId: "sebi_register" });
  it("REASSURING_VS_ADVERSE feeds the floor only when the adverse side is non-model", () => {
    const withHard = findContradictions([check({ checkId: "sebi_register", evidence: [reassuring] }), check({ evidence: [ev({ code: "OTP_REQUEST" })] })], [], undefined);
    expect(withHard.find((c) => c.kind === "REASSURING_VS_ADVERSE")?.feedsFloor).toBe(true);
    const withTactic = findContradictions([check({ checkId: "sebi_register", evidence: [reassuring] })], [{ code: "URGENCY", quote: "now" }], undefined);
    expect(withTactic.find((c) => c.kind === "REASSURING_VS_ADVERSE")?.feedsFloor).toBe(false);
  });

  it("SOURCE_DISAGREEMENT when two checks disagree about the same entity", () => {
    const i = inp({ kind: "sebi_reg_no", value: "INH000000001" });
    const out = findContradictions([check({ checkId: "sebi_register", input: i, evidence: [reassuring] }), check({ checkId: "community", input: i, evidence: [ev({ code: "COMMUNITY_REPORTS", severity: "MEDIUM" })] })], [], undefined);
    expect(out.some((c) => c.kind === "SOURCE_DISAGREEMENT" && c.feedsFloor)).toBe(true);
  });

  it("IDENTITY_UNRESOLVED from a PARTIAL name comparison", () => {
    expect(findContradictions([check({ checkId: "sebi_register", identityUnresolved: true })], [], undefined)[0].kind).toBe("IDENTITY_UNRESOLVED");
  });

  it("LLM_VS_DETERMINISTIC never feeds the floor", () => {
    const out = findContradictions([check({ evidence: [ev()] })], [], { status: "OK", selfReportedRisk: 0, selfReportedConfidence: 1, scamType: "none", hasBenignExplanation: true });
    expect(out).toEqual([expect.objectContaining({ kind: "LLM_VS_DETERMINISTIC", feedsFloor: false })]);
  });
});
