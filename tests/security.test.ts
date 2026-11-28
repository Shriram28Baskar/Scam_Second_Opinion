import { describe, expect, it } from "vitest";
import { isPublicAddress, urlPolicyError } from "../lib/security/ssrf";
import { luhnValid, redact, verhoeffValid } from "../lib/security/redact";
import { resolveRedirects } from "../lib/pipeline/checks/network";
import { fakeHop, inp, NOW } from "./helpers";
import { clientKey, readBodyCapped } from "../lib/server/checkHandler";
import { decodeTokenKey, openCheckToken, sealCheckToken } from "../lib/security/checkToken";

describe("SSRF guards (§10)", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.5.4", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fc00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::10.0.0.1"])(
    "blocks %s",
    (ip) => expect(isPublicAddress(ip)).toBe(false),
  );

  it.each(["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])("allows public %s", (ip) => expect(isPublicAddress(ip)).toBe(true));

  it("rejects non-http schemes, credentials, odd ports, localhost and literal private IPs", () => {
    expect(urlPolicyError("ftp://x.test/")).toBe("SCHEME_NOT_ALLOWED");
    expect(urlPolicyError("http://user:pw@x.test/")).toBe("CREDENTIALS_IN_URL");
    expect(urlPolicyError("http://x.test:8080/")).toBe("PORT_NOT_ALLOWED");
    expect(urlPolicyError("http://localhost/")).toBe("BLOCKED_ADDRESS");
    expect(urlPolicyError("http://169.254.169.254/latest/meta-data")).toBe("BLOCKED_ADDRESS");
    expect(urlPolicyError("http://[::1]/")).toBe("BLOCKED_ADDRESS");
    expect(urlPolicyError("https://example.com/")).toBeNull();
  });

  it("a redirect to a private address stops the chain with an error code (no evidence)", async () => {
    const out = await resolveRedirects(inp({ value: "https://bit.ly/x" }), fakeHop({ "https://bit.ly/x": "http://169.254.169.254/latest" }), NOW.toISOString());
    expect(out.result.status).toBe("ERROR");
    expect(out.result.errorCode).toBe("BLOCKED_ADDRESS");
    expect(out.result.evidence).toEqual([]);
  });

  it("stops after 5 redirects", async () => {
    const map: Record<string, string> = {};
    for (let i = 0; i < 8; i++) map[`https://a${i}.test/`] = `https://a${i + 1}.test/`;
    const out = await resolveRedirects(inp({ value: "https://a0.test/" }), fakeHop(map), NOW.toISOString());
    expect(out.finalUrl).toBe("https://a5.test/");
  });
});

describe("redaction (§10)", () => {
  it("validates Luhn and Verhoeff", () => {
    expect(luhnValid("4111111111111111")).toBe(true);
    expect(luhnValid("4111111111111112")).toBe(false);
    expect(verhoeffValid("236")).toBe(true);
    expect(verhoeffValid("237")).toBe(false);
  });

  it("redacts OTPs, cards, PAN and account numbers but leaves ordinary numbers", () => {
    const out = redact("OTP is 482913. Card 4111 1111 1111 1111. PAN ABCDE1234F. A/c no 123456789012. Order 5551234.");
    expect(out).not.toContain("482913");
    expect(out).not.toContain("4111 1111 1111 1111");
    expect(out).toContain("[PAN]");
    expect(out).not.toContain("123456789012");
    expect(out).toContain("Order 5551234");
  });
});

describe("abuse limits (security review 2026-11-28)", () => {
  it("redirect resolution has an overall time budget across hops", async () => {
    let hops = 0;
    const slowHop = async (url: string) => {
      hops++;
      await new Promise((r) => setTimeout(r, 40));
      return { status: 302, location: url.replace(/(\d+)\/$/, (_m, n: string) => `${Number(n) + 1}/`) };
    };
    const started = Date.now();
    const out = await resolveRedirects(inp({ value: "https://a0.test/1/" }), slowHop, NOW.toISOString(), 100);
    expect(Date.now() - started).toBeLessThan(400);
    expect(out.result.status).toBe("ERROR");
    expect(out.result.errorCode).toBe("TIMEOUT");
    expect(hops).toBeLessThan(5);
  });
  it("forwarding headers are trusted only behind a trusted proxy (Vercel overwrites them)", () => {
    const req = new Request("https://x.test/api/check", { headers: { "x-forwarded-for": "6.6.6.6, 1.2.3.4", "x-vercel-forwarded-for": "9.9.9.9" } });
    expect(clientKey(req, false)).toBe("untrusted-client");
    expect(clientKey(req, true)).toBe("9.9.9.9");
    expect(clientKey(new Request("https://x.test/", { headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" } }), true)).toBe("1.2.3.4");
  });
  it("oversized bodies are refused from Content-Length or while streaming, before buffering", async () => {
    const big = new Request("https://x.test/", { method: "POST", headers: { "content-length": "10000000" }, body: "x" });
    expect(await readBodyCapped(big, 1024)).toEqual({ ok: false });
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(512));
        if (pulled > 100) c.close();
      },
    });
    const streamed = new Request("https://x.test/", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect(await readBodyCapped(streamed, 1024)).toEqual({ ok: false });
    expect(pulled).toBeLessThan(10);
    expect(await readBodyCapped(new Request("https://x.test/", { method: "POST", body: '{"a":1}' }), 1024)).toEqual({ ok: true, text: '{"a":1}' });
  });
});

describe("confirm token (AES-256-GCM, stateless)", () => {
  const key = Buffer.alloc(32, 7);
  const data = { text: "Pay to vip@ybl, INH000012345", pending: ["sebi_reg_no:INH000012345"], lang: "ta" as const };
  it("round-trips and hides the transcript", () => {
    const t = sealCheckToken(data, key, 600, 1_000_000);
    expect(t).not.toContain("INH000012345");
    expect(Buffer.from(t, "base64url").toString("latin1")).not.toContain("INH000012345");
    const o = openCheckToken(t, key, 1_000_000 + 599_000);
    expect(o.ok && o.payload).toMatchObject({ v: 1, ...data });
  });
  it("expires, and rejects tampering, the wrong key and junk", () => {
    const t = sealCheckToken(data, key, 600, 1_000_000);
    expect(openCheckToken(t, key, 1_000_000 + 601_000)).toEqual({ ok: false, code: "TOKEN_EXPIRED" });
    const b = Buffer.from(t, "base64url");
    b[20] ^= 1;
    expect(openCheckToken(b.toString("base64url"), key, 1_000_000)).toEqual({ ok: false, code: "TOKEN_INVALID" });
    expect(openCheckToken(t, Buffer.alloc(32, 8), 1_000_000)).toEqual({ ok: false, code: "TOKEN_INVALID" });
    for (const junk of ["", "a", "!!!", "x".repeat(50_000)]) expect(openCheckToken(junk, key).ok).toBe(false);
  });
  it("keys shorter than 32 bytes are refused", () => {
    expect(decodeTokenKey(Buffer.alloc(16).toString("base64"))).toBeNull();
    expect(decodeTokenKey(Buffer.alloc(32, 1).toString("base64"))?.length).toBe(32);
  });
});
