import { domainToASCII } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { establishClaims } from "../lib/pipeline/claims";
import { checkLookalike, findLookalike } from "../lib/pipeline/checks/lookalike";
import { checkDomainAge, checkSafeBrowsing, clearRdapCache } from "../lib/pipeline/checks/network";
import { checkRbiAlertList, checkSebiRegister, compareNames, onceSnapshotStore, sebiRegistryFor, type RegistryId, type RegistryStore } from "../lib/pipeline/checks/registry";
import { checkFakeGovDomain, checkOtpRequest, checkPhoneOrigin, checkUpiValidRule } from "../lib/pipeline/checks/rules";
import brandFile from "../data/registries/brand_domains.json";
import { brandLabel, registrableDomain } from "../lib/pipeline/domain";
import { containsAnyInflected } from "../lib/pipeline/keywords";
import { fakeFetch, inp, memoryRegistry, NOW } from "./helpers";

const at = NOW.toISOString();
beforeEach(() => clearRdapCache());

describe("lookalike_domain", () => {
  it.each([
    ["sbi.secure-kyc.top", "brand_token"],
    ["hdfcbank-netbanking.xyz", "brand_token"],
    ["zerodah.com", "edit_distance"],
    [domainToASCII("ѕbi.co.in"), "homoglyph"], // Cyrillic ѕ
    [domainToASCII("hdfcbаnk.com"), "homoglyph"], // Cyrillic а
  ])("flags %s (%s)", (host, method) => {
    expect(host).not.toBe("");
    expect(findLookalike(host)?.method).toBe(method);
  });
  it.each(["sbi.co.in", "netbanking.hdfcbank.com", "onlinesbi.sbi", "yono.sbi", "amazonaws.com", "kodak.com", "example.org"])("does not flag %s as HARD-worthy brand imitation", (host) => {
    const m = findLookalike(host);
    if (host === "kodak.com") {
      // edit distance 1 from "kotak": only MEDIUM unless the message names Kotak
      const [r] = checkLookalike([inp({ value: `https://${host}/` })], "photo prints", at);
      expect(r.evidence[0]?.uncappedSeverity ?? "MEDIUM").toBe("MEDIUM");
    } else expect(m).toBeNull();
  });
});

describe(".bank.in (RBI's restricted domain for banks; 7 brands redirected there, live check 2026-12-15)", () => {
  const BANK_IN = ["www.sbi.bank.in", "sbi.bank.in", "onlinesbi.sbi.bank.in", "www.hdfc.bank.in", "www.icici.bank.in", "www.axis.bank.in", "www.kotak.bank.in", "www.canarabank.bank.in", "pnb.bank.in"];
  it("bank.in is a multi-label suffix: the bank's name is the registrable label", () => {
    expect(registrableDomain("www.hdfc.bank.in")).toBe("hdfc.bank.in");
    expect(registrableDomain("onlinesbi.sbi.bank.in")).toBe("sbi.bank.in");
    expect(brandLabel("hdfc.bank.in")).toBe("hdfc");
    expect(registrableDomain("bank.in")).toBe("bank.in");
  });
  it.each(BANK_IN)("the official %s is not a lookalike", (host) => {
    expect(findLookalike(host)).toBeNull();
  });
  it.each([
    ["hdfc-bank.in", "brand_token"],
    ["www.hdfc.bank.in.kyc-update.top", "brand_token"],
    ["icici.bank-in.co", "brand_token"],
    ["axisbank-in.com", "brand_token"],
    ["canarabank.bank.in.example.com", "brand_token"],
  ])("a site imitating the new domains is still flagged: %s (%s)", (host, method) => {
    expect(findLookalike(host)?.method).toBe(method);
  });
  it("alias rows add no brand tokens: short labels like hdfc/icici/axis do not start flagging other companies", () => {
    for (const host of ["icicisecurities.com", "axis.com", "hdfcergo.com"]) expect(findLookalike(host), host).toBeNull();
  });
  it("an alias row's trust matters only for its own domain: other links don't depend on it", () => {
    const rows = brandFile.rows as { domain: string; verified_at: string | null; alias_of?: string }[];
    const failures = (url: string) => checkLookalike([inp({ value: url })], "", at)[0].source?.validation.failures ?? [];
    const hdfcAlias = rows.find((r) => r.domain === "hdfc.bank.in")!;
    expect(failures("https://www.hdfc.bank.in/").includes("ROW_UNSOURCED")).toBe(hdfcAlias.verified_at === null);
    const mainsSourced = rows.filter((r) => !r.alias_of).every((r) => r.verified_at !== null);
    expect(failures("https://www.example.org/").includes("ROW_UNSOURCED")).toBe(!mainsSourced);
  });
  it("an unverified alias makes only its own links unsourced (real rows are all verified, so one is unverified here)", async () => {
    vi.resetModules();
    vi.doMock("../data/registries/brand_domains.json", async (importOriginal) => {
      const real = (await importOriginal()) as { default: { rows: { domain: string; verified_at: string | null }[] } };
      const rows = real.default.rows.map((r) => (r.domain === "hdfc.bank.in" ? { ...r, verified_at: null } : r));
      return { default: { ...real.default, rows } };
    });
    try {
      const { checkLookalike: check } = await import("../lib/pipeline/checks/lookalike");
      const failures = (url: string) => check([inp({ value: url })], "", at)[0].source?.validation.failures ?? [];
      expect(failures("https://www.hdfc.bank.in/")).toContain("ROW_UNSOURCED");
      expect(failures("https://www.example.org/")).not.toContain("ROW_UNSOURCED");
      expect(failures("https://www.icici.bank.in/")).not.toContain("ROW_UNSOURCED");
    } finally {
      vi.doUnmock("../data/registries/brand_domains.json");
      vi.resetModules();
    }
  });
  it("owner verified the seven .bank.in aliases (live checks, 2026-12-15): their links count as sourced", () => {
    const rows = brandFile.rows as { domain: string; verified_at: string | null; alias_of?: string }[];
    const verified = ["sbi.bank.in", "hdfc.bank.in", "icici.bank.in", "axis.bank.in", "kotak.bank.in", "canarabank.bank.in", "pnb.bank.in"];
    expect(rows.filter((r) => r.alias_of).map((r) => r.domain).sort()).toEqual([...verified].sort());
    for (const d of verified) {
      expect(rows.find((r) => r.domain === d)?.verified_at, d).toBe("2026-12-15");
      const host = d === "sbi.bank.in" || d === "pnb.bank.in" ? d : `www.${d}`;
      const r = checkLookalike([inp({ value: `https://${host}/` })], "", at)[0];
      expect(r.source?.validation.failures ?? [], d).not.toContain("ROW_UNSOURCED");
      expect(r.source?.validation.failures ?? [], d).not.toContain("HASH_MISMATCH");
    }
    expect(rows.find((r) => r.domain === "pnb.bank.in")?.alias_of).toBe("pnbindia.in");
    // pnbindia.bank.in is not PNB's domain (pnb.bank.in is): no row for it.
    expect(rows.some((r) => r.domain === "pnbindia.bank.in")).toBe(false);
    // Bank of Baroda timed out in the owner's check (bankofbaroda.in and bankofbaroda.bank.in): untouched.
    expect(rows.some((r) => /baroda/.test(r.domain) && r.domain.endsWith(".bank.in"))).toBe(false);
    expect(rows.filter((r) => /baroda/.test(r.domain))).toEqual([
      { brand: "Bank of Baroda", domain: "bankofbaroda.in", source_url: "https://www.bankofbaroda.in/", verified_at: "2026-12-15" },
    ]);
  });
  it("every alias_of names a main (non-alias) row of the same brand", () => {
    const rows = brandFile.rows as { brand: string; domain: string; alias_of?: string }[];
    const aliases = rows.filter((r) => r.alias_of);
    expect(aliases.length).toBeGreaterThan(0);
    for (const a of aliases) {
      const main = rows.find((r) => r.domain === a.alias_of && !r.alias_of);
      expect(main?.brand, a.domain).toBe(a.brand);
    }
  });
  it("fake_gov_domain treats the official .bank.in sites as official", () => {
    const gov = establishClaims("Income Tax refund pending");
    expect(checkFakeGovDomain([inp({ value: "https://www.sbi.bank.in/" })], gov, at)[0].status).toBe("NO_MATCH");
    expect(checkFakeGovDomain([inp({ value: "https://www.hdfc.bank.in/" })], gov, at)[0].status).toBe("NO_MATCH");
    expect(checkFakeGovDomain([inp({ value: "https://hdfc-bank.in/" })], gov, at)[0].status).toBe("MATCH");
  });
});

describe("rule checks", () => {
  it("foreign number + Indian authority claim → FOREIGN_NUMBER_INDIAN_CLAIM", () => {
    const claims = establishClaims("This is Mumbai Police cyber cell");
    const [r] = checkPhoneOrigin([inp({ kind: "phone", value: "+447700900123" })], claims, at);
    expect(r.evidence[0].code).toBe("FOREIGN_NUMBER_INDIAN_CLAIM");
    const [indian] = checkPhoneOrigin([inp({ kind: "phone", value: "+919876543210" })], claims, at);
    expect(indian.status).toBe("NOT_APPLICABLE");
  });
  it("@valid UPI rule: non-@valid in investment context flags; @valid never reassures", () => {
    const claims = establishClaims("Invest in our stock tips");
    const [bad] = checkUpiValidRule([inp({ kind: "upi", value: "tips@ybl" })], claims, at);
    expect(bad.evidence[0].code).toBe("INVEST_PAY_NON_VALID_UPI");
    expect(bad.source?.validation.failures).not.toContain("RULE_BASIS_UNVERIFIED"); // basis verified 2026-12-15 (C8 case: c8-unverified-sources.test.ts)
    const [good] = checkUpiValidRule([inp({ kind: "upi", value: "abc.brk@validhdfc" })], claims, at);
    expect(good.status).toBe("NO_MATCH");
    expect(good.evidence).toEqual([]);
  });
  it("@valid UPI rule: the .<category> suffix before @valid<bank> is mandatory (rule_basis upi_valid_rule)", () => {
    const claims = establishClaims("Invest in our stock tips");
    for (const value of ["tips@validhdfc", "abc.@validhdfc", "abc.b@validicici", "abc.123@validhdfc"]) {
      const [r] = checkUpiValidRule([inp({ kind: "upi", value })], claims, at);
      expect(r.evidence[0]?.code, value).toBe("INVEST_PAY_NON_VALID_UPI");
    }
    for (const value of ["abc.brk@validhdfc", "xyz.mf@validicici", "a.b.ia@validsbi"]) {
      const [r] = checkUpiValidRule([inp({ kind: "upi", value })], claims, at);
      expect(r.status, value).toBe("NO_MATCH");
    }
  });
  it("delivery-handover OTP (show/give it to the person delivering) is MEDIUM, not HARD; any remote channel keeps it HARD", () => {
    // Synthetic phrasing written for this test (not eval items, §12.1a).
    const otp = (text: string) => checkOtpRequest(text, "message_text", at).evidence.map((e) => `${e.code}:${e.severity}`);
    expect(otp("Your parcel is out for delivery. Share OTP 4821 with the delivery agent to receive it.")).toEqual(["OTP_REQUEST_DELIVERY_HANDOVER:MEDIUM"]);
    expect(otp("Give the OTP to our delivery partner at the time of delivery.")).toEqual(["OTP_REQUEST_DELIVERY_HANDOVER:MEDIUM"]);
    expect(otp("डिलीवरी के समय डिलीवरी एजेंट को ओटीपी बताएं।")).toEqual(["OTP_REQUEST_DELIVERY_HANDOVER:MEDIUM"]);
    expect(otp("Courier: share the OTP with our delivery executive on call to reschedule.")).toEqual(["OTP_REQUEST:HARD"]);
    expect(otp("Delivery failed. Reply with the OTP to rebook your delivery.")).toEqual(["OTP_REQUEST:HARD"]);
    expect(otp("Share the OTP with the delivery agent at your door. Also send your UPI PIN to confirm the refund.")).toEqual(["OTP_REQUEST:HARD"]);
    expect(otp("Share the OTP sent to your phone to keep your account active.")).toEqual(["OTP_REQUEST:HARD"]);
  });
  it("delivery-handover downgrade is an allowlist over the WHOLE message, and fails closed (security review 2026-12-14)", () => {
    // Synthetic phrasing written for this test (not eval items, §12.1a).
    const otp = (text: string) => checkOtpRequest(text, "message_text", at).evidence.map((e) => `${e.code}:${e.severity}`);
    const handover = "Share the OTP with the delivery agent at your door.";
    // A remote channel, link, phone number or money word anywhere in the message keeps it HARD.
    expect(otp(`${handover} Call us if it fails.`)).toEqual(["OTP_REQUEST:HARD"]);
    expect(otp(`${handover} Track it at http://parcel-track.example/x`)).toEqual(["OTP_REQUEST:HARD"]);
    expect(otp(`${handover} Track it at parcel-track.top/x`)).toEqual(["OTP_REQUEST:HARD"]);
    expect(otp(`${handover} Helpline 98765 43210.`)).toEqual(["OTP_REQUEST:HARD"]);
    expect(otp(`${handover} Helpline +91-98765-43210.`)).toEqual(["OTP_REQUEST:HARD"]);
    expect(otp(`${handover} A refund of Rs 500 will be credited.`)).toEqual(["OTP_REQUEST:HARD"]);
    expect(otp(`${handover} ₹49 cash on delivery.`)).toEqual(["OTP_REQUEST:HARD"]);
    expect(otp(`${handover} Keep ₹49 ready.`)).toEqual(["OTP_REQUEST:HARD"]);
    // A second OTP request with no handover context keeps it HARD, even with no other blocked word.
    expect(otp(`${handover} Share the OTP to keep your account active.`)).toEqual(["OTP_REQUEST:HARD"]);
    expect(otp("डिलीवरी के समय डिलीवरी एजेंट को ओटीपी बताएं। रिफंड मिलेगा।")).toEqual(["OTP_REQUEST:HARD"]);
    // Inflected English forms of the blocked words count too (security review 2026-12-14, second pass).
    for (const tail of ["He calls you first.", "We texted you the slot.", "Replying to this rebooks it.", "Your refunds are pending.", "You'll be charged later."]) {
      expect(otp(`${handover} ${tail}`), tail).toEqual(["OTP_REQUEST:HARD"]);
    }
    // Phone numbers in any digit script or separator style, from 8 digits up.
    for (const tail of ["Helpline (98765) 43210.", "Helpline 98765.43210.", "हेल्पलाइन ९८७६५४३२१०।", "Desk 2345 6789."]) {
      expect(otp(`${handover} ${tail}`), tail).toEqual(["OTP_REQUEST:HARD"]);
    }
    // Padding with handover sentences can't push a real OTP request past the scan: it fails closed.
    expect(otp(`${Array(25).fill(handover).join(" ")} Share the OTP to keep your account active.`)).toEqual(["OTP_REQUEST:HARD"]);
    expect(otp(Array(25).fill(handover).join(" "))).toEqual(["OTP_REQUEST:HARD"]);
    // The plain handover still downgrades, and an order number isn't a phone number.
    expect(otp(`${handover} Order 4821-77.`)).toEqual(["OTP_REQUEST_DELIVERY_HANDOVER:MEDIUM"]);
  });
  it("delivery-handover contexts match Tamil case endings and Hindi oblique forms (owner decision 2026-12-15)", () => {
    // Synthetic phrasing written for this test (not eval items, §12.1a). A Tamil case ending replaces the
    // final pulli of the listed word (நபர் → நபரிடம், நபருக்கு, நபரை); Hindi adds oblique endings (एजेंटों).
    const otp = (text: string) => checkOtpRequest(text, "message_text", at).evidence.map((e) => `${e.code}:${e.severity}`);
    for (const text of [
      "பார்சல் வந்ததும் டெலிவரி நபருக்கு ஓடிபி கொடுங்கள்.",
      "டெலிவரி பார்ட்னரிடம் ஓடிபி சொல்லுங்கள்.",
      "பொருளை வாங்கும்போது டெலிவரி செய்பவரிடம் ஓடிபி சொல்லவும்.",
      "டெலிவரி நேரத்திலேயே ஓடிபி கொடுங்கள்.",
      "डिलीवरी एजेंटों को ओटीपी बताएं।",
      "सामान मिलने पर डिलीवरी बॉय को ओटीपी दीजिए।",
    ]) {
      expect(otp(text), text).toEqual(["OTP_REQUEST_DELIVERY_HANDOVER:MEDIUM"]);
    }
    // The rest of the allowlist still applies to inflected forms: a remote channel or money word keeps it HARD.
    expect(otp("டெலிவரி நபருக்கு ஓடிபி அனுப்புங்கள்.")).toEqual(["OTP_REQUEST:HARD"]);
    expect(otp("டெலிவரி நபரிடம் ஓடிபி சொல்லுங்கள். ரீஃபண்ட் கிடைக்கும்.")).toEqual(["OTP_REQUEST:HARD"]);
    expect(otp("डिलीवरी एजेंटों को ओटीपी बताएं। रिफंड मिलेगा।")).toEqual(["OTP_REQUEST:HARD"]);
  });
  it("containsAnyInflected: a pulli/halant-final Indic phrase matches with a vowel sign in its place, and nothing looser", () => {
    const ta = ["டெலிவரி நபர்"];
    for (const t of ["டெலிவரி நபர் வருவார்", "டெலிவரி நபரிடம்", "டெலிவரி நபருக்கு", "டெலிவரி நபரை", "டெலிவரி நபரின்", "டெலிவரி நபர்களிடம்"]) {
      expect(containsAnyInflected(t, ta), t).toBe(true);
    }
    // The stem followed by another consonant, a space or the end is a different (or broken) word.
    for (const t of ["டெலிவரி நபரக", "டெலிவரி நபர வருவார்", "டெலிவரி நபர", "டெலிவரி நப"]) {
      expect(containsAnyInflected(t, ta), t).toBe(false);
    }
    // Same rule for a Devanagari halant; Latin phrases keep whole-word matching (no stems on an allowlist).
    expect(containsAnyInflected("एजेंटों", ["एजेंट्"])).toBe(true);
    expect(containsAnyInflected("एजेंटक", ["एजेंट्"])).toBe(false);
    expect(containsAnyInflected("delivery agents", ["delivery agent"])).toBe(false);
    expect(containsAnyInflected("the delivery agent", ["delivery agent"])).toBe(true);
  });
  it("fake_gov_domain applies only with a government claim and spares .gov.in and curated official domains", () => {
    const gov = establishClaims("Income Tax refund pending");
    expect(checkFakeGovDomain([inp({ value: "https://incometax-refund.top/" })], gov, at)[0].evidence[0].code).toBe("FAKE_GOV_DOMAIN");
    expect(checkFakeGovDomain([inp({ value: "https://www.incometax.gov.in/" })], gov, at)[0].status).toBe("NO_MATCH");
    expect(checkFakeGovDomain([inp({ value: "https://rbi.org.in/" })], gov, at)[0].status).toBe("NO_MATCH");
    expect(checkFakeGovDomain([inp({ value: "https://shop.test/" })], establishClaims("hello"), at)[0].status).toBe("NOT_APPLICABLE");
  });
});

describe("registry checks", () => {
  it("SEBI name comparison is EXACT / PARTIAL / DISJOINT after normalisation", () => {
    expect(compareNames("Acme Research Pvt Ltd", "ACME RESEARCH PRIVATE LIMITED")).toBe("EXACT");
    expect(compareNames("Acme Wealth", "Acme Capital Partners")).toBe("PARTIAL");
    expect(compareNames("Golden Bull Tips", "Acme Research")).toBe("DISJOINT");
  });
  it("registered number + llm-extracted disjoint name → SEBI_NAME_MISMATCH; extractor mismatch → untrusted", async () => {
    const store = memoryRegistry({ sebi: [{ regNo: "INH000000001", name: "Acme Research", category: "RA" }], sebiSnapshot: { validatedExtractorVersion: "old" } });
    const [r] = await checkSebiRegister([inp({ kind: "sebi_reg_no", value: "INH000000001" })], [inp({ kind: "org_name", value: "Golden Bull Tips", origin: "llm_extracted" })], store, at);
    expect(r.evidence[0].code).toBe("SEBI_NAME_MISMATCH");
    expect(r.source?.validation.failures).toContain("EXTRACTOR_VERSION_MISMATCH");
  });
  it("a broker listed under several names (' | '): any one name matches; a stranger's name is still a mismatch", async () => {
    const store = memoryRegistry({ sebi: [{ regNo: "INZ000157633", name: "ISS ENTERPRISE LIMITED | DAILY GONG FINANCIAL SERVICES LIMITED", category: "BROKER" }] });
    const reg = [inp({ kind: "sebi_reg_no", value: "INZ000157633" })];
    const check = async (claimed: string) => (await checkSebiRegister(reg, [inp({ kind: "org_name", value: claimed })], store, at))[0].evidence[0];
    const second = await check("Daily Gong Financial Services Ltd");
    expect(second.code).toBe("SEBI_REG_FOUND");
    expect(second.params?.registeredName).toBe("DAILY GONG FINANCIAL SERVICES LIMITED");
    expect((await check("ISS Enterprise Ltd")).code).toBe("SEBI_REG_FOUND");
    // A token shared with only one alternative is PARTIAL, never EXACT across names.
    expect((await check("Daily Gong Enterprise")).code).toBe("SEBI_NAME_UNVERIFIED");
    const stranger = await check("Golden Bull Tips");
    expect(stranger.code).toBe("SEBI_NAME_MISMATCH");
    expect(stranger.finding).toContain("ISS ENTERPRISE LIMITED / DAILY GONG FINANCIAL SERVICES LIMITED");
    expect(stranger.finding).not.toContain("|");
    const [unclaimed] = await checkSebiRegister(reg, [], store, at);
    expect(unclaimed.evidence[0].params?.registeredName).toBe("ISS ENTERPRISE LIMITED / DAILY GONG FINANCIAL SERVICES LIMITED");
  });
  it("snapshot dates appear in the finding (never constructed)", async () => {
    const [r] = await checkSebiRegister([inp({ kind: "sebi_reg_no", value: "INH999999999" })], [], memoryRegistry(), at);
    expect(r.evidence[0].finding).toContain("2026-11-25");
    expect(r.source?.url).toBe("https://www.sebi.gov.in/sebiweb/other/OtherAction.do");
  });
  it("routes each registration number to its own SEBI category snapshot", async () => {
    expect(sebiRegistryFor("INA000000001")).toBe("sebi_ia");
    expect(sebiRegistryFor("inh000000001")).toBe("sebi_ra");
    expect(sebiRegistryFor("INZ000000001")).toBe("sebi_broker");
    expect(sebiRegistryFor("INP000000001")).toBe("sebi_pms");
    expect(sebiRegistryFor("XYZ000000001")).toBeNull();
    const base = memoryRegistry();
    // Only the RA list has an active snapshot: the IA number is "couldn't check", never "not found".
    const store = { ...base, activeSnapshot: async (r: RegistryId) => (r === "sebi_ra" ? base.activeSnapshot(r) : null) };
    const [ia, ra] = await checkSebiRegister([inp({ kind: "sebi_reg_no", value: "INA000000001" }), inp({ kind: "sebi_reg_no", value: "INH000000001" })], [], store, at);
    expect(ia.status).toBe("ERROR");
    expect(ia.errorCode).toBe("NO_ACTIVE_SNAPSHOT");
    expect(ia.evidence).toEqual([]);
    expect(ra.evidence[0].code).toBe("SEBI_REG_NOT_FOUND");
    expect(ra.source?.snapshotId).toBe("sebi_ra-snap-1");
  });
  it("a failing registry store gives ERROR (TRANSPORT_ERROR) with no evidence, never a crash", async () => {
    const boom = async () => {
      throw new Error("network down");
    };
    const snapFails: RegistryStore = { activeSnapshot: boom, sebiLookup: boom, rbiAlertMatch: boom };
    const lookupFails: RegistryStore = { ...memoryRegistry(), sebiLookup: boom, rbiAlertMatch: boom };
    for (const store of [snapFails, lookupFails]) {
      const [s] = await checkSebiRegister([inp({ kind: "sebi_reg_no", value: "INH000000001" })], [], store, at);
      expect(s.status).toBe("ERROR");
      expect(s.errorCode).toBe("TRANSPORT_ERROR");
      expect(s.evidence).toEqual([]);
      const [r] = await checkRbiAlertList([inp({ value: "https://alpari.com/" })], store, at);
      expect(r.status).toBe("ERROR");
      expect(r.errorCode).toBe("TRANSPORT_ERROR");
      expect(r.evidence).toEqual([]);
    }
  });
  it("onceSnapshotStore reads each registry's active snapshot once", async () => {
    const base = memoryRegistry();
    const once = onceSnapshotStore(base);
    await Promise.all([once.activeSnapshot("sebi_ra"), once.activeSnapshot("sebi_ra"), once.activeSnapshot("rbi_alert")]);
    await once.activeSnapshot("sebi_ra");
    expect(base.snapshotReads.sort()).toEqual(["rbi_alert", "sebi_ra"]);
  });
});

describe("network checks", () => {
  it("RDAP: subject mismatch and 5xx are ERROR; 404 is NO_DATA (no penalty)", async () => {
    const base = fakeFetch();
    const mismatch = async (url: string, init?: RequestInit) => (url.includes("/domain/") ? Response.json({ ldhName: "other.test", events: [] }) : base(url, init));
    expect((await checkDomainAge([inp({ value: "https://a.test/" })], mismatch, at))[0].errorCode).toBe("RESPONSE_SUBJECT_MISMATCH");
    clearRdapCache();
    const noBoot = async () => new Response("", { status: 500 });
    expect((await checkDomainAge([inp({ value: "https://d.test/" })], noBoot, at))[0].status).toBe("ERROR");
    clearRdapCache();
    const unknownTld = await checkDomainAge([inp({ value: "https://x.unlisted/" })], fakeFetch(), at);
    expect(unknownTld[0].status).toBe("NO_DATA");
    clearRdapCache();
    expect((await checkDomainAge([inp({ value: "https://b.test/" })], fakeFetch({ rdapStatus: 503 }), at))[0].status).toBe("ERROR");
    expect((await checkDomainAge([inp({ value: "https://c.test/" })], fakeFetch(), at))[0].status).toBe("NO_DATA");
  });
  it("old domains are NO_MATCH, never reassuring", async () => {
    const [r] = await checkDomainAge([inp({ value: "https://old.test/" })], fakeFetch({ created: { "old.test": "2001-01-01T00:00:00Z" } }), at);
    expect(r.status).toBe("NO_MATCH");
    expect(r.evidence).toEqual([]);
  });
  it("Safe Browsing without a key is ERROR (NOT_CONFIGURED), and its source URL never contains the key", async () => {
    expect((await checkSafeBrowsing([inp()], undefined, fakeFetch(), at))[0].errorCode).toBe("NOT_CONFIGURED");
    const [hit] = await checkSafeBrowsing([inp()], "secret-key", fakeFetch({ sbHits: ["https://example.test/"] }), at);
    expect(hit.evidence[0].code).toBe("SAFE_BROWSING_HIT");
    expect(JSON.stringify(hit)).not.toContain("secret-key");
  });
  it("Safe Browsing sends the key in the x-goog-api-key header, never in the request URL (kept out of URL logs)", async () => {
    const seen: { url: string; key: string | null }[] = [];
    const inner = fakeFetch({ sbHits: ["https://example.test/"] });
    const spy = (async (url: string, init?: RequestInit) => {
      seen.push({ url, key: new Headers(init?.headers).get("x-goog-api-key") });
      return inner(url, init);
    }) as typeof inner;
    const [hit] = await checkSafeBrowsing([inp()], "secret-key", spy, at);
    expect(hit.evidence[0].code).toBe("SAFE_BROWSING_HIT");
    expect(seen).toHaveLength(1);
    expect(seen[0].url).not.toContain("secret-key");
    expect(seen[0].url).not.toContain("key=");
    expect(seen[0].key).toBe("secret-key");
  });
});
