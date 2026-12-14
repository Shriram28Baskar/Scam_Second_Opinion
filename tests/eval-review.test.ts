// Owner review sheet: the system proposes nothing beyond the author's intended label; only the owner's
// answers turn pending:owner into human:owner. Rows the owner leaves blank stay pending.
import { describe, expect, it } from "vitest";
import { applyReview, parseCsv, reviewSheet, toCsv } from "../lib/eval/review";
import type { EvalItem } from "../lib/eval/dataset";

const benign = (id: string, over: Partial<EvalItem> = {}): EvalItem => ({
  id, set: "benign", text: `Your OTP is 1234, do not share, "quoted", comma`, lang: "en", input_type: "text", label: "benign", scam_type: null,
  source: "hand-written", source_group: "benign_bank_otp", label_provenance: "pending:owner", derivation: "hand_written", notes: "", ...over,
});

describe("review sheet", () => {
  it("lists only pending items, with source text for renders, and round-trips through CSV (quotes, commas, newlines)", () => {
    const items = [benign("ev-benign-001"), benign("ev-benign-002", { label_provenance: "human:owner" }), benign("ev-benign-003", { text: "line1\nline2" })];
    const rows = reviewSheet(items);
    expect(rows.map((r) => r.id)).toEqual(["ev-benign-001", "ev-benign-003"]);
    const back = parseCsv(toCsv(rows));
    expect(back[0]).toMatchObject({ id: "ev-benign-001", text: items[0].text, owner_label: "" });
    expect(back[1].text).toBe("line1\nline2");
  });
  it("confirming sets human:<reviewer>; blank stays pending; drop removes; a flip that breaks the set is an error and nothing changes", () => {
    const items = [benign("ev-benign-001"), benign("ev-benign-002"), benign("ev-benign-003"), benign("ev-benign-004")];
    const sheet = reviewSheet(items).map((r) => ({ ...r }));
    sheet[0].owner_label = "benign";
    sheet[2].owner_label = "drop";
    const ok = applyReview(items, sheet, "owner");
    expect(ok.errors).toEqual([]);
    expect(ok.items.find((i) => i.id === "ev-benign-001")!.label_provenance).toBe("human:owner");
    expect(ok.items.find((i) => i.id === "ev-benign-002")!.label_provenance).toBe("pending:owner");
    expect(ok.items.some((i) => i.id === "ev-benign-003")).toBe(false);
    sheet[3].owner_label = "scam";
    sheet[3].owner_scam_type = "kyc_block"; // a valid type, so only the benign-set rule can refuse it
    const bad = applyReview(items, sheet, "owner");
    expect(bad.errors.join()).toMatch(/ev-benign-004: a benign-set item marked scam/);
    expect(bad.items).toBe(items);
  });
  it("rejects unknown answers and unknown ids", () => {
    const items = [benign("ev-benign-001")];
    expect(applyReview(items, [{ ...reviewSheet(items)[0], owner_label: "maybe" }], "owner").errors).toHaveLength(1);
    expect(applyReview(items, [{ ...reviewSheet(items)[0], id: "ev-benign-999", owner_label: "benign" }], "owner").errors).toHaveLength(1);
  });
  it("an adversarial flip is allowed (its set does not fix the label)", () => {
    const adv = benign("ev-adv-001", { set: "adversarial", adversarial_kind: "mixed_script" });
    const r = applyReview([adv], [{ ...reviewSheet([adv])[0], owner_label: "scam", owner_scam_type: "kyc_block" }], "owner");
    expect(r.errors).toEqual([]);
    expect(r.items[0]).toMatchObject({ label: "scam", scam_type: "kyc_block", label_provenance: "human:owner" });
  });
  it("refuses benign on a scam or novel item, and any row for an item that is not pending (source_attested stays)", () => {
    const sc = benign("ev-scam-001", { set: "scam", label: "scam", scam_type: "kyc_block", label_provenance: "pending:owner" });
    expect(applyReview([sc], [{ ...reviewSheet([sc])[0], owner_label: "benign" }], "owner").errors.join()).toMatch(/ev-scam-001/);
    const attested = benign("ev-scam-002", { set: "scam", label: "scam", scam_type: "kyc_block", label_provenance: "source_attested", source: "https://x" });
    const row = { ...reviewSheet([sc])[0], id: "ev-scam-002", owner_label: "scam" };
    const r = applyReview([attested], [row], "owner");
    expect(r.errors.join()).toMatch(/not pending/);
    expect(r.items[0].label_provenance).toBe("source_attested");
  });
});
