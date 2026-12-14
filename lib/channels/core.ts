// Channel core (§5, §7, §9.3, §9.4): one handler for WhatsApp and Telegram. It takes a
// channel-neutral Incoming and returns the Outgoing messages to send. Provider I/O (media download,
// sending) stays in the adapters. Nothing here logs message content or user ids.
//
// Guardian loop (Day 5, lib/guardian/*), active when CoreDeps.guardian is set:
//   * onboarding commands and buttons (§7.1), "stop alerts", "delete my data" also wipes the circle;
//   * every verdict asks the policy (§7.1 step 4) whether to alert, ask, or do nothing. An alert is a
//     deferred task: the elder's reply is never delayed or replaced by it, and an emergency alert
//     goes out from the same path that answers first, with no question (§13 beat 4);
//   * elder buttons after a verdict (§7.3): [Tell <guardian>] [What should I do?] [I already paid];
//   * "I already paid" (§7.5): 1930 first, guardians paged as URGENT, then skippable prompts.
// Without a guardian service the Day 3/4 behaviour is unchanged ([Tell me more] [I already paid]).

import commands from "../../data/keywords/chat_commands.json";
import { seedFromResult, type AlertSeed, type InputKind } from "../guardian/alert";
import { PAID_STEPS, acceptAnswer, paidSummary, promptFor, type PaidState } from "../guardian/paid";
import { BTN, type GuardianService, type Who } from "../guardian/service";
import type { AlertPolicy } from "../guardian/store";
import { t } from "../i18n";
import type { LlmProvider } from "../llm/provider";
import { transcribeImage } from "../llm/vision";
import { analyze, type AnalyzeDeps } from "../pipeline";
import { APK_FILENAME } from "../pipeline/extract";
import { inputRef } from "../pipeline/checks/common";
import { extractEntities } from "../pipeline/extract";
import { detectLanguage } from "../pipeline/normalize";
import { buildReport, emergencyKey, type Report } from "../pipeline/respond";
import type { AnalysisResult, Language } from "../pipeline/types";
import { sealCheckToken } from "../security/checkToken";
import { redact } from "../security/redact";
import { resolveConfirmation, type ConfirmAnswer } from "../server/confirmFlow";
import { memoryRateLimiter, type RateLimiter } from "../server/rateLimit";
import type { CheckRecorder } from "../server/checkRecords";
import type { SttOptions, SttOutcome } from "../voice/stt";
import { voiceScript, type TtsOutcome } from "../voice/tts";
import { BUTTON_IDS, type Button, type ChannelId, type ChannelStore, type ChatSession, type Incoming, type Outgoing } from "./types";

export interface CoreDeps {
  analyze: AnalyzeDeps;
  store: ChannelStore;
  /** Keyed hash of (channel, provider user id). The raw id never reaches the store or logs. */
  userKey: (channel: ChannelId, userId: string) => string;
  /** Downloads media bytes for an image/audio message (size-capped by the adapter), or null. */
  fetchMedia: (msg: Extract<Incoming, { kind: "image" | "audio" }>) => Promise<{ bytes: Uint8Array; mimeType?: string } | null>;
  vision: LlmProvider[];
  /** Voice-note transcription (lib/voice/stt.ts). Absent → voice notes get "can't listen right now". */
  stt?: (bytes: Uint8Array, opts: SttOptions) => Promise<SttOutcome>;
  /** Voice replies (lib/voice/tts.ts); used by the delivery step, after the text is sent. */
  tts?: (script: string, lang: Language) => Promise<TtsOutcome>;
  /** VOICE_REPLIES: "voice" = voice notes get a voice reply (§7.3); "all" = every verdict. Default off. */
  voiceReplies?: "off" | "voice" | "all";
  confirm?: { key: Buffer; ttlSeconds: number };
  limitPerHour: number;
  /** Durable limiter (G1); defaults to the per-instance limiter. */
  rateLimiter?: RateLimiter;
  /** Stored check records (G2); absent → nothing is stored. */
  recorder?: CheckRecorder;
  log?: (event: Record<string, unknown>) => void;
  /** Guardian loop (lib/guardian/service.ts). Absent → guardian commands say "not available yet". */
  guardian?: GuardianService;
  /**
   * Runs side effects (guardian alerts, window-clock updates) without holding the reply. The webhook
   * starts them alongside sending the reply; when absent they run before handleIncoming returns.
   */
  defer?: (task: () => Promise<void>) => void;
  /** When the provider's webhook reached us (alerts.latency_ms is measured from here). */
  receivedAt?: number;
}

type CommandName = "help" | "language" | "paid" | "delete" | "guardian" | "add_guardian" | "stop_alerts" | "greetings" | "off_topic";

const squash = (s: string) => s.normalize("NFKC").toLowerCase().trim().replace(/[\s.!?।,]+$/u, "").replace(/\s+/g, " ");
const COMMAND_INDEX = new Map<string, CommandName>();
for (const name of ["help", "language", "paid", "delete", "guardian", "add_guardian", "stop_alerts", "greetings", "off_topic"] as CommandName[]) {
  for (const phrase of (commands as unknown as Record<CommandName, string[]>)[name]) COMMAND_INDEX.set(squash(phrase), name);
}

/** Whole-message command match (en/hi/ta). Anything else is treated as content to check. */
export function matchCommand(text: string): CommandName | null {
  return COMMAND_INDEX.get(squash(text)) ?? null;
}

/** Guardian invite links: WhatsApp prefilled "JOIN <code>", Telegram deep link "/start g_<code>". */
const JOIN_RE = /^(?:\/start\s+g_|\/?join\s+)([A-Za-z0-9][A-Za-z0-9 -]{6,14})$/i;
/** Invite-code attempts (typed or via Accept/Decline buttons) per user per hour. */
const JOIN_ATTEMPTS_PER_HOUR = 10;
/** An unfinished golden-hour flow expires after this; later messages are checked normally. */
const PAID_FLOW_TTL_MS = 60 * 60_000;
/** No repeat URGENT page for "I already paid" within this window (1930 is still shown every time). */
const PAID_REPAGE_MS = 30 * 60_000;
/** Free text this long during a prompt is a forwarded message to check, not an answer. */
const MAX_ANSWER_CHARS = 300;

const LANG_BUTTONS = (lang: Language) => (["en", "hi", "ta"] as Language[]).map((l) => ({ id: BUTTON_IDS.lang(l), title: t(lang, `btn.lang.${l}`) }));
const clip20 = (s: string) => ([...s].length <= 20 ? s : [...s].slice(0, 19).join("") + "…");

const legacyButtons = (lang: Language) => [
  { id: BUTTON_IDS.more, title: t(lang, "btn.more") },
  { id: BUTTON_IDS.paid, title: t(lang, "btn.paid") },
];

/** Elder-side reply (§7.3): one verdict line, ≤ 2 reasons, exactly one action, the calm body line. */
export function renderVerdict(report: Report, extra?: string): string {
  const lines: string[] = [];
  if (report.emergency) lines.push(`🚨 ${report.emergency}`, "");
  lines.push(report.title);
  for (const r of report.reasons.slice(0, 2)) lines.push(`• ${r}`);
  if (report.action) lines.push("", report.action);
  lines.push("", report.body);
  if (extra) lines.push("", extra);
  return lines.join("\n").slice(0, 1000);
}

/** "Tell me more": proof, warning signs and what couldn't be checked, with sources and dates. */
export function renderMore(report: Report, lang: Language): string {
  const out: string[] = [];
  const section = (title: string, items: string[]) => {
    if (items.length) out.push(`${title}:`, ...items.map((x) => `• ${x}`), "");
  };
  const fmt = (l: Report["proof"][number]) => `${l.text} (${l.source.name}${l.source.asOf ? `, ${l.source.asOf.slice(0, 10)}` : ""})`;
  section(t(lang, "ui.proof"), report.proof.map(fmt));
  section(t(lang, "ui.warningSigns"), report.warningSigns.map(fmt));
  section(t(lang, "ui.couldntCheck"), report.couldntCheck);
  section(t(lang, "ui.conflicting"), report.conflicting);
  out.push(report.paidHelp, report.footer);
  return out.join("\n").slice(0, 3500);
}

async function saveSession(d: CoreDeps, key: string, prev: ChatSession | null, patch: Partial<ChatSession>): Promise<void> {
  const next: ChatSession = { ...(prev ?? {}), ...patch, updatedAt: Date.now() };
  for (const k of Object.keys(next) as (keyof ChatSession)[]) if (next[k] === undefined) delete next[k];
  try {
    await d.store.putSession(key, next);
  } catch {
    // The reply still goes out; only follow-ups ("Tell me more", the confirm answer) are affected.
    (d.log ?? (() => undefined))({ event: "session_store_failed", op: "put" });
  }
}

async function loadSession(d: CoreDeps, key: string): Promise<ChatSession | null> {
  try {
    return await d.store.getSession(key);
  } catch {
    (d.log ?? (() => undefined))({ event: "session_store_failed", op: "get" });
    return null;
  }
}

/**
 * Scammer details worth prefilling in a complaint: bank account (masked by the extractor) and IFSC,
 * phone numbers, UPI ids and links (never secrets). Bank details first: they identify the payee.
 */
function scammerDetails(text: string): string[] {
  const e = extractEntities(text.slice(0, 4000));
  const bank = [...e.bank.accounts.map((a) => `A/C ${a}`), ...e.bank.ifsc.map((c) => `IFSC ${c}`)];
  const values = e.inputs.filter((i) => i.kind === "phone" || i.kind === "upi" || i.kind === "url").map((i) => redact(i.value).slice(0, 200));
  return [...new Set([...bank, ...values])].slice(0, 5);
}

export async function handleIncoming(msg: Incoming, d: CoreDeps): Promise<Outgoing[]> {
  if (d.defer) return handle(msg, d);
  const pending: (() => Promise<void>)[] = [];
  const out = await handle(msg, { ...d, defer: (task) => void pending.push(task) });
  for (const task of pending) await task();
  return out;
}

async function handle(msg: Incoming, d: CoreDeps): Promise<Outgoing[]> {
  const log = d.log ?? (() => undefined);
  const key = d.userKey(msg.channel, msg.userId);
  const session = await loadSession(d, key);
  const textLang = msg.kind === "text" ? detectLanguage(msg.text).language : undefined;
  const lang: Language = session?.lang ?? textLang ?? "en";
  const receivedAt = d.receivedAt ?? Date.now();
  const g = d.guardian;
  // Only an explicit language is ever stored for a user: the one they chose, or the language of their
  // own typed command. Never the "en" default, and never the language of a message they forwarded.
  const storeLang: Language | undefined = session?.lang ?? (msg.kind === "text" && !msg.forwarded && matchCommand(msg.text) ? textLang : undefined);
  const who: Who = { channel: msg.channel, key, replyTo: msg.replyTo, name: msg.profileName, lang, storeLang };
  log({ event: "check_received", channel: msg.channel, kind: msg.kind, forwarded: !!msg.forwarded });

  /** Side effects that must not hold the reply. Failures are logged by name only. */
  const later = (name: string, task: () => Promise<void>) =>
    (d.defer as NonNullable<CoreDeps["defer"]>)(() =>
      task().catch((e: unknown) => {
        log({ event: "guardian_task_failed", task: name, error: e instanceof Error ? e.name : "unknown" });
      }),
    );
  if (g) later("touch", () => g.touch(who)); // window clock for circle participants only

  // ---- Buttons ----
  if (msg.kind === "button") {
    const id = msg.buttonId;
    if (id.startsWith("lang:")) {
      const l = id.slice(5) as Language;
      if (!["en", "hi", "ta"].includes(l)) return [{ text: t(lang, "chat.help") }];
      await saveSession(d, key, session, { lang: l });
      if (g) later("touch_lang", () => g.touch({ ...who, lang: l, storeLang: l }));
      return [{ text: t(l, "chat.languageSet") }];
    }
    if (id === BUTTON_IDS.more) return [{ text: session?.more ?? t(lang, "chat.nothingMore") }];
    if (id === BUTTON_IDS.todo) return [{ text: todoText() }];
    if (id === BUTTON_IDS.paid) return paidStart();
    if (id === BUTTON_IDS.paidSkip) return paidAnswer({ skip: true });
    if (id === BUTTON_IDS.paidDone) return paidAnswer({ done: true });
    if (id === BUTTON_IDS.yes || id === BUTTON_IDS.skip) return answer(id === BUTTON_IDS.yes ? "yes" : "skip", undefined);
    if (id === BUTTON_IDS.no) {
      if (!session?.pendingToken) return [{ text: t(lang, "chat.confirmExpired") }];
      await saveSession(d, key, session, { awaitingCorrection: true });
      return [{ text: t(lang, "chat.typeCorrection"), buttons: [{ id: BUTTON_IDS.skip, title: t(lang, "btn.skip") }] }];
    }
    if (g) {
      const out = await guardianButton(g, id);
      if (out) return out;
    }
    return [{ text: t(lang, "chat.help") }];
  }

  // ---- Text: prompt answers, invite codes, commands, or content to check ----
  if (msg.kind === "text") {
    const cmd = matchCommand(msg.text);
    const shortAnswer = !cmd && [...msg.text].length <= MAX_ANSWER_CHARS;
    if (session?.awaitingCorrection && session.pendingToken && !cmd) return answer("no", [msg.text.slice(0, 200)]);
    if (session?.paid && shortAnswer && isPaidAnswer(session.paid, msg.text)) return paidAnswer({ text: msg.text });
    if (g && session?.awaitingPhone && shortAnswer) {
      await saveSession(d, key, session, { awaitingPhone: undefined });
      return g.savePhone(who, msg.text);
    }
    const join = msg.text.trim().match(JOIN_RE);
    if (join && !cmd) {
      if (!g) return [{ text: t(lang, "chat.notYet") }];
      if (!(await (d.rateLimiter ?? memoryRateLimiter)(`join:${key}`, JOIN_ATTEMPTS_PER_HOUR)).allowed) return [{ text: t(lang, "chat.rateLimited") }];
      return g.joinPrompt(who, join[1]);
    }
    if (cmd === "help" || cmd === "greetings") return [{ text: t(lang, "chat.help") }];
    if (cmd === "off_topic") {
      log({ event: "off_topic" }); // §9.4: counted, never sent to the LLM
      return [{ text: t(lang, "chat.scope") }];
    }
    if (cmd === "language") return [{ text: t(lang, "chat.languagePick"), buttons: LANG_BUTTONS(lang) }];
    if (cmd === "paid") return paidStart();
    if (cmd === "delete") {
      try {
        await d.store.deleteSession(key);
        if (g) await g.deleteUser(msg.channel, key); // §11: the user, circle membership and alerts
        // Stored checks and cases (G2), also when the guardian service is off (it needs ADDRESS_ENC_KEY).
        if (d.recorder) await d.recorder.forget(msg.channel, key);
      } catch {
        log({ event: "data_delete_failed", channel: msg.channel });
        return [{ text: t(lang, "chat.error") }]; // never claim a deletion that did not happen
      }
      log({ event: "data_deleted", channel: msg.channel });
      return [{ text: t(lang, "chat.deleted") }];
    }
    if (cmd === "guardian") return g ? g.menu(who) : [{ text: t(lang, "chat.notYet") }];
    if (cmd === "add_guardian") return g ? g.startInvite(who) : [{ text: t(lang, "chat.notYet") }];
    if (cmd === "stop_alerts") return g ? g.stopAlerts(who) : [{ text: t(lang, "chat.notYet") }];
    if (!(await limited())) return [{ text: t(lang, "chat.rateLimited") }];
    try {
      const result = await analyze({ text: msg.text, language: session?.lang }, d.analyze);
      return finish(result, session?.lang ?? result.language, { pendingToken: undefined, awaitingCorrection: undefined, paid: undefined, awaitingPhone: undefined }, false, "text", msg.text);
    } catch {
      log({ event: "check_failed", channel: msg.channel });
      return [{ text: t(lang, "chat.error") }];
    }
  }

  // ---- Screenshot ----
  if (msg.kind === "image") {
    if (!(await limited())) return [{ text: t(lang, "chat.rateLimited") }];
    if (d.vision.length === 0) return [{ text: t(lang, "chat.imageUnavailable") }];
    const media = await d.fetchMedia(msg).catch((e: unknown) => {
      log({ event: "media_fetch_failed", channel: msg.channel, error: e instanceof Error ? e.name : "unknown" });
      return null;
    });
    if (!media) {
      log({ event: "media_unavailable", channel: msg.channel, kind: msg.kind }); // download refused, too big or failed
      return [{ text: t(lang, "chat.imageUnreadable") }];
    }
    const vision = await transcribeImage(media.bytes, media.mimeType ?? msg.mimeType, d.vision);
    if (!vision.ok) {
      log({ event: "image_unreadable", code: vision.code });
      return [{ text: t(lang, "chat.imageUnreadable") }];
    }
    return checkModelRead(vision.text, "ocr", msg.caption);
  }

  // ---- Voice note (plan Day 4): transcribed, then checked exactly like a screenshot (origin stt) ----
  if (msg.kind === "audio") {
    if (!(await limited())) return [{ text: t(lang, "chat.rateLimited") }];
    if (!d.stt) return [{ text: t(lang, "chat.voiceUnavailable") }];
    const media = await d.fetchMedia(msg).catch((e: unknown) => {
      log({ event: "media_fetch_failed", channel: msg.channel, error: e instanceof Error ? e.name : "unknown" });
      return null;
    });
    if (!media) {
      log({ event: "media_unavailable", channel: msg.channel, kind: msg.kind }); // download refused, too big or failed
      return [{ text: t(lang, "chat.voiceUnreadable") }];
    }
    const stt: SttOutcome = await d.stt(media.bytes, { declaredMime: media.mimeType ?? msg.mimeType, durationSeconds: msg.durationSeconds }).catch((e: unknown) => {
      // transcribeAudio never throws by design; if it ever does, the elder still gets an answer.
      log({ event: "voice_unreadable", code: "STT_EXCEPTION", error: e instanceof Error ? e.name : "unknown" });
      return { ok: false as const, code: "STT_EXCEPTION" };
    });
    if (!stt.ok) {
      if (stt.code !== "STT_EXCEPTION") log({ event: "voice_unreadable", code: stt.code });
      const tooLong = stt.code === "AUDIO_TOO_LONG" || stt.code === "AUDIO_TOO_LARGE" || stt.code === "NO_ENGINE_FOR_AUDIO";
      return [{ text: t(lang, tooLong ? "chat.voiceTooLong" : "chat.voiceUnreadable") }];
    }
    log({ event: "voice_transcribed", provider: stt.provider, fellBack: stt.fellBack, durationSeconds: stt.durationSeconds === null ? null : Math.round(stt.durationSeconds * 10) / 10 });
    return checkModelRead(stt.text, "stt", undefined);
  }
  // ---- Document (§5, G3): never downloaded. An .apk filename is checked by the sideload rule; any
  // other file's content is unread, so coverage stays incomplete (never "no warning signs").
  if (msg.kind === "document") {
    if (!(await limited())) return [{ text: t(lang, "chat.rateLimited") }];
    const name = msg.filename ?? "";
    // The rule's own definition: a name it can't read as an app file is treated as unread, never a pass.
    const isApk = /\.apk$/i.test(name) && APK_FILENAME.test(name);
    const text = `Attached file: ${name || "(no name)"}`;
    try {
      const result = await analyze({ text, supplementText: msg.caption, unreadAttachment: !isApk, language: session?.lang }, d.analyze);
      const out = await finish(result, session?.lang ?? result.language, { pendingToken: undefined, awaitingCorrection: undefined, paid: undefined, awaitingPhone: undefined }, false, "text", [text, msg.caption].filter(Boolean).join("\n"), "document");
      if (isApk || !out.length) return out;
      const replyLang = session?.lang ?? result.language;
      return [{ ...out[0], text: `${t(replyLang, "chat.documentNotRead")}\n\n${out[0].text}` }, ...out.slice(1)];
    } catch {
      log({ event: "check_failed", channel: msg.channel });
      return [{ text: t(lang, "chat.error") }];
    }
  }

  // ---- Contact card (§5, G3): check the shared numbers.
  if (msg.kind === "contacts") {
    const phones = [...new Set(msg.contacts.flatMap((c) => c.phones))];
    if (!phones.length) return [{ text: t(lang, "chat.contactNoPhone") }];
    if (!(await limited())) return [{ text: t(lang, "chat.rateLimited") }];
    const text = `Shared contact: ${phones.join(", ")}`;
    try {
      const result = await analyze({ text, language: session?.lang }, d.analyze);
      return finish(result, session?.lang ?? result.language, { pendingToken: undefined, awaitingCorrection: undefined, paid: undefined, awaitingPhone: undefined }, false, "text", text, "contacts");
    } catch {
      log({ event: "check_failed", channel: msg.channel });
      return [{ text: t(lang, "chat.error") }];
    }
  }
  return [{ text: t(lang, "chat.unsupported") }];

  // ---- helpers (closures over msg/session/key) ----
  /** A prompt answer, not a new message to check: not forwarded, flow not expired, no links/numbers except at the payee step. */
  function isPaidAnswer(st: PaidState, text: string): boolean {
    if (msg.forwarded || receivedAt - st.startedAt > PAID_FLOW_TTL_MS) return false;
    if (PAID_STEPS[st.step] === "payee") return true;
    return !extractEntities(text.slice(0, MAX_ANSWER_CHARS)).inputs.some((i) => i.kind === "url" || i.kind === "phone" || i.kind === "upi" || i.kind === "sebi_reg_no");
  }

  async function limited(): Promise<boolean> {
    return (await (d.rateLimiter ?? memoryRateLimiter)(`chat:${key}`, d.limitPerHour)).allowed;
  }

  /** Text a model read from a screenshot (ocr) or voice note (stt): check it, then ask or answer (§6.3a.4). */
  async function checkModelRead(modelText: string, origin: "ocr" | "stt", caption: string | undefined): Promise<Outgoing[]> {
    let result: AnalysisResult;
    try {
      result = await analyze({ text: modelText, origin, supplementText: caption, language: session?.lang }, d.analyze);
    } catch {
      log({ event: "check_failed", channel: msg.channel });
      return [{ text: t(lang, "chat.error") }];
    }
    const replyLang = session?.lang ?? result.language;
    const pending = result.pendingConfirmation ?? [];
    let token: string | undefined;
    if (pending.length && d.confirm && !result.emergency) {
      try {
        token = sealCheckToken({ text: modelText, origin, supplement: caption?.slice(0, 1000), lang: replyLang, pending: pending.map(inputRef) }, d.confirm.key, d.confirm.ttlSeconds);
      } catch (e) {
        log({ event: "confirm_not_asked", reason: e instanceof Error ? e.name : "unknown" }); // reply with the unconfirmed verdict
      }
    }
    if (token && d.confirm) {
      const report = buildReport(result, replyLang);
      await saveSession(d, key, session, { pendingToken: token, awaitingCorrection: false, more: renderMore(report, replyLang), paid: undefined, awaitingPhone: undefined });
      log({ event: "confirm_asked", origin, values: pending.length });
      const question = [t(replyLang, "ui.confirmQuestion"), ...pending.map((i) => `• ${redact(i.value)}`), "", `(${report.title})`].join("\n");
      return [
        {
          text: question,
          buttons: [
            { id: BUTTON_IDS.yes, title: t(replyLang, "btn.yes") },
            { id: BUTTON_IDS.no, title: t(replyLang, "btn.no") },
            { id: BUTTON_IDS.skip, title: t(replyLang, "btn.skip") },
          ],
        },
      ];
    }
    // Emergency (§13 beat 4): the verdict goes out first, never held behind a question, and the
    // guardian alert leaves from finish() on this same path.
    const text = [modelText, caption].filter(Boolean).join("\n");
    return finish(result, replyLang, { pendingToken: undefined, awaitingCorrection: undefined, paid: undefined, awaitingPhone: undefined }, origin === "stt", origin === "stt" ? "audio" : "image", text);
  }

  /** VOICE_REPLIES: "all" voices every verdict; "voice" only answers to voice notes; never without TTS. */
  function wantVoice(fromVoice: boolean): boolean {
    return !!d.tts && (d.voiceReplies === "all" || (d.voiceReplies === "voice" && fromVoice));
  }

  async function finish(result: AnalysisResult, replyLang: Language, patch: Partial<ChatSession>, fromVoice: boolean, inputKind: InputKind, rawText: string, recordAs?: "document" | "contacts"): Promise<Outgoing[]> {
    const report = buildReport(result, replyLang);
    const more = renderMore(report, replyLang);
    const view = g ? await g.circleOf(who) : null;
    const decision = g ? g.decision(view, { kind: "verdict", verdict: result.verdict, emergency: result.emergency }) : ({ action: "none" } as const);
    // G2: the redacted check record (bounded; null on any failure). Its case id rides on the seed, so
    // this verdict's alerts, a later [Tell] tap and re-alerts all link to the case.
    const rec = d.recorder
      ? await d.recorder.record(result, { channel: msg.channel, userKey: key, channelMessageId: `${msg.channel}:${msg.messageId}`, inputType: recordAs ?? (inputKind === "image" || inputKind === "audio" ? inputKind : "text"), lang: replyLang, userLang: storeLang, rawText, latencyMs: Date.now() - receivedAt })
      : null;
    const seed: AlertSeed = { ...seedFromResult(result, inputKind, receivedAt, rawText, view?.circle.shareRawContent ?? false), ...(rec?.caseId ? { caseId: rec.caseId } : {}) };
    const guardianName = g ? g.guardianLabel(view, replyLang) : "";
    const hasGuardian = !!view && view.circle.guardians.length > 0;
    let extra: string | undefined;
    if (decision.action === "alert") extra = t(replyLang, "guardian.telling", { guardian: guardianName });
    else if (decision.action === "ask") extra = t(replyLang, "guardian.ask", { guardian: guardianName });
    else if (g && !hasGuardian && result.verdict !== "NO_SIGNS_FOUND") extra = t(replyLang, "guardian.noFamily");

    let buttons: Button[];
    if (!g) buttons = legacyButtons(replyLang);
    else {
      const first: Button[] = decision.action === "alert" ? [] : hasGuardian ? [{ id: BUTTON_IDS.tell, title: clip20(t(replyLang, "btn.tell", { name: guardianName })) }] : [{ id: BUTTON_IDS.addFamily, title: t(replyLang, "btn.addFamily") }];
      buttons = [...first, { id: BUTTON_IDS.todo, title: t(replyLang, "btn.todo") }, { id: BUTTON_IDS.paid, title: t(replyLang, "btn.paid") }];
    }
    const out: Outgoing = { text: renderVerdict(report, extra), buttons };
    if (wantVoice(fromVoice)) out.voice = { script: voiceScript(report), lang: replyLang };

    if (g && view && decision.action === "alert") {
      const told = report.emergency || report.action || report.title;
      later("alert", async () => {
        const reached = await g.raise(view, decision, { seed }, told, receivedAt);
        if (reached === 0) await g.elderCouldNotReach({ ...who, lang: replyLang }, view);
      });
    }
    await saveSession(d, key, session, { ...patch, more, seed, told: decision.action === "alert", lastEntities: scammerDetails(rawText) });
    log({ event: "verdict", channel: msg.channel, verdict: result.verdict, floor: result.floor.verdict, emergency: result.emergency, coverageComplete: result.coverage.complete, guardian: decision.action });
    return [out];
  }

  async function answer(kind: ConfirmAnswer, corrections: string[] | undefined): Promise<Outgoing[]> {
    if (!session?.pendingToken || !d.confirm) return [{ text: t(lang, "chat.confirmExpired") }];
    if (!(await limited())) return [{ text: t(lang, "chat.rateLimited") }];
    const outcome = await resolveConfirmation(session.pendingToken, kind, corrections, d.analyze, d.confirm.key).catch((e: unknown) => {
      log({ event: "confirm_failed", channel: msg.channel, error: e instanceof Error ? e.name : "unknown" });
      return null;
    });
    if (!outcome) return [{ text: t(lang, "chat.error") }];
    if (!outcome.ok) {
      await saveSession(d, key, session, { pendingToken: undefined, awaitingCorrection: undefined });
      return [{ text: t(lang, "chat.confirmExpired") }];
    }
    log({ event: "confirm_answered", answer: kind, corrections: corrections?.length ?? 0 });
    return finish(outcome.result, outcome.lang ?? lang, { pendingToken: undefined, awaitingCorrection: undefined }, outcome.origin === "stt", outcome.origin === "stt" ? "audio" : "image", outcome.text);
  }

  /** [What should I do?]: concrete steps for the last verdict, then the "Tell me more" detail. */
  function todoText(): string {
    const s: AlertSeed | undefined = session?.seed;
    if (!s) return session?.more ?? t(lang, "chat.nothingMore");
    const steps = t(lang, s.emergency ? emergencyKey(s.emergencyKind, "todo.emergency") : `todo.${s.verdict}`);
    return [steps, "", session?.more ?? ""].join("\n").trim().slice(0, 3800);
  }

  // ---- Guardian buttons (onboarding, settings, alerts) ----
  async function guardianButton(gs: GuardianService, id: string): Promise<Outgoing[] | null> {
    if (id === BUTTON_IDS.tell) return tellGuardian(gs);
    if (id === BUTTON_IDS.addFamily) return gs.startInvite(who);
    const inv = id.match(/^inv:([ad]):([A-Z0-9]{8})$/);
    if (inv) {
      // Button ids are client-supplied: the same per-user budget as typed codes, so codes can't be guessed here.
      if (!(await (d.rateLimiter ?? memoryRateLimiter)(`join:${key}`, JOIN_ATTEMPTS_PER_HOUR)).allowed) return [{ text: t(lang, "chat.rateLimited") }];
      return inv[1] === "a" ? gs.accept(who, inv[2]) : gs.decline(who, inv[2]);
    }
    const pol = id.match(/^pol:(ALWAYS_HIGH|ASK_ME_FIRST|ONLY_EMERGENCY)$/);
    if (pol) return gs.setPolicy(who, pol[1] as AlertPolicy);
    if (id === BTN.overrideOff) return gs.setPolicy(who, "override_off");
    if (id === BTN.overrideOn) return gs.setPolicy(who, "override_on");
    if (id === BTN.rawOn) return gs.setPolicy(who, "raw_on");
    if (id === BTN.rawOff) return gs.setPolicy(who, "raw_off");
    if (id === BTN.sharePhone) {
      const r = await gs.sharePhone(who);
      if (r.awaitTyped) await saveSession(d, key, session, { awaitingPhone: true });
      return r.out;
    }
    const al = id.match(/^al:([hd]):(.+)$/);
    if (al) return gs.onAlertButton(who, al[1] === "h" ? "handling" : "details", al[2]);
    if (msg.kind === "button" && msg.contextId) return gs.onTemplateTap(who, msg.contextId, id);
    return null;
  }

  /** [Tell <guardian>]: the elder's explicit request for this one alert (also under ASK_ME_FIRST). */
  async function tellGuardian(gs: GuardianService): Promise<Outgoing[]> {
    if (session?.paidAsk) {
      // [Tell <guardian>] after "I already paid" without consent: the elder's explicit request.
      const view = await gs.circleOf(who);
      if (!view || view.circle.guardians.length === 0) return gs.startInvite(who);
      later("paid_alert", async () => {
        const reached = await gs.raise(view, { action: "alert", level: "URGENT", scope: "all" }, { paid: { at: receivedAt, details: [], lang, caseId: session?.seed?.caseId } }, t(lang, "paid.told"), receivedAt);
        if (reached === 0) await gs.elderCouldNotReach(who, view);
      });
      await saveSession(d, key, session, { paidAsk: undefined, paidPagedAt: receivedAt });
      log({ event: "tell_guardian", paid: true });
      return [{ text: t(lang, "paid.telling", { guardian: gs.guardianLabel(view, lang) }) }];
    }
    const s = session?.seed;
    if (!s) return [{ text: t(lang, "chat.nothingMore") }];
    if (session?.told) return [{ text: t(lang, "guardian.telling", { guardian: gs.guardianLabel(await gs.circleOf(who), lang) }) }];
    const view = await gs.circleOf(who);
    const dec = gs.decision(view, { kind: "manual", verdict: s.verdict, emergency: s.emergency });
    if (!view || dec.action !== "alert") return gs.startInvite(who);
    const report = buildReport({ verdict: s.verdict, emergency: s.emergency, emergencyKind: s.emergencyKind, evidence: s.evidence, coverage: { complete: s.incomplete.length === 0, incomplete: s.incomplete.map((checkId) => ({ checkId })) }, contradictions: s.contradictions.map((kind) => ({ kind })), language: s.language } as unknown as AnalysisResult, lang);
    const told = report.emergency || report.action || report.title;
    later("alert", async () => {
      const reached = await gs.raise(view, dec, { seed: { ...s, inputKind: "manual" } }, told, receivedAt);
      if (reached === 0) await gs.elderCouldNotReach(who, view);
    });
    await saveSession(d, key, session, { told: true });
    log({ event: "tell_guardian" });
    return [{ text: t(lang, "guardian.telling", { guardian: gs.guardianLabel(view, lang) }) }];
  }

  // ---- "I already paid" (§7.5) ----
  async function paidStart(): Promise<Outgoing[]> {
    log({ event: "paid_flow_started" });
    let extra = "";
    let firstButtons: Button[] | undefined;
    const patch: Partial<ChatSession> = {};
    if (g) {
      const view = await g.circleOf(who);
      const dec = g.decision(view, { kind: "paid" });
      const recentlyPaged = session?.paidPagedAt !== undefined && receivedAt - session.paidPagedAt < PAID_REPAGE_MS;
      if (view && dec.action === "alert" && recentlyPaged) {
        extra = "\n\n" + t(lang, "paid.alreadyTold", { guardian: g.guardianLabel(view, lang) });
        log({ event: "paid_repage_skipped" });
      } else if (view && dec.action === "ask") {
        // No consent (never chosen, or "stop alerts"): offer, don't page (policy.ts).
        extra = "\n\n" + t(lang, "guardian.ask", { guardian: g.guardianLabel(view, lang) });
        firstButtons = [{ id: BUTTON_IDS.tell, title: clip20(t(lang, "btn.tell", { name: g.guardianLabel(view, lang) })) }];
        patch.paidAsk = true;
      } else if (view && dec.action === "alert") {
        patch.paidPagedAt = receivedAt;
        extra = "\n\n" + t(lang, "paid.telling", { guardian: g.guardianLabel(view, lang) });
        later("paid_alert", async () => {
          const reached = await g.raise(view, dec, { paid: { at: receivedAt, details: [], lang, caseId: session?.seed?.caseId } }, t(lang, "paid.told"), receivedAt);
          if (reached === 0) await g.elderCouldNotReach(who, view);
        });
      }
    }
    // 1930 first, before any question (§7.5 step 1). tel:1930 for phones that linkify tel: URIs.
    const first: Outgoing = { text: `📞 tel:1930\n${t(lang, "chat.paid")}${extra}`, buttons: firstButtons };
    const state: PaidState = { step: 0, answers: {}, startedAt: receivedAt, prefill: session?.lastEntities };
    await saveSession(d, key, session, { ...patch, paid: state, pendingToken: undefined, awaitingCorrection: undefined, awaitingPhone: undefined });
    return [first, { text: `${t(lang, "paid.intro")}\n\n${promptFor(lang, 0)}`, buttons: paidButtons() }];
  }

  function paidButtons(): Button[] {
    return [
      { id: BUTTON_IDS.paidSkip, title: t(lang, "btn.skip") },
      { id: BUTTON_IDS.paidDone, title: t(lang, "btn.finish") },
    ];
  }

  async function paidAnswer(a: { text?: string; skip?: boolean; done?: boolean }): Promise<Outgoing[]> {
    const st = session?.paid;
    if (!st) return [{ text: t(lang, "chat.confirmExpired") }];
    const state: PaidState = { ...st, answers: { ...st.answers } };
    const field = PAID_STEPS[state.step];
    if (a.text !== undefined && field) {
      const r = acceptAnswer(field, a.text);
      if (!r.ok) {
        log({ event: "paid_answer_refused", field, reason: r.reason }); // never the value
        const msgKey = r.reason === "secret" ? "paid.secret" : field === "utr" ? "paid.invalid.utr" : "paid.invalid.amount";
        return [{ text: `${t(lang, msgKey)}\n\n${promptFor(lang, state.step)}`, buttons: paidButtons() }];
      }
      state.answers[field] = r.value;
      state.step++;
    } else if (a.skip) state.step++;
    if (a.done || state.step >= PAID_STEPS.length) {
      await saveSession(d, key, session, { paid: undefined });
      log({ event: "paid_flow_finished", answered: Object.keys(state.answers).length });
      return [...paidSummary(lang, state).map((text) => ({ text })), { text: t(lang, "paid.done") }];
    }
    await saveSession(d, key, session, { paid: state });
    return [{ text: promptFor(lang, state.step), buttons: paidButtons() }];
  }
}
