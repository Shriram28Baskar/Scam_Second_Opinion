// Owner review sheet for hand-written eval items (spec §12.1: labels are never produced by this system).
// The sheet shows each pending item and the author's intended label; the owner writes scam, benign or
// drop in owner_label. applyReview only transcribes those answers (human:<reviewer>); a blank row stays pending.

import { SCAM_TYPES } from "../scripts/library";
import { sourceText, type EvalItem } from "./dataset";

export const REVIEW_COLUMNS = ["id", "set", "kind", "lang", "input_type", "intended_label", "scam_type", "source_group", "text", "owner_label", "owner_scam_type", "owner_notes"] as const;
export type ReviewRow = Record<(typeof REVIEW_COLUMNS)[number], string>;

export function reviewSheet(items: EvalItem[]): ReviewRow[] {
  const byId = new Map(items.map((i) => [i.id, i]));
  return items
    .filter((i) => i.label_provenance === "pending:owner")
    .map((i) => ({
      id: i.id,
      set: i.set,
      kind: i.adversarial_kind ?? i.derivation,
      lang: i.lang,
      input_type: i.input_type,
      intended_label: i.label,
      scam_type: i.scam_type ?? "",
      source_group: i.source_group,
      text: (i.input_type === "text" ? "" : `[${i.input_type} of ${i.derived_from}${i.render?.blur ? ", blurred" : ""}] `) + (sourceText(i, byId) ?? ""),
      owner_label: "",
      owner_scam_type: "",
      owner_notes: "",
    }));
}

const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
export function toCsv(rows: ReviewRow[]): string {
  return [REVIEW_COLUMNS.join(","), ...rows.map((r) => REVIEW_COLUMNS.map((c) => cell(r[c])).join(","))].join("\r\n") + "\r\n";
}

/** RFC 4180 CSV (quoted fields may hold commas, quotes and newlines). A UTF-8 BOM is ignored. */
export function parseCsv(csv: string): ReviewRow[] {
  const src = csv.startsWith("\uFEFF") ? csv.slice(1) : csv;
  const records: string[][] = [];
  let field = "";
  let rec: string[] = [];
  let quoted = false;
  const endField = () => {
    rec.push(field);
    field = "";
  };
  const endRecord = () => {
    endField();
    records.push(rec);
    rec = [];
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") endField();
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      endRecord();
    } else field += ch;
  }
  if (quoted) throw new Error("CSV: unterminated quoted field");
  if (field !== "" || rec.length) endRecord();
  const [header, ...body] = records.filter((r) => !(r.length === 1 && r[0] === ""));
  if (!header || REVIEW_COLUMNS.some((c, i) => header[i] !== c)) throw new Error(`CSV: header must be ${REVIEW_COLUMNS.join(",")}`);
  return body.map((r) => Object.fromEntries(REVIEW_COLUMNS.map((c, i) => [c, r[i] ?? ""])) as ReviewRow);
}

export function applyReview(items: EvalItem[], rows: ReviewRow[], reviewer: string): { items: EvalItem[]; errors: string[]; confirmed: number; dropped: number } {
  const errors: string[] = [];
  if (!/^[a-z0-9_-]{1,40}$/.test(reviewer)) errors.push("reviewer id: lowercase letters, digits, _ or -");
  const byId = new Map(items.map((i) => [i.id, i]));
  const changes = new Map<string, EvalItem | null>();
  for (const r of rows) {
    const answer = r.owner_label.trim().toLowerCase();
    if (answer === "") continue;
    const it = byId.get(r.id);
    if (!it) {
      errors.push(`${r.id}: not in the dataset`);
      continue;
    }
    if (it.label_provenance !== "pending:owner") {
      errors.push(`${r.id}: not pending (${it.label_provenance}); the sheet only confirms pending labels`);
      continue;
    }
    if (answer === "drop") {
      changes.set(it.id, null);
      continue;
    }
    if (answer !== "scam" && answer !== "benign") {
      errors.push(`${r.id}: owner_label must be scam, benign, drop or blank (got "${r.owner_label}")`);
      continue;
    }
    if ((it.set === "scam" || it.set === "novel") && answer === "benign") {
      errors.push(`${r.id}: a ${it.set}-set item marked benign; drop it or move it by hand`);
      continue;
    }
    if (it.set === "benign" && answer === "scam") {
      errors.push(`${r.id}: a benign-set item marked scam; drop it or move it by hand`);
      continue;
    }
    const type = answer === "benign" ? null : r.owner_scam_type.trim() || it.scam_type;
    if (answer === "scam" && (!type || (it.set !== "novel" && !(SCAM_TYPES as readonly string[]).includes(type)))) {
      errors.push(`${r.id}: marked scam: give a §6.7 owner_scam_type`);
      continue;
    }
    changes.set(it.id, { ...it, label: answer, scam_type: type, label_provenance: `human:${reviewer}` });
  }
  if (errors.length) return { items, errors, confirmed: 0, dropped: 0 };
  const out: EvalItem[] = [];
  let confirmed = 0;
  let dropped = 0;
  for (const it of items) {
    const change = changes.get(it.id);
    if (change === undefined) out.push(it);
    else if (change === null) dropped++;
    else {
      out.push(change);
      confirmed++;
    }
  }
  // A render of a dropped parent can't be evaluated: report rather than silently orphan it.
  const kept = new Set(out.map((i) => i.id));
  for (const it of out) if (it.derived_from && !kept.has(it.derived_from)) errors.push(`${it.id}: its parent ${it.derived_from} was dropped; drop it too`);
  return errors.length ? { items, errors, confirmed: 0, dropped: 0 } : { items: out, errors, confirmed, dropped };
}
