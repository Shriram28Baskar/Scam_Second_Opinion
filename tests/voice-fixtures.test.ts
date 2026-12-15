// M3 acceptance for voice (spec §14 M3): 5 synthetic voice fixtures through the real channel core,
// with only the STT engines, LLM and registry faked. Checks, per fixture: the STT route (Sarvam ≤ 30 s,
// Gemini beyond), the confirm question asked exactly when the verdict depends on a heard value
// (§6.3a.4), never HARD while unconfirmed (C3), the emergency reply before any question (§13 beat 4),
// and the misread spoken registration number. Expected outcomes live in the fixture file with the
// spec rule they come from.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Precondition of fixtures 003/004 (see the fixture file): the owner has verified the SEBI entry in
// sources.json. Real since 2026-12-15; the mock keeps these fixtures independent of sources.json. Behaviour
// for an unverified source (C8) is pinned in tests/c8-unverified-sources.test.ts.
vi.mock("../data/registries/sources.json", async (importOriginal) => {
  const real = (await importOriginal()) as { default: { sources: Record<string, Record<string, unknown>> } };
  const sources = { ...real.default.sources, sebi_register: { ...real.default.sources.sebi_register, verification_status: "verified", verified_by: "test:precondition", verified_at: "2026-11-29" } };
  return { default: { ...real.default, sources } };
});
import { handleIncoming, type CoreDeps } from "../lib/channels/core";
import { MemoryChannelStore } from "../lib/channels/memoryStore";
import { BUTTON_IDS, type Incoming, type Outgoing } from "../lib/channels/types";
import { DICTIONARIES } from "../lib/i18n";
import { analyze } from "../lib/pipeline";
import { clearRdapCache } from "../lib/pipeline/checks/network";
import type { SebiRow } from "../lib/pipeline/checks/registry";
import { clearTacticCache } from "../lib/pipeline/tactics";
import type { AnalysisResult, Language, Verdict } from "../lib/pipeline/types";
import { resetRateLimits } from "../lib/server/rateLimit";
import { transcribeAudio, type SttEngine } from "../lib/voice/stt";
import { opusOgg } from "./audio";
import { deps, FakeProvider, memoryRegistry, type FakeLlmOutput } from "./helpers";

interface Fixture {
  fixture_id: string;
  scenario_category: string;
  language: Language;
  duration_seconds: number;
  spoken: string;
  transcript: string;
  user_correction?: string;
  fake_llm: FakeLlmOutput;
  expected_classification: string;
  expected_unconfirmed_not?: Verdict[];
  expected_classification_not?: Verdict[];
  expected_question_eligible?: boolean;
  expected_classification_before_answer_not?: Verdict[];
  expected_evidence: string[];
  expected_confidence_range: null;
  expected_confirm_question: boolean;
  expected_confirm_values?: string[];
  expected_emergency: boolean;
  expected_route: "sarvam" | "gemini";
  preconditions: { sebi_register_source_verified: boolean };
  difficulty: string;
  edge_case: string;
  evaluation_notes: string;
}

const FILE = JSON.parse(readFileSync(new URL("./fixtures/voice/voice_fixtures.json", import.meta.url), "utf8")) as { fixtures: Fixture[]; registry_fake: { sebi_registered: SebiRow[] } };
const FIXTURES = FILE.fixtures;
const byId = (id: string) => FIXTURES.find((f) => f.fixture_id === id) as Fixture;

const VERDICTS: Verdict[] = ["NO_SIGNS_FOUND", "CANT_VERIFY", "LIKELY_SCAM", "SCAM"];
/** Read the verdict back from the reply text by its localised title (any language). */
function verdictOf(out: Outgoing): Verdict | null {
  const lines = out.text.split("\n");
  for (const v of VERDICTS) for (const d of Object.values(DICTIONARIES)) if (lines.includes(d[`verdict.${v}.title`])) return v;
  return null;
}
const isQuestion = (out: Outgoing) => out.buttons?.map((b) => b.id).join(",") === [BUTTON_IDS.yes, BUTTON_IDS.no, BUTTON_IDS.skip].join(",");

class ScriptedEngine implements SttEngine {
  calls = 0;
  constructor(
    readonly name: "sarvam" | "gemini",
    readonly modelId: string,
    private readonly text: () => string,
    readonly maxSeconds?: number,
  ) {}
  accepts() {
    return true;
  }
  async transcribe() {
    this.calls++;
    return { text: this.text() };
  }
}

beforeEach(() => {
  clearTacticCache();
  clearRdapCache();
  resetRateLimits();
});

function analyzeDeps(f: Fixture) {
  return deps({ registry: memoryRegistry({ sebi: FILE.registry_fake.sebi_registered }), providers: [new FakeProvider(f.fake_llm)] });
}

function harness(f: Fixture) {
  const sarvam = new ScriptedEngine("sarvam", "saaras:v4", () => f.transcript, 30);
  const gemini = new ScriptedEngine("gemini", "stt-model", () => f.transcript);
  const audio = opusOgg(f.duration_seconds);
  const d: CoreDeps = {
    analyze: analyzeDeps(f),
    store: new MemoryChannelStore(),
    userKey: (c, u) => `${c}:${u}`,
    fetchMedia: async () => ({ bytes: audio, mimeType: "audio/ogg; codecs=opus" }),
    vision: [],
    stt: (bytes, opts) => transcribeAudio(bytes, opts, [sarvam, gemini]),
    confirm: { key: Buffer.alloc(32, 9), ttlSeconds: 600 },
    limitPerHour: 30,
  };
  let n = 0;
  const base = () => ({ channel: "whatsapp" as const, messageId: `${f.fixture_id}-${++n}`, userId: "IN.555", replyTo: { kind: "bsuid" as const, value: "IN.555" } });
  const send = (m: Incoming) => handleIncoming(m, d);
  return {
    sarvam,
    gemini,
    voice: () => send({ ...base(), kind: "audio", mediaId: "media-v", mimeType: "audio/ogg; codecs=opus", voice: true }),
    button: (id: string) => send({ ...base(), kind: "button", buttonId: id }),
    text: (t: string) => send({ ...base(), kind: "text", text: t }),
  };
}

/** C3: no HARD evidence may rest on a value-sensitive STT input that the user has not confirmed. */
function assertNeverHardWhileUnconfirmed(r: AnalysisResult) {
  for (const c of r.checks) {
    if (c.input.origin === "stt" && c.valueSensitive && c.input.confirmation !== "CONFIRMED") {
      for (const e of c.evidence) expect(e.severity, `${c.checkId} on ${c.input.value}`).not.toBe("HARD");
    }
  }
}

describe("voice fixture file (eval-fixture metadata)", () => {
  it("has 5 unique, synthetic fixtures with every required field", () => {
    expect(FIXTURES).toHaveLength(5);
    expect(new Set(FIXTURES.map((f) => f.fixture_id)).size).toBe(5);
    for (const f of FIXTURES) {
      for (const k of ["fixture_id", "scenario_category", "spoken", "transcript", "expected_classification", "expected_evidence", "expected_confidence_range", "difficulty", "edge_case", "evaluation_notes"] as const) {
        expect(f[k], `${f.fixture_id}.${k}`).not.toBeUndefined();
      }
      expect(f.expected_confidence_range).toBeNull(); // self-reported confidence never gates anything (§6.5 P4)
    }
    expect(readFileSync(new URL("./fixtures/voice/voice_fixtures.json", import.meta.url), "utf8")).toContain("ALL SYNTHETIC");
    expect(FIXTURES.filter((f) => f.spoken !== f.transcript).map((f) => f.fixture_id)).toEqual(["voice-en-misread-regno-004"]);
    expect(new Set(FIXTURES.map((f) => f.language))).toEqual(new Set(["en", "hi", "ta"]));
    expect(FIXTURES.filter((f) => f.preconditions.sebi_register_source_verified).map((f) => f.fixture_id)).toEqual(["voice-en-sebi-unregistered-003", "voice-en-misread-regno-004"]);
  });
});

describe.each(FIXTURES.map((f) => [f.fixture_id, f] as const))("%s", (_id, f) => {
  it("routes to the expected STT engine", async () => {
    const h = harness(f);
    await h.voice();
    expect(h.sarvam.calls + h.gemini.calls).toBe(1);
    expect(f.expected_route === "sarvam" ? h.sarvam.calls : h.gemini.calls).toBe(1);
  });

  it("asks a confirm question exactly when the verdict depends on a heard value, and never HARD while unconfirmed", async () => {
    const r = await analyze({ text: f.transcript, origin: "stt" }, analyzeDeps(f));
    assertNeverHardWhileUnconfirmed(r);
    expect(r.emergency).toBe(f.expected_emergency);
    const h = harness(f);
    const [first] = await h.voice();
    expect(isQuestion(first)).toBe(f.expected_confirm_question);
    if (f.expected_confirm_question) {
      for (const v of f.expected_confirm_values ?? []) expect(first.text).toContain(v);
      expect((r.pendingConfirmation ?? []).length).toBeGreaterThan(0);
    } else {
      expect(verdictOf(first)).not.toBeNull();
    }
  });

  if (!f.expected_confirm_question) {
    it(`replies ${f.expected_classification} straight away, with the expected evidence`, async () => {
      const r = await analyze({ text: f.transcript, origin: "stt" }, analyzeDeps(f));
      for (const code of f.expected_evidence) expect(r.evidence.map((e) => e.code)).toContain(code);
      const [first] = await harness(f).voice();
      const verdict = verdictOf(first);
      if ((VERDICTS as string[]).includes(f.expected_classification)) expect(verdict).toBe(f.expected_classification);
      else expect(verdict).not.toBeNull();
      for (const not of f.expected_classification_not ?? []) expect(verdict).not.toBe(not);
      if (f.expected_emergency) expect(first.text.startsWith("🚨")).toBe(true); // §13 beat 4: emergency first, no question
      // When a question was eligible (confirming would change the verdict), only the override stopped it.
      if (f.expected_question_eligible) expect((r.pendingConfirmation ?? []).length).toBeGreaterThan(0);
    });
  }
});

describe("voice-en-sebi-unregistered-003: confirm question over chat", () => {
  const f = byId("voice-en-sebi-unregistered-003");
  it("Yes → SCAM with the registry finding in 'Tell me more'", async () => {
    const h = harness(f);
    await h.voice();
    const [v] = await h.button(BUTTON_IDS.yes);
    expect(verdictOf(v)).toBe(f.expected_classification);
    const [more] = await h.button(BUTTON_IDS.more);
    expect(more.text).toContain("INH000012345");
  });
  it("Skip → the unconfirmed verdict, which is never SCAM or NO_SIGNS_FOUND", async () => {
    const h = harness(f);
    await h.voice();
    const [v] = await h.button(BUTTON_IDS.skip);
    const verdict = verdictOf(v);
    expect(verdict).not.toBeNull();
    for (const not of f.expected_unconfirmed_not ?? []) expect(verdict).not.toBe(not);
  });
});

describe("voice-en-misread-regno-004: a misread spoken registration number", () => {
  const f = byId("voice-en-misread-regno-004");
  it("unconfirmed, the misread number is never HARD and the verdict is neither SCAM nor NO_SIGNS_FOUND", async () => {
    const r = await analyze({ text: f.transcript, origin: "stt" }, analyzeDeps(f));
    assertNeverHardWhileUnconfirmed(r);
    for (const not of f.expected_classification_before_answer_not ?? []) expect(r.verdict).not.toBe(not);
    expect(r.pendingConfirmation?.map((i) => i.value)).toEqual(f.expected_confirm_values);
  });
  it("No → type the number → the real registration is found and the misread value's checks are SKIPPED", async () => {
    const h = harness(f);
    const [q] = await h.voice();
    expect(q.text).toContain("INH000054327");
    const [ask] = await h.button(BUTTON_IDS.no);
    expect(ask.text).toBe(DICTIONARIES.en["chat.typeCorrection"]);
    const [v] = await h.text(f.user_correction as string);
    const verdict = verdictOf(v);
    expect(verdict === "CANT_VERIFY" || verdict === "NO_SIGNS_FOUND").toBe(true); // fixture: CANT_VERIFY_OR_LOWER

    const r = await analyze({ text: f.transcript, origin: "stt", confirmations: { "sebi_reg_no:INH000054327": "REJECTED" }, corrections: [f.user_correction as string] }, analyzeDeps(f));
    const misread = r.checks.filter((c) => c.input.value === "INH000054327");
    expect(misread.length).toBeGreaterThan(0);
    for (const c of misread) expect([c.status, c.errorCode, c.evidence.length]).toEqual(["SKIPPED", "INPUT_REJECTED_BY_USER", 0]);
    const typed = r.checks.find((c) => c.checkId === "sebi_register" && c.input.value === "INH000054321");
    expect(typed?.input.origin).toBe("user_typed_correction");
    expect(r.evidence.map((e) => e.code)).not.toContain("SEBI_REG_NOT_FOUND");
  });
});
