# Source verification checklist (owner only)

> **Status (2026-12-15): every source the demo relies on is verified by the owner.** SEBI register, RBI alert list,
> Safe Browsing, RDAP, 31 brand domains, 16 URL shorteners, 7 `.bank.in` alias domains (SBI, HDFC, ICICI, Axis,
> Kotak, Canara, PNB) and both rule bases. **Open:** Bank of Baroda's `.bank.in` domain (unanswered, see §1) and the
> scam-script library and its advisories (§5; the feature is off in production). Each section starts with what was
> verified; the tables below each one are the original checklist, and sentences starting "Today…" describe the state
> before verification.
>
> **Contents:** [§1 Link checks](#1-link-checks-lets-a-message-with-a-link-reach-no-warning-signs-about-15-min) ·
> [§2 RBI](#2-rbi-alert-list-rbi_alert_list_hit-can-count-as-proof-about-10-min) ·
> [§3 SEBI](#3-sebi-register-sebi_reg_not_found-can-prove-a-scam-the-headline-demo) ·
> [§4 Rule bases](#4-rule-bases-datarulesrule_basisjson) ·
> [§5 Script library](#5-scam-script-library-and-eval-sources-lower-priority)

Spec §6.3a.3 and rule C8: evidence from a source or rule that is not verified **by a person** is capped (it can't
prove a scam, and its "no match" doesn't count as a completed check). Code never sets `verified`. This list is in
the order that unlocks the most for the demo.

**How to record a verification.** Either edit the file yourself, or tell me "I verified X" with your name or handle and
the date, and I'll write exactly that. Then I run `npm run manifest` and `npm run check` (curated files are hash-pinned
in `data/manifest.json`; a changed file without a new manifest makes its checks ERROR).

- `data/registries/sources.json` and `data/rules/rule_basis.json`: set `verification_status: "verified"`,
  `verified_by: "<you>"`, `verified_at: "YYYY-MM-DD"`.
- `data/registries/brand_domains.json` and `url_shorteners.json`: per row, set `verified_at: "YYYY-MM-DD"` (the
  `source_url` is already filled in).
- `data/sources/advisories.json`: per advisory, add `verification_status`, `verified_by`, `verified_at`.

`max_age_days` values (SEBI 120, RBI 400, brand domains 90, shorteners 180) were **confirmed by you on 2026-12-15**
(U1/B3). They set how old a copy may be before its evidence is capped; they don't verify the source itself.

---

## 1. Link checks: lets a message with a link reach "no warning signs" (about 15 min)

**VERIFIED by the owner, 2026-12-15** (recorded as `verified_by: "owner"`):
- `safe_browsing`: https://developers.google.com/safe-browsing/terms read (HTTP 200); v4 docs and non-commercial terms confirmed.
- `rdap`: https://data.iana.org/rdap/dns.json confirms `.in` → `https://rdap.nixiregistry.in/rdap/`.
- `url_shorteners`: all 16 domains checked (each row's `verified_at` set).
- `brand_domains`: all 31 domains checked (each row's `verified_at` set). **Finding:** seven banks now redirect to
  RBI's `.bank.in` domains (SBI → `sbi.bank.in`, also `onlinesbi.sbi.bank.in`; HDFC → `hdfc.bank.in`; ICICI →
  `icici.bank.in`; Axis → `axis.bank.in`; Kotak → `kotak.bank.in`; Canara → `canarabank.bank.in`), and `bank.in` was
  not a known suffix, so those official sites were flagged as look-alikes. Fixed 2026-12-15 (`lookalike-1.1.0`):
  `bank.in` is a multi-label suffix, and the six `.bank.in` domains are alias rows (`alias_of`). PNB's
  `pnb.bank.in` was added later the same day as a seventh alias row (below).
- `brand_domains` `.bank.in` alias rows: **VERIFIED by the owner, 2026-12-15** (each alias row's `verified_at`
  set). Live redirect checks:
  `https://sbi.co.in/` → `https://sbi.bank.in/…`;
  `https://www.hdfcbank.com/` → 200 `https://www.hdfc.bank.in/`;
  `https://www.icicibank.com/` → 200 `https://www.icici.bank.in/`;
  `https://www.axisbank.com/` → 200 `https://www.axis.bank.in/`;
  `https://www.kotak.com/` → 200 `https://www.kotak.bank.in/en/home.html`;
  `https://canarabank.com/` → 200 `https://www.canarabank.bank.in/`.
- `brand_domains` PNB alias row `pnb.bank.in` (`alias_of: "pnbindia.in"`): **VERIFIED by the owner, 2026-12-15**.
  `pnbindia.in` timed out, so this was checked directly: `https://pnb.bank.in/` → 200, title "Personal Banking |
  Corporate Banking | Netbanking Services| Bank | PNB". PNB's `.bank.in` domain is `pnb.bank.in`, not
  `pnbindia.bank.in` (no row for that name).
- Bank of Baroda (`bankofbaroda.in`): its row is unchanged and no `.bank.in` row exists for it;
  `https://bankofbaroda.bank.in/` timed out in the owner's check too. **Open risk:** if Bank of Baroda has moved
  to `.bank.in`, its official site would be flagged as a look-alike today (`bankofbaroda.bank.in` contains the
  brand token, `brand_token` match, checked 2026-12-15). Recheck from another network and add an alias row if it
  answers.


*Before verification (historical):* no message containing a link could be NO_SIGNS_FOUND, and a real Safe Browsing
hit gave only CAN'T VERIFY. Both changed once the sources above were verified.

| Entry | File | What to confirm | Primary link |
|---|---|---|---|
| `safe_browsing` | `sources.json` | We call the v4 Lookup API (`threatMatches:find`); the API is for **non-commercial** use, which fits this free-tier prototype; hits are shown with Google attribution. Read the terms and the v4 docs | https://developers.google.com/safe-browsing/v4/lookup-api · https://developers.google.com/safe-browsing/terms |
| `rdap` | `sources.json` | IANA's bootstrap file lists the RDAP server for each TLD (`.in` → `rdap.nixiregistry.in`); a domain's `registration` event is its creation date | https://data.iana.org/rdap/dns.json · RFC 9083 / RFC 9224 |
| `brand_domains` (31 rows + 27 related) | `brand_domains.json` | For each brand, open the `source_url` and confirm it's the brand's official site and that the `domain` is right. Delete any row you can't confirm rather than guessing | Each row's `source_url` |
| `brand_domains` (source entry) | `sources.json` | After the rows: mark the list itself verified | — |
| `url_shorteners` (16 rows) | `url_shorteners.json` + `sources.json` | Each domain is a URL shortener (open it) | Each row's `source_url` |

## 2. RBI alert list: `RBI_ALERT_LIST_HIT` can count as proof (about 10 min)

**VERIFIED by the owner, 2026-12-15:** https://rbi.org.in/scripts/Bs_viewcontent.aspx?Id=4235 (HTTP 200), titled
"Alert List (Updated as on November 19, 2025)", matching the 97-row list ingested as of 2025-11-19.


| Entry | What to confirm | Primary link |
|---|---|---|
| `rbi_alert_list` | The page is RBI's official Alert List of unauthorised forex trading platforms; it shows an "Updated as on" date; our ingest saw 95 entities / 97 rows as of 2025-11-19 (`npm run ingest -- --registry rbi_alert --fetch --dry-run` prints today's count to compare) | https://rbi.org.in/scripts/Bs_viewcontent.aspx?Id=4235 |

## 3. SEBI register: `SEBI_REG_NOT_FOUND` can prove a scam (the headline demo)

**VERIFIED by the owner, 2026-12-15**, live on https://www.sebi.gov.in/sebiweb/other/OtherAction.do?doRecognised=yes
(now the entry's `source_url`): `INZ000157633` → 16 records showing both DAILY GONG FINANCIAL SERVICES LIMITED and
ISS ENTERPRISE LIMITED; `INA000000094` → ICICI SECURITIES LIMITED; `INH000000164` → Angel One Limited. The 3 entries
in `data/registries/sebi_exceptions.json` reviewed and kept; the 4 downloaded `.xls` exports (`intmId=13, 14, 30, 33`,
dated 14 Dec 2026) confirmed to match SEBI's site.


**Ingested** from your downloads: IA 1,108, RA 2,473, PMS 544 rows (2026-12-14) and brokers 1,477 rows (2026-12-15,
snapshot `37815415…`), active on the Mumbai project, dated 14 Dec 2026 from each file's title. 13 broker numbers are
stored with two names (`A | B`): SEBI lists them under different names on different exchanges. Spot-check
`INZ000157633` (ISS Enterprise / Daily Gong Financial Services) against SEBI's page. Before verification a made-up
number gave `SEBI_REG_NOT_FOUND` at MEDIUM only; now that the source is verified, it is proof (SCAM).

| Entry | What to confirm | Primary link |
|---|---|---|
| `sebi_register` | Open SEBI's Recognised Intermediaries page; pick two or three names you know on the IA and RA lists and check their numbers against ours (`select reg_no, name from registry_sebi where reg_no = '…'`); confirm the exports are SEBI's own. Then set `source_url` to the page below, and `verified_by`/`verified_at` | Page: https://www.sebi.gov.in/sebiweb/other/OtherAction.do?doRecognised=yes · exports (from your files' download records): `IntmExportAction.do?intmId=13` IA, `14` RA, `30` brokers, `33` PMS |
| `data/registries/sebi_exceptions.json` | The 3 reviewed exceptions: old-style `INB…` broker numbers (skipped), `INAIFSC10001` (Aavishkaar, an IFSC adviser) and Finwizard Technology's blank number (PMS). Confirm or remove each | Your downloaded files |

The export URLs come from Windows' download record on each file (Zone.Identifier `HostUrl`), not from a guess.

## 4. Rule bases (`data/rules/rule_basis.json`)

**VERIFIED by the owner, 2026-12-15:**
- `upi_valid_rule`: SEBI Press Release No. 64/2025 (Circular SEBI/HO/DEPA-II/DEPA-II_SRG/P/CIR/2025/86 dated June
  11, 2025) at the recorded `primary_source`: format `<name>.<category>@valid<bank>`, category suffixes including
  `.brk` and `.mf`. The rule still accepts any suffix of 2+ letters (the full category list was not recorded).
- `fake_gov_domain`: `primary_source` set to https://registry.gov.in/ (the .gov.in registry, MeitY/NIC).


| Rule | What to confirm | Primary link |
|---|---|---|
| `upi_valid_rule` | Read the SEBI circular: validated UPI IDs have the form `<name>.<category>@valid<bank>`, the category suffix is mandatory, and which intermediaries it applies to and from when. If the circular lists the categories, tell me: the rule currently accepts any suffix of 2+ letters | https://www.sebi.gov.in/sebi_data/attachdocs/oct-2025/1759322811695.pdf |
| `fake_gov_domain` | "Indian government websites use .gov.in or .nic.in". **No primary source is recorded yet.** Find one (for example the .gov.in domain registration policy run by NIC) and add it as `primary_source` before marking verified | Candidate: https://registry.gov.in/ (check it is the official .gov.in registrar) |

## 5. Scam-script library and eval sources (lower priority)

Script similarity is **off** in production (`SCRIPT_SIMILARITY=off`) until it's calibrated, so these don't affect the
demo verdicts. They matter for the eval write-up.

| Entry | What to confirm |
|---|---|
| `data/sources/advisories.json` (42 advisories: 17 library, 25 eval) | Open each `url`; check the title/publisher/date and that each `excerpts` line appears in it |
| `scam_script_library` (`sources.json`) | After the advisories: spot-check paraphrased rows in `data/scripts/*.jsonl` against their cited advisory; hi/ta rows also need a native speaker |

---

After each batch: I run `npm run manifest`, `npm run check` and the mutation suite, then rerun the eval so the report
shows the effect.
