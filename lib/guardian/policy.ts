// Alert policy (spec §7.1 step 4, §7.2, §7.5, §13 beat 4). Pure: which triggers alert the guardian,
// which ask the elder first, and at what level.
//
//   ALWAYS_HIGH     SCAM / LIKELY_SCAM / CANT_VERIFY → alert.
//   ASK_ME_FIRST    the same verdicts → ask the elder ("Shall I tell Priya?").
//   ONLY_EMERGENCY  only emergencies and "I already paid".
//   Emergency override (default ON): an emergency alerts the guardian immediately whatever the
//   policy, with no question first. It changes the outcome only for ASK_ME_FIRST, because the other
//   two policies already alert on an emergency.
//
// Decisions recorded (plan §C, Day 5):
//   * Nothing goes out without consent (consent_at), except when the elder taps [Tell <guardian>]:
//     that tap is the elder's own explicit request for this one alert.
//   * "I already paid" pages every guardian as URGENT (§7.5 step 1) under every policy, as long as
//     consent stands. After "stop alerts" it asks instead.
//   * An emergency or a payment is URGENT, which is what re-alerts after 10 minutes (§7.2).
//   * An emergency goes to the primary guardian first. The re-alert also reaches the second
//     guardian (§7.2). "I already paid" goes to every guardian at once.

import type { Verdict } from "../pipeline/types";
import type { AlertLevel, AlertPolicy } from "./store";

export type Trigger = { kind: "verdict"; verdict: Verdict; emergency: boolean } | { kind: "paid" } | { kind: "manual"; verdict: Verdict; emergency: boolean };

export interface PolicyState {
  policy: AlertPolicy;
  emergencyOverride: boolean;
  consented: boolean;
  guardians: number;
}

export type Decision = { action: "alert"; level: AlertLevel; scope: "primary" | "all" } | { action: "ask" } | { action: "none" };

const HIGH_VERDICTS = new Set<Verdict>(["SCAM", "LIKELY_SCAM", "CANT_VERIFY"]);

export function levelFor(verdict: Verdict, emergency: boolean): AlertLevel {
  if (emergency) return "URGENT";
  return verdict === "SCAM" || verdict === "LIKELY_SCAM" ? "HIGH" : "INFO";
}

export function decide(s: PolicyState, t: Trigger): Decision {
  if (s.guardians === 0) return { action: "none" };
  if (t.kind === "manual") return { action: "alert", level: levelFor(t.verdict, t.emergency), scope: "primary" };
  if (t.kind === "paid") return s.consented ? { action: "alert", level: "URGENT", scope: "all" } : { action: "ask" };
  if (!s.consented) return { action: "none" };
  const level = levelFor(t.verdict, t.emergency);
  if (t.emergency && s.emergencyOverride) return { action: "alert", level, scope: "primary" };
  const relevant = t.emergency || HIGH_VERDICTS.has(t.verdict);
  if (s.policy === "ALWAYS_HIGH") return relevant ? { action: "alert", level, scope: "primary" } : { action: "none" };
  if (s.policy === "ASK_ME_FIRST") return relevant ? { action: "ask" } : { action: "none" };
  return t.emergency ? { action: "alert", level, scope: "primary" } : { action: "none" };
}
