// SEBI .xls exports (IntmExportAction.do, layout read from the owner's 2026-12-14 downloads).
// Synthetic workbooks built here with SheetJS in the same shape: title row, group-header row
// ("Validity" over From/To), header row with repeated Address columns, then data rows.
import * as XLSX from "xlsx";
import { describe, expect, it } from "vitest";
import { IngestRefused, planIngest } from "../lib/registry/ingest";
import { parseSebiXls } from "../lib/registry/sebi";
import { isOle2, readXlsSheet } from "../lib/registry/xls";

const HEADER = ["Name", "Registration No.", "Contact Person", "Address", "Email-Id", "Telephone", "Fax", "City", "State", "Pincode", "Address", "Email-Id", "Telephone", "Fax", "City", "State", "Pincode", "From", "To", "Country"];
const GROUP = Array<string>(HEADER.length).fill("");
GROUP[3] = "Address";
GROUP[10] = "Correspondence Address";
GROUP[17] = "Validity";

function row(name: string, reg: string, from = "Aug 28, 2020", to = "Perpetual"): string[] {
  const r = Array<string>(HEADER.length).fill("");
  r[0] = name;
  r[1] = reg;
  r[17] = from;
  r[18] = to;
  return r;
}

function xls(title: string, rows: string[][], sheet = "Data"): Uint8Array {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[title], GROUP, HEADER, ...rows]), sheet);
  return new Uint8Array(XLSX.write(wb, { bookType: "biff8", type: "array" }) as ArrayBuffer);
}

const RA = (rows: string[][]) => xls("Research Analyst as on Dec 14, 2026", rows);

describe("SEBI .xls export (BIFF8)", () => {
  it("reads only the OLE2 container: CSV, HTML or XLSX bytes under an .xls name are refused", () => {
    expect(isOle2(RA([row("Acme Research", "INH000000016")]))).toBe(true);
    const enc = new TextEncoder();
    expect(readXlsSheet(enc.encode("Name,Registration No.\nX,INH000000016"), "Data")).toMatchObject({ ok: false });
    expect(readXlsSheet(enc.encode("<table><tr><td>x</td></tr></table>"), "Data")).toMatchObject({ ok: false });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["a"]]), "Data");
    const xlsx = new Uint8Array(XLSX.write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer);
    expect(readXlsSheet(xlsx, "Data")).toMatchObject({ ok: false });
    expect(parseSebiXls(xlsx, "sebi_ra").ok).toBe(false);
  });

  it("parses the real layout: Validity From/To under a group header, Perpetual → no end date, as-of from the title", () => {
    const r = parseSebiXls(RA([row("Acme Research Pvt Ltd", "INH000000016", "Aug 28, 2020"), row("Beta Analysts", "INH 000000024", "Jan 5, 2021", "Jan 4, 2031")]), "sebi_ra");
    expect(r.ok).toBe(true);
    expect(r.formatCheckPassed).toBe(true);
    expect(r.publisherAsOf).toBe("2026-12-14");
    expect(r.report.layout).toBe("xls");
    expect(r.rows.map((x) => [x.reg_no, x.category, x.valid_from, x.valid_to])).toEqual([
      ["INH000000016", "RA", "2020-08-28", null],
      ["INH000000024", "RA", "2021-01-05", "2031-01-04"],
    ]);
    expect(r.report.unparsedDates).toBe(0);
  });

  it("a file whose title names another list is refused (wrong file for this registry)", () => {
    const r = parseSebiXls(RA([row("Acme", "INA000000037")]), "sebi_ia");
    expect(r.ok).toBe(false);
    expect(r.report.errors.join(" ")).toMatch(/TITLE_MISMATCH/);
  });

  it("an .xls with no title, no Data sheet or no header is a parse failure, never a guess", () => {
    expect(parseSebiXls(xls("", [row("Acme", "INH000000016")]), "sebi_ra").ok).toBe(false);
    expect(parseSebiXls(xls("Research Analyst as on Dec 14, 2026", [row("Acme", "INH000000016")], "Sheet1"), "sebi_ra").ok).toBe(false);
  });

  it("reviewed exceptions: old-style INB broker numbers are skipped and counted, only for brokers", () => {
    const brokers = xls("Registered Stock Brokers in equity segment as on Dec 14, 2026", [row("Zeta Broking", "INZ000010231"), row("Old Broker", "INB011326437"), row("Older Broker", "INB011290633")]);
    const b = parseSebiXls(brokers, "sebi_broker");
    expect(b.ok).toBe(true);
    expect(b.formatCheckPassed).toBe(true);
    expect(b.rows.map((x) => x.reg_no)).toEqual(["INZ000010231"]);
    expect(b.report.skipped).toEqual([{ reason: "OLD_STYLE_BROKER_NUMBER", count: 2 }]);
    // The same pattern is NOT an exception for another list.
    const ra = parseSebiXls(RA([row("Acme", "INH000000016"), row("Odd", "INB011326437")]), "sebi_ra");
    expect(ra.formatCheckPassed).toBe(false);
  });

  it("reviewed exceptions by exact row: the same number under another name still fails the gate", () => {
    const ia = (name: string) => parseSebiXls(xls("Investment Adviser as on Dec 14, 2026", [row("Acme Advisers", "INA000000037"), row(name, "INAIFSC10001")]), "sebi_ia");
    const listed = ia("Aavishkaar Investment Advisers IFSC Private Limited");
    expect(listed.formatCheckPassed).toBe(true);
    expect(listed.report.skipped).toEqual([{ reason: "IFSC_NUMBERING", count: 1 }]);
    expect(listed.rows).toHaveLength(1);
    expect(ia("Someone Else Advisers").formatCheckPassed).toBe(false);
    const pms = parseSebiXls(xls("Registered Portfolio Managers as on Dec 14, 2026", [row("Prime PMS", "INP000000187"), row("Finwizard Technology Private Limited", "")]), "sebi_pms");
    expect(pms.formatCheckPassed).toBe(true);
    expect(pms.report.skipped).toEqual([{ reason: "BLANK_REGISTRATION_NUMBER", count: 1 }]);
  });

  it("brokers: one number listed under different names on different exchanges keeps every name, joined by ' | '", () => {
    const brokers = (rows: string[][]) => parseSebiXls(xls("Registered Stock Brokers in equity segment as on Dec 14, 2026", rows), "sebi_broker");
    const b = brokers([
      row("ISS ENTERPRISE LIMITED", "INZ000157633", "Jan 1, 2019"),
      row("Zeta Broking", "INZ000010231"),
      row("DAILY GONG FINANCIAL SERVICES LIMITED", "INZ000157633", "Mar 2, 2018"),
      // Same name in another case or legal-form spelling: one name, not two.
      row("NUVAMA WEALTH AND INVESTMENT LIMITED", "INZ000005231"),
      row("Nuvama Wealth and Investment Limited", "INZ000005231"),
      row("ISS ENTERPRISE LTD.", "INZ000157633"),
    ]);
    expect(b.ok).toBe(true);
    expect(b.formatCheckPassed).toBe(true);
    const iss = b.rows.find((x) => x.reg_no === "INZ000157633")!;
    expect(iss.name).toBe("ISS ENTERPRISE LIMITED | DAILY GONG FINANCIAL SERVICES LIMITED");
    expect(iss.name_normalised).toBe("iss enterprise | daily gong");
    expect(iss.valid_from).toBe("2018-03-02"); // earliest stated start
    expect(b.rows.find((x) => x.reg_no === "INZ000005231")!.name).toBe("NUVAMA WEALTH AND INVESTMENT LIMITED");
    expect(b.rows).toHaveLength(3);
    expect(b.report.mergedNames).toBe(1);
    expect(b.report.duplicateRowsDropped).toBe(2);
  });

  it("brokers: a source name that itself contains '|' fails the parse (the separator must stay unambiguous)", () => {
    const r = parseSebiXls(xls("Registered Stock Brokers in equity segment as on Dec 14, 2026", [row("A | B Broking", "INZ000010231")]), "sebi_broker");
    expect(r.ok).toBe(false);
    expect(r.report.errors.join(" ")).toMatch(/NAME_CONTAINS_SEPARATOR/);
  });

  it("other lists: a number under two different names is still a conflicting duplicate (fails)", () => {
    const r = parseSebiXls(RA([row("Acme Research", "INH000000016"), row("Other Research", "INH000000016")]), "sebi_ra");
    expect(r.ok).toBe(false);
    expect(r.report.errors.join(" ")).toMatch(/CONFLICTING_DUPLICATE/);
  });

  it("any other malformed number still sends the snapshot to review (not approvable)", () => {
    const r = parseSebiXls(RA([row("Acme", "INH000000016"), row("Typo", "INH00000002")]), "sebi_ra");
    expect(r.ok).toBe(true);
    expect(r.formatCheckPassed).toBe(false);
    expect(r.report.formatFailures.map((f) => f.value)).toEqual(["INH00000002"]);
  });
});

describe("planIngest with a SEBI .xls", () => {
  const url = "https://www.sebi.gov.in/sebiweb/other/OtherAction.do?doRecognisedFpi=yes&intmId=14";
  const bytes = RA([row("Acme Research Pvt Ltd", "INH000000016")]);
  it("takes the publisher's date from the file; an operator date must agree with it", () => {
    const a = planIngest({ registry: "sebi_ra", bytes, sourceUrl: url });
    expect(a.p_parse_ok).toBe(true);
    expect(a.p_format_check_passed).toBe(true);
    expect(a.p_publisher_as_of).toBe("2026-12-14");
    expect(a.p_validation_report.publisherAsOfSource).toBe("parsed_from_file");
    expect(planIngest({ registry: "sebi_ra", bytes, sourceUrl: url, statedAsOf: "2026-12-14" }).p_publisher_as_of).toBe("2026-12-14");
    expect(() => planIngest({ registry: "sebi_ra", bytes, sourceUrl: url, statedAsOf: "2026-12-01" })).toThrow(IngestRefused);
  });
});
