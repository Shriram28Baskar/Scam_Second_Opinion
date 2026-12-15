# Proposal: SCRIPT_SIMILARITY bounds (U12), from the tune partition only

Status: **Option 2 bounds APPLIED, feature still off (owner decision 2026-12-15).** `lib/pipeline/checks/scripts.ts`
now has STRONG ≥ 0.92 and MEDIUM ≥ 0.88 (`script-similarity-1.1.0`), and `SCRIPT_SIMILARITY` stays `off` in production
until the owner finishes the benign label review and the bounds are re-measured (option 3). Drafted 2026-12-15.

> **Update (2026-12-15, later):** the owner's label review is done (156 labels confirmed, 0 dropped; see the
> [progress log](../IMPLEMENTATION_PLAN.md)). What remains is step 3 below: re-run this measurement with the confirmed
> labels, then decide whether to turn `SCRIPT_SIMILARITY` on. The caveat about `pending:owner` labels below no longer
> applies.

## How this was measured

`node --import ./scripts/ts-hooks.mjs scripts/tune-similarity.mts`, after `npm run eval` filled the embedding cache.
The script drops every `test` item **before** computing anything (§12.1a.2), so no test result informs this. For each
tune item it takes the best cosine similarity between the item's source text (gemini-embedding-2, 768 dims) and the
145-row script library. Media items share their parent's text and are counted once: 69 unique tune texts.

Caveats:
- **The benign labels are as authored (`pending:owner`).** Nothing here is final until you review them.
- The production check embeds the *redacted* message, not the raw source text, so live numbers can differ a little.
- n is small: 36 library-type scams, 4 novel scams and 29 benign.

## Results (tune)

| | n | min | p10 | p50 | p90 | max |
|---|---|---|---|---|---|---|
| Scams of library types | 36 | 0.859 | 0.869 | 0.905 | 0.939 | 0.954 |
| Novel scams (held-out types) | 4 | 0.834 | 0.834 | 0.846 | 0.854 | 0.854 |
| Benign (as authored) | 29 | 0.779 | 0.783 | 0.821 | 0.852 | 0.869 |

| Bound | Library scams at or above | Novel | Benign at or above |
|---|---|---|---|
| 0.75 (today's MEDIUM) | 36/36 | 4/4 | **29/29** |
| 0.85 (today's STRONG) | 36/36 | 1/4 | 4/29 |
| 0.87 | 32/36 | 0/4 | 0/29 |
| 0.88 | 30/36 | 0/4 | 0/29 |
| 0.90 | 20/36 | 0/4 | 0/29 |
| 0.92 | 13/36 | 0/4 | 0/29 |

The highest benign texts are Hindi/Tamil courier, tax-refund and loan-EMI notices (0.869, 0.863, 0.852), which sit
close to the library's parcel, refund and loan scripts.

## What it means

- Today's MEDIUM bound flags **every** tune benign message. That is why the feature is off.
- No bound separates the two groups with a margin: the top benign (0.869) is above the lowest library scam (0.859).
  The script can only add a line to a verdict that the LLM and the rules already reached; it can't separate scams
  from look-alike legitimate notices by itself.
- Novel scams never reach a useful bound, as expected: similarity can't help with new scripts (§12.1 "novel").

## Options for you

1. **Keep it off** (today). For context only (test results, not used for this proposal): ablation (b) vs (c) gives
   100% recall either way; strict recall is 72.0% without it and 92.1% with today's bounds. Part of that gain is the
   same over-matching that flags benign texts, so it isn't free.
2. **Turn it on with MEDIUM ≥ 0.88, STRONG ≥ 0.92** (my recommendation if you want it on): 0/29 tune benign and 30/36
   library scams at MEDIUM. Re-check once your benign labels are in, and expect a live false match now and then
   (a bill reminder measured 0.884 in the 2026-12-11 smoke test).
3. **Re-measure after the review**: run the eval, then this script, with confirmed labels.

Any change bumps the check version and is re-measured on `test` only once, after the decision.
