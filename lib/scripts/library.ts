// Scam-script library rows and the source register they cite (spec §6.3a.10, §6.7, §12.1a).
//
// Rules enforced here, at seed time (a row that breaks one is rejected, never repaired):
// - every row carries source_url, source_tier, source_group, paraphrased, source_retrieved_at, and
//   a licence when it is SYNTHETIC or dataset-derived (§6.3a.10; 0006 scam_scripts_synthetic_licence);
// - source_url must be the URL of a source-register entry that was actually read (no invented URLs),
//   and that entry must belong to the library pool, so the eval stays source-disjoint (§12.1a item 1);
// - derivation "described_mo" (a message we wrote from an advisory's description of a scam) is SYNTHETIC:
//   it is not an observation of a real scam message, so C9/C11 cap it at MEDIUM. Only "quoted_sample"
//   (a paraphrase of a sample message the source itself quotes) inherits the source's tier.
// The register's `verification_status` is a person's call: this code never sets it.

import { createHash } from "node:crypto";
import { z } from "zod";
import { normalizeText } from "../pipeline/normalize";

export const SCAM_TYPES = [
  "stock_tip_group",
  "digital_arrest",
  "kyc_block",
  "family_new_number",
  "task_job_scam",
  "electricity_disconnect",
  "parcel_customs",
  "romance_grooming",
  "loan_app",
  "refund_reversal",
  "lottery_prize",
  "forex_crypto_platform",
] as const;
export type ScamType = (typeof SCAM_TYPES)[number];

export const SCRIPT_TIERS = ["PRIMARY_OFFICIAL", "SECONDARY_REPORTING", "SYNTHETIC"] as const;
export type ScriptTier = (typeof SCRIPT_TIERS)[number];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD");
const httpsUrl = z.string().min(1).refine((u) => URL.canParse(u) && new URL(u).protocol === "https:", "must be an https URL");

const SourceEntrySchema = z
  .object({
    id: z.string().regex(/^[a-z0-9_]+$/),
    url: httpsUrl,
    title: z.string().min(1),
    publisher: z.string().min(1),
    published: z.string().nullable(),
    retrieved_at: isoDate,
    tier: z.enum(["PRIMARY_OFFICIAL", "SECONDARY_REPORTING"]),
    pool: z.enum(["library", "eval"]),
    read_via: z.string().min(1),
    excerpts: z.array(z.string().min(1)).min(1),
    notes: z.string(),
    verification_status: z.enum(["unverified", "verified"]).default("unverified"),
    verified_by: z.string().nullable().default(null),
    verified_at: z.string().nullable().default(null),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.verification_status === "verified" && (!s.verified_by || !s.verified_at)) {
      ctx.addIssue({ code: "custom", message: "verified requires verified_by and verified_at, set by a person" });
    }
  });
export type SourceEntry = z.infer<typeof SourceEntrySchema>;

export interface SourceRegister {
  byId: Map<string, SourceEntry>;
  entries: SourceEntry[];
}

export function parseSourceRegister(raw: unknown): SourceRegister {
  const parsed = z.object({ sources: z.array(SourceEntrySchema) }).passthrough().parse(raw);
  const byId = new Map<string, SourceEntry>();
  const urls = new Set<string>();
  for (const s of parsed.sources) {
    if (byId.has(s.id)) throw new Error(`source register: duplicate id ${s.id}`);
    if (urls.has(s.url)) throw new Error(`source register: duplicate url ${s.url}`);
    byId.set(s.id, s);
    urls.add(s.url);
  }
  return { byId, entries: parsed.sources };
}

const ScriptRowSchema = z
  .object({
    id: z.string().regex(/^[a-z_]+-(en|hi|ta)-\d{3}$/, "id must look like <type>-<lang>-NNN"),
    scam_type: z.enum(SCAM_TYPES),
    lang: z.enum(["en", "hi", "ta"]),
    text: z.string().trim().min(20).max(2000),
    tactics: z.array(z.string().regex(/^[A-Z_]+$/)).default([]),
    source_url: httpsUrl,
    source_group: z.string().min(1),
    source_tier: z.enum(SCRIPT_TIERS),
    derivation: z.enum(["quoted_sample", "described_mo"]),
    paraphrased: z.boolean(),
    source_retrieved_at: isoDate,
    licence: z.string().min(1).nullable().optional(),
    dataset: z.boolean().optional(),
    notes: z.string().optional(),
  })
  .strict();
export type ScriptRow = z.infer<typeof ScriptRowSchema>;

/** Case-, space- and zero-width-insensitive hash of a text (§12.1a "normalised-text hash"). */
export function textHash(text: string): string {
  const canon = normalizeText(text).toLowerCase().replace(/\s+/g, " ").trim();
  return createHash("sha256").update(canon).digest("hex");
}

export interface RowInput {
  where: string;
  value: unknown;
}

/** Validate every row; return the valid ones and one message per problem. Callers must fail on any error. */
export function parseScriptRows(inputs: RowInput[], register: SourceRegister): { rows: ScriptRow[]; errors: string[] } {
  const rows: ScriptRow[] = [];
  const errors: string[] = [];
  const ids = new Set<string>();
  const texts = new Map<string, string>();
  for (const { where, value } of inputs) {
    const r = ScriptRowSchema.safeParse(value);
    if (!r.success) {
      for (const issue of r.error.issues) errors.push(`${where}: ${issue.path.join(".") || "row"}: ${issue.message}`);
      continue;
    }
    const row = r.data;
    const problems: string[] = [];
    const src = register.byId.get(row.source_group);
    if (!src) problems.push(`source_group '${row.source_group}' is not in the source register`);
    else {
      if (src.url !== row.source_url) problems.push(`source_url does not match the register entry for '${row.source_group}'`);
      if (src.pool !== "library") problems.push(`source '${row.source_group}' belongs to the ${src.pool} pool, not the library pool`);
      if (row.derivation === "quoted_sample" && row.source_tier !== src.tier) problems.push(`source_tier ${row.source_tier} must equal the source's tier ${src.tier} for a quoted sample`);
    }
    if (row.derivation === "described_mo" && row.source_tier !== "SYNTHETIC") problems.push("a script written from a described modus operandi must be SYNTHETIC");
    if ((row.source_tier === "SYNTHETIC" || row.dataset) && !row.licence) problems.push("licence is required for SYNTHETIC and dataset-derived rows");
    if (!row.id.startsWith(`${row.scam_type}-${row.lang}-`)) problems.push("id must start with <scam_type>-<lang>-");
    if (ids.has(row.id)) problems.push(`duplicate id ${row.id}`);
    const h = textHash(row.text);
    if (texts.has(h)) problems.push(`duplicate text (same normalised text as ${texts.get(h)})`);
    if (problems.length) {
      for (const p of problems) errors.push(`${where}: ${p}`);
      continue;
    }
    ids.add(row.id);
    texts.set(h, row.id);
    rows.push(row);
  }
  return { rows, errors };
}

/** §6.3a.10: a hash over (id, text, source_tier) of all rows, independent of order. Recorded with each check. */
export function libraryVersion(rows: Pick<ScriptRow, "id" | "text" | "source_tier">[]): string {
  const canon = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((r) => [r.id, r.text, r.source_tier]);
  return `scripts-${createHash("sha256").update(JSON.stringify(canon)).digest("hex").slice(0, 16)}`;
}
