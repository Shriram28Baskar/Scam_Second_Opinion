// Guardian loop (spec §7.1, §7.2, §7.5, §11, §13 beats 3–5): onboarding, alert dispatch, the
// WhatsApp 24-hour window, delivery tracking, [I'll handle it], re-alerts and "stop alerts".
// The chat core calls this; it never blocks or replaces the elder's own reply.
//
// WhatsApp facts this relies on (Meta docs, read 2026-11-29):
//   * messages/send-messages, "Customer service windows": a user's message (or call) opens a
//     24-hour window for free-form messages; afterwards only approved templates. Error 131047
//     (support/error-codes) = "More than 24 hours have passed…": we then retry as a template.
//   * templates/overview + templates/utility-templates: body parameters as
//     {type:"body", parameters:[{type:"text", text}]}; templates can go to a BSUID via `recipient`.
//   * templates/components: a PHONE_NUMBER button's number is fixed when the template is created;
//     no send-time variable is documented. So "Call Amma" is a body variable (WhatsApp makes the
//     number tappable), not a call button. Spec §7.2 asked for a PHONE_NUMBER button: deviation,
//     recorded in docs/guardian-templates.md.
//   * webhooks/reference/messages/button: a template quick-reply tap arrives as type "button" with
//     button.payload = the label text and context.id = the template message id.
//   * webhooks/reference/messages/status: statuses[].id = the sent message id; "read" may arrive
//     without "delivered", and implies it.
// Telegram (core.telegram.org/bots/features#deep-linking, read 2026-11-29): t.me/<bot>?start=<p>,
//   p ≤ 64 chars of A-Z a-z 0-9 _ -; the bot receives "/start <p>". InlineKeyboardButton.url takes
//   only HTTP or tg:// URLs, so the call number is text there too. A bot cannot message a user who
//   never started it, which is why guardians join through a link and are never cold-messaged.
//
// Logs are content-free: no names, numbers, addresses, ids or message text.

import { randomUUID } from "node:crypto";
import type { ChannelId, Incoming, Outgoing } from "../channels/types";
import { t } from "../i18n";
import type { Language } from "../pipeline/types";
import { asContent, contentFromSeed, elderLabel, inLanguage, paidContent, renderAlert, templateParams, type AlertContent, type AlertSeed } from "./alert";
import { canonicalInviteCode, hashInviteCode, newInviteCode, normalisePhone, openAddress, openPhone, phoneFromWaId, sealAddress, sealPhone, type Address } from "./crypto";
import { decide, type Decision, type Trigger } from "./policy";
import type { AlertLevel, AlertPolicy, Circle, GuardianRef, GuardianStore } from "./store";

export const CONSENT_VERSION = "guardian-consent-v1";
export const WINDOW_MS = 24 * 3600_000;
/** Treat the window as closed a little early: a send racing the 24-hour edge must not fail. */
export const WINDOW_MARGIN_MS = 10 * 60_000;
export const ERR_WINDOW_CLOSED = 131047;

export type SendResult = { ok: boolean; status: number; errorCode?: number; messageId?: string };

export interface TemplateMessage {
  name: string;
  languageCode: string;
  bodyParams: string[];
}

export interface Messenger {
  send(to: Incoming["replyTo"], out: Outgoing): Promise<SendResult>;
  /** WhatsApp only. */
  sendTemplate?(to: Incoming["replyTo"], tpl: TemplateMessage): Promise<SendResult>;
}

export interface GuardianConfig {
  store: GuardianStore;
  addressKey: Buffer;
  /** USER_ID_HMAC_KEY: invite codes are stored as HMAC(code). */
  hmacKey: Buffer;
  messengers: Partial<Record<ChannelId, Messenger>>;
  /** Approved utility template (WHATSAPP_ALERT_TEMPLATE) and its language codes per reply language. */
  template?: { name: string; languageCodes: Record<Language, string> };
  /** For invite links: the business number (digits) for wa.me, the Telegram bot username. */
  links: { whatsappNumber?: string; telegramBot?: string };
  realertMs: number;
  inviteTtlMs: number;
  maxGuardians: number;
  now?: () => number;
  log?: (e: Record<string, unknown>) => void;
  /** Delay before re-trying a status webhook that arrived before its alert row (default 1500 ms). */
  statusRetryMs?: number;
}

/** Who is talking to the bot, as the service needs it. */
export interface Who {
  channel: ChannelId;
  key: string;
  replyTo: Incoming["replyTo"];
  name?: string;
  /** Reply language for this message (may be a default or the language of a forwarded text). */
  lang: Language;
  /** The user's own explicit language (chosen, or detected from their own typed command). Only this is stored. */
  storeLang?: Language;
}

export interface CircleView {
  elderId: string;
  circle: Circle;
  primaryName: string | null;
}

export const BTN = {
  accept: (c: string) => `inv:a:${c}`,
  decline: (c: string) => `inv:d:${c}`,
  policy: (p: AlertPolicy) => `pol:${p}`,
  overrideOff: "ovr:off",
  overrideOn: "ovr:on",
  sharePhone: "ph:share",
  rawOn: "raw:on",
  rawOff: "raw:off",
  handle: (id: string) => `al:h:${id}`,
  details: (id: string) => `al:d:${id}`,
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class GuardianService {
  readonly cfg: GuardianConfig;
  private readonly now: () => number;
  private readonly log: (e: Record<string, unknown>) => void;

  constructor(cfg: GuardianConfig) {
    this.cfg = cfg;
    this.now = cfg.now ?? Date.now;
    this.log = cfg.log ?? (() => undefined);
  }

  private sealed(w: Who): string {
    return sealAddress({ channel: w.channel, to: w.replyTo }, this.cfg.addressKey);
  }

  /** Every inbound message from a circle participant keeps their address and window clock fresh. */
  async touch(w: Who): Promise<void> {
    await this.cfg.store.touchUser({ channel: w.channel, key: w.key, addressEnc: this.sealed(w), name: w.name, lang: w.storeLang, now: this.now() });
  }

  /** The elder's circle, or null (not in one, or the store is down: the reply must still go out). */
  async circleOf(w: Who): Promise<CircleView | null> {
    try {
      const elderId = await this.cfg.store.findUser(w.channel, w.key);
      if (!elderId) return null;
      const circle = await this.cfg.store.circleForElder(elderId);
      if (!circle) return null;
      return { elderId, circle, primaryName: circle.guardians[0]?.name ?? null };
    } catch {
      this.log({ event: "guardian_store_failed", op: "circle" });
      return null;
    }
  }

  decision(view: CircleView | null, trigger: Trigger): Decision {
    if (!view) return { action: "none" };
    const c = view.circle;
    return decide({ policy: c.policy, emergencyOverride: c.emergencyOverride, consented: c.consentAt !== null, guardians: c.guardians.length }, trigger);
  }

  guardianLabel(view: CircleView | null, lang: Language): string {
    return view?.primaryName ?? t(lang, "guardian.fallbackName");
  }

  // ───────────── Onboarding (§7.1) ─────────────

  /** Step 1 (elder): "add guardian" → a single-use code and links to forward. */
  async startInvite(w: Who): Promise<Outgoing[]> {
    const now = this.now();
    let elderId: string;
    let res: Awaited<ReturnType<GuardianStore["createInvite"]>>;
    const code = newInviteCode();
    try {
      elderId = await this.cfg.store.ensureUser({ channel: w.channel, key: w.key, addressEnc: this.sealed(w), name: w.name, lang: w.storeLang, now });
      res = await this.cfg.store.createInvite(elderId, hashInviteCode(code, this.cfg.hmacKey), now, now + this.cfg.inviteTtlMs, this.cfg.maxGuardians);
    } catch {
      this.log({ event: "guardian_store_failed", op: "invite" });
      return [{ text: t(w.lang, "chat.error") }];
    }
    if (!res.ok) return [{ text: t(w.lang, "guardian.circleFull", { max: this.cfg.maxGuardians }) }];
    this.log({ event: "invite_created", channel: w.channel });
    const links: string[] = [];
    if (this.cfg.links.whatsappNumber) links.push(`WhatsApp: https://wa.me/${this.cfg.links.whatsappNumber}?text=${encodeURIComponent(`JOIN ${code}`)}`);
    if (this.cfg.links.telegramBot) links.push(`Telegram: https://t.me/${this.cfg.links.telegramBot}?start=g_${code}`);
    const hours = Math.round(this.cfg.inviteTtlMs / 3600_000);
    return [
      { text: [t(w.lang, "guardian.invite.intro"), "", t(w.lang, "guardian.invite.privacy")].join("\n") },
      // A separate message the elder can forward as is.
      { text: [t(w.lang, "guardian.invite.forward"), ...links, t(w.lang, "guardian.invite.code", { code, hours })].join("\n") },
    ];
  }

  /** Step 2 (guardian): "JOIN <code>" / "/start g_<code>" → who invited you, and what you'd get. */
  async joinPrompt(w: Who, rawCode: string): Promise<Outgoing[]> {
    const code = canonicalInviteCode(rawCode);
    if (!code) return [{ text: t(w.lang, "guardian.invite.invalid") }];
    let peek;
    try {
      peek = await this.cfg.store.peekInvite(hashInviteCode(code, this.cfg.hmacKey), this.now());
    } catch {
      this.log({ event: "guardian_store_failed", op: "peek" });
      return [{ text: t(w.lang, "chat.error") }];
    }
    if (!peek.ok) return [{ text: t(w.lang, "guardian.invite.invalid") }];
    const elder = peek.elderName ?? t(w.lang, "guardian.elderFallback");
    return [
      {
        text: t(w.lang, "guardian.invite.ask", { elder }),
        buttons: [
          { id: BTN.accept(code), title: t(w.lang, "btn.accept") },
          { id: BTN.decline(code), title: t(w.lang, "btn.decline") },
        ],
      },
    ];
  }

  /** Step 3 (guardian taps Accept) → the elder is asked for the policy (step 4). */
  async accept(w: Who, rawCode: string): Promise<Outgoing[]> {
    const code = canonicalInviteCode(rawCode);
    if (!code) return [{ text: t(w.lang, "guardian.invite.invalid") }];
    const now = this.now();
    const hash = hashInviteCode(code, this.cfg.hmacKey);
    let res;
    try {
      // No user row for a stranger with a dead code: check the code before storing anything.
      if (!(await this.cfg.store.peekInvite(hash, now)).ok) return [{ text: t(w.lang, "guardian.invite.invalid") }];
      const guardianId = await this.cfg.store.ensureUser({ channel: w.channel, key: w.key, addressEnc: this.sealed(w), name: w.name, lang: w.storeLang, now });
      res = await this.cfg.store.acceptInvite(hash, guardianId, now, this.cfg.maxGuardians);
    } catch {
      this.log({ event: "guardian_store_failed", op: "accept" });
      return [{ text: t(w.lang, "chat.error") }];
    }
    if (!res.ok) {
      this.log({ event: "invite_refused", reason: res.reason });
      const key = res.reason === "self" ? "guardian.invite.self" : res.reason === "already" ? "guardian.invite.already" : res.reason === "circle_full" ? "guardian.circleFull" : "guardian.invite.invalid";
      return [{ text: t(w.lang, key, { max: this.cfg.maxGuardians }) }];
    }
    this.log({ event: "invite_accepted", channel: w.channel, priority: res.priority });
    const view = await this.cfg.store.circleForElder(res.elderId).catch(() => {
      this.log({ event: "guardian_store_failed", op: "accept_notify" }); // the elder is asked for the policy on their next "guardian"
      return null;
    });
    const elderName = view?.elderName ?? t(w.lang, "guardian.elderFallback");
    if (view) {
      const L = view.elderLang;
      const guardian = w.name ?? t(L, "guardian.fallbackName");
      const sent = await this.sendTo(view.elderChannel, view.elderAddressEnc, { text: t(L, "guardian.accepted.elder", { guardian }) + "\n\n" + t(L, "guardian.policy.ask", { guardian }), buttons: this.policyButtons(L) });
      if (!sent.ok) this.log({ event: "elder_notify_failed", status: sent.status, errorCode: sent.errorCode });
    }
    return [{ text: t(w.lang, "guardian.accepted.guardian", { elder: elderName }) }];
  }

  async decline(w: Who, rawCode: string): Promise<Outgoing[]> {
    const code = canonicalInviteCode(rawCode);
    if (!code) return [{ text: t(w.lang, "guardian.invite.invalid") }];
    const hash = hashInviteCode(code, this.cfg.hmacKey);
    try {
      if (!(await this.cfg.store.peekInvite(hash, this.now())).ok) return [{ text: t(w.lang, "guardian.invite.invalid") }];
      const guardianId = await this.cfg.store.ensureUser({ channel: w.channel, key: w.key, addressEnc: this.sealed(w), name: w.name, lang: w.storeLang, now: this.now() });
      const r = await this.cfg.store.declineInvite(hash, guardianId, this.now());
      if (r.ok) {
        this.log({ event: "invite_declined" });
        const view = await this.cfg.store.circleForElder(r.elderId);
        if (view) await this.sendTo(view.elderChannel, view.elderAddressEnc, { text: t(view.elderLang, "guardian.declined.elder") });
      }
    } catch {
      this.log({ event: "guardian_store_failed", op: "decline" });
      return [{ text: t(w.lang, "chat.error") }];
    }
    return [{ text: t(w.lang, "guardian.declined.guardian") }];
  }

  policyButtons(lang: Language) {
    return [
      { id: BTN.policy("ALWAYS_HIGH"), title: t(lang, "btn.policy.ALWAYS_HIGH") },
      { id: BTN.policy("ASK_ME_FIRST"), title: t(lang, "btn.policy.ASK_ME_FIRST") },
      { id: BTN.policy("ONLY_EMERGENCY"), title: t(lang, "btn.policy.ONLY_EMERGENCY") },
    ];
  }

  private settingsButtons(lang: Language, c: { emergencyOverride: boolean; shareRawContent: boolean; hasPhone: boolean }) {
    return [
      { id: BTN.sharePhone, title: t(lang, c.hasPhone ? "btn.phoneShared" : "btn.sharePhone") },
      c.emergencyOverride ? { id: BTN.overrideOff, title: t(lang, "btn.overrideOff") } : { id: BTN.overrideOn, title: t(lang, "btn.overrideOn") },
      c.shareRawContent ? { id: BTN.rawOff, title: t(lang, "btn.rawOff") } : { id: BTN.rawOn, title: t(lang, "btn.rawOn") },
    ];
  }

  private settingsText(lang: Language, c: Circle, guardian: string): string {
    const lines = [t(lang, `guardian.policy.set.${c.policy}`, { guardian })];
    lines.push("", t(lang, c.emergencyOverride ? "guardian.override.on" : "guardian.override.off", { guardian }));
    lines.push(t(lang, c.shareRawContent ? "guardian.raw.on" : "guardian.raw.off", { guardian }));
    lines.push(t(lang, c.callbackPhoneEnc ? "guardian.phone.on" : "guardian.phone.off", { guardian }));
    return lines.join("\n");
  }

  /** Step 4 (elder): policy, with the override defaulting ON. Stores consent_at + the text version. */
  async setPolicy(w: Who, policy: AlertPolicy | "override_on" | "override_off" | "raw_on" | "raw_off"): Promise<Outgoing[]> {
    const view = await this.circleOf(w);
    if (!view || view.circle.guardians.length === 0) return [{ text: t(w.lang, "guardian.none") }];
    const c = view.circle;
    const next = {
      policy: (["ALWAYS_HIGH", "ASK_ME_FIRST", "ONLY_EMERGENCY"].includes(policy) ? policy : c.policy) as AlertPolicy,
      override: policy === "override_on" ? true : policy === "override_off" ? false : c.emergencyOverride,
      raw: policy === "raw_on" ? true : policy === "raw_off" ? false : c.shareRawContent,
    };
    try {
      await this.cfg.store.setPolicy(view.elderId, next.policy, next.override, next.raw, CONSENT_VERSION, this.now());
    } catch {
      this.log({ event: "guardian_store_failed", op: "policy" });
      return [{ text: t(w.lang, "chat.error") }];
    }
    this.log({ event: "policy_set", policy: next.policy, override: next.override, shareRaw: next.raw, version: CONSENT_VERSION });
    const updated: Circle = { ...c, policy: next.policy, emergencyOverride: next.override, shareRawContent: next.raw, consentAt: this.now() };
    const guardian = this.guardianLabel(view, w.lang);
    return [{ text: this.settingsText(w.lang, updated, guardian), buttons: this.settingsButtons(w.lang, { emergencyOverride: next.override, shareRawContent: next.raw, hasPhone: !!c.callbackPhoneEnc }) }];
  }

  /**
   * "Call Amma" needs the elder's own number, shared with explicit consent (this tap). WhatsApp's
   * webhook may carry it (wa_id); if not (BSUID only, or Telegram), the elder types it. Never guessed.
   */
  async sharePhone(w: Who): Promise<{ out: Outgoing[]; awaitTyped: boolean }> {
    const view = await this.circleOf(w);
    if (!view) return { out: [{ text: t(w.lang, "guardian.none") }], awaitTyped: false };
    const phone = w.channel === "whatsapp" && w.replyTo.kind === "wa_id" ? phoneFromWaId(w.replyTo.value) : null;
    if (!phone) return { out: [{ text: t(w.lang, "guardian.phone.type", { guardian: this.guardianLabel(view, w.lang) }) }], awaitTyped: true };
    return { out: await this.savePhone(w, phone, view), awaitTyped: false };
  }

  async savePhone(w: Who, typedOrE164: string, known?: CircleView): Promise<Outgoing[]> {
    const phone = normalisePhone(typedOrE164);
    if (!phone) return [{ text: t(w.lang, "guardian.phone.invalid") }];
    const view = known ?? (await this.circleOf(w));
    if (!view) return [{ text: t(w.lang, "guardian.none") }];
    try {
      await this.cfg.store.setCallbackPhone(view.elderId, sealPhone(phone, this.cfg.addressKey));
    } catch {
      this.log({ event: "guardian_store_failed", op: "phone" });
      return [{ text: t(w.lang, "chat.error") }];
    }
    this.log({ event: "callback_phone_shared", channel: w.channel });
    return [{ text: t(w.lang, "guardian.phone.saved", { guardian: this.guardianLabel(view, w.lang) }) }];
  }

  /** "guardian" command: status for an elder with a circle, otherwise start an invite. */
  async menu(w: Who): Promise<Outgoing[]> {
    const view = await this.circleOf(w);
    if (!view || view.circle.guardians.length === 0) return this.startInvite(w);
    const c = view.circle;
    const names = c.guardians.map((g) => g.name ?? t(w.lang, "guardian.fallbackName")).join(", ");
    if (c.consentAt === null) return [{ text: t(w.lang, "guardian.menu.noConsent", { names }) + "\n\n" + t(w.lang, "guardian.policy.ask", { guardian: this.guardianLabel(view, w.lang) }), buttons: this.policyButtons(w.lang) }];
    return [
      { text: t(w.lang, "guardian.menu.status", { names }) + "\n\n" + this.settingsText(w.lang, c, this.guardianLabel(view, w.lang)), buttons: this.settingsButtons(w.lang, { emergencyOverride: c.emergencyOverride, shareRawContent: c.shareRawContent, hasPhone: !!c.callbackPhoneEnc }) },
      { text: t(w.lang, "guardian.menu.more"), buttons: this.policyButtons(w.lang) },
    ];
  }

  /** "stop alerts" (§11): an elder withdraws consent; a guardian leaves. Everyone affected is told. */
  async stopAlerts(w: Who): Promise<Outgoing[]> {
    let r;
    try {
      const id = await this.cfg.store.findUser(w.channel, w.key);
      if (!id) return [{ text: t(w.lang, "guardian.stop.nothing") }];
      r = await this.cfg.store.stopAlerts(id, this.now());
    } catch {
      this.log({ event: "guardian_store_failed", op: "stop" });
      return [{ text: t(w.lang, "chat.error") }];
    }
    for (const g of r.notifyGuardians) {
      const sent = await this.sendTo(g.channel, g.addressEnc, { text: t(g.lang, "guardian.stop.toGuardian") });
      if (!sent.ok) this.log({ event: "guardian_notify_failed", op: "stop", status: sent.status, errorCode: sent.errorCode });
    }
    for (const e of r.notifyElders) {
      const sent = await this.sendTo(e.channel, e.addressEnc, { text: t(e.lang, "guardian.stop.toElder") });
      if (!sent.ok) this.log({ event: "elder_notify_failed", op: "stop", status: sent.status, errorCode: sent.errorCode });
    }
    this.log({ event: "alerts_stopped", asElder: r.wasElder, guardiansTold: r.notifyGuardians.length, eldersTold: r.notifyElders.length });
    if (!r.wasElder && r.notifyElders.length === 0) return [{ text: t(w.lang, "guardian.stop.nothing") }];
    return [{ text: t(w.lang, r.wasElder ? "guardian.stop.elder" : "guardian.stop.guardian") }];
  }

  /** "delete my data": the users row and everything that cascades from it. */
  async deleteUser(channel: ChannelId, key: string): Promise<void> {
    await this.cfg.store.deleteUser(channel, key);
  }

  // ───────────── Alerts (§7.2) ─────────────

  /**
   * Send an alert for a check (or "I already paid") to the guardians the decision names.
   * receivedAt = when the elder's message reached us: latency_ms = sent − received (§7.2 metric).
   * Returns how many guardians got it; 0 means the elder must be told we couldn't reach anyone.
   */
  async raise(view: CircleView, d: Extract<Decision, { action: "alert" }>, source: { seed: AlertSeed } | { paid: { at: number; details: string[]; lang?: Language; caseId?: string } }, told: string, receivedAt: number): Promise<number> {
    const c = view.circle;
    const incidentId = randomUUID();
    const caseId = "seed" in source ? source.seed.caseId : source.paid.caseId;
    const send = (g: GuardianRef) => {
      // The elder's language is the language of what they sent (users.lang can lag behind it).
      const content = "seed" in source ? contentFromSeed(source.seed, d.level, g.lang, c.elderName, source.seed.language, told) : paidContent(g.lang, c.elderName, source.paid.lang ?? c.elderLang, source.paid.at, told, source.paid.details);
      return this.deliverAlert(view, g, content, { incidentId, level: d.level, attempt: 1, receivedAt, caseId });
    };
    if (d.scope === "all") return (await Promise.all(c.guardians.map(send))).filter(Boolean).length;
    // Primary first; if they can't be reached, the next guardian right away (not 10 minutes later).
    for (const g of c.guardians) {
      if (await send(g)) return 1;
      this.log({ event: "alert_fallthrough", priority: g.priority });
    }
    return 0;
  }

  /** One guardian, one attempt: choose free-form or template, send, record. Never throws. */
  private async deliverAlert(view: CircleView, g: GuardianRef, content: AlertContent, o: { incidentId: string; level: AlertLevel; attempt: number; receivedAt: number | null; caseId?: string }): Promise<boolean> {
    const id = randomUUID();
    const to = openAddress(g.addressEnc, this.cfg.addressKey);
    const phone = openPhone(view.circle.callbackPhoneEnc, this.cfg.addressKey);
    const messenger = this.cfg.messengers[g.channel];
    let result: SendResult = { ok: false, status: 0 };
    let mode: "freeform" | "template" | null = null;
    if (to && messenger) {
      const sent = await this.sendAlertMessage(messenger, to, g, content, phone, id).catch((): { r: SendResult; mode: null } => ({ r: { ok: false, status: 0 }, mode: null }));
      result = sent.r;
      mode = sent.mode;
    }
    const sentAt = result.ok ? this.now() : null;
    const latencyMs = sentAt !== null && o.receivedAt !== null ? sentAt - o.receivedAt : null;
    try {
      await this.cfg.store.insertAlert({ id, incidentId: o.incidentId, circleId: view.circle.circleId, guardianId: g.userId, level: o.level, attempt: o.attempt, channel: g.channel, mode, providerMessageId: result.messageId, errorCode: result.ok ? undefined : (result.errorCode ?? result.status), sentAt, latencyMs, content: content as unknown as Record<string, unknown>, caseId: o.caseId });
    } catch {
      this.log({ event: "guardian_store_failed", op: "insert_alert" }); // the alert itself may have gone out
    }
    if (result.ok) this.log({ event: "alert_sent", channel: g.channel, mode, level: o.level, attempt: o.attempt, priority: g.priority, latency_ms: latencyMs });
    else this.log({ event: "alert_failed", channel: g.channel, mode, level: o.level, attempt: o.attempt, status: result.status, errorCode: result.errorCode, reason: !to ? "no_address" : !messenger ? "no_channel" : "send" });
    return result.ok;
  }

  private windowOpen(g: GuardianRef): boolean {
    return g.lastInboundAt !== null && this.now() - g.lastInboundAt < WINDOW_MS - WINDOW_MARGIN_MS;
  }

  private async sendAlertMessage(m: Messenger, to: Address, g: GuardianRef, c: AlertContent, phone: string | null, alertId: string): Promise<{ r: SendResult; mode: "freeform" | "template" }> {
    const buttons = [
      { id: BTN.handle(alertId), title: t(c.lang, "btn.handle") },
      { id: BTN.details(alertId), title: t(c.lang, "btn.details") },
    ];
    const tpl = this.cfg.template;
    const useTemplate = g.channel === "whatsapp" && !this.windowOpen(g) && !!tpl && !!m.sendTemplate;
    if (!useTemplate) {
      const compact = renderAlert(c, { callbackPhone: phone, compact: true });
      let r: SendResult;
      if ([...compact].length <= 1024) r = await m.send(to.to, { text: compact, buttons });
      else {
        // Too long for an interactive body: the full text, then the buttons.
        r = await m.send(to.to, { text: renderAlert(c, { callbackPhone: phone }) });
        if (r.ok) {
          // The guardian has the alert now; a failed buttons message is logged, not treated as unreachable.
          const b = await m.send(to.to, { text: t(c.lang, "guardian.actPrompt"), buttons }).catch((): SendResult => ({ ok: false, status: 0 }));
          if (!b.ok) this.log({ event: "alert_buttons_failed", channel: g.channel, status: b.status, errorCode: b.errorCode });
        }
      }
      // The window closed between our clock and Meta's: retry once as the template.
      if (!r.ok && r.errorCode === ERR_WINDOW_CLOSED && tpl && m.sendTemplate) {
        this.log({ event: "alert_window_closed", channel: g.channel });
        return { r: await m.sendTemplate(to.to, { name: tpl.name, languageCode: tpl.languageCodes[c.lang], bodyParams: templateParams(c, phone) }), mode: "template" };
      }
      if (!r.ok && g.channel === "whatsapp" && !tpl && !this.windowOpen(g)) this.log({ event: "alert_no_template" });
      return { r, mode: "freeform" };
    }
    return { r: await m.sendTemplate!(to.to, { name: tpl!.name, languageCode: tpl!.languageCodes[c.lang], bodyParams: templateParams(c, phone) }), mode: "template" };
  }

  private async sendTo(channel: ChannelId, addressEnc: string | null, out: Outgoing): Promise<SendResult> {
    const to = openAddress(addressEnc, this.cfg.addressKey);
    const m = this.cfg.messengers[channel];
    if (!to || !m) return { ok: false, status: 0 };
    return m.send(to.to, out).catch(() => ({ ok: false, status: 0 }));
  }

  /** Tell the elder we could not reach anyone, so they don't rely on an alert that never arrived. */
  async elderCouldNotReach(w: Who, view: CircleView): Promise<void> {
    const r = await this.cfg.messengers[w.channel]?.send(w.replyTo, { text: t(w.lang, "guardian.unreachable", { guardian: this.guardianLabel(view, w.lang) }) }).catch(() => null);
    if (!r?.ok) this.log({ event: "elder_notify_failed", status: r?.status ?? 0 });
  }

  /** [I'll handle it] / [See details] from a free-form alert (button id carries the alert id). */
  async onAlertButton(w: Who, action: "handling" | "details", alertId: string): Promise<Outgoing[]> {
    if (!UUID.test(alertId)) return [{ text: t(w.lang, "guardian.alertGone") }];
    let guardianId: string | null;
    let r;
    try {
      guardianId = await this.cfg.store.findUser(w.channel, w.key);
      if (!guardianId) return [{ text: t(w.lang, "guardian.alertGone") }];
      r = await this.cfg.store.actOnAlert(alertId, guardianId, action, this.now());
    } catch {
      this.log({ event: "guardian_store_failed", op: "act" });
      return [{ text: t(w.lang, "chat.error") }];
    }
    if (!r.ok) return [{ text: t(w.lang, "guardian.alertGone") }]; // not this guardian's alert, or deleted
    const content = asContent(r.content);
    if (action === "details") {
      this.log({ event: "alert_details", level: r.level });
      if (!content) return [{ text: t(w.lang, "guardian.alertGone") }];
      return [{ text: renderAlert(content, { callbackPhone: openPhone(r.elderPhoneEnc, this.cfg.addressKey) }).slice(0, 4000), buttons: [{ id: BTN.handle(alertId), title: t(w.lang, "btn.handle") }] }];
    }
    this.log({ event: "alert_acted", level: r.level, first: r.first, ms_to_act: r.msSinceSent });
    if (r.first) {
      const guardian = r.guardianName ?? t(r.elder.lang, "guardian.fallbackName");
      const sent = await this.sendTo(r.elder.channel, r.elder.addressEnc, { text: t(r.elder.lang, "guardian.handling.elder", { guardian }) });
      if (!sent.ok) this.log({ event: "elder_notify_failed", status: sent.status, errorCode: sent.errorCode });
    }
    const elder = content ? elderLabel(content) : t(w.lang, "guardian.elderFallback");
    return [{ text: t(w.lang, r.first ? "guardian.handling.guardian" : "guardian.handling.already", { elder }) }];
  }

  /** A quick-reply tap on the template: payload is the label text, context.id the template message id. */
  async onTemplateTap(w: Who, contextId: string, label: string): Promise<Outgoing[] | null> {
    const norm = label.normalize("NFKC").trim().toLowerCase();
    const isLabel = (key: string) => (["en", "hi", "ta"] as Language[]).some((l) => t(l, key).toLowerCase() === norm);
    const action = isLabel("tpl.handle") ? "handling" : isLabel("tpl.details") ? "details" : null;
    if (!action) return null;
    let alertId: string | null;
    try {
      const guardianId = await this.cfg.store.findUser(w.channel, w.key);
      alertId = guardianId ? await this.cfg.store.alertByProviderMessage(contextId.slice(0, 256), guardianId) : null;
    } catch {
      this.log({ event: "guardian_store_failed", op: "template_tap" });
      return [{ text: t(w.lang, "chat.error") }];
    }
    if (!alertId) return [{ text: t(w.lang, "guardian.alertGone") }];
    return this.onAlertButton(w, action, alertId);
  }

  /** WhatsApp statuses webhook → delivered_at. Content-free log with time-to-delivery. */
  async onStatus(s: { id: string; status: string; at: number; errorCode?: number }): Promise<void> {
    let r = await this.cfg.store.alertStatus(s.id, s.status, s.at, s.errorCode);
    // The alert row is written right after the send returns, so a fast status can beat it: retry once,
    // for fresh statuses only (old or replayed unmatched statuses are ordinary replies, not alerts).
    if (!r.matched && (s.status === "delivered" || s.status === "read" || s.status === "failed") && Math.abs(this.now() - s.at) < 60_000) {
      await new Promise((res) => setTimeout(res, this.cfg.statusRetryMs ?? 1500));
      r = await this.cfg.store.alertStatus(s.id, s.status, s.at, s.errorCode);
    }
    if (!r.matched) return;
    if (s.status === "delivered" || s.status === "read") this.log({ event: "alert_delivered", status: s.status, ms_since_sent: r.msSinceSent });
    else if (s.status === "failed") this.log({ event: "alert_delivery_failed", errorCode: s.errorCode ?? null });
  }

  /**
   * Re-alerts (§7.2): an URGENT alert nobody acted on within realertMs goes again to the guardians
   * already alerted, and to the next guardian if one exists. One extra round per incident.
   */
  async tick(): Promise<{ realerts: number }> {
    const due = await this.cfg.store.claimRealerts(this.now(), this.cfg.realertMs, 20);
    let n = 0;
    for (const inc of due) {
      try {
        n += await this.realert(inc);
      } catch (e) {
        // Claimed but not sent: logged so it is visible; the other claimed incidents still go out.
        this.log({ event: "realert_failed", error: e instanceof Error ? e.name : "unknown" });
      }
    }
    return { realerts: n };
  }

  private async realert(inc: Awaited<ReturnType<GuardianStore["claimRealerts"]>>[number]): Promise<number> {
    let n = 0;
    {
      const content = asContent(inc.content);
      if (!content) return 0;
      const circle = await this.cfg.store.circleForElder(inc.elderId);
      if (!circle || circle.consentAt === null) return 0; // the elder stopped alerts meanwhile
      const view: CircleView = { elderId: inc.elderId, circle, primaryName: circle.guardians[0]?.name ?? null };
      const already = new Set(inc.alerted);
      const next = circle.guardians.find((g) => !already.has(g.userId));
      const targets = [...circle.guardians.filter((g) => already.has(g.userId)), ...(next ? [next] : [])];
      for (const g of targets) {
        // Stored content was rendered in the first guardian's language; each guardian gets their own (G4).
        let own = content;
        try {
          own = inLanguage(content, g.lang);
        } catch (e) {
          // A malformed stored seed: resend as rendered rather than lose this guardian's re-alert.
          this.log({ event: "realert_relabel_failed", error: e instanceof Error ? e.name : "unknown" });
        }
        const fresh = already.has(g.userId) ? { ...own, reminder: true } : own;
        if (await this.deliverAlert(view, g, fresh, { incidentId: inc.incidentId, level: inc.level, attempt: 2, receivedAt: null })) n++;
      }
      this.log({ event: "realert", guardians: targets.length, second_guardian: !!next, ms_since_first: this.now() - inc.firstSentAt });
    }
    return n;
  }
}
