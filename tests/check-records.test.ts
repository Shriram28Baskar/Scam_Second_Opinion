// G2 (app side): what a stored check contains, entity keys, the recorder's failure behaviour, and the web path.
import { beforeEach, describe, expect, it } from "vitest";
import { analyze } from "../lib/pipeline";
import { clearTacticCache } from "../lib/pipeline/tactics";
import { clearRdapCache } from "../lib/pipeline/checks/network";
import { buildCheckRecord, createCheckRecorder, entityKeys, type CheckRecorder, type CheckRecordContext } from "../lib/server/checkRecords";
import { handleCheck } from "../lib/server/checkHandler";
import { resetRateLimits } from "../lib/server/rateLimit";
import { deps, FakeProvider } from "./helpers";

const HMAC = Buffer.alloc(32, 9);
// Synthetic: an OTP, a Luhn-valid test card number, a phone, a UPI id and a link.
const MSG = "Your OTP is 482913. Card 4111 1111 1111 1111 will be blocked. Call 9876543210 or pay refund.desk@ybl at https://sbi-kyc-update.example/login now. Ramesh Kumar from SBI.";
const ctx = (over: Partial<CheckRecordContext> = {}): CheckRecordContext => ({ channel: "whatsapp", userKey: "a".repeat(64), channelMessageId: "whatsapp:wamid.1", inputType: "text", lang: "en", rawText: MSG, latencyMs: 42, ...over });

beforeEach(() => {
  clearTacticCache();
  clearRdapCache();
  resetRateLimits();
});

async function result() {
  return analyze({ text: MSG }, deps({ providers: [new FakeProvider({ tactics: [{ code: "OTP_OR_CREDENTIAL_REQUEST", quote: "Your OTP is" }], scam_type: "kyc_block", risk: 80, claimed_entities: [{ kind: "person_name", value: "Ramesh Kumar" }, { kind: "org_name", value: "SBI" }] })] }));
}

describe("buildCheckRecord (G2)", () => {
  it("stores the redacted text and the full manifest; never the OTP or the card number", async () => {
    const r = await result();
    const rec = buildCheckRecord(r, ctx());
    const json = JSON.stringify(rec);
    expect(json).not.toContain("482913");
    expect(json).not.toMatch(/4111\s?1111\s?1111\s?1111/);
    expect(rec.text_redacted).toContain("Your OTP is");
    expect(rec).toMatchObject({ verdict: r.verdict, floor_verdict: r.floor.verdict, emergency: r.emergency, input_type: "text", lang: "en", channel_message_id: "whatsapp:wamid.1", latency_ms: 42, coverage_complete: r.coverage.complete, evidence_schema_version: r.versions.evidenceSchemaVersion, scam_type: "kyc_block" });
    expect(rec.versions).toEqual(r.versions);
    expect(rec.floor_reasons).toEqual(r.floor.reasons);
  });

  it("redacts evidence quotes too (a quote can carry the OTP sentence)", async () => {
    const r = await result();
    const withQuote = <T extends { claim?: { quote?: string } }>(e: T): T => ({ ...e, claim: { ...(e.claim ?? { text: "x", quoteVerified: true, origin: "message_text", establishedBy: "deterministic_extractor" }), quote: "Your OTP is 482913" } });
    const leaky = { ...r, evidence: r.evidence.map(withQuote), checks: r.checks.map((c) => ({ ...c, evidence: c.evidence.map(withQuote) })) };
    const json = JSON.stringify(buildCheckRecord(leaky as typeof r, ctx()));
    expect(json).not.toContain("482913");
    expect(json).toContain("Your OTP is");
  });
  it("clips the stored text", async () => {
    const r = await result();
    expect(String(buildCheckRecord(r, ctx({ rawText: "x".repeat(10_000) })).text_redacted).length).toBeLessThanOrEqual(2000);
  });
});

describe("entityKeys (G2, §6.6 case key)", () => {
  it("hashes phone, UPI and registrable domain; leaves out organisation names; deterministic", async () => {
    const r = await result();
    const keys = entityKeys(r, HMAC);
    // Claimed persons are not case keys yet: the LLM's claimed entities are not attached to any check result.
    expect(keys).toHaveLength(3); // phone, UPI, domain (the link appears in several checks, one key)
    for (const k of keys) expect(k).toMatch(/^ek:[0-9a-f]{64}$/);
    const json = JSON.stringify(keys);
    for (const raw of ["9876543210", "refund.desk@ybl", "sbi-kyc-update", "Ramesh"]) expect(json).not.toContain(raw);
    expect(entityKeys(r, HMAC)).toEqual(keys);
    expect(entityKeys(r, Buffer.alloc(32, 1))).not.toEqual(keys); // keyed, not a plain hash
    // The same link with another path is the same registrable domain → shares a key.
    const r2 = await analyze({ text: "Pay at https://www.sbi-kyc-update.example/other" }, deps());
    expect(entityKeys(r2, HMAC).some((k) => keys.includes(k))).toBe(true);
    // "SBI" alone shares nothing.
    const r3 = await analyze({ text: "SBI wishes you a happy Diwali." }, deps({ providers: [new FakeProvider({ claimed_entities: [{ kind: "org_name", value: "SBI" }] })] }));
    expect(entityKeys(r3, HMAC)).toEqual([]);
  });

  it("leaves out values the user rejected or hasn't confirmed (a misread must not join a case)", async () => {
    const typed = await result();
    const as = (c: string) => ({ ...typed, checks: typed.checks.map((x) => ({ ...x, input: { ...x.input, confirmation: c as never } })) });
    expect(entityKeys(as("CONFIRMED"), HMAC)).toEqual(entityKeys(typed, HMAC));
    for (const c of ["PENDING", "REJECTED", "TIMED_OUT"]) expect(entityKeys(as(c), HMAC)).toEqual([]);
  });
});

describe("createCheckRecorder (G2)", () => {
  it("calls record_check once with the hashed user, keys and retention", async () => {
    const calls: { fn: string; args: Record<string, unknown> }[] = [];
    const rec = createCheckRecorder(async (fn, args) => {
      calls.push({ fn, args });
      return { data: { check_id: "c1", case_id: "k1", user_id: "u1", duplicate: false }, error: null };
    }, HMAC, 30);
    const out = await rec.record(await result(), ctx());
    expect(out).toEqual({ checkId: "c1", caseId: "k1" });
    expect(calls[0].fn).toBe("record_check");
    expect(calls[0].args).toMatchObject({ p_channel: "whatsapp", p_user_key: "a".repeat(64), p_retention_days: 30 });
    expect((calls[0].args.p_entity_keys as string[]).length).toBeGreaterThan(0);
  });

  it("returns null and logs a content-free event on an error, a bad answer, a throw or a timeout; never throws", async () => {
    const events: Record<string, unknown>[] = [];
    const log = (e: Record<string, unknown>) => events.push(e);
    const r = await result();
    const failing = [
      createCheckRecorder(async () => ({ data: null, error: new Error("relation checks does not exist") }), HMAC, 30, { log }),
      createCheckRecorder(async () => ({ data: { nope: 1 }, error: null }), HMAC, 30, { log }),
      createCheckRecorder(async () => {
        throw new Error("network");
      }, HMAC, 30, { log }),
      createCheckRecorder(() => new Promise(() => {}), HMAC, 30, { log, timeoutMs: 20 }),
    ];
    for (const f of failing) expect(await f.record(r, ctx())).toBeNull();
    expect(events.map((e) => e.event)).toEqual(Array(4).fill("check_record_failed"));
    expect(JSON.stringify(events)).not.toMatch(/482913|9876543210|ybl/);
  });
});

describe("web checks are recorded without a user (G2)", () => {
  it("POST /api/check records once with channel/user null and input type web; a failing recorder doesn't change the response", async () => {
    const seen: CheckRecordContext[] = [];
    const ok: CheckRecorder = { record: async (_r, c) => (seen.push(c), { checkId: "c", caseId: null }), forget: async () => true };
    const bad: CheckRecorder = { record: async () => null, forget: async () => true };
    const mk = () => new Request("http://x/api/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Share the OTP sent to your phone" }) });
    const a = await handleCheck(mk(), deps(), 30, { recorder: ok });
    const b = await handleCheck(mk(), deps(), 30, { recorder: bad });
    expect(a.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ channel: null, userKey: null, inputType: "web" });
    const [ja, jb] = [await a.json(), await b.json()];
    expect(jb.verdict).toBe(ja.verdict);
  });
});

describe("user language in the record (review finding 5)", () => {
  it("user_lang is present only when the user chose a language; lang stays the reply language", async () => {
    const r = await result();
    expect(buildCheckRecord(r, ctx({ lang: "hi" }))).toMatchObject({ lang: "hi", user_lang: null });
    expect(buildCheckRecord(r, ctx({ lang: "hi", userLang: "ta" }))).toMatchObject({ lang: "hi", user_lang: "ta" });
  });
  it("chat: a forwarded Hindi message records the reply language but no user language", async () => {
    const { handleIncoming } = await import("../lib/channels/core");
    const { MemoryChannelStore } = await import("../lib/channels/memoryStore");
    const seen: CheckRecordContext[] = [];
    const d = { analyze: deps({ providers: [new FakeProvider({ tactics: [], scam_type: "none", risk: 5 })] }), store: new MemoryChannelStore(), userKey: (c: string, u: string) => `${c}:${u}`, fetchMedia: async () => null, vision: [], limitPerHour: 30, recorder: { record: async (_r: unknown, c: CheckRecordContext) => (seen.push(c), null) } };
    await handleIncoming({ channel: "whatsapp", messageId: "f1", userId: "IN.9", replyTo: { kind: "bsuid", value: "IN.9" }, forwarded: true, kind: "text", text: "प्रिय ग्राहक, आपका खाता आज बंद हो जाएगा। तुरंत ओटीपी बताइए।" }, d as never);
    expect(seen[0]).toMatchObject({ lang: "hi" });
    expect(seen[0].userLang).toBeUndefined();
  });
});

describe("delete my data without the guardian service (review finding 1)", () => {
  const mk = async (forget: CheckRecorder["forget"]) => {
    const { handleIncoming } = await import("../lib/channels/core");
    const { MemoryChannelStore } = await import("../lib/channels/memoryStore");
    const calls: string[] = [];
    const d = { analyze: deps({ providers: [new FakeProvider({})] }), store: new MemoryChannelStore(), userKey: (c: string, u: string) => `${c}:${u}`, fetchMedia: async () => null, vision: [], limitPerHour: 30, recorder: { record: async () => null, forget: async (ch: string, k: string) => (calls.push(`${ch}|${k}`), forget(ch as never, k)) } };
    const out = await handleIncoming({ channel: "telegram", messageId: `d${Math.random()}`, userId: "77", replyTo: { kind: "tg_chat", value: "77" }, kind: "text", text: "delete my data" }, d as never);
    return { out, calls };
  };
  it("erases the stored records through the recorder (users row → checks, cases cascade)", async () => {
    const { out, calls } = await mk(async () => true);
    expect(calls).toEqual(["telegram|telegram:77"]);
    expect(out[0].text).toContain("deleted");
  });
  it("never claims a deletion that failed", async () => {
    const { out } = await mk(async () => {
      throw new Error("db down");
    });
    expect(out[0].text).not.toContain("deleted");
  });
  it("createCheckRecorder.forget calls g_delete_user and throws when the store fails", async () => {
    const calls: unknown[] = [];
    const rec = createCheckRecorder(async (fn, args) => (calls.push({ fn, ...args }), { data: true, error: null }), Buffer.alloc(32, 1), 30);
    expect(await rec.forget("whatsapp", "a".repeat(64))).toBe(true);
    expect(calls).toEqual([{ fn: "g_delete_user", p_channel: "whatsapp", p_key: "a".repeat(64) }]);
    const bad = createCheckRecorder(async () => ({ data: null, error: new Error("x") }), Buffer.alloc(32, 1), 30);
    await expect(bad.forget("whatsapp", "a".repeat(64))).rejects.toThrow();
  });
});
