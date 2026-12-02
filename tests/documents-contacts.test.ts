// G3 (spec §5 item 5): WhatsApp `document` (an APK filename is a HIGH signal; a PDF "FIR"/"arrest warrant"
// is not read) and `contacts` (a shared contact card means: check that number). All data synthetic.
import { beforeEach, describe, expect, it } from "vitest";
import { handleIncoming, type CoreDeps } from "../lib/channels/core";
import { MemoryChannelStore } from "../lib/channels/memoryStore";
import type { Incoming } from "../lib/channels/types";
import { parseWhatsAppWebhook } from "../lib/channels/whatsapp";
import { analyze } from "../lib/pipeline";
import { clearRdapCache } from "../lib/pipeline/checks/network";
import { clearTacticCache } from "../lib/pipeline/tactics";
import type { CheckRecordContext } from "../lib/server/checkRecords";
import { resetRateLimits } from "../lib/server/rateLimit";
import { deps, FakeProvider } from "./helpers";

beforeEach(() => {
  clearTacticCache();
  clearRdapCache();
  resetRateLimits();
});

const wa = (messages: unknown[]) => ({
  object: "whatsapp_business_account",
  entry: [{ id: "1", changes: [{ field: "messages", value: { messaging_product: "whatsapp", contacts: [{ profile: { name: "A" }, user_id: "IN.1234567890" }], messages } }] }],
});

describe("WhatsApp parsing: document and contacts (G3)", () => {
  it("a document keeps its filename, MIME type and caption (cleaned and capped); the media id is not needed", () => {
    const r = parseWhatsAppWebhook(
      wa([
        { id: "wamid.d1", from_user_id: "IN.1234567890", type: "document", document: { id: "media-d", filename: "PMKisan_Update\u0007.apk", mime_type: "application/vnd.android.package-archive", caption: "install to get ₹6000", sha256: "x" } },
        { id: "wamid.d2", from_user_id: "IN.1234567890", type: "document", document: { id: "media-e", filename: `${"a".repeat(400)}.pdf`, mime_type: "application/pdf" } },
      ]),
    );
    expect(r.ok && r.messages[0]).toMatchObject({ kind: "document", filename: "PMKisan_Update.apk", mimeType: "application/vnd.android.package-archive", caption: "install to get ₹6000" });
    expect(r.ok && (r.messages[1] as { filename: string }).filename.length).toBeLessThanOrEqual(200);
  });
  it("a contacts card yields its phone numbers (at most 5 cards × 5 numbers), never its other fields", () => {
    const card = (name: string, phones: string[]) => ({ name: { formatted_name: name }, phones: phones.map((phone) => ({ phone, type: "CELL" })), emails: [{ email: "x@example.com" }] });
    const r = parseWhatsAppWebhook(wa([{ id: "wamid.c1", from_user_id: "IN.1234567890", type: "contacts", contacts: [card("Bank Officer", ["+44 7700 900123", "+91 98765 43210"]), ...Array.from({ length: 9 }, (_, i) => card(`x${i}`, Array.from({ length: 9 }, (_, j) => `+9198765000${i}${j}`)))] }]));
    expect(r.ok && r.messages[0].kind).toBe("contacts");
    const m = (r.ok ? r.messages[0] : null) as Extract<Incoming, { kind: "contacts" }>;
    expect(m.contacts).toHaveLength(5);
    expect(m.contacts[0]).toEqual({ phones: ["+44 7700 900123", "+91 98765 43210"] });
    expect(m.contacts.every((c) => c.phones.length <= 5)).toBe(true);
    expect(JSON.stringify(m)).not.toContain("example.com");
  });
  it("a document without a filename or a contacts card without numbers stays well-formed", () => {
    const r = parseWhatsAppWebhook(wa([{ id: "wamid.d3", from_user_id: "IN.1234567890", type: "document", document: { id: "m" } }, { id: "wamid.c2", from_user_id: "IN.1234567890", type: "contacts", contacts: [{ name: { formatted_name: "x" } }] }]));
    expect(r.ok && r.messages.map((m) => m.kind)).toEqual(["document", "contacts"]);
  });
});

describe("pipeline: an attachment we could not read keeps coverage incomplete (G3)", () => {
  it("unreadAttachment adds a required document_content check that couldn't run: never NO_SIGNS_FOUND", async () => {
    const d = deps({ providers: [new FakeProvider({ tactics: [], scam_type: "none", risk: 0 })] });
    const plain = await analyze({ text: "Attached file: Meeting_Notes.pdf" }, d);
    const unread = await analyze({ text: "Attached file: Meeting_Notes.pdf", unreadAttachment: true }, d);
    const doc = unread.checks.find((c) => c.checkId === "document_content");
    expect(doc).toMatchObject({ status: "ERROR", errorCode: "CONTENT_NOT_READ", required: true });
    expect(doc?.evidence).toEqual([]);
    expect(unread.coverage.complete).toBe(false);
    expect(unread.verdict).not.toBe("NO_SIGNS_FOUND");
    expect(plain.checks.some((c) => c.checkId === "document_content")).toBe(false);
  });
});

function setup(over: Partial<CoreDeps> = {}) {
  const fetched: string[] = [];
  const recorded: CheckRecordContext[] = [];
  const d: CoreDeps = {
    analyze: deps({ providers: [new FakeProvider({ tactics: [], scam_type: "none", risk: 5 })] }),
    store: new MemoryChannelStore(),
    userKey: (c, u) => `${c}:${u}`,
    fetchMedia: async (m) => (fetched.push(m.kind), null),
    vision: [],
    limitPerHour: 30,
    recorder: { record: async (_r, c) => (recorded.push(c), { checkId: "c", caseId: null }), forget: async () => true },
    ...over,
  };
  return { d, fetched, recorded };
}
let n = 0;
const base = () => ({ channel: "whatsapp" as const, messageId: `m${++n}`, userId: "IN.1", replyTo: { kind: "bsuid" as const, value: "IN.1" } });

describe("chat: documents and contact cards (G3)", () => {
  it("an APK document is checked by its filename (sideload rule), without downloading it", async () => {
    const { d, fetched, recorded } = setup();
    const [out] = await handleIncoming({ ...base(), kind: "document", filename: "PMKisan_Update.apk", mimeType: "application/vnd.android.package-archive", caption: "Install to get ₹6000 today" }, d);
    expect(out.text).toMatch(/app/i);
    expect(out.text).not.toContain("couldn't open");
    expect(fetched).toEqual([]);
    expect(recorded[0]).toMatchObject({ inputType: "document" });
    const r = await analyze({ text: "Attached file: PMKisan_Update.apk" }, d.analyze);
    expect(r.checks.find((c) => c.checkId === "sideload_app")?.status).toBe("MATCH");
  });
  it("a PDF says plainly that its content wasn't read, and is never 'no warning signs'", async () => {
    const { d } = setup();
    const [out] = await handleIncoming({ ...base(), kind: "document", filename: "CBI_Arrest_Warrant.pdf", mimeType: "application/pdf" }, d);
    expect(out.text).toContain("couldn't open");
    expect(out.text).not.toMatch(/no warning signs/i);
  });
  it("a contact card checks the shared numbers (the number reaches phone_origin)", async () => {
    const { d, recorded } = setup();
    const [out] = await handleIncoming({ ...base(), kind: "contacts", contacts: [{ phones: ["+44 7700 900123"] }] }, d);
    expect(out.text.length).toBeGreaterThan(0);
    expect(recorded[0]).toMatchObject({ inputType: "contacts", rawText: "Shared contact: +44 7700 900123" });
    // A foreign number alone is not a finding (phone_origin needs an Indian claim): it is checked, NO_MATCH.
    const r = await analyze({ text: "Shared contact: +44 7700 900123" }, d.analyze);
    expect(r.checks.find((c) => c.checkId === "phone_origin")).toMatchObject({ status: "NO_MATCH", input: { kind: "phone" } });
  });
  it("a contact card without numbers gets a short explanation, not an analysis", async () => {
    const { d, recorded } = setup();
    const [out] = await handleIncoming({ ...base(), kind: "contacts", contacts: [{ phones: [] }] }, d);
    expect(out.text).toContain("no phone number");
    expect(recorded).toEqual([]);
  });
});

describe("APK filenames the sideload rule must catch (review finding 2)", () => {
  const d = () => deps({ providers: [new FakeProvider({ tactics: [], scam_type: "none", risk: 0 })] });
  it.each(["SBI KYC (1).apk", "बैंक_अपडेट.apk", "PM-Kisan[2].APK", "update.apk.pdf"])("'%s' fires sideload_app", async (name) => {
    const r = await analyze({ text: `Attached file: ${name}` }, d());
    expect(r.checks.find((c) => c.checkId === "sideload_app" && c.status === "MATCH")).toBeTruthy();
    expect(r.verdict).not.toBe("NO_SIGNS_FOUND");
  });
  it("a document whose .apk name the rule can't read is treated as unread (never a silent pass)", async () => {
    const { d: core } = setup();
    const [out] = await handleIncoming({ ...base(), kind: "document", filename: ".apk", mimeType: "application/vnd.android.package-archive" }, core);
    expect(out.text).toContain("couldn't open");
  });
});
