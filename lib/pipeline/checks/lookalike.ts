// lookalike_domain (§6.3, CURATED_LIST class). Flags domains that imitate a
// curated official brand domain: brand token in another registrable domain,
// small edit distance, or a homoglyph skeleton match. An exact official match
// is NO_MATCH and is never reassuring (§6.3a.7 rule 4).

import brandFile from "../../../data/registries/brand_domains.json";
import { brandLabel, levenshtein, registrableDomain, skeleton, toUnicodeHost } from "../domain";
import type { CheckResult, InputValue, ValidationFailure } from "../types";
import { curatedHashOk, makeEvidence, result, sourceEntry, sourceRef } from "./common";

export const LOOKALIKE_VERSION = "lookalike-1.1.0"; // 1.1.0: .bank.in suffix and alias rows

// alias_of: another official domain of a brand that already has a main row. It counts as official, but adds no
// brand token of its own (a short label such as "icici" would start flagging other ICICI-group companies).
type Row = { brand: string; domain: string; source_url: string | null; verified_at: string | null; alias_of?: string };
const ROWS = brandFile.rows as Row[];
const HASH_OK = curatedHashOk("data/registries/brand_domains.json", brandFile);
const OFFICIAL = new Map(ROWS.map((r) => [registrableDomain(r.domain), r]));
const RELATED = new Set(brandFile.related_domains.map((d) => registrableDomain(d)));

const rowSourced = (r: Row) => !!r.source_url && !!r.verified_at;

function maxDistance(len: number): number {
  if (len >= 6) return 2;
  if (len >= 4) return 1;
  return 0;
}

export interface LookalikeMatch {
  row: Row;
  method: "brand_token" | "edit_distance" | "homoglyph";
}

// Brand top-level domains: every name under them belongs to the brand owner.
const BRAND_TLDS = new Set(["sbi"]);

export function findLookalike(host: string): LookalikeMatch | null {
  const reg = registrableDomain(host);
  if (OFFICIAL.has(reg) || RELATED.has(reg)) return null;
  if (BRAND_TLDS.has(host.split(".").pop() ?? "")) return null;
  const regLabel = brandLabel(reg);
  const unicodeLabel = brandLabel(registrableDomain(toUnicodeHost(host)));
  const tokens = host.split(/[.-]/).filter(Boolean);
  for (const row of ROWS) {
    if (row.alias_of) continue;
    const brand = brandLabel(registrableDomain(row.domain));
    if (tokens.includes(brand) || (brand.length >= 5 && host.replace(/[.-]/g, "").includes(brand))) {
      return { row, method: "brand_token" };
    }
    if (regLabel !== brand && skeleton(unicodeLabel) === skeleton(brand)) return { row, method: "homoglyph" };
    const d = levenshtein(regLabel, brand);
    if (d > 0 && d <= maxDistance(brand.length)) return { row, method: "edit_distance" };
  }
  return null;
}

/** Whether the message itself names the brand (guards edit-distance matches like kodak/kotak). */
function brandNamed(text: string, row: Row): boolean {
  const lower = text.toLowerCase();
  const label = brandLabel(registrableDomain(row.domain));
  return lower.includes(row.brand.toLowerCase().split(" ")[0]) || lower.includes(label);
}

export function checkLookalike(urls: InputValue[], text: string, checkedAt: string): CheckResult[] {
  const entry = sourceEntry("brand_domains");
  return urls.map((u) => {
    const host = new URL(u.value).hostname;
    const match = findLookalike(host);
    const failures: ValidationFailure[] = [];
    if (!HASH_OK) failures.push("HASH_MISMATCH");
    // Rows the decision used: the matched row, or for a NO_MATCH every main row (any could have matched) plus
    // an alias row only when this host is that alias (aliases never match; they only exempt their own domain).
    const reg = registrableDomain(host);
    const used = match ? [match.row] : ROWS.filter((r) => !r.alias_of || registrableDomain(r.domain) === reg);
    if (used.some((r) => !rowSourced(r))) failures.push("ROW_UNSOURCED");
    const source = sourceRef("brand_domains", "CURATED_LIST", { checkedAt, asOf: entry.reviewed_at, failures });
    if (!match) return result("lookalike_domain", LOOKALIKE_VERSION, u, "NO_MATCH", { valueSensitive: true, source });
    return result("lookalike_domain", LOOKALIKE_VERSION, u, "MATCH", {
      valueSensitive: true,
      source,
      evidence: [
        makeEvidence(
          {
            code: "LOOKALIKE_DOMAIN",
            checkId: "lookalike_domain",
            // An edit-distance match is HARD only when the message also names the brand.
            severity: match.method === "edit_distance" && !brandNamed(text, match.row) ? "MEDIUM" : "HARD",
            provenance: "DETERMINISTIC_RULE",
            findingKind: "presence",
            finding: `${host} imitates ${match.row.brand}'s official site ${match.row.domain} (${match.method.replace("_", " ")}).`,
            source,
            limitations: ["limit.lookalike_domain"],
            params: { domain: host, brand: match.row.brand, official: match.row.domain },
          },
          u,
        ),
      ],
    });
  });
}
