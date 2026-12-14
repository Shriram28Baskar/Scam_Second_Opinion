// Day 5 two-phone system tests (spec §7, §13 beats 2–5, §14 M5) through the REAL webhook handlers
// (whatsappReceive / telegramReceive → core → GuardianService → MemoryGuardianStore). Only Meta,
// Telegram, the LLM, vision, STT and the registry are faked. Phones:
//   Amma  (elder)              WhatsApp, BSUID IN.1000000001, phone 919876500001
//   Priya (primary guardian)   WhatsApp, BSUID IN.2000000002, phone 919876500002
//   Ravi  (second guardian)    Telegram, chat 7000000003
// Every message is synthetic; numbers and domains are made up.
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryChannelStore } from "../lib/channels/memoryStore";
import { TelegramClient } from "../lib/channels/telegram";
import { BUTTON_IDS } from "../lib/channels/types";
import { WhatsAppClient } from "../lib/channels/whatsapp";
import { GuardianService, BTN } from "../lib/guardian/service";
import { MemoryGuardianStore } from "../lib/guardian/store";
import type { LlmProvider } from "../lib/llm/provider";
import { analyze } from "../lib/pipeline";
import { clearRdapCache } from "../lib/pipeline/checks/network";
import { clearTacticCache } from "../lib/pipeline/tactics";
import { resetRateLimits } from "../lib/server/rateLimit";
import { tickResponse } from "../lib/server/guardianTick";
import { resetTickClock, telegramReceive, whatsappReceive } from "../lib/server/webhooks";
import voiceFixtures from "./fixtures/voice/voice_fixtures.json";
import { deps, FakeProvider, memoryRegistry } from "./helpers";
import type { AnalysisResult } from "../lib/pipeline/types";
import type { CheckRecordContext, CheckRecorder } from "../lib/server/checkRecords";

const AMMA = { bsuid: "IN.1000000001", phone: "919876500001", name: "Amma" };
const PRIYA = { bsuid: "IN.2000000002", phone: "919876500002", name: "Priya" };
const RAVI = { chat: 7000000003, name: "Ravi" };
const APP_SECRET = "guardian-system-app-secret";
const TG_SECRET = "guardian-system-telegram-secret-1";
const TG_TOKEN = "123456789:AAEhBOweik6ad6PsVMRxjeQKdf1-nzXyAbc";

const TAMIL_STOCK_GROUP = "VIP பங்கு டிப்ஸ் குழு. நாங்கள் SEBI பதிவு பெற்றவர்கள் (INH000012345). மாதம் 30% லாபம் உறுதி. ஆப்: https://vip-profit-club.example/app/VIPTrade.apk";
const DIGITAL_ARREST = "This is CBI officer Rajesh. A parcel with drugs was found in your name. You are under digital arrest. Stay on video call and do not tell anyone in your family. Install AnyDesk for verification.";
// Day 4 voice fixture 001 (synthetic): a heard APK link makes a confirm question eligible (§6.3a.4),
// so this exercises "the emergency never waits behind a question" (§13 beat 4).
const HINDI_ARREST_VOICE = (voiceFixtures as { fixtures: { fixture_id: string; transcript: string }[] }).fixtures.find((f) => f.fixture_id === "voice-hi-digital-arrest-001")?.transcript as string;
const DISTINCTIVE = "RAW-FORWARDED-MARKER";
const SCAM_TEXT = `${DISTINCTIVE} Your SBI KYC is blocked. Install https://sbi-kyc-update.example/SBI.apk now and share the OTP.`;

let logs: string[] = [];
beforeEach(() => {
  clearTacticCache();
  clearRdapCache();
  resetRateLimits();
  resetTickClock();
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
});
afterEach(() => vi.restoreAllMocks());

class FakeVision implements LlmProvider {
  readonly name = "fv";
  readonly modelId = "fv-1";
  constructor(private readonly text: string) {}
  async generateJson() {
    return { text: JSON.stringify({ text: this.text, ocr_confidence: 0.9, ui_context: "whatsapp_chat" }), provider: this.name, modelId: this.modelId };
  }
}

type WaSent = { to?: string; recipient?: string; type: string; text?: { body: string }; interactive?: { body: { text: string }; action: { buttons: { reply: { id: string; title: string } }[] } }; template?: { name: string; language: { code: string }; components: { parameters: { text: string }[] }[] }; id: string };
type TgSent = { chat_id: string; text: string; reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } };

function world(opts: { template?: boolean; waFail?: (body: Record<string, unknown>) => number | null; recorder?: CheckRecorder } = {}) {
  let offset = 0;
  const clock = () => Date.now() + offset;
  const wa: WaSent[] = [];
  const tg: TgSent[] = [];
  let n = 0;
  const waClient = new WhatsAppClient({ accessToken: "tok", phoneNumberId: "123456", graphVersion: "v27.0" }, async (url, init) => {
    if (url.endsWith("/messages")) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (!body.type) return Response.json({ success: true }); // mark-as-read / typing
      const code = opts.waFail?.(body);
      if (code) return Response.json({ error: { code, message: "x" } }, { status: 400 });
      const id = `wamid.out${++n}`;
      wa.push({ ...(body as unknown as WaSent), id });
      return Response.json({ messages: [{ id }] });
    }
    if (url.includes("/media-1")) return Response.json({ url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1", mime_type: url.includes("audio") ? "audio/ogg" : "image/jpeg", file_size: "6" });
    if (url.startsWith("https://lookaside.fbsbx.com/")) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]) as BodyInit);
    return new Response("", { status: 404 });
  });
  const tgClient = new TelegramClient(TG_TOKEN, async (url, init) => {
    if (url.endsWith("/sendMessage")) tg.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true, result: { message_id: 1 } });
  });
  const store = new MemoryGuardianStore();
  const guardian = new GuardianService({
    store,
    addressKey: Buffer.alloc(32, 3),
    hmacKey: Buffer.alloc(32, 4),
    messengers: { whatsapp: { send: (to, out) => waClient.send(to, out), sendTemplate: (to, t) => waClient.sendTemplate(to, t) }, telegram: { send: (to, out) => tgClient.send(to.value, out) } },
    template: opts.template ? { name: "scam_alert_v1", languageCodes: { en: "en", hi: "hi", ta: "ta" } } : undefined,
    links: { whatsappNumber: "15550001234", telegramBot: "ScamSecondOpinionBot" },
    realertMs: 10 * 60_000,
    inviteTtlMs: 24 * 3600_000,
    maxGuardians: 3,
    now: clock,
    log: (e) => console.log(JSON.stringify(e)),
  });
  const visionText = { value: TAMIL_STOCK_GROUP };
  const core = {
    analyze: deps({ registry: memoryRegistry({ sebi: [] }), providers: [new FakeProvider({ tactics: [{ code: "URGENCY", quote: "now" }, { code: "SECRECY_ISOLATION", quote: "परिवार में किसी को मत बताइए" }, { code: "VIDEO_CALL_CUSTODY", quote: "वीडियो कॉल पर रहिए" }], scam_type: "kyc_block", risk: 70 })] }),
    store: new MemoryChannelStore(),
    userKey: (c: string, u: string) => createHmac("sha256", "user-key").update(`${c}:${u}`).digest("hex"),
    vision: [{ name: "fv", modelId: "fv-1", generateJson: async () => new FakeVision(visionText.value).generateJson() } as LlmProvider],
    stt: async () => ({ ok: true as const, text: HINDI_ARREST_VOICE, provider: "sarvam" as const, modelId: "saaras-test", fellBack: false, durationSeconds: 8 }),
    confirm: { key: Buffer.alloc(32, 11), ttlSeconds: 600 },
    limitPerHour: 100,
    log: (e: Record<string, unknown>) => console.log(JSON.stringify(e)),
    guardian,
    recorder: opts.recorder,
  };
  let m = 0;
  const waFrom = async (who: { bsuid: string; phone?: string; name: string }, message: Record<string, unknown>) => {
    const raw = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: "1", changes: [{ field: "messages", value: { messaging_product: "whatsapp", contacts: [{ user_id: who.bsuid, wa_id: who.phone, profile: { name: who.name } }], messages: [{ id: `wamid.in${++m}`, from_user_id: who.bsuid, from: who.phone, timestamp: "1764300000", ...message }] } }] }],
    });
    return post(raw);
  };
  const post = async (raw: string) => {
    const tasks: (() => Promise<void>)[] = [];
    const res = await whatsappReceive(new Request("https://x.test/api/whatsapp/webhook", { method: "POST", headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(raw).digest("hex")}` }, body: raw }), { appSecret: APP_SECRET, verifyToken: "verify-token-guardian-1", client: waClient, core }, (t) => tasks.push(t));
    for (const t of tasks) await t();
    expect(res.status).toBe(200);
  };
  const status = (id: string, s: string) => post(JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { messaging_product: "whatsapp", statuses: [{ id, status: s, timestamp: String(Math.floor(clock() / 1000)), recipient_user_id: PRIYA.bsuid }] } }] }] }));
  let u = 0;
  const tgFrom = async (who: { chat: number; name: string }, update: { text?: string; data?: string }) => {
    const chat = { id: who.chat, type: "private" };
    const body = update.data !== undefined ? { update_id: ++u, callback_query: { id: `cb${u}`, data: update.data, from: { first_name: who.name }, message: { chat } } } : { update_id: ++u, message: { message_id: u, chat, from: { first_name: who.name }, text: update.text } };
    const tasks: (() => Promise<void>)[] = [];
    const res = await telegramReceive(new Request("https://x.test/api/telegram/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": TG_SECRET }, body: JSON.stringify(body) }), { secret: TG_SECRET, client: tgClient, core }, (t) => tasks.push(t));
    for (const t of tasks) await t();
    expect(res.status).toBe(200);
  };
  const text = (s: WaSent) => s.interactive?.body.text ?? s.text?.body ?? "";
  const toWa = (who: { bsuid: string; phone?: string }) => wa.filter((s) => s.to === who.phone || s.recipient === who.bsuid);
  const lastTo = (who: { bsuid: string; phone?: string }) => toWa(who).at(-1) as WaSent;
  const buttons = (s: WaSent) => s.interactive?.action.buttons.map((b) => b.reply.id) ?? [];
  const advance = (ms: number) => void (offset += ms);
  return { wa, tg, store, guardian, core, waFrom, tgFrom, status, text, toWa, lastTo, buttons, advance, clock, visionText };
}

type World = ReturnType<typeof world>;
const tap = (id: string) => ({ type: "interactive", interactive: { type: "button_reply", button_reply: { id, title: "x" } } });

/** §7.1 onboarding, Priya on WhatsApp (and optionally Ravi on Telegram). Returns the elder-side step count. */
async function onboard(w: World, policy: "ALWAYS_HIGH" | "ASK_ME_FIRST" | "ONLY_EMERGENCY" = "ALWAYS_HIGH", withRavi = false) {
  let elderSteps = 0;
  await w.waFrom(AMMA, { type: "text", text: { body: "add guardian" } });
  elderSteps++;
  const invite = w.text(w.lastTo(AMMA));
  const code = invite.match(/JOIN%20([A-Z0-9]{8})/)?.[1] as string;
  expect(code).toMatch(/^[A-HJKMNP-Z2-9]{8}$/);
  expect(invite).toContain(`https://t.me/ScamSecondOpinionBot?start=g_${code}`);
  await w.waFrom(PRIYA, { type: "text", text: { body: `JOIN ${code}` } }); // what the wa.me link prefills
  const ask = w.lastTo(PRIYA);
  expect(w.text(ask)).toContain("Amma wants you");
  expect(w.buttons(ask)).toEqual([BTN.accept(code), BTN.decline(code)]);
  await w.waFrom(PRIYA, tap(BTN.accept(code)));
  expect(w.text(w.lastTo(PRIYA))).toContain("You're now Amma's guardian");
  const policyQ = w.lastTo(AMMA);
  expect(w.text(policyQ)).toContain("Priya accepted");
  expect(w.buttons(policyQ)).toEqual(["pol:ALWAYS_HIGH", "pol:ASK_ME_FIRST", "pol:ONLY_EMERGENCY"]);
  await w.waFrom(AMMA, tap(`pol:${policy}`));
  elderSteps++;
  const saved = w.text(w.lastTo(AMMA));
  expect(saved).toContain("Emergency override is ON");
  if (withRavi) {
    await w.waFrom(AMMA, { type: "text", text: { body: "add guardian" } });
    const code2 = w.text(w.lastTo(AMMA)).match(/start=g_([A-Z0-9]{8})/)?.[1] as string;
    await w.tgFrom(RAVI, { text: `/start g_${code2}` });
    await w.tgFrom(RAVI, { data: BTN.accept(code2) });
    expect(w.tg.at(-1)?.text).toContain("You're now Amma's guardian");
  }
  return elderSteps;
}

describe("onboarding (§7.1)", () => {
  it("≤ 4 elder steps; consent_at and the policy text version stored; override defaults ON", async () => {
    const w = world();
    expect(await onboard(w)).toBeLessThanOrEqual(4);
    const circle = [...w.store.circles.values()][0];
    expect(circle.consentAt).not.toBeNull();
    expect(circle.consentVersion).toBe("guardian-consent-v1");
    expect(circle.override).toBe(true);
    expect(circle.shareRaw).toBe(false);
  });
  it("an invite code works once; a wrong code tells nothing about anyone", async () => {
    const w = world();
    await onboard(w);
    const used = [...w.store.invites.values()][0];
    expect(used.status).toBe("accepted");
    await w.waFrom({ bsuid: "IN.3", name: "Stranger" }, { type: "text", text: { body: "JOIN ABCD2345" } });
    expect(w.text(w.wa.at(-1) as WaSent)).toContain("isn't valid");
    expect(w.text(w.wa.at(-1) as WaSent)).not.toContain("Amma");
  });
  it("guessing codes through Accept/Decline buttons: no user row for a bad code, and rate-limited like typed codes", async () => {
    const w = world();
    await onboard(w);
    const users = w.store.users.size;
    const mallory = { bsuid: "IN.5", name: "Mallory" };
    for (let i = 0; i < 10; i++) {
      await w.waFrom(mallory, tap(BTN.accept(`ABCD23${String.fromCharCode(65 + i)}${String.fromCharCode(66 + i)}`)));
      expect(w.text(w.wa.at(-1) as WaSent)).toContain("isn't valid");
    }
    expect(w.store.users.size).toBe(users); // nothing stored for a stranger with a wrong code
    await w.waFrom(mallory, tap(BTN.decline("ABCD2345")));
    expect(w.text(w.wa.at(-1) as WaSent)).toContain("a lot of messages"); // 11th attempt in the hour
  });
  it("addresses are stored encrypted; the store never holds a BSUID or phone number in clear", async () => {
    const w = world();
    await onboard(w);
    const dump = JSON.stringify([...w.store.users.values()]);
    for (const secret of [AMMA.bsuid, AMMA.phone, PRIYA.bsuid, PRIYA.phone]) expect(dump).not.toContain(secret);
  });
});

describe("§13 beats 2–3: screenshot → Yes → SCAM → the guardian's phone buzzes", () => {
  it("one alert after the confirm answer (not before), with proof, latency logged under 10 s, delivered_at from the status webhook, [I'll handle it] sets acted_at and tells Amma", async () => {
    const w = world();
    await onboard(w);
    const before = w.toWa(PRIYA).length;
    await w.waFrom(AMMA, { type: "image", image: { id: "media-1", mime_type: "image/jpeg" } });
    expect(w.buttons(w.lastTo(AMMA))).toEqual([BUTTON_IDS.yes, BUTTON_IDS.no, BUTTON_IDS.skip]);
    expect(w.toWa(PRIYA).length).toBe(before); // no alert behind an unanswered question
    await w.waFrom(AMMA, tap(BUTTON_IDS.yes));
    const verdict = w.text(w.lastTo(AMMA));
    expect(verdict.split("\n")[0]).toMatch(/^🛑/);
    expect(verdict).toContain("Priya"); // "I'm telling Priya now" (in Tamil)
    expect(w.buttons(w.lastTo(AMMA))).toEqual([BUTTON_IDS.todo, BUTTON_IDS.paid]); // already told: no [Tell] twice
    const alerts = w.toWa(PRIYA).slice(before);
    expect(alerts).toHaveLength(1);
    const a = alerts[0];
    expect(a.type).toBe("interactive"); // inside Priya's 24-hour window
    expect(w.text(a)).toContain("Scam alert for Amma (Tamil)");
    expect(w.text(a)).toContain("Proof:");
    expect(w.text(a)).toContain("INH000012345");
    expect(w.text(a)).not.toContain("லாபம் உறுதி"); // summary + evidence, not the forwarded text
    const [handle, details] = w.buttons(a);
    expect(handle).toMatch(/^al:h:/);
    expect(details).toMatch(/^al:d:/);
    const row = w.store.alerts[0];
    expect(row).toMatchObject({ level: "HIGH", attempt: 1, mode: "freeform", providerMessageId: a.id });
    expect(row.latencyMs).not.toBeNull();
    expect(row.latencyMs as number).toBeLessThan(10_000);
    const sentLog = logs.map((l) => JSON.parse(l)).find((e) => e.event === "alert_sent");
    expect(sentLog).toMatchObject({ channel: "whatsapp", mode: "freeform", level: "HIGH", attempt: 1 });
    expect(sentLog.latency_ms).toBeLessThan(10_000);

    await w.status(a.id, "delivered");
    expect(row.deliveredAt).not.toBeNull();
    expect(logs.some((l) => l.includes('"event":"alert_delivered"'))).toBe(true);

    const elderBefore = w.toWa(AMMA).length;
    await w.waFrom(PRIYA, tap(handle));
    expect(row.actedAt).not.toBeNull();
    expect(w.text(w.lastTo(PRIYA))).toContain("Please call them now");
    expect(w.toWa(AMMA).slice(elderBefore).map(w.text).join("\n")).toContain("Priya");
  });
  it("[See details] shows the full evidence to the alert's own guardian only", async () => {
    const w = world();
    await onboard(w);
    await w.waFrom(AMMA, { type: "text", text: { body: SCAM_TEXT } });
    const alert = w.lastTo(PRIYA);
    const detailsId = w.buttons(alert)[1];
    await w.waFrom({ bsuid: "IN.4", name: "Mallory" }, tap(detailsId));
    expect(w.text(w.wa.at(-1) as WaSent)).toContain("isn't available");
    await w.waFrom(PRIYA, tap(detailsId));
    expect(w.text(w.lastTo(PRIYA))).toContain("Warning signs:");
    const handleId = w.buttons(alert)[0];
    await w.waFrom({ bsuid: "IN.4", name: "Mallory" }, tap(handleId));
    expect(w.store.alerts[0].actedAt).toBeNull(); // a stranger can't acknowledge someone else's alert
  });
});

describe("§13 beat 4: emergency override", () => {
  it("digital-arrest text under ASK_ME_FIRST: Amma's reply starts with the emergency line, no question, and Priya gets an URGENT alert", async () => {
    const w = world();
    await onboard(w, "ASK_ME_FIRST");
    const before = w.toWa(PRIYA).length;
    await w.waFrom(AMMA, { type: "text", text: { body: DIGITAL_ARREST } });
    const reply = w.text(w.lastTo(AMMA));
    expect(reply.startsWith("🚨")).toBe(true);
    expect(reply).not.toContain("Shall I tell");
    const alerts = w.toWa(PRIYA).slice(before);
    expect(alerts).toHaveLength(1);
    expect(w.text(alerts[0])).toContain("URGENT");
    expect(w.store.alerts[0].level).toBe("URGENT");
  });
  it("Hindi digital-arrest voice note: emergency first, no confirm question, guardian alerted from the same path", async () => {
    const w = world();
    await onboard(w, "ONLY_EMERGENCY");
    // Precondition: this transcript has a value pending confirmation, so the no-question rule is really exercised.
    const pre = await analyze({ text: HINDI_ARREST_VOICE, origin: "stt" }, w.core.analyze);
    expect(pre.emergency).toBe(true);
    expect(pre.pendingConfirmation?.length ?? 0).toBeGreaterThan(0);
    const priyaBefore = w.toWa(PRIYA).length;
    await w.waFrom(AMMA, { type: "audio", audio: { id: "media-1-audio", mime_type: "audio/ogg; codecs=opus", voice: true } });
    const reply = w.lastTo(AMMA);
    expect(w.text(reply).startsWith("🚨")).toBe(true);
    expect(w.buttons(reply)).not.toContain(BUTTON_IDS.yes);
    expect(w.store.alerts).toHaveLength(1);
    expect(w.store.alerts[0].level).toBe("URGENT");
    // Longer than WhatsApp's 1024-character interactive body: the full alert, then the buttons.
    const toPriya = w.toWa(PRIYA).slice(priyaBefore);
    const priyaText = toPriya.map(w.text).join("\n");
    expect(priyaText).toContain("voice note");
    expect(priyaText).toContain("Couldn't check:");
    expect(w.buttons(toPriya.at(-1) as WaSent)[0]).toMatch(/^al:h:/);
    expect(w.store.alerts[0].providerMessageId).toBe(toPriya[0].id); // delivery tracking follows the alert text
  });
  it("with the override OFF, ASK_ME_FIRST asks instead; [Tell Priya] then sends it", async () => {
    const w = world();
    await onboard(w, "ASK_ME_FIRST");
    await w.waFrom(AMMA, tap(BTN.overrideOff));
    expect(w.text(w.lastTo(AMMA))).toContain("Emergency override is OFF");
    await w.waFrom(AMMA, { type: "text", text: { body: DIGITAL_ARREST } });
    expect(w.text(w.lastTo(AMMA))).toContain("Shall I tell Priya?");
    expect(w.buttons(w.lastTo(AMMA))[0]).toBe(BUTTON_IDS.tell);
    expect(w.store.alerts).toHaveLength(0);
    await w.waFrom(AMMA, tap(BUTTON_IDS.tell));
    expect(w.store.alerts).toHaveLength(1);
    expect(w.text(w.lastTo(PRIYA))).toContain("URGENT");
  });
});

describe("check records and alerts.case_id (G2)", () => {
  function recorder(caseId: string | null, fail = false) {
    const calls: { result: AnalysisResult; ctx: CheckRecordContext }[] = [];
    const r: CheckRecorder = {
      record: async (result, ctx) => {
        calls.push({ result, ctx });
        if (fail) return null;
        return { checkId: `chk-${calls.length}`, caseId };
      },
      forget: async () => true,
    };
    return { r, calls };
  }
  it("every chat verdict is recorded once (hashed user, message id, input kind) and the alert carries the case id", async () => {
    const rec = recorder("case-1");
    const w = world({ recorder: rec.r });
    await onboard(w, "ASK_ME_FIRST");
    await w.waFrom(AMMA, { type: "text", text: { body: DIGITAL_ARREST } });
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0].ctx).toMatchObject({ channel: "whatsapp", inputType: "text" });
    expect(rec.calls[0].ctx.userKey).toMatch(/^[0-9a-f]{64}$/);
    expect(rec.calls[0].ctx.channelMessageId).toMatch(/^whatsapp:wamid\.in\d+$/);
    expect(w.store.alerts).toHaveLength(1);
    expect(w.store.alerts[0].caseId).toBe("case-1");
  });
  it("a [Tell Priya] alert and a re-alert keep the case id", async () => {
    const rec = recorder("case-7");
    const w = world({ recorder: rec.r });
    await onboard(w, "ASK_ME_FIRST", true);
    await w.waFrom(AMMA, tap(BTN.overrideOff));
    await w.waFrom(AMMA, { type: "text", text: { body: DIGITAL_ARREST } });
    await w.waFrom(AMMA, tap(BUTTON_IDS.tell));
    expect(w.store.alerts.map((a) => a.caseId)).toEqual(["case-7"]);
    w.advance(11 * 60_000);
    await w.guardian.tick();
    expect(w.store.alerts.length).toBeGreaterThan(1);
    expect(w.store.alerts.every((a) => a.caseId === "case-7")).toBe(true);
  });
  it("a recorder failure changes nothing for Amma or Priya (no case id, same reply, alert still sent)", async () => {
    const rec = recorder(null, true);
    const w = world({ recorder: rec.r });
    await onboard(w, "ASK_ME_FIRST");
    await w.waFrom(AMMA, { type: "text", text: { body: DIGITAL_ARREST } });
    expect(w.text(w.lastTo(AMMA)).startsWith("🚨")).toBe(true);
    expect(w.store.alerts).toHaveLength(1);
    expect(w.store.alerts[0].caseId ?? null).toBeNull();
  });
});

describe("re-alerts (§7.2)", () => {
  it("an unacted emergency is re-sent after 10 minutes, to Priya and to the second guardian, exactly once", async () => {
    const w = world();
    await onboard(w, "ALWAYS_HIGH", true);
    await w.waFrom(AMMA, { type: "text", text: { body: DIGITAL_ARREST } });
    expect(w.store.alerts).toHaveLength(1); // primary guardian first
    const tgBefore = w.tg.length;
    w.advance(9 * 60_000);
    expect((await w.guardian.tick()).realerts).toBe(0);
    w.advance(60_000);
    expect((await w.guardian.tick()).realerts).toBe(2);
    expect(w.text(w.lastTo(PRIYA))).toContain("Reminder");
    const ravi = w.tg.slice(tgBefore).at(-1) as TgSent;
    expect(ravi.text).toContain("URGENT");
    expect(ravi.reply_markup?.inline_keyboard.flat().map((b) => b.callback_data)[0]).toMatch(/^al:h:/);
    expect(w.store.alerts.filter((a) => a.attempt === 2)).toHaveLength(2);
    w.advance(30 * 60_000);
    expect((await w.guardian.tick()).realerts).toBe(0);
    // Ravi acknowledges on Telegram: the whole incident is handled.
    await w.tgFrom(RAVI, { data: ravi.reply_markup?.inline_keyboard[0][0].callback_data as string });
    expect(w.store.alerts.every((a) => a.actedAt !== null)).toBe(true);
  });
  it("no re-alert once anyone tapped [I'll handle it]; non-emergencies never re-alert", async () => {
    const w = world();
    await onboard(w);
    await w.waFrom(AMMA, { type: "text", text: { body: DIGITAL_ARREST } });
    await w.waFrom(PRIYA, tap(w.buttons(w.lastTo(PRIYA))[0]));
    await w.waFrom(AMMA, { type: "text", text: { body: SCAM_TEXT } });
    w.advance(11 * 60_000);
    expect((await w.guardian.tick()).realerts).toBe(0);
  });
  it("the tick endpoint needs the bearer secret", async () => {
    const w = world();
    const req = (auth?: string) => new Request("https://x.test/api/guardian/tick", { method: "POST", headers: auth ? { authorization: auth } : {} });
    expect((await tickResponse(req(), "tick-secret-aaaaaaaaaaaaaaaa", w.guardian)).status).toBe(401);
    expect((await tickResponse(req("Bearer wrong"), "tick-secret-aaaaaaaaaaaaaaaa", w.guardian)).status).toBe(401);
    expect((await tickResponse(req("Bearer tick-secret-aaaaaaaaaaaaaaaa"), "tick-secret-aaaaaaaaaaaaaaaa", w.guardian)).status).toBe(200);
    expect((await tickResponse(req("Bearer x"), undefined, w.guardian)).status).toBe(503);
  });
});

describe("the 24-hour window (§5.7)", () => {
  it("outside Priya's window the alert is the approved template; a quick-reply tap (payload = label, context.id) acknowledges it", async () => {
    const w = world({ template: true });
    await onboard(w);
    w.advance(25 * 3600_000); // Priya has not written for 25 h; Amma writes now
    await w.waFrom(AMMA, { type: "text", text: { body: SCAM_TEXT } });
    const a = w.lastTo(PRIYA);
    expect(a.type).toBe("template");
    expect(a.template?.name).toBe("scam_alert_v1");
    expect(a.template?.language.code).toBe("en");
    const params = a.template?.components[0].parameters.map((p) => p.text) as string[];
    expect(params).toHaveLength(5);
    expect(params[0]).toBe("Amma");
    expect(params[4]).toBe("not shared");
    expect(w.store.alerts[0].mode).toBe("template");
    await w.waFrom(PRIYA, { type: "button", button: { payload: "I'll handle it", text: "I'll handle it" }, context: { from: "15550001234", id: a.id } });
    expect(w.store.alerts[0].actedAt).not.toBeNull();
  });
  it("inside the window by our clock but Meta says 131047: retried once as the template", async () => {
    let failed = false;
    const w = world({ template: true, waFail: (b) => (b.type === "interactive" && (b.recipient === PRIYA.bsuid || b.to === PRIYA.phone) && !failed && JSON.stringify(b).includes("al:h:") ? ((failed = true), 131047) : null) });
    await onboard(w);
    await w.waFrom(AMMA, { type: "text", text: { body: SCAM_TEXT } });
    expect(w.lastTo(PRIYA).type).toBe("template");
    expect(logs.some((l) => l.includes('"event":"alert_window_closed"'))).toBe(true);
  });
  it("no template configured and the window closed: the failure is recorded and Amma is told to call Priya herself", async () => {
    const w = world({ waFail: (b) => (JSON.stringify(b).includes("al:h:") ? 131047 : null) });
    await onboard(w);
    await w.waFrom(AMMA, { type: "text", text: { body: SCAM_TEXT } });
    expect(w.store.alerts[0]).toMatchObject({ sentAt: null, errorCode: 131047 });
    expect(w.text(w.lastTo(AMMA))).toContain("couldn't reach Priya");
  });
});

describe("policies through the real handlers", () => {
  it("ASK_ME_FIRST: no alert until Amma taps [Tell Priya]; ONLY_EMERGENCY: no alert for a plain scam", async () => {
    const w = world();
    await onboard(w, "ASK_ME_FIRST");
    await w.waFrom(AMMA, { type: "text", text: { body: SCAM_TEXT } });
    expect(w.text(w.lastTo(AMMA))).toContain("Shall I tell Priya?");
    expect(w.buttons(w.lastTo(AMMA))).toEqual([BUTTON_IDS.tell, BUTTON_IDS.todo, BUTTON_IDS.paid]);
    expect(w.store.alerts).toHaveLength(0);
    await w.waFrom(AMMA, tap(BUTTON_IDS.tell));
    expect(w.store.alerts).toHaveLength(1);
    await w.waFrom(AMMA, tap(BUTTON_IDS.tell)); // a second tap doesn't send it again
    expect(w.store.alerts).toHaveLength(1);

    const w2 = world();
    await onboard(w2, "ONLY_EMERGENCY");
    await w2.waFrom(AMMA, { type: "text", text: { body: SCAM_TEXT } });
    expect(w2.store.alerts).toHaveLength(0);
  });
  it("[What should I do?] gives concrete steps, then the detail", async () => {
    const w = world();
    await onboard(w);
    await w.waFrom(AMMA, { type: "text", text: { body: SCAM_TEXT } });
    await w.waFrom(AMMA, tap(BUTTON_IDS.todo));
    const t = w.text(w.lastTo(AMMA));
    expect(t).toMatch(/^What to do now:/);
    expect(t).toContain("Warning signs:");
  });
  it("[What should I do?] after a secrecy-only (not digital-arrest) emergency gives secrecy steps, not 'hang up the video call'", async () => {
    const w = world();
    await onboard(w);
    await w.waFrom(AMMA, { type: "text", text: { body: "आपका KYC बंद हो गया है। परिवार में किसी को मत बताइए। अभी sbi-kyc.top पर अपडेट करें।" } });
    const verdict = w.text(w.lastTo(AMMA)); // the verdict follows the message's language (hi)
    expect(verdict).toContain("वे आपसे यह बात छिपाने को कह रहे हैं");
    expect(verdict).not.toContain("वीडियो कॉल");
    await w.waFrom(AMMA, tap(BUTTON_IDS.todo));
    const t = w.text(w.lastTo(AMMA)); // replies in Amma's saved language (en)
    expect(t).toContain("Stop replying");
    expect(t).not.toMatch(/video call/i);
  });
  it("elder buttons fit WhatsApp's limits (≤ 3, titles ≤ 20) in en/hi/ta", async () => {
    for (const lang of ["en", "hi", "ta"]) {
      const w = world();
      await onboard(w, "ASK_ME_FIRST");
      await w.waFrom(AMMA, tap(`lang:${lang}`));
      await w.waFrom(AMMA, { type: "text", text: { body: SCAM_TEXT } });
      const b = w.lastTo(AMMA).interactive?.action.buttons ?? [];
      expect(b.length).toBeLessThanOrEqual(3);
      for (const x of b) expect([...x.reply.title].length).toBeLessThanOrEqual(20);
    }
  });
  it("stop alerts: Priya is told, and the next scam alerts nobody; delete my data removes the circle", async () => {
    const w = world();
    await onboard(w);
    await w.waFrom(AMMA, { type: "text", text: { body: "stop alerts" } });
    expect(w.text(w.lastTo(PRIYA))).toContain("turned off");
    await w.waFrom(AMMA, { type: "text", text: { body: SCAM_TEXT } });
    expect(w.store.alerts).toHaveLength(0);
    await w.waFrom(AMMA, { type: "text", text: { body: "delete my data" } });
    expect(w.text(w.lastTo(AMMA))).toContain("deleted");
    expect(w.store.circles.size).toBe(0);
  });
  it("a guardian-store outage never blocks Amma's reply", async () => {
    const w = world();
    await onboard(w);
    w.store.failing = true;
    await w.waFrom(AMMA, { type: "text", text: { body: SCAM_TEXT } });
    expect(w.text(w.lastTo(AMMA)).split("\n")[0]).toMatch(/^🛑|^⚠️/);
  });
  it("[Share my number]: taken from the webhook's wa_id with consent, then shown to the guardian as a call line", async () => {
    const w = world();
    await onboard(w);
    await w.waFrom(AMMA, tap(BTN.sharePhone));
    expect(w.text(w.lastTo(AMMA))).toContain("Saved");
    await w.waFrom(AMMA, { type: "text", text: { body: SCAM_TEXT } });
    expect(w.text(w.lastTo(PRIYA))).toContain(`📞 Call Amma: +${AMMA.phone}`);
  });
});

describe("Telegram mirror", () => {
  it("elder and guardian both on Telegram: deep link → Accept → policy → alert with the number as text (tel: isn't allowed in Telegram buttons)", async () => {
    const w = world();
    const AMMA_TG = { chat: 7000000001, name: "Amma" };
    await w.tgFrom(AMMA_TG, { text: "add guardian" });
    const code = (w.tg.at(-1) as TgSent).text.match(/start=g_([A-Z0-9]{8})/)?.[1] as string;
    await w.tgFrom(RAVI, { text: `/start g_${code}` });
    expect((w.tg.at(-1) as TgSent).text).toContain("Amma wants you");
    await w.tgFrom(RAVI, { data: BTN.accept(code) });
    await w.tgFrom(AMMA_TG, { data: "pol:ALWAYS_HIGH" });
    await w.tgFrom(AMMA_TG, { data: BTN.sharePhone });
    expect((w.tg.at(-1) as TgSent).text).toContain("type your own phone number");
    await w.tgFrom(AMMA_TG, { text: "98765 00001" });
    await w.tgFrom(AMMA_TG, { text: DIGITAL_ARREST });
    const alert = w.tg.filter((s) => s.chat_id === String(RAVI.chat)).at(-1) as TgSent;
    expect(alert.text).toContain("URGENT");
    expect(alert.text).toContain("📞 Call Amma: +919876500001");
    for (const b of alert.reply_markup?.inline_keyboard.flat() ?? []) expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
  });
});

describe("§13 beat 5 / §7.5: I already paid", () => {
  it("1930 first, every guardian paged URGENT, skippable prompts, secrets dropped, complaint + bank script", async () => {
    const w = world();
    await onboard(w, "ONLY_EMERGENCY", true);
    await w.waFrom(AMMA, { type: "text", text: { body: "Pay the KYC fee to sbikyc.help@ybl or call 9123456780" } });
    const before = w.toWa(AMMA).length;
    await w.waFrom(AMMA, tap(BUTTON_IDS.paid));
    const [first, second] = w.toWa(AMMA).slice(before).map(w.text);
    expect(first.startsWith("📞 tel:1930")).toBe(true);
    expect(second).toContain("1/5");
    expect(w.store.alerts.map((a) => a.level)).toEqual(["URGENT", "URGENT"]); // Priya and Ravi
    expect(w.text(w.lastTo(PRIYA))).toContain("already paid");
    await w.waFrom(AMMA, { type: "text", text: { body: "SBI YONO" } });
    await w.waFrom(AMMA, { type: "text", text: { body: "my upi pin is 4321" } });
    expect(w.text(w.lastTo(AMMA))).toContain("deleted it");
    await w.waFrom(AMMA, { type: "text", text: { body: "50,000" } });
    await w.waFrom(AMMA, tap(BUTTON_IDS.paidSkip)); // time
    await w.waFrom(AMMA, { type: "text", text: { body: "1234" } });
    expect(w.text(w.lastTo(AMMA))).toContain("12 digits");
    await w.waFrom(AMMA, { type: "text", text: { body: "412356789012" } });
    const end = w.toWa(AMMA).length;
    await w.waFrom(AMMA, tap(BUTTON_IDS.paidSkip)); // payee: prefilled from the checked message
    const summary = w.toWa(AMMA).slice(end).map(w.text).join("\n");
    expect(summary).toContain("https://cybercrime.gov.in");
    expect(summary).toContain("₹50,000");
    expect(summary).toContain("412356789012");
    expect(summary).toContain("sbikyc.help@ybl");
    expect(summary).not.toContain("4321");
    expect(summary).toContain("acknowledgement number");
  });

  it("the complaint prefill carries the payee's bank account (masked) and IFSC from the checked message (§6.2)", async () => {
    const w = world();
    await onboard(w, "ONLY_EMERGENCY", true);
    await w.waFrom(AMMA, { type: "text", text: { body: "KYC fee: deposit to A/c no 123456789012, IFSC HDFC0001234 today" } });
    await w.waFrom(AMMA, tap(BUTTON_IDS.paid));
    for (let i = 0; i < 4; i++) await w.waFrom(AMMA, tap(BUTTON_IDS.paidSkip));
    const end = w.toWa(AMMA).length;
    await w.waFrom(AMMA, tap(BUTTON_IDS.paidSkip)); // payee: prefilled
    const summary = w.toWa(AMMA).slice(end).map(w.text).join("\n");
    expect(summary).toContain("********9012");
    expect(summary).toContain("HDFC0001234");
    expect(summary).not.toContain("123456789012");
  });
});

describe("content-free logs", () => {
  it("no names, ids, numbers, invite codes or message text in any log line across the whole loop", async () => {
    const w = world({ template: true });
    await onboard(w, "ALWAYS_HIGH", true);
    const code = [...w.store.invites.keys()][0];
    await w.waFrom(AMMA, tap(BTN.sharePhone));
    await w.waFrom(AMMA, { type: "text", text: { body: SCAM_TEXT } });
    await w.waFrom(AMMA, { type: "text", text: { body: DIGITAL_ARREST } });
    w.advance(11 * 60_000);
    await w.guardian.tick();
    await w.waFrom(AMMA, tap(BUTTON_IDS.paid));
    await w.waFrom(AMMA, { type: "text", text: { body: "412356789012" } });
    const all = logs.join("\n");
    expect(all.length).toBeGreaterThan(0);
    for (const s of [AMMA.bsuid, AMMA.phone, PRIYA.bsuid, PRIYA.phone, String(RAVI.chat), "Amma", "Priya", "Ravi", DISTINCTIVE, "CBI officer", "412356789012", code])
      expect(all, s).not.toContain(s);
    for (const l of logs) expect(() => JSON.parse(l)).not.toThrow(); // structured only
  });
});

// Findings of the /code-review high pass over af57e0b..HEAD (2026-11-29). Each test failed first.
describe("review fixes", () => {
  it("1: a saved language is never overwritten by the 'en' default on button taps or media", async () => {
    const w = world();
    await onboard(w);
    await w.waFrom(PRIYA, tap("lang:hi")); // Priya chooses Hindi
    const priyaId = [...w.store.users.values()].find((u) => u.name === "Priya")?.id as string;
    expect(w.store.users.get(priyaId)?.lang).toBe("hi");
    await w.core.store.deleteSession(w.core.userKey("whatsapp", PRIYA.bsuid)); // session expired (24 h)
    await w.waFrom(PRIYA, tap("more")); // any button; no session language now
    expect(w.store.users.get(priyaId)?.lang).toBe("hi");
    await w.waFrom(AMMA, { type: "text", text: { body: SCAM_TEXT } });
    expect(w.text(w.lastTo(PRIYA))).toMatch(/[ऀ-ॿ]/); // the alert is in Hindi
  });
  it("2: if the primary guardian can't be reached, the emergency goes to the next guardian at once", async () => {
    const w = world({ waFail: (b) => ((b.to === PRIYA.phone || b.recipient === PRIYA.bsuid) && JSON.stringify(b).includes("al:h:") ? 131047 : null) });
    await onboard(w, "ALWAYS_HIGH", true);
    const tgBefore = w.tg.length;
    await w.waFrom(AMMA, { type: "text", text: { body: DIGITAL_ARREST } });
    expect(w.tg.slice(tgBefore).some((m) => m.chat_id === String(RAVI.chat) && m.text.includes("URGENT"))).toBe(true);
    expect(w.text(w.lastTo(AMMA))).not.toContain("couldn't reach");
    expect(w.store.alerts.map((a) => [a.channel, a.sentAt === null])).toEqual([["whatsapp", true], ["telegram", false]]);
  });
  it("3: during the paid prompts a forwarded message or one with a link is checked, not filed as an answer", async () => {
    const w = world();
    await onboard(w);
    await w.waFrom(AMMA, tap(BUTTON_IDS.paid));
    await w.waFrom(AMMA, { type: "text", text: { body: "Refund of Rs 5000 ready, click https://bit.ly/refund-x now" } });
    expect(w.text(w.lastTo(AMMA))).not.toContain("2/5");
    expect(w.text(w.lastTo(AMMA)).split("\n")[0]).toMatch(/^(🛑|⚠️|🤔|✅)/); // a verdict
    await w.waFrom(AMMA, tap(BUTTON_IDS.paid));
    await w.waFrom(AMMA, { type: "text", text: { body: "your account is blocked, update KYC", }, context: { forwarded: true } });
    expect(w.text(w.lastTo(AMMA))).not.toContain("2/5");
  });
  it("3b: an abandoned paid flow expires, so a later short message is checked", async () => {
    const w = world();
    await onboard(w);
    await w.waFrom(AMMA, tap(BUTTON_IDS.paid));
    const key = w.core.userKey("whatsapp", AMMA.bsuid);
    const s = await w.core.store.getSession(key);
    await w.core.store.putSession(key, { ...s!, paid: { ...s!.paid!, startedAt: Date.now() - 3 * 3600_000 } });
    await w.waFrom(AMMA, { type: "text", text: { body: "Share the OTP to unblock your card" } });
    expect(w.text(w.lastTo(AMMA)).split("\n")[0]).toMatch(/^🛑/);
  });
  it("4: one failing incident doesn't lose the other claimed re-alerts", async () => {
    const w = world();
    await onboard(w);
    await w.waFrom(AMMA, { type: "text", text: { body: DIGITAL_ARREST } });
    await w.waFrom(AMMA, tap(BUTTON_IDS.paid)); // a second URGENT incident
    w.advance(11 * 60_000);
    const real = w.store.circleForElder.bind(w.store);
    let calls = 0;
    w.store.circleForElder = async (id: string) => {
      if (calls++ === 0) throw new Error("transient");
      return real(id);
    };
    expect((await w.guardian.tick()).realerts).toBe(1); // the second incident still went out
    expect(logs.some((l) => l.includes('"event":"realert_failed"'))).toBe(true);
  });
  it("6: tapping [I already paid] again within 30 minutes shows 1930 but doesn't page everyone again", async () => {
    const w = world();
    await onboard(w, "ALWAYS_HIGH", true);
    await w.waFrom(AMMA, tap(BUTTON_IDS.paid));
    await w.waFrom(AMMA, tap(BUTTON_IDS.paid));
    expect(w.store.alerts).toHaveLength(2); // Priya + Ravi once
    expect(w.text(w.toWa(AMMA).at(-2) as WaSent).startsWith("📞 tel:1930")).toBe(true);
  });
  it("7: 'I already paid' without consent offers [Tell <guardian>], and the tap pages everyone as URGENT", async () => {
    const w = world();
    await w.waFrom(AMMA, { type: "text", text: { body: "add guardian" } });
    const code = w.text(w.lastTo(AMMA)).match(/JOIN%20([A-Z0-9]{8})/)?.[1] as string;
    await w.waFrom(PRIYA, { type: "text", text: { body: `JOIN ${code}` } });
    await w.waFrom(PRIYA, tap(BTN.accept(code))); // Amma never picks a policy: no consent
    const before = w.toWa(AMMA).length;
    await w.waFrom(AMMA, tap(BUTTON_IDS.paid));
    const first = w.toWa(AMMA)[before];
    expect(w.text(first)).toContain("Shall I tell Priya?");
    expect(w.buttons(first)).toEqual([BUTTON_IDS.tell]);
    await w.waFrom(AMMA, tap(BUTTON_IDS.tell));
    expect(w.store.alerts.map((a) => a.level)).toEqual(["URGENT"]);
    expect(w.text(w.lastTo(PRIYA))).toContain("already paid");
  });
  it("8: a delivery status that beats the alert row is matched on retry", async () => {
    const w = world();
    await onboard(w);
    const real = w.store.insertAlert.bind(w.store);
    let pendingStatus: Promise<void> | undefined;
    w.store.insertAlert = async (a) => {
      pendingStatus = w.guardian.onStatus({ id: a.providerMessageId as string, status: "delivered", at: Date.now() }); // arrives first
      await new Promise((r) => setTimeout(r, 30));
      return real(a);
    };
    await w.waFrom(AMMA, { type: "text", text: { body: SCAM_TEXT } });
    await pendingStatus;
    expect(w.store.alerts[0].deliveredAt).not.toBeNull();
  });
  it("9: long alert: the full text arrived, so a failed buttons message doesn't make it 'unreachable'", async () => {
    const w = world({ waFail: (b) => (JSON.stringify(b).includes("Tap when you") ? 429 : null) });
    await onboard(w);
    await w.waFrom(AMMA, { type: "audio", audio: { id: "media-1-audio", mime_type: "audio/ogg; codecs=opus", voice: true } });
    expect(w.store.alerts[0].sentAt).not.toBeNull();
    expect(w.text(w.lastTo(AMMA))).not.toContain("couldn't reach");
    expect(logs.some((l) => l.includes('"event":"alert_buttons_failed"'))).toBe(true);
  });
  it("10: a store failure after Accept is logged, not swallowed", async () => {
    const w = world();
    await w.waFrom(AMMA, { type: "text", text: { body: "add guardian" } });
    const code = w.text(w.lastTo(AMMA)).match(/JOIN%20([A-Z0-9]{8})/)?.[1] as string;
    await w.waFrom(PRIYA, { type: "text", text: { body: `JOIN ${code}` } });
    w.store.circleForElder = async () => {
      throw new Error("down");
    };
    await w.waFrom(PRIYA, tap(BTN.accept(code)));
    expect(logs.some((l) => l.includes('"event":"guardian_store_failed"') && l.includes('"op":"accept_notify"'))).toBe(true);
  });
});

describe("re-alerts in each guardian's own language (G4)", () => {
  it("the second guardian's first alert (at re-alert time) is in their language, not the primary's; the primary's reminder stays in theirs", async () => {
    const w = world();
    await onboard(w, "ALWAYS_HIGH", true);
    const ravi = [...w.store.users.values()].find((u) => u.channel === "telegram");
    expect(ravi).toBeTruthy();
    ravi!.lang = "hi";
    await w.waFrom(AMMA, { type: "text", text: { body: DIGITAL_ARREST } });
    const tgBefore = w.tg.length;
    w.advance(10 * 60_000);
    expect((await w.guardian.tick()).realerts).toBe(2);
    const toRavi = w.tg.slice(tgBefore).at(-1) as TgSent;
    expect(toRavi.text).toMatch(/[ऀ-ॿ]/); // Devanagari
    expect(toRavi.text).not.toContain("URGENT");
    expect(w.text(w.lastTo(PRIYA))).toContain("Reminder");
    const second = w.store.alerts.filter((a) => a.attempt === 2);
    expect(second.map((a) => (a.content as { lang: string }).lang).sort()).toEqual(["en", "hi"]);
  });
});

describe("stored alert seed is redacted (G4)", () => {
  it("evidence quotes in the seed and in alerts.content never carry the OTP", async () => {
    const { contentFromSeed, seedFromResult } = await import("../lib/guardian/alert");
    const msg = "Your OTP is 482913, share it with the bank officer now to stop the block.";
    const r = await analyze({ text: msg }, deps({ providers: [new FakeProvider({ tactics: [{ code: "OTP_OR_CREDENTIAL_REQUEST", quote: "Your OTP is 482913" }], scam_type: "kyc_block", risk: 80 })] }));
    expect(JSON.stringify(r.evidence)).toContain("482913"); // the analysis itself keeps the quote
    const seed = seedFromResult(r, "text", 1, msg, false);
    expect(JSON.stringify(seed)).not.toContain("482913");
    // contentFromSeed redacts on its own too (a seed restored from an older session)
    expect(JSON.stringify(contentFromSeed({ ...seed, evidence: r.evidence }, "HIGH", "en", null, "en", ""))).not.toContain("482913");
  });
});

describe("alert content stays under the alerts.content size limit (review finding 9)", () => {
  it("drops the embedded seed when it would make the content too big; keeps it otherwise", async () => {
    const { contentFromSeed, MAX_CONTENT_BYTES, seedFromResult } = await import("../lib/guardian/alert");
    const r = await analyze({ text: "Share your OTP now or your account will be blocked." }, deps({ providers: [new FakeProvider({ tactics: [], scam_type: "kyc_block", risk: 70 })] }));
    const small = seedFromResult(r, "text", 1, undefined, false);
    expect(contentFromSeed(small, "HIGH", "en", null, "en", "").seed).toBeTruthy();
    const big = { ...small, evidence: Array.from({ length: 200 }, () => small.evidence[0]) };
    const c = contentFromSeed(big, "HIGH", "en", null, "en", "");
    expect(c.seed).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(c))).toBeLessThan(MAX_CONTENT_BYTES);
    expect(MAX_CONTENT_BYTES).toBeLessThan(32768); // the 0004 CHECK on alerts.content
  });
});

describe("a malformed stored seed never blocks a re-alert (review extra)", () => {
  it("falls back to the rendered content and logs a content-free event", async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((s: unknown) => void logs.push(String(s)));
    try {
      const w = world();
      await onboard(w, "ALWAYS_HIGH", true);
      const ravi = [...w.store.users.values()].find((u) => u.channel === "telegram");
      ravi!.lang = "hi";
      await w.waFrom(AMMA, { type: "text", text: { body: DIGITAL_ARREST } });
      const first = w.store.alerts[0].content as Record<string, unknown>;
      (first.seed as Record<string, unknown>).evidence = [{ code: "X" }]; // malformed (no params/source)
      w.advance(10 * 60_000);
      expect((await w.guardian.tick()).realerts).toBe(2);
      expect(logs.some((l) => l.includes('"event":"realert_relabel_failed"'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("latency_ms is measured, not assumed (mutation 'latency')", () => {
  it("latency_ms = sent_at − when the elder's message reached us", async () => {
    const w = world();
    await onboard(w);
    const elderId = [...w.store.circles.values()][0].elderId;
    const circle = await w.store.circleForElder(elderId);
    const view = { elderId, circle: circle!, primaryName: circle!.guardians[0].name };
    const receivedAt = w.clock() - 4321;
    await w.guardian.raise(view, { action: "alert", level: "URGENT", scope: "all" }, { paid: { at: receivedAt, details: [] } }, "", receivedAt);
    const rows = w.store.alerts.filter((a) => a.sentAt !== null);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.latencyMs).toBe((r.sentAt as number) - receivedAt);
    expect(rows[0].latencyMs).toBeGreaterThanOrEqual(4321);
  });
});
