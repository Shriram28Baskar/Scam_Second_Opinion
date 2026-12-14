// Guardian-loop persistence (spec §7, §8; migration 0004_guardian.sql). Two implementations with
// the same contract (tests/guardian-store.test.ts runs against both):
//   * RpcGuardianStore: every call is one SQL function from 0004, through an `rpc(name, args)`
//     function. Production passes supabase-js `.rpc`; the DB tests pass PGlite, so the SQL that is
//     tested is the SQL that runs.
//   * MemoryGuardianStore: dev and fast unit/system tests; mirrors the SQL semantics.
// Addresses and phone numbers are ciphertext here (lib/guardian/crypto.ts); this layer never sees
// plaintext. Errors throw GuardianStoreError, and the caller decides (an alert failure is logged and
// the elder is told; it never blocks the elder's reply).
// Plain fields only (no constructor parameter properties): scripts run under Node type stripping.

import { randomUUID } from "node:crypto";
import type { ChannelId } from "../channels/types";
import type { Language } from "../pipeline/types";

export type AlertPolicy = "ALWAYS_HIGH" | "ASK_ME_FIRST" | "ONLY_EMERGENCY";
export type AlertLevel = "URGENT" | "HIGH" | "INFO";
export const ALERT_POLICIES: AlertPolicy[] = ["ALWAYS_HIGH", "ASK_ME_FIRST", "ONLY_EMERGENCY"];

export interface GuardianRef {
  userId: string;
  channel: ChannelId;
  addressEnc: string | null;
  name: string | null;
  lang: Language;
  lastInboundAt: number | null;
  priority: number;
}

export interface Circle {
  circleId: string;
  policy: AlertPolicy;
  emergencyOverride: boolean;
  shareRawContent: boolean;
  consentAt: number | null;
  consentVersion: string | null;
  elderName: string | null;
  elderLang: Language;
  elderChannel: ChannelId;
  elderAddressEnc: string | null;
  callbackPhoneEnc: string | null;
  guardians: GuardianRef[];
}

export interface ContactRef {
  channel: ChannelId;
  addressEnc: string | null;
  lang: Language;
}

export interface UserUpsert {
  channel: ChannelId;
  key: string;
  addressEnc: string;
  name?: string;
  lang?: Language;
  now: number;
}

export interface NewAlert {
  /** Client-generated (randomUUID) so button ids can name the alert before the row exists. */
  id: string;
  incidentId: string;
  circleId: string;
  guardianId: string;
  level: AlertLevel;
  attempt: number;
  channel: ChannelId;
  mode: "freeform" | "template" | null;
  providerMessageId?: string;
  errorCode?: number;
  sentAt: number | null;
  latencyMs: number | null;
  content: Record<string, unknown>;
  /** G2: the stored case; when absent the row inherits its incident's case (re-alerts). */
  caseId?: string;
}

export type AcceptResult = { ok: true; circleId: string; elderId: string; priority: number } | { ok: false; reason: "invalid" | "self" | "already" | "circle_full" };

export interface ActResult {
  ok: true;
  first: boolean;
  content: Record<string, unknown>;
  level: AlertLevel;
  msSinceSent: number | null;
  elder: ContactRef;
  /** The elder's callback number (ciphertext), resolved now so a later removal is honoured. */
  elderPhoneEnc: string | null;
  guardianName: string | null;
}

export interface DueRealert {
  incidentId: string;
  circleId: string;
  elderId: string;
  level: AlertLevel;
  content: Record<string, unknown>;
  firstSentAt: number;
  alerted: string[];
}

export interface GuardianStore {
  ensureUser(u: UserUpsert): Promise<string>;
  /** Updates an existing user only (window clock, address). Plain checkers never get a row. */
  touchUser(u: UserUpsert): Promise<string | null>;
  findUser(channel: ChannelId, key: string): Promise<string | null>;
  createInvite(elderId: string, codeHash: string, now: number, expiresAt: number, maxGuardians: number): Promise<{ ok: true; circleId: string } | { ok: false; reason: "circle_full" }>;
  peekInvite(codeHash: string, now: number): Promise<{ ok: true; elderName: string | null; elderLang: Language; elderId: string } | { ok: false }>;
  acceptInvite(codeHash: string, guardianId: string, now: number, maxGuardians: number): Promise<AcceptResult>;
  declineInvite(codeHash: string, guardianId: string, now: number): Promise<{ ok: true; elderId: string } | { ok: false }>;
  circleForElder(elderId: string): Promise<Circle | null>;
  setPolicy(elderId: string, policy: AlertPolicy, override: boolean, shareRaw: boolean, version: string, now: number): Promise<boolean>;
  setCallbackPhone(elderId: string, phoneEnc: string | null): Promise<boolean>;
  stopAlerts(userId: string, now: number): Promise<{ wasElder: boolean; notifyGuardians: ContactRef[]; notifyElders: ContactRef[] }>;
  insertAlert(a: NewAlert): Promise<string>;
  alertStatus(providerMessageId: string, status: string, at: number, errorCode?: number): Promise<{ matched: false } | { matched: true; alertId: string; msSinceSent: number | null }>;
  actOnAlert(alertId: string, guardianId: string, action: "handling" | "details", now: number): Promise<ActResult | { ok: false }>;
  alertByProviderMessage(providerMessageId: string, guardianId: string): Promise<string | null>;
  claimRealerts(now: number, afterMs: number, limit: number): Promise<DueRealert[]>;
  deleteUser(channel: ChannelId, key: string): Promise<boolean>;
}

export class GuardianStoreError extends Error {
  readonly op: string;
  constructor(op: string) {
    super(`guardian store: ${op} failed`);
    this.op = op;
  }
}

// ───────────────────────── RPC (Supabase / PGlite) ─────────────────────────

export type RpcFn = (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;

const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());
const ms = (v: unknown): number | null => (typeof v === "string" || v instanceof Date ? new Date(v as string).getTime() : null);
const lang = (v: unknown): Language => (v === "hi" || v === "ta" ? v : "en");
const chan = (v: unknown): ChannelId => (v === "telegram" ? "telegram" : "whatsapp");
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function circleFrom(raw: unknown): Circle | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.circle_id !== "string") return null;
  const guardians = Array.isArray(r.guardians) ? r.guardians : [];
  return {
    circleId: r.circle_id,
    policy: (["ALWAYS_HIGH", "ASK_ME_FIRST", "ONLY_EMERGENCY"].includes(r.alert_policy as string) ? r.alert_policy : "ALWAYS_HIGH") as AlertPolicy,
    emergencyOverride: r.emergency_override !== false,
    shareRawContent: r.share_raw_content === true,
    consentAt: ms(r.consent_at),
    consentVersion: str(r.consent_version),
    elderName: str(r.elder_name),
    elderLang: lang(r.elder_lang),
    elderChannel: chan(r.elder_channel),
    elderAddressEnc: str(r.elder_address_enc),
    callbackPhoneEnc: str(r.callback_phone_enc),
    guardians: guardians.map((g) => {
      const x = obj(g);
      return { userId: String(x.user_id), channel: chan(x.channel), addressEnc: str(x.address_enc), name: str(x.name), lang: lang(x.lang), lastInboundAt: ms(x.last_inbound_at), priority: Number(x.priority ?? 1) };
    }),
  };
}

const contacts = (v: unknown): ContactRef[] => (Array.isArray(v) ? v.map((c) => ({ channel: chan(obj(c).channel), addressEnc: str(obj(c).address_enc), lang: lang(obj(c).lang) })) : []);

export class RpcGuardianStore implements GuardianStore {
  private readonly rpc: RpcFn;
  constructor(rpc: RpcFn) {
    this.rpc = rpc;
  }

  private async call(fn: string, args: Record<string, unknown>): Promise<unknown> {
    let res: { data: unknown; error: unknown };
    try {
      res = await this.rpc(fn, args);
    } catch {
      throw new GuardianStoreError(fn);
    }
    if (res.error) throw new GuardianStoreError(fn);
    return res.data;
  }

  async ensureUser(u: UserUpsert) {
    const id = await this.call("g_ensure_user", { p_channel: u.channel, p_key: u.key, p_address_enc: u.addressEnc, p_name: u.name ?? null, p_lang: u.lang ?? null, p_now: iso(u.now) });
    if (typeof id !== "string") throw new GuardianStoreError("g_ensure_user");
    return id;
  }
  async touchUser(u: UserUpsert) {
    return str(await this.call("g_touch_user", { p_channel: u.channel, p_key: u.key, p_address_enc: u.addressEnc, p_name: u.name ?? null, p_lang: u.lang ?? null, p_now: iso(u.now) }));
  }
  async findUser(channel: ChannelId, key: string) {
    return str(await this.call("g_find_user", { p_channel: channel, p_key: key }));
  }
  async createInvite(elderId: string, codeHash: string, now: number, expiresAt: number, maxGuardians: number) {
    const r = obj(await this.call("g_create_invite", { p_elder: elderId, p_code_hash: codeHash, p_now: iso(now), p_expires: iso(expiresAt), p_max_guardians: maxGuardians }));
    return r.ok === true ? { ok: true as const, circleId: String(r.circle_id) } : { ok: false as const, reason: "circle_full" as const };
  }
  async peekInvite(codeHash: string, now: number) {
    const r = obj(await this.call("g_peek_invite", { p_code_hash: codeHash, p_now: iso(now) }));
    return r.ok === true ? { ok: true as const, elderName: str(r.elder_name), elderLang: lang(r.elder_lang), elderId: String(r.elder_id) } : { ok: false as const };
  }
  async acceptInvite(codeHash: string, guardianId: string, now: number, maxGuardians: number): Promise<AcceptResult> {
    const r = obj(await this.call("g_accept_invite", { p_code_hash: codeHash, p_guardian: guardianId, p_now: iso(now), p_max_guardians: maxGuardians }));
    if (r.ok === true) return { ok: true, circleId: String(r.circle_id), elderId: String(r.elder_id), priority: Number(r.priority) };
    const reason = ["self", "already", "circle_full"].includes(r.reason as string) ? (r.reason as "self" | "already" | "circle_full") : "invalid";
    return { ok: false, reason };
  }
  async declineInvite(codeHash: string, guardianId: string, now: number) {
    const r = obj(await this.call("g_decline_invite", { p_code_hash: codeHash, p_guardian: guardianId, p_now: iso(now) }));
    return r.ok === true ? { ok: true as const, elderId: String(r.elder_id) } : { ok: false as const };
  }
  async circleForElder(elderId: string) {
    return circleFrom(await this.call("g_circle_for_elder", { p_elder: elderId }));
  }
  async setPolicy(elderId: string, policy: AlertPolicy, override: boolean, shareRaw: boolean, version: string, now: number) {
    return (await this.call("g_set_policy", { p_elder: elderId, p_policy: policy, p_override: override, p_share_raw: shareRaw, p_version: version, p_now: iso(now) })) === true;
  }
  async setCallbackPhone(elderId: string, phoneEnc: string | null) {
    return (await this.call("g_set_callback_phone", { p_elder: elderId, p_phone_enc: phoneEnc })) === true;
  }
  async stopAlerts(userId: string, now: number) {
    const r = obj(await this.call("g_stop_alerts", { p_user: userId, p_now: iso(now) }));
    return { wasElder: r.was_elder === true, notifyGuardians: contacts(r.notify_guardians), notifyElders: contacts(r.notify_elders) };
  }
  async insertAlert(a: NewAlert) {
    const id = await this.call("g_insert_alert", {
      p_id: a.id,
      p_incident: a.incidentId,
      p_circle: a.circleId,
      p_guardian: a.guardianId,
      p_level: a.level,
      p_attempt: a.attempt,
      p_channel: a.channel,
      p_mode: a.mode,
      p_provider_message_id: a.providerMessageId ?? null,
      p_error_code: a.errorCode ?? null,
      p_sent_at: iso(a.sentAt),
      p_latency_ms: a.latencyMs,
      p_content: a.content,
      // Only with a case: 0004's g_insert_alert has no p_case, so alerts still store before 0005 is applied.
      ...(a.caseId ? { p_case: a.caseId } : {}),
    });
    if (typeof id !== "string") throw new GuardianStoreError("g_insert_alert");
    return id;
  }
  async alertStatus(providerMessageId: string, status: string, at: number, errorCode?: number) {
    const r = obj(await this.call("g_alert_status", { p_provider_message_id: providerMessageId, p_status: status, p_at: iso(at), p_error_code: errorCode ?? null }));
    return r.matched === true ? { matched: true as const, alertId: String(r.alert_id), msSinceSent: r.ms_since_sent === null || r.ms_since_sent === undefined ? null : Number(r.ms_since_sent) } : { matched: false as const };
  }
  async actOnAlert(alertId: string, guardianId: string, action: "handling" | "details", now: number): Promise<ActResult | { ok: false }> {
    const r = obj(await this.call("g_act_alert", { p_alert: alertId, p_guardian: guardianId, p_action: action, p_now: iso(now) }));
    if (r.ok !== true) return { ok: false };
    return {
      ok: true,
      first: r.first === true,
      content: obj(r.content),
      level: (r.level as AlertLevel) ?? "HIGH",
      msSinceSent: r.ms_since_sent === null || r.ms_since_sent === undefined ? null : Number(r.ms_since_sent),
      elder: { channel: chan(r.elder_channel), addressEnc: str(r.elder_address_enc), lang: lang(r.elder_lang) },
      elderPhoneEnc: str(r.elder_phone_enc),
      guardianName: str(r.guardian_name),
    };
  }
  async alertByProviderMessage(providerMessageId: string, guardianId: string) {
    return str(await this.call("g_alert_by_provider_message", { p_provider_message_id: providerMessageId, p_guardian: guardianId }));
  }
  async claimRealerts(now: number, afterMs: number, limit: number) {
    const rows = await this.call("g_claim_realerts", { p_now: iso(now), p_after: `${Math.round(afterMs / 1000)} seconds`, p_limit: limit });
    return (Array.isArray(rows) ? rows : []).map((x) => {
      const r = obj(x);
      return { incidentId: String(r.incident_id), circleId: String(r.circle_id), elderId: String(r.elder_id), level: r.level as AlertLevel, content: obj(r.content), firstSentAt: ms(r.first_sent_at) ?? now, alerted: Array.isArray(r.alerted) ? r.alerted.map(String) : [] };
    });
  }
  async deleteUser(channel: ChannelId, key: string) {
    return (await this.call("g_delete_user", { p_channel: channel, p_key: key })) === true;
  }
}

// ───────────────────────── Memory ─────────────────────────

interface MUser { id: string; channel: ChannelId; key: string; addressEnc: string | null; name: string | null; lang: Language; lastInboundAt: number | null; callbackPhoneEnc: string | null }
interface MCircle { id: string; elderId: string; policy: AlertPolicy; override: boolean; shareRaw: boolean; consentAt: number | null; consentVersion: string | null; revokedAt: number | null }
interface MMember { circleId: string; userId: string; status: "active" | "revoked"; priority: number; acceptedAt: number }
interface MInvite { codeHash: string; circleId: string; status: "open" | "accepted" | "declined" | "superseded"; createdAt: number; expiresAt: number }
interface MAlert extends NewAlert { id: string; deliveredAt: number | null; actedAt: number | null; action: string | null; realertClaimedAt: number | null }

export class MemoryGuardianStore implements GuardianStore {
  readonly users = new Map<string, MUser>();
  readonly circles = new Map<string, MCircle>();
  readonly members: MMember[] = [];
  readonly invites = new Map<string, MInvite>();
  readonly alerts: MAlert[] = [];
  /** Test hook: make every call fail (store outage). */
  failing = false;

  private guard(op: string) {
    if (this.failing) throw new GuardianStoreError(op);
  }
  private byKey(channel: ChannelId, key: string) {
    return [...this.users.values()].find((u) => u.channel === channel && u.key === key);
  }
  private circleOf(elderId: string) {
    return [...this.circles.values()].find((c) => c.elderId === elderId);
  }
  private isActiveMember(circleId: string, userId: string): boolean {
    return this.members.some((m) => m.circleId === circleId && m.userId === userId && m.status === "active");
  }
  private contact(userId: string): ContactRef {
    const u = this.users.get(userId);
    return { channel: u?.channel ?? "whatsapp", addressEnc: u?.addressEnc ?? null, lang: u?.lang ?? "en" };
  }

  async ensureUser(u: UserUpsert) {
    this.guard("g_ensure_user");
    const existing = this.byKey(u.channel, u.key);
    if (existing) {
      existing.addressEnc = u.addressEnc;
      if (u.name) existing.name = u.name;
      if (u.lang) existing.lang = u.lang;
      existing.lastInboundAt = Math.max(existing.lastInboundAt ?? 0, u.now);
      return existing.id;
    }
    const id = randomUUID();
    this.users.set(id, { id, channel: u.channel, key: u.key, addressEnc: u.addressEnc, name: u.name || null, lang: u.lang ?? "en", lastInboundAt: u.now, callbackPhoneEnc: null });
    return id;
  }
  async touchUser(u: UserUpsert) {
    this.guard("g_touch_user");
    const existing = this.byKey(u.channel, u.key);
    // Circle participants only (0005): plain checkers' address, name and last-seen are never collected.
    const participant = existing && ([...this.circles.values()].some((c) => c.elderId === existing.id) || this.members.some((m) => m.userId === existing.id));
    if (!existing || !participant) return null;
    existing.addressEnc = u.addressEnc;
    if (u.name) existing.name = u.name;
    if (u.lang) existing.lang = u.lang;
    existing.lastInboundAt = Math.max(existing.lastInboundAt ?? 0, u.now);
    return existing.id;
  }
  async findUser(channel: ChannelId, key: string) {
    this.guard("g_find_user");
    return this.byKey(channel, key)?.id ?? null;
  }
  async createInvite(elderId: string, codeHash: string, now: number, expiresAt: number, maxGuardians: number) {
    this.guard("g_create_invite");
    let c = this.circleOf(elderId);
    if (!c) {
      c = { id: randomUUID(), elderId, policy: "ALWAYS_HIGH", override: true, shareRaw: false, consentAt: null, consentVersion: null, revokedAt: null };
      this.circles.set(c.id, c);
    }
    const circleId = c.id;
    if (this.members.filter((m) => m.circleId === circleId && m.status === "active").length >= maxGuardians) return { ok: false as const, reason: "circle_full" as const };
    for (const i of this.invites.values()) if (i.circleId === circleId && i.status === "open") i.status = "superseded";
    this.invites.set(codeHash, { codeHash, circleId, status: "open", createdAt: now, expiresAt });
    return { ok: true as const, circleId };
  }
  async peekInvite(codeHash: string, now: number) {
    this.guard("g_peek_invite");
    const i = this.invites.get(codeHash);
    if (!i || i.status !== "open" || i.expiresAt <= now) return { ok: false as const };
    const c = this.circles.get(i.circleId) as MCircle;
    const e = this.users.get(c.elderId) as MUser;
    return { ok: true as const, elderName: e.name, elderLang: e.lang, elderId: e.id };
  }
  async acceptInvite(codeHash: string, guardianId: string, now: number, maxGuardians: number): Promise<AcceptResult> {
    this.guard("g_accept_invite");
    const i = this.invites.get(codeHash);
    if (!i || i.status !== "open" || i.expiresAt <= now) return { ok: false, reason: "invalid" };
    const c = this.circles.get(i.circleId) as MCircle;
    if (c.elderId === guardianId) return { ok: false, reason: "self" };
    const prev = this.members.find((m) => m.circleId === c.id && m.userId === guardianId);
    if (prev?.status === "active") return { ok: false, reason: "already" };
    const active = this.members.filter((m) => m.circleId === c.id && m.status === "active");
    if (active.length >= maxGuardians) return { ok: false, reason: "circle_full" };
    const priority = Math.max(0, ...active.map((m) => m.priority)) + 1;
    if (prev) Object.assign(prev, { status: "active", priority, acceptedAt: now });
    else this.members.push({ circleId: c.id, userId: guardianId, status: "active", priority, acceptedAt: now });
    i.status = "accepted";
    return { ok: true, circleId: c.id, elderId: c.elderId, priority };
  }
  async declineInvite(codeHash: string, _guardianId: string, now: number) {
    this.guard("g_decline_invite");
    const i = this.invites.get(codeHash);
    if (!i || i.status !== "open" || i.expiresAt <= now) return { ok: false as const };
    i.status = "declined";
    return { ok: true as const, elderId: (this.circles.get(i.circleId) as MCircle).elderId };
  }
  async circleForElder(elderId: string) {
    this.guard("g_circle_for_elder");
    const c = this.circleOf(elderId);
    const e = this.users.get(elderId);
    if (!c || !e) return null;
    const guardians = this.members
      .filter((m) => m.circleId === c.id && m.status === "active")
      .sort((a, b) => a.priority - b.priority)
      .map((m) => {
        const u = this.users.get(m.userId) as MUser;
        return { userId: u.id, channel: u.channel, addressEnc: u.addressEnc, name: u.name, lang: u.lang, lastInboundAt: u.lastInboundAt, priority: m.priority };
      });
    return { circleId: c.id, policy: c.policy, emergencyOverride: c.override, shareRawContent: c.shareRaw, consentAt: c.consentAt, consentVersion: c.consentVersion, elderName: e.name, elderLang: e.lang, elderChannel: e.channel, elderAddressEnc: e.addressEnc, callbackPhoneEnc: e.callbackPhoneEnc, guardians };
  }
  async setPolicy(elderId: string, policy: AlertPolicy, override: boolean, shareRaw: boolean, version: string, now: number) {
    this.guard("g_set_policy");
    const c = this.circleOf(elderId);
    if (!c) return false;
    Object.assign(c, { policy, override, shareRaw, consentAt: now, consentVersion: version, revokedAt: null });
    return true;
  }
  async setCallbackPhone(elderId: string, phoneEnc: string | null) {
    this.guard("g_set_callback_phone");
    const u = this.users.get(elderId);
    if (!u) return false;
    u.callbackPhoneEnc = phoneEnc;
    return true;
  }
  async stopAlerts(userId: string, now: number) {
    this.guard("g_stop_alerts");
    const c = this.circleOf(userId);
    let notifyGuardians: ContactRef[] = [];
    let wasElder = false;
    if (c && c.consentAt !== null) {
      notifyGuardians = this.members.filter((m) => m.circleId === c.id && m.status === "active").map((m) => this.contact(m.userId));
      c.consentAt = null;
      c.revokedAt = now;
      wasElder = true;
    }
    const notifyElders: ContactRef[] = [];
    for (const m of this.members) {
      if (m.userId === userId && m.status === "active") {
        m.status = "revoked";
        notifyElders.push(this.contact((this.circles.get(m.circleId) as MCircle).elderId));
      }
    }
    return { wasElder, notifyGuardians, notifyElders };
  }
  async insertAlert(a: NewAlert) {
    this.guard("g_insert_alert");
    if (this.alerts.some((x) => x.id === a.id || (a.providerMessageId && x.providerMessageId === a.providerMessageId))) throw new GuardianStoreError("g_insert_alert");
    const id = a.id;
    const caseId = a.caseId ?? this.alerts.find((x) => x.incidentId === a.incidentId && x.caseId)?.caseId;
    this.alerts.push({ ...a, caseId, deliveredAt: null, actedAt: null, action: null, realertClaimedAt: null });
    return id;
  }
  async alertStatus(providerMessageId: string, status: string, at: number, errorCode?: number) {
    this.guard("g_alert_status");
    const a = this.alerts.find((x) => x.providerMessageId === providerMessageId);
    if (!a) return { matched: false as const };
    if (status === "delivered" || status === "read") a.deliveredAt ??= at;
    else if (status === "failed") a.errorCode = errorCode ?? a.errorCode ?? 0;
    return { matched: true as const, alertId: a.id, msSinceSent: a.sentAt === null ? null : at - a.sentAt };
  }
  async actOnAlert(alertId: string, guardianId: string, action: "handling" | "details", now: number): Promise<ActResult | { ok: false }> {
    this.guard("g_act_alert");
    const a = this.alerts.find((x) => x.id === alertId && x.guardianId === guardianId && this.isActiveMember(x.circleId, guardianId));
    if (!a) return { ok: false };
    let first = false;
    if (action === "handling") {
      const incident = this.alerts.filter((x) => x.incidentId === a.incidentId);
      first = !incident.some((x) => x.actedAt !== null);
      for (const x of incident) x.actedAt ??= now;
      a.action = "handling";
    } else a.action ??= "details";
    const c = this.circles.get(a.circleId) as MCircle;
    return { ok: true, first, content: a.content, level: a.level, msSinceSent: a.sentAt === null ? null : now - a.sentAt, elder: this.contact(c.elderId), elderPhoneEnc: c.consentAt !== null ? (this.users.get(c.elderId)?.callbackPhoneEnc ?? null) : null, guardianName: this.users.get(guardianId)?.name ?? null };
  }
  async alertByProviderMessage(providerMessageId: string, guardianId: string) {
    this.guard("g_alert_by_provider_message");
    return this.alerts.find((x) => x.providerMessageId === providerMessageId && x.guardianId === guardianId && this.isActiveMember(x.circleId, guardianId))?.id ?? null;
  }
  async claimRealerts(now: number, afterMs: number, limit: number) {
    this.guard("g_claim_realerts");
    const out: DueRealert[] = [];
    const seen = new Set<string>();
    const due = this.alerts
      .filter((a) => a.level === "URGENT" && a.attempt === 1 && a.realertClaimedAt === null && a.sentAt !== null && a.sentAt <= now - afterMs)
      .sort((a, b) => (a.sentAt as number) - (b.sentAt as number));
    for (const a of due) {
      if (out.length >= limit || seen.has(a.incidentId)) continue;
      const incident = this.alerts.filter((x) => x.incidentId === a.incidentId);
      if (incident.some((x) => x.actedAt !== null || x.realertClaimedAt !== null)) continue;
      seen.add(a.incidentId);
      a.realertClaimedAt = now;
      out.push({ incidentId: a.incidentId, circleId: a.circleId, elderId: (this.circles.get(a.circleId) as MCircle).elderId, level: a.level, content: a.content, firstSentAt: a.sentAt as number, alerted: [...new Set(incident.filter((x) => x.sentAt !== null).map((x) => x.guardianId))] });
    }
    return out;
  }
  async deleteUser(channel: ChannelId, key: string) {
    this.guard("g_delete_user");
    const u = this.byKey(channel, key);
    if (!u) return false;
    this.users.delete(u.id);
    for (const c of [...this.circles.values()]) {
      if (c.elderId !== u.id) continue;
      this.circles.delete(c.id);
      for (const [h, i] of this.invites) if (i.circleId === c.id) this.invites.delete(h);
      for (let k = this.members.length - 1; k >= 0; k--) if (this.members[k].circleId === c.id) this.members.splice(k, 1);
      for (let k = this.alerts.length - 1; k >= 0; k--) if (this.alerts[k].circleId === c.id) this.alerts.splice(k, 1);
    }
    for (let k = this.members.length - 1; k >= 0; k--) if (this.members[k].userId === u.id) this.members.splice(k, 1);
    for (let k = this.alerts.length - 1; k >= 0; k--) if (this.alerts[k].guardianId === u.id) this.alerts.splice(k, 1);
    return true;
  }
}
