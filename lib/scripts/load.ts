// Reads the committed script library (data/scripts/*.jsonl) and the source register
// (data/sources/advisories.json) from disk. Used by the seed/embed script, the eval and tests;
// the server never reads these files (it uses data/scripts/compiled.json).

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseScriptRows, parseSourceRegister, type RowInput, type ScriptRow, type SourceRegister } from "./library";

const ROOT = join(import.meta.dirname, "..", "..");

export function loadRegister(root: string = ROOT): SourceRegister {
  return parseSourceRegister(JSON.parse(readFileSync(join(root, "data/sources/advisories.json"), "utf8")));
}

/** Parse every JSONL line. A line that is not JSON is an error, never skipped. */
export function readJsonl(path: string, label: string): { inputs: RowInput[]; errors: string[] } {
  const inputs: RowInput[] = [];
  const errors: string[] = [];
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  lines.forEach((line, i) => {
    if (line.trim() === "") return;
    try {
      inputs.push({ where: `${label}:${i + 1}`, value: JSON.parse(line) });
    } catch (e) {
      errors.push(`${label}:${i + 1}: not valid JSON (${e instanceof Error ? e.message : String(e)})`);
    }
  });
  return { inputs, errors };
}

export function loadLibrary(root: string = ROOT): { rows: ScriptRow[]; errors: string[]; register: SourceRegister } {
  const register = loadRegister(root);
  const dir = join(root, "data/scripts");
  const inputs: RowInput[] = [];
  const errors: string[] = [];
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort()) {
    const r = readJsonl(join(dir, f), `data/scripts/${f}`);
    inputs.push(...r.inputs);
    errors.push(...r.errors);
  }
  const parsed = parseScriptRows(inputs, register);
  return { rows: parsed.rows, errors: [...errors, ...parsed.errors], register };
}
