// Regression tests for the code-review findings of 2026-11-28 (each test failed before its fix).
import { beforeEach, describe, expect, it } from "vitest";
import { handleIncoming, type CoreDeps } from "../lib/channels/core";
import { MemoryChannelStore } from "../lib/channels/memoryStore";
import { TelegramClient } from "../lib/channels/telegram";
import type { LlmProvider } from "../lib/llm/provider";
import { analyze } from "../lib/pipeline";
import { clearRdapCache, resolveRedirects } from "../lib/pipeline/checks/network";
import { clearTacticCache } from "../lib/pipeline/tactics";
import { isPublicAddress, urlPolicyError } from "../lib/security/ssrf";
import { clientKey, handleCheck, handleConfirm } from "../lib/server/checkHandler";
import { resetRateLimits } from "../lib/server/rateLimit";
import { deps, fakeFetch, fakeHop, inp, NOW } from "./helpers";

beforeEach(() => {
  clearTacticCache();
  clearRdapCache();
  resetRateLimits();
});

class FakeVision implements LlmProvider {
  readonly name = "fv";
  readonly modelId = "fv-1";
  constructor(private readonly text: string) {}
  async generateJson() {
    return { text: JSON.stringify({ text: this.text, ocr_confidence: 0.9, ui_context: "whatsapp_chat" }), provider: this.name, modelId: this.modelId };
  }
}

describe("#1 confirm question for a short link read from a screenshot", () => {
  it("asks about the short link when confirming it changes the verdict (checks ran on the final URL)", async () => {
    const text = "Download our trading app https://bit.ly/vip-app";
    const hop = fakeHop({ "https://bit.ly/vip-app": "https://vip-trade.example/app/VIPTrade.apk" });
    const r = await analyze({ text, origin: "ocr" }, deps({ hop }));
    expect(r.pendingConfirmation?.map((i) => i.value)).toContain("https://bit.ly/vip-app");
    const yes = await analyze({ text, origin: "ocr", confirmations: { "url:https://bit.ly/vip-app": "CONFIRMED" } }, deps({ hop }));
    expect(yes.verdict).toBe("SCAM");
  });
});

describe("#2 cloaking: the domain the scammer sent is checked, not only where it redirects", () => {
  it("Safe Browsing (and the other URL checks) also run on the original URL", async () => {
    const text = "Update your SBI KYC today at https://sbi-kyc-update.top/login";
    const r = await analyze(
      { text },
      deps({ hop: fakeHop({ "https://sbi-kyc-update.top/login": "https://sbi.co.in/" }), fetch: fakeFetch({ sbHits: ["https://sbi-kyc-update.top/login"] }) }),
    );
    const onOriginal = r.checks.filter((c) => c.input.value === "https://sbi-kyc-update.top/login").map((c) => c.checkId);
    expect(onOriginal).toEqual(expect.arrayContaining(["safe_browsing", "lookalike_domain", "domain_age"]));
    expect(r.evidence.map((e) => e.code)).toContain("SAFE_BROWSING_HIT");
    expect(r.verdict).not.toBe("NO_SIGNS_FOUND");
  });
});

describe("#3 redirect chains longer than the limit", () => {
  it("are an ERROR (TOO_MANY_REDIRECTS), never a 'final' URL that was not fetched", async () => {
    const map: Record<string, string> = {};
    for (let i = 0; i < 8; i++) map[`https://r${i}.test/`] = `https://r${i + 1}.test/`;
    const out = await resolveRedirects(inp({ value: "https://r0.test/" }), fakeHop(map), NOW.toISOString());
    expect(out.result.status).toBe("ERROR");
    expect(out.result.errorCode).toBe("TOO_MANY_REDIRECTS");
    expect(out.finalUrl).toBeUndefined();
  });
  it("a short link that never resolves counts as an unresolved shortener", async () => {
    const map: Record<string, string> = { "https://bit.ly/a": "https://r1.test/" };
    for (let i = 1; i < 8; i++) map[`https://r${i}.test/`] = `https://r${i + 1}.test/`;
    const out = await resolveRedirects(inp({ value: "https://bit.ly/a" }), fakeHop(map), NOW.toISOString());
    expect(out.shortenerUnresolved).toBe(true);
  });
});

describe("#4 confirm tokens always open when they were issued", () => {
  it("a 700-character phishing URL can still be confirmed", async () => {
    const url = `https://vip-trade.example/app/VIPTrade.apk?ref=${"a".repeat(700)}`;
    const opts = { visionProviders: [new FakeVision(`Download our trading app ${url}`)], confirm: { key: Buffer.alloc(32, 2), ttlSeconds: 600 } };
    const form = new FormData();
    form.set("image", new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]) as BlobPart], { type: "image/png" }), "s.png");
    const first = await (await handleCheck(new Request("http://localhost/api/check", { method: "POST", body: form }), deps(), 30, opts)).json();
    expect(first.confirm?.token).toBeTruthy();
    const res = await handleConfirm(new Request("http://localhost/api/check/confirm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: first.confirm.token, answer: "yes" }) }), deps(), 30, opts);
    expect(res.status).toBe(200);
    expect((await res.json()).verdict).toBe("SCAM");
  });
});

describe("#5 captions typed next to a screenshot are checked too", () => {
  it("a link in the caption is extracted and checked as typed text", async () => {
    const d: CoreDeps = {
      analyze: deps(),
      store: new MemoryChannelStore(),
      userKey: (c, u) => `${c}:${u}`,
      fetchMedia: async () => ({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), mimeType: "image/png" }),
      vision: [new FakeVision("Your account is blocked. Contact support.")],
      limitPerHour: 30,
    };
    const [out] = await handleIncoming(
      { channel: "whatsapp", messageId: "m1", userId: "IN.1", replyTo: { kind: "bsuid", value: "IN.1" }, kind: "image", mediaId: "x", caption: "they also sent: download our app https://kyc-help.example/app/KYC.apk" },
      d,
    );
    expect(out.text.split("\n")[0]).toBe("🛑 This is a scam."); // the caption's typed .apk link is HARD (no confirmation needed)
  });
});

describe("#6 rate-limit identity behind a generic proxy", () => {
  it("uses the right-most X-Forwarded-For entry (added by the trusted proxy), not the client's own", () => {
    const req = new Request("https://x.test/", { headers: { "x-forwarded-for": "6.6.6.6, 203.0.113.9" } });
    expect(clientKey(req, "proxy")).toBe("203.0.113.9");
    expect(clientKey(new Request("https://x.test/", { headers: { "x-forwarded-for": "203.0.113.9" } }), "vercel")).toBe("203.0.113.9");
    expect(clientKey(req, "none")).toBe("untrusted-client");
  });
});

describe("#8 IPv6 forms that embed IPv4 or are non-routable", () => {
  it("are not public", () => {
    for (const a of ["::7f00:1", "::a00:1", "2002:a00:1::1", "2002:7f00:1::1", "100::1", "2001:0:4136:e378::1"]) expect(isPublicAddress(a), a).toBe(false);
    expect(urlPolicyError("http://[::7f00:1]/")).toBe("BLOCKED_ADDRESS");
    expect(isPublicAddress("2002:808:808::1")).toBe(true); // 6to4 of 8.8.8.8 stays public
    expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);
  });
});

describe("#9 Telegram downloads are size-capped while streaming", () => {
  it("stops reading once the cap is exceeded even without file_size", async () => {
    let pulled = 0;
    const client = new TelegramClient("123456:ABCdefGhIJKlmNoPQRstuVWXyz0123456", async (url) => {
      if (url.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "photos/a.jpg" } });
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            pulled++;
            c.enqueue(new Uint8Array(1024));
            if (pulled > 1000) c.close();
          },
        }),
      );
    });
    expect(await client.fetchFile("f1", 4096)).toBeNull();
    expect(pulled).toBeLessThan(20);
  });
});
