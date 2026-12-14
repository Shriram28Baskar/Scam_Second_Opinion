// Parser + format gate for SEBI intermediary lists (§6.3 SEBI, §6.3a.3 step 3).
//
// Real layout (owner's downloads, 2026-12-14, IntmExportAction.do?intmId=13/14/30/33): a binary .xls
// (BIFF8), sheet "Data": row 1 the title "<List> as on Mon dd, yyyy", row 2 group headers ("Validity"
// over From/To), row 3 the column headers (Name, Registration No., …, From, To). parseSebiXls reads that
// file; the title must name the list being ingested and gives the publisher's date. CSV and HTML-table
// inputs (parseSebiList) are still accepted, mapped by header ALIASES. An unknown layout is a parse
// failure (→ rejected), never a guess.
//
// Reviewed exceptions (data/registries/sebi_exceptions.json, hash-pinned; owner decision 2026-12-14):
// rows listed there are skipped and counted instead of failing the gate. Anything else stays strict.
//
// Brokers listed under several names (owner decision 2026-12-15): SEBI's broker export repeats a number once
// per exchange, and 24 numbers on 2026-12-14 carry different names there (case, legal form, renames). They
// are stored once with every distinct name joined by SEBI_NAME_SEPARATOR (" | "), and the check accepts a
// match on any one name. Other lists still fail on a number with two names (CONFLICTING_DUPLICATE).
//
// Format gate: every reg_no must match the §6.2 extractor pattern AND the prefix of the list's
// category. One failure → format_check_passed = false → pending_review FORMAT_CHECK_FAILED, which no
// person can approve (only a reviewed extractor change can clear it).

import exceptionsFile from "../../data/registries/sebi_exceptions.json";
import { curatedHashOk } from "../pipeline/checks/common";
import { EXTRACTOR_VERSION, SEBI_REG_EXACT } from "../pipeline/extract";
import { SEBI_NAME_SEPARATOR, SEBI_PREFIX_REGISTRY, nameTokens, type RegistryId } from "../pipeline/checks/registry";
import { readXlsSheet } from "./xls";

export const SEBI_PARSER_VERSION = "sebi-parser-1.1.0";
const EXCEPTIONS_HASH_OK = curatedHashOk("data/registries/sebi_exceptions.json", exceptionsFile);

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
  /** The date the publisher prints in the file's title row (xls only); never inferred. */
  publisherAsOf: string | null;
  report: {
    parser: string;
    layout: "csv" | "html" | "xls" | "unknown";
    title: string | null;
    headers: string[];
    rowCount: number;
    duplicateRowsDropped: number;
    /** Brokers only: numbers listed under more than one name, stored once with the names joined. */
    mergedNames: number;
    /** Rows skipped under a reviewed exception, by reason. */
    skipped: { reason: string; count: number }[];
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

/**
 * Column index per field. A header is tried alone, then prefixed by its group header (the nearest
 * non-empty cell at or left of it in the row above, as Excel stores a merged "Validity" over From/To).
 */
function mapHeaders(headers: string[], groupRow: string[] = []): Partial<Record<keyof typeof ALIASES, number>> {
  const out: Partial<Record<keyof typeof ALIASES, number>> = {};
  let group = "";
  headers.forEach((h, i) => {
    if ((groupRow[i] ?? "").trim()) group = groupRow[i];
    const keys = [headerKey(h), headerKey(`${group} ${h}`)];
    for (const [field, aliases] of Object.entries(ALIASES) as [keyof typeof ALIASES, readonly string[]][]) {
      if (out[field] === undefined && keys.some((k) => aliases.includes(k))) out[field] = i;
    }
  });
  return out;
}

// The title row names the list; a file for another list is refused (wrong file for this registry).
const TITLES: Record<SebiRegistryId, RegExp> = {
  sebi_ia: /^investment advis[eo]rs?$/i,
  sebi_ra: /^research analysts?$/i,
  sebi_pms: /^(registered )?portfolio managers?$/i,
  sebi_broker: /^(registered )?stock brokers?( in [a-z ]+ segment)?$/i,
};
const TITLE_RE = /^(.+?) as on ([A-Za-z]{3,9}\.? \d{1,2},? \d{4})$/;

interface SkipRule { reason: string; test: (reg: string, name: string) => boolean }
function skipRules(registry: SebiRegistryId): SkipRule[] {
  const f = exceptionsFile as {
    skip_patterns: Partial<Record<SebiRegistryId, { pattern: string; reason: string }[]>>;
    skip_rows: Partial<Record<SebiRegistryId, { reg_no: string; name: string; reason: string }[]>>;
  };
  return [
    ...(f.skip_patterns[registry] ?? []).map((p) => ({ reason: p.reason, test: (reg: string) => new RegExp(p.pattern).test(reg) })),
    ...(f.skip_rows[registry] ?? []).map((r) => ({ reason: r.reason, test: (reg: string, name: string) => reg === r.reg_no && name === r.name })),
  ];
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

const OPEN_ENDED = /^\s*(-|na|n\/a|perpetual)\s*$/i;

/** dd/mm/yyyy, dd-mm-yyyy, yyyy-mm-dd, dd-Mon-yyyy, "Mon dd, yyyy". Anything else → null. */
export function parseIndianDate(v: string): string | null {
  const s = v.trim();
  if (!s || OPEN_ENDED.test(s)) return null;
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
  if (layout === "unknown") return failed(layout, "UNKNOWN_LAYOUT: neither an HTML table nor CSV");
  return parseSebiTable(layout === "html" ? parseHtmlTable(content) : parseCsv(content), registry, layout);
}

/** The SEBI .xls export (BIFF8, sheet "Data"). The title row is required and must name this list. */
export function parseSebiXls(bytes: Uint8Array, registry: SebiRegistryId): SebiParseResult {
  const t = readXlsSheet(bytes, "Data");
  if (!t.ok) return failed("xls", t.error);
  return parseSebiTable(t.rows.filter((r) => r.some((c) => c !== "")), registry, "xls");
}

const emptyReport = (layout: SebiParseResult["report"]["layout"]): SebiParseResult["report"] => ({
  parser: SEBI_PARSER_VERSION, layout, title: null, headers: [], rowCount: 0, duplicateRowsDropped: 0, mergedNames: 0, skipped: [], formatFailures: [], unparsedDates: 0, errors: [],
});

function failed(layout: SebiParseResult["report"]["layout"], msg: string, partial: Partial<SebiParseResult["report"]> = {}): SebiParseResult {
  return {
    ok: false,
    rows: [],
    formatCheckPassed: false,
    extractorVersion: EXTRACTOR_VERSION,
    publisherAsOf: null,
    report: { ...emptyReport(layout), ...partial, errors: [...(partial.errors ?? []), msg] },
  };
}

function parseSebiTable(table: string[][], registry: SebiRegistryId, layout: SebiParseResult["report"]["layout"]): SebiParseResult {
  const report = emptyReport(layout);
  const fail = (msg: string): SebiParseResult => failed(layout, msg, report);
  if (!EXCEPTIONS_HASH_OK) return fail("EXCEPTIONS_HASH_MISMATCH: data/registries/sebi_exceptions.json differs from data/manifest.json");

  const headerIdx = table.findIndex((r, i) => {
    const m = mapHeaders(r, table[i - 1]);
    return m.reg_no !== undefined && m.name !== undefined;
  });
  if (headerIdx < 0) return fail("HEADER_NOT_FOUND: need registration-number and name columns");

  let publisherAsOf: string | null = null;
  const titleCell = table.slice(0, headerIdx).flat().find((c) => TITLE_RE.test(c));
  if (titleCell) {
    const [, list, date] = titleCell.match(TITLE_RE)!;
    report.title = titleCell;
    if (!TITLES[registry].test(list.trim())) return fail(`TITLE_MISMATCH: the file is "${list.slice(0, 60)}", not ${registry}`);
    publisherAsOf = parseIndianDate(date);
    if (!publisherAsOf) return fail("TITLE_DATE_UNPARSED");
  } else if (layout === "xls") {
    return fail("TITLE_NOT_FOUND: expected '<list> as on <date>' above the header");
  }

  const headers = table[headerIdx];
  report.headers = headers;
  const col = mapHeaders(headers, table[headerIdx - 1]);
  const rules = skipRules(registry);
  const skipped = new Map<string, number>();
  const expectedPrefix = Object.entries(SEBI_PREFIX_REGISTRY).find(([, id]) => id === registry)?.[0];
  const byReg = new Map<string, SebiParsedRow>();

  table.slice(headerIdx + 1).forEach((r, i) => {
    const regRaw = (r[col.reg_no!] ?? "").replace(/\s+/g, "").toUpperCase();
    const name = (r[col.name!] ?? "").trim();
    if (!regRaw && !name) return; // blank spacer row
    const rule = rules.find((x) => x.test(regRaw, name));
    if (rule) {
      skipped.set(rule.reason, (skipped.get(rule.reason) ?? 0) + 1);
      return;
    }
    const fmt = regRaw.match(SEBI_REG_EXACT);
    if (!fmt || fmt[1] !== expectedPrefix) report.formatFailures.push({ row: headerIdx + 2 + i, value: regRaw.slice(0, 20) });
    if (!name) report.errors.push(`EMPTY_NAME at row ${headerIdx + 2 + i}`);
    if (name.includes("|")) report.errors.push(`NAME_CONTAINS_SEPARATOR at row ${headerIdx + 2 + i}`);
    const from = col.valid_from !== undefined ? r[col.valid_from] ?? "" : "";
    const to = col.valid_to !== undefined ? r[col.valid_to] ?? "" : "";
    const vf = parseIndianDate(from);
    const vt = parseIndianDate(to);
    // "Perpetual" (and "-", "NA") is a stated open end, not a date we failed to read.
    if (from && !vf && !OPEN_ENDED.test(from)) report.unparsedDates++;
    if (to && !vt && !OPEN_ENDED.test(to)) report.unparsedDates++;
    const row: SebiParsedRow = { reg_no: regRaw, name, category: CATEGORY[registry], valid_from: vf, valid_to: vt, name_normalised: nameTokens(name).join(" ") };
    const prev = byReg.get(regRaw);
    if (prev) {
      const prevNames = prev.name_normalised.split(SEBI_NAME_SEPARATOR);
      if (prev.name === row.name || (registry === "sebi_broker" && row.name_normalised !== "" && prevNames.includes(row.name_normalised))) {
        report.duplicateRowsDropped++;
      } else if (registry === "sebi_broker") {
        // Owner decision 2026-12-15: SEBI lists some broker numbers under different names on different
        // exchanges (renames, legal form). Keep every name; the check accepts a match on any one of them.
        if (prevNames.length === 1) report.mergedNames++;
        prev.name += SEBI_NAME_SEPARATOR + row.name;
        prev.name_normalised += SEBI_NAME_SEPARATOR + row.name_normalised;
        if (row.valid_from && (!prev.valid_from || row.valid_from < prev.valid_from)) prev.valid_from = row.valid_from;
      } else {
        report.errors.push(`CONFLICTING_DUPLICATE ${regRaw.slice(0, 20)}`);
      }
      return;
    }
    byReg.set(regRaw, row);
  });

  if (report.errors.some((e) => e.startsWith("CONFLICTING_DUPLICATE") || e.startsWith("EMPTY_NAME") || e.startsWith("NAME_CONTAINS_SEPARATOR"))) {
    return fail("ROW_ERRORS");
  }
  const rows = [...byReg.values()];
  report.rowCount = rows.length;
  report.skipped = [...skipped].map(([reason, count]) => ({ reason, count }));
  const formatCheckPassed = report.formatFailures.length === 0;
  if (report.formatFailures.length > 20) report.formatFailures = report.formatFailures.slice(0, 20);
  return { ok: true, rows, formatCheckPassed, extractorVersion: EXTRACTOR_VERSION, publisherAsOf, report };
}
