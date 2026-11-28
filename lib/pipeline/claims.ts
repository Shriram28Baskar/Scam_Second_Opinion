// Claim establishment (§6.3a.4). A claim is established DETERMINISTICALLY when a
// §6.2 keyword/authority list matches the text. The LLM can only add claims
// marked 'llm_only' (raise-only, §6.5), never remove deterministic ones.

import authority from "../../data/keywords/claimed_authority.json";
import finance from "../../data/keywords/finance_context.json";
import sebiClaim from "../../data/keywords/sebi_registration_claim.json";
import familyNew from "../../data/keywords/family_new_number.json";
import sideload from "../../data/keywords/sideload_phrases.json";
import { findPhrase, flatten, sentences } from "./keywords";
import type { ClaimEstablishment } from "./types";

export interface Claim {
  establishedBy: ClaimEstablishment;
  /** The exact phrase / quote that established it. */
  quote?: string;
}

export interface Claims {
  investment: Claim;
  kycBanking: Claim;
  government: Claim;
  organisation: Claim;
  /** SEBI registration asserted in words (used only when no SEBI number was extracted). */
  sebiKeyword: Claim;
  familyNewNumber: Claim;
  sideloadPhrase: Claim;
}

const NONE: Claim = { establishedBy: "none" };

function deterministic(text: string, phrases: string[], negations: string[] = []): Claim {
  for (const s of sentences(text)) {
    const hit = findPhrase(s, phrases);
    if (!hit) continue;
    if (negations.length && findPhrase(s, negations)) continue;
    return { establishedBy: "deterministic_extractor", quote: hit.phrase };
  }
  return NONE;
}

export function establishClaims(text: string): Claims {
  return {
    investment: deterministic(text, flatten(finance.investment)),
    kycBanking: deterministic(text, flatten(finance.kyc_banking)),
    government: deterministic(text, flatten(authority.government)),
    organisation: deterministic(text, flatten(authority.organisation)),
    sebiKeyword: deterministic(text, flatten(sebiClaim.phrases), flatten(sebiClaim.negations)),
    familyNewNumber: deterministic(text, flatten(familyNew.phrases)),
    sideloadPhrase: deterministic(text, flatten(sideload.phrases)),
  };
}

/** Finance/KYC context for claim-dependent severities (C4). */
export function financeContext(c: Claims): Claim {
  if (c.investment.establishedBy === "deterministic_extractor") return c.investment;
  if (c.kycBanking.establishedBy === "deterministic_extractor") return c.kycBanking;
  if (c.investment.establishedBy === "llm_only") return c.investment;
  return c.kycBanking;
}

export function isEstablished(c: Claim): boolean {
  return c.establishedBy !== "none";
}

/** Raise-only: add an llm_only claim where no deterministic one exists. */
export function withLlmClaim(c: Claim, quote: string): Claim {
  return c.establishedBy === "none" ? { establishedBy: "llm_only", quote } : c;
}

export const CLAIM_FILES = {
  "data/keywords/claimed_authority.json": authority,
  "data/keywords/finance_context.json": finance,
  "data/keywords/sebi_registration_claim.json": sebiClaim,
  "data/keywords/family_new_number.json": familyNew,
  "data/keywords/sideload_phrases.json": sideload,
} as const;
