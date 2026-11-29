// M3 acceptance for screenshots (spec §14 M3; plan Day 2): 10 synthetic screenshot fixtures through
// the real channel core, with only vision, the LLM, the registry and RDAP/Safe Browsing faked.
// Per fixture: the confirm question is asked exactly when the verdict depends on a value read from
// the image (§6.3a.4, D3: V_unconfirmed ≠ V_confirmed), never HARD while unconfirmed (C3), the
// emergency replies before any question (§13 beat 4), and the expected verdict. Expected outcomes
// live in the fixture file with the spec rule they come from.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Precondition of fixtures 001/002 (see the fixture file): the owner has verified the SEBI entry.
// Simulated for that ONE source; no other fixture involves SEBI. Today's behaviour is pinned in
// tests/voice-channels.test.ts.
vi.mock("../data/registries/sources.json", async (importOriginal) => {
  const real = (await importOriginal()) as { default: { sources: Record<string, Record<string, unknown>> } };
  const sources = { ...real.default.sources, sebi_register: { ...real.default.sources.sebi_register, verification_status: "verified", verified_by: "test:precondition", verified_at: "2026-11-29" } };
  return { default: { ...real.default, sources } };
});
import { handleIncoming, type CoreDeps } from "../lib/channels/core";
import { MemoryChannelStore } from "../lib/channels/memoryStore";
import { BUTTON_IDS, type Incoming, type Outgoing } from "../lib/channels/types";
import { DICTIONARIES } from "../lib/i18n";
import type { LlmProvider } from "../lib/llm/provider";
import { analyze } from "../lib/pipeline";
import { clearRdapCache } from "../lib/pipeline/checks/network";
import { inputRef } from "../lib/pipeline/checks/common";
import type { SebiRow } from "../lib/pipeline/checks/registry";
import { clearTacticCache } from "../lib/pipeline/tactics";
import type { AnalysisResult, Confirmation, Verdict } from "../lib/pipeline/types";
import { resetRateLimits } from "../lib/server/rateLimit";
import { deps, fakeFetch, FakeProvider, memoryRegistry, type FakeLlmOutput } from "./helpers";

interface Fixture {
  fixture_id: string;
  scenario_category: string;
  language: "en" | "hi" | "ta";
  on_screen: string;
  ocr_text: string;
  user_correction?: string;
  rdap_created?: Record<string, string>;
  fake_llm: FakeLlmOutput | "error";
  expected_classification: string;
  expected_unconfirmed?: Verdict;
  expected_classification_not?: Verdict[];
  expected_classification_before_answer_not?: Verdict[];
  expected_question_eligible?: boolean;
  expected_evidence: string[];
  expected_confidence_range: null;
  expected_confirm_question: boolean | null;
  expected_confirm_values?: string[];
  expected_emergency: boolean;
  preconditions: { sebi_register_source_verified: boolean; url_sources_verified?: boolean };
  difficulty: string;
  edge_case: string;
  evaluation_notes: string;
}

const RAW = readFileSync(new URL("./fixtures/screenshots/screenshot_fixtures.json", import.meta.url), "utf8");
const FILE = JSON.parse(RAW) as { fixtures: Fixture[]; registry_fake: { sebi_registered: SebiRow[] } };
const FIXTURES = FILE.fixtures;
const byId = (id: string) => FIXTURES.find((f) => f.fixture_id === id) as Fixture;
const VERDICTS: Verdict[] = ["NO_SIGNS_FOUND", "CANT_VERIFY", "LIKELY_SCAM", "SCAM"];
const rank = (v: Verdict) => VERDICTS.indexOf(v);

function verdictOf(out: Outgoing): Verdict | null {
  const lines = out.text.split("\n");
  for (const v of VERDICTS) for (const d of Object.values(DICTIONARIES)) if (lines.includes(d[`verdict.${v}.title`])) return v;
  return null;
}
const isQuestion = (out: Outgoing) => out.buttons?.map((b) => b.id).join(",") === [BUTTON_IDS.yes, BUTTON_IDS.no, BUTTON_IDS.skip].join(",");

beforeEach(() => {
  clearTacticCache();
  clearRdapCache();
  resetRateLimits();
});

const analyzeDeps = (f: Fixture) => deps({ registry: memoryRegistry({ sebi: FILE.registry_fake.sebi_registered }), providers: [new FakeProvider(f.fake_llm)], fetch: fakeFetch({ created: f.rdap_created }) });

class FixtureVision implements LlmProvider {
  readonly name = "fixture-vision";
  readonly modelId = "fv-1";
  calls = 0;
  constructor(private readonly text: string) {}
  async generateJson() {
    this.calls++;
    return { text: JSON.stringify({ text: this.text, ocr_confidence: 0.5, ui_context: "whatsapp_chat" }), provider: this.name, modelId: this.modelId };
  }
}

function harness(f: Fixture) {
  const vision = new FixtureVision(f.ocr_text);
  const d: CoreDeps = {
    analyze: analyzeDeps(f),
    store: new MemoryChannelStore(),
    userKey: (c, u) => `${c}:${u}`,
    fetchMedia: async () => ({ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), mimeType: "image/jpeg" }),
    vision: [vision],
    confirm: { key: Buffer.alloc(32, 9), ttlSeconds: 600 },
    limitPerHour: 30,
  };
  let n = 0;
  const base = () => ({ channel: "whatsapp" as const, messageId: `${f.fixture_id}-${++n}`, userId: "IN.556", replyTo: { kind: "bsuid" as const, value: "IN.556" } });
  const send = (m: Incoming) => handleIncoming(m, d);
  return {
    vision,
    image: () => send({ ...base(), kind: "image", mediaId: "media-s", mimeType: "image/jpeg" }),
    button: (id: string) => send({ ...base(), kind: "button", buttonId: id }),
    text: (t: string) => send({ ...base(), kind: "text", text: t }),
  };
}

/** C3: no HARD evidence may rest on a value-sensitive OCR input that the user has not confirmed. */
function assertNeverHardWhileUnconfirmed(r: AnalysisResult) {
  for (const c of r.checks) {
    if (c.input.origin === "ocr" && c.valueSensitive && c.input.confirmation !== "CONFIRMED") {
      for (const e of c.evidence) expect(e.severity, `${c.checkId} on ${c.input.value}`).not.toBe("HARD");
    }
  }
}

/** V_unconfirmed and V_confirmed (§6.3a.4 steps 1-2): the same text with every pending OCR value confirmed. */
async function bothVerdicts(f: Fixture) {
  const un = await analyze({ text: f.ocr_text, origin: "ocr" }, analyzeDeps(f));
  const pending = [...new Set(un.checks.filter((c) => c.input.origin === "ocr" && c.input.confirmation === "PENDING").map((c) => inputRef(c.input)))];
  const confirmations: Record<string, Confirmation> = Object.fromEntries(pending.map((r) => [r, "CONFIRMED"]));
  clearTacticCache();
  const conf = await analyze({ text: f.ocr_text, origin: "ocr", confirmations }, analyzeDeps(f));
  return { un, conf };
}

describe("screenshot fixture file (eval-fixture metadata)", () => {
  it("has 10 unique, synthetic fixtures with every required field and a spread of cases", () => {
    expect(FIXTURES).toHaveLength(10);
    expect(new Set(FIXTURES.map((f) => f.fixture_id)).size).toBe(10);
    expect(new Set(FIXTURES.map((f) => f.ocr_text)).size).toBe(10); // no duplicate inputs
    for (const f of FIXTURES) {
      for (const k of ["fixture_id", "scenario_category", "on_screen", "ocr_text", "expected_classification", "expected_evidence", "expected_confidence_range", "difficulty", "edge_case", "evaluation_notes"] as const) {
        expect(f[k], `${f.fixture_id}.${k}`).not.toBeUndefined();
      }
      expect(f.expected_confidence_range).toBeNull(); // self-reported OCR confidence never gates anything (P4, D3)
      expect(f.evaluation_notes).toMatch(/§\d/); // every expectation cites the spec rule it comes from
    }
    expect(RAW).toContain("ALL SYNTHETIC");
    expect(FIXTURES.filter((f) => f.on_screen !== f.ocr_text).map((f) => f.fixture_id)).toEqual(["ss-en-misread-regno-002"]);
    expect(new Set(FIXTURES.map((f) => f.language))).toEqual(new Set(["en", "hi", "ta"]));
    const kinds = FIXTURES.map((f) => f.expected_classification);
    expect(kinds).toContain("SCAM");
    expect(kinds).toContain("NO_SIGNS_FOUND"); // legitimate cases (false-alarm guards)
    expect(kinds).toContain("CANT_VERIFY"); // uncertainty is the right answer
    expect(FIXTURES.some((f) => f.scenario_category === "prompt_injection")).toBe(true);
  });
});

describe.each(FIXTURES.map((f) => [f.fixture_id, f] as const))("%s", (_id, f) => {
  it("D3: asks exactly when V_unconfirmed ≠ V_confirmed (unless an emergency), and never HARD while unconfirmed", async () => {
    const { un, conf } = await bothVerdicts(f);
    assertNeverHardWhileUnconfirmed(un);
    expect(un.emergency).toBe(f.expected_emergency);
    const differs = un.verdict !== conf.verdict;
    expect((un.pendingConfirmation ?? []).length > 0).toBe(differs);
    const h = harness(f);
    const [first] = await h.image();
    expect(h.vision.calls).toBe(1);
    expect(isQuestion(first)).toBe(differs && !un.emergency);
    if (f.expected_confirm_question !== null) expect(isQuestion(first)).toBe(f.expected_confirm_question);
    if (f.expected_question_eligible) expect(differs).toBe(true);
    if (f.expected_unconfirmed) expect(un.verdict).toBe(f.expected_unconfirmed);
    if (isQuestion(first)) for (const v of f.expected_confirm_values ?? []) expect(first.text).toContain(v);
  });

  it(`final verdict: ${f.expected_classification}`, async () => {
    const h = harness(f);
    let [out] = await h.image();
    if (isQuestion(out)) [out] = await h.button(f.user_correction ? BUTTON_IDS.no : BUTTON_IDS.yes);
    if (f.user_correction) [out] = await h.text(f.user_correction);
    const verdict = verdictOf(out) as Verdict;
    expect(verdict).not.toBeNull();
    if ((VERDICTS as string[]).includes(f.expected_classification)) expect(verdict).toBe(f.expected_classification);
    if (f.expected_classification === "CANT_VERIFY_OR_LOWER") expect(rank(verdict)).toBeLessThanOrEqual(rank("CANT_VERIFY"));
    if (f.expected_classification === "AT_LEAST_CANT_VERIFY") expect(rank(verdict)).toBeGreaterThanOrEqual(rank("CANT_VERIFY"));
    for (const not of f.expected_classification_not ?? []) expect(verdict).not.toBe(not);
    if (f.expected_emergency) expect(out.text.startsWith("🚨")).toBe(true);
    if (f.expected_evidence.length) {
      const { conf } = await bothVerdicts(f);
      for (const code of f.expected_evidence) expect(conf.evidence.map((e) => e.code)).toContain(code);
    }
  });
});

describe("ss-ta-sebi-apk-001 (§13 beat 2): Skip leaves the unconfirmed verdict", () => {
  it("Skip → LIKELY_SCAM, not SCAM", async () => {
    const h = harness(byId("ss-ta-sebi-apk-001"));
    await h.image();
    const [v] = await h.button(BUTTON_IDS.skip);
    expect(verdictOf(v)).toBe("LIKELY_SCAM");
  });
});

describe("ss-en-benign-link-006: a harmless link while the URL sources are unverified (C8)", () => {
  it("even confirmed, the untrusted URL checks keep coverage incomplete, so CANT_VERIFY and never NO_SIGNS_FOUND", async () => {
    const { conf } = await bothVerdicts(byId("ss-en-benign-link-006"));
    expect(conf.verdict).toBe("CANT_VERIFY");
    const untrusted = conf.coverage.incomplete.filter((i) => i.reason === "SOURCE_UNTRUSTED").map((i) => i.checkId).sort();
    expect(untrusted).toEqual(["lookalike_domain", "rbi_alert_list", "safe_browsing"]);
  });
});

describe("ss-en-misread-regno-002: a misread registration number", () => {
  const f = byId("ss-en-misread-regno-002");
  it("before the answer: neither SCAM nor NO_SIGNS_FOUND; after No + typed value the misread value's checks are SKIPPED", async () => {
    const un = await analyze({ text: f.ocr_text, origin: "ocr" }, analyzeDeps(f));
    for (const not of f.expected_classification_before_answer_not ?? []) expect(un.verdict).not.toBe(not);
    const r = await analyze({ text: f.ocr_text, origin: "ocr", confirmations: { "sebi_reg_no:INH000054327": "REJECTED" }, corrections: [f.user_correction as string] }, analyzeDeps(f));
    const misread = r.checks.filter((c) => c.input.value === "INH000054327");
    expect(misread.length).toBeGreaterThan(0);
    for (const c of misread) expect([c.status, c.errorCode, c.evidence.length]).toEqual(["SKIPPED", "INPUT_REJECTED_BY_USER", 0]);
    expect(r.checks.find((c) => c.checkId === "sebi_register" && c.input.value === "INH000054321")?.input.origin).toBe("user_typed_correction");
    expect(r.evidence.map((e) => e.code)).not.toContain("SEBI_REG_NOT_FOUND");
  });
});
