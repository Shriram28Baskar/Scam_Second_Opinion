// Reads eval/dataset (items, split.json, split.lock.json) from disk for `npm run eval` and tests.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readJsonl, loadLibrary } from "../scripts/load";
import { evalRegister, parseEvalItems, SplitFileSchema, SplitLockSchema, type EvalItem, type LibraryRef, type SplitFile, type SplitLock } from "./dataset";

const ROOT = join(import.meta.dirname, "..", "..");
export const DATASET_DIR = "eval/dataset";

export interface LoadedEval {
  items: EvalItem[];
  errors: string[];
  split: SplitFile;
  lock: SplitLock | null;
  library: LibraryRef[];
}

/** allowMissingAudio: only for scripts/render-voice.mts, which renders the missing files. */
export function loadEval(root: string = ROOT, opts: { allowMissingAudio?: boolean } = {}): LoadedEval {
  const lib = loadLibrary(root);
  const dir = join(root, DATASET_DIR);
  const inputs: { where: string; value: unknown }[] = [];
  const errors: string[] = [...lib.errors.map((e) => `library: ${e}`)];
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort()) {
    const r = readJsonl(join(dir, f), `${DATASET_DIR}/${f}`);
    inputs.push(...r.inputs);
    errors.push(...r.errors);
  }
  const parsed = parseEvalItems(inputs, evalRegister(lib.register));
  errors.push(...parsed.errors);
  for (const it of parsed.items) {
    if (it.image_path && !existsSync(join(dir, it.image_path))) errors.push(`${it.id}: ${it.image_path} not rendered (run scripts/render-screenshots.ps1)`);
    if (it.audio_path && !opts.allowMissingAudio && !existsSync(join(dir, it.audio_path))) errors.push(`${it.id}: ${it.audio_path} not rendered (run npm run eval:voice)`);
  }
  const split = SplitFileSchema.parse(JSON.parse(readFileSync(join(dir, "split.json"), "utf8")));
  const lockPath = join(dir, "split.lock.json");
  const lock = existsSync(lockPath) ? SplitLockSchema.parse(JSON.parse(readFileSync(lockPath, "utf8"))) : null;
  const library = lib.rows.map((r) => ({ id: r.id, source_group: r.source_group, text: r.text, scam_type: r.scam_type }));
  return { items: parsed.items, errors, split, lock, library };
}
