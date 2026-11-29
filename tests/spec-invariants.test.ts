// Cross-cutting spec invariants (§12.4 items with no dedicated test until now), checked over every
// synthetic input in the screenshot and voice fixture sets plus the system-test messages:
//   * §10 / §12.4: SourceRef.url is only ever a URL that was actually fetched: in this run, or at
//     ingest time as recorded on the active registry snapshot (registry_snapshots.source_url,
//     §6.3a.3), or a fixed documented endpoint (a source_url in data/registries/sources.json).
//     Never constructed or guessed.
//   * §6.3a.7 rule 1: the only code that may ever be REASSURING is SEBI_REG_FOUND.
//   * §6.5 P5: LLM extraction can only add InputValues; it can never remove or override a regex
//     extraction, and a value not verbatim in the text is discarded.
//   * §6.5 P2 / D1: SCAM always rests on DIRECT HARD non-model evidence.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { analyze } from "../lib/pipeline";
import { clearRdapCache } from "../lib/pipeline/checks/network";
import { clearTacticCache } from "../lib/pipeline/tactics";
import type { AnalysisResult } from "../lib/pipeline/types";
import { deps, fakeFetch, fakeHop, FakeProvider, memoryRegistry } from "./helpers";

const read = (p: string) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const SOURCES = read("../data/registries/sources.json").sources as Record<string, { source_url: string | null }>;
const DOCUMENTED = new Set(Object.values(SOURCES).map((s) => s.source_url).filter((u): u is string => !!u));

const INPUTS: { id: string; text: string; origin: "message_text" | "ocr" | "stt" }[] = [
  ...read("./fixtures/screenshots/screenshot_fixtures.json").fixtures.map((f: { fixture_id: string; ocr_text: string }) => ({ id: f.fixture_id, text: f.ocr_text, origin: "ocr" as const })),
  ...read("./fixtures/voice/voice_fixtures.json").fixtures.map((f: { fixture_id: string; transcript: string }) => ({ id: f.fixture_id, text: f.transcript, origin: "stt" as const })),
  { id: "text-kyc-apk", text: "Your SBI KYC is blocked. Install https://sbi-kyc-update.example/SBI.apk now and share the OTP.", origin: "message_text" },
  { id: "text-short-link", text: "Claim your refund at https://bit.ly/refund-xyz today", origin: "message_text" },
  { id: "text-gov", text: "Income tax department: pay the pending penalty at https://incometax-refund.example/pay", origin: "message_text" },
  { id: "text-sebi-registered", text: "We are Acme Research, SEBI registered INH000054321.", origin: "message_text" },
];

beforeEach(() => {
  clearTacticCache();
  clearRdapCache();
});

/** Runs analyze while recording every URL that fetch or the redirect hop actually requested. */
async function recorded(text: string, origin: "message_text" | "ocr" | "stt", llm: ConstructorParameters<typeof FakeProvider>[0] = { tactics: [], scam_type: "unknown", risk: 50 }) {
  const fetched = new Set<string>();
  const f = fakeFetch({ created: { "sbi-kyc-update.example": "2026-11-20T00:00:00Z" }, sbHits: ["https://sbi-kyc-update.example/SBI.apk"] });
  const h = fakeHop({ "https://bit.ly/refund-xyz": "https://refund-portal.example/claim" });
  const registry = memoryRegistry({ sebi: [{ regNo: "INH000054321", name: "Acme Research", category: "RA" }] });
  // URLs fetched at ingest time and recorded on the active snapshots.
  for (const id of ["sebi_ia", "sebi_ra", "sebi_broker", "sebi_pms", "rbi_alert"] as const) {
    const snap = await registry.activeSnapshot(id);
    if (snap?.sourceUrl) fetched.add(snap.sourceUrl);
  }
  const d = deps({
    registry,
    providers: [new FakeProvider(llm)],
    fetch: async (input, init) => {
      fetched.add(input);
      return f(input, init);
    },
    hop: async (url) => {
      fetched.add(url);
      return h(url);
    },
  });
  const r = await analyze({ text, origin }, d);
  return { r, fetched };
}

describe.each(INPUTS.map((i) => [i.id, i] as const))("%s", (_id, input) => {
  let run: { r: AnalysisResult; fetched: Set<string> };
  beforeEach(async () => {
    run = await recorded(input.text, input.origin);
  });

  it("every SourceRef.url was fetched (now or at ingest) or is a documented endpoint (never constructed)", () => {
    for (const e of run.r.evidence) {
      if (!e.source.url) continue;
      expect(run.fetched.has(e.source.url) || DOCUMENTED.has(e.source.url), `${e.code}: ${e.source.url}`).toBe(true);
    }
    for (const c of run.r.checks) {
      const u = c.source?.url;
      if (u) expect(run.fetched.has(u) || DOCUMENTED.has(u), `${c.checkId}: ${u}`).toBe(true);
    }
  });

  it("only SEBI_REG_FOUND can be REASSURING (§6.3a.7 rule 1)", () => {
    for (const e of run.r.evidence) if (e.severity === "REASSURING") expect(e.code).toBe("SEBI_REG_FOUND");
  });

  it("SCAM rests on DIRECT HARD non-model evidence (P2, D1)", () => {
    if (run.r.verdict !== "SCAM") return;
    expect(run.r.evidence.some((e) => e.severity === "HARD" && e.reliability === "DIRECT" && e.verificationStatus !== "AI_INFERENCE" && !e.informational)).toBe(true);
  });
});

describe("P5: LLM extraction can only add", () => {
  it("regex inputs survive any LLM output; non-verbatim LLM values are discarded; verbatim ones are added as llm_extracted", async () => {
    const text = "Pay to helpdesk.refund@ybl or call +44 7700 900123. Visit https://refund-help.example now.";
    const base = (await recorded(text, "message_text", { tactics: [], scam_type: "none", risk: 0 })).r;
    const regexRefs = new Set(base.checks.map((c) => `${c.input.kind}:${c.input.value}`));
    clearTacticCache();
    const withLlm = (
      await recorded(text, "message_text", {
        tactics: [],
        scam_type: "none",
        risk: 0,
        claimed_entities: [
          { kind: "upi", value: "totally-real@okaxis" }, // not in the text → discarded
          { kind: "url", value: "https://refund-help.example" }, // already regex-extracted → no override
          { kind: "org", value: "helpdesk" }, // verbatim → may be added, never removes anything
        ],
      })
    ).r;
    const after = new Set(withLlm.checks.map((c) => `${c.input.kind}:${c.input.value}`));
    for (const ref of regexRefs) expect(after.has(ref), ref).toBe(true);
    expect([...after].some((r) => r.includes("totally-real@okaxis"))).toBe(false);
    for (const c of withLlm.checks) if (c.input.value.includes("refund-help.example")) expect(c.input.origin).not.toBe("llm_extracted");
  });
});
