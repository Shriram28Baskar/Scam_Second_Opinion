// Registry ingest parsers and normalisation (§6.3a.3). The RBI fixture is the live page saved on
// 2026-11-28 from https://rbi.org.in/scripts/Bs_viewcontent.aspx?Id=4235 (public, unmodified).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { domainCandidates, normaliseDomain, normaliseEntityName } from "../lib/registry/normalise";
import { parsePublisherAsOf, parseRbiAlertList } from "../lib/registry/rbi";
import { parseCsv, parseIndianDate, parseSebiList } from "../lib/registry/sebi";
import { nameTokens } from "../lib/pipeline/checks/registry";

const rbiHtml = readFileSync(new URL("./fixtures/registries/rbi_alert_list.2026-11-28.html", import.meta.url), "utf8");

describe("normalisation", () => {
  it("normalises entity names and domains deterministically", () => {
    expect(normaliseEntityName("  Ava   Trade Ltd. ")).toBe("ava trade ltd");
    expect(normaliseEntityName("Forex.com")).toBe("forex com");
    expect(normaliseDomain("https://www.avatrade.com/")).toBe("avatrade.com");
    expect(normaliseDomain("https://ftmo.com/en ")).toBe("ftmo.com");
    expect(normaliseDomain("HI.OctaFX.com")).toBe("hi.octafx.com");
    expect(normaliseDomain("Mobile Application")).toBeNull();
    expect(normaliseDomain("")).toBeNull();
    expect(normaliseDomain("https://xn--80ak6aa92e.com")).toBe("xn--80ak6aa92e.com");
  });
  it("domain candidates are host suffixes with at least two labels", () => {
    expect(domainCandidates("a.b.alpari.com")).toEqual(["a.b.alpari.com", "b.alpari.com", "alpari.com"]);
    expect(domainCandidates("www.alpari.com")).toEqual(["alpari.com"]);
    expect(domainCandidates("not a domain")).toEqual([]);
  });
});

describe("RBI Alert List parser (live page fixture)", () => {
  const r = parseRbiAlertList(rbiHtml);
  it("parses all 95 entities with the publisher's stated date", () => {
    expect(r.ok).toBe(true);
    expect(r.report.entityCount).toBe(95);
    expect(r.report.serialGaps).toEqual([]);
    expect(r.publisherAsOf).toBe("2025-11-19");
  });
  it("keeps every website of a rowspan entity (OctaFX has three)", () => {
    const octa = r.rows.filter((x) => x.name === "OctaFX").map((x) => x.domain_normalised);
    expect(octa).toEqual(["octaindia.net", "hi.octafx.com", "octafx.com"]);
    expect(r.report.rowCount).toBe(r.rows.length);
    expect(r.rows.length).toBeGreaterThan(95);
  });
  it("records 'Mobile Application' entries as name-only", () => {
    const dream = r.rows.find((x) => x.name === "Dream Trade")!;
    expect(dream.domain_normalised).toBeNull();
    expect(dream.name_normalised).toBe("dream trade");
    expect(r.report.nonDomainWebsites).toBeGreaterThanOrEqual(4);
  });
  it("first rows match the page verbatim", () => {
    expect(r.rows.slice(0, 3).map((x) => [x.name, x.website])).toEqual([
      ["Alpari", "https://alpari.com"],
      ["Anyfx", "https://anyfx.in"],
      ["Ava Trade", "https://www.avatrade.com"],
    ]);
  });
});

describe("RBI parser rejects changed or hostile formats (never guesses)", () => {
  const table = (rows: string) => `<p>Alert List (Updated as on November 19, 2025)</p><table><tr class="head"><td>Sr. No</td><td>Name</td><td>Website</td></tr>${rows}</table>`;
  it("missing header → not ok", () => {
    expect(parseRbiAlertList("<table><tr><td>1</td><td>X</td><td>https://x.com</td></tr></table>").ok).toBe(false);
  });
  it("renamed columns → not ok", () => {
    expect(parseRbiAlertList(table("").replace("Website", "URL")).ok).toBe(false);
  });
  it("no data rows → not ok", () => {
    expect(parseRbiAlertList(table("")).ok).toBe(false);
  });
  it("unexpected row shape or bad serial → not ok", () => {
    expect(parseRbiAlertList(table("<tr><td>1</td><td>X</td></tr>")).ok).toBe(false);
    expect(parseRbiAlertList(table("<tr><td>one</td><td>X</td><td>https://x.com</td></tr>")).ok).toBe(false);
    expect(parseRbiAlertList(table("<tr><td>1</td><td>X</td><td>a</td></tr><tr><td>1</td><td>Y</td><td>b</td></tr>")).ok).toBe(false);
  });
  it("continuation row before any entity → not ok", () => {
    expect(parseRbiAlertList(table("<tr><td>https://x.com</td></tr>")).ok).toBe(false);
  });
  it("markup inside cells is stripped as text, never executed", () => {
    const r = parseRbiAlertList(table('<tr><td>1</td><td><b>Evil &amp; Co</b><script>alert(1)</script></td><td>https://evil.example</td></tr>'));
    expect(r.ok).toBe(true);
    expect(r.rows[0].name).toBe("Evil & Co alert(1)");
    expect(r.rows[0].domain_normalised).toBe("evil.example");
  });
  it("publisher date: absent or ambiguous → null (never inferred)", () => {
    expect(parsePublisherAsOf("<p>no date</p>")).toBeNull();
    expect(parsePublisherAsOf("Updated as on November 19, 2025 … Updated as on May 2, 2024")).toBeNull();
    expect(parsePublisherAsOf("Updated as on Smarch 3, 2025")).toBeNull();
  });
});


// SEBI fixtures below are SYNTHETIC (hand-written for tests). The real SEBI layout is unconfirmed (V1/V2).
// These registration numbers are made up and must never be used as evidence or eval data.
const lines = (...l: string[]) => l.join("\n") + "\n";

describe("SEBI list parser (provisional, synthetic fixtures)", () => {
  const csv = lines("Name,Registration No.,Validity From,Validity To", '"Acme Research, Pvt Ltd",INH000000001,01/04/2023,31/03/2028', "Beta Analysts,INH 000000002,2024-01-15,Perpetual");
  it("parses CSV with quoted commas, normalises reg numbers and dates", () => {
    const r = parseSebiList(csv, "sebi_ra");
    expect(r.ok).toBe(true);
    expect(r.formatCheckPassed).toBe(true);
    expect(r.rows).toEqual([
      { reg_no: "INH000000001", name: "Acme Research, Pvt Ltd", category: "RA", valid_from: "2023-04-01", valid_to: "2028-03-31", name_normalised: "acme" },
      { reg_no: "INH000000002", name: "Beta Analysts", category: "RA", valid_from: "2024-01-15", valid_to: null, name_normalised: nameTokens("Beta Analysts").join(" ") },
    ]);
  });
  it("parses an HTML-table export with header aliases", () => {
    const html = "<table><tr><th>Sr</th><th>Name of the Entity</th><th>Registration Number</th></tr><tr><td>1</td><td>Gamma &amp; Co</td><td>INA000000003</td></tr></table>";
    const r = parseSebiList(html, "sebi_ia");
    expect(r.ok).toBe(true);
    expect(r.rows[0]).toMatchObject({ reg_no: "INA000000003", name: "Gamma & Co", category: "IA" });
  });
  it("a number with the wrong prefix or shape fails the format gate (not approvable)", () => {
    const r = parseSebiList(lines("Name,Registration No", "X,INA000000001", "Y,INH00000002"), "sebi_ra");
    expect(r.ok).toBe(true);
    expect(r.formatCheckPassed).toBe(false);
    expect(r.report.formatFailures.map((f) => f.value)).toEqual(["INA000000001", "INH00000002"]);
  });
  it("unknown layout or missing columns → parse failure (rejected)", () => {
    expect(parseSebiList("just some text", "sebi_ra").ok).toBe(false);
    expect(parseSebiList(lines("Name,Phone", "X,123"), "sebi_ra").ok).toBe(false);
  });
  it("identical duplicates are dropped; conflicting duplicates fail", () => {
    const dup = parseSebiList(lines("Name,Registration No", "X,INH000000001", "X,INH000000001"), "sebi_ra");
    expect(dup.ok).toBe(true);
    expect(dup.rows).toHaveLength(1);
    expect(dup.report.duplicateRowsDropped).toBe(1);
    expect(parseSebiList(lines("Name,Registration No", "X,INH000000001", "Y,INH000000001"), "sebi_ra").ok).toBe(false);
  });
  it("CSV and date helpers", () => {
    expect(parseCsv('a,"b ""q"" c"\r\n1,2')).toEqual([["a", 'b "q" c'], ["1", "2"]]);
    expect(parseIndianDate("31/02/2024")).toBeNull();
    expect(parseIndianDate("05-Mar-2025")).toBe("2025-03-05");
    expect(parseIndianDate("Sep 25, 2026")).toBe("2026-09-25");
    expect(parseIndianDate("tomorrow")).toBeNull();
  });
});
