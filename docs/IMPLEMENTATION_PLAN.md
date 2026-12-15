# Scam Second Opinion: implementation plan (v2, 2026-11-28)

> **Current state (2026-12-15): built, deployed and tested live.** For a one-page summary read
> [STATUS.md](STATUS.md); for a guide to every document, [docs/README.md](README.md). This file is the history: the
> plan, the owner decisions, and §C, the append-only progress log (its latest rows are the current facts). The
> "Still blocked" rows and "Resume point" sections at the end of §C are kept as written at the time and are **no
> longer current**.
>
> **Contents:** [§A v2 review](#a-v2-review-research-findings-and-plan-changes) ·
> [§B owner decisions](#b-owner-decisions-needed-blocking-where-marked) ·
> [§C progress log](#c-progress-log-update-after-every-step) · [§D sources](#d-sources-consulted-for-v2-2026-11-28) ·
> [v1 plan](#v1-plan-unchanged-a-above-overrides-it-where-they-conflict)

> **Resume here (original note).** This file is versioned in the repo. Read §A (what v2 changes and why), §B (open owner
> decisions) and §C (progress log) first. The v1 plan follows unchanged as §0–§7, and §A overrides it
> wherever they conflict. The spec `spec/SCAM_SECOND_OPINION_SPEC.md` stays the source of truth.

## A. v2 review: research findings and plan changes

The v1 plan was checked against the spec, the code, and the live primary sources on 2026-11-28.
Each change says where the evidence came from. **Status:** "adopted" means it follows from the spec or
from a verified fact. "PROPOSED" means it needs owner approval (see §B).

### A1. The schema must follow spec §8 and §8.1, not the v1 sketch (adopted)
- **The problem:** v1 §1.2 lists registry statuses `pending_review|active|retired|rejected`.
  - Spec §6.3a.3 and §8.1 define a different lifecycle: `staged → validated|pending_review|rejected → active → superseded`.
  - That lifecycle is enforced by `registry_snapshots_guard`, `registry_rows_guard`, no-TRUNCATE triggers and `activate_registry_snapshot()` (stale-baseline and extractor checks).
  - It also needs `check_registry_snapshots`, the `checks_verdict_ge_floor` constraint, and least-privilege revokes.
  - Building the v1 sketch would silently drop spec guarantees.
- **The change:** the migrations implement §8 and §8.1. Splitting them is PROPOSED (B1):
  - `0001_core.sql`: the §8 tables needed now, namely users (see A2), circles, circle_members, cases, checks, alerts, registry_sebi, registry_rbi_alert, plus `processed_messages` and `rate_limits` (from v1);
  - `0002_evidence_provenance.sql`: §8.1 sections 0–3 and 6 (registry lifecycle, checks provenance columns and constraints, least privilege), as written in the spec;
  - `0003_scripts.sql` (Day 6): `vector`, `scam_scripts` with the §8.1 section-4 provenance columns, and the `match_scripts` RPC;
  - `0004_community.sql` (M7, only if built): §8.1 section 5.
  The reason: §8.1 `alter`s `scam_scripts` and `indicators`. Creating those tables early just to satisfy it would add unused surface.
- **Registry ids:** the spec uses `sebi_ia | sebi_ra | sebi_broker | sebi_pms | rbi_alert`. The code uses one `sebi` id.
  - Each SEBI category is a separate published file, so snapshots must be per category.
  - Change: `RegistryId` gains the category ids, and the lookup routes by prefix (INA→ia, INH→ra, INZ→broker, INP→pms).
  - `checkSebiRegister` reads the active snapshot of the matching category.
  - The prefix-to-category mapping is part of V2 and gets verified against the ingested files.

### A2. WhatsApp identity: business-scoped user IDs (adopted; affects the `users` schema)
- **Source:** Meta "Business-scoped user IDs" docs and the changelog, read 2026-11-28.
  - BSUIDs have appeared in webhooks since early April 2026, at `contacts[].user_id` and `messages[].from_user_id`, plus `statuses[].recipient_user_id`.
  - **`messages[].from` and `contacts[].wa_id` (the phone number) can be omitted.** That happens for users who have a username, unless the business has exchanged messages with that number in the last 30 days or the user is in the business contact book.
  - Sending to a BSUID uses `recipient` instead of `to`, supported from July 2026. Error 131062 means a BSUID recipient isn't supported for that message type.
  - A BSUID is regenerated when the user changes their phone number. That arrives as a `system` message (`user_changed_user_id`).
- **What this changes:**
  1. `users` is keyed by a **keyed hash** of the BSUID: `HMAC-SHA256(USER_ID_HMAC_KEY, channel:id)`. We never key on the phone number.
  2. **v1 said "never store the raw id", but replies and guardian alerts need a sendable address.** So `users.channel_address_enc` stores the address (BSUID, or wa_id when there is no BSUID), encrypted in the app with AES-256-GCM under `ADDRESS_ENC_KEY`. Plaintext exists only in memory while sending. This is PROPOSED (B2). The alternative, Supabase Vault, is heavier to use from REST.
  3. **"Call Amma" (`tel:`) needs the elder's phone number, which the webhook may not include.** Onboarding step 3 (§7.1) asks the elder to share their own number for the guardian's call button, with explicit consent. If they don't, the alert shows no call button. We never guess the number.
  4. Handle `system.user_changed_user_id` by re-keying the user row.
  5. Spec §7.4's "registered number" for callbacks becomes the member's **registered channel address** (BSUID). V16, forwarded-sender metadata, is still unknown.

### A3. Supabase keys and project (adopted)
- **Source:** Supabase docs "Understanding API keys" and "Migrating to publishable and secret API keys".
  - **Legacy `anon` and `service_role` keys stop working at the end of 2026.** Use a **secret key** (`sb_secret_...`) on the server.
  - A secret key is sent on the `apikey` header only, which supabase-js does. Secret keys also return 401 when used from a browser User-Agent.
- **The change:** the env var becomes `SUPABASE_SECRET_KEY`. `lib/env.ts` accepts `SUPABASE_SERVICE_ROLE_KEY` as a deprecated fallback name.
- `@supabase/supabase-js@2.119.2` is **already a dependency** in `package.json`. v1 §1.3 said to "propose adding it". No new dependency is needed: use it with `auth: { persistSession: false }`, server-only.
- **There is no Supabase project for this app yet.** The account has two other projects (in ap-southeast-2 and ap-south-1), both INACTIVE. The free plan allows two active projects. The owner creates a new ap-south-1 project. **I will not touch the existing projects.**
- The new project should be Postgres 17, which satisfies V17 (`hashtextextended`, PG ≥ 11). Confirm with `get_project` once it exists.

### A4. SEBI source (adopted; changes Day 1 order)
- **Observed 2026-11-28:**
  - `www.sebi.gov.in` and `siportal.sebi.gov.in` **do not resolve from this dev machine's network**. The local resolver returns SERVFAIL; 8.8.8.8 times out.
  - The web-fetch tool hit the same DNS failure.
  - `rbi.org.in` and `bseindia.com` are reachable from here.
- **Unverified search snippet (tier 3, not evidence):** SEBI's "Recognised Intermediaries" page (`/sebiweb/other/OtherAction.do?doRecognised=yes`) lists IA (count 1045) and RA (count 2218), dated "Sep 25, 2026", with download options. The owner must confirm this in a browser.
- **The change:** the **primary** SEBI path for Day 1 is `ingest-sebi --file <path>`, run on a file the owner downloads in a browser. Automated download is attempted later from Vercel or another network, never assumed.
- The SEBI parser's column mapping and the **INA/INH/INZ/INP + 9 digits format (V2)** are finalised only after inspecting a real file. Until then the parser is written against the documented lifecycle and a hand-built fixture **that is labelled synthetic**.
- **Third-party copies (Scribd, AlgoTest, Apify) are never a source** (tier 3).

### A5. RBI source (adopted)
- **Source:** `https://rbi.org.in/scripts/Bs_viewcontent.aspx?Id=4235`, HTTP 200, read 2026-11-28.
  - **The spec's URL `rbi.org.in/en/web/rbi/alert-list` returns 404.**
  - Heading: "Alert List (Updated as on November 19, 2025)".
  - An HTML table with columns `Sr. No | Name | Website`, 95 rows.
  - Some rows have several URLs (row 27, OctaFX), and rows 54–56 and 75 say "Mobile Application" instead of a URL.
  - Also offered as a PDF (`rbidocs.rbi.org.in/.../ALERTLIST10022023...PDF`).
  - Disclaimers quoted verbatim: "This list is not exhaustive." and "An entity not appearing in the list should not be assumed to be authorised by the RBI."
- **The change:**
  - `ingest-rbi` parses the HTML table, splits multi-URL cells, and stores "Mobile Application" as name-only.
  - `publisher_as_of` is parsed from the heading, never inferred.
  - Fixture: the saved page, in a new untrusted-data directory.
  - `sources.json` `source_url` is set to that URL, still `unverified` until the owner confirms it.

### A6. Freshness will cap the headline demo unless U1 is decided (DECIDED 2026-12-15, B3)
- Spec §6.3a.3 defines `asOf = publisher_as_of ?? last_retrieved_at`, and FRESH means `checkedAt − asOf ≤ max_age_days`.
- With today's proposed values:
  - **RBI:** `publisher_as_of` is 2025-11-19 and `max_age_days` is 30. That is STALE, so C7 caps `RBI_ALERT_LIST_HIT` to STRONG and the verdict is never SCAM.
  - **SEBI:** the reported date is 2026-09-25 and `max_age_days` is 14. That is STALE, so C6 caps `SEBI_REG_NOT_FOUND` to **MEDIUM**. That destroys the §13 beat-2 headline.
- The publishers update irregularly. A stale *publisher date* doesn't mean *our copy* is stale, provided we re-downloaded recently and got the same file.
- **Options:**
  - (a) Set `max_age_days` from the publisher's observed cadence, e.g. SEBI 120 and RBI 400, and always show the as-of date. That is honest and needs no spec change.
  - (b) A spec change that measures freshness from `last_retrieved_at` whenever the latest download matched the current file hash.
- **Recommendation: (a) now.** Record the reasoning in `sources.json` `publisher_cadence_note`.

### A7. Gemini (adopted, plus one PROPOSED privacy decision B4)
- **Source:** the project skill `gemini-api-dev`, and the AI Studio docs (structured output, API versions, May-2026 breaking changes, image understanding, pricing), read 2026-11-28.
  - **Endpoint:** `POST https://generativelanguage.googleapis.com/v1beta/interactions` with `x-goog-api-key` is still what the docs show. They also say the Interactions API is GA on `v1`.
  - **Response:** `{ id, status, steps: [{ type: "model_output", content: [{type:"text", text}] }] }`. `output_text` is **only an SDK helper**.
    - The legacy `outputs` and `response_mime_type` were **removed on 8 Jun 2026**.
    - Our `collectText` already reads `steps → model_output → content[].text`. It also accepts `output_text` and `outputs`, which no longer occur and are harmless.
    - So the parser is probably right. The live call settles it.
  - **Not confirmed in the docs read:** the request fields `system_instruction` and `store`. The live call in 1.1 must confirm that they are accepted and not silently ignored.
    - Test: a request with `store:false` should not be retrievable with `GET /interactions/{id}`.
  - **Image input:** `{type:"image", data:<base64>, mime_type}`. The total inline request is capped at 20 MB. Our 4 MB cap comes from Vercel's 4.5 MB body limit, not Gemini.
  - **Models:** `gemini-4-hydrogen` is fast and multimodal; `gemini-3.5-flash-lite` is cheapest.
    - Proposal: `GEMINI_MODEL_FAST=gemini-3.5-flash-lite` for tactics, `GEMINI_MODEL_VISION=gemini-4-hydrogen`, and `GEMINI_MODEL_FALLBACK` set to the other.
    - These ids come from env only, as the spec requires.
- **Privacy, found in code.** `lib/pipeline/tactics.ts:111` sends the **unredacted** forwarded text to Gemini. `redact()` is applied only to replies and API output. Forwarded scam messages often hold the elder's OTPs, account numbers and card numbers.
  - **Change (adopted):** redact OTPs, card, Aadhaar, PAN and account numbers before the LLM call.
  - Quote verification then runs against the redacted text. A test proves that the tactic quotes still verify.
  - Registration numbers, URLs and UPI ids are **not** redacted, because the checks need them and they aren't secrets.
- **Free-tier data use (B4).** On the pricing page, the "Used to improve our products" row says **Yes on the Free tier and No on Paid** for both models.
  - Real elders' messages should not go through the free tier.
  - **Recommendation:** enable billing (a paid tier) before any real-user or demo-phone traffic. Use the free tier only for synthetic and eval data. The cost at hackathon volume is a few dollars.
  - The privacy page (Day 7) must state the provider and tier.
- **Eval volume:** about 500 items × (the ablation-(a) LLM-only call + the full-pipeline call), plus vision for the screenshot items, comes to roughly 1,200 or more calls.
  - Free-tier per-model RPM and RPD are **not on the docs page**; they are only shown at aistudio.google.com/rate-limit.
  - The eval therefore uses a content-hash response cache (§12.1a item 4), a concurrency limit, and retries 429 with backoff.

### A8. Voice (adopted)
- **Source:** the project skill `speech-to-text` and the Sarvam STT docs, read 2026-11-28.
  - REST `POST https://api.sarvam.ai/speech-to-text` takes multipart `file` with the `api-subscription-key` header.
  - It **accepts OGG/Opus directly**, so there is **no ffmpeg or conversion dependency**.
  - The model is `saaras:v4` (default).
  - **REST audio is capped at 30 s.** The Batch API (up to 2 h) is asynchronous and too slow for a chat reply.
- **The change:**
  - Voice notes of 30 s or less go to Sarvam REST.
  - Longer notes, or a Sarvam failure, go to Gemini audio understanding (`gemini-3.5-transcribe` or the vision model). That is the spec §4.1 primary anyway.
  - The transcript keeps `origin: "stt"`, so C3 and the confirm question apply.
- **`keyterms` (v4 only):** pass **generic** domain terms only (SEBI, RBI, UPI, CBI, AnyDesk, OTP). **Never demo- or eval-specific values**, because that would game V11 and the eval.

### A9. Things v1 missed (adopted unless marked)
- **Guardian 24-hour window:** a guardian who hasn't messaged the bot in 24 h can only get a **template**.
  - So the template must be submitted and approved on Day 0. That remains the biggest external risk.
  - Before the demo, have the guardian phone send "hi" to keep the window open.
  - The test number allows only a handful of allowed recipients; add both demo phones.
- **DB tests (§8.1) need Postgres, and there is no local Docker.** PROPOSED (B5): run `npm run test:db` against the hosted project **before any real data**.
  - Use a direct connection string (`SUPABASE_DB_URL`, owner-filled), with every test inside `BEGIN … ROLLBACK`.
  - The concurrency tests need two sessions; they clean up with DELETE only on their own synthetic snapshot rows.
  - `pg` is already a devDependency.
- **Graph API version:** v24.0 is the newest version named in the docs read. Put it in env (`WHATSAPP_GRAPH_VERSION`), never inline.
- **Labelling load for the eval is owner time.** About 150 or more benign and adversarial labels need `human:owner` confirmation (the system never labels).
  - Budget roughly 2 h of owner review on Day 6, or the eval shrinks honestly. The report then states the real N.
- **Day 1 order.** `.env.local` doesn't exist yet, so live Gemini (1.1) is blocked on the owner. New order:
  1. Draft the migration SQL, which waits for approval anyway.
  2. Build `SupabaseRegistryStore` with fake-fetch tests.
  3. Build the RBI ingest parser and lifecycle.
  4. Build the SEBI parser against a synthetic fixture.
  5. Run live Gemini as soon as the key exists.
  6. Apply the migrations once approved and the project exists.
  7. Run a real RBI ingest, and a real SEBI ingest from the owner's file.

## B. Owner decisions needed (blocking where marked)

> **Where these stand (2026-12-15, from the §C log):** B1 done (migrations 0001–0006 applied to the Mumbai project,
> 2026-12-14); B2 built; B3 decided; B4 still holds (free tier for synthetic and eval data only); B6 done (SEBI
> files ingested); B9 built as recommended (ADR 0003); B10 resolved as an external pinger every 2 minutes (no
> per-minute cron on Hobby); B11 done. Open: B4 and B7 before any real user's data; B5 and B8 are not recorded as
> decided in the log.

| # | Decision | Recommendation | Blocks |
|---|---|---|---|
| B1 | Split the migrations as 0001 core, 0002 §8.1 registry/checks, 0003 scripts, 0004 community | Yes | Applying migrations |
| B2 | Store channel addresses encrypted with an app key (`ADDRESS_ENC_KEY`), plus an HMAC lookup key (`USER_ID_HMAC_KEY`) | Yes | 0001 `users` |
| B3 | U1 freshness: `max_age_days` from the publisher cadence (SEBI 120, RBI 400) | Option (a); **owner confirmed 2026-12-15**: SEBI 120, RBI 400, brand domains 90, shorteners 180 | DIRECT SEBI/RBI evidence in the demo |
| B4 | Gemini paid tier before any real-user traffic; free tier only for synthetic and eval | Yes | Day 3 channels |
| B5 | Run the §8.1 DB tests against the hosted project inside rolled-back transactions, before any real data | Yes | M2 acceptance |
| B6 | Download the SEBI IA and RA files in a browser (sebi.gov.in won't resolve here) and save them to a folder you name | Needed | Real SEBI snapshot |
| B7 | Voice notes go to Sarvam (and Gemini for long notes). Check Sarvam's data-retention/training terms for API audio before any real elder's voice note, as with B4; until then, synthetic or own audio only. The privacy page (Day 7) names both providers | PROPOSED | Real-user voice traffic |
| B9 | Guardian invites by forwarded link/code instead of a shared contact card (§7.1 step 3), and "Call Amma" as a body variable instead of a template PHONE_NUMBER button (§7.2); see ADR 0003 | Yes (forced by Telegram and Meta template rules) | Spec text vs build |
| B10 | Scheduler for `POST /api/guardian/tick` (re-alerts): Vercel Schedules every minute, or rely on the webhooks' opportunistic tick only | Schedules every minute (needs a `vercel.json`/`vercel.ts` change: prod config, so owner go-ahead) | Re-alerts when no other traffic arrives |
| B11 | Apply `0004_guardian.sql` (with 0001–0003) to the hosted project | Yes, before the two-phone test (memory store is per instance) | Durable circles/alerts |
| B8 | `VOICE_REPLIES=all` (every verdict voiced, matching §13 beat 2) vs `1` (only answers to voice notes, §7.3) for the demo | `all` for the demo phone, `1` otherwise | Demo beat 2 |

Day 0 owner actions from v1 §2 still apply, with these name changes: `SUPABASE_SECRET_KEY` (not
`SERVICE_ROLE_KEY`), plus the new `USER_ID_HMAC_KEY` and `ADDRESS_ENC_KEY` (32 random bytes, base64 each),
`GEMINI_MODEL_VISION`, `GEMINI_MODEL_FALLBACK`, `WHATSAPP_GRAPH_VERSION` and `SUPABASE_DB_URL` (for B5).
Never paste any value into chat.

## C. Progress log (update after every step)

| Date | Step | Result | Verified by |
|---|---|---|---|
| 2026-11-28 | Plan copied into the repo and revised to v2 (this file) | Done | Review against spec §6.3a, §8, §8.1, §12–§15 and the primary sources in §D |
| 2026-11-28 | Baseline `npm run check` | Green: typecheck, lint, 146/146 tests across 9 files, build | Ran locally |
| 2026-11-28 | Owner said "start implementing the plan"; recommended options for B1–B5 taken as the working design (all reversible; nothing applied to any hosted system) | — | — |
| 2026-11-28 | A7: redact secrets before the LLM call (`lib/pipeline/tactics.ts`); quotes verified against the redacted text | Done | Test `tests/llm-handler.test.ts` (red, then green) |
| 2026-11-28 | A3/1.1: `SUPABASE_SECRET_KEY` (legacy name still read), `GEMINI_MODEL_FALLBACK` wired as a second provider, https-only `SUPABASE_URL` | Done | `tests/env.test.ts` |
| 2026-11-28 | A1: per-category SEBI registries (`sebi_ia/ra/broker/pms`, `rbi_alert`); `onceSnapshotStore` (one snapshot read per registry per request); store failure → ERROR `TRANSPORT_ERROR`, never a crash | Done | `tests/checks.test.ts`, `tests/pipeline.test.ts` |
| 2026-11-28 | B3 option (a): `max_age_days` SEBI 120, RBI 400; RBI `source_url` set to the live page; manifest rebuilt | Done; **owner to confirm** | `npm run manifest`, manifest test |
| 2026-11-28 | 1.2: `supabase/migrations/0001_core.sql` and `0002_evidence_provenance.sql` (spec §8.1 sections 1–3 verbatim + `stage_registry_snapshot()`) | Written, **NOT applied** (no project yet; needs approval) | 69 §8.1-style DB checks passed on PGlite (Postgres 17 WASM) in the scratchpad: lifecycle, stale baseline, extractor version, immutability, TRUNCATE, floor constraint, anon/authenticated denied, service_role allowed |
| 2026-11-28 | 1.3/1.4: `lib/server/supabase.ts` (supabase-js, already a dependency), `lib/server/registryStore.ts`, wired in `lib/server/deps.ts` | Done | `tests/registry-store.test.ts` (fake PostgREST) |
| 2026-11-28 | 1.5: `lib/registry/{normalise,rbi,sebi,ingest}.ts`, `scripts/ingest-registry.mts`, `npm run ingest`, zero-dependency TS loader `scripts/ts-hooks.mjs` | Done | `tests/registry-ingest.test.ts`, `tests/registry-runner.test.ts`; live `npm run ingest -- --registry rbi_alert --fetch --dry-run` → 95 entities / 97 rows, as-of 2025-11-19, stable hash across fetches; TS→SQL end-to-end on PGlite passed |
| 2026-11-28 | Finding: the live RBI page embeds a per-request bot-protection token, so raw-bytes hashes never repeat. `file_sha256` is now a canonical content hash (raw hash kept in `validation_report.rawSha256`) | Deviation, documented in `lib/registry/ingest.ts` | Test proves noise-insensitive, content-sensitive |
| 2026-11-28 | `npm run check` | Green: 190/190 tests (13 files), lint, typecheck, build | Ran locally |
| 2026-11-28 | Live smoke on `next start` | OTP message → SCAM; SEBI/RBI honestly ERROR (no Supabase yet); OTP digits absent from the response | curl against :3107 |
| 2026-11-28 | Committed `382e60b` (owner-approved; not pushed) | Done | `git log` |
| 2026-11-28 | Security review fixes: rate-limit identity trusts forwarding headers only on Vercel or with `TRUST_PROXY_HEADERS=1` (Vercel docs: it overwrites `x-forwarded-for`); body size capped while streaming (Content-Length checked first); redirect hops get a total deadline plus a 6 s chain budget | Done | `tests/security.test.ts` (red, then green) |
| 2026-11-28 | `@electric-sql/pglite@0.4.1` devDependency (owner-approved; Postgres 17.5, matching Supabase's major version; 0.5.x is PG 18). `npm run test:db` = 19 §8.1 DB tests, now part of `npm run check` | Done | `tests/db/registry.test.ts` |
| 2026-11-28 | Day 2.1: `lib/llm/vision.ts` (magic-byte sniffing, 4 MB cap, fail-closed JSON, self-reported confidence kept server-side only); the Gemini provider sends inline images | Done; **live call not yet validated (no key)** | `tests/vision.test.ts`, `tests/llm-handler.test.ts` |
| 2026-11-28 | Day 2.2: multipart `POST /api/check` with `image`; `POST /api/check/confirm` {token, answer yes/no/skip, corrections}; AES-256-GCM stateless token (`CHECK_TOKEN_KEY`, TTL `OCR_CONFIRM_TIMEOUT_SECONDS`, U2 with no default: the confirm question is off until both are set) | Done | `tests/check-image.test.ts`, `tests/security.test.ts`, `tests/env.test.ts` |
| 2026-11-28 | Pipeline gaps closed (spec §6.3a.4): REJECTED value → its checks SKIPPED `INPUT_REJECTED_BY_USER` with no evidence; typed corrections are add-only `user_typed_correction` inputs; TIMED_OUT/Skip never re-asks | Done | `tests/pipeline.test.ts` |
| 2026-11-28 | Day 2.3: drop zone, confirm card (focus moves to the question; Yes / No, let me type it / Skip), "I read this from your image"; localised confirm strings in en/hi/ta (hi/ta machine-drafted, covered by `_review`) | Done; **not visually reviewed in a browser yet** (Playwright MCP failed to connect) | Live smoke: `/` renders the drop zone; image→503 `MODEL_NOT_CONFIGURED`, non-image→422, confirm→503 `confirm_unavailable` |
| 2026-11-28 | Day 2.4 (`scripts/render-screenshots.mjs`) | **Deferred to Day 6**: needs Playwright, which is not installed. Will propose it as a devDependency then | — |
| 2026-11-28 | `npm run check` | Green: 218 unit + 19 DB tests, lint, typecheck, build | Ran locally |
| 2026-11-28 | Committed `5ef5951` (owner-approved; not pushed) | Done | `git log` |
| 2026-11-28 | Day 3 research (primary docs): Meta's examples use Graph **v27.0**; BSUID fields `from_user_id` and `contacts[].user_id`; reply buttons ≤ 3 with titles ≤ 20 chars; media URL valid 5 min; image ≤ 5 MB, audio ≤ 16 MB; typing indicator via mark-as-read. Telegram Bot API 10.5: `secret_token` header, callback_data ≤ 64 bytes, getFile ≤ 20 MB | Recorded | Sources in `lib/channels/whatsapp.ts` and `lib/channels/telegram.ts` headers |
| 2026-11-28 | Day 3.1: `lib/channels/core.ts`. Commands en/hi/ta (`data/keywords/chat_commands.json`), greetings → help, off-topic → scope line without calling the LLM (§9.4), language picker, `paid` → 1930 first, `delete my data`. Verdict rendering per §7.3 with [Tell me more] [I already paid]. Screenshot confirm over chat (Yes / No + typed value / Skip) via a session-held token; emergencies skip the question | Done | `tests/channels-core.test.ts` |
| 2026-11-28 | Day 3.2/3.3: WhatsApp adapter (raw-body HMAC in constant time, GET handshake, BSUID-first identity, `recipient` for BSUID sends, button limits, media fetch with bearer sent only to Meta hosts + size caps) and Telegram adapter (secret header, private chats only, `u<update_id>` idempotency, inline keyboards). Routes `/api/whatsapp/webhook` and `/api/telegram/webhook` use `after()`; `npm run telegram:webhook` registers the Telegram webhook | Done; **not validated against real Meta/Telegram (no tokens)** | `tests/webhooks.test.ts`; live smoke on `next start` with synthetic secrets: handshake 200/403, signature 401/401/200, Telegram 401/200; logs content-free |
| 2026-11-28 | Chat state: `ChannelStore` (memory for dev, `SupabaseChannelStore` for prod) + `supabase/migrations/0003_chat_sessions.sql` (sessions keyed by HMAC user key, `purge_expired_chat_state()`). Store down → reply still sent; idempotency down → process anyway (duplicate beats silence); "delete my data" never claims a failed deletion | Written; 0003 **NOT applied** | `tests/channel-store.test.ts`; 2 new PGlite DB tests |
| 2026-11-28 | New i18n: chat strings + `btn.*` labels in en/hi/ta (hi/ta machine-drafted); a test enforces ≤ 20 characters for every button label in every language | Done | `tests/i18n-data.test.ts` |
| 2026-11-28 | `npm run check` | Green: 251 unit + 21 DB tests, lint, typecheck, build | Ran locally |
| 2026-11-28 | Committed `5d34ae1` (Day 3; owner-approved; not pushed) | Done | `git log` |
| 2026-11-28 | Verification pass (owner request): `tests/system.test.ts` covers §13 beats 2/4/5 through the real WhatsApp webhook handler, the Telegram and web fallbacks, invariants over 11 inputs × 3 LLM behaviours × text/OCR (verdict ≥ FLOOR ≥ FLOOR₀; SCAM only with DIRECT HARD non-model proof; NO_SIGNS_FOUND only with complete coverage; C3 never HARD on unconfirmed OCR values), no "safe"/scores/secrets in responses, and content-free structured logs | Done | 8 system tests |
| 2026-11-28 | Bug found by the system suite: source name "our SSRF-safe fetcher" was shown to users (breaks "never say safe"). Renamed, and a test now guards source names and UI copy | Fixed | `tests/i18n-data.test.ts` |
| 2026-11-28 | `npm audit` (prod + dev) | 0 vulnerabilities | Ran locally |
| 2026-11-28 | Independent code review (`/code-review high main`): 9 findings, **all verified and fixed** with regression tests in `tests/review-fixes.test.ts` (each failed first): (1) short links read from screenshots were never offered for confirmation (refs now map final → original URL); (2) cloaking: URL checks now also run on the URL actually sent when it redirects; (3) a 6th redirect now gives ERROR `TOO_MANY_REDIRECTS`, never an unfetched "final" URL (the old test that asserted the buggy behaviour was corrected); (4) confirm tokens are validated at seal time with the same schema plus the total size limit (`MAX_TOKEN_CHARS`), so an issued token always opens, and the question is skipped with a logged reason otherwise; (5) captions next to screenshots are analysed (`supplementText`, origin message_text, carried in the token); (6) with `TRUST_PROXY_HEADERS=1` the right-most `X-Forwarded-For` entry is used, while on Vercel its single overwritten value is used; (7) two silent catches now log `media_fetch_failed` / `confirm_failed`; (8) IPv6 `::/96`, `2002::/16` (decoded), `100::/64` and Teredo `2001::/32` are blocked; (9) Telegram downloads are capped while streaming (shared `lib/security/readCapped.ts`) | Fixed | `npm run check`: 270 unit + 21 DB tests green |
| 2026-11-29 | Day 4 start: baseline `npm run check` | Green: 270 unit + 21 DB tests, lint, typecheck, build | Ran locally |
| 2026-11-29 | Day 4 research: skills `speech-to-text`, `text-to-speech`, `gemini-api-dev`, `eval-fixture` loaded; docs re-read live: Sarvam STT reference (REST is "under 30 seconds", not ≤ 30; mode `transcribe` normalises spoken numbers; no confidence returned), Bulbul REST reference (`output_audio_codec` mp3, `audios[0]` base64, 2,500 chars), Gemini `transcribe.md` + `audio.md` (inline `{type:"audio"}`, ≤ 20 MB request, `transcription_config`; **smart mode applies spoken editing instructions**, so we use verbatim only; no AMR), Meta audio messages (`audio/mpeg` OK; upload via `/{phone-id}/media`, kept 30 days), Telegram `sendVoice` (MP3 OK, multipart) | Recorded in source headers of `lib/voice/*` and the adapters | — |
| 2026-11-29 | 4.2: `lib/voice/stt.ts`: magic-byte sniffing (OGG, MP3, AAC, M4A, AMR, WAV, WebM, FLAC), OGG/Opus duration from the bytes (no dependency), `SarvamStt` (generic keyterms only on v4), `GeminiStt` (verbatim, store:false), `transcribeAudio` routing (< 30 s or unknown → Sarvam; ≥ 30 s, Sarvam failure or empty → Gemini), caps 14 MB / 10 min, typed fail-closed codes | Done | `tests/voice-stt.test.ts` (22, red first) |
| 2026-11-29 | 4.3: voice notes in `lib/channels/core.ts` with origin `stt` through one shared path with screenshots (`checkModelRead`); the confirm token carries `origin` (old tokens → ocr); emergency replies before any question; new en/hi/ta strings (hi/ta machine-drafted); Telegram `duration` parsed; `media_unavailable` logged (also for images, which were silent before) | Done | `tests/voice-channels.test.ts`, `tests/voice-fixtures.test.ts` |
| 2026-11-29 | 4.4: `lib/voice/tts.ts` (Bulbul, per-language speakers, MP3) + `voiceScript` (verdict, ≤ 2 reasons, action, no emoji). Text always goes first; voice is a separate message from the delivery step, so TTS/upload failure can't delay or replace the text. WhatsApp `sendAudio` (upload + audio message), Telegram `sendVoice`. `VOICE_REPLIES=1` voices answers to voice notes (§7.3); `VOICE_REPLIES=all` voices every verdict (§13 beat 2 is a screenshot with a voice reply) | Done; **assumption: the `all` mode** | `tests/voice-tts.test.ts`, `tests/voice-channels.test.ts` |
| 2026-11-29 | 4.5: env `SARVAM_API_KEY`, `SARVAM_STT_MODEL`, `SARVAM_TTS_MODEL`, `SARVAM_TTS_SPEAKER` (one id or `en:…,hi:…,ta:…`), `VOICE_REPLIES` (0/1/all), plus **`GEMINI_MODEL_STT`** (the fallback needs its own model id; none hardcoded). `/api/status` gains `stt`, `sttFallback`, `voiceReplies` (booleans). `.env.example` updated. Voice wiring in `lib/voice/config.ts` (re-exported by `lib/server/deps.ts`) | Done | `tests/env.test.ts` |
| 2026-11-29 | 4.6: 5 voice fixtures `tests/fixtures/voice/voice_fixtures.json` (v3, all synthetic, eval-fixture metadata, expectations cite spec rules): hi digital arrest (§13 beat 4 + heard APK link → emergency first, no question), ta benign (NO_SIGNS_FOUND), en unregistered SEBI number (question → Yes → SCAM; Skip → not SCAM), **en misread registration number** (INH000054321 heard as …327 → question → No → typed → found; misread checks SKIPPED, never HARD), Hinglish 45 s UPI-PIN scam (Gemini route; no question because the verdict does not depend on the UPI id) | Done | `tests/voice-fixtures.test.ts` (18) |
| 2026-11-29 | Finding: with `sebi_register` still **unverified** in `sources.json`, C8 holds `SEBI_REG_NOT_FOUND` at MEDIUM confirmed or not, so a heard SEBI number never changes the verdict and **no question is asked** (correct per §6.3a.4). Fixtures 003/004 therefore state the precondition `sebi_register_source_verified` and the test simulates it for that one source; today's behaviour is pinned separately. **The §13 beat-2 SCAM on the SEBI number needs the owner to verify the SEBI source** | Recorded | `tests/voice-channels.test.ts` ("today (SEBI source unverified, C8)…") |
| 2026-11-29 | Mutation checks: analysing voice as typed text → 8 tests fail; removing the emergency skip → 2 fail (the first fixture draft did not catch it: AnyDesk made the verdict SCAM regardless, so fixture 001 was rewritten to follow beat 4) | Done | Ran locally, code restored |
| 2026-11-29 | `scripts/voice-smoke.mts` / `npm run voice:smoke` (owner tool; real calls): `--file` STT + pipeline, `--say … --out` TTS, `--roundtrip` TTS → STT (a V11 aid). Node 26 has no TS transform mode, so parameter properties were replaced with plain fields in `lib/llm/{provider,gemini}.ts`, `lib/server/registryStore.ts` and `lib/voice/*` (no behaviour change) | Done | Ran without keys and with fake keys |
| 2026-11-29 | Live checks with **fake keys and synthetic silent OGG** (no real audio or user data sent): real Sarvam STT → `HTTP_403`; 45 s note skips Sarvam, real Gemini → `HTTP_400` (Google's invalid-key status); real Bulbul → `HTTP_403` → `tts_failed`, text reply still sent | Typed failures, no body echoed | `npm run voice:smoke`, `next start` |
| 2026-11-29 | Live smoke on `next start` (synthetic Telegram secret + fake bot token): `/api/status` booleans; voice update 200 in 9 ms (work in `after()`), wrong secret 401, replay deduplicated, web `/api/check` unchanged; `VOICE_REPLIES=all` → text first then TTS attempt; logs content-free (0 hits for chat id, text or key) | Done | curl against :3107 |
| 2026-11-29 | `npm run check` | Green: 344 unit + 21 DB tests, lint, typecheck, build | Ran locally |
| 2026-11-29 | Pre-commit review of the Day 4 diff (owner request): (1) an unexpected exception from the STT function made the elder get no reply at all → contained, replies "couldn't make it out", logs `STT_EXCEPTION` + error name; (2) `voice_send_failed` now logs Meta's numeric error code (tells a BSUID refusal, 131062, from a bad file); (3) `parseSpeakerSpec` moved to dependency-free `lib/voice/speakers.ts` so `lib/env.ts` no longer imports the STT/Gemini chain | Fixed | Tests in `tests/voice-channels.test.ts` (1 red first, 1 passed already: the client returned the code, only the log dropped it) |
| 2026-11-29 | Committed `301403d` (Day 4; owner-approved; not pushed) | Done | `git log` |
| 2026-11-29 | Day 5 start: baseline `npm run check` | Green: 346 unit + 21 DB tests, lint, typecheck, build | Ran locally |
| 2026-11-29 | Day 5 research (primary docs, read live): Meta `messages/send-messages` (24-hour customer service window; a call also opens it), `support/error-codes` (131047 outside the window → send a template), `templates/overview` + `utility-templates` (template body `{type:"body",parameters:[{type:"text",text}]}`; templates to a BSUID via `recipient`), `templates/components` (**PHONE_NUMBER button number is fixed at creation; no send-time variable documented**; ≤ 10 quick replies; labels ≤ 25), `template-categorization` (utility = non-promotional, user-requested or critical), `webhooks/reference/messages/status` (`statuses[].id` = sent id; `read` implies delivered), `webhooks/reference/messages/button` (quick-reply tap: `button.payload` = label text, `context.id` = template message id). Telegram `bots/features#deep-linking` (`/start <p>`, p ≤ 64 of `A-Za-z0-9_-`), Bot API 10.5 (22 Nov 2026; `InlineKeyboardButton.url` = HTTP or tg:// only). Not confirmed: newlines in template variables; whether a bot can message a never-started user (designed as if not) | Recorded | Source headers of `lib/guardian/service.ts`, `lib/channels/whatsapp.ts`; `docs/guardian-templates.md` |
| 2026-11-29 | 5.1 schema: `supabase/migrations/0004_guardian.sql`: `invites` (HMAC code, single use, expiry), alert columns (`incident_id`, `circle_id`, `channel`, `mode`, `provider_message_id`, `error_code`, `content`, `realert_claimed_at`), `users.last_inbound_at`, cascades for "delete my data", and 18 `g_*` functions (service_role only) holding every store operation, including atomic accept and `for update skip locked` re-alert claims | Written; **NOT applied** (needs owner go-ahead, like 0001–0003) | `tests/db/guardian.test.ts` (13 on PGlite: the shared contract via the real SQL, constraints, anon/authenticated denied, purge) |
| 2026-11-29 | 5.1 store: `lib/guardian/store.ts` `RpcGuardianStore` (supabase-js `.rpc` in prod, a PostgREST-like shim on PGlite in tests) and `MemoryGuardianStore`; one contract suite runs against both | Done | `tests/guardian-store.contract.ts` (12 per store) |
| 2026-11-29 | 5.2 crypto + policy + content: `lib/guardian/crypto.ts` (AES-256-GCM addresses/phone with purpose-bound AAD, `ADDRESS_ENC_KEY`; invite codes, 31-letter alphabet, HMAC only; phone normalised or refused), `policy.ts` (pure matrix; nothing without consent except the elder's [Tell] tap; override changes ASK_ME_FIRST only; paid → all guardians URGENT), `alert.ts` (built from the elder's Report: Proof DIRECT HARD only, Couldn't check every incomplete check, Conflicting omitted when empty, no benign_explanation/scores, raw text only with `share_raw_content`, redacted + clipped; template params single-line) | Done | `tests/guardian-unit.test.ts` (full policy × verdict × emergency × override table) |
| 2026-11-29 | 5.3 onboarding (§7.1): "add guardian" → code + `wa.me/…?text=JOIN <code>` + `t.me/<bot>?start=g_<code>` to forward; guardian taps Accept; elder picks ALWAYS_HIGH / ASK_ME_FIRST / ONLY_EMERGENCY (override default ON, explained plainly); `consent_at` + `guardian-consent-v1` stored; [Share my number] from the webhook's wa_id or typed, with explicit consent; "guardian" menu; "stop alerts" (elder withdraws consent / guardian leaves; others told); "delete my data" also deletes the circle. Elder steps: 2 (+1 optional). **Deviation from §7.1 step 3** (contact card → bot messages guardian): Telegram bots can't cold-message and WhatsApp would need a second template, so the elder forwards a link (ADR 0003) | Done | `tests/guardian-system.test.ts` onboarding block |
| 2026-11-29 | Bug found while testing: "add guardian" opened the menu once a guardian existed, so a second guardian could never be invited. Split into `add_guardian` (always invites) and `guardian` (menu) in `data/keywords/chat_commands.json`; manifest rebuilt | Fixed | Re-alert test with a second (Telegram) guardian |
| 2026-11-29 | 5.4 alerts (§7.2, §6.3a.11): core defers alerts and the webhook starts them alongside the elder's reply; emergency alert from the same `finish()` as the reply, never behind a question; elder buttons [Tell <guardian>] [What should I do?] [I already paid] (titles ≤ 20 in en/hi/ta; [Tell] hidden once sent; [Add family member] without a circle); "I'm telling Priya now" / "Shall I tell Priya?"; if no guardian was reached the elder is told to call. WhatsApp: free-form inside 24 h − 10 min, else template; 131047 → one template retry; alert > 1024 chars → full text + a buttons message. `sent_at`, `delivered_at` (statuses webhook), `acted_at` (incident-wide, only the alert's own guardian), `latency_ms` (sent − webhook received; logged as `alert_sent.latency_ms`). Re-alert after `GUARDIAN_REALERT_MINUTES` (10) to the same guardian(s) as a reminder plus the next guardian, once per incident: `POST /api/guardian/tick` (bearer `GUARDIAN_TICK_SECRET`) and opportunistically from the webhooks (≤ 1/min/instance). **Deviation from §7.2:** "Call Amma" is a body variable / text line, not a PHONE_NUMBER button (template phone buttons are fixed at creation; Telegram buttons can't dial) | Done | `tests/guardian-system.test.ts` (beats 2–4, window/template, 131047, re-alert, tick auth, authorization, store outage) |
| 2026-11-29 | 5.5 golden hour (§7.5): `📞 tel:1930` + 1930 text first; every guardian paged URGENT; 5 skippable prompts (bank/app, amount, time, 12-digit UTR, payee; prefilled with UPI/numbers/links from the last check); PIN/OTP/password-like answers dropped with a warning; free text redacted; complaint summary en + user's language for cybercrime.gov.in, attachments checklist, acknowledgement reminder, bank script with the UTR | Done | `tests/guardian-unit.test.ts`, beat-5 system test |
| 2026-11-29 | Env: `ADDRESS_ENC_KEY`, `WHATSAPP_ALERT_TEMPLATE`, `WHATSAPP_ALERT_TEMPLATE_LANGS`, `WHATSAPP_BUSINESS_NUMBER`, `TELEGRAM_BOT_USERNAME`, `GUARDIAN_REALERT_MINUTES`, `GUARDIAN_MAX`, `GUARDIAN_INVITE_HOURS`, `GUARDIAN_TICK_SECRET`; `/api/status` gains `guardian`, `guardianDurable`, `alertTemplate`. `.env.example` updated. 124 new i18n keys (hi/ta machine-drafted) | Done | `tests/env.test.ts`, `tests/i18n-data.test.ts` |
| 2026-11-29 | Mutation checks (17 rules): emergency override, ASK_ME_FIRST, consent, window → template, 131047 retry, raw content, act authorization (memory + SQL), re-alert once (memory + SQL), single-use invite, self-guardian, latency, PIN dropped, emergency before question, paid → all, addresses encrypted. **3 survived the first run** (re-alert once in memory and SQL; emergency-before-question), because no test had an incident paged to two guardians and my Hindi emergency note carried no value needing confirmation. Tests strengthened (two-guardian incident; Day 4 fixture 001 transcript with an explicit precondition check). Now all 17 fail tests | Done | `scratchpad/mutate.py`, files restored |
| 2026-11-29 | `npm run check` | Green: 396 unit + 34 DB tests, lint, typecheck, build | Ran locally |
| 2026-11-29 | Live smoke on `next start` (synthetic secrets; fake tokens reach real Telegram/Meta only for error paths): `/api/status` booleans; Telegram "add guardian" 200 in 86 ms → `invite_created`, sends 401 (fake token) logged by status; wrong secret 401; WhatsApp signed statuses 200 in 17 ms; bad signature 401; emergency text 200 in 9 ms → verdict SCAM, emergency, `guardian:none` (no circle); tick: none 401, wrong 401, right 200 `{"ok":true,"realerts":0}`, GET 405. Server log: 0 hits for chat ids, BSUIDs, names, message text, invite code or any secret | Done | curl/fetch against :3107 |
| 2026-11-29 | Committed `f652e38` (Day 5; owner-approved; not pushed) | Done | `git log` |
| 2026-11-29 | Verification pass over Days 1–5 (owner request). Gate on the commit: green; `npm audit` 0 vulnerabilities | Done | Ran locally |
| 2026-11-29 | Automated security review of `f652e38`: (1) Accept/Decline button ids skipped the invite rate limit and created a user row before checking the code; (2) a guardian who had left kept access to old alerts, and the callback number stayed visible after the elder withdrew consent. **Both valid, both fixed tests-first**: the button path shares the 10/hour join budget, the code is checked (`peekInvite`) before anything is stored, `g_act_alert` / `g_alert_by_provider_message` (and the memory store) require an active membership, and the callback number is returned only while consent stands | Fixed | `tests/guardian-store.contract.ts` (memory + SQL), `tests/guardian-system.test.ts` (red first) |
| 2026-11-29 | **Gap found: Day 2 acceptance (10 screenshot fixtures, spec M3) was never met** (only handler tests existed). Added `tests/fixtures/screenshots/screenshot_fixtures.json` (10, synthetic, eval-fixture metadata, outcomes derived from cited spec rules: beat-2 SEBI+APK, OCR misread, OTP phrase rule, emergency, 2 benign, harmless link, injection, LLM down, UPI) and `tests/screenshot-fixtures.test.ts`. That includes a general D3 check on every fixture: asked ⇔ V_unconfirmed ≠ V_confirmed, never HARD while unconfirmed | Done (24 tests) | — |
| 2026-11-29 | **Finding: while `brand_domains`, `safe_browsing` and `rbi_alert_list` are unverified in `sources.json`, no message containing a link can ever be NO_SIGNS_FOUND**: their NO_MATCH is untrusted (C8), so coverage stays incomplete (§6.3a.3/§6.3a.5). Correct per spec, but it will dominate the Day 6 false-alarm rate on benign messages with links. Fixture 006 v1 had missed this (my derivation error); v2 is re-derived from the full rules and states the precondition `url_sources_verified` | Recorded; **owner to verify those sources** | `tests/screenshot-fixtures.test.ts` (006 block) |
| 2026-11-29 | §12.4 items without a dedicated test now covered by `tests/spec-invariants.test.ts`, over all 15 fixture inputs + 4 messages: SourceRef.url only ever fetched (now or at ingest, as recorded on the snapshot) or documented; only SEBI_REG_FOUND can be REASSURING (§6.3a.7 rule 1); SCAM ⇒ DIRECT HARD non-model (P2); P5 (LLM extraction only adds). The URL invariant was mutation-checked: building a SEBI URL from the reg no. → 15 failures | Done (58 tests) | Ran locally, file restored |
| 2026-11-29 | `npm run check` | Green: 480 unit + 35 DB tests, lint, typecheck, build | Ran locally |
| 2026-11-29 | Live smoke, Days 1–5, on `next start` (synthetic secrets): 25/25. Page renders; status booleans; OTP → SCAM in 83 ms with digits never echoed and no "safe"; benign text without an LLM → CANT_VERIFY; SEBI without Supabase → never SCAM; 400 on bad/oversized JSON; image without a model 503, fake PNG 422, confirm 503; WhatsApp handshake 200/403, signed message 200 in 10 ms, replay deduplicated, bad signature 401, foreign payload 400; Telegram off-topic 200, no secret 401, group ignored, voice note without STT 200; guardian tick 200/401; statuses 200. Log: 0 hits for ids, names, message text, OTP digits, reg no. or secrets | Done | `scratchpad/smoke/smoke-all.mjs` |
| 2026-11-29 | Independent `/code-review high af57e0b..HEAD` (Days 4–5): 10 findings (7 important, 3 nits). **All verified against the code, all fixed tests-first** (10 tests in `tests/guardian-system.test.ts` "review fixes", each failed first): (1) the "en" default overwrote a user's saved language on button taps/media; now only an explicit language is stored (chosen, or detected from their own typed command); (2) an emergency whose primary guardian was unreachable never reached the second; now falls through at once; (3) a forwarded message, or one with a link/number/UPI/reg no., during the paid prompts was filed as an answer and never checked; such messages are now checked, and the flow expires after 60 min; (4) one failing incident in `tick()` lost the other claimed re-alerts; now isolated per incident and logged `realert_failed`; (5) two concurrent ticks could double-claim an incident paged to two guardians; `g_claim_realerts` now claims under a per-incident advisory lock with a re-check inside it (**two-session behaviour not testable on PGlite**); (6) every [I already paid] tap re-paged everyone; now no repeat page within 30 min (1930 still shown); (7) paid without consent dropped "ask"; it now offers [Tell <guardian>], which pages everyone as URGENT; (8) a fast status webhook could beat the alert row; one delayed retry for fresh unmatched statuses; (9) long alert: a failed buttons message made it "unreachable"; now logged `alert_buttons_failed` only; (10) two silent catches now log | Fixed | `npm run check` |
| 2026-11-29 | Mutation suite refreshed for the new code: 25 rules, **25/25 caught** (adds revoked access, consent-hidden number, fall-through, button rate limit, re-page, stored language, forwarded answers, tick isolation) | Done | `scratchpad/mutate2.py`, files restored |
| 2026-11-29 | `npm run check` | Green: 490 unit + 35 DB tests, lint, typecheck, build; `npm audit` 0 | Ran locally |
| 2026-12-02 | Live session start: baseline `npm run check` on `a81193c` | Green: 490 unit + 35 DB tests, lint, typecheck, build | Ran locally |
| 2026-12-02 | `.env.local` built from the owner's `.env.local2.txt` (git-ignored; no values printed). Name mapping: `GOOGLE_SAFE_BROWSING_API_KEY`→`SAFE_BROWSING_API_KEY`, `NEXT_PUBLIC_SUPABASE_URL`→`SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_SECRET_KEY`→`SUPABASE_SECRET_KEY`, `META_APP_SECRET`→`WHATSAPP_APP_SECRET`, `DATABASE_URL`→`SUPABASE_DB_URL`. `VOICE_REPLIES=true` is invalid (0/1/all) and failed every request → set `all` (B8). Model ids were missing; chosen from the live model/voice lists: `GEMINI_MODEL_FAST=gemini-3.5-flash-lite`, `GEMINI_MODEL_FALLBACK=gemini-3.5-flash`, `GEMINI_MODEL_VISION=gemini-3.5-flash-lite` (see next rows), `GEMINI_MODEL_STT=gemini-3.5-transcribe`, `SARVAM_STT_MODEL=saaras:v4`, `SARVAM_TTS_MODEL=bulbul:v4-flash`, speakers `en:simran_en_customer,hi:aparna_hi_customer,ta:gokul_ta_narration` | Done; **owner to confirm the model choices** | `/api/status`: all 13 booleans true. `registries`/`guardianDurable` only mean the Supabase keys are set (tables don't exist yet); `alertTemplate` is set but the template isn't submitted |
| 2026-12-02 | 1.1 live Gemini (synthetic input only): unknown request fields are **rejected** (`400 Unknown parameter`), so `system_instruction` and `store` are real parameters; `system_instruction` is **obeyed** (forced one-word reply); a `store:false` response carries **no `id`** at all, so nothing is retrievable (control: a default-stored interaction → GET 200, then deleted). Live responses contain a `thought` step before `model_output`; `collectText` already skips it | Confirmed | `tests/fixtures/gemini-interaction.json` (recorded, synthetic, thought signature redacted) + test in `tests/llm-handler.test.ts` (passes against the existing parser: characterisation, not red-first) |
| 2026-12-02 | Real check on `next start`: OTP/KYC text → SCAM in 0.75 s, `tactic_analysis` MATCH from live Gemini, `rbi_alert_list` ERROR `TRANSPORT_ERROR` (no hosted tables). **Finding (copy):** an LLM `SECRECY_ISOLATION` tactic ("Do not tell anyone") triggers the emergency line written for digital arrest ("Police and CBI never arrest anyone on a video call") on a bank-KYC message (`EMERGENCY_TACTICS`, `lib/pipeline/fuse.ts:17`). Not changed; owner to decide whether the emergency copy should be per trigger | Recorded | curl |
| 2026-12-02 | Live vision: `gemini-4-hydrogen` returned 503 "high demand" then **429 "5 requests per minute on Free Tier"** (the key is free tier: B4 applies, synthetic data only); `gemini-3.5-flash` also 503. Fallback logic worked (both tried). Vision moved to `gemini-3.5-flash-lite`. Two rendered fixtures (003 en OTP, 010 hi UPI; System.Drawing, no dependency) read **verbatim** (only difference: the header line drawn on the image) → SCAM / LIKELY_SCAM, no question (matches the fixtures). A synthetic APK-link screenshot → LIKELY_SCAM + one confirm question (the URL, 600 s); **Yes → SCAM, Skip → LIKELY_SCAM**. Safe Browsing answered live (NO_MATCH). The stateless token accepts a second answer (by design: it only recomputes) | Confirmed | curl; server log: 0 content hits, 0 of 27 secret values |
| 2026-12-02 | Voice live (synthetic audio only). `voice:smoke --roundtrip` (Bulbul `bulbul:v4-flash` → Saaras `saaras:v4`, ~0.5–0.7 s STT, ~2 s TTS) on "My SEBI registration number is INH000012345…" per language. **V11, as measured** (a TTS→STT round trip, so a Bulbul mispronunciation and a Saaras mishearing can't be told apart): **en** "SEBI"→"MABREED", number exact `INH000012345`; **hi** "SEBI"→"परी", number → "आई एन एच 000012345"; **ta** "SEBI"→"சாவி", number → "ஐஎன்ஹெச் 000012345". Despite the generic `SEBI` keyterm, the word "SEBI" was lost in all three | Recorded | `npm run voice:smoke` |
| 2026-12-02 | **Finding (G8, proposed):** `extractEntities` finds the number only in the en transcript. In hi/ta, Saaras spells the letters out in the native script, so **no `sebi_reg_no` is extracted and no SEBI check runs** for a spoken number in hi/ta. A fix would be a narrow normaliser for spelled-out `INA/INH/INZ/INP` + 9 digits in Devanagari/Tamil, origin stays `stt` (so C3 and the confirm question still apply). Not built (not in G1–G7); owner to approve | Recorded | Ran `extractEntities` on the three transcripts |
| 2026-12-02 | Gemini STT fallback: a 36 s synthetic MP3 (Bulbul; target was 40 s, Bulbul spoke faster; no ffmpeg, so MP3 not OGG, duration unknown → Sarvam first). Sarvam → 400 "Audio duration exceeds the maximum limit of 30 seconds" → Gemini `gemini-3.5-transcribe` (2.6 s) → verbatim transcript (only "I am"→"I'm") → SCAM, emergency. Request confirmed: `transcription_config` is validated down to nested keys (unknown nested key → 400; bad mode → 400 listing `smart`,`verbatim`), so `mode:verbatim` + `custom_vocabulary` are accepted, not ignored; `store:false` → no id. Bulbul TTS returned MP3 in en/hi/ta | Confirmed | `npm run voice:smoke -- --file`, direct probes |
| 2026-12-02 | Safe Browsing live (`checkSafeBrowsing`, 283 ms): Google's test URLs `http://malware.testing.google.test/testing/malware/` and `https://testsafebrowsing.appspot.com/s/phishing.html` → MATCH `SAFE_BROWSING_HIT` (HARD, THIRD_PARTY_API); `https://www.example.com/` → NO_MATCH. End to end, the hit is capped by C8 (`SOURCE_UNVERIFIED`) to STRONG/QUALIFIED → verdict **CANT_VERIFY** (one STRONG = 30 < the LIKELY bound): correct per spec, and the reason the owner must verify `safe_browsing`. Nit: the key goes in the `?key=` query string (allowed by the v4 docs); an `x-goog-api-key` header would keep it out of URL logs | Confirmed | Direct call + curl |
| 2026-12-02 | Supabase, **read-only only (no go-ahead given: the session brief still had the `<yes / no>` placeholder)**. `.env.local`'s project is `Scam-Second-Opinion` (`lhgtohnmtzngypspvsgs`, Postgres 17.12, ACTIVE_HEALTHY) in **ap-southeast-2 (Sydney), not ap-south-1** as §A3 and the brief assume; its DB URL is the ap-southeast-2 pooler. `list_migrations` and `list_tables` (public): empty. Nothing applied; DB tests on hosted not run | **Blocked: owner to confirm the region and say "apply"** | Supabase MCP `list_projects` / `list_migrations` / `list_tables` |
| 2026-12-02 | RBI ingest `--fetch --dry-run` (no writes): 95 entities / 97 rows, as-of 2025-11-19, canonical hash `67de8029…` (same content as Day 1) | Parser still matches the live page | `npm run ingest` |
| 2026-12-02 | **G1 durable rate limiter**: `createDurableRateLimiter` calls `rate_limit_hit` (0001) with `rl:` + HMAC(USER_ID_HMAC_KEY, key), so a raw IP or chat id never reaches the DB; retry-after from the same hour alignment as the SQL; any store error / throw / non-boolean → the per-instance limiter (never allow-by-default) + `rate_limit_store_failed`. Injected into `/api/check`, `/api/check/confirm` and the chat core (analysis and join attempts); used when Supabase + `USER_ID_HMAC_KEY` are set | Done | `tests/rate-limit.test.ts` (7, 6 red first), `tests/channels-core.test.ts` (+1), `tests/db/rate-limit.test.ts` (2 on PGlite: one budget across two limiter instances, only hashes stored, anon/authenticated denied) |
| 2026-12-02 | **G2 check records**: `supabase/migrations/0005_check_records.sql` (**written, NOT applied**): `record_check()` stores one redacted check with its VersionManifest and `check_registry_snapshots`, threads it into a case (same elder, open, ≤ 30 days, shared entity key; advisory lock per elder), idempotent on `channel_message_id`; `g_insert_alert` gains `p_case` (re-alerts inherit the incident's case); FKs fixed so **"delete my data" works once checks exist** (`checks.user_id`/`cases.elder_id` cascade; it failed on the FK before); `purge_expired()` retention. **Design change vs 0004's "plain checkers leave no user row"**: a chatter's first check creates a minimal users row (HMAC key + lang), needed for deletion and case threads. Case keys are keyed hashes (`ek:`), never raw values; org names excluded; unconfirmed/rejected values excluded. App: `lib/server/checkRecords.ts` (bounded 1.5 s, null + `check_record_failed` on any failure, never changes the reply), web checks recorded with no user (`input_type` web), chat checks recorded in `finish()` with the case id on the alert seed (auto alerts, [Tell], paid, re-alerts). Retention: `lib/server/retention.ts` from `/api/guardian/tick` at most hourly (also without the guardian loop), `DATA_RETENTION_DAYS` (default 30). **Known limits:** §6.6 escalation rules not built; claimed persons are not case keys (the LLM's claimed entities are not on any check result) | Done | `tests/db/check-records.test.ts` (11 on PGlite, 8 red first), `tests/check-records.test.ts` (7), `tests/guardian-system.test.ts` (+3), `tests/retention.test.ts` (4), `tests/env.test.ts` (+1); `npm test` 514 green |
| 2026-12-02 | **G3 WhatsApp `document` and `contacts` (§5 item 5)**: documents are **never downloaded**; the filename (control chars stripped, ≤ 200) and caption are analysed as message text. An `.apk` filename fires `sideload_app` (HIGH in a finance context). Any other file adds a required `document_content` check with status ERROR / `CONTENT_NOT_READ`, so coverage stays incomplete (never NO_SIGNS_FOUND), and the reply opens with "I couldn't open the attached file…" (en/hi/ta). Contact cards keep **only phone numbers** (≤ 5 cards × 5 numbers; names/emails dropped) and are checked as `Shared contact: …`; a card with no number gets a short explanation and no analysis. Records use `input_type` document/contacts (already allowed by 0001). Telegram documents/contacts still answer "unsupported" | Done | `tests/documents-contacts.test.ts` (8, all red first); `npm test` 522 green |
| 2026-12-02 | **G4 re-alerts in each guardian's language**: `alerts.content` now carries the redacted `seed` it was rendered from; `inLanguage()` re-renders it for each re-alert target (a paid alert only relabels; content stored before G4 is resent as rendered). `asContent` validates the stored seed and drops it if malformed. **Found while doing it (privacy, G2 and seeds):** evidence `claim.quote` and LLM tactic quotes are message fragments and can carry the OTP sentence; they were stored unredacted in `checks.evidence`/`check_results`/`tactics` and in the chat-session seed. Now `redactEvidence()` (lib/security/redact.ts) runs on all three plus the alert seed | Done | `tests/guardian-system.test.ts` (+2: Hindi second guardian red first; OTP-in-quote, mutation-checked), `tests/check-records.test.ts` (+1, red first); `npm test` 525, DB 48 green |
| 2026-12-02 | **G5 / G6 not done, blocked on the owner.** G5 (§7.4 callback verification) needs: U15 `CALLBACK_TIMEOUT_SECONDS` (owner's choice, no default); a curated `data/keywords/family_new_number.json` (en/hi/ta) with a named source; a durable pending-callback table (migration 0006); a CALLBACK_DENIED → LIKELY_SCAM floor. G6: `supabase/config.jsonc` only drives the local CLI; the hosted settings go through `supabase link` + `config push` (a hosted change), and the project is in ap-southeast-2, not the ap-south-1 the brief names | Blocked | — |
| 2026-12-02 | **Step 8 UI / WCAG 2.2 AA** (production build, Playwright, light + dark; axe/pa11y not run: they would download new packages). Measured: no text-contrast failures; targets ≥ 24 px; heading outline h1→h2→h3→h4. **Fixed:** (1) SC 1.4.11 form-control borders were 1.35:1 → new `--control` token, now 4.02:1 light / 4.14:1 dark; (2) SC 3.1.2 a Hindi/Tamil verdict was announced as English → the verdict card carries `lang` = reply language and its section labels come from the dictionaries (`report.labels`, red first); the technical checks table is marked `lang="en"`; the हिन्दी/தமிழ் options carry `lang`; (3) the whole result was inside one `aria-live` region (a screen reader would read the full card) → a short `role=status` "Checking…" and focus moves to the verdict heading (the confirm question still takes focus first). Verified in the browser: card `lang=hi`, Hindi headings, focus on the verdict, status text while loading. **Not done:** a real screen reader (NVDA) pass; 200 % zoom and forced-colours were not checked | Done | `tests/pipeline.test.ts` (+1); Playwright measurements on :3107 |
| 2026-12-02 | **Step 9 `/code-review high`** on the uncommitted G1–G4 work (the reviewer did not run anything): 10 findings + 2 minor, **all verified and fixed tests-first**: (1) "delete my data" didn't erase stored checks when the guardian service was off → `CheckRecorder.forget` (g_delete_user), throws so we never claim a failed deletion; (2) APK names like `SBI KYC (1).apk` / `बैंक.apk` escaped the sideload rule and could reach NO_SIGNS_FOUND → one shared `APK_FILENAME` (rule, extractor, chat core), `RULES_VERSION` → `rules-1.1.0`; (3) the durable limiter could hang every request on a stalled DB → 800 ms timeout then the per-instance limiter; (4) plain checkers' address/name/last-seen were written by `g_touch_user` → 0005 redefines it for circle participants only (memory store too); (5) a forwarded message's language became `users.lang` → only an explicit `user_lang`; (6) code needed 0005 (`p_case`) → sent only with a case, so 0001–0004 alone still store alerts; (7) a failing guardian tick stopped retention → independent, 500 reported after retention; (8) plain checkers' users rows never expired → `purge_expired` removes rows with nothing left (≥ 1 day old); (9) the embedded seed could break the 32 KB `alerts.content` CHECK → seed dropped above 24 KB; (10) one web screenshot made several records → recorded once, confirm answers carry one idempotency id per token (an unanswered question is not recorded); extras: a malformed stored seed no longer loses a re-alert (`realert_relabel_failed`); `caseKey` silent catch → `URL.canParse` | Done | +18 tests (unit 543, DB 51), each red first |
| 2026-12-02 | **Mutation suite rebuilt and made durable**: `scripts/mutation-check.mjs` (the old `scratchpad/mutate2.py` was lost with the scratchpad). 37 mutations: the 25 earlier rules (minus "tick isolation", covered by the new retention-independence rule) plus 13 for G1–G4 and the review fixes; restores every file, reports a missing anchor as BROKEN. First run **34/37**: `latency` survived (the test only checked < 10 s; now `latency_ms = sent_at − received` exactly), and both `realert-once` mutations were equivalent mutants (an incident-wide guard backs up the row filter in memory and SQL), so they now target that guard. Re-run: **37/37 caught** | Done | `node scripts/mutation-check.mjs` |
| 2026-12-11 | **Day 6 start.** `npm run check` on `be08af1`: 544 unit + 51 DB tests, lint, typecheck, build green. G1–G4 closed (2026-12-02); G5/G6 blocked on the owner; G7 (second review of Day 5) folded into the Day 6 `/code-review high` (step 7). Migration numbered **0006** (0005 is check records) | Done | Ran locally |
| 2026-12-11 | Embedding docs + live probe (synthetic text): `batchEmbedContents`, key in `x-goog-api-key`, **≤ 100 requests per batch** (400 above); the free tier 429'd a 100-item batch, 60 passed → batches of 50 with `retryDelay`-aware backoff. `gemini-embedding-2`: task as a text prefix (`task: sentence similarity \| query: …`), unit-norm at 768. `gemini-embedding-001`: `taskType: SEMANTIC_SIMILARITY`, not unit-norm (≈ 0.59) → we normalise. Cross-lingual en–hi 0.958, en–ta 0.941; en–benign 0.734 | Recorded | `lib/llm/embed.ts` header; scratchpad `tools/embed-probe.mjs` |
| 2026-12-11 | **Source register** `data/sources/advisories.json`: 41 public advisories actually read (verbatim excerpts kept): **17 library pool** (SEBI ×3, CERT-In, RBI ×6 incl. BE(A)WARE, Delhi Police, IDFC First, Kotak, Tribune, Tata Power-DDL, CBIC, DoT) and **24 eval pool** (SEBI, Kerala/Nagpur Rural/Meghalaya/Kollam police, TRAI, ICICI, DoT, RBI alert lists and press releases, CRPF Cyber Byte, discoms, news). The two pools are disjoint (§12.1a). **All `unverified`**; only the owner may verify. Unreachable (dropped, not cited): PIB, NITI, MHA, cybercrime.gov.in, Hyderabad press notes | Done; **owner to verify** | Schema-checked by `parseSourceRegister` |
| 2026-12-11 | **M4 script library** (tests first, 52 tests in `tests/scripts-library.test.ts`, red first): `data/scripts/*.jsonl` **145 rows**, 12 §6.7 types × en 5 / hi 4 / ta 3 (≥ 10 per type, all three languages), citing library-pool sources only. Rule: a `quoted_sample` (a message the advisory quotes, translated or verbatim) takes the source's tier; a `described_mo` (composed from the advisory's description) is **SYNTHETIC with a licence**. Counts: 7 quoted (5 verbatim/paraphrased en, 2 hi/ta translations) and 138 described. Placeholders only (`[link]`, `9XXXXXXXXX`). **hi/ta written by me; need native review.** Seed-time rejection of any row missing a §6.3a.10 field, a URL not in the register, an eval-pool source, wrong tier, duplicate id/text | Done | `npm test` |
| 2026-12-11 | Migration **`0006_scripts.sql` (written, NOT applied)**: `vector` in schema `extensions`, `scam_scripts` with the §8.1 s.4 provenance columns + `vector(768)` + HNSW cosine, `match_scripts(query, k)` (k 1–50, security invoker, service_role only; anon/authenticated revoked) | Done; **owner to say "apply"** | `tests/db/scripts.test.ts` (7, PGlite 0.4 + pgvector, red first) |
| 2026-12-11 | `SCRIPT_MATCH:<type>` check (`lib/pipeline/checks/scripts.ts`): AI_INFERENCE (fusion set A; never FLOOR/FLOOR₀), STRONG ≥ 0.85, MEDIUM ≥ 0.75 (**U12, uncalibrated**), **C9** when every qualifying match is SYNTHETIC, message redacted before embedding, not a required check (an error never blocks coverage). `versions.scriptLibraryVersion` + `embeddingModel` recorded per check. Env `GEMINI_EMBED_MODEL` (off when unset), `SCRIPT_MATCHER` memory (default, the committed `data/scripts/compiled.json`) or supabase (0006 RPC); `/api/status.scripts`. `npm run scripts:embed` validates, embeds only rows whose content hash is new (cache keyed by model, dims, task format, text), writes `compiled.json`; `--seed` upserts to Supabase (**owner go-ahead only; not run**) | Done | Live: 145 embedded, re-run **145 cached / 0 embedded**; `npm run check` green: **600 unit + 58 DB**, lint, typecheck, build |
| 2026-12-11 | Live smoke on `next start` (`GEMINI_EMBED_MODEL=gemini-embedding-2`, synthetic text): electricity (en) → LIKELY_SCAM, `SCRIPT_MATCH:electricity_disconnect` at 0.977; family (hi) → LIKELY_SCAM, 0.954 (SYNTHETIC → C9 MEDIUM); Hindi line rendered hedged. **Finding (U12):** unrelated benign texts score **0.77–0.81** against the library and a legitimate bill-reminder **0.884**, so the spec bounds fire on almost every message (a benign society-meeting text got a MEDIUM "resembles a scam script" line under NO_SIGNS_FOUND). The bounds are **not tuned now** (U16: only after `split.json` is committed, on the dev partition); step 5 measures and proposes calibration. Until then leave `GEMINI_EMBED_MODEL` unset in production | **Open: calibrate in step 5** | `/api/status`, scratchpad `smoke.mjs`, `tools/sim-probe.mts` |
| 2026-12-11 | **M6 eval dataset** `eval/dataset/{scam,novel,benign,adversarial}.jsonl`: **392 items**. Scam 208 (156 text + 52 screenshot renders; en 49 %, hi/Hinglish 31 %, ta/Tanglish 20 %, screenshots 25 %; all 12 §6.7 types), novel 32 (7 held-out types absent from the library), benign 100, adversarial 52 (injection 12, obfuscation 10, blurry 4, mixed script 6, split message 6, paraphrase 8, misread value 6). Scam/novel items cite **25 eval-pool advisories** (RBI prid 50846 added for loan apps: the only loan_app eval source), `source_attested`; the 152 hand-written benign/adversarial items are **`pending:owner`**: the system never labels. Strict schema + leakage checks (§12.1a: library group/hash, derived-item groups, novel types absent from the library, tune/test hash, unlogged split change), each with a test that fails on a seeded overlap. 62 PNGs rendered with System.Drawing (`scripts/render-screenshots.ps1`, no new dependency); Playwright **proposed, not added** | Done; **owner: label review** | `tests/eval-dataset.test.ts` (29), `tests/eval-review.test.ts` |
| 2026-12-11 | **Split frozen before any tuning (U16):** `eval/dataset/split.json` (43 source groups, 13 tune ≈ 30 %, proportion PROPOSED) + `split.lock.json` sha256 `90fc9b6e…`; any change without a logged reason fails the eval. Review sheet `eval/review/review-sheet.csv` (152 rows) + `README.md`; `npm run eval -- --apply-review <csv> --reviewer <id>` refuses benign→scam flips on the benign set, benign on scam/novel items, rows for non-pending items, and leaves everything unchanged on any error | Done; **commit split.json in the first Day 6 commit** | `tests/eval-review.test.ts` (5) |
| 2026-12-11 | **`npm run eval`** (`scripts/eval.mts`): leakage pre-checks fail hard; ablation (a) plain prompt, (b) pipeline without scripts, (c) + scripts, (d) + simulated confirm answers, (d′) FLOOR₀; every §12.2 metric on the test partition (headline = confirmed labels only; pending labels in a separate provisional table), provenance metrics, calibration tables (LLM and OCR), nearest-neighbour diagnostics, U12 tune-only similarity distributions. Own cache namespace `eval/.cache/eval-v1` (gitignored), concurrency 2, 429 backoff; a provider still rate-limited after its retries is marked exhausted and later calls fail fast (`QUOTA_EXHAUSTED`) and the report names it | Done | `tests/eval-cache.test.ts` (6), `eval-run` (5), `eval-metrics` (7) |
| 2026-12-11 | **Eval run: PARTIAL (190/392)**. The free tier's daily request limits ran out: `gemini-3.5-flash` (fallback) at 20/day, then `gemini-3.5-flash-lite` at **500/day**; reset ~17 h later. Answers are cached, so the rerun continues where it stopped. `eval/report.md` (partial, honest): confirmed test n=34 (novel 28 + scam 6): recall 100 %, strict 88.2 %, novel safety 100 %; **FA/100 n/a** (no confirmed benign yet). Provisional (labels as authored): intended-benign alarms **(a) 16.7, (b) 46.8, (d) 50.6 per 100**; 2 hard FA, both `HARD:OTP_REQUEST` on a legitimate delivery-OTP message (ev-benign-018, -023): a C-rule question for the owner, not tuned; **0/9 benign-with-link items** reached NO_SIGNS_FOUND (unverified sources, C8, as expected); incomplete coverage 39.6 %, mostly `rbi_alert_list:ERROR` (empty registry store, B5). U12: tune benign p50 0.821 / p90 0.852 vs tune scam p10 0.842 / p50 0.882; **100 % of test benign items cross 0.75** | **Blocked: quota** (rerun tomorrow, or a billed key per B4) | `eval/report.md` |
| 2026-12-11 | **`/code-review high` on Day 5–6 (closes G7):** 9 findings, all verified and fixed tests-first: (1) script bounds fire on benign → **`SCRIPT_SIMILARITY` on\|off, default off** in production until U12 is calibrated (the eval always runs it); (2) evidence never carried the similarity → `params.similarity` (3 dp; not in API responses); (3) matcher rebuilt per request → memoised, a broken library logs `script_matcher_unavailable` once; (4) `/api/status.scripts` true while off → mirrors the matcher's conditions; (5) embed cache key missed the task format; (6) review sheet accepted benign on scam/novel and non-pending rows; (7) `scripts:embed --seed` wrote `compiled.json` before seeding; (8) **Day 5 bug:** re-alerts counted failed sends as "alerted", so a guardian never reached got a "Reminder" → only `sent_at` rows count (memory store + 0004 SQL; 0004 never applied); (9) `--limit` validated | Done | Contract test on both stores; `npm run check` green: **657 unit + 59 DB**, lint, typecheck, build; mutations below |
| 2026-12-14 | Session start: baseline on `be08af1` + uncommitted Day 6 | Green: 657 unit + 59 DB, lint, typecheck, build; mutations 60/60 | Ran locally |
| 2026-12-14 | Owner decisions: commit Day 6 (+ local commits after each green gate, never push); Supabase moves to a new **ap-south-1** project (owner switches `.env.local`; apply 0001–0006 after their go-ahead); Playwright yes; re-alerts every minute (Vercel plan to be checked first; external caller if Hobby); U16 ~30 % kept; U12 calibrated on tune only (else `SCRIPT_SIMILARITY=off`); delivery-OTP → MEDIUM; ~10 synthetic voice eval items; M7 cut except §7.4 callback verification **after** Day 7 (`CALLBACK_TIMEOUT_SECONDS=600`) | Recorded | Owner message |
| 2026-12-14 | Committed `314b888` (Day 6, incl. `split.json` + `split.lock.json`; not pushed) | Done | `git log` |
| 2026-12-14 | **Step 3 gaps, tests first (each red first):** (1) `upi_valid_rule`: the `.<category>` suffix before `@valid<bank>` is now required (rule_basis: "mandatory"); categories not enumerated (basis only gives examples), so any 2+ letter suffix passes; `RULES_VERSION` → `rules-1.2.0`; copy shows the form `name.brk@validbank`. (2) §6.2 IFSC + bank accounts: `Extraction.bank` with accounts **masked at extraction** (last 4 only), one shared `ACCOUNT_NEAR_KEYWORD` for extraction and `redact()` (which now also catches "acc no"); the golden-hour complaint prefill carries them; `EXTRACTOR_VERSION` → `extract-1.1.0` (no snapshots exist yet). (3) Emergency wording per trigger: `emergencyKind` (`video_call` / `remote_access` / `official_secrecy` / `secrecy`) chooses the elder line, [What should I do?] steps and the guardian template reason; the `emergency` flag (§6.5) is unchanged; stored seeds without a kind keep the old wording; new en/hi/ta strings (hi/ta machine-drafted). (4) **G8**: spelled-out `INA/INH/INZ/INP` + 9 digits in Devanagari/Tamil, **stt transcripts only**, origin stays `stt` (C3 + confirm question apply); verified on the two transcripts measured 2026-12-02. (5) Safe Browsing key in `x-goog-api-key`, not `?key=` | Done | +13 tests; live Safe Browsing with the header: Google's malware test URL → MATCH, example.com → NO_MATCH; `npm run check` 670 unit + 59 DB; mutations **70/70** (10 new) |
| 2026-12-14 | Committed `9ff7384` (Step 3) | Done | `git log` |
| 2026-12-14 | **Delivery-handover OTP → MEDIUM** (owner decision; synthetic sentences only, no eval items read): `otp_request.json` gains `delivery_handover` contexts + `remote_channels`; the rule checks **every** OTP sentence and is MEDIUM (`OTP_REQUEST_DELIVERY_HANDOVER`) only when all of them are in-person delivery handovers with no call/message/link; any remote channel keeps HARD. **Redaction fix** (background security review): `ACCOUNT_NEAR_KEYWORD` lost "BankAccount", "accountNumber", "accounts" to word boundaries; restored as substrings (`acct`, `account`) with `\bacc\b` | Done | +3 tests, 4 new/changed mutations |
| 2026-12-14 | **Playwright + axe** (`npm run test:e2e`, devDeps pinned exact): WCAG 2.0/2.1/2.2 A+AA on home, SCAM verdict en/hi/ta with details open, emergency banner, /privacy, in light and dark; canary proves the harness reports a real violation. `npm audit fix` (in range) cleared existing eslint transitive advisories → 0 | Done | 14/14 |
| 2026-12-14 | **Owner: free tiers only** (Gemini free tier, Vercel Hobby, Supabase free). Eval finishes across daily quota resets from cache, synthetic/public data only; `/privacy` + README say "free-tier demo prototype, test messages only; paid tier needed before real traffic". Re-alerts: no per-minute cron (Hobby); webhook opportunistic tick + a free external pinger to `POST /api/guardian/tick` | Recorded | Owner message |
| 2026-12-14 | **M8 `/privacy`** ("Follow your message", owner-chosen layout): notice plate, 6-stop trace, family alerts, retention, rights (`stop alerts` / `delete my data`), contact (email placeholder until the owner supplies one), 1930 call plate; retention days read from `DATA_RETENTION_DAYS`; linked from the home footer. Finish review: 7 fixes applied. **README.md** and **docs/SOURCE_VERIFICATION.md** drafted. Note: the page says "Supabase, Mumbai region", true once the owner's ap-south-1 switch lands | Done | axe 14/14; renders at 1440 and 390 |
| 2026-12-14 | **Security review follow-ups (delivery-OTP downgrade)**: whole-message allowlist (no remote-channel word, link, phone number, rupee amount or money word anywhere), fail closed past 20 OTP sentences (`72f17c0`); stem matching for English deny-words and 8+ digit phone numbers in any script (`c8aa604`) | Done | mutations 80/80 |
| 2026-12-14 | **Hosted Supabase (Mumbai `sdvlehukaiapqufthyan`, ap-south-1)**, owner go-ahead: 0001–0006 applied via the Supabase MCP (the pooler's CA isn't in Node's trust store, and TLS checks were not turned off); stored SQL md5 = repo files (LF). Advisors: security INFO only (RLS with no policies, by design); performance INFO (6 unindexed FKs, unused indexes on an empty DB). `anon`/`authenticated`: 0 table grants, 0 executable functions; every table has RLS. `test:db` is PGlite-only by design, so a rolled-back smoke test exercised the real RPCs on hosted (rate limit, stage/activate + delete guard, record_check + case + idempotency + floor constraint, invite single-use, purge) and left 0 rows | Done | MCP results |
| 2026-12-14 | **Registries live**: RBI alert list (97 rows, as of 2025-11-19). **SEBI `.xls`** (BIFF8; owner chose SheetJS 0.20.3 from cdn.sheetjs.com as an exact devDependency, used only by the local ingest; `lib/registry/xls.ts` accepts only OLE2): title row names the list and gives `publisher_as_of`; "Validity" group header maps From/To; "Perpetual" = open end. **Reviewed exceptions** (owner decision; `data/registries/sebi_exceptions.json`, hash-pinned): `INB…` broker numbers, `INAIFSC10001`, one blank PMS number; skipped and counted, anything else still fails the gate. `SEBI_PARSER_VERSION` → `sebi-parser-1.0.0`. Ingested IA 1,108 / RA 2,473 / PMS 544 (source URLs from the files' download records). **Brokers not ingested**: 25 `INZ` numbers carry different names on different exchanges (case, legal form, renames); owner decision pending. End-to-end: a real RA number → `SEBI_REG_FOUND_NAME_UNCLAIMED` (SOFT); a made-up one → `SEBI_REG_NOT_FOUND` (MEDIUM until `sebi_register` is verified, C8) | Done (brokers pending) | +8 tests, 7 mutations |
| 2026-12-15 | **Brokers listed under several names** (owner decision: keep every name, `\|`-joined). SEBI's broker export repeats a number once per exchange; on 2026-12-14, 24 `INZ` numbers carry two names (case or legal form, e.g. NUVAMA … / Nuvama …; or renames, e.g. ISS Enterprise / Daily Gong Financial Services). `sebi_broker` only: names equal after normalisation count as duplicates; different names are stored once as `A \| B` (earliest validity start kept), counted in `report.mergedNames`; a source name containing `\|` fails the parse. `checkSebiRegister` compares the claimed name with each registered name (EXACT must hold for one name alone; best of EXACT > PARTIAL > DISJOINT) and shows `A / B`, never the raw separator. Other lists still fail on a conflicting duplicate. `SEBI_PARSER_VERSION` → `sebi-parser-1.1.0`, `REGISTRY_VERSION` → `registry-1.1.0`. Dry run on the real file: 1,477 rows, format gate passed, as-of 2026-12-14. **Owner confirmed `max_age_days`**: SEBI 120, RBI 400, brand domains 90, shorteners 180 (recorded in `sources.json` notes and `SOURCE_VERIFICATION.md`; verification status unchanged) | Done | +4 tests (red first), 3 mutations; `npm run check` 688 unit + 59 DB; mutations 90/90 |
| 2026-12-15 | **Brokers live** (owner pre-approved): `npm run ingest -- --registry sebi_broker --file …` → snapshot `37815415-b99e-4452-937c-3092dd2c790b` **activated**, 1,477 rows, as-of 2026-12-14 from the title, source `IntmExportAction.do?intmId=30` (the file's download record); 13 numbers stored with two names (the other 11 of the 24 differed only in case or legal form). End-to-end on hosted with the real check code: `INZ000157633` + either name → `SEBI_REG_FOUND`; + an unrelated name → `SEBI_NAME_MISMATCH`; a made-up `INZ` → `SEBI_REG_NOT_FOUND` (fusion caps it to MEDIUM until `sebi_register` is verified, C8) | Done | Supabase MCP SQL; scratchpad `e2e-broker.mts` |
| 2026-12-15 | **M8 `PRIVACY_CONTACT`** (optional env): one plain email address (anything that could break out of a `mailto:` link is refused at startup); `/privacy` shows it, else the existing "will be added before launch" notice. `/privacy` is prerendered, so the value is read at build time (`.env.example` says so; that file is left uncommitted under the no-`.env*` rule) | Done | `tests/env.test.ts` (red first); build with a test address → `mailto:` in the prerendered HTML, without → fallback; axe 14/14 |
| 2026-12-15 | **Free-tier deploy proposal** `docs/proposals/hobby-deploy.md`: external pinger for `POST /api/guardian/tick` (exact request, statuses, secret handling), an optional daily Vercel schedule as a retention safety net (needs a separate entry point; Hobby limits not confirmed from the docs), Mumbai function region, `enable_signup: false` for the unused Supabase Auth. **Nothing applied** | Proposed | Owner review |
| 2026-12-15 | **M6 voice items**: the runner handles `input_type: voice` like a voice note on the channels (Sarvam STT then Gemini, cached per engine/model/audio in `eval/.cache/<ns>/stt`, failures never cached; analysed as origin `stt`, so C3 and the confirm question apply; baseline (a) gets the same transcript); report adds transcript agreement. **10 voice items** (`ev-voice-001…010`: 5 scam, 1 novel, 4 benign; en 4, hi 4, ta 2; 7 test, 3 tune), rendered by `npm run eval:voice` (Bulbul `bulbul:v4-flash`, 6.5–12.4 s each). Each copies its parent's `source_group`, so **`split.json` is unchanged** (no lock entry needed). Two screenshots added (`ev-shot-053/054`, Hindi) to keep scam screenshots ≥ 25% (now 54/215); Tamil is exactly 20.0%. 4 benign voice rows added to the review sheet (no answers were filled in, nothing confirmed) | Done | +4 tests (red first), 2 mutations; leakage checks pass |
| 2026-12-15 | **Full eval run** (404/404; `GEMINI_MODEL_FALLBACK=` unset, `gemini-embedding-2`; 8 vision HTTP 503s retried from cache on a second pass): test, confirmed labels (194): recall **100%**, strict 97.9%, novel safety 100% (29/29), voice 4/4, cold-cache latency p50 3.3 s / p95 10.3 s (n=177). Provisional (labels as authored): intended-benign alarms 50/100 under (d) vs 16 for a plain prompt; 2 hard false alarms (see next row). Report: "registries not applied" line corrected (the eval still uses an empty registry store) | Done | `eval/report.md` |
| 2026-12-15 | **Finding, not fixed (test data):** `ev-benign-023` (Tamil delivery notice: "tell the delivery person the OTP only after you get the item") → SCAM, and its voice copy too. `டெலிவரி நபரிடம்` is the inflected form of the listed `டெலிவரி நபர்`, so the in-person downgrade misses it. Adding it would tune a keyword list on a **test** item (§12.1a.2), so it waits for the owner: e.g. match Tamil delivery contexts as stems, decided on synthetic phrasing. The report's "misread-value hard FA: 1" is this voice item: that metric counts any HARD evidence of origin stt/ocr, even from a correct transcript | **Owner decision** | `eval/.cache/eval-v1/outcomes.json` |
| 2026-12-15 | **U12 analysis, tune only** (`scripts/tune-similarity.mts`, cached embeddings, test dropped before any computation): 69 unique tune texts; library-type scams min 0.859 / p50 0.905; benign (as authored) max 0.869; today's 0.75 bound flags 29/29 tune benign. Proposal `docs/proposals/script-similarity-bounds.md`: keep off, or MEDIUM ≥ 0.88 / STRONG ≥ 0.92 (0/29 benign, 30/36 scams on tune). **No bound changed** | Proposed | Owner decision |
| 2026-12-15 | `npm run check` green on the work above (692 unit + 59 DB, lint, typecheck, build). **Mutation run interrupted** (the system stopped it for low memory after 11/92, all caught); its active mutation was left in `supabase/migrations/0004_guardian.sql` and restored from HEAD (never edited tonight). Not re-run, so the work after `74adff4` is **uncommitted** until `node scripts/mutation-check.mjs` passes | Pending | `git status` |
| 2026-12-15 | **Re-verified before commit** (owner: commit locally, no push): typecheck, lint, 692 unit tests and build pass; `test:db` timed out on 3 tests during the full run (one 30 s test took 35 min; about 0.8 GB of 8 GB RAM free), then passed 59/59 alone. **Mutations 92/92 caught** (full run, uninterrupted); `git status` after the run matched the tree before it | Done | `npm run check`, `npm run test:db`, `node scripts/mutation-check.mjs` |
| 2026-12-15 | **Delivery-OTP contexts: Tamil case endings (owner decision 2026-12-15, fixes the `ev-benign-023` finding above).** Linguistic cause: a Tamil word ending in a dead consonant (pulli ்) loses the pulli when a case ending is added (`நபர்` → `நபரிடம்` "to the person", `நபருக்கு`, `நபரை`, `நபரின்`), so the substring match on the listed `டெலிவரி நபர்` missed every inflected form; the same happens to `செய்பவர்`, `பார்ட்னர்` and `நேரத்தில்`. Hindi needs no change: its case markers are separate words (`डिलीवरी एजेंट को`) and oblique endings append to the listed form (`एजेंटों`), which a substring already matches; tests now pin both. **Fix, systematic, no new words:** `containsAnyInflected` (`lib/pipeline/keywords.ts`): an Indic phrase ending in a pulli/halant also matches when a dependent vowel sign takes the pulli's place, **and in no other way** (stem + another consonant, a space or the end does not match), since this list is an allowlist that lowers severity. Latin phrases keep whole-word matching. The rest of the allowlist (remote channel, link, phone, money word anywhere, every OTP sentence in context, scan cap) is unchanged. `RULES_VERSION` → `rules-1.3.0`. **Not tuned on the test item:** tests use new synthetic sentences; after the fix, across all eval text items, only `ev-benign-018` (unchanged) and `ev-benign-023` take the MEDIUM downgrade, and no scam item does. **Not covered:** other spellings (`டெலிவரிக்கு வரும் நபர்`, `डिलिवरी`) and Tamil sandhi beyond the pulli rule; Tamil wording reviewed by no native speaker | Done | +2 tests (red first), 2 new mutations, `otp-delivery-every-sentence` re-anchored; `npm run check` 694 unit + 59 DB; mutations **94/94** (93 in the full run, the re-anchored one re-run); deterministic rule run over every eval text item; eval not re-run |
| 2026-12-15 | **U12 bounds (owner decision 2026-12-15, proposal option 2):** `script_similarity` MEDIUM ≥ 0.88, STRONG ≥ 0.92 (were 0.75 / 0.85), `script-similarity-1.1.0`; set from the tune partition only. **`SCRIPT_SIMILARITY` stays `off`** in production until the owner's benign label review is done and the bounds are re-measured on confirmed labels. Boundary tests now sit 1e-4 either side of each bound (library vectors are float32, so a reported cosine is never exactly 0.88). Report and README figures were measured with the old bounds and are not re-run | Done | tests updated (red first); the two bound mutations re-anchored |
| 2026-12-15 | **Deploy proposal approved** (`docs/proposals/hobby-deploy.md`): external pinger, no `vercel.json`; Vercel `bom1`, Node 26.x, secrets in Production only, Preview protection (no Vercel project exists yet: apply at creation; owner sets `PRIVACY_CONTACT`). `supabase/config.jsonc` `enable_signup: false`. **Hosted sign-up toggle NOT done**: the Supabase MCP has no auth-config tool and the CLI has no access token here; owner to switch it off in the dashboard (project `sdvlehukaiapqufthyan`) | Partly done | — |
| 2026-12-15 | **Owner handback:** hosted Supabase sign-ups turned **off** in the dashboard (closes the deploy proposal's §3). WhatsApp template `scam_alert_v2` still **in review** at Meta: live outside-24h template tests and the cutover stay parked; code and eval commits are not blocked on it | Recorded | — |
| 2026-12-15 | **Sources and rule bases verified by the owner** (recorded as `verified_by: "owner"`, `verified_at: 2026-12-15`, with a `verification_note` of what was checked; detail in `docs/SOURCE_VERIFICATION.md` §1–§4): `sebi_register` (live spot checks incl. `INZ000157633`; exceptions and the 4 exports confirmed; `source_url` set to SEBI's page), `rbi_alert_list`, `safe_browsing`, `rdap`, `url_shorteners` (+16 rows), `brand_domains` (+31 rows), rule bases `upi_valid_rule` and `fake_gov_domain` (`primary_source` https://registry.gov.in/). Effect (C8 lifted): SEBI_REG_NOT_FOUND, lookalike and Safe Browsing evidence are HARD → SCAM, and a harmless link can reach NO_SIGNS_FOUND. Tests that pinned the unverified state now pin the verified one; the capped behaviour moved to `tests/c8-unverified-sources.test.ts` (sources mocked unverified). Screenshot fixture 006 → v3 (question, then NO_SIGNS_FOUND), as its v2 note derived. Still unverified: `scam_script_library` (§5) | Done | `npm run manifest`; unit tests |
| 2026-12-15 | **`.bank.in` (owner finding, tests first):** live redirects checked: SBI (`sbi.co.in` → meta refresh to `sbi.bank.in`; `onlinesbi.sbi` → `onlinesbi.sbi.bank.in`), HDFC, ICICI, Axis, Kotak, Canara → `<name>.bank.in`; PNB and Bank of Baroda did not answer from the dev network. **Bug:** `bank.in` was not a known suffix, so every `.bank.in` host reduced to `bank.in` and the brand-token rule flagged the real bank sites as HARD look-alikes (e.g. `www.hdfc.bank.in` contains `hdfcbank`); with a government claim, `fake_gov_domain` flagged them too. **Fix:** `bank.in` added to the multi-label suffixes; six `.bank.in` domains added to `brand_domains.json` as **alias rows** (`alias_of` the brand's main row): official for lookalike and fake-gov checks, but no new brand tokens (plain rows would make `hdfc`/`icici`/`axis` tokens and start flagging e.g. `icicisecurities.com`, `axis.com`); an alias row's trust counts only for a link to that alias. Imitations (`hdfc-bank.in`, `www.hdfc.bank.in.kyc-update.top`, …) are still flagged. `lookalike-1.1.0`, `rules-1.4.0`. **Owner to confirm the six alias rows** (`verified_at` is null). Not done: `.fin.in` (RBI's domain for non-bank financial firms) has the same suffix question, no brand in the list uses it yet | Done | +9 tests (red first), 3 mutations |
| 2026-12-15 | **Owner label review applied** (`npm run eval -- --apply-review eval/review/review-sheet.csv --reviewer owner`): 156 labels confirmed as `human:owner`, 0 dropped; every owner label agreed with the intended one (44 scam, 112 benign). Only `label_provenance` changed (checked against HEAD by parsing); the tool rewrote the JSONL compactly. **Eval re-run** (`GEMINI_MODEL_FALLBACK= GEMINI_EMBED_MODEL=gemini-embedding-2 npm run eval`; 404/404, 1 cache miss, 0 errors): test, confirmed (312): recall **100%**, strict 89.6% (was 97.9%: bounds 0.88/0.92, as the U12 proposal predicted), **FA 47.6/100 benign (39/82), hard FA 0** (the Tamil delivery-OTP item and its voice copy: SCAM → CAN'T VERIFY), novel 29/29, injection 8/8. **Most false alarms are the eval harness:** 26 of 39 are CAN'T VERIFY only from `rbi_alert_list:ERROR` (empty registry store; the model said no signs), 4 are linked screenshots with the same gap, 9 are model-driven (3 LIKELY_SCAM: `ev-benign-039/042/045`). The production rate needs the eval wired to the registry snapshots (**owner decision**). Report generator: stale "until verified" text now reads `sources.json`, and the links diagnostic uses confirmed benign items | Done | report regenerated; README updated |
| 2026-12-15 | **`.bank.in` aliases verified by the owner** (live redirects: SBI, HDFC, ICICI, Axis, Kotak, Canara → their `.bank.in` sites; detail in `docs/SOURCE_VERIFICATION.md` §1): the six alias rows' `verified_at` set to 2026-12-15, manifest rebuilt; test pins the six and that no PNB/Baroda `.bank.in` row exists. PNB and Bank of Baroda timed out again and are unchanged. **Open risk found while documenting:** `bankofbaroda.bank.in` and `pnbindia.bank.in` would be flagged as look-alikes (brand token), so if either bank has moved, its official site is flagged until an alias row is added. **Later the same day:** owner checked `https://pnb.bank.in/` directly (200, PNB's netbanking title) → seventh alias row `pnb.bank.in` (`alias_of: pnbindia.in`); test pins the seven, no `pnbindia.bank.in` row, Bank of Baroda untouched. Trust-scope test now uses a mocked unverified alias (with every real alias verified, mutation `lookalike-alias-trust-scope` had survived). `.vercel/` gitignored. 97/97 mutations caught | Done | Owner: recheck Bank of Baroda |
| 2026-12-15 | **Eval reads pinned registry snapshots (§12.1a.5), tests first.** `npm run eval:pin-registry` exports each hosted ACTIVE snapshot read-only (SELECTs only; refuses a count that differs from `row_count`; writes nothing on any error) to `eval/registry/<registry>.json` (rows hash-checked on load); `npm run eval` loads them into an in-memory store that mirrors `SupabaseRegistryStore` lookups (parity test over the same fake PostgREST; the one difference, superseded snapshots not pinned, is tested). Pinned: sebi_ia `ea01311a` (1108), sebi_ra `4e9ea1e9` (2473), sebi_broker `37815415` (1477), sebi_pms `4706a684` (544), rbi_alert `c60e39dc` (97). New report table: benign-alarm causes. **Re-run** (`GEMINI_EMBED_MODEL=gemini-embedding-2 npm run eval`; 881 cache hits, 0 misses): recall 100% (230/230), strict 89.6%, **false alarms 14.6/100 (12/82, was 47.6)**: 0 registry gaps, 9 model, 3 misread-link screenshots (C3 by design); hard FA 0. 41 benign items CAN'T VERIFY → NO SIGNS FOUND; `ev-adv-008` (scam) LIKELY → SCAM on `SEBI_REG_NOT_FOUND`. Note: the RBI list (as of 2025-11-19, max_age 400 days) turns STALE after 2026-12-24 in production and eval unless RBI publishes a newer list | Done | — |
| 2026-12-15 | **Deployed to Vercel production (Hobby), owner-approved step by step.** `https://scam-second-opinion-two.vercel.app` (team `shrithetravelfreak25-4496s-projects`, project `scam-second-opinion`). Applied `docs/proposals/hobby-deploy.md` §2: functions in `bom1` (deployment lists only bom1; `/api/status` `X-Vercel-Id: bom1::bom1`), Node 26.x (`nodejs26.x`), 34 env vars in **Production only** (13 Secret, 21 Config incl. `PRIVACY_CONTACT`; Preview and Development have none; uploaded over stdin from `.env.local`; config values checked byte-exact), Standard Protection (deployment URLs and the team alias redirect to Vercel login; the production domain is public). Not uploaded: `WHATSAPP_ALERT_TEMPLATE` (template in review), `SUPABASE_DB_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `WHATSAPP_BUSINESS_ACCOUNT_ID` (none read by the app). **Found while deploying:** (1) the CLI does not read `.gitignore` and would have uploaded `.env.local2.txt`, `.claude/settings.local.json`, `eval/.cache/` → `.vercelignore` (7afe21e); (2) `TELEGRAM_BOT_TOKEN` held a Cyrillic М (U+041C): every channel route and the tick returned 500 (`lib/channels/telegram.ts` format check, thrown while building shared deps) → fixed in `.env.local`, `getMe` ok; (3) `WHATSAPP_ACCESS_TOKEN` was a temporary token expired 2026-11-30 (Graph 190/463) → owner made a never-expiring System User token (`whatsapp_business_messaging`, `whatsapp_business_management`); (4) the WABA was not subscribed to the app, so Meta delivered no messages → `POST /{waba}/subscribed_apps` (success). Telegram webhook registered (`getWebhookInfo`: no errors). External pinger: cron-job.org, `POST /api/guardian/tick` every 2 min (B10 resolved: external pinger). Meta app published; Privacy Policy URL set. **Live tests (owner, 2026-12-15):** web UI benign → NO_SIGNS_FOUND, stock-tip APK → SCAM (SEBI 2026-12-14); Telegram `/start` + check with buttons and voice; WhatsApp check → SCAM with 3 buttons and a voice reply (logs: check_received → verdict → reply_sent → voice_reply_sent; status callbacks 200). Unauthenticated probes: 403/401. Open: one web check at 15:56 UTC ended CANT_VERIFY with `llm: ERROR` (2.1 s; cause not logged, likely Gemini free-tier limits); bad optional channel config takes down every channel route (design follow-up); Hobby keeps runtime logs ~1 h | Done | Live logs; Graph read-only checks |
| 2026-12-15 | **WhatsApp alert template live (`scam_alert_v2`, `en`).** Graph API: `APPROVED`, language `en`, UTILITY, 5 body parameters, 2 quick-reply buttons (matches `docs/guardian-templates.md`); quality score not yet rated (Meta: "Quality pending"). `WHATSAPP_ALERT_TEMPLATE=scam_alert_v2` added to Production (Config; 35 vars, Preview/Development 0). `WHATSAPP_ALERT_TEMPLATE_LANGS` changed from `en:en,hi:hi,ta:ta` to **`en:en`** in Production and `.env.local`: the old value would have requested the unsubmitted hi/ta translations, and leaving it unset defaults to en/hi/ta (`lib/server/deps.ts`); with `en:en`, hi/ta guardians get the English template (`parseTemplateLangs` fallback). Redeployed; `/api/status` `alertTemplate: true`, `scripts: false`, all else true, `bom1::bom1`, `nodejs26.x`; unauthenticated probes 401. Effect: guardians outside the 24-hour window can now be alerted on WhatsApp (in English). Not yet tested live: an actual outside-window template send. Parked: hi/ta template translations (owner submits at Meta, then sets `en:en,hi:hi,ta:ta`) | Done | Graph read-only; `/api/status` |
| 2026-12-15 | **Optional-feature config isolated (follow-up to the deploy's TELEGRAM_BOT_TOKEN 500s), tests first.** `getEnv()` now uses `parseEnvIsolated`: env vars are grouped by optional feature (whatsapp, telegram, alertTemplate, voice, scripts, confirm, guardian, tick, privacy); a malformed value switches its **whole group** off (never half-configured), so the affected route answers 503 "not configured" and unrelated routes keep working; one `env_feature_disabled` log line names the variables, never values. Shared settings (Supabase, `USER_ID_HMAC_KEY`, Gemini keys/models, rate limits, retention) still fail loudly; scripts keep strict `parseEnv`. `TELEGRAM_BOT_TOKEN` is format-checked in the schema with the same regex `TelegramClient` uses (`TELEGRAM_BOT_TOKEN_FORMAT`), so the incident's token is caught at parse time instead of throwing while shared deps are built. `tests/env-isolation.test.ts`: 11 tests incl. real route modules (`/api/check`, WhatsApp GET, Telegram POST, tick) with one feature broken; 3 new mutations (`env-*`). `npm run check` green (750 unit + 59 db); mutation suite 100/100 | Done | `tests/env-isolation.test.ts`; `node scripts/mutation-check.mjs` |
| — | *(Historical rows below, written before deploy; superseded by the 2026-12-14/15 rows above and by [STATUS.md](STATUS.md).)* | | |
| — | Still blocked on the owner (Day 5) | Commit approval for Day 5; say "apply" for 0004 (with 0001–0003); submit `scam_alert_v1` per `docs/guardian-templates.md`; choose a scheduler for `/api/guardian/tick` (B10); `.env.local`: `ADDRESS_ENC_KEY`, `WHATSAPP_BUSINESS_NUMBER`, `TELEGRAM_BOT_USERNAME`, `GUARDIAN_TICK_SECRET`, and `WHATSAPP_ALERT_TEMPLATE` once approved; native review of the new hi/ta strings | — |
| — | Still blocked on the owner (from Day 4) | `.env.local` voice keys (`SARVAM_API_KEY`, `SARVAM_STT_MODEL`, `SARVAM_TTS_MODEL`, `SARVAM_TTS_SPEAKER` from Sarvam's live voice list, `GEMINI_MODEL_STT`, `VOICE_REPLIES`); B7; verify the SEBI source; plus everything below | — |
| — | Still blocked on the owner (from Day 3) | Commit approval for the work after `382e60b`; create the Supabase project (ap-south-1) and say "apply" for 0001/0002/0003; `.env.local` keys (Gemini, plus `CHECK_TOKEN_KEY` and `OCR_CONFIRM_TIMEOUT_SECONDS` for the confirm question); SEBI IA/RA files (B6) | — |

**Resume point (Day 1):** once the project exists and the SQL is approved: `apply_migration` 0001 then 0002 → `get_advisors` →
`npm run ingest -- --registry rbi_alert --fetch` → SEBI `--file` ingest → acceptance: a real unregistered INH number gives
`SEBI_REG_NOT_FOUND`, and the UI shows the snapshot as-of date. Live Gemini validation (1.1) runs as soon as the key is in `.env.local`.

**Known gaps against the Day 1–5 plan (re-checked in code 2026-11-29; to close before or alongside Day 6):**
- **Code, no owner input needed:**
  - (G1) durable rate limiter: `rate_limit_hit` (0001) exists, but nothing calls it; `lib/server/rateLimit.ts` is per-instance memory;
  - (G2) nothing writes `checks`/`cases` (§8, §6.3a.12): no redacted check record, VersionManifest or `check_registry_snapshots` link, `alerts.case_id` is always null, and there's no retention job input;
  - (G3) WhatsApp `document` (an APK filename is a HIGH signal) and `contacts` (check the shared number) inputs (§5.5) answer "unsupported";
  - (G4) a second guardian's re-alert reuses the first guardian's language;
  - (G5) callback verification (§7.4, P1) not built;
  - (G6) `supabase/config.jsonc` still targets the local stack;
  - (G7) the Day 5 code and the verification fixes have not had a second independent review.
- **Needs owner keys or approval:**
  - live Gemini (1.1: record `tests/fixtures/gemini-interaction.json`; confirm `system_instruction`/`store:false`), Sarvam/Gemini STT and Bulbul (V11), Safe Browsing;
  - the hosted Supabase project + "apply" for 0001–0004 + `get_advisors` + the §8.1 DB tests on hosted (B5, B11);
  - a real RBI ingest and a SEBI `--file` ingest (B6), and verifying the SEBI, RBI, brand_domains, safe_browsing, rdap and rule_basis entries;
  - the WhatsApp template (`docs/guardian-templates.md`), scheduler B10, and the two-phone manual test on WhatsApp and Telegram;
  - the UI viewed in a browser (a11y), and native hi/ta review.
- **Deferred by plan:** 2.4 screenshot renders (needs Playwright: propose as a devDependency on Day 6).

**Resume point (after Day 6, uncommitted):** Day 6 is in the working tree, not committed (owner approval first; `eval/dataset/split.json` + `split.lock.json` must be in the first commit, before any tuning). Next:
1. `git status`, `npm run check` (expect 657 unit + 59 DB tests, lint, typecheck, build).
2. Finish the eval once the Gemini daily quota resets (or with a billed key): `GEMINI_MODEL_FALLBACK= GEMINI_EMBED_MODEL=gemini-embedding-2 npm run eval` (cached items return instantly; ~200 items and ~1,000 calls left).
3. Owner: label review (`eval/review/README.md`, ~2 h) then `--apply-review`; confirm the split proportion (U16); decide the delivery-OTP rule question (2 hard FA); calibrate U12 on the tune partition only (or keep `SCRIPT_SIMILARITY=off`); say "apply" for 0001–0006; verify the sources; native hi/ta review; Playwright yes/no.
4. Then Day 7 (polish, privacy page, retention, README, deploy).

**Resume point (after Day 5 + verification):** Day 5 is committed as `f652e38`, and the verification fixes (2 security + 10 review findings, screenshot fixtures, spec invariants) in the commit after it (see `git log`); nothing pushed. Next:
1. `git status`, `npm run check` (expect 490 unit + 35 DB tests, lint, typecheck, build).
2. Owner: submit the template (`docs/guardian-templates.md`); approve applying 0001–0004; pick a scheduler for `/api/guardian/tick` (B10).
3. With real keys: the two-phone manual test (§14 M5) on WhatsApp, then on Telegram. Onboard (add guardian → Accept → policy), then run §13 beats 2–5, and read `alert_sent.latency_ms` (target < 10 s) and `alert_delivered` from the logs.
4. Then Day 6 (script library and eval, M4/M6).

**Resume point (after Day 4; kept for reference):** Day 4 was committed as `301403d`. Live validation still needs real keys:
1. `npm run voice:smoke -- --say "<synthetic sentence with a registration number>" --lang hi --roundtrip` per language → record what Saaras hears for spoken alphanumerics (V11), honestly, as measured.
2. `npm run voice:smoke -- --file <a synthetic 40 s note>` → confirm the Gemini fallback accepts `transcription_config.mode = {type:"verbatim"}`, `custom_vocabulary` and `store:false` (not yet confirmed live), and how it writes spoken digits.
3. A real Telegram voice note end to end with `VOICE_REPLIES=1`, then WhatsApp (MP3 plays as an audio message, not a voice note).
4. Then Day 5 (guardian loop and golden hour); the emergency path already replies first and is where the guardian alert plugs in.

**Day 4 plan (done 2026-11-29; kept for reference):** start from the latest commit on `m0b-implementation`. Plan items 4.x and §A8:
1. Load the `speech-to-text` and `text-to-speech` project skills, and re-read the Sarvam STT/TTS docs before coding (model ids, `api-subscription-key` header, the REST 30 s cap, the Bulbul v4 speaker-name traps).
2. `lib/voice/stt.ts`: Sarvam Saaras REST `POST https://api.sarvam.ai/speech-to-text` (multipart `file`; OGG/Opus accepted directly, so no conversion dependency). Use `saaras:v4` with generic `keyterms` only (SEBI, RBI, UPI, CBI, AnyDesk, OTP), never demo or eval values. For notes over 30 s, or when Sarvam fails, use Gemini audio understanding as the fallback (load `gemini-api-dev` and fetch the audio doc). Fail closed with a typed outcome, like `lib/llm/vision.ts`.
3. Wire audio into `lib/channels/core.ts` (replace `chat.voiceUnavailable`). The transcript is analysed with `origin: "stt"`, so C3 and the confirm question apply exactly as for screenshots. The emergency override must reply before any question (§13 beat 4). Media is already fetched by the adapters, with a 16 MB cap.
4. `lib/voice/tts.ts`: Sarvam Bulbul, behind `VOICE_REPLIES=1`, voicing the verdict title, reason and action in the user's language. Upload it as WhatsApp audio media / Telegram `sendVoice`, and fall back to text on any failure.
5. Env: `SARVAM_API_KEY`, `SARVAM_STT_MODEL`, `SARVAM_TTS_MODEL`, `SARVAM_TTS_SPEAKER`, `VOICE_REPLIES` (no model ids hardcoded). Add them to `.env.example` and `/api/status`.
6. Tests first: 5 voice fixtures (§14 M3), one of them a misread spoken registration number. The confirm question is asked exactly when the verdict depends on the value, and never HARD while unconfirmed. Also test the emergency voice note, STT failure and the fallback path, and TTS failure falling back to text.
7. `npm run check`, a live smoke test on `next start`, then update this log and ask the owner before committing.


## D. Sources consulted for v2 (2026-11-28)

- **Spec:** `spec/SCAM_SECOND_OPINION_SPEC.md` §4.1, §5, §6.3, §6.3a.3–4, §6.5, §7, §8, §8.1, §12–§15.
- **Gemini:**
  - project skill `.claude/skills/gemini-api-dev`;
  - [structured output](https://aistudio.google.com/docs/structured-output.md), [API versions](https://aistudio.google.com/docs/api-versions.md), [May 2026 breaking changes](https://aistudio.google.com/docs/interactions-breaking-changes-may-2026.md), [image understanding](https://aistudio.google.com/docs/image-understanding.md);
  - [pricing](https://aistudio.google.com/docs/pricing), [rate limits](https://aistudio.google.com/docs/rate-limits).
- **Supabase:** [API keys](https://supabase.com/docs/guides/getting-started/api-keys), [migrating to new API keys](https://supabase.com/docs/guides/getting-started/migrating-to-new-api-keys); Supabase MCP `list_projects`.
- **WhatsApp:** [business-scoped user IDs](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids/), [changelog](https://developers.facebook.com/documentation/business-messaging/whatsapp/changelog).
- **RBI:** [Alert List page](https://rbi.org.in/scripts/Bs_viewcontent.aspx?Id=4235), read live with HTTP 200. The spec's `/en/web/rbi/alert-list` URL returns 404.
- **SEBI:** [Recognised Intermediaries](https://www.sebi.gov.in/sebiweb/other/OtherAction.do?doRecognised=yes). Known only from a search snippet; it is not reachable from this network.
- **Sarvam:** project skill `.claude/skills/speech-to-text`; [STT overview](https://docs.sarvam.ai/api/api-guides-tutorials/speech-to-text/overview), [transcribe reference](https://docs.sarvam.ai/api-reference-docs/speech-to-text/transcribe).
- **Next.js:** `node_modules/next/dist/docs/01-app/03-api-reference/04-functions/after.md` (`after()` runs under the route's `maxDuration` and uses `waitUntil` on Vercel).

---

# v1 plan (unchanged; §A above overrides it where they conflict)

# Scam Second Opinion: master implementation plan (v1, 2026-11-28)

> **Resume here in a new chat.** Step 1 of the new session: copy this file into the repo as
> `docs/IMPLEMENTATION_PLAN.md` so it is versioned. After that, read `docs/STATUS.md`,
> `docs/adr/0002-detection-pipeline-and-hosted-supabase.md` and the spec
> `spec/SCAM_SECOND_OPINION_SPEC.md`. The spec is the source of truth. The sections that matter
> most are §6.3a, §6.5, §7, §8, §12 and §13.

## 0. Context

**Goal.** A hackathon-ready, impressive, fully working portfolio project: the best version of
Scam Second Opinion. There is about one week, and the owner said **not** to cut scope because of the
deadline. The aim is the full §13 demo, honestly validated by a §12 eval.

**Owner's decisions so far:**
- hosted Supabase (Mumbai), with no local Docker;
- deploy on Vercel;
- WhatsApp as the main channel, with a Telegram mirror as the demo-day fallback;
- voice through Sarvam (Saaras for speech-to-text, Bulbul for text-to-speech);
- Gemini as the LLM.

**Already done.** All of it is uncommitted on worktree `C:\dev\scam-second-opinion-m0b-implementation`,
branch `m0b-implementation`. See `docs/STATUS.md` for details.
- **Pure pipeline:** `analyze(input, deps)` in `lib/pipeline/index.ts`. It covers normalisation,
  language detection, extraction, claims, checks, provenance caps C1–C11, coverage, contradictions,
  fusion (FLOOR, MODEL_ADJUSTED and FLOOR₀), emergency detection and the OCR confirm-question decision.
- **Checks:**
  - OTP and remote-access requests, sideloaded apps and phone origin;
  - the `@valid` UPI rule, fake government domains and lookalike domains;
  - domain age through RDAP via the IANA bootstrap, and an SSRF-safe redirect resolver;
  - Safe Browsing (needs a key);
  - Gemini tactic analysis with quote verification (needs a key);
  - SEBI and RBI checks, behind the `RegistryStore` interface (currently `EMPTY_REGISTRY_STORE`).
- **Replies and API:** `lib/pipeline/respond.ts` builds the report; i18n in en/hi/ta (hi and ta are
  machine-drafted). The endpoints are `POST /api/check` and `GET /api/status`. The web checker UI is
  `app/Checker.tsx`.
- **Security:** `lib/security/ssrf.ts` and `lib/security/redact.ts`; an in-memory rate limiter.
- **Quality gate:** `npm run check` (typecheck, lint with zero warnings, 146 tests, build) passes.
  The app was smoke-tested live on `next start`.

**Standing rules** (from the owner's CLAUDE.md and project CLAUDE.md):
- Ask before: `git push`, force operations, deleting files or branches, **DB migrations**,
  deploys, and touching prod or CI config. Commit only when the owner asks.
- Never print or hardcode secrets. Keys live only in `.env.local`, which the owner fills in. Don't
  ask for keys in chat.
- Never fabricate evidence, sources, or eval labels. Nothing is "verified" until a person marks it.
  Model output can only raise a verdict.
- Make the smallest change that solves the problem. No unrequested new dependencies: propose each one
  with a reason. Write tests alongside the code, and run `npm run check` before calling a step done.
- Final report for each step: what changed, how it was verified, and what's still uncertain.

## 1. Strategy: what makes this "the best version"

Judges remember three things: a **live demo that works on real phones**, a **clear
differentiator**, and **proof it isn't just an LLM wrapper**. The plan is ordered by those three:

1. **Verified evidence, not vibes.** Show "the registration number is not on SEBI's list" as
   DIRECT proof, from a real registry snapshot with an as-of date. This needs Supabase plus
   SEBI ingest, so it comes first.
2. **Meet elders where they are.** Accept forwarded screenshots and voice notes in Tamil and Hindi,
   and reply by voice. The confirm question is the honesty feature: "I read X from the image, is that
   right?"
3. **Family in the loop.** Send a guardian alert in under 10 s with evidence and a "Call Amma" link,
   with an emergency override for digital-arrest messages. The "I already paid" golden-hour flow
   gives a 1930 tap-to-call and a generated complaint text.
4. **Proof.** `npm run eval` produces a real report, with recall, false alarms per 100 benign
   messages and an ablation (LLM-only vs deterministic vs full vs FLOOR₀). That is the slide that
   wins "technical depth".
5. **Polish.** README with an architecture diagram, the eval table and a GIF; a privacy page; a
   rehearsed backup video.

**Critical-path risks, and what to do now:**
- **Meta WhatsApp approval and template review:** start the setup on Day 0. Telegram is the fallback.
- **SEBI and RBI data formats:** research them on Day 1 (see §3). Fallback: a pinned, manually
  downloaded snapshot, shown honestly in the report.
- **The Gemini response shape is unverified:** run the live test first.

## 2. Day 0: owner actions (about 45 min; these unblock everything)

1. **Approve committing** the current work on `m0b-implementation`. Nothing is pushed.
2. **Fill in `.env.local`** yourself, and never paste values into chat. Add each new variable to
   `.env.example` and the Zod schema in `lib/env.ts`.
   - Gemini: `GEMINI_API_KEY` and `GEMINI_MODEL_FAST` (the project skill suggests `gemini-4-hydrogen`).
   - `SAFE_BROWSING_API_KEY`.
   - `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`, from a new free project in the Mumbai region
     (ap-south-1).
   - `SARVAM_API_KEY`.
   - `TELEGRAM_BOT_TOKEN` (from BotFather) and `TELEGRAM_WEBHOOK_SECRET` (any random string).
   - WhatsApp: `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET` and
     `WHATSAPP_VERIFY_TOKEN`. To get them:
     - at developers.facebook.com, create an app and add the WhatsApp product;
     - use the test number and add both demo phones as recipients;
     - submit a **utility** template `guardian_alert` with placeholders for name, verdict, reason
       and phone.
3. **Verify the sources**, per `docs/STATUS.md` §3: the `@valid` rule PDF, the brand domains, the
   RDAP and Safe Browsing terms. Then run `npm run manifest`.
4. **Find a native speaker** for 30 minutes of hi and ta review (spec §9.1). This can happen later in
   the week.

## 3. Research findings so far (verify each before relying on it)

- **SEBI intermediaries:**
  - The official search is at sebi.gov.in under "Recognised intermediaries", filtered by category
    (Investment Adviser, Research Analyst, and others).
  - BSE handles IA and RA registration (bseindia.com `IA_enlistandpost`).
  - No direct bulk-download URL was confirmed. Day 1 task: inspect the SEBI category page
    (`.../sebiweb/other/OtherAction.do?doRecognisedFpi=yes&intmId=<n>`, which may offer an Excel
    export) and the BSE list.
  - Third-party aggregators exist. **Do not use them as a source**: they are tier-3 and stale.
- **RBI Alert List of unauthorised forex trading platforms:**
  - It is published through RBI press releases and the alert-list page on rbi.org.in. The latest
    update found is from 19 Nov 2025 (seven entities added).
  - The list is explicitly **not exhaustive**. So `RBI_ALERT_LIST_HIT` is HARD, and absence must
    **never** reassure; the code already handles this.
  - Ingest the alert-list page (an HTML table) and record `publisher_as_of`.
- **WhatsApp Cloud API:**
  - The verification GET checks `hub.verify_token` and echoes `hub.challenge`.
  - Each POST carries `X-Hub-Signature-256: sha256=<hex>`, an HMAC-SHA256 of the **raw body**
    keyed with the app secret. Compare it in constant time. Read `await req.text()` **before** any
    JSON parsing.
  - Media arrives as an id: GET `graph.facebook.com/<ver>/<media-id>` returns a short-lived URL,
    which is fetched with the bearer token.
  - Before coding, confirm the Graph API version and the exact media steps on
    developers.facebook.com (the "create webhook endpoint" and media docs).
- **Telegram Bot API:** `setWebhook` with `secret_token`; Telegram then sends the
  `X-Telegram-Bot-Api-Secret-Token` header, which must be checked. Files are fetched through
  `getFile`.
- **Sarvam:** load the project skills `speech-to-text` and `text-to-speech` before writing that
  code. They hold the current model ids, the v4 speaker-name traps and the parameter ranges.
- **Gemini:** load the `gemini-api-dev` skill. For vision, fetch the image-understanding doc. For the
  plain-LLM ablation baseline, use the structured-output doc.

## 4. Build plan (each step: tests first, `npm run check` green, live smoke test, short report)

### Day 1: live Gemini, then hosted Supabase and registries

**1.1 Live Gemini validation.**
- Run one real check and record the redacted raw response as
  `tests/fixtures/gemini-interaction.json`.
- Fix `extractInteractionText` in `lib/llm/gemini.ts` to match the real shape, keeping the
  fail-closed behaviour. Add a test using the fixture.
- Add a fallback provider: a second Gemini model id (`GEMINI_MODEL_FALLBACK`) through
  `generateWithFallback`.

**1.2 Migrations, applied only after the owner approves the SQL.**
- `supabase/migrations/0001_core.sql`, per spec §8:
  - `users`: id, channel, channel_user_hash (a keyed hash, never the raw phone), language,
    created_at;
  - `guardian_links`: elder_id, guardian_id, status invited|active|revoked, invite_code_hash,
    policy jsonb;
  - `cases` and `checks`: case_id, input kind, verdict, evidence jsonb, version manifest, created_at.
    **No raw message text**; store only the redacted excerpt, if anything.
  - `alerts`: case_id, guardian_id, sent_at, delivered_at, acted_at, latency_ms;
  - `processed_messages`: provider and message_id as the primary key, for idempotency;
  - `rate_limits`: a key and window counter, replacing the in-memory limiter.
- `supabase/migrations/0002_evidence_provenance.sql`, per spec §8.1:
  - `registry_snapshots`: id, source_id, status pending_review|active|retired|rejected,
    file_sha256, row_count, publisher_as_of, retrieved_at and extractor_version, with a
    **partial unique index giving one active snapshot per source**;
  - `sebi_intermediaries` (snapshot_id, reg_no, name, category, valid_from/to);
  - `rbi_alert_entities` (snapshot_id, name, website, normalised tokens).
- **RLS** is enabled on every table with no anon policies; only the server uses the service-role
  key. Run `get_advisors` afterwards.
- Rewrite `supabase/config.jsonc` for the hosted project; it must not point at the local stack.
- Use the Supabase MCP (`list_tables`, then `apply_migration`) only after the owner approves.

**1.3 `lib/server/supabase.ts`.** A minimal REST client using `fetch` with the service key,
server-only. Supabase recommends `@supabase/supabase-js`; propose adding it as a dependency and
explain why.

**1.4 `lib/server/registryStore.ts`.**
- `SupabaseRegistryStore` implements `RegistryStore` from `lib/pipeline/checks/registry.ts`
  (`activeSnapshot`, `sebiLookup`, `rbiAlertMatch`), with a short in-process cache.
- Wire it into `lib/server/deps.ts` when Supabase env vars exist; otherwise keep
  `EMPTY_REGISTRY_STORE`.
- Tests use a fake fetch.

**1.5 Ingest: `scripts/ingest-sebi.mjs` and `scripts/ingest-rbi.mjs`**, following the §6.3a.3
lifecycle:
1. Download or read the file, then hash it.
2. Parse and format-validate. A format-invalid file is **rejected** and can never be activated.
3. An empty file, or one that shrank by more than X% versus the active snapshot, becomes
   `pending_review`. The threshold is in `sources.json`.
4. Otherwise insert the rows and atomically switch the active snapshot.

- Unit-test every branch with fixture files.
- Pass `--file <path>` to run from a manually downloaded file. That is the honest fallback.

**Acceptance.** A real unregistered INH number in the stock-tip sample produces
`SEBI_REG_NOT_FOUND` (HARD, DIRECT once the sources are verified), and the UI shows the snapshot
as-of date.

### Day 2: screenshot input (M3, part 1)

**2.1 `lib/llm/vision.ts`.**
- Gemini reads the image and returns the transcribed text plus structured candidates.
- The candidates enter the existing extractor with origin `ocr`. C3 then applies and
  `confirmation: "PENDING"` is set; that already exists.
- The image itself is never stored.
- Limits: at most 4 MB, png/jpeg/webp only, and the magic bytes are checked.

**2.2 API.** `POST /api/check` accepts `multipart/form-data` with `image`.
- Add a confirm endpoint, `POST /api/check/confirm`, taking `{checkToken, confirmed: values[]}`.
  It reruns `analyze` with those values marked `confirmed`.
- The `checkToken` is an HMAC-signed, short-lived token carrying the extracted values, so nothing is
  stored server-side.

**2.3 UI** (`app/Checker.tsx`).
- Add an upload or drop zone.
- Show a confirm card: "I read INH000012345 and <link>. Is that right?" with **Yes**, **No, let me
  type it** and **Skip**.
- Load the `frontend-design` skill and check accessibility.

**2.4 `scripts/render-screenshots.mjs`.** Renders WhatsApp-style PNGs from text fixtures. Use the
Playwright already available in dev; confirm there's no new production dependency. The images are
used for the eval and the demo.

**Acceptance.** For 10 screenshot fixtures:
- a misread-value fixture triggers the confirm question exactly when the verdict depends on the value;
- there is never HARD evidence while a value is unconfirmed (spec M3).

### Day 3: channels (§5, M0 webhook)

**3.1 `lib/channels/core.ts`.**
- `handleIncoming({channel, userHash, kind: text|image|audio, payload, lang})` runs `analyze`, then
  `buildReport`, then renders the reply for the channel.
- It handles commands (§9.3): help, language, guardian invite, "I already paid".
- It handles stay-in-scope replies (§9.4).

**3.2 `app/api/whatsapp/route.ts`.**
- GET verify.
- POST:
  1. read the raw body and check the HMAC with `crypto.timingSafeEqual`;
  2. parse it with Zod;
  3. check idempotency with an insert into `processed_messages` (on conflict, ack and stop);
  4. send "Checking… 🔍" right away;
  5. do the work after the response (Next `after()`; confirm it in `node_modules/next/dist/docs`);
  6. reply with interactive buttons (Tell me more / Alert my family / I already paid).
- Media: fetch the media id, then the URL, then the bytes, with a size cap.

**3.3 `app/api/telegram/route.ts`.** The same core, the secret-token header check and inline
keyboard buttons. `scripts/telegram-set-webhook.mjs` registers the webhook.

**3.4 Logging.** Structured, content-free events: `check_received`, `verdict`, `alert_sent` and
`alert_acted` (spec §14).

**Tests.** Signature valid, invalid and missing; idempotent replays; payloads that fail the Zod
schema; button callbacks.

### Day 4: voice through Sarvam (M3, part 2)

- **`lib/voice/stt.ts` (Saaras).** Supports hi, ta, en and code-mixed audio. Transcripts get origin
  `stt`, so C3 applies. WhatsApp voice notes are OGG/Opus; check what Sarvam accepts and convert
  only if needed (propose any dependency).
- **`lib/voice/tts.ts` (Bulbul).** Generates the verdict title, reason and action in the user's
  language. It sits behind the `VOICE_REPLIES=1` flag, uploads as WhatsApp audio media, and falls
  back to text on failure.
- **Emergency override.** When `emergency` is set (digital arrest, remote access, secrecy), the
  guardian alert goes out **before** any confirm question, as spec §13 beat 4 requires.

**Acceptance.** 5 voice fixtures pass (§14 M3).

### Day 5: guardian loop and golden hour (§7, M5)

- **Onboarding** (§7.1, at most 4 steps). The elder sends "add guardian" and gets an invite link or
  code. The guardian opens it on WhatsApp or Telegram and accepts. The elder confirms the policy:
  alert on SCAM and LIKELY_SCAM, and always on emergencies.
- **Alerts** (§7.2):
  - the template carries the verdict, one reason, the time and a "Call Amma" `tel:` link;
  - unacknowledged alerts are re-sent after N minutes;
  - `alerts.latency_ms` is logged and shown on screen in the demo.
- **Elder-side wording** (§7.3) is calm and has no blame.
- **"I already paid"** (§7.5):
  - an immediate 1930 tap-to-call and a cybercrime.gov.in pointer;
  - a generated complaint text from the case (amount, UPI id, time and links), with redaction applied;
  - an alert to the guardian.
- **Callback verification** (§7.4, P1): build it if Day 5 has room, with the independence check.

**Acceptance.** A two-phone manual test passes, and the alert latency is logged (target under 10 s).

### Day 6: script library and eval (M4, M6)

**6.1 Script library (M4).**
- Seed `data/scripts/*.jsonl` with 120 or more scripts. Each carries `source_url`, `source_tier` and
  `paraphrased`, and comes from public advisories (CERT-In, RBI, SEBI, I4C, PIB fact-checks, bank
  advisories).
- Embed them with `gemini-embedding-001` (text). Store them in Supabase pgvector with a
  `match_scripts` RPC; that needs a migration, which needs owner approval.
- `SCRIPT_MATCH` evidence is capped by C9.

**6.2 Eval dataset** (§12.1), in `eval/dataset/*.jsonl`. Every item has `source_group` and
`label_provenance`.
- **Scam items:** from public advisories, labelled `source_attested`.
- **Benign look-alikes and adversarial items:** hand-written, labelled `human:owner`. **The owner
  must confirm these labels; the system never labels.**
- **Screenshots:** renders from 2.4.
- Commit `eval/dataset/split.json` **before** any tuning.

**6.3 `npm run eval`** (`scripts/eval.mjs`, or tsx if it's already present; check first).
- Leakage pre-checks (§12.1a) run first and fail hard.
- Then the metrics (§12.2):
  - recall, strict recall, false alarms per 100 and hard false alarms;
  - novel-script safety and injection robustness;
  - latency p50 and p95;
  - the ablation (a) LLM-only, (b) plus deterministic checks, (c) plus script similarity, (d) full,
    (d′) FLOOR₀;
  - the provenance metrics and the calibration table.
- It uses its own LLM-cache namespace. The output is `eval/report.md`.
- Report actual numbers honestly even if they miss the targets (§12.3).

### Day 7: polish and demo hardening (M8)

- **README:** the pitch, an architecture diagram (Mermaid), the eval table, a demo GIF, a
  "how we decide" explainer and honest limitations.
- **Privacy page** `app/privacy/page.tsx` (DPDP-aligned, §11). A retention job deletes `checks`
  older than N days.
- **Deploy to Vercel**, only after the owner's go-ahead. Set the env vars in Vercel, point the
  WhatsApp and Telegram webhooks at the production URL, and run the §13 script on real phones.
- **Demo safety:**
  - pre-warm caches for the demo inputs, which are excluded from the eval `test` split;
  - record a backup video;
  - keep the Telegram mirror and web `/check` ready;
  - rehearse the confirm-question tap (beat 2).
- **Optional, if time remains:** M7 items, namely case threads and baseline deviation (§6.6),
  community indicators and a guardian dashboard.

## 5. Things to watch at every step

- **Secrets:** grep the diff for keys before any commit.
- **No raw message text** in logs or the DB.
- **i18n:** every new user-facing string goes in en, hi and ta, and the i18n completeness test enforces it.
- **Data files:** after any data edit, run `npm run manifest` (a test enforces this).
- **Next.js 16:** read `node_modules/next/dist/docs/` before using new APIs (`after()`, route
  config, multipart).
- **Vercel:** the request body limit is 4.5 MB, so cap images at 4 MB. The default timeout is 300 s.

## 6. Verification

- **Every step:** `npm run check` passes, plus a live smoke test on `next start`.
- **Channels:** a two-phone manual test on WhatsApp, then on Telegram.
- **Database:** RLS checked with `get_advisors`, plus the §8.1 DB tests on a Supabase branch or a
  test schema, with the owner's approval.
- **End to end:** the full §13 script on real phones before Day 7 ends, then `npm run eval`
  producing `eval/report.md`.

## 7. Sources consulted

- **SEBI:** [intermediary search](https://www.sebi.gov.in/hindi/department/market-intermediaries-regulation-and-supervision-department-14/search-intm.html), [intermediary portal](https://siportal.sebi.gov.in/intermediary/index.html), [BSE IA and RA enlistment](https://bseindia.com/static/iara/IA_enlistandpost.aspx).
- **RBI:** [Alert List update, 19 Nov 2025](https://www.rbi.org.in/scripts/BS_PressReleaseDisplay.aspx?prid=61646), [Alert List page](https://rbi.org.in/scripts/Bs_viewcontent.aspx?Id=4235).
- **WhatsApp:** [Meta webhook endpoint docs](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint), [signature verification notes](https://hookdeck.com/webhooks/whatsapp/verify).
- **Already in the repo:** the SEBI `@valid` circular, linked in `data/rules/rule_basis.json`.
