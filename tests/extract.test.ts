import { describe, expect, it } from "vitest";
import { extractEntities, normalizeUrl } from "../lib/pipeline/extract";
import { detectLanguage, normalizeText } from "../lib/pipeline/normalize";

const kinds = (text: string, kind: string) => extractEntities(normalizeText(text)).inputs.filter((i) => i.kind === kind).map((i) => i.value);

describe("normalizeText", () => {
  it("converts Devanagari and Tamil digits to ASCII and strips zero-width characters", () => {
    expect(normalizeText("९८७६५४३२१० and ௧௨௩")).toBe("9876543210 and 123");
    expect(normalizeText("O\u200BT\u200DP")).toBe("OTP");
  });
});

describe("URL extraction", () => {
  it("finds scheme, www and bare domains, normalises host and strips tracking params", () => {
    const urls = kinds("Visit https://SBI-KYC.top/login?utm_source=wa&id=7 or www.example.in/x and zerodha-vip.xyz now", "url");
    expect(urls).toEqual(["https://sbi-kyc.top/login?id=7", "http://www.example.in/x", "http://zerodha-vip.xyz/"]);
  });

  it("does not treat e-mail domains, Rs.500 or e.g as URLs", () => {
    expect(kinds("mail me at a.b@gmail.com, pay Rs.500 e.g today", "url")).toEqual([]);
  });

  it("punycode-encodes IDN hosts", () => {
    expect(normalizeUrl("https://ѕbi.co.in/")).toMatch(/^https:\/\/xn--/);
  });

  it("rejects non-http schemes", () => {
    expect(normalizeUrl("javascript:alert(1)")).toBeNull();
  });
});

describe("phone extraction", () => {
  it("normalises Indian mobiles in several formats", () => {
    expect(kinds("call +91 98765 43210 or 09876543211 or 9876543212", "phone")).toEqual(["+919876543210", "+919876543211", "+919876543212"]);
  });

  it("extracts international numbers and flags them as non +91", () => {
    expect(kinds("WhatsApp +44 7700 900123 for VIP access", "phone")).toEqual(["+447700900123"]);
  });

  it("does not read a 12-digit transaction id as a phone number", () => {
    expect(kinds("UTR 412345678901 credited", "phone")).toEqual([]);
  });
});

describe("UPI, SEBI and amounts", () => {
  it("extracts UPI IDs but not e-mail addresses", () => {
    expect(kinds("pay ramesh.k@ybl or abc.brk@validhdfc, not me@gmail.com", "upi")).toEqual(["ramesh.k@ybl", "abc.brk@validhdfc"]);
  });

  it("extracts SEBI registration numbers for IA/RA/broker/PMS", () => {
    expect(kinds("Reg INH000012345, INA000001234, inz000196637 and INP 000001111", "sebi_reg_no")).toEqual(["INH000012345", "INA000001234", "INZ000196637", "INP000001111"]);
  });

  it("parses rupee amounts with lakh/crore words in en/hi/ta", () => {
    const amounts = extractEntities(normalizeText("Pay ₹50,000 now, earn Rs 2 lakh, 1.5 करोड़ रुपये, 3 லட்சம் ரூபாய்")).amounts.map((a) => a.rupees);
    expect(amounts).toEqual([50000, 200000, 15000000, 300000]);
  });

  it("marks values read from an image as PENDING confirmation", () => {
    const [u] = extractEntities("visit sbi-kyc.top", "ocr").inputs;
    expect(u.origin).toBe("ocr");
    expect(u.confirmation).toBe("PENDING");
  });

  it("§6.2 bank details: IFSC codes, and account numbers near account words, masked at extraction", () => {
    const e = extractEntities(normalizeText("Transfer to A/c no 123456789012, IFSC hdfc0001234. Acc No: 5012 not this. बैंक खाता 98765432109 IFSC SBIN0001234"));
    expect(e.bank.ifsc).toEqual(["HDFC0001234", "SBIN0001234"]);
    expect(e.bank.accounts).toEqual(["********9012", "*******2109"]);
    expect(JSON.stringify(e)).not.toContain("123456789012");
    expect(JSON.stringify(e)).not.toContain("98765432109");
  });

  it("§6.2 bank details: a bare phone number or a code-like word is not an account or IFSC", () => {
    const e = extractEntities("Call 9876543210 or ref ABCD1234567 and HDFC00012345 today");
    expect(e.bank).toEqual({ ifsc: [], accounts: [] });
  });

  it("detects .apk links and filenames", () => {
    expect(extractEntities("download https://x.test/app/trade.apk").apkMentioned).toBe(true);
    expect(extractEntities("install VIPTrader.apk").apkMentioned).toBe(true);
  });
});

describe("G8: SEBI numbers spelled out in hi/ta voice transcripts (stt only)", () => {
  const sebi = (text: string, origin: "stt" | "message_text" = "stt") =>
    extractEntities(normalizeText(text), origin).inputs.filter((i) => i.kind === "sebi_reg_no");

  it("reads the transcripts Saaras actually produced (2026-12-02, V11) as INH000012345, still PENDING with origin stt", () => {
    for (const text of ["मेरा रजिस्ट्रेशन नंबर आई एन एच 000012345 है", "என் பதிவு எண் ஐஎன்ஹெச் 000012345"]) {
      const [v, ...rest] = sebi(text);
      expect(rest, text).toEqual([]);
      expect(v.value, text).toBe("INH000012345");
      expect(v.origin).toBe("stt");
      expect(v.confirmation).toBe("PENDING");
      expect(text.slice(v.sourceSpan!.start, v.sourceSpan!.end)).toMatch(/000012345$/);
    }
  });

  it("covers the other categories and separators; digits may be grouped", () => {
    expect(sebi("आई-एन-ए 000 001 234").map((v) => v.value)).toEqual(["INA000001234"]);
    expect(sebi("आई एन ज़ेड 000196637").map((v) => v.value)).toEqual(["INZ000196637"]);
    expect(sebi("आई एन पी 000001111").map((v) => v.value)).toEqual(["INP000001111"]);
    expect(sebi("ஐ என் ஏ 000001234").map((v) => v.value)).toEqual(["INA000001234"]);
    expect(sebi("ஐஎன்பி 000001111").map((v) => v.value)).toEqual(["INP000001111"]);
  });

  it("is narrow: not on typed text, not with 8 or 10 digits, and a Latin number is not counted twice", () => {
    expect(sebi("आई एन एच 000012345", "message_text")).toEqual([]);
    expect(sebi("आई एन एच 00001234")).toEqual([]);
    expect(sebi("आई एन एच 0000123456")).toEqual([]);
    expect(sebi("INH000012345").map((v) => v.value)).toEqual(["INH000012345"]);
  });
});

describe("detectLanguage", () => {
  it("detects scripts and code-mixed text", () => {
    expect(detectLanguage("आपका खाता बंद हो जाएगा").language).toBe("hi");
    expect(detectLanguage("உங்கள் கணக்கு முடக்கப்படும்").language).toBe("ta");
    expect(detectLanguage("aapka account block ho jayega, turant KYC karo").mix).toBe("hinglish");
    expect(detectLanguage("Your parcel is held at customs").language).toBe("en");
  });
});
