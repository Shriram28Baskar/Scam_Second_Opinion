// C8 / C11 regression (spec §6.3a.3): evidence from a source a person has not verified is capped, and its
// NO_MATCH does not count as a completed check. The owner verified these sources on 2026-12-15, so the real
// data no longer exercises the cap; this file marks them unverified again (one mock, this file only) and keeps
// the expectations the pipeline tests held before verification.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../data/registries/sources.json", async (importOriginal) => {
  const real = (await importOriginal()) as { default: { sources: Record<string, Record<string, unknown>> } };
  const unverified = { verification_status: "unverified", verified_by: null, verified_at: null };
  const sources = { ...real.default.sources };
  for (const id of ["sebi_register", "safe_browsing", "rbi_alert_list", "brand_domains"]) sources[id] = { ...sources[id], ...unverified };
  return { default: { ...real.default, sources } };
});
import { analyze } from "../lib/pipeline";
import { ruleSource } from "../lib/pipeline/checks/common";
import { clearRdapCache } from "../lib/pipeline/checks/network";
import { buildReport } from "../lib/pipeline/respond";
import { clearTacticCache } from "../lib/pipeline/tactics";
import { deps, fakeFetch, memoryRegistry } from "./helpers";

beforeEach(() => {
  clearTacticCache();
  clearRdapCache();
});

const codes = (r: { evidence: { code: string }[] }) => r.evidence.map((e) => e.code);

describe("C8: findings from unverified sources stay hedged", () => {
  it("lookalike domain is capped → not SCAM on that alone", async () => {
    const r = await analyze({ text: "Update your KYC at https://sbi-kyc-update.top/login" }, deps());
    const look = r.evidence.find((e) => e.code === "LOOKALIKE_DOMAIN")!;
    expect(look.uncappedSeverity).toBe("HARD");
    expect(look.severity).toBe("STRONG");
    expect(look.capReasons).toContain("SOURCE_UNTRUSTED");
    expect(look.reliability).toBe("QUALIFIED");
    expect(["CANT_VERIFY", "LIKELY_SCAM"]).toContain(r.verdict);
    expect(buildReport(r).warningSigns[0].text).toMatch(/^Our check suggests:/);
  });

  it("SEBI number not on the register: HARD-eligible but capped to MEDIUM", async () => {
    const text = "We are SEBI registered (INH000012345). Guaranteed 30% monthly returns. Pay to vipstocks@ybl";
    const r = await analyze({ text }, deps({ registry: memoryRegistry({ sebi: [] }) }));
    const nf = r.evidence.find((e) => e.code === "SEBI_REG_NOT_FOUND")!;
    expect(nf.uncappedSeverity).toBe("HARD");
    expect(nf.severity).toBe("MEDIUM"); // absence + untrusted source → MEDIUM (C8)
    expect(codes(r)).toContain("INVEST_PAY_NON_VALID_UPI");
  });

  it("a Safe Browsing hit is hedged (STRONG, not HARD)", async () => {
    const text = "Claim your prize at https://lucky-draw-kbc.example/claim";
    const r = await analyze({ text }, deps({ fetch: fakeFetch({ created: { "lucky-draw-kbc.example": "2026-11-20T00:00:00Z" }, sbHits: ["https://lucky-draw-kbc.example/claim"] }) }));
    expect(r.evidence.find((e) => e.code === "SAFE_BROWSING_HIT")!.severity).toBe("STRONG");
    expect(r.verdict).toBe("LIKELY_SCAM");
  });

  it("a message with a link can't be NO_SIGNS_FOUND: the untrusted URL checks leave coverage incomplete", async () => {
    const r = await analyze({ text: "Your order details: https://www.amazon.in/gp/your-orders" }, deps());
    expect(r.verdict).toBe("CANT_VERIFY");
    const untrusted = r.coverage.incomplete.filter((i) => i.reason === "SOURCE_UNTRUSTED").map((i) => i.checkId);
    expect(untrusted).toEqual(expect.arrayContaining(["lookalike_domain", "rbi_alert_list", "safe_browsing"]));
  });

  it("a rule whose basis is not verified carries RULE_BASIS_UNVERIFIED", () => {
    expect(ruleSource("test rule", "2026-12-15T00:00:00Z", { ruleBasisId: "no_such_rule" }).validation.failures).toContain("RULE_BASIS_UNVERIFIED");
  });
});
