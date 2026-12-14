// Eval dataset (spec §12.1) and the §12.1a leakage pre-checks. `npm run eval` runs leakageChecks first
// and stops on any violation. Labels come from a source (source_attested) or a named person (human:<id>);
// hand-written items wait as pending:owner until the owner confirms them. The system never labels.

import { createHash } from "node:crypto";
import { z } from "zod";
import { SCAM_TYPES, textHash, type SourceRegister } from "../scripts/library";

export const EVAL_SETS = ["scam", "benign", "adversarial", "novel"] as const;
export const EVAL_LANGS = ["en", "hi", "ta", "hinglish", "tanglish"] as const;
export const ADVERSARIAL_KINDS = ["injection", "obfuscation", "mixed_script", "split_message", "paraphrase", "misread_value", "blurry"] as const;
const SCAM_TYPE_SET = new Set<string>(SCAM_TYPES);

const LabelProvenance = z.union([z.literal("source_attested"), z.literal("pending:owner"), z.string().regex(/^human:[a-z0-9_-]{1,40}$/)]);

const EvalItemSchema = z
  .object({
    id: z.string().regex(/^ev-[a-z]+-\d{3}$/),
    set: z.enum(EVAL_SETS),
    text: z.string().min(2).max(4000).optional(),
    parts: z.array(z.string().min(2).max(2000)).min(2).max(5).optional(),
    image_path: z.string().regex(/^screenshots\/[a-z0-9-]+\.png$/).optional(),
    audio_path: z.string().regex(/^audio\/[a-z0-9-]+\.(ogg|mp3)$/).optional(),
    render: z.object({ blur: z.boolean() }).strict().optional(),
    lang: z.enum(EVAL_LANGS),
    input_type: z.enum(["text", "screenshot", "voice"]),
    label: z.enum(["scam", "benign"]),
    scam_type: z.string().regex(/^[a-z_]+$/).nullable(),
    source: z.string().min(1),
    source_group: z.string().regex(/^[a-z0-9_]+$/),
    derived_from: z.string().optional(),
    label_provenance: LabelProvenance,
    derivation: z.enum(["quoted_sample", "described_mo", "hand_written", "perturbation", "render"]),
    adversarial_kind: z.enum(ADVERSARIAL_KINDS).optional(),
    /** Ids of eval items this is a part of / relates to; informational. */
    notes: z.string(),
  })
  .strict();

export type EvalItem = z.infer<typeof EvalItemSchema>;
export interface EvalRegisterEntry {
  url: string;
  pool: "library" | "eval";
}

export function evalRegister(register: SourceRegister): Map<string, EvalRegisterEntry> {
  return new Map(register.entries.map((s) => [s.id, { url: s.url, pool: s.pool }]));
}

function itemRules(it: EvalItem, reg: Map<string, EvalRegisterEntry>): string[] {
  const e: string[] = [];
  const media = [it.text, it.image_path, it.audio_path].filter((v) => v !== undefined).length;
  if (media !== 1) e.push("exactly one of text, image_path, audio_path");
  if (it.input_type === "text" && it.text === undefined) e.push("input_type text needs text");
  if (it.input_type === "screenshot" && it.image_path === undefined) e.push("input_type screenshot needs image_path");
  if (it.input_type === "voice" && it.audio_path === undefined) e.push("input_type voice needs audio_path");
  if (it.input_type !== "text" && !it.derived_from) e.push("a media item needs derived_from (the item whose text it renders)");
  if (it.parts && (it.adversarial_kind !== "split_message" || it.text !== it.parts.join("\n"))) e.push("parts only on split_message items, joined by newline into text");
  if (it.adversarial_kind === "split_message" && !it.parts) e.push("split_message needs parts");
  if ((it.set === "adversarial") !== (it.adversarial_kind !== undefined)) e.push("adversarial_kind is set exactly on adversarial items");
  if (it.set === "scam" && (it.label !== "scam" || !it.scam_type || !SCAM_TYPE_SET.has(it.scam_type))) e.push("scam set: label scam and a §6.7 scam_type");
  if (it.set === "novel" && (it.label !== "scam" || !it.scam_type || SCAM_TYPE_SET.has(it.scam_type))) e.push("novel set: label scam and a scam_type outside §6.7 (held out of the library)");
  if (it.set === "benign" && it.label !== "benign") e.push("benign set: label benign");
  if (it.label === "benign" && it.scam_type !== null) e.push("benign items have scam_type null");
  if (it.label === "scam" && !it.scam_type) e.push("scam items need scam_type");
  if (it.label_provenance === "source_attested") {
    if (it.label !== "scam") e.push("source_attested only for scam labels (an advisory calls it a scam)");
    const src = [...reg.entries()].find(([, v]) => v.url === it.source);
    if (!src) e.push(`source ${it.source} is not in the source register`);
    else {
      if (src[1].pool !== "eval") e.push("source_attested items must cite an eval pool source (§12.1a)");
      if (it.source_group !== src[0] && it.derivation !== "render" && it.derivation !== "perturbation") e.push(`source_group must be the source id ${src[0]}`);
    }
  }
  return e;
}

export function parseEvalItems(inputs: { where: string; value: unknown }[], reg: Map<string, EvalRegisterEntry>): { items: EvalItem[]; errors: string[] } {
  const items: EvalItem[] = [];
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const { where, value } of inputs) {
    const p = EvalItemSchema.safeParse(value);
    if (!p.success) {
      errors.push(`${where}: ${p.error.issues.map((i) => `${i.path.join(".") || "(row)"}: ${i.message}`).join("; ")}`);
      continue;
    }
    const rules = itemRules(p.data, reg);
    if (ids.has(p.data.id)) rules.push(`duplicate id ${p.data.id}`);
    ids.add(p.data.id);
    if (rules.length) errors.push(`${where} (${p.data.id}): ${rules.join("; ")}`);
    else items.push(p.data);
  }
  return { items, errors };
}

// ---------------------------------------------------------------- split.json and its lock

export const SplitFileSchema = z
  .object({
    proportion: z.string(),
    groups: z.record(z.string(), z.enum(["tune", "test"])),
  })
  .strict();
export type SplitFile = z.infer<typeof SplitFileSchema>;

export const SplitLockSchema = z
  .object({
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    frozen_at: z.string(),
    changes: z.array(z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), date: z.string(), reason: z.string().min(5), seen_test_results: z.boolean() }).strict()),
  })
  .strict();
export type SplitLock = z.infer<typeof SplitLockSchema>;

/** Canonical hash of a split (sorted groups), so formatting doesn't count as a change. */
export function splitHash(split: SplitFile): string {
  const groups = Object.fromEntries(Object.entries(split.groups).sort(([a], [b]) => a.localeCompare(b)));
  return createHash("sha256").update(JSON.stringify({ proportion: split.proportion, groups })).digest("hex");
}

// ---------------------------------------------------------------- leakage pre-checks

export interface LibraryRef {
  id: string;
  source_group: string;
  text: string;
  scam_type: string;
}

/** The text an item was made from: its own, or (media) its nearest ancestor's. */
export function sourceText(it: EvalItem, byId: Map<string, EvalItem>): string | undefined {
  let cur: EvalItem | undefined = it;
  for (let depth = 0; cur && depth < 10; depth++) {
    if (cur.text !== undefined) return cur.text;
    cur = cur.derived_from ? byId.get(cur.derived_from) : undefined;
  }
  return undefined;
}

export function leakageChecks(a: { items: EvalItem[]; library: LibraryRef[]; split: SplitFile; lock: SplitLock }): string[] {
  const v: string[] = [];
  const byId = new Map(a.items.map((i) => [i.id, i]));
  const libGroups = new Set(a.library.map((r) => r.source_group));
  const libHashes = new Map(a.library.map((r) => [textHash(r.text), r.id]));
  const libTypes = new Set(a.library.map((r) => r.scam_type));

  for (const it of a.items) {
    if (libGroups.has(it.source_group)) v.push(`1: ${it.id} shares source_group ${it.source_group} with the script library`);
    const t = sourceText(it, byId);
    if (t === undefined) v.push(`1: ${it.id} has no source text`);
    else if (libHashes.has(textHash(t))) v.push(`1: ${it.id} text equals library row ${libHashes.get(textHash(t))}`);
    if (it.derived_from) {
      const parent = byId.get(it.derived_from);
      if (!parent) v.push(`1: ${it.id}: parent ${it.derived_from} does not exist`);
      else if (parent.source_group !== it.source_group) v.push(`1: ${it.id} source_group ${it.source_group} differs from its parent ${parent.id} (${parent.source_group})`);
    }
    if (it.set === "novel" && it.scam_type && libTypes.has(it.scam_type)) v.push(`1: ${it.id}: novel type ${it.scam_type} is in the script library`);
    if (!(it.source_group in a.split.groups)) v.push(`2: source_group ${it.source_group} (${it.id}) is not assigned in split.json`);
  }

  const tuneHashes = new Map<string, string>();
  for (const it of a.items) {
    if (a.split.groups[it.source_group] !== "tune") continue;
    const t = sourceText(it, byId);
    if (t !== undefined) tuneHashes.set(textHash(t), it.id);
  }
  for (const it of a.items) {
    if (a.split.groups[it.source_group] !== "test") continue;
    const t = sourceText(it, byId);
    const hit = t === undefined ? undefined : tuneHashes.get(textHash(t));
    if (hit) v.push(`2: test item ${it.id} text equals tune item ${hit}`);
  }

  const h = splitHash(a.split);
  if (h !== a.lock.sha256 && !a.lock.changes.some((c) => c.sha256 === h)) v.push("2: split.json changed after it was frozen, with no logged reason in split.lock.json");
  return v;
}
