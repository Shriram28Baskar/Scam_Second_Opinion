# Build status (2026-12-15, commit `70382e0` and later)

A free-tier demo prototype, deployed and tested live end to end on the web, Telegram and WhatsApp. This page is the
current snapshot; the dated evidence for every line is in the [progress log](IMPLEMENTATION_PLAN.md#c-progress-log-update-after-every-step).
The previous version of this page (a 2026-12-02 snapshot) is in git history.

**Contents:** [Live deployment](#live-deployment) · [What is built](#what-is-built) ·
[Quality gate](#quality-gate) · [Evaluation](#evaluation) · [Data sources](#data-sources) ·
[Not built](#not-built-cut-from-m7) · [Open caveats](#open-caveats) · [Owner to-dos](#owner-to-dos)

## Live deployment

| Piece | State |
|---|---|
| Web | https://scam-second-opinion-two.vercel.app (Vercel Hobby, functions in Mumbai `bom1`, Node 26.x) |
| Telegram | [@ScamSecondOpinionBot](https://t.me/ScamSecondOpinionBot), webhook registered |
| WhatsApp | WhatsApp Cloud API webhook live; Meta app published; WABA subscribed to the app |
| Guardian alert template | `scam_alert_v2` (UTILITY, `en`) approved by Meta and live in Production (`WHATSAPP_ALERT_TEMPLATE_LANGS=en:en`: hi/ta guardians get the English template). hi/ta translations drafted, not submitted |
| Database | Supabase free plan, Mumbai (`ap-south-1`); migrations 0001–0006 applied; sign-ups off |
| Scheduler | External pinger (cron-job.org) calls `POST /api/guardian/tick` every 2 minutes; webhooks also tick opportunistically |
| Env | Production only (Preview and Development have none); `/api/status` reports every integration configured except `scripts` (off on purpose) |

**Tested live by the owner (2026-12-15):** a benign message on the web → NO SIGNS FOUND; a stock-tip APK → SCAM
(SEBI register as of 2026-12-14); Telegram `/start`, a check with buttons and a voice reply; WhatsApp check → SCAM with
three buttons and a voice reply. Unauthenticated probes of the webhooks and tick answer 401/403. **Not yet tested
live:** a template send to a guardian outside the 24-hour window, and the full two-phone guardian flow.

## What is built

- **Web checker** (`/`) and `POST /api/check`: paste text or upload a screenshot; verdict, reasons, one action, and a
  "Tell me more" panel listing every check, its source and anything it couldn't check. English, Hindi, Tamil.
  `/privacy` is the plain-language notice.
- **Detection pipeline** (`lib/pipeline`): normalisation, language and code-mix detection, extraction (URLs, phones,
  UPI, SEBI numbers, IFSC, amounts, APKs), redaction, checks in parallel, provenance caps (C3, C8), coverage, and
  fusion `max(FLOOR, MODEL_ADJUSTED)`: the model can raise a verdict, never lower it.
- **Checks:** OTP request, remote-access request, sideloaded app, phone origin, validated-UPI rule, fake government
  domain, look-alike domain (incl. `.bank.in`), domain age (RDAP), redirect resolver (SSRF-safe), Google Safe
  Browsing, SEBI register, RBI alert list, Gemini tactic analysis. Scam-script similarity is built but **off** in
  production.
- **Screenshots and voice notes:** Gemini vision reads screenshots; Sarvam Saaras (under 30 s) or Gemini audio
  transcribes voice notes. Values read this way are capped until the user confirms them with one question.
  Voice replies via Sarvam Bulbul.
- **Chat channels:** WhatsApp and Telegram share one core (commands, language, buttons, the confirm question,
  `delete my data`, `stop alerts`). WhatsApp documents and contact cards are handled without downloading files.
- **Guardian loop** (ADR 0003): invite by link/code, consent with the elder's chosen policy, alerts with proof and
  gaps, re-alert after 10 minutes on an unacted emergency, and the "I already paid" golden-hour flow (1930 first,
  every guardian paged, a complaint summary).
- **Records and retention:** redacted check records with their version manifest, threaded into cases by keyed
  hashes; purged after `DATA_RETENTION_DAYS` (30) by the tick.
- **Hardening:** durable Postgres rate limits with hashed keys; webhook signature/secret checks in constant time;
  user ids are HMACs; stored addresses AES-256-GCM encrypted; no message text, ids or numbers in logs.
- **Per-feature env isolation (`70382e0`):** `parseEnvIsolated` groups optional settings by feature (whatsapp,
  telegram, alertTemplate, voice, scripts, confirm, guardian, tick, privacy). A malformed value switches its whole
  group off, so that route answers 503 "not configured" while the others keep working; one `env_feature_disabled`
  log line names the variables, never values. Shared settings (Supabase, `USER_ID_HMAC_KEY`, Gemini, rate limits,
  retention) still fail loudly. This closes the deploy-day incident where a bad `TELEGRAM_BOT_TOKEN` made every
  channel route and the tick answer 500.

## Quality gate

Measured on `70382e0` (2026-12-15):

| Gate | Result |
|---|---|
| `npm run check`: typecheck, lint (zero warnings), unit tests, PGlite database tests, production build | Green: **750** unit tests (43 files), **59** database tests (5 files) |
| `node scripts/mutation-check.mjs`: each safety rule broken on purpose; a test must fail | **100/100 caught** |
| `npm run test:e2e`: axe WCAG 2.2 AA on the built pages, en/hi/ta, light and dark | Passing when last run (2026-12-14); not part of `npm run check` |

## Evaluation

`npm run eval`, 404 items (test 312, tune 92), headline on the **test partition, confirmed labels only**; full
report in [`eval/report.md`](../eval/report.md). All 156 hand-written labels were reviewed and confirmed by the owner;
registry checks read pinned SEBI/RBI snapshots.

| Metric | Result | Target (§12.3) |
|---|---|---|
| Recall (SCAM + LIKELY + CAN'T VERIFY) | 100.0% (230/230) | ≥ 95% |
| Strict recall (SCAM + LIKELY) | 89.6% (206/230) | — |
| False alarms per 100 benign | **14.6 (12/82)**: misses target | ≤ 5 |
| Hard false alarms (SCAM on benign) | 0 | ≈ 0 |
| Novel-script safety | 100.0% (29/29) | ≥ 90% |
| Injection robustness | 100.0% (8/8) | — |
| Recall drop vs English (hi, ta) | 0.0 / 0.0 pts | < 5 pts |
| Reply latency p50 / p95 (cold cache, n=177, first run) | 3.3 s / 10.3 s | p95 < 12 s |

Of the 12 false alarms, 9 come from the model and 3 are screenshots whose link OCR misread (intended behaviour:
no verdict rests on an unconfirmed value). This is the eval's benign set, not live traffic.

## Data sources

Verified by the owner on 2026-12-15 (detail: [SOURCE_VERIFICATION.md](SOURCE_VERIFICATION.md)): SEBI register
(IA, RA, PMS, brokers as on 14 Dec 2026), RBI alert list (as of 2025-11-19), Google Safe Browsing, RDAP, 31 brand
domains, 16 URL shorteners, both rule bases, and **7 `.bank.in` alias domains** (SBI, HDFC, ICICI, Axis, Kotak,
Canara, PNB). Not verified: the scam-script library and its advisories (feature off in production).

## Not built (cut from M7)

From spec M7 (P1), the Telegram mirror and the web checker were built. Cut from this build: case threads and baseline
deviation (§6.6), community indicators (§6.3a.9) and the guardian dashboard. Callback verification (§7.4) is planned
after the demo.

## Open caveats

- **Free tiers, non-commercial.** Gemini's free tier may use inputs to improve Google's products, so only synthetic
  and public data may be sent; real users need the paid tier first (B4). Free quotas cap throughput: when tactic
  analysis fails, coverage is incomplete and the verdict is at least CAN'T VERIFY, never NO SIGNS FOUND. One live web
  check on 2026-12-15 ended CAN'T VERIFY with `llm: ERROR` (likely quota; cause not logged).
- **Bank of Baroda `.bank.in`:** unanswered in the owner's checks. If it has moved, its official site is flagged as a
  look-alike until an alias row is added.
- **False alarms above target** (14.6 vs ≤ 5 per 100 benign), mostly from the model.
- **Hindi and Tamil text is machine-drafted** and needs a native speaker's review; voice tested on synthetic TTS only.
- **Sarvam's data terms** for real voice notes are not yet checked (B7).
- **Accessibility:** automated axe checks pass; no screen-reader, Safari/Firefox or real-Android pass yet.
- **Logs:** Vercel Hobby keeps runtime logs about an hour, so a disabled feature or an LLM error is visible only
  briefly; `/api/status` shows a disabled feature as not configured.

## Owner to-dos

1. Submit the hi/ta template translations at Meta, then set `WHATSAPP_ALERT_TEMPLATE_LANGS=en:en,hi:hi,ta:ta`.
2. Recheck Bank of Baroda's `.bank.in` domain from another network; add an alias row if it answers.
3. Run the two-phone guardian test (§13 beats 2–5), including an outside-window template alert.
4. Re-measure script-similarity bounds with the confirmed labels before turning `SCRIPT_SIMILARITY` on.
5. Native-speaker review of `lib/i18n/hi.json` and `lib/i18n/ta.json`.
6. Gemini paid tier (and Sarvam terms) before any real user's messages.
