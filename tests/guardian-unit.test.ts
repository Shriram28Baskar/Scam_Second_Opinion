// Day 5 pure parts: policy matrix (§7.1/§7.2/§13 beat 4), alert content rules (§7.2, §6.3a.11),
// golden-hour answers (§7.5), address crypto and invite codes (plan B2). Synthetic data only.
import { describe, expect, it } from "vitest";
import { asContent, contentFromSeed, renderAlert, seedFromResult, templateParams } from "../lib/guardian/alert";
import { canonicalInviteCode, hashInviteCode, INVITE_CODE_RE, newInviteCode, normalisePhone, openAddress, openPhone, sealAddress, sealPhone } from "../lib/guardian/crypto";
import { acceptAnswer, looksLikeSecret, paidSummary, parseAmount } from "../lib/guardian/paid";
import { decide, type PolicyState } from "../lib/guardian/policy";
import type { AlertPolicy } from "../lib/guardian/store";
import { analyze } from "../lib/pipeline";
import type { Verdict } from "../lib/pipeline/types";
import { deps, FakeProvider, memoryRegistry } from "./helpers";

const VERDICTS: Verdict[] = ["SCAM", "LIKELY_SCAM", "CANT_VERIFY", "NO_SIGNS_FOUND"];
const POLICIES: AlertPolicy[] = ["ALWAYS_HIGH", "ASK_ME_FIRST", "ONLY_EMERGENCY"];

describe("alert policy matrix", () => {
  const s = (policy: AlertPolicy, emergencyOverride = true, consented = true, guardians = 1): PolicyState => ({ policy, emergencyOverride, consented, guardians });

  it("every policy × verdict × emergency × override cell", () => {
    const table: string[] = [];
    for (const p of POLICIES)
      for (const v of VERDICTS)
        for (const emergency of [false, true])
          for (const override of [true, false]) {
            const d = decide(s(p, override), { kind: "verdict", verdict: v, emergency });
            table.push(`${p} ${v} e=${+emergency} o=${+override} → ${d.action}${d.action === "alert" ? `:${d.level}:${d.scope}` : ""}`);
          }
    const has = (line: string) => expect(table).toContain(line);
    // ALWAYS_HIGH: SCAM/LIKELY/CANT_VERIFY alert; NO_SIGNS doesn't; emergency always URGENT.
    has("ALWAYS_HIGH SCAM e=0 o=1 → alert:HIGH:primary");
    has("ALWAYS_HIGH LIKELY_SCAM e=0 o=0 → alert:HIGH:primary");
    has("ALWAYS_HIGH CANT_VERIFY e=0 o=1 → alert:INFO:primary");
    has("ALWAYS_HIGH NO_SIGNS_FOUND e=0 o=1 → none");
    has("ALWAYS_HIGH NO_SIGNS_FOUND e=1 o=0 → alert:URGENT:primary");
    // ASK_ME_FIRST: asks, except an emergency with the override ON (§13 beat 4: no question first).
    has("ASK_ME_FIRST SCAM e=0 o=1 → ask");
    has("ASK_ME_FIRST CANT_VERIFY e=0 o=1 → ask");
    has("ASK_ME_FIRST NO_SIGNS_FOUND e=0 o=1 → none");
    has("ASK_ME_FIRST SCAM e=1 o=1 → alert:URGENT:primary");
    has("ASK_ME_FIRST CANT_VERIFY e=1 o=1 → alert:URGENT:primary");
    has("ASK_ME_FIRST SCAM e=1 o=0 → ask");
    // ONLY_EMERGENCY: nothing but emergencies.
    has("ONLY_EMERGENCY SCAM e=0 o=1 → none");
    has("ONLY_EMERGENCY LIKELY_SCAM e=0 o=0 → none");
    has("ONLY_EMERGENCY NO_SIGNS_FOUND e=1 o=0 → alert:URGENT:primary");
    // An emergency is URGENT in every policy that alerts at all.
    for (const line of table) if (line.includes("e=1") && line.includes("alert")) expect(line).toContain(":URGENT:");
  });
  it("no consent or no guardian → nothing; 'I already paid' pages everyone; a [Tell] tap is the elder's own request", () => {
    for (const p of POLICIES) {
      expect(decide(s(p, true, false), { kind: "verdict", verdict: "SCAM", emergency: true })).toEqual({ action: "none" });
      expect(decide(s(p, true, true, 0), { kind: "verdict", verdict: "SCAM", emergency: true })).toEqual({ action: "none" });
      expect(decide(s(p), { kind: "paid" })).toEqual({ action: "alert", level: "URGENT", scope: "all" });
      expect(decide(s(p, true, false), { kind: "paid" })).toEqual({ action: "ask" }); // after "stop alerts"
      expect(decide(s(p, true, false), { kind: "manual", verdict: "CANT_VERIFY", emergency: false })).toEqual({ action: "alert", level: "INFO", scope: "primary" });
      expect(decide(s(p, true, true, 0), { kind: "paid" })).toEqual({ action: "none" });
    }
  });
});

describe("alert content (§7.2, §6.3a.11)", () => {
  const SCAM_TEXT = "SEBI registered advisor INH000012345. Install https://vip-trade.example/app/VIP.apk and pay ₹50,000. Your OTP is 482913, share it with our desk.";
  const run = (provider = new FakeProvider({ tactics: [{ code: "URGENCY", quote: "pay ₹50,000" }], scam_type: "stock_tip_group", risk: 70, benign_explanation: "BENIGN-EXPLANATION-MARKER" })) =>
    analyze({ text: SCAM_TEXT }, deps({ registry: memoryRegistry({ sebi: [] }), providers: [provider] }));

  it("Proof is DIRECT HARD only; warning signs, couldn't-check and the told line are present; never benign_explanation", async () => {
    const r = await run();
    const seed = seedFromResult(r, "text", Date.parse("2026-11-29T08:32:00Z"), SCAM_TEXT, false);
    const c = contentFromSeed(seed, "HIGH", "en", "Amma", "ta", "Do not install the app.");
    const hardDirect = r.evidence.filter((e) => e.reliability === "DIRECT" && e.severity === "HARD" && !e.informational);
    expect(c.proof).toHaveLength(hardDirect.length);
    const text = renderAlert(c, { callbackPhone: "+919876500000" });
    expect(text).toContain("⚠️ Scam alert for Amma (Tamil)");
    expect(text).toContain("14:02 IST"); // 08:32 UTC
    expect(text).toContain("Amma was told: \"Do not install the app.\"");
    expect(text).toContain("📞 Call Amma: +919876500000");
    expect(text).not.toContain("BENIGN-EXPLANATION-MARKER");
    expect(text).not.toMatch(/risk|score|\b70\b/i); // no weights, scores or self-reported risk
    if (r.coverage.incomplete.length) expect(text).toContain("Couldn't check:");
    else expect(text).not.toContain("Couldn't check:");
    if (r.contradictions.length === 0) expect(text).not.toContain("Conflicting signals:");
  });
  it("no raw forwarded content by default; with consent only a redacted, clipped excerpt (no OTP)", async () => {
    const r = await run();
    const off = renderAlert(contentFromSeed(seedFromResult(r, "text", 0, SCAM_TEXT, false), "HIGH", "en", "Amma", "en", "x"), { callbackPhone: null });
    expect(off).not.toContain("share it with our desk");
    expect(off).not.toContain("482913");
    const on = renderAlert(contentFromSeed(seedFromResult(r, "text", 0, SCAM_TEXT, true), "HIGH", "en", "Amma", "en", "x"), { callbackPhone: null });
    expect(on).toContain("share it with our desk");
    expect(on).not.toContain("482913");
    expect(on).toContain("hasn't shared a number");
  });
  it("Couldn't check lists every incomplete check even in compact mode; Conflicting signals omitted when empty", async () => {
    const r = await run(new FakeProvider("error")); // tactic_analysis incomplete
    const c = contentFromSeed(seedFromResult(r, "text", 0, SCAM_TEXT, false), "HIGH", "en", null, "en", "x");
    expect(c.couldnt.length).toBe(new Set(r.coverage.incomplete.map((i) => i.checkId)).size);
    const compact = renderAlert(c, { callbackPhone: null, compact: true });
    for (const line of c.couldnt) expect(compact).toContain(line);
    expect(compact).toContain("your family member"); // no name → neutral fallback, never a guess
  });
  it("template variables are single-line, clipped, and carry the call number as text", async () => {
    const r = await run();
    const c = contentFromSeed(seedFromResult(r, "text", Date.parse("2026-11-29T08:32:00Z"), SCAM_TEXT, false), "HIGH", "en", "Amma\nX", "en", "x");
    const p = templateParams(c, "+919876500000");
    expect(p).toHaveLength(5);
    for (const v of p) {
      expect(v).not.toMatch(/[\n\t]/);
      expect([...v].length).toBeLessThanOrEqual(200);
    }
    expect(p[0]).toBe("Amma X");
    expect(p[3]).toBe("14:02 IST");
    expect(p[4]).toBe("+919876500000");
    expect(templateParams(c, null)[4]).toBe("not shared");
  });
  it("the emergency reason follows its trigger and survives storage; a stored alert without a kind keeps the old wording", async () => {
    const text = "Your KYC is blocked. Do not tell anyone in your family about this message.";
    const r = await analyze({ text }, deps({ providers: [new FakeProvider({ tactics: [{ code: "SECRECY_ISOLATION", quote: "Do not tell anyone in your family" }], scam_type: "kyc_block", risk: 80 })] }));
    expect(r.emergencyKind).toBe("secrecy");
    const c = contentFromSeed(seedFromResult(r, "text", 0, text, false), "URGENT", "en", "Amma", "en", "x");
    expect(templateParams(c, null)[2]).toBe("Someone is telling them to keep this secret from family.");
    const stored = asContent(JSON.parse(JSON.stringify(c)) as Record<string, unknown>);
    expect(stored?.emergencyKind).toBe("secrecy");
    expect(stored?.seed?.emergencyKind).toBe("secrecy");
    const legacy = asContent({ ...JSON.parse(JSON.stringify(c)), emergencyKind: undefined } as Record<string, unknown>);
    expect(templateParams(legacy!, null)[2]).toContain("on a call");
    expect(asContent({ ...JSON.parse(JSON.stringify(c)), emergencyKind: "bogus" } as Record<string, unknown>)?.emergencyKind).toBeUndefined();
  });
});

describe("golden hour answers (§7.5)", () => {
  it("never keeps a PIN, OTP or password, in en/hi/ta", () => {
    for (const s of ["my pin is 1234", "OTP 482913", "password hunter22", "UPI PIN: 4321", "मेरा पिन 1234 है", "ஓடிபி 554433"]) {
      expect(looksLikeSecret(s), s).toBe(true);
      expect(acceptAnswer("bank", s)).toEqual({ ok: false, reason: "secret" });
      expect(acceptAnswer("payee", s)).toEqual({ ok: false, reason: "secret" });
    }
    expect(looksLikeSecret("SBI net banking")).toBe(false);
    expect(looksLikeSecret("PhonePe")).toBe(false);
  });
  it("amount, UTR and free text are validated or redacted", () => {
    expect(parseAmount("₹ 50,000")).toBe(50000);
    expect(parseAmount("1.5 lakh")).toBe(150000);
    expect(acceptAnswer("amount", "Rs.5000")).toEqual({ ok: true, value: "₹5,000" });
    expect(acceptAnswer("amount", "a lot")).toEqual({ ok: false, reason: "invalid" });
    expect(acceptAnswer("utr", "4123 5678 9012")).toEqual({ ok: true, value: "412356789012" });
    expect(acceptAnswer("utr", "12345")).toEqual({ ok: false, reason: "invalid" });
    const card = acceptAnswer("payee", "paid to card 4111 1111 1111 1111 via scammer@ybl");
    expect(card.ok && card.value).not.toContain("4111 1111 1111 1111");
    expect(card.ok && card.value).toContain("scammer@ybl");
  });
  it("summary: English + the user's language, unknowns marked, bank script with the UTR, cybercrime.gov.in", () => {
    const msgs = paidSummary("ta", { step: 5, startedAt: 0, answers: { amount: "₹50,000", utr: "412356789012" }, prefill: ["scammer@ybl"] });
    expect(msgs).toHaveLength(3);
    expect(msgs[0]).toContain("https://cybercrime.gov.in");
    expect(msgs[0]).toContain("₹50,000");
    expect(msgs[0]).toContain("scammer@ybl");
    expect(msgs[0]).toContain("not known");
    expect(msgs[1]).toMatch(/[஀-௿]/);
    expect(msgs[2]).toContain("412356789012");
    expect(paidSummary("en", { step: 5, startedAt: 0, answers: {} })).toHaveLength(2);
  });
});

describe("address crypto and invite codes (plan B2)", () => {
  const key = Buffer.alloc(32, 7);
  it("round-trips; a wrong key, tampering or the wrong purpose opens to null, never throws", () => {
    const sealed = sealAddress({ channel: "whatsapp", to: { kind: "bsuid", value: "IN.123" } }, key);
    expect(sealed).not.toContain("IN.123");
    expect(openAddress(sealed, key)).toEqual({ channel: "whatsapp", to: { kind: "bsuid", value: "IN.123" } });
    expect(openAddress(sealed, Buffer.alloc(32, 8))).toBeNull();
    expect(openAddress(sealed.slice(0, -2) + (sealed.endsWith("A") ? "BB" : "AA"), key)).toBeNull();
    const phone = sealPhone("+919876500000", key);
    expect(openPhone(phone, key)).toBe("+919876500000");
    expect(openAddress(phone, key)).toBeNull(); // AAD binds the purpose
    expect(openPhone(sealed, key)).toBeNull();
    expect(openAddress(null, key)).toBeNull();
  });
  it("phone numbers are normalised or refused, never guessed", () => {
    expect(normalisePhone("98765 43210")).toBe("+919876543210");
    expect(normalisePhone("09876543210")).toBe("+919876543210");
    expect(normalisePhone("+44 20 7946 0958")).toBe("+442079460958");
    expect(normalisePhone("12345")).toBeNull();
    expect(normalisePhone("5876543210")).toBeNull(); // not an Indian mobile prefix, and no +
    expect(normalisePhone("call me")).toBeNull();
  });
  it("invite codes: 8 unambiguous characters, typed forms canonicalised, stored only as a keyed hash", () => {
    const codes = new Set(Array.from({ length: 200 }, () => newInviteCode()));
    expect(codes.size).toBe(200);
    for (const c of codes) expect(c).toMatch(INVITE_CODE_RE);
    expect(canonicalInviteCode("ab cd-23 45")).toBe("ABCD2345");
    expect(canonicalInviteCode("ABCD234O")).toBeNull(); // O is not in the alphabet
    expect(hashInviteCode("ABCD2345", key)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashInviteCode("ABCD2345", key)).not.toBe(hashInviteCode("ABCD2345", Buffer.alloc(32, 1)));
  });
});
