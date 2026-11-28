import { describe, expect, it } from "vitest";
import { isPublicAddress, urlPolicyError } from "../lib/security/ssrf";
import { luhnValid, redact, verhoeffValid } from "../lib/security/redact";
import { resolveRedirects } from "../lib/pipeline/checks/network";
import { fakeHop, inp, NOW } from "./helpers";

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
