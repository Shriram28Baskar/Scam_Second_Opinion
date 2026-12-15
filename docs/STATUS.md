# Build status (2026-12-02, Days 1–5 verified live where keys allow; gaps G1–G4 closed)

> **2026-12-15: deployed.** Production (Vercel Hobby, functions in Mumbai `bom1`):
> https://scam-second-opinion-two.vercel.app. Web UI, Telegram and WhatsApp were tested live end to end, and the
> guardian tick runs every 2 minutes from an external pinger. WhatsApp template `scam_alert_v2` (`en`, Utility)
> is approved and live in Production, so English guardian alerts also reach guardians outside the 24-hour window
> (`WHATSAPP_ALERT_TEMPLATE_LANGS=en:en`; hi/ta guardians get the English template). Parked: hi/ta template
> translations (not submitted at Meta). Details: `docs/IMPLEMENTATION_PLAN.md` log,
> 2026-12-15. The sections below are the 2026-12-02 snapshot and are partly out of date.

## What works now

- **Web checker** at `/`: paste a message, link or number and get a verdict,
  reasons, one action and a "Tell me more" panel listing every check, its
  source and anything it couldn't check. The replies come in en/hi/ta.
- **API**: `POST /api/check` `{ text, language? }` and `GET /api/status`
  (which integrations are configured, as booleans only).
- **Pipeline** (`lib/pipeline`): normalisation, en/hi/ta and code-mix
  detection, regex extraction (URLs, phones, UPI, SEBI numbers, amounts,
  APKs), claim establishment, the check suite, provenance caps, coverage,
  contradictions, fusion (FLOOR / MODEL_ADJUSTED / FLOOR₀), emergency
  detection and the OCR confirm-question decision.
- **Checks**:

  | Check | Status |
  |---|---|
  | `otp_request` | ✅ live |
  | `remote_access_request` | ✅ live |
  | `sideload_app` | ✅ live |
  | `phone_origin` | ✅ live |
  | `upi_valid_rule` | ✅ live; capped until the rule basis is verified |
  | `fake_gov_domain` | ✅ live; capped until the rule basis is verified |
  | `lookalike_domain` | ✅ live; capped until the rows are verified |
  | `domain_age` (RDAP via the IANA bootstrap) | ✅ live; capped until the source is verified |
  | `redirect_resolver` (SSRF-safe) | ✅ live |
  | `safe_browsing` | needs a key |
  | `tactic_analysis` (Gemini) | needs a key and a model id |
  | `sebi_register` / `rbi_alert_list` | need Supabase plus ingest |

- **Screenshots**: `POST /api/check` also takes `multipart/form-data` with `image`
  (PNG/JPEG/WebP, max 4 MB, magic bytes checked). Gemini vision transcribes it, the text
  goes through the same extractors with origin `ocr`, and when the verdict depends on a
  value read from the image the reply carries one confirm question. The answer goes to
  `POST /api/check/confirm` (Yes / No + typed value / Skip). Needs `GEMINI_API_KEY`, plus
  `CHECK_TOKEN_KEY` and `OCR_CONFIRM_TIMEOUT_SECONDS` for the question.
- **Registries**: `SupabaseRegistryStore` plus `npm run ingest` (RBI `--fetch`, SEBI
  `--file`). Migrations `supabase/migrations/0001_core.sql` and `0002_evidence_provenance.sql`
  are written and tested on PGlite (Postgres 17), but are **not applied** anywhere.
- **Chat channels**: `/api/whatsapp/webhook` (GET handshake, signed POST) and
  `/api/telegram/webhook` (secret header) share one core: commands in en/hi/ta, the
  stay-in-scope reply, verdicts with [Tell me more] [I already paid], and the screenshot
  confirm question as buttons. Enabled by `USER_ID_HMAC_KEY` plus each channel's tokens.
- **Voice notes** (Day 4): WhatsApp/Telegram voice notes are transcribed (Sarvam Saaras under
  30 s; Gemini audio for longer notes or when Sarvam fails) and checked like a screenshot: words
  heard are origin `stt`, capped until confirmed, with the same one confirm question. Emergencies
  reply first, never behind a question. Optional voice replies (Sarvam Bulbul, MP3) with
  `VOICE_REPLIES=1` (answers to voice notes) or `all` (every verdict); the text is always sent
  first. Needs `SARVAM_API_KEY` + `SARVAM_STT_MODEL` and/or `GEMINI_API_KEY` + `GEMINI_MODEL_STT`;
  voice replies also need `SARVAM_TTS_MODEL` + `SARVAM_TTS_SPEAKER`. Try it with
  `npm run voice:smoke`. **Not yet validated with real keys.**
- **Guardian loop** (Day 5, `lib/guardian/*`, ADR 0003). The elder sends "add guardian" and forwards
  the link or code. The guardian taps Accept on WhatsApp or Telegram, and the elder picks when they're
  told (Always / Ask me first / Only emergencies; emergency override ON by default; consent stored with
  the text version). Verdicts get [Tell <guardian>] [What should I do?] [I already paid].
  - **Alerts** carry Proof (DIRECT HARD only), Warning signs, Couldn't check and Conflicting signals,
    never the raw message unless the elder allowed it. They are free-form inside the guardian's 24-hour
    window and the approved template outside it.
  - **Tracking:** `sent_at`, `delivered_at` (from WhatsApp statuses), `acted_at` ([I'll handle it]) and
    `latency_ms`. An unacted emergency is re-alerted after 10 min to the second guardian too.
  - **Emergencies** alert immediately, with no question first.
  - **"I already paid"** gives 1930 first and pages every guardian, then asks skippable questions and
    produces a complaint summary for cybercrime.gov.in and a bank script. It never keeps a PIN or OTP.
  - **Needs** `USER_ID_HMAC_KEY` + `ADDRESS_ENC_KEY`. It's durable only with Supabase + migration 0004
    (not applied). Templates also need Meta approval (`docs/guardian-templates.md`).
  - **Not yet tested on real phones.**
- **Stored records (G2, migration 0005, NOT applied)**: every chat and web verdict can be stored redacted
  (text, evidence quotes and LLM quotes all through `redact()`) with its VersionManifest and registry
  snapshot links, threaded into cases by keyed-hash entity keys; alerts carry `case_id`; `purge_expired`
  runs from the tick endpoint at most hourly (`DATA_RETENTION_DAYS`, default 30). Plain checkers keep only
  an HMAC key and an explicitly chosen language, and the row is purged once nothing of theirs remains.
- **Durable rate limiting (G1)** on `rate_limit_hit` with hashed keys; 800 ms timeout, then per-instance.
- **WhatsApp documents and contact cards (G3)**: never downloaded; `.apk` names fire the sideload rule
  (any script); other files keep coverage incomplete and say so; contact cards check their numbers only.
- **Re-alerts in each guardian's own language (G4).**
- **Web UI: "Signpainter's Board" redesign** (PRODUCT.md, DESIGN.md, `.impeccable/`): a yellow enamel
  board, the hero lettered in English, Hindi and Tamil, the checker as a white panel, each verdict
  painted in its own enamel, and the emergency banner under a SCAM sign. Light only on purpose (the
  yellow board is the identity). Anek Sign/Text self-hosted in `public/fonts/` (SIL OFL); the
  Devanagari and Tamil cuts are verified to load in a production build. WCAG 2.2 AA basics were
  measured before the redesign (contrast, non-text contrast, language of parts, focus to the verdict,
  status announcements); no screen-reader pass yet, and no Safari/Firefox or real-Android check of the
  new page.
- **Quality gate**: `npm run check` (typecheck, lint with zero warnings, 544 unit tests, 51 database
  tests on PGlite, production build) passes. `node scripts/mutation-check.mjs` breaks each safety rule
  on purpose and expects tests to fail: **37/37 caught** (2026-12-02).

## Owner checklist (≈ 20 minutes, unlocks the strongest demo)

1. **Gemini.** Create a key at aistudio.google.com/apikey. In `.env.local`,
   set `GEMINI_API_KEY` and `GEMINI_MODEL_FAST`. Pick the model from the
   live model list; the project skill suggests `gemini-4-hydrogen`. Then
   run one real check and confirm `tactic_analysis` shows "nothing found"
   or "found something", not "couldn't run". The response parser was
   written from the docs without a live response, so this is the first
   real test of it.
2. **Safe Browsing.** Get a Google Cloud API key with the Safe Browsing API
   enabled → `SAFE_BROWSING_API_KEY`.
3. **Verify sources** (a person must do this; I did not mark anything
   verified):
   - **Why this matters now:** until `brand_domains`, `safe_browsing` and
     `rbi_alert_list` are verified, no message containing a link can ever be
     NO_SIGNS_FOUND (their results are untrusted, cap C8, so coverage stays
     incomplete). That's correct per spec, but it will dominate the false-alarm rate
     on benign messages with links in the Day 6 eval.
   - `data/rules/rule_basis.json` → `upi_valid_rule`: read the SEBI circular
     PDF linked there. If it matches, set `verification_status: "verified"`,
     `verified_by` and `verified_at`.
   - `data/registries/brand_domains.json`: confirm each official domain and
     set `verified_at`, then mark the `brand_domains` entry in
     `sources.json` as verified.
   - `sources.json` → `rdap` and `safe_browsing`: confirm the terms and the
     endpoints.
   - Run `npm run manifest` after any data edit; a test enforces this.
4. **Hosted Supabase.** Create a free project in the Mumbai region and put
   `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in `.env.local`. Never
   paste keys into chat. Migrations will be applied only with your
   go-ahead.
5. **Native review** of `lib/i18n/hi.json` and `lib/i18n/ta.json`
   (machine-drafted).

## Next build steps (proposed order)

1. Supabase schema plus a `RegistryStore` implementation. Then the SEBI and
   RBI ingest scripts, following the §6.3a.3 snapshot lifecycle.
2. Screenshot input through Gemini vision, with the confirm-question UI.
   The pipeline side (C3, `pendingConfirmation`) is already in place.
3. WhatsApp webhook (§5): signature check, idempotency, buttons, and the
   guardian loop with the golden-hour flow.
4. Eval harness (§12) and README with an architecture diagram and the eval
   table.

## Not done or not verified

- Live and working (2026-12-02): Gemini text (`system_instruction`, `store:false` confirmed; fixture
  `tests/fixtures/gemini-interaction.json`), Gemini vision + confirm flow, Sarvam STT/Bulbul TTS (V11:
  "SEBI" misheard; hi/ta registration numbers spelled out in native script, G8 proposed), the Gemini STT
  fallback, Safe Browsing. Not yet live: Supabase (blocked on go-ahead and region), WhatsApp/Telegram
  webhooks (need a public URL), the alert template (not submitted).
- Hosted Supabase project is in ap-southeast-2, not ap-south-1 (Mumbai) as planned: owner decision.
- G5 callback verification (§7.4) not built: needs U15 `CALLBACK_TIMEOUT_SECONDS` and a sourced
  `family_new_number.json` keyword list. G6 (`supabase/config.jsonc` for hosted) waits on the project decision.
- A SEBI registration number (typed, read or heard) can't give SCAM until the SEBI entry in
  `data/registries/sources.json` is verified by a person (cap C8), so the §13 beat-2 SEBI proof
  also waits on that.
- Everything is committed on `m0b-implementation` (Days 1–5, G1–G4, the web redesign). Nothing is
  pushed. Native-speaker review is still needed for the Hindi and Tamil hero lines and the Tamil
  sample message on the page.
- Guardian loop: no real two-phone test yet, the template isn't submitted, and no re-alert scheduler is
  configured (the webhooks run due re-alerts opportunistically). Callback verification (§7.4, P1) is
  not built.
