// Shared GuardianStore contract (spec §7.1, §7.2, §11). Run against MemoryGuardianStore
// (tests/guardian-store.test.ts) and against the real 0004 SQL functions on PGlite through
// RpcGuardianStore (tests/db/guardian.test.ts), so the two implementations cannot drift.
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { GuardianStore, NewAlert } from "../lib/guardian/store";

const T0 = Date.parse("2026-11-29T08:00:00.000Z");
const MIN = 60_000;
const k = (c: string) => c.repeat(64);
const H = (c: string) => c.repeat(64);

export function guardianStoreContract(name: string, make: () => Promise<GuardianStore>) {
  describe(`GuardianStore contract: ${name}`, () => {
    let s: GuardianStore;
    let elder: string;
    let priya: string;
    let ravi: string;
    beforeEach(async () => {
      s = await make();
      elder = await s.ensureUser({ channel: "whatsapp", key: k("a"), addressEnc: "v1.elder", name: "Amma", lang: "ta", now: T0 });
      priya = await s.ensureUser({ channel: "whatsapp", key: k("b"), addressEnc: "v1.priya", name: "Priya", now: T0 });
      ravi = await s.ensureUser({ channel: "telegram", key: k("c"), addressEnc: "v1.ravi", name: "Ravi", now: T0 });
    });

    const invite = async (code: string, now = T0) => s.createInvite(elder, H(code), now, now + 24 * 60 * MIN, 3);
    const alert = (o: Partial<NewAlert> & { circleId: string; guardianId: string }): NewAlert => ({
      id: randomUUID(),
      incidentId: randomUUID(),
      level: "URGENT",
      attempt: 1,
      channel: "whatsapp",
      mode: "freeform",
      sentAt: T0,
      latencyMs: 1200,
      content: { v: 1, lang: "en" },
      ...o,
    });

    it("users: ensure is idempotent; touch updates only circle participants; find by key", async () => {
      expect(await s.ensureUser({ channel: "whatsapp", key: k("a"), addressEnc: "v1.elder2", now: T0 + MIN })).toBe(elder);
      expect(await s.touchUser({ channel: "whatsapp", key: k("d"), addressEnc: "v1.x", now: T0 })).toBeNull(); // no row at all
      expect(await s.findUser("whatsapp", k("d"))).toBeNull();
      // A row but no circle yet (0005: plain checkers and not-yet-accepted guardians are not refreshed).
      expect(await s.touchUser({ channel: "whatsapp", key: k("b"), addressEnc: "v1.priya2", now: T0 + 5 * MIN })).toBeNull();
      await invite("9");
      expect(await s.acceptInvite(H("9"), priya, T0 + 2 * MIN, 3)).toMatchObject({ ok: true });
      expect(await s.touchUser({ channel: "whatsapp", key: k("b"), addressEnc: "v1.priya2", now: T0 + 5 * MIN })).toBe(priya);
      expect(await s.touchUser({ channel: "whatsapp", key: k("a"), addressEnc: "v1.elder3", now: T0 + 5 * MIN })).toBe(elder); // elder has a circle now
      expect(await s.findUser("telegram", k("c"))).toBe(ravi);
      expect(await s.findUser("whatsapp", k("c"))).toBeNull(); // channel is part of the identity
    });

    it("invite → peek → accept is single-use; guardians come back in priority order", async () => {
      const inv = await invite("1");
      expect(inv.ok).toBe(true);
      expect(await s.peekInvite(H("1"), T0)).toMatchObject({ ok: true, elderName: "Amma", elderLang: "ta", elderId: elder });
      expect(await s.acceptInvite(H("1"), priya, T0 + MIN, 3)).toMatchObject({ ok: true, elderId: elder, priority: 1 });
      expect(await s.acceptInvite(H("1"), ravi, T0 + MIN, 3)).toEqual({ ok: false, reason: "invalid" }); // used
      expect(await s.peekInvite(H("1"), T0 + MIN)).toEqual({ ok: false });
      await invite("2");
      expect(await s.acceptInvite(H("2"), ravi, T0 + 2 * MIN, 3)).toMatchObject({ ok: true, priority: 2 });
      const c = await s.circleForElder(elder);
      expect(c?.guardians.map((g) => [g.name, g.priority, g.channel, g.addressEnc])).toEqual([
        ["Priya", 1, "whatsapp", "v1.priya"],
        ["Ravi", 2, "telegram", "v1.ravi"],
      ]);
      expect(c).toMatchObject({ policy: "ALWAYS_HIGH", emergencyOverride: true, shareRawContent: false, consentAt: null, elderName: "Amma", elderChannel: "whatsapp", elderAddressEnc: "v1.elder" });
    });

    it("refuses expired codes, self-acceptance, repeats and a full circle; a new code supersedes the old", async () => {
      await invite("1");
      expect(await s.acceptInvite(H("1"), priya, T0 + 25 * 60 * MIN, 3)).toEqual({ ok: false, reason: "invalid" }); // expired
      expect(await s.acceptInvite(H("1"), elder, T0, 3)).toEqual({ ok: false, reason: "self" });
      await invite("2");
      expect(await s.peekInvite(H("1"), T0)).toEqual({ ok: false }); // superseded
      expect(await s.acceptInvite(H("2"), priya, T0, 3)).toMatchObject({ ok: true });
      await invite("3");
      expect(await s.acceptInvite(H("3"), priya, T0, 3)).toEqual({ ok: false, reason: "already" });
      expect(await s.acceptInvite(H("3"), ravi, T0, 1)).toEqual({ ok: false, reason: "circle_full" });
      expect(await s.createInvite(elder, H("4"), T0, T0 + MIN, 1)).toEqual({ ok: false, reason: "circle_full" });
      expect(await s.acceptInvite(H("9"), priya, T0, 3)).toEqual({ ok: false, reason: "invalid" }); // unknown
    });

    it("decline is single-use and names the elder", async () => {
      await invite("1");
      expect(await s.declineInvite(H("1"), priya, T0)).toEqual({ ok: true, elderId: elder });
      expect(await s.declineInvite(H("1"), priya, T0)).toEqual({ ok: false });
      expect(await s.acceptInvite(H("1"), priya, T0, 3)).toEqual({ ok: false, reason: "invalid" });
    });

    it("policy + consent; callback phone; stop alerts as elder and as guardian", async () => {
      await invite("1");
      await s.acceptInvite(H("1"), priya, T0, 3);
      expect(await s.setPolicy(elder, "ASK_ME_FIRST", false, true, "guardian-consent-v1", T0 + MIN)).toBe(true);
      expect(await s.setCallbackPhone(elder, "v1.phone")).toBe(true);
      let c = await s.circleForElder(elder);
      expect(c).toMatchObject({ policy: "ASK_ME_FIRST", emergencyOverride: false, shareRawContent: true, consentAt: T0 + MIN, consentVersion: "guardian-consent-v1", callbackPhoneEnc: "v1.phone" });
      const stop = await s.stopAlerts(elder, T0 + 2 * MIN);
      expect(stop.wasElder).toBe(true);
      expect(stop.notifyGuardians).toEqual([{ channel: "whatsapp", addressEnc: "v1.priya", lang: "en" }]);
      c = await s.circleForElder(elder);
      expect(c?.consentAt).toBeNull();
      expect(c?.guardians).toHaveLength(1); // still a guardian, just no alerts
      expect((await s.stopAlerts(elder, T0)).wasElder).toBe(false); // already off: nobody re-notified
      const left = await s.stopAlerts(priya, T0 + 3 * MIN);
      expect(left).toMatchObject({ wasElder: false, notifyGuardians: [], notifyElders: [{ channel: "whatsapp", addressEnc: "v1.elder", lang: "ta" }] });
      expect((await s.circleForElder(elder))?.guardians).toEqual([]);
    });

    it("alerts: status webhook sets delivered_at once (read implies delivered); unknown ids don't match", async () => {
      const { circleId } = (await invite("1")) as { circleId: string };
      await s.acceptInvite(H("1"), priya, T0, 3);
      await s.insertAlert(alert({ circleId, guardianId: priya, providerMessageId: "wamid.A1" }));
      expect(await s.alertStatus("wamid.A1", "sent", T0 + 500)).toMatchObject({ matched: true });
      expect(await s.alertStatus("wamid.A1", "read", T0 + 4000)).toMatchObject({ matched: true, msSinceSent: 4000 });
      expect(await s.alertStatus("wamid.A1", "delivered", T0 + 9000)).toMatchObject({ matched: true, msSinceSent: 9000 });
      expect(await s.alertStatus("wamid.A1", "failed", T0 + 9000, 131047)).toMatchObject({ matched: true });
      expect(await s.alertStatus("wamid.unknown", "delivered", T0)).toEqual({ matched: false });
      expect(await s.alertByProviderMessage("wamid.A1", priya)).not.toBeNull();
      expect(await s.alertByProviderMessage("wamid.A1", ravi)).toBeNull(); // only the recipient
    });

    it("acting: only the alert's own guardian; 'handling' marks the whole incident; first is reported once", async () => {
      const { circleId } = (await invite("1")) as { circleId: string };
      await s.acceptInvite(H("1"), priya, T0, 3);
      await invite("2");
      await s.acceptInvite(H("2"), ravi, T0, 3);
      const incidentId = randomUUID();
      const a1 = alert({ circleId, guardianId: priya, incidentId });
      const a2 = alert({ circleId, guardianId: ravi, incidentId, channel: "telegram" });
      await s.insertAlert(a1);
      await s.insertAlert(a2);
      expect(await s.actOnAlert(a1.id, ravi, "handling", T0 + MIN)).toEqual({ ok: false }); // not Ravi's alert
      expect(await s.actOnAlert(a1.id, priya, "details", T0 + MIN)).toMatchObject({ ok: true, first: false });
      const r = await s.actOnAlert(a1.id, priya, "handling", T0 + 2 * MIN);
      expect(r).toMatchObject({ ok: true, first: true, level: "URGENT", msSinceSent: 2 * MIN, elder: { channel: "whatsapp", addressEnc: "v1.elder", lang: "ta" }, elderPhoneEnc: null, guardianName: "Priya" });
      expect(await s.actOnAlert(a2.id, ravi, "handling", T0 + 3 * MIN)).toMatchObject({ ok: true, first: false }); // incident already handled
    });

    it("a guardian who left loses access to old alerts; withdrawn consent hides the callback number", async () => {
      const { circleId } = (await invite("1")) as { circleId: string };
      await s.acceptInvite(H("1"), priya, T0, 3);
      await s.setPolicy(elder, "ALWAYS_HIGH", true, false, "guardian-consent-v1", T0);
      await s.setCallbackPhone(elder, "v1.phone");
      const a = alert({ circleId, guardianId: priya, providerMessageId: "wamid.R1" });
      await s.insertAlert(a);
      expect(await s.actOnAlert(a.id, priya, "details", T0)).toMatchObject({ ok: true, elderPhoneEnc: "v1.phone" });
      await s.stopAlerts(elder, T0 + MIN); // the elder withdraws consent
      expect(await s.actOnAlert(a.id, priya, "details", T0 + MIN)).toMatchObject({ ok: true, elderPhoneEnc: null });
      await s.stopAlerts(priya, T0 + 2 * MIN); // Priya leaves the circle
      expect(await s.actOnAlert(a.id, priya, "details", T0 + 2 * MIN)).toEqual({ ok: false });
      expect(await s.actOnAlert(a.id, priya, "handling", T0 + 2 * MIN)).toEqual({ ok: false });
      expect(await s.alertByProviderMessage("wamid.R1", priya)).toBeNull();
    });

    it("re-alerts: URGENT, unacted, ≥ 10 min old, claimed exactly once per incident", async () => {
      const { circleId } = (await invite("1")) as { circleId: string };
      await s.acceptInvite(H("1"), priya, T0, 3);
      const urgent = alert({ circleId, guardianId: priya });
      const high = alert({ circleId, guardianId: priya, level: "HIGH" });
      const acted = alert({ circleId, guardianId: priya });
      for (const a of [urgent, high, acted]) await s.insertAlert(a);
      await s.actOnAlert(acted.id, priya, "handling", T0 + MIN);
      expect(await s.claimRealerts(T0 + 9 * MIN, 10 * MIN, 10)).toEqual([]); // not yet due
      const due = await s.claimRealerts(T0 + 10 * MIN, 10 * MIN, 10);
      expect(due).toHaveLength(1);
      expect(due[0]).toMatchObject({ incidentId: urgent.incidentId, circleId, elderId: elder, level: "URGENT", firstSentAt: T0, alerted: [priya] });
      expect(await s.claimRealerts(T0 + 20 * MIN, 10 * MIN, 10)).toEqual([]); // never twice
    });

    it("re-alerts: an incident paged to two guardians at once (I already paid) is claimed once, not once per guardian", async () => {
      const { circleId } = (await invite("1")) as { circleId: string };
      await s.acceptInvite(H("1"), priya, T0, 3);
      await invite("2");
      await s.acceptInvite(H("2"), ravi, T0, 3);
      const incidentId = randomUUID();
      await s.insertAlert(alert({ circleId, guardianId: priya, incidentId }));
      await s.insertAlert(alert({ circleId, guardianId: ravi, incidentId, channel: "telegram", sentAt: T0 + 1000 }));
      const first = await s.claimRealerts(T0 + 11 * MIN, 10 * MIN, 10);
      expect(first).toHaveLength(1);
      expect([...first[0].alerted].sort()).toEqual([priya, ravi].sort());
      expect(await s.claimRealerts(T0 + 12 * MIN, 10 * MIN, 10)).toEqual([]);
    });

    it("re-alerts: a guardian whose first attempt failed (never sent) is not counted as alerted, so gets a first alert, not a reminder", async () => {
      const { circleId } = (await invite("1")) as { circleId: string };
      await s.acceptInvite(H("1"), priya, T0, 3);
      await invite("2");
      await s.acceptInvite(H("2"), ravi, T0, 3);
      const incidentId = randomUUID();
      await s.insertAlert(alert({ circleId, guardianId: priya, incidentId, sentAt: null }));
      await s.insertAlert(alert({ circleId, guardianId: ravi, incidentId, channel: "telegram", sentAt: T0 + 1000 }));
      const due = await s.claimRealerts(T0 + 11 * MIN, 10 * MIN, 10);
      expect(due).toHaveLength(1);
      expect(due[0].alerted).toEqual([ravi]);
    });

    it("delete my data: the elder's deletion removes the circle, invites and alerts; a guardian's removes the membership", async () => {
      const { circleId } = (await invite("1")) as { circleId: string };
      await s.acceptInvite(H("1"), priya, T0, 3);
      await s.insertAlert(alert({ circleId, guardianId: priya, providerMessageId: "wamid.D1" }));
      expect(await s.deleteUser("whatsapp", k("b"))).toBe(true); // Priya leaves
      expect((await s.circleForElder(elder))?.guardians).toEqual([]);
      expect(await s.alertStatus("wamid.D1", "delivered", T0)).toEqual({ matched: false });
      await invite("2");
      expect(await s.deleteUser("whatsapp", k("a"))).toBe(true); // the elder
      expect(await s.circleForElder(elder)).toBeNull();
      expect(await s.peekInvite(H("2"), T0)).toEqual({ ok: false });
      expect(await s.deleteUser("whatsapp", k("a"))).toBe(false);
    });
  });
}
