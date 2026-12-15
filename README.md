# Scam Second Opinion

**A WhatsApp-first scam checker for Indian families.** A parent forwards a suspicious message, screenshot, link or voice
note and gets a plain verdict in English, Hindi or Tamil within seconds, backed by evidence the bot can show: SEBI's
register, RBI's alert list, a website's age, Google Safe Browsing, sideloaded APKs and known scam tactics. If it looks
dangerous, a family member they chose is alerted. If money is already gone, the bot starts the golden hour: call 1930,
a ready-to-file complaint, and every guardian paged.

> One-sentence demo: *Amma forwarded a fake SEBI stock-tips group in Tamil, the bot proved the registration number
> wasn't on SEBI's list, and her daughter got an alert seconds later.*

## Live demo

| | |
|---|---|
| **Web checker** | https://scam-second-opinion-two.vercel.app |
| **Telegram** | [@ScamSecondOpinionBot](https://t.me/ScamSecondOpinionBot) |
| **WhatsApp** | WhatsApp Cloud API bot, live; guardian alert template `scam_alert_v2` (`en`) approved and live (hi/ta translations not yet submitted) |
| **Hosting** | Vercel Hobby, functions in Mumbai (`bom1`); Supabase free plan in Mumbai (`ap-south-1`) |
| **Current state** | [docs/STATUS.md](docs/STATUS.md) |

> [!WARNING]
> **A free-tier, non-commercial demo prototype.** It runs on free tiers only (Gemini API, Vercel Hobby, Supabase free
> plan, Google Safe Browsing's non-commercial terms) and has been tested only with synthetic and public data. Google
> may use what is sent to the Gemini free tier to improve its products, so **do not send real private messages,
> OTPs, account numbers or anyone else's data**. Free quotas run out; when they do, replies say what couldn't be
> checked. Real public traffic would need paid tiers first (see [Limitations](#limitations)).

**Contents:** [How we decide](#how-we-decide) · [Architecture](#architecture) · [Project structure](#project-structure) ·
[Evaluation](#evaluation) · [Running it](#running-it) · [Testing](#testing) · [Security and privacy](#security-and-privacy) ·
[Limitations](#limitations) · [Documentation](#documentation)

---

## How we decide

The bot says **"this is a scam" only when a hard, checkable fact proves it**, and it never says "safe".

| Verdict | When |
|---|---|
| **SCAM** | At least one *hard* fact that isn't an AI guess: it asks for your OTP, a "SEBI-registered" number isn't on SEBI's list, a link is on Google's malware list… |
| **LIKELY SCAM** | Several strong warning signs add up |
| **CAN'T VERIFY** | Something looks wrong, or a check couldn't finish (we say which one) |
| **NO SIGNS FOUND** | Every check ran and found nothing. Not "safe": just nothing found |

The rules behind that (spec §6.3a, §6.5):

- **The AI can raise the alarm but never lower it.** The verdict is `max(FLOOR, MODEL_ADJUSTED)`. FLOOR comes only from
  non-model evidence and coverage; the model's reading of tactics can only push the verdict up.
- **AI evidence is never "hard".** Only a deterministic rule or an official source can prove a scam.
- **Every gap is named.** A check that failed or timed out makes coverage incomplete, and the reply says what we
  couldn't check. That's why the bot can't say "no warning signs" unless every check ran.
- **Unverified sources can't prove anything** (rule C8). A source counts only after a person verified it
  ([docs/SOURCE_VERIFICATION.md](docs/SOURCE_VERIFICATION.md)).
- **Values read from a screenshot or voice note aren't trusted until you confirm them.** When the verdict depends on one
  (a registration number, a link), the bot asks one question: "I read INH000012345. Is that right?"
- **Emergencies come first.** Secrecy ("don't tell your family"), a "digital arrest" video call or a screen-sharing app
  triggers the emergency line and, if the family agreed, an immediate alert, before any question.

## Architecture

```mermaid
flowchart LR
  subgraph Channels
    WA[WhatsApp webhook] --> Core
    TG[Telegram webhook] --> Core
    WEB["Web checker (/)"] --> API["/api/check"]
  end
  Core[Chat core: commands, language, confirm question] --> P
  API --> P
  subgraph P[Detection pipeline]
    N[Normalise + detect language] --> X[Extract: URLs, phones, UPI, SEBI numbers, IFSC, amounts]
    X --> R[Redact OTPs, cards, Aadhaar, PAN, accounts]
    R --> C{Checks in parallel}
    C --> D1[Deterministic rules]
    C --> D2[SEBI / RBI snapshots]
    C --> D3[RDAP, redirects, Safe Browsing]
    C --> D4[Gemini tactic analysis]
    D1 & D2 & D3 & D4 --> F[Provenance caps, coverage, fusion]
  end
  F --> V[Verdict + reasons + one action]
  V --> G[Guardian loop: consent, alerts, re-alerts, golden hour]
  V --> DB[(Supabase: masked check records, 30-day retention)]
  IMG[Screenshot] -.Gemini vision.-> X
  VOICE[Voice note] -.Sarvam STT / Gemini.-> X
  V -.Sarvam TTS.-> VOICE_REPLY[Voice reply]
```

- **Next.js 16 (App Router)** on Vercel: the web page, `/api/check`, the two webhooks and `/api/guardian/tick`.
- **Supabase Postgres**: registry snapshots with provenance (§8.1), masked check records, chat sessions, guardian circles
  and alerts. Every table is service-role only (anon/authenticated revoked), tested on PGlite.
- **Gemini** (Interactions API, `store:false`): tactic analysis, screenshot reading, long voice notes. **Sarvam**:
  speech-to-text under 30 s and voice replies.
- Where each part lives: see [Project structure](#project-structure).

## Project structure

```text
app/                     Next.js App Router
  page.tsx, Checker.tsx  the web checker (/)
  privacy/               the plain-language privacy notice (/privacy)
  api/check/             POST /api/check (text or screenshot) and /api/check/confirm
  api/whatsapp/webhook/  WhatsApp Cloud API webhook (GET handshake, signed POST)
  api/telegram/webhook/  Telegram webhook (secret header)
  api/guardian/tick/     re-alerts and retention, called by an external pinger
  api/status/            which integrations are configured (booleans only)
lib/
  pipeline/              normalise → extract → redact → checks → provenance caps → fusion → reply
  channels/              WhatsApp and Telegram clients and the shared chat core
  guardian/              consent, alert policy, alerts, re-alerts, "I already paid"
  registry/              SEBI and RBI ingest (snapshot lifecycle, spec §6.3a.3)
  voice/                 Sarvam STT/TTS and the Gemini audio fallback
  llm/                   Gemini providers (text, vision, embeddings), primary + fallback model
  scripts/               scam-script library and similarity matcher (off in production)
  eval/                  the evaluation harness (spec §12)
  security/              redaction, SSRF-safe fetching, confirm tokens, capped reads
  server/                wiring: deps from env, handlers, rate limits, records, retention
  i18n/                  en / hi / ta strings
  env.ts                 env validation, incl. per-feature isolation (parseEnvIsolated)
data/                    curated, hash-pinned data: registries, brand domains, rules, keywords, scripts, sources
eval/                    dataset (404 items), frozen split, pinned registry snapshots, review sheet, report.md
supabase/migrations/     0001–0006: core, evidence provenance, chat sessions, guardian, check records, scripts
scripts/                 ingest, eval, mutation check, manifest, Telegram webhook setup, voice smoke test
tests/                   unit tests (Vitest), db/ (PGlite), e2e/ (Playwright + axe)
spec/                    the product and engineering spec (source of truth)
docs/                    status, plan and progress log, source verification, templates, ADRs, proposals
```

## Evaluation

`npm run eval` runs the 404-item dataset (`eval/dataset`: text, screenshots and synthetic voice notes) with leakage
checks (§12.1a), an ablation and every §12.2 metric, and writes [`eval/report.md`](eval/report.md). The split is frozen
(`split.json` + `split.lock.json`) and any tuning looks at the `tune` partition only.

> **Complete run, all labels confirmed (2026-12-15).** All 404 items ran. Headline numbers use the **test partition,
> confirmed labels only**: 312 items (230 scams, 82 benign). The owner reviewed all 156 hand-written benign and
> adversarial labels and confirmed every one. Sources and rule bases are verified (2026-12-15). Since 2026-12-15 the
> registry checks read **pinned SEBI and RBI snapshots** (`eval/registry/`, a read-only export of the hosted active
> snapshots made by `npm run eval:pin-registry`; ids in `eval/report.md`), so they no longer fail on an empty store.

| Metric (test, confirmed labels) | Full system | Target (§12.3) |
|---|---|---|
| Recall on scams (SCAM + LIKELY + CAN'T VERIFY) | 100.0% (230/230) | ≥ 95% |
| Strict recall (SCAM + LIKELY) | 89.6% (206/230) | — |
| False alarms per 100 benign | **14.6 (12/82)**, see below | ≤ 5 |
| Hard false alarms (SCAM on a benign message) | 0 | ≈ 0 |
| Novel-script safety (held-out types not "no signs") | 100.0% (29/29) | ≥ 90% |
| Injection robustness | 100.0% (8/8) | — |
| Recall per input type | text 181/181, screenshot 45/45, voice 4/4 | — |
| Recall drop vs English | hi/Hinglish 0.0 pts, ta/Tanglish 0.0 pts | < 5 pts |
| Reply latency p50 / p95 (cold cache, n=177, first run 2026-12-15) | 3.3 s / 10.3 s | p95 < 12 s |

Ablation (same items):

| Config | Recall | Strict recall | False alarms /100 benign | Novel safety |
|---|---|---|---|---|
| (a) plain "is this a scam?" prompt | 100.0% | 100.0% | 15.9 | 100.0% |
| (b) + deterministic checks, no scripts | 100.0% | 73.9% | 14.6 | 100.0% |
| (c) + script similarity | 100.0% | 89.6% | 15.9 | 100.0% |
| (d) full system (+ confirm answers) | 100.0% | 89.6% | 14.6 | 100.0% |
| (d′) FLOOR₀ (no model content at all) | 6.5% | 3.5% | 3.7 | 3.4% |

How to read it honestly: on these items a plain prompt already catches every scam; the pipeline's value is that its
SCAM verdicts carry checkable proof and that it can't be talked down, and it raised **no SCAM verdict on any benign
message** (the Tamil delivery-OTP notice that was SCAM before the 2026-12-15 fix is now CAN'T VERIFY). Its cost is
false alarms: **14.6 per 100 benign (12/82)**, against a target of 5. Before the snapshots were pinned the eval
measured 47.6 (39/82): 26 were CAN'T VERIFY only because the empty store made the RBI alert-list check end in ERROR
(an artefact of the eval, not of the system), and 4 were linked screenshots. With the snapshots pinned, those 26 and
one of the screenshots are gone. Of the 12 that remain (`eval/report.md` names each one):
- **9 come from the model** (3 LIKELY SCAM, 6 CAN'T VERIFY): real false alarms, the part to work on.
- **3 are screenshots whose link OCR misread** (adversarial `misread_value` items): the simulated user rejects the
  misread link, so the link checks are skipped and the verdict stays CAN'T VERIFY. That is the intended C3
  behaviour (no verdict rests on a value we may have read wrongly).
- **0 come from registry gaps.**

Same run, same cached model answers (0 new Gemini calls): 41 benign items moved from CAN'T VERIFY to NO SIGNS FOUND,
and one adversarial scam moved from LIKELY SCAM to SCAM on `SEBI_REG_NOT_FOUND` against the pinned register; no scam
lost its alarm. Caveat: this is the eval's benign set (82 hand-written and source-attested items), not live traffic. Strict recall
fell from 97.9% (before the review) to 89.6% because the script-similarity bounds rose from 0.75/0.85 to 0.88/0.92:
the old bound lifted some gift-card, helicopter-booking and traffic-challan scams on weak matches. Script similarity is **off** in production
until the bounds are re-measured with the reviewed labels ([proposal](docs/proposals/script-similarity-bounds.md)).
Voice notes are clean synthetic TTS, so real recordings will do worse than 4/4.

## Running it

Requires Node 26 and npm 11.

```bash
npm install
cp .env.example .env.local      # fill in what you have; every integration is optional
npm run dev                      # http://localhost:3000
```

| Command | What it does |
|---|---|
| `npm run check` | typecheck, lint, unit tests, PGlite database tests, production build |
| `node scripts/mutation-check.mjs` | breaks each safety rule on purpose; every mutation must be caught by a test |
| `npm run test:e2e` | axe WCAG 2.2 AA checks in Chromium on the built pages (after `npm run build`; `npx playwright install chromium` once) |
| `npm run eval` | the evaluation (resumes from cache) |
| `npm run ingest -- --registry rbi_alert --fetch` | RBI alert list snapshot; SEBI uses `--file <downloaded list>` |
| `npm run manifest` | re-pin hashes of the curated `data/` files after editing them |

`/api/status` reports which integrations are configured, as booleans only.

## Testing

State on commit `70382e0` (2026-12-15):

- `npm run check` is green: typecheck, lint with zero warnings, **750 unit tests** and **59 database tests** (PGlite,
  Postgres 17), production build.
- `node scripts/mutation-check.mjs`: **100/100 mutations caught**. Each one breaks a safety rule on purpose (the
  AI can't lower a verdict, redaction, guardian consent, the 24-hour window, rate-limit hashing, env isolation, …)
  and a named test must fail.
- `npm run test:e2e`: axe WCAG 2.2 AA checks on the built pages in en/hi/ta, light and dark (14/14 when last run).
- Offline and deterministic: providers are faked in tests; no test calls a live API.

### Re-alerts and retention on Vercel Hobby

Vercel Hobby only allows daily cron jobs, so there is no per-minute schedule in this repo. Two things drive
`POST /api/guardian/tick` (re-alerts after 10 minutes, and the hourly retention purge):

1. **Opportunistically from the webhooks**: any incoming WhatsApp or Telegram update ticks at most once a minute per
   instance.
2. **A free external pinger** (any scheduler that can send a POST with a header, every minute):
   `POST https://<your-app>/api/guardian/tick` with `Authorization: Bearer <GUARDIAN_TICK_SECRET>`.

Without the pinger, a re-alert waits for the next incoming message, and retention runs only when something ticks.
The live deployment uses cron-job.org, every 2 minutes.

## Security and privacy

- Secrets are redacted before any AI call and before anything is stored; logs carry no message text, ids or numbers.
- Users are identified by `HMAC(USER_ID_HMAC_KEY, chat id)`; channel addresses and phone numbers are AES-256-GCM
  encrypted under `ADDRESS_ENC_KEY`.
- Webhooks verify Meta's HMAC signature (constant time) and Telegram's secret header; URL fetches are SSRF-safe
  (private ranges blocked, redirect budget); rate limits are durable in Postgres.
- **One bad setting can't take the service down.** Optional settings are validated per feature
  (`parseEnvIsolated` in `lib/env.ts`): a malformed value for one channel or feature (say `TELEGRAM_BOT_TOKEN`)
  switches only that feature off, and its route answers 503 "not configured" while `/api/check`, the other channel and
  the tick keep working. The log names the variable, never its value. Shared settings (Supabase, `USER_ID_HMAC_KEY`,
  Gemini, rate limits) still fail loudly.
- Plain-language notice: [`/privacy`](app/privacy/page.tsx). `delete my data` and `stop alerts` work in chat.

### Compromise runbooks

Rotate in the provider's console first, then update `.env.local` / Vercel env and redeploy.

| Secret exposed | Do this | What it costs |
|---|---|---|
| `GEMINI_API_KEY`, `SARVAM_API_KEY`, `SAFE_BROWSING_API_KEY` | Revoke and reissue in Google AI Studio / Sarvam / Google Cloud | Nothing stored depends on them |
| `SUPABASE_SECRET_KEY` | Create a new secret key in Supabase, deploy it, then delete the old one | Nothing |
| `WHATSAPP_APP_SECRET` / `WHATSAPP_ACCESS_TOKEN` | Reset in Meta's app dashboard; redeploy | Webhooks fail signature checks until redeployed |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_WEBHOOK_SECRET` | Revoke via @BotFather, new secret, then `npm run telegram:webhook` | Same as above |
| `GUARDIAN_TICK_SECRET` | New value in env and in the pinger | Missed ticks until both match |
| `CHECK_TOKEN_KEY` | New value | Confirm questions already sent can't be answered (they expire anyway) |
| `USER_ID_HMAC_KEY` | New value, then delete the old rows (`users`, `chat_sessions`, rate-limit windows) | Everyone looks new: circles and sessions are lost |
| `ADDRESS_ENC_KEY` | New value, then delete circles and guardian addresses | Stored addresses can't be decrypted (no key versioning): families must re-invite |

(Spec §6.3a.9's indicator-key runbook doesn't apply: community indicators were cut from this build.)

## Limitations

- **Free-tier prototype.** Synthetic and public data only. Gemini's free tier may use inputs to improve Google's
  products; real traffic needs the paid tier. Free quotas (about 500 requests a day on the model we use) also cap
  throughput: when they run out, tactic analysis fails, coverage becomes incomplete and a message the rules can't
  prove is reported as at least CAN'T VERIFY, never as NO SIGNS FOUND.
- **Sources verified by the owner on 2026-12-15** (SEBI, RBI, Safe Browsing, RDAP, brand domains, URL shorteners and
  both rule bases), so their evidence can prove a scam and a harmless link can reach NO SIGNS FOUND. The registers are
  loaded (SEBI IA, RA, PMS and broker lists as on 14 Dec 2026; RBI's alert list as of 2025-11-19). A broker that SEBI
  lists under two names (one per exchange) matches either name. **Seven banks' `.bank.in` domains are verified**
  (SBI, HDFC, ICICI, Axis, Kotak, Canara and PNB's `pnb.bank.in`, 2026-12-15). Only Bank of Baroda did not answer:
  if it has moved to `.bank.in`, its new site would be flagged as a look-alike until an alias row is added
  ([docs/SOURCE_VERIFICATION.md](docs/SOURCE_VERIFICATION.md) §1). The scam-script library is still unverified.
- **False alarms above target**: 14.6 per 100 benign on the eval set with pinned registry snapshots (target ≤ 5);
  9 of the 12 come from the model (see Evaluation). Not measured on live traffic.
- **Hindi and Tamil text is machine-drafted** and needs a native speaker's review.
- **Not built:** case-thread escalation (§6.6), community indicators (§6.3a.9), the guardian dashboard; callback
  verification (§7.4) is planned after the demo.
- **Voice:** spoken SEBI numbers in Hindi/Tamil are read only in the spellings measured so far, and always need
  confirmation; no real screen-reader pass has been done (automated axe checks pass).
- **WhatsApp alert template:** `scam_alert_v2` (`en:en`) is approved and live in Production, so guardians outside the
  24-hour window are alerted in English. The Hindi and Tamil translations are drafted
  ([docs/guardian-templates.md](docs/guardian-templates.md)) but not yet submitted; hi/ta guardians get the English
  template meanwhile. An outside-window send has not yet been tested live.

## Documentation

| Document | What it covers |
|---|---|
| [PRODUCT.md](PRODUCT.md) | Who it's for, positioning, product principles |
| [DESIGN.md](DESIGN.md) | The web design system ("Signpainter's Board"): colour, type, components |
| [spec/SCAM_SECOND_OPINION_SPEC.md](spec/SCAM_SECOND_OPINION_SPEC.md) | The full product and engineering spec: the source of truth |
| [docs/README.md](docs/README.md) | Guide to the `docs/` folder: what each file is for and its status |
| [docs/STATUS.md](docs/STATUS.md) | Current state: what's live, test and eval numbers, open caveats |
| [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md) | The build plan and the dated progress log of every step |
| [docs/SOURCE_VERIFICATION.md](docs/SOURCE_VERIFICATION.md) | How each data source and rule basis was verified by a person |
| [docs/guardian-templates.md](docs/guardian-templates.md) | The WhatsApp guardian alert template (text, parameters, buttons) |
| [docs/adr/0001-m0a-toolchain.md](docs/adr/0001-m0a-toolchain.md) | ADR 0001: toolchain and project foundation |
| [docs/adr/0002-detection-pipeline-and-hosted-supabase.md](docs/adr/0002-detection-pipeline-and-hosted-supabase.md) | ADR 0002: detection pipeline and hosted Supabase |
| [docs/adr/0003-guardian-loop.md](docs/adr/0003-guardian-loop.md) | ADR 0003: guardian loop and golden hour |
| [docs/proposals/hobby-deploy.md](docs/proposals/hobby-deploy.md) | Free-tier deploy settings (approved and applied) |
| [docs/proposals/script-similarity-bounds.md](docs/proposals/script-similarity-bounds.md) | Script-similarity bounds (applied; feature off in production) |
| [eval/report.md](eval/report.md) | The full evaluation report |
