// Test doubles. Every suite runs offline and deterministically.
import type { LlmProvider, LlmRequest, LlmResponse } from "../lib/llm/provider";
import { LlmError } from "../lib/llm/provider";
import type { AnalyzeDeps } from "../lib/pipeline";
import type { RbiRow, RegistryId, RegistrySnapshot, RegistryStore, SebiRow } from "../lib/pipeline/checks/registry";
import { EXTRACTOR_VERSION } from "../lib/pipeline/extract";
import type { HopFetcher } from "../lib/security/ssrf";
import type { CheckResult, Evidence, InputValue, SourceRef } from "../lib/pipeline/types";

export const NOW = new Date("2026-11-28T10:00:00.000Z");

export interface FakeLlmOutput {
  tactics?: { code: string; quote: string }[];
  scam_type?: string;
  claimed_entities?: { kind: string; value: string }[];
  risk?: number;
  confidence?: number;
  benign_explanation?: string;
}

export class FakeProvider implements LlmProvider {
  readonly name = "fake";
  readonly modelId = "fake-model-1";
  calls: LlmRequest[] = [];
  constructor(private readonly out: FakeLlmOutput | (() => FakeLlmOutput) | "error" | "garbage") {}
  async generateJson(req: LlmRequest): Promise<LlmResponse> {
    this.calls.push(req);
    if (this.out === "error") throw new LlmError("HTTP_500");
    if (this.out === "garbage") return { text: "{not json", provider: this.name, modelId: this.modelId };
    const o = typeof this.out === "function" ? this.out() : this.out;
    const body = { tactics: [], scam_type: "none", claimed_entities: [], risk: 0, confidence: 0.5, ...o };
    return { text: JSON.stringify(body), provider: this.name, modelId: this.modelId };
  }
}

export function memoryRegistry(opts: { sebi?: SebiRow[]; rbi?: RbiRow[]; sebiSnapshot?: Partial<RegistrySnapshot> | null; rbiSnapshot?: Partial<RegistrySnapshot> | null } = {}): RegistryStore & { snapshotReads: string[] } {
  const snapshotReads: string[] = [];
  const snap = (registry: RegistryId, over: Partial<RegistrySnapshot> | null | undefined): RegistrySnapshot | null =>
    over === null
      ? null
      : {
          id: `${registry}-snap-1`,
          registry,
          sourceUrl: registry === "rbi_alert" ? "https://www.rbi.org.in/alert-list" : "https://www.sebi.gov.in/sebiweb/other/OtherAction.do",
          asOf: "2026-11-25T00:00:00.000Z",
          validatedExtractorVersion: registry === "rbi_alert" ? undefined : EXTRACTOR_VERSION,
          ...over,
        };
  return {
    snapshotReads,
    activeSnapshot: async (r) => {
      snapshotReads.push(r);
      return r === "rbi_alert" ? snap(r, opts.rbiSnapshot) : snap(r, opts.sebiSnapshot);
    },
    sebiLookup: async (_id, regNo) => opts.sebi?.find((s) => s.regNo === regNo) ?? null,
    rbiAlertMatch: async (_id, q) =>
      opts.rbi?.find((r) => (q.domain && r.website && q.domain.endsWith(r.website)) || (q.name && r.entity.toLowerCase() === q.name.toLowerCase())) ?? null,
  };
}

/** Hop fetcher with a fixed redirect map; unknown URLs answer 200. */
export function fakeHop(redirects: Record<string, string> = {}, fail: Set<string> = new Set()): HopFetcher {
  return async (url) => {
    if (fail.has(url)) throw new Error("TRANSPORT_ERROR");
    const loc = redirects[url];
    return loc ? { status: 301, location: loc } : { status: 200 };
  };
}

/** Fetch double for RDAP + Safe Browsing. */
export function fakeFetch(opts: { created?: Record<string, string>; sbHits?: string[]; rdapStatus?: number; sbStatus?: number } = {}) {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    if (input === "https://data.iana.org/rdap/dns.json") {
      return Response.json({ version: "1.0", services: [[["example", "test", "top", "com", "in"], ["http://insecure.test/", "https://rdap.registry.test/"]]] });
    }
    if (input.startsWith("https://rdap.registry.test/domain/")) {
      const domain = decodeURIComponent(input.slice("https://rdap.registry.test/domain/".length));
      if (opts.rdapStatus) return new Response("", { status: opts.rdapStatus });
      const created = opts.created?.[domain];
      if (!created) return new Response("", { status: 404 });
      return Response.json({ ldhName: domain.toUpperCase(), events: [{ eventAction: "registration", eventDate: created }] });
    }
    if (input.startsWith("https://safebrowsing.googleapis.com/")) {
      if (opts.sbStatus) return new Response("", { status: opts.sbStatus });
      const body = JSON.parse(String(init?.body)) as { threatInfo: { threatEntries: { url: string }[] } };
      const matches = body.threatInfo.threatEntries.filter((e) => opts.sbHits?.includes(e.url)).map((e) => ({ threatType: "SOCIAL_ENGINEERING", threat: { url: e.url } }));
      return Response.json(matches.length ? { matches } : {});
    }
    throw new Error(`unexpected fetch ${input}`);
  };
}

export function deps(over: Partial<AnalyzeDeps> & { llm?: FakeLlmOutput | "error" | "garbage" } = {}): AnalyzeDeps {
  const { llm, ...rest } = over;
  return {
    providers: llm === undefined ? [new FakeProvider({})] : [new FakeProvider(llm)],
    registry: memoryRegistry(),
    fetch: fakeFetch(),
    hop: fakeHop(),
    safeBrowsingKey: "test-key",
    now: () => NOW,
    ...rest,
  };
}

// ---- builders for provenance/fusion unit tests ----

export function src(over: Partial<SourceRef> = {}): SourceRef {
  return {
    name: "test source",
    tier: "PRIMARY_OFFICIAL",
    validationClass: "REGISTRY_LOOKUP",
    checkedAt: NOW.toISOString(),
    freshness: "FRESH",
    validation: { passed: true, failures: [] },
    ...over,
  };
}

export function ev(over: Partial<Evidence> = {}): Evidence {
  return {
    code: "TEST_CODE",
    checkId: "test_check",
    uncappedSeverity: "HARD",
    severity: "HARD",
    capReasons: [],
    provenance: "REGISTRY_LOOKUP",
    verificationStatus: "VERIFIED_FACT",
    findingKind: "presence",
    claimDependent: false,
    informational: false,
    claim: { text: "", quoteVerified: true, origin: "message_text", establishedBy: "deterministic_extractor" },
    finding: "test",
    source: src(),
    reliability: "DIRECT",
    limitations: [],
    params: {},
    ...over,
  };
}

export function inp(over: Partial<InputValue> = {}): InputValue {
  return { kind: "url", value: "https://example.test/", origin: "message_text", confirmation: "NOT_REQUIRED", ...over };
}

export function check(over: Partial<CheckResult> = {}): CheckResult {
  return {
    checkId: "otp_request",
    checkVersion: "t",
    input: inp({ kind: "text", value: "(message)" }),
    status: "NO_MATCH",
    required: false,
    valueSensitive: false,
    source: src({ validationClass: "DETERMINISTIC_RULE", freshness: "NOT_APPLICABLE" }),
    evidence: [],
    ...over,
  };
}
