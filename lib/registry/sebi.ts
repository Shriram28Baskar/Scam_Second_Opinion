// Parser + format gate for SEBI intermediary lists (§6.3 SEBI, §6.3a.3 step 3).
//
// ⚠ PROVISIONAL (V1/V2). The official download could not be read from the dev network on
// 2026-11-28 (sebi.gov.in does not resolve here), so the real column headers are unconfirmed.
// The parser accepts CSV or an HTML table (many "Excel" exports from government sites are HTML),
// and maps columns by header ALIASES. An unknown layout is a parse failure (→ rejected), never a guess.
// After the owner provides a real file, pin the exact headers here and bump SEBI_PARSER_VERSION.
//
// Format gate: every reg_no must match the §6.2 extractor pattern AND the prefix of the list's
// category. One failure → format_check_passed = false → pending_review FORMAT_CHECK_FAILED, which no
// person can approve (only a reviewed extractor change can clear it).

import { EXTRACTOR_VERSION, SEBI_REG_EXACT } from "../pipeline/extract";
import { SEBI_PREFIX_REGISTRY, nameTokens, type RegistryId } from "../pipeline/checks/registry";

export const SEBI_PARSER_VERSION = "sebi-parser-0.1.0-provisional";

export type SebiRegistryId = Exclude<RegistryId, "rbi_alert">;

export interface SebiParsedRow {
  reg_no: string;
  name: string;
  category: string;
  valid_from: string | null;
  valid_to: string | null;
  name_normalised: string;
}

export interface SebiParseResult {
  ok: boolean;
  rows: SebiParsedRow[];
  formatCheckPassed: boolean;
  extractorVersion: string;
  report: {
    parser: string;
    layout: "csv" | "html" | "unknown";
    headers: string[];
    rowCount: number;
    duplicateRowsDropped: number;
    formatFailures: { row: number; value: string }[];
    unparsedDates: number;
    errors: string[];
  };
}

const CATEGORY: Record<SebiRegistryId, string> = { sebi_ia: "IA", sebi_ra: "RA", sebi_broker: "BROKER", sebi_pms: "PMS" };

// Header aliases, compared after lowercasing and collapsing punctuation/whitespace.
const ALIASES = {
  reg_no: ["registration no", "registration number", "reg no", "registration no sebi", "sebi registration no", "regn no"],
  name: ["name", "name of the entity", "entity name", "name of intermediary", "intermediary name", "name of the intermediary"],
  valid_from: ["validity from", "valid from", "registration date", "date of registration", "registration valid from"],
  valid_to: ["validity to", "valid to", "valid upto", "valid up to", "validity upto", "registration valid upto", "expiry date"],
} as const;

const headerKey = (h: string) => h.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

function mapHeaders(headers: string[]): Partial<Record<keyof typeof ALIASES, number>> {
  const out: Partial<Record<keyof typeof ALIASES, number>> = {};
  headers.forEach((h, i) => {
    const k = headerKey(h);
    for (const [field, aliases] of Object.entries(ALIASES) as [keyof typeof ALIASES, readonly string[]][]) {
      if (out[field] === undefined && aliases.includes(k)) out[field] = i;
    }
  });
  return out;
}

/** RFC 4180-style CSV (quoted fields, doubled quotes, CRLF/LF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const s = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.map((r) => r.map((c) => c.trim())).filter((r) => r.some((c) => c !== ""));
}

function parseHtmlTable(html: string): string[][] {
  const text = (c: string) =>
    c
      .replace(/<[^>]*>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&quot;/gi, '"')
      .replace(/\s+/g, " ")
      .trim();
  return [...html.matchAll(/<tr\b[^>]*>((?:(?!<tr\b)[\s\S])*?)<\/tr>/gi)]
    .map((m) => [...m[1].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => text(c[1])))
    .filter((r) => r.length > 0);
}

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };

/** dd/mm/yyyy, dd-mm-yyyy, yyyy-mm-dd, dd-Mon-yyyy, "Mon dd, yyyy". Anything else → null. */
export function parseIndianDate(v: string): string | null {
  const s = v.trim();
  if (!s || /^(-|na|n\/a|perpetual)$/i.test(s)) return null;
  let y: number, m: number, d: number;
  let r: RegExpMatchArray | null;
  if ((r = s.match(/^(\d{4})-(\d{2})-(\d{2})$/))) [y, m, d] = [+r[1], +r[2], +r[3]];
  else if ((r = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/))) [d, m, y] = [+r[1], +r[2], +r[3]];
  else if ((r = s.match(/^(\d{1,2})[ -]([A-Za-z]{3,4})[ ,-]*(\d{4})$/)) && MONTHS[r[2].toLowerCase()]) [d, m, y] = [+r[1], MONTHS[r[2].toLowerCase()], +r[3]];
  else if ((r = s.match(/^([A-Za-z]{3,9})\.? (\d{1,2}),? (\d{4})$/)) && MONTHS[r[1].slice(0, 3).toLowerCase()]) [m, d, y] = [MONTHS[r[1].slice(0, 3).toLowerCase()], +r[2], +r[3]];
  else return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

export function parseSebiList(content: string, registry: SebiRegistryId): SebiParseResult {
  const layout: SebiParseResult["report"]["layout"] = /<table\b/i.test(content) ? "html" : content.includes(",") ? "csv" : "unknown";
  const report: SebiParseResult["report"] = { parser: SEBI_PARSER_VERSION, layout, headers: [], rowCount: 0, duplicateRowsDropped: 0, formatFailures: [], unparsedDates: 0, errors: [] };
  const fail = (msg: string): SebiParseResult => ({ ok: false, rows: [], formatCheckPassed: false, extractorVersion: EXTRACTOR_VERSION, report: { ...report, errors: [...report.errors, msg] } });
  if (layout === "unknown") return fail("UNKNOWN_LAYOUT: neither an HTML table nor CSV");

  const table = layout === "html" ? parseHtmlTable(content) : parseCsv(content);
  const headerIdx = table.findIndex((r) => {
    const m = mapHeaders(r);
    return m.reg_no !== undefined && m.name !== undefined;
  });
  if (headerIdx < 0) return fail("HEADER_NOT_FOUND: need registration-number and name columns");
  const headers = table[headerIdx];
  report.headers = headers;
  const col = mapHeaders(headers);
  const expectedPrefix = Object.entries(SEBI_PREFIX_REGISTRY).find(([, id]) => id === registry)?.[0];
  const byReg = new Map<string, SebiParsedRow>();

  table.slice(headerIdx + 1).forEach((r, i) => {
    const regRaw = (r[col.reg_no!] ?? "").replace(/\s+/g, "").toUpperCase();
    const name = (r[col.name!] ?? "").trim();
    if (!regRaw && !name) return; // blank spacer row
    const fmt = regRaw.match(SEBI_REG_EXACT);
    if (!fmt || fmt[1] !== expectedPrefix) report.formatFailures.push({ row: headerIdx + 2 + i, value: regRaw.slice(0, 20) });
    if (!name) report.errors.push(`EMPTY_NAME at row ${headerIdx + 2 + i}`);
    const from = col.valid_from !== undefined ? r[col.valid_from] ?? "" : "";
    const to = col.valid_to !== undefined ? r[col.valid_to] ?? "" : "";
    const vf = parseIndianDate(from);
    const vt = parseIndianDate(to);
    if (from && !vf) report.unparsedDates++;
    if (to && !vt) report.unparsedDates++;
    const row: SebiParsedRow = { reg_no: regRaw, name, category: CATEGORY[registry], valid_from: vf, valid_to: vt, name_normalised: nameTokens(name).join(" ") };
    const prev = byReg.get(regRaw);
    if (prev) {
      if (prev.name === row.name) report.duplicateRowsDropped++;
      else report.errors.push(`CONFLICTING_DUPLICATE ${regRaw.slice(0, 20)}`);
      return;
    }
    byReg.set(regRaw, row);
  });

  if (report.errors.some((e) => e.startsWith("CONFLICTING_DUPLICATE") || e.startsWith("EMPTY_NAME"))) {
    return fail("ROW_ERRORS");
  }
  const rows = [...byReg.values()];
  report.rowCount = rows.length;
  if (report.formatFailures.length > 20) report.formatFailures = report.formatFailures.slice(0, 20);
  return { ok: true, rows, formatCheckPassed: report.formatFailures.length === 0, extractorVersion: EXTRACTOR_VERSION, report };
}
