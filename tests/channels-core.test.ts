// Channel core: commands (§9.3), stay-in-scope (§9.4), verdict rendering (§7.3) and the screenshot
// confirm question over chat (§6.3a.4). Offline; LLM, vision and media are faked. Texts are synthetic.
import { beforeEach, describe, expect, it } from "vitest";
import { handleIncoming, matchCommand, renderVerdict, type CoreDeps } from "../lib/channels/core";
import { MemoryChannelStore } from "../lib/channels/memoryStore";
import { BUTTON_IDS, type Incoming } from "../lib/channels/types";
import type { LlmProvider } from "../lib/llm/provider";
import { clearRdapCache } from "../lib/pipeline/checks/network";
import { clearTacticCache } from "../lib/pipeline/tactics";
import { resetRateLimits } from "../lib/server/rateLimit";
import { deps, FakeProvider } from "./helpers";

beforeEach(() => {
  clearTacticCache();
  clearRdapCache();
  resetRateLimits();
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
const APK = "https://vip-trade.example/app/VIPTrade.apk";

class FakeVision implements LlmProvider {
  readonly name = "fv";
  readonly modelId = "fv-1";
  constructor(private readonly text: string) {}
  async generateJson() {
    return { text: JSON.stringify({ text: this.text, ocr_confidence: 0.9, ui_context: "whatsapp_chat" }), provider: this.name, modelId: this.modelId };
  }
}

function setup(over: Partial<CoreDeps> = {}) {
  const store = new MemoryChannelStore();
  const llm = new FakeProvider({});
  const events: Record<string, unknown>[] = [];
  const d: CoreDeps = {
    analyze: deps({ providers: [llm] }),
    store,
    userKey: (c, u) => `${c}:${u}`,
    fetchMedia: async () => ({ bytes: PNG, mimeType: "image/png" }),
    vision: [new FakeVision(`Download our trading app ${APK}`)],
    confirm: { key: Buffer.alloc(32, 5), ttlSeconds: 600 },
    limitPerHour: 30,
    log: (e) => events.push(e),
    ...over,
  };
  return { d, store, llm, events };
}

let n = 0;
const base = () => ({ channel: "whatsapp" as const, messageId: `m${++n}`, userId: "IN.123", replyTo: { kind: "bsuid" as const, value: "IN.123" } });
const text = (t: string): Incoming => ({ ...base(), kind: "text", text: t });
const button = (id: string): Incoming => ({ ...base(), kind: "button", buttonId: id });
const image = (): Incoming => ({ ...base(), kind: "image", mediaId: "media-1", mimeType: "image/png" });

describe("commands and scope", () => {
  it("matches commands in en/hi/ta on the whole message only", () => {
    expect(matchCommand("Help!")).toBe("help");
    expect(matchCommand("मदद")).toBe("help");
    expect(matchCommand("மொழி")).toBe("language");
    expect(matchCommand("I already paid.")).toBe("paid");
    expect(matchCommand("पैसे दे दिए")).toBe("paid");
    expect(matchCommand("delete my data")).toBe("delete");
    expect(matchCommand("help me, they want my OTP")).toBeNull();
  });
  it("greetings get help; off-topic gets the scope line and never reaches the LLM (§9.4)", async () => {
    const { d, llm, events } = setup();
    expect((await handleIncoming(text("hi"), d))[0].text).toContain("Forward me");
    expect((await handleIncoming(text("Write a poem"), d))[0].text).toBe("I only check messages for scams. Forward me anything suspicious.");
    expect(llm.calls).toHaveLength(0);
    expect(events.some((e) => e.event === "off_topic")).toBe(true);
  });
  it("language picker sets the reply language for later messages", async () => {
    const { d } = setup();
    const [pick] = await handleIncoming(text("language"), d);
    expect(pick.buttons?.map((b) => b.id)).toEqual(["lang:en", "lang:hi", "lang:ta"]);
    expect((await handleIncoming(button("lang:ta"), d))[0].text).toBe("சரி, நான் தமிழில் பதில் சொல்கிறேன்.");
    const [verdict] = await handleIncoming(text("Share the OTP to unblock your account"), d);
    expect(verdict.text).toMatch(/[஀-௿]/); // Tamil reply
  });
  it("'paid' gives 1930 first; 'delete my data' erases the session", async () => {
    const { d, store } = setup();
    expect((await handleIncoming(text("paid"), d))[0].text).toMatch(/^📞 tel:1930\nCall 1930 right now/); // 1930 before anything else (§7.5)
    await handleIncoming(text("Share the OTP to unblock your account"), d);
    expect(await store.getSession("whatsapp:IN.123")).not.toBeNull();
    await handleIncoming(text("delete my data"), d);
    expect(await store.getSession("whatsapp:IN.123")).toBeNull();
  });
});

describe("verdicts over chat (§7.3)", () => {
  it("one verdict line, at most two reasons, one action, then [Tell me more] [I already paid]", async () => {
    const { d } = setup();
    const [out] = await handleIncoming(text("Dear customer your SBI account will be blocked today. Share the OTP sent to your phone."), d);
    expect(out.text.split("\n")[0]).toBe("🛑 This is a scam.");
    expect(out.text.split("\n").filter((l) => l.startsWith("• ")).length).toBeLessThanOrEqual(2);
    expect(out.text).not.toMatch(/\bsafe\b/i);
    expect(out.buttons?.map((b) => b.id)).toEqual([BUTTON_IDS.more, BUTTON_IDS.paid]);
    const [more] = await handleIncoming(button(BUTTON_IDS.more), d);
    expect(more.text).toContain("Proof:");
  });
  it("renderVerdict puts the emergency line first", () => {
    const s = renderVerdict({ verdict: "SCAM", title: "T", body: "B", reasons: ["r1", "r2", "r3"], action: "A", emergency: "E" } as never);
    expect(s.split("\n")[0]).toBe("🚨 E");
    expect(s).not.toContain("r3");
  });
  it("rate-limits analysis per user", async () => {
    const { d } = setup({ limitPerHour: 1 });
    await handleIncoming(text("Share the OTP"), d);
    expect((await handleIncoming(text("Share the OTP again"), d))[0].text).toContain("a lot of messages");
  });
  it("uses the injected (durable) limiter for analysis and join attempts, keyed per user (G1)", async () => {
    const keys: string[] = [];
    const { d } = setup({
      rateLimiter: async (key) => {
        keys.push(key);
        return { allowed: false, retryAfterSec: 60 };
      },
    });
    expect((await handleIncoming(text("Share the OTP"), d))[0].text).toContain("a lot of messages");
    expect((await handleIncoming(text("JOIN ABCDEFGH"), d))[0].text).toBeTruthy();
    expect(keys[0]).toMatch(/^chat:/);
  });
});

describe("screenshot confirm question over chat (§6.3a.4)", () => {
  it("asks once with Yes / No / Skip; Yes → SCAM", async () => {
    const { d } = setup();
    const [q] = await handleIncoming(image(), d);
    expect(q.text).toContain(APK);
    expect(q.buttons?.map((b) => b.id)).toEqual([BUTTON_IDS.yes, BUTTON_IDS.no, BUTTON_IDS.skip]);
    const [v] = await handleIncoming(button(BUTTON_IDS.yes), d);
    expect(v.text.split("\n")[0]).toBe("🛑 This is a scam.");
    // The question is closed: pressing again does nothing harmful.
    expect((await handleIncoming(button(BUTTON_IDS.yes), d))[0].text).toContain("expired");
  });
  it("No → asks for the value; the typed value is checked", async () => {
    const { d } = setup();
    await handleIncoming(image(), d);
    expect((await handleIncoming(button(BUTTON_IDS.no), d))[0].text).toContain("type the correct");
    const [v] = await handleIncoming(text("https://vip-trade.example/app/Real.apk"), d);
    expect(v.text.split("\n")[0]).toBe("🛑 This is a scam.");
  });
  it("Skip → the unconfirmed verdict (never SCAM on an unconfirmed value)", async () => {
    const { d } = setup();
    await handleIncoming(image(), d);
    const [v] = await handleIncoming(button(BUTTON_IDS.skip), d);
    expect(v.text.split("\n")[0]).not.toBe("🛑 This is a scam.");
  });
  it("emergency screenshots skip the question and reply immediately (§13 beat 4)", async () => {
    const { d } = setup({ vision: [new FakeVision("CBI officer here. You are under digital arrest. Install AnyDesk now and do not tell your family. Pay at https://cbi-verify.example")] });
    const [v] = await handleIncoming(image(), d);
    expect(v.text.startsWith("🚨")).toBe(true);
    expect(v.buttons?.map((b) => b.id)).toEqual([BUTTON_IDS.more, BUTTON_IDS.paid]);
  });
  it("unreadable or unavailable media → a clear message, no crash", async () => {
    expect((await handleIncoming(image(), setup({ fetchMedia: async () => null }).d))[0].text).toContain("couldn't read");
    expect((await handleIncoming(image(), setup({ vision: [] }).d))[0].text).toContain("can't read screenshots");
  });
});
