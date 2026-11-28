// Channel core (§5, §7.3, §9.3, §9.4): one handler for WhatsApp and Telegram. It takes a
// channel-neutral Incoming and returns the Outgoing messages to send. Provider I/O (media download,
// sending) stays in the adapters. Nothing here logs message content or user ids.

import commands from "../../data/keywords/chat_commands.json";
import { t } from "../i18n";
import type { LlmProvider } from "../llm/provider";
import { transcribeImage } from "../llm/vision";
import { analyze, type AnalyzeDeps } from "../pipeline";
import { inputRef } from "../pipeline/checks/common";
import { detectLanguage } from "../pipeline/normalize";
import { buildReport, type Report } from "../pipeline/respond";
import type { AnalysisResult, Language } from "../pipeline/types";
import { sealCheckToken } from "../security/checkToken";
import { redact } from "../security/redact";
import { resolveConfirmation, type ConfirmAnswer } from "../server/confirmFlow";
import { rateLimit } from "../server/rateLimit";
import { BUTTON_IDS, type ChannelId, type ChannelStore, type ChatSession, type Incoming, type Outgoing } from "./types";

export interface CoreDeps {
  analyze: AnalyzeDeps;
  store: ChannelStore;
  /** Keyed hash of (channel, provider user id). The raw id never reaches the store or logs. */
  userKey: (channel: ChannelId, userId: string) => string;
  /** Downloads media bytes for an image/audio message (size-capped by the adapter), or null. */
  fetchMedia: (msg: Extract<Incoming, { kind: "image" | "audio" }>) => Promise<{ bytes: Uint8Array; mimeType?: string } | null>;
  vision: LlmProvider[];
  confirm?: { key: Buffer; ttlSeconds: number };
  limitPerHour: number;
  log?: (event: Record<string, unknown>) => void;
}

type CommandName = "help" | "language" | "paid" | "delete" | "guardian" | "stop_alerts" | "greetings" | "off_topic";

const squash = (s: string) => s.normalize("NFKC").toLowerCase().trim().replace(/[\s.!?।,]+$/u, "").replace(/\s+/g, " ");
const COMMAND_INDEX = new Map<string, CommandName>();
for (const name of ["help", "language", "paid", "delete", "guardian", "stop_alerts", "greetings", "off_topic"] as CommandName[]) {
  for (const phrase of (commands as unknown as Record<CommandName, string[]>)[name]) COMMAND_INDEX.set(squash(phrase), name);
}

/** Whole-message command match (en/hi/ta). Anything else is treated as content to check. */
export function matchCommand(text: string): CommandName | null {
  return COMMAND_INDEX.get(squash(text)) ?? null;
}

const LANG_BUTTONS = (lang: Language) => (["en", "hi", "ta"] as Language[]).map((l) => ({ id: BUTTON_IDS.lang(l), title: t(lang, `btn.lang.${l}`) }));

const verdictButtons = (lang: Language) => [
  { id: BUTTON_IDS.more, title: t(lang, "btn.more") },
  { id: BUTTON_IDS.paid, title: t(lang, "btn.paid") },
];

/** Elder-side reply (§7.3): one verdict line, ≤ 2 reasons, exactly one action, the calm body line. */
export function renderVerdict(report: Report): string {
  const lines: string[] = [];
  if (report.emergency) lines.push(`🚨 ${report.emergency}`, "");
  lines.push(report.title);
  for (const r of report.reasons.slice(0, 2)) lines.push(`• ${r}`);
  if (report.action) lines.push("", report.action);
  lines.push("", report.body);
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

function verdictMessages(result: AnalysisResult, lang: Language): { out: Outgoing[]; more: string } {
  const report = buildReport(result, lang);
  return { out: [{ text: renderVerdict(report), buttons: verdictButtons(lang) }], more: renderMore(report, lang) };
}

export async function handleIncoming(msg: Incoming, d: CoreDeps): Promise<Outgoing[]> {
  const log = d.log ?? (() => undefined);
  const key = d.userKey(msg.channel, msg.userId);
  const session = await loadSession(d, key);
  const textLang = msg.kind === "text" ? detectLanguage(msg.text).language : undefined;
  const lang: Language = session?.lang ?? textLang ?? "en";
  log({ event: "check_received", channel: msg.channel, kind: msg.kind, forwarded: !!msg.forwarded });

  // ---- Buttons ----
  if (msg.kind === "button") {
    const id = msg.buttonId;
    if (id.startsWith("lang:")) {
      const l = id.slice(5) as Language;
      if (!["en", "hi", "ta"].includes(l)) return [{ text: t(lang, "chat.help") }];
      await saveSession(d, key, session, { lang: l });
      return [{ text: t(l, "chat.languageSet") }];
    }
    if (id === BUTTON_IDS.more) return [{ text: session?.more ?? t(lang, "chat.nothingMore") }];
    if (id === BUTTON_IDS.paid) return paidFlow(lang, log);
    if (id === BUTTON_IDS.yes || id === BUTTON_IDS.skip) return answer(id === BUTTON_IDS.yes ? "yes" : "skip", undefined);
    if (id === BUTTON_IDS.no) {
      if (!session?.pendingToken) return [{ text: t(lang, "chat.confirmExpired") }];
      await saveSession(d, key, session, { awaitingCorrection: true });
      return [{ text: t(lang, "chat.typeCorrection"), buttons: [{ id: BUTTON_IDS.skip, title: t(lang, "btn.skip") }] }];
    }
    return [{ text: t(lang, "chat.help") }];
  }

  // ---- Text: correction, command, greeting/off-topic, or content to check ----
  if (msg.kind === "text") {
    if (session?.awaitingCorrection && session.pendingToken && !matchCommand(msg.text)) return answer("no", [msg.text.slice(0, 200)]);
    const cmd = matchCommand(msg.text);
    if (cmd === "help" || cmd === "greetings") return [{ text: t(lang, "chat.help") }];
    if (cmd === "off_topic") {
      log({ event: "off_topic" }); // §9.4: counted, never sent to the LLM
      return [{ text: t(lang, "chat.scope") }];
    }
    if (cmd === "language") return [{ text: t(lang, "chat.languagePick"), buttons: LANG_BUTTONS(lang) }];
    if (cmd === "paid") return paidFlow(lang, log);
    if (cmd === "delete") {
      try {
        await d.store.deleteSession(key);
      } catch {
        log({ event: "session_store_failed", op: "delete" });
        return [{ text: t(lang, "chat.error") }]; // never claim a deletion that did not happen
      }
      log({ event: "data_deleted", channel: msg.channel });
      return [{ text: t(lang, "chat.deleted") }];
    }
    if (cmd === "guardian" || cmd === "stop_alerts") return [{ text: t(lang, "chat.notYet") }];
    if (!limited()) return [{ text: t(lang, "chat.rateLimited") }];
    try {
      const result = await analyze({ text: msg.text, language: session?.lang }, d.analyze);
      return finish(result, session?.lang ?? result.language, { pendingToken: undefined, awaitingCorrection: undefined });
    } catch {
      log({ event: "check_failed", channel: msg.channel });
      return [{ text: t(lang, "chat.error") }];
    }
  }

  // ---- Screenshot ----
  if (msg.kind === "image") {
    if (!limited()) return [{ text: t(lang, "chat.rateLimited") }];
    if (d.vision.length === 0) return [{ text: t(lang, "chat.imageUnavailable") }];
    const media = await d.fetchMedia(msg).catch((e: unknown) => {
      log({ event: "media_fetch_failed", channel: msg.channel, error: e instanceof Error ? e.name : "unknown" });
      return null;
    });
    if (!media) return [{ text: t(lang, "chat.imageUnreadable") }];
    const vision = await transcribeImage(media.bytes, media.mimeType ?? msg.mimeType, d.vision);
    if (!vision.ok) {
      log({ event: "image_unreadable", code: vision.code });
      return [{ text: t(lang, "chat.imageUnreadable") }];
    }
    let result: AnalysisResult;
    try {
      result = await analyze({ text: vision.text, origin: "ocr", supplementText: msg.caption, language: session?.lang }, d.analyze);
    } catch {
      log({ event: "check_failed", channel: msg.channel });
      return [{ text: t(lang, "chat.error") }];
    }
    const replyLang = session?.lang ?? result.language;
    const pending = result.pendingConfirmation ?? [];
    let token: string | undefined;
    if (pending.length && d.confirm && !result.emergency) {
      try {
        token = sealCheckToken({ text: vision.text, supplement: msg.caption?.slice(0, 1000), lang: replyLang, pending: pending.map(inputRef) }, d.confirm.key, d.confirm.ttlSeconds);
      } catch (e) {
        log({ event: "confirm_not_asked", reason: e instanceof Error ? e.name : "unknown" }); // reply with the unconfirmed verdict
      }
    }
    if (token && d.confirm) {
      const report = buildReport(result, replyLang);
      await saveSession(d, key, session, { pendingToken: token, awaitingCorrection: false, more: renderMore(report, replyLang) });
      log({ event: "confirm_asked", values: pending.length });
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
    // Emergency (§13 beat 4): the verdict goes out first, never held behind a question.
    return finish(result, replyLang, { pendingToken: undefined, awaitingCorrection: undefined });
  }

  if (msg.kind === "audio") return [{ text: t(lang, "chat.voiceUnavailable") }]; // Day 4: Sarvam STT
  return [{ text: t(lang, "chat.unsupported") }];

  // ---- helpers (closures over msg/session/key) ----
  function limited(): boolean {
    return rateLimit(`chat:${key}`, d.limitPerHour).allowed;
  }

  async function finish(result: AnalysisResult, replyLang: Language, patch: Partial<ChatSession>): Promise<Outgoing[]> {
    const { out, more } = verdictMessages(result, replyLang);
    await saveSession(d, key, session, { ...patch, more });
    log({ event: "verdict", channel: msg.channel, verdict: result.verdict, floor: result.floor.verdict, emergency: result.emergency, coverageComplete: result.coverage.complete });
    return out;
  }

  async function answer(kind: ConfirmAnswer, corrections: string[] | undefined): Promise<Outgoing[]> {
    if (!session?.pendingToken || !d.confirm) return [{ text: t(lang, "chat.confirmExpired") }];
    if (!limited()) return [{ text: t(lang, "chat.rateLimited") }];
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
    return finish(outcome.result, outcome.lang ?? lang, { pendingToken: undefined, awaitingCorrection: undefined });
  }
}

function paidFlow(lang: Language, log: (e: Record<string, unknown>) => void): Outgoing[] {
  log({ event: "paid_flow_started" }); // §7.5; guardian paging arrives with the guardian loop (Day 5)
  return [{ text: t(lang, "chat.paid") }];
}
