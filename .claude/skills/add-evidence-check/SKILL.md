---
name: add-evidence-check
description: Verify evidence, claims, sources, and provenance before implementing or modifying scam detection and scam analysis functionality.
---

# Evidence Verification Workflow

When implementing or reviewing scam analysis functionality:

1. Identify every factual claim being used.
2. Separate verified facts, user-provided claims, and AI-generated inferences.
3. Identify the original source of each piece of evidence.
4. Check whether the evidence is relevant to the specific claim.
5. Prefer independent corroboration over repeated copies of the same claim.
6. Check source reliability and information freshness.
7. Never fabricate URLs, citations, evidence, or verification results.
8. Explicitly identify missing or contradictory evidence.
9. Preserve evidence provenance in the data model.
10. Distinguish evidence confidence from the overall scam risk score.

## Output Requirements

For every evidence assessment, identify:

- Claim
- Evidence
- Source
- Verification status
- Reliability limitations
- Timestamp or freshness
- Confidence and uncertainty

## Critical Rule

Absence of evidence is not proof that something is legitimate.

Never label a message, website, phone number, or transaction as definitively safe based only on an AI-generated assessment.
