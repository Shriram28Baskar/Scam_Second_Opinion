# ADR 0002: Detection pipeline core, and hosted Supabase instead of local Docker

> **Status note (2026-12-15, added later; the decision text below is unchanged):** the detection pipeline is built and deployed, and the app runs on hosted Supabase in Mumbai (`ap-south-1`, migrations 0001–0006 applied 2026-12-14). A formal "Accepted"
> from the owner is not recorded, so the status line stays as written. Current state: [STATUS.md](../STATUS.md).

- Status: Proposed (awaiting owner review)
- Date: 2026-11-28
- Scope: M1 core (text pipeline), parts of M2 (evidence checks), web `/check` fallback

## Context

T1b (local Supabase on Docker, fully offline) could not run on the
development machine: 8 GB RAM, ~6.1 GB committed at idle, Gate B
(≥ 2,560 MiB available with Docker running) unreachable. The owner set
the goal as a hackathon-ready, fully functional product and chose
**hosted Supabase + Vercel**, dropping local Docker. The T1b scripts in
`C:\dev\t1b-run` are kept, unused.

## Decisions

1. **One pure pipeline**: `analyze(input, deps)` in `lib/pipeline/index.ts`.
   All I/O (LLM providers, registry store, fetch, redirect hop, clock) is
   injected. The web checker, the future WhatsApp bot and the eval harness
   call the same function. Tests run fully offline.
2. **Spec §6.3a implemented as written** (`lib/pipeline/provenance.ts`):
   caps C1–C11 with "lowest cap wins", derived reliability, all-or-nothing
   coverage over required checks, contradictions, and C10 suppression of
   reassurance. Fusion (`fuse.ts`) is `max(FLOOR, MODEL_ADJUSTED)`. FLOOR₀
   is computed separately with all model content removed and returned for
   audit. Properties P1–P6 have dedicated tests, including seeded randomised
   tests for P1 and P6.
3. **Honest defaults**: nothing in `data/registries/sources.json` or
   `data/rules/rule_basis.json` is marked `verified`; that needs a person.
   Until the owner verifies them, curated and registry findings are capped
   (C8) and coverage stays incomplete for URL messages. A missing API key,
   snapshot or model makes the check `ERROR`. That can only raise a verdict,
   never produce a false "no warning signs".
4. **Gemini via REST, no SDK dependency** (`lib/llm/gemini.ts`). The request
   shape comes from the Interactions structured-output docs
   (`POST /v1beta/interactions`, `x-goog-api-key`, `response_format`,
   `store: false`). The response shape was not documented on the pages
   read, so parsing fails closed (`SCHEMA_INVALID` → coverage incomplete).
   The model id comes only from `GEMINI_MODEL_FAST`.
5. **RDAP via the IANA bootstrap (RFC 9224)** instead of `rdap.org`.
   `rdap.org` returned HTTP 403 to server-side requests on 2026-11-28. The
   bootstrap resolves the authoritative registry server per TLD (https
   only). A live probe confirmed that `.in` returns creation dates through
   NIXI, which resolves spec item V-RDAP-IN.
6. **Safe Browsing v4 Lookup** for simplicity. v5 `hashes:search` (more
   private) is the documented upgrade path. Non-commercial terms apply.
7. **SSRF-safe redirect resolver** (`lib/security/ssrf.ts`). Every resolved
   address is checked at connect time through a custom `lookup`, which
   defeats DNS rebinding. The resolver allows http/https and default ports
   only, sends HEAD (falling back to GET) and never reads the body.
8. **Curated data as JSON, not CSV**, so it is bundled with the build and
   hashed. `npm run manifest` writes `data/manifest.json`, and a test fails
   when the manifest is stale (`HASH_MISMATCH` semantics).
9. **Mentioning a regulator is not a government claim.** SEBI, RBI and
   Aadhaar were removed from the government-claim list after a live smoke
   test produced `FAKE_GOV_DOMAIN` on "SEBI registered". SEBI claims are
   handled by the SEBI checks.
10. **Lookalike edit-distance precision guard.** An edit-distance-only match
    is HARD only when the message names the brand; otherwise it is MEDIUM.
    This guards against cases like kodak.com versus kotak.com.

## Deviations from the spec (owner to confirm)

- Spec `data/*.csv` files are JSON (decision 8).
- The rate limiter is in-memory per instance (best effort on serverless).
  The durable version belongs in Supabase.
- SEBI and RBI registry checks run against a `RegistryStore` interface.
  The Supabase implementation and the ingest scripts (§6.3a.3 lifecycle)
  are not built yet, so these checks currently return
  `NO_ACTIVE_SNAPSHOT`.
- Hindi and Tamil strings are machine-drafted and marked for native review
  (§9.1).

## Consequences

- Without keys and verified sources, most link messages land at
  CANT_VERIFY. That is the correct, honest outcome, but it is less
  impressive in a demo. The owner checklist in `docs/STATUS.md` lists what
  to verify or configure to unlock DIRECT evidence.
- Deterministic signals already reach SCAM on their own: OTP/PIN requests,
  remote-access requests and sideloaded APKs in a finance context.
