// Parser for RBI's "Alert List" of unauthorised forex trading platforms (§6.3 RBI, §6.3a.3).
// Source page (read live 2026-11-28): https://rbi.org.in/scripts/Bs_viewcontent.aspx?Id=4235
// Format observed:
//   * heading text "Alert List (Updated as on November 19, 2025)";
//   * a table whose header row is "Sr. No | Name | Website";
//   * an entity with several websites uses rowspan, and its continuation rows have only a Website cell;
//   * some Website cells say "Mobile Application" (no domain).
// Any deviation from this shape makes the file unparsable, so the snapshot is REJECTED. We never
// guess at a changed format. The page is untrusted input: it is only tokenised, never evaluated.

import { normaliseDomain, normaliseEntityName } from "./normalise";

export const RBI_PARSER_VERSION = "rbi-alert-parser-1.0.0";

export interface RbiParsedRow {
  name: string;
  website: string | null;
  name_normalised: string;
  domain_normalised: string | null;
}

export interface RbiParseResult {
  ok: boolean;
  rows: RbiParsedRow[];
  /** Publisher's stated date (ISO yyyy-mm-dd), only if stated unambiguously. Never inferred. */
  publisherAsOf: string | null;
  report: {
    parser: string;
    entityCount: number;
    rowCount: number;
    nonDomainWebsites: number;
    serialGaps: number[];
    errors: string[];
  };
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

const ENTITIES: Record<string, string> = { amp: "&", nbsp: " ", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };

function cellText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      const k = e.toLowerCase();
      if (ENTITIES[k] !== undefined) return ENTITIES[k];
      if (k.startsWith("#x")) return String.fromCodePoint(parseInt(k.slice(2), 16));
      if (k.startsWith("#")) return String.fromCodePoint(parseInt(k.slice(1), 10));
      return m;
    })
    .replace(/\s+/g, " ")
    .trim();
}

export function parsePublisherAsOf(html: string): string | null {
  const dates = new Set<string>();
  for (const m of html.matchAll(/Updated as on\s+([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/g)) {
    const month = MONTHS.indexOf(m[1].toLowerCase());
    const day = Number(m[2]);
    if (month < 0 || day < 1 || day > 31) continue;
    dates.add(`${m[3]}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
  }
  return dates.size === 1 ? [...dates][0] : null; // ambiguous or absent → not stated
}

export function parseRbiAlertList(html: string): RbiParseResult {
  const errors: string[] = [];
  const rows: RbiParsedRow[] = [];
  const serials: number[] = [];
  const fail = (msg: string): RbiParseResult => ({
    ok: false,
    rows: [],
    publisherAsOf: parsePublisherAsOf(html),
    report: { parser: RBI_PARSER_VERSION, entityCount: 0, rowCount: 0, nonDomainWebsites: 0, serialGaps: [], errors: [...errors, msg] },
  });

  // Innermost rows only: the page nests the list table inside layout tables, so a row's
  // content must not itself contain another <tr>.
  const trs = [...html.matchAll(/<tr\b[^>]*>((?:(?!<tr\b)[\s\S])*?)<\/tr>/gi)].map((m) => [...m[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => cellText(c[1])));
  const headerIdx = trs.findIndex((cells) => cells.map((c) => c.toLowerCase()).join("|") === "sr. no|name|website");
  if (headerIdx < 0) return fail("HEADER_NOT_FOUND: expected a 'Sr. No | Name | Website' header row");

  let current: string | null = null;
  let nonDomain = 0;
  const push = (name: string, website: string) => {
    const domain = normaliseDomain(website);
    if (!domain) nonDomain++;
    rows.push({ name, website: website || null, name_normalised: normaliseEntityName(name), domain_normalised: domain });
  };
  for (const cells of trs.slice(headerIdx + 1)) {
    if (cells.length === 3) {
      const serial = Number(cells[0]);
      if (!Number.isInteger(serial) || serial <= 0) return fail(`BAD_SERIAL: ${JSON.stringify(cells[0]).slice(0, 40)}`);
      if (!cells[1]) return fail(`EMPTY_NAME at serial ${serial}`);
      serials.push(serial);
      current = cells[1];
      push(cells[1], cells[2]);
    } else if (cells.length === 1 && current) {
      push(current, cells[0]); // rowspan continuation: another website of the same entity
    } else if (cells.length === 0) {
      continue;
    } else {
      return fail(`UNEXPECTED_ROW_SHAPE: ${cells.length} cells`);
    }
  }
  if (serials.length === 0) return fail("NO_ROWS");
  const gaps: number[] = [];
  const set = new Set(serials);
  for (let i = 1; i <= Math.max(...serials); i++) if (!set.has(i)) gaps.push(i);
  if (set.size !== serials.length) return fail("DUPLICATE_SERIAL");
  return {
    ok: true,
    rows,
    publisherAsOf: parsePublisherAsOf(html),
    report: { parser: RBI_PARSER_VERSION, entityCount: serials.length, rowCount: rows.length, nonDomainWebsites: nonDomain, serialGaps: gaps, errors },
  };
}
