// Legacy Excel (.xls, BIFF8 in an OLE2 container) → a table of display strings, for the SEBI
// intermediary exports (IntmExportAction.do, read 2026-12-14). Used ONLY by the local ingest script
// (scripts/ingest-registry.mts); nothing in the deployed app imports lib/registry.
//
// SheetJS 0.20.3 from cdn.sheetjs.com (the npm "xlsx" package is stuck at 0.18.5 with known advisories),
// a devDependency pinned by integrity hash. The input is untrusted: only the OLE2 container is accepted
// (SheetJS would otherwise also parse CSV/HTML/XLSX handed to it under an .xls name), only the named
// sheet is parsed, and formulas, HTML and styles are not kept. Any read error is a parse failure.

import * as XLSX from "xlsx";

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export function isOle2(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && OLE2_MAGIC.every((b, i) => bytes[i] === b);
}

export type XlsTable = { ok: true; rows: string[][] } | { ok: false; error: string };

/** Rows of the sheet `sheetName` as trimmed display strings (what a person sees in Excel). */
export function readXlsSheet(bytes: Uint8Array, sheetName: string): XlsTable {
  if (!isOle2(bytes)) return { ok: false, error: "NOT_OLE2_XLS: not a legacy .xls file" };
  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(bytes, {
      type: "array",
      sheets: sheetName,
      dense: true,
      cellFormula: false,
      cellHTML: false,
      cellStyles: false,
      cellDates: false,
      bookVBA: false,
    });
  } catch (e) {
    return { ok: false, error: `XLS_READ_FAILED: ${e instanceof Error ? e.message.slice(0, 120) : "unknown"}` };
  }
  const ws = wb.Sheets[sheetName];
  if (!ws) return { ok: false, error: `SHEET_NOT_FOUND: expected a sheet named "${sheetName}"` };
  const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: false, defval: "", blankrows: false });
  return { ok: true, rows: aoa.map((r) => r.map((c) => String(c ?? "").replace(/\s+/g, " ").trim())) };
}
