// DETERMINISTIC_RULE checks (§6.3, §6.3a.3): otp_request, remote_access_request,
// sideload_app, phone_origin, upi_valid_rule, fake_gov_domain.

import otpFile from "../../../data/keywords/otp_request.json";
import remoteFile from "../../../data/keywords/remote_access.json";
import brandFile from "../../../data/registries/brand_domains.json";
import { financeContext, isEstablished, type Claims } from "../claims";
import { isGovernmentDomain, registrableDomain } from "../domain";
import { APK_FILENAME } from "../extract";
import { containsAnyInflected, containsAnyStem, flatten, sentenceRule } from "../keywords";
import type { CheckResult, InputValue } from "../types";
import { curatedHashOk, makeEvidence, messageInput, result, ruleSource } from "./common";

export const RULES_VERSION = "rules-1.4.0"; // 1.1.0: APK filenames in any script and with () or [] (review finding 2); 1.2.0: @valid UPI needs the .<category> suffix, delivery-handover OTP is MEDIUM; 1.3.0: handover contexts match Tamil case endings; 1.4.0: .bank.in is a registrable suffix (official bank sites)

const OTP_HASH_OK = curatedHashOk("data/keywords/otp_request.json", otpFile);
const REMOTE_HASH_OK = curatedHashOk("data/keywords/remote_access.json", remoteFile);

// Delivery handover (owner decision 2026-12-14) is an ALLOWLIST, fail-closed (security review 2026-12-14):
// MEDIUM only when every OTP-request sentence names an in-person delivery handover AND the whole message
// has no remote-channel word, link, phone number or money word. Anything else, including a message with
// more OTP-request sentences than we scan, stays HARD.
const OTP_SCAN_MAX = 20;
const LINKISH = /https?:\/\/|www\.|\b[\p{L}\p{N}-]+\.[a-z]{2,}(?:\/|\b)/iu;
// 8+ digits in any script (\p{Nd}: Devanagari, Tamil, fullwidth…) with common separators between them.
const PHONEISH = /(?:\p{Nd}[\s()./+\u2010-\u2015-]{0,3}){8,}/u;
const RUPEE = /₹|(?<![a-z])rs\.?\s?\p{Nd}/iu;
function isDeliveryHandoverOnly(
  text: string,
  first: NonNullable<ReturnType<typeof sentenceRule>>,
  terms: string[],
  requests: string[],
  negations: string[],
): boolean {
  const d = otpFile.delivery_handover;
  if (containsAnyStem(text, flatten(d.remote_channels)) || containsAnyStem(text, flatten(d.money_words))) return false;
  if (LINKISH.test(text) || PHONEISH.test(text) || RUPEE.test(text)) return false;
  const contexts = flatten(d.contexts);
  let rest = text;
  let h: ReturnType<typeof sentenceRule> = first;
  for (let n = 0; h; n++) {
    if (n >= OTP_SCAN_MAX) return false; // fail closed: never decide on a partial scan
    if (!containsAnyInflected(h.sentence, contexts)) return false; // Tamil case endings (owner decision 2026-12-15)
    rest = rest.replace(h.sentence, " ");
    h = sentenceRule(rest, terms, requests, negations);
  }
  return true;
}

export function checkOtpRequest(text: string, origin: InputValue["origin"], checkedAt: string): CheckResult {
  const input = messageInput(origin);
  const source = ruleSource("OTP / PIN request rule", checkedAt, { hashOk: OTP_HASH_OK });
  const terms = flatten(otpFile.terms);
  const requests = flatten(otpFile.requests);
  const negations = flatten(otpFile.negations);
  const hit = sentenceRule(text, terms, requests, negations);
  if (!hit) return result("otp_request", RULES_VERSION, input, "NO_MATCH", { valueSensitive: false, source });
  if (isDeliveryHandoverOnly(text, hit, terms, requests, negations)) {
    return result("otp_request", RULES_VERSION, input, "MATCH", {
      valueSensitive: false,
      source,
      evidence: [
        makeEvidence(
          {
            code: "OTP_REQUEST_DELIVERY_HANDOVER",
            checkId: "otp_request",
            severity: "MEDIUM",
            provenance: "DETERMINISTIC_RULE",
            findingKind: "presence",
            claim: { text: "asks for an OTP at a delivery handover", quote: hit.sentence, quoteVerified: true, establishedBy: "deterministic_extractor" },
            finding: `The message asks the reader to ${hit.request} a ${hit.subject} with a delivery person.`,
            source,
            limitations: ["limit.otp_request"],
          },
          input,
        ),
      ],
    });
  }
  return result("otp_request", RULES_VERSION, input, "MATCH", {
    valueSensitive: false,
    source,
    evidence: [
      makeEvidence(
        {
          code: "OTP_REQUEST",
          checkId: "otp_request",
          severity: "HARD",
          provenance: "DETERMINISTIC_RULE",
          findingKind: "presence",
          claim: { text: "asks for an OTP / PIN / password", quote: hit.sentence, quoteVerified: true, establishedBy: "deterministic_extractor" },
          finding: `The message asks the reader to ${hit.request} a ${hit.subject}.`,
          source,
          limitations: ["limit.otp_request"],
        },
        input,
      ),
    ],
  });
}

export function checkRemoteAccess(text: string, origin: InputValue["origin"], checkedAt: string): CheckResult {
  const input = messageInput(origin);
  const source = ruleSource("Remote-access app request rule", checkedAt, { hashOk: REMOTE_HASH_OK });
  const hit = sentenceRule(text, remoteFile.apps, flatten(remoteFile.requests));
  if (!hit) return result("remote_access_request", RULES_VERSION, input, "NO_MATCH", { valueSensitive: false, source });
  return result("remote_access_request", RULES_VERSION, input, "MATCH", {
    valueSensitive: false,
    source,
    evidence: [
      makeEvidence(
        {
          code: "REMOTE_ACCESS_REQUEST",
          checkId: "remote_access_request",
          severity: "HARD",
          provenance: "DETERMINISTIC_RULE",
          findingKind: "presence",
          claim: { text: "asks to install or open a remote-access app", quote: hit.sentence, quoteVerified: true, establishedBy: "deterministic_extractor" },
          finding: `The message asks the reader to use ${hit.subject}.`,
          source,
          limitations: ["limit.remote_access"],
          params: { app: hit.subject },
        },
        input,
      ),
    ],
  });
}

/** sideload_app: one result per URL (value-sensitive) plus one for the text (filename / phrase). */
export function checkSideload(
  text: string,
  urls: InputValue[],
  claims: Claims,
  origin: InputValue["origin"],
  checkedAt: string,
): CheckResult[] {
  const ctx = financeContext(claims);
  const inFinance = isEstablished(ctx);
  const source = ruleSource("Sideloaded-app rule", checkedAt);
  const evidenceFor = (input: InputValue, quote: string, kind: "apk" | "phrase") =>
    makeEvidence(
      {
        code: "SIDELOAD_APP",
        checkId: "sideload_app",
        // HARD only in finance/KYC context (claim-dependent, C4); STRONG otherwise.
        severity: inFinance ? (kind === "apk" ? "HARD" : "STRONG") : kind === "apk" ? "STRONG" : "SOFT",
        provenance: "DETERMINISTIC_RULE",
        findingKind: "presence",
        claimDependent: inFinance,
        claim: {
          text: inFinance ? "finance / KYC context" : "app install request",
          quote: inFinance ? ctx.quote : quote,
          quoteVerified: true,
          establishedBy: inFinance ? ctx.establishedBy : "deterministic_extractor",
        },
        finding: kind === "apk" ? "The link downloads an Android app file (.apk) directly, outside the Play Store." : "The message asks the reader to install an app from a link.",
        source,
        limitations: ["limit.sideload_app"],
      },
      input,
    );

  const out: CheckResult[] = urls.map((u) => {
    const isApk = /\.apk$/i.test(new URL(u.value).pathname);
    return result("sideload_app", RULES_VERSION, u, isApk ? "MATCH" : "NO_MATCH", {
      valueSensitive: true,
      source,
      evidence: isApk ? [evidenceFor(u, u.value, "apk")] : [],
    });
  });

  const textInput = messageInput(origin);
  const fileMatch = APK_FILENAME.exec(text);
  const urlApk = urls.some((u) => /\.apk$/i.test(new URL(u.value).pathname));
  if (fileMatch && !urlApk) {
    out.push(result("sideload_app", RULES_VERSION, textInput, "MATCH", { valueSensitive: false, source, evidence: [evidenceFor(textInput, fileMatch[0], "apk")] }));
  } else if (isEstablished(claims.sideloadPhrase) && !urlApk) {
    out.push(
      result("sideload_app", RULES_VERSION, textInput, "MATCH", {
        valueSensitive: false,
        source,
        evidence: [evidenceFor(textInput, claims.sideloadPhrase.quote ?? "", "phrase")],
      }),
    );
  }
  return out;
}

export function checkPhoneOrigin(phones: InputValue[], claims: Claims, checkedAt: string): CheckResult[] {
  const source = ruleSource("Phone country-code rule", checkedAt);
  const indianClaim = [claims.government, claims.investment, claims.organisation].find((c) => c.establishedBy === "deterministic_extractor") ??
    [claims.government, claims.investment, claims.organisation].find(isEstablished);
  return phones.map((p) => {
    const foreign = !p.value.startsWith("+91");
    if (!foreign || !indianClaim) {
      return result("phone_origin", RULES_VERSION, p, foreign ? "NO_MATCH" : "NOT_APPLICABLE", { valueSensitive: true, source });
    }
    const cc = /^\+(\d{1,3})/.exec(p.value)?.[1] ?? "?";
    return result("phone_origin", RULES_VERSION, p, "MATCH", {
      valueSensitive: true,
      source,
      evidence: [
        makeEvidence(
          {
            code: "FOREIGN_NUMBER_INDIAN_CLAIM",
            checkId: "phone_origin",
            severity: "STRONG",
            provenance: "DETERMINISTIC_RULE",
            findingKind: "presence",
            claimDependent: true,
            claim: { text: "claims an Indian authority, bank or investment service", quote: indianClaim.quote, quoteVerified: true, establishedBy: indianClaim.establishedBy },
            finding: `The contact number has country code +${cc}, not India (+91).`,
            source,
            limitations: ["limit.phone_origin"],
            params: { countryCode: `+${cc}` },
          },
          p,
        ),
      ],
    });
  });
}

// Personal-account PSP handles (consumer UPI apps). An organisation collecting on
// one of these is a red flag (PERSONAL_UPI_FOR_ORG).
const PERSONAL_PSPS = new Set([
  "ybl", "ibl", "axl", "okaxis", "oksbi", "okhdfcbank", "okicici", "paytm", "ptyes", "ptaxis", "pthdfc", "ptsbi", "upi", "apl", "yapl",
  "fam", "jupiteraxis", "freecharge", "slc", "abfspay", "waaxis", "wahdfcbank", "wasbi", "waicici", "naviaxis", "superyes",
]);

export function checkUpiValidRule(upis: InputValue[], claims: Claims, checkedAt: string): CheckResult[] {
  const source = ruleSource("SEBI @valid UPI rule", checkedAt, { ruleBasisId: "upi_valid_rule" });
  const invest = claims.investment;
  const org = [claims.government, claims.organisation].find((c) => c.establishedBy === "deterministic_extractor") ??
    [claims.government, claims.organisation].find(isEstablished);
  return upis.map((u) => {
    const [local = "", psp = ""] = u.value.split("@");
    // rule_basis upi_valid_rule: <name>.<category>@valid<bank>, and the category suffix is mandatory. The
    // category list itself is not enumerated in our basis (brk, mf are examples), so any 2+ letter suffix passes.
    const isValidHandle = /^valid[a-z]+$/.test(psp) && /^[a-z0-9][a-z0-9._-]*\.[a-z]{2,}$/.test(local);
    if (isEstablished(invest) && !isValidHandle) {
      return result("upi_valid_rule", RULES_VERSION, u, "MATCH", {
        valueSensitive: true,
        source,
        evidence: [
          makeEvidence(
            {
              code: "INVEST_PAY_NON_VALID_UPI",
              checkId: "upi_valid_rule",
              severity: "STRONG",
              provenance: "DETERMINISTIC_RULE",
              findingKind: "presence",
              claimDependent: true,
              claim: { text: "investment context", quote: invest.quote, quoteVerified: true, establishedBy: invest.establishedBy },
              finding: `Investment payment requested to ${u.value}, which is not a SEBI '@valid' UPI ID.`,
              source,
              limitations: ["limit.upi_valid_rule"],
              params: { upi: u.value },
            },
            u,
          ),
        ],
      });
    }
    if (org && PERSONAL_PSPS.has(psp)) {
      return result("upi_valid_rule", RULES_VERSION, u, "MATCH", {
        valueSensitive: true,
        source,
        evidence: [
          makeEvidence(
            {
              code: "PERSONAL_UPI_FOR_ORG",
              checkId: "upi_valid_rule",
              severity: "STRONG",
              provenance: "DETERMINISTIC_RULE",
              findingKind: "presence",
              claimDependent: true,
              claim: { text: "claims to be an organisation or authority", quote: org.quote, quoteVerified: true, establishedBy: org.establishedBy },
              finding: `Payment requested to ${u.value}, a personal UPI handle, while claiming to be an organisation.`,
              source,
              limitations: ["limit.upi_valid_rule"],
              params: { upi: u.value },
            },
            u,
          ),
        ],
      });
    }
    return result("upi_valid_rule", RULES_VERSION, u, isEstablished(invest) || org ? "NO_MATCH" : "NOT_APPLICABLE", { valueSensitive: true, source });
  });
}

const OFFICIAL_REGISTRABLE = new Set(brandFile.rows.map((r) => registrableDomain(r.domain)));

export function checkFakeGovDomain(urls: InputValue[], claims: Claims, checkedAt: string): CheckResult[] {
  const source = ruleSource("Government-domain rule", checkedAt, { ruleBasisId: "fake_gov_domain" });
  const gov = claims.government;
  return urls.map((u) => {
    if (!isEstablished(gov)) return result("fake_gov_domain", RULES_VERSION, u, "NOT_APPLICABLE", { valueSensitive: true, source });
    const host = new URL(u.value).hostname;
    if (isGovernmentDomain(host) || OFFICIAL_REGISTRABLE.has(registrableDomain(host))) {
      return result("fake_gov_domain", RULES_VERSION, u, "NO_MATCH", { valueSensitive: true, source });
    }
    return result("fake_gov_domain", RULES_VERSION, u, "MATCH", {
      valueSensitive: true,
      source,
      evidence: [
        makeEvidence(
          {
            code: "FAKE_GOV_DOMAIN",
            checkId: "fake_gov_domain",
            severity: "HARD",
            provenance: "DETERMINISTIC_RULE",
            findingKind: "presence",
            claimDependent: true,
            claim: { text: "claims to be a government authority", quote: gov.quote, quoteVerified: true, establishedBy: gov.establishedBy },
            finding: `Claims to be a government body, but the website ${host} is not a .gov.in or .nic.in domain.`,
            source,
            limitations: ["limit.fake_gov_domain"],
            params: { domain: host },
          },
          u,
        ),
      ],
    });
  });
}
