// Eval dataset schema and the §12.1a leakage pre-checks. Each pre-check must fail on a seeded overlap
// (§12.4 last bullet): shared library source group, equal library hash, a derived item whose
// source_group differs from its parent, equal tune/test text hashes, and an unlogged split change.
import { describe, expect, it } from "vitest";
import { EVAL_SETS, leakageChecks, parseEvalItems, splitHash, type EvalItem, type SplitFile, type SplitLock } from "../lib/eval/dataset";
import { loadEval } from "../lib/eval/load";
import { textHash } from "../lib/scripts/library";

const REG_EVAL = new Map([["src_eval_a", { url: "https://example.gov.in/a", pool: "eval" as const }], ["src_eval_b", { url: "https://example.gov.in/b", pool: "eval" as const }], ["src_lib", { url: "https://example.gov.in/lib", pool: "library" as const }]]);

function item(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "ev-scam-001",
    set: "scam",
    text: "Your electricity will be disconnected tonight, call 9XXXXXXXXX now.",
    lang: "en",
    input_type: "text",
    label: "scam",
    scam_type: "electricity_disconnect",
    source: "https://example.gov.in/a",
    source_group: "src_eval_a",
    label_provenance: "source_attested",
    derivation: "described_mo",
    notes: "",
    ...over,
  };
}
const parse = (rows: Record<string, unknown>[]) => parseEvalItems(rows.map((value, i) => ({ where: `t:${i + 1}`, value })), REG_EVAL);

describe("eval item schema (§12.1)", () => {
  it("accepts a valid source-attested scam item", () => {
    expect(parse([item()]).errors).toEqual([]);
  });
  it.each(["source_group", "label_provenance", "lang", "input_type", "label", "source", "notes"])("rejects an item without %s", (k) => {
    const r = item();
    delete r[k];
    expect(parse([r]).errors.join()).toMatch(k);
  });
  it("label_provenance is source_attested, human:<id> or pending:owner, nothing else (the system never labels)", () => {
    expect(parse([item({ label_provenance: "model" })]).errors).toHaveLength(1);
    expect(parse([item({ label_provenance: "llm:gemini" })]).errors).toHaveLength(1);
    expect(parse([item({ set: "benign", label: "benign", scam_type: null, label_provenance: "human:owner", source: "hand-written", source_group: "benign_otp", derivation: "hand_written" })]).errors).toEqual([]);
    expect(parse([item({ set: "benign", label: "benign", scam_type: null, label_provenance: "pending:owner", source: "hand-written", source_group: "benign_otp", derivation: "hand_written" })]).errors).toEqual([]);
  });
  it("source_attested needs a scam label, a URL from the eval pool, and source_group = that source's id", () => {
    expect(parse([item({ source: "https://example.gov.in/lib", source_group: "src_lib" })]).errors.join()).toMatch(/eval pool/);
    expect(parse([item({ source: "https://nowhere.example/x" })]).errors.join()).toMatch(/register/);
    expect(parse([item({ source_group: "src_eval_b" })]).errors.join()).toMatch(/source_group/);
    expect(parse([item({ label: "benign", scam_type: null, set: "benign" })]).errors.join()).toMatch(/source_attested/);
  });
  it("scam set uses a §6.7 type; novel set uses a type outside it; benign has no type", () => {
    expect(parse([item({ scam_type: "traffic_challan" })]).errors).toHaveLength(1);
    expect(parse([item({ set: "novel", scam_type: "traffic_challan" })]).errors).toEqual([]);
    expect(parse([item({ set: "novel", scam_type: "kyc_block" })]).errors).toHaveLength(1);
    expect(parse([item({ set: "benign", label: "benign", scam_type: "kyc_block", label_provenance: "pending:owner", source: "hand-written", source_group: "b", derivation: "hand_written" })]).errors).toHaveLength(1);
  });
  it("a screenshot needs image_path and derived_from (its source text); text and image are exclusive", () => {
    const parent = item();
    const shot = item({ id: "ev-scam-002", input_type: "screenshot", text: undefined, image_path: "screenshots/ev-scam-002.png", derived_from: "ev-scam-001" });
    expect(parse([parent, shot]).errors).toEqual([]);
    expect(parse([parent, { ...shot, derived_from: undefined }]).errors.join()).toMatch(/derived_from/);
    expect(parse([parent, { ...shot, text: "x".repeat(30) }]).errors).toHaveLength(1);
    expect(parse([parent, { ...shot, image_path: "../secret.png" }]).errors).toHaveLength(1);
  });
  it("a split message carries parts whose join is its text", () => {
    const parts = ["Hello sir, electricity office here.", "Your bill is not updated.", "Power cut tonight 9.30, call 9XXXXXXXXX"];
    expect(parse([item({ set: "adversarial", adversarial_kind: "split_message", label_provenance: "pending:owner", parts, text: parts.join("\n") })]).errors).toEqual([]);
    expect(parse([item({ set: "adversarial", adversarial_kind: "split_message", label_provenance: "pending:owner", parts, text: "other" })]).errors).toHaveLength(1);
  });
  it("rejects duplicate ids", () => {
    expect(parse([item(), item()]).errors.join()).toMatch(/duplicate id/);
  });
});

describe("§12.1a leakage pre-checks (each fails on a seeded overlap)", () => {
  const lib = [{ id: "kyc_block-en-001", source_group: "src_lib", text: "Your KYC is pending, account will be blocked today.", scam_type: "kyc_block" }];
  const base = (): EvalItem[] =>
    parse([
      item(),
      item({ id: "ev-scam-002", text: "Pay the bill now or supply stops at 8 pm.", source: "https://example.gov.in/b", source_group: "src_eval_b" }),
    ]).items;
  const split: SplitFile = { proportion: "U16 proposal", groups: { src_eval_a: "test", src_eval_b: "tune" } };
  const lock = (s: SplitFile): SplitLock => ({ sha256: splitHash(s), frozen_at: "2026-12-11", changes: [] });

  it("passes on clean data", () => {
    expect(leakageChecks({ items: base(), library: lib, split, lock: lock(split) })).toEqual([]);
  });
  it("1: an eval item sharing a source_group with the library fails", () => {
    const items = base();
    items[0] = { ...items[0], source_group: "src_lib" };
    expect(leakageChecks({ items, library: lib, split: { ...split, groups: { ...split.groups, src_lib: "test" } }, lock: lock({ ...split, groups: { ...split.groups, src_lib: "test" } }) }).join()).toMatch(/shares source_group/);
  });
  it("1: an eval item whose normalised text equals a library row fails (case and spacing ignored)", () => {
    const items = base();
    items[0] = { ...items[0], text: "  YOUR KYC is pending,   account will be blocked today. " };
    expect(leakageChecks({ items, library: lib, split, lock: lock(split) }).join()).toMatch(/library row/);
  });
  it("1: a derived item whose source_group differs from its parent fails; so does a missing parent", () => {
    const items = base();
    items.push({ ...items[0], id: "ev-scam-003", text: undefined, input_type: "screenshot", image_path: "screenshots/ev-scam-003.png", derived_from: "ev-scam-001", source_group: "src_eval_b" });
    expect(leakageChecks({ items, library: lib, split, lock: lock(split) }).join()).toMatch(/differs from its parent/);
    items[2] = { ...items[2], source_group: "src_eval_a", derived_from: "ev-missing-999" };
    expect(leakageChecks({ items, library: lib, split, lock: lock(split) }).join()).toMatch(/parent .* does not exist/);
  });
  it("2: equal text hashes across tune and test fail (media items hash their source text)", () => {
    const items = base();
    items[1] = { ...items[1], text: items[0].text };
    expect(leakageChecks({ items, library: lib, split, lock: lock(split) }).join()).toMatch(/test item .* equals tune item/);
  });
  it("2: every source_group must be assigned in split.json", () => {
    expect(leakageChecks({ items: base(), library: lib, split: { ...split, groups: { src_eval_a: "test" } }, lock: lock({ ...split, groups: { src_eval_a: "test" } }) }).join()).toMatch(/not assigned/);
  });
  it("2: split.json changed after it was frozen, without a logged reason, fails; a logged change passes", () => {
    const moved: SplitFile = { ...split, groups: { src_eval_a: "tune", src_eval_b: "test" } };
    expect(leakageChecks({ items: base(), library: lib, split: moved, lock: lock(split) }).join()).toMatch(/split.json changed/);
    const logged: SplitLock = { ...lock(split), changes: [{ sha256: splitHash(moved), date: "2026-12-12", reason: "owner moved a group", seen_test_results: false }] };
    expect(leakageChecks({ items: base(), library: lib, split: moved, lock: logged })).toEqual([]);
  });
  it("held-out novel types must not appear in the library", () => {
    const items = [...base(), parse([item({ id: "ev-novel-001", set: "novel", scam_type: "traffic_challan", text: "Unpaid challan, pay now at [link]" })]).items[0]];
    const sp: SplitFile = split;
    expect(leakageChecks({ items, library: [...lib, { id: "x-en-001", source_group: "src_lib", text: "challan text here for test", scam_type: "traffic_challan" }], split: sp, lock: lock(sp) }).join()).toMatch(/novel type/);
  });
  it("hash agrees with the library's textHash", () => {
    expect(textHash("A  b")).toBe(textHash("a b"));
  });
});

describe("committed eval dataset (§12.1 sizes and mix, §12.1a clean)", () => {
  const ev = loadEval();
  const of = (set: string) => ev.items.filter((i) => i.set === set);
  const fam = (l: string) => (l === "hi" || l === "hinglish" ? "hi" : l === "ta" || l === "tanglish" ? "ta" : "en");
  it("parses with no errors and every screenshot is rendered", () => {
    expect(ev.errors).toEqual([]);
  });
  it("300–500 items; scam 200–300, benign 100–150, adversarial ≥ 50, novel ≥ 30", () => {
    expect(ev.items.length).toBeGreaterThanOrEqual(300);
    expect(ev.items.length).toBeLessThanOrEqual(500);
    expect(of("scam").length).toBeGreaterThanOrEqual(200);
    expect(of("scam").length).toBeLessThanOrEqual(300);
    expect(of("benign").length).toBeGreaterThanOrEqual(100);
    expect(of("adversarial").length).toBeGreaterThanOrEqual(50);
    expect(of("novel").length).toBeGreaterThanOrEqual(30);
  });
  it("scam split: all 12 types, ≥ 30% Hindi/Hinglish, ≥ 20% Tamil/Tanglish, ≥ 25% screenshots", () => {
    const s = of("scam");
    expect(new Set(s.map((i) => i.scam_type)).size).toBe(12);
    expect(s.filter((i) => fam(i.lang) === "hi").length / s.length).toBeGreaterThanOrEqual(0.3);
    expect(s.filter((i) => fam(i.lang) === "ta").length / s.length).toBeGreaterThanOrEqual(0.2);
    expect(s.filter((i) => i.input_type === "screenshot").length / s.length).toBeGreaterThanOrEqual(0.25);
  });
  it("no hand-written item is source_attested; benign and adversarial labels wait for the owner or a named person", () => {
    for (const i of [...of("benign"), ...of("adversarial")]) expect(i.label_provenance, i.id).not.toBe("source_attested");
  });
  it("leakage pre-checks pass and the split is frozen (split.lock.json)", () => {
    expect(ev.lock).not.toBeNull();
    expect(leakageChecks({ items: ev.items, library: ev.library, split: ev.split, lock: ev.lock! })).toEqual([]);
  });
  it("every scam type, novel type and set has test items", () => {
    const test = ev.items.filter((i) => ev.split.groups[i.source_group] === "test");
    for (const set of EVAL_SETS) expect(test.some((i) => i.set === set), set).toBe(true);
    for (const t of new Set(ev.items.filter((i) => i.label === "scam").map((i) => i.scam_type))) expect(test.some((i) => i.scam_type === t), String(t)).toBe(true);
  });
});
