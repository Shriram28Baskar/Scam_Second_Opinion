# docs/: what each file is for

This folder holds the working documents behind the build: where it stands, how it got there, and the decisions
an owner had to make. The product itself is described in the [root README](../README.md); the full requirements are in
the [spec](../spec/SCAM_SECOND_OPINION_SPEC.md), which stays the source of truth when a document here disagrees with it.

**Start here:** [STATUS.md](STATUS.md) for the current state, then the root README for how it works.

| File | What it is | Read it if you… | Status (2026-12-15) |
|---|---|---|---|
| [STATUS.md](STATUS.md) | One-page snapshot: what is built and live, test and eval numbers, infrastructure, open caveats | want to know where the project is today | **Current** |
| [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) | The build plan (v2 changes in §A, owner decisions in §B), and §C, the dated progress log of every step with how it was verified | need the history or the evidence behind a claim | Plan complete through deploy; §C log is current. Older "resume point" sections are kept as history |
| [SOURCE_VERIFICATION.md](SOURCE_VERIFICATION.md) | The owner's checklist for verifying each data source and rule basis (rule C8: unverified sources can't prove a scam), with what was checked and how | change a registry, a brand domain or a rule basis | All demo sources verified 2026-12-15; open: Bank of Baroda `.bank.in`, the scam-script library |
| [guardian-templates.md](guardian-templates.md) | The WhatsApp message template used for guardian alerts outside the 24-hour window: exact text, parameters, buttons | touch guardian alerts or resubmit the template | `scam_alert_v2` (`en`) approved and live; `hi`/`ta` translations drafted, not submitted |
| [adr/0001-m0a-toolchain.md](adr/0001-m0a-toolchain.md) | ADR: toolchain and project foundation (Node, npm, Next.js, strict TypeScript, quality gates) | change the toolchain or the gates | Accepted |
| [adr/0002-detection-pipeline-and-hosted-supabase.md](adr/0002-detection-pipeline-and-hosted-supabase.md) | ADR: the detection pipeline design (FLOOR / MODEL_ADJUSTED fusion, provenance caps) and hosted Supabase instead of local Docker | change how verdicts are decided or where data lives | Proposed; implemented and deployed |
| [adr/0003-guardian-loop.md](adr/0003-guardian-loop.md) | ADR: guardian onboarding by link/code, alert policy, re-alerts, "I already paid" | change the family-alert flow | Proposed; implemented and deployed |
| [proposals/hobby-deploy.md](proposals/hobby-deploy.md) | Free-tier deploy settings: external pinger for the tick, region, env scoping, sign-ups off | change deployment or scheduling | Approved and applied 2026-12-15 |
| [proposals/script-similarity-bounds.md](proposals/script-similarity-bounds.md) | How the scam-script similarity bounds were set from the tune partition | turn script similarity on in production | Bounds applied; feature **off** in production until re-measured |

## Conventions

- **Decisions are not rewritten.** ADRs and proposals keep their original text; a status note at the top says what
  happened since. The progress log in IMPLEMENTATION_PLAN.md §C is append-only.
- **Measured, not claimed.** Numbers (tests, eval metrics, latencies) come from a recorded run, with the command and
  date in the log.
- **Owner decisions are named as such**, with their date, so a reader can tell a design choice from a fact.
