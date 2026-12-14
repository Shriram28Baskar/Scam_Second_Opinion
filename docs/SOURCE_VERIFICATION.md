# Source verification checklist (owner only)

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

`max_age_days` values (SEBI 120, RBI 400, brand domains 90, shorteners 180) are **proposals** (U1/B3). Confirm or change
them while you're there.

---

## 1. Link checks: lets a message with a link reach "no warning signs" (about 15 min)

Today no message containing a link can ever be NO_SIGNS_FOUND, and a real Safe Browsing hit gives only CAN'T VERIFY.

| Entry | File | What to confirm | Primary link |
|---|---|---|---|
| `safe_browsing` | `sources.json` | We call the v4 Lookup API (`threatMatches:find`); the API is for **non-commercial** use, which fits this free-tier prototype; hits are shown with Google attribution. Read the terms and the v4 docs | https://developers.google.com/safe-browsing/v4/lookup-api · https://developers.google.com/safe-browsing/terms |
| `rdap` | `sources.json` | IANA's bootstrap file lists the RDAP server for each TLD (`.in` → `rdap.nixiregistry.in`); a domain's `registration` event is its creation date | https://data.iana.org/rdap/dns.json · RFC 9083 / RFC 9224 |
| `brand_domains` (31 rows + 27 related) | `brand_domains.json` | For each brand, open the `source_url` and confirm it's the brand's official site and that the `domain` is right. Delete any row you can't confirm rather than guessing | Each row's `source_url` |
| `brand_domains` (source entry) | `sources.json` | After the rows: mark the list itself verified | — |
| `url_shorteners` (16 rows) | `url_shorteners.json` + `sources.json` | Each domain is a URL shortener (open it) | Each row's `source_url` |

## 2. RBI alert list: `RBI_ALERT_LIST_HIT` can count as proof (about 10 min)

| Entry | What to confirm | Primary link |
|---|---|---|
| `rbi_alert_list` | The page is RBI's official Alert List of unauthorised forex trading platforms; it shows an "Updated as on" date; our ingest saw 95 entities / 97 rows as of 2025-11-19 (`npm run ingest -- --registry rbi_alert --fetch --dry-run` prints today's count to compare) | https://rbi.org.in/scripts/Bs_viewcontent.aspx?Id=4235 |

## 3. SEBI register: `SEBI_REG_NOT_FOUND` can prove a scam (the headline demo; needs B6 first)

| Entry | What to confirm | Primary link |
|---|---|---|
| `sebi_register` | Download the IA and RA lists (and broker/PMS if you want them) from SEBI's Recognised Intermediaries page in a browser; tell me the folder; after the `--file` ingest, check that a few known registration numbers are found and that the "as on" date matches the file. Then set `source_url` to the page you downloaded from | https://www.sebi.gov.in/sebiweb/other/OtherAction.do?doRecognisedFpi=yes&intmId=13 (IA), `intmId=14` (RA). If those links have moved, use SEBI's home page → Intermediaries → Recognised Intermediaries |

The IA/RA links above are where SEBI has hosted these lists; this machine couldn't resolve sebi.gov.in (2026-11-28),
so I could not open them. Trust what you see in your browser over this table.

## 4. Rule bases (`data/rules/rule_basis.json`)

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
