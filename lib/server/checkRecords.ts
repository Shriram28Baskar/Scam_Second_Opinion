// Stored check records (spec §6.3a.12, §6.6 case key, §8, §11; plan gap G2).
// One redacted row per verdict via record_check (migration 0005): the VersionManifest, the registry
// snapshots it used, and the case thread. Recording is best effort and bounded: a failure or a slow
// database returns null and logs a content-free event; it never changes or delays the reply beyond
// timeoutMs. Never stored: images, audio, unredacted text, raw user ids (users are HMAC keys) or raw
// entity values in case keys (keyed hashes).
import { createHmac } from "node:crypto";
import { registrableDomain } from "../pipeline/domain";
import type { AnalysisResult, InputValue, Language } from "../pipeline/types";
import { redact, redactEvidence } from "../security/redact";
import type { RpcFn } from "./rateLimit";

const TEXT_MAX = 2000;

export interface CheckRecordContext {
  /** null for the web checker (no user, no case). */
  channel: "whatsapp" | "telegram" | null;
  /** HMAC user key (64 hex), never a raw provider id. */
  userKey: string | null;
  /** `${channel}:${providerMessageId}` for idempotent webhook retries. */
  channelMessageId?: string;
  inputType: "text" | "image" | "audio" | "document" | "contacts" | "web";
  /** A language the user explicitly chose (never one detected from a forwarded message); sets users.lang. */
  userLang?: Language;
  lang: Language;
  forwarded?: boolean;
  /** The analysed text; only its redacted, clipped form is stored. */
  rawText: string;
  latencyMs: number;
}

export interface CheckRecorder {
  record(result: AnalysisResult, ctx: CheckRecordContext): Promise<{ checkId: string; caseId: string | null } | null>;
  /** "delete my data" (§11): the users row and its checks and cases (cascade). Throws when the store fails. */
  forget(channel: "whatsapp" | "telegram", userKey: string): Promise<boolean>;
}

export function buildCheckRecord(result: AnalysisResult, ctx: CheckRecordContext): Record<string, unknown> {
  return {
    channel_message_id: ctx.channelMessageId ?? null,
    input_type: ctx.inputType,
    lang: ctx.lang,
    user_lang: ctx.userLang ?? null,
    forwarded: ctx.forwarded ?? null,
    text_redacted: redact(ctx.rawText).slice(0, TEXT_MAX),
    verdict: result.verdict,
    floor_verdict: result.floor.verdict,
    floor_reasons: result.floor.reasons,
    risk_score: Math.round(result.riskScore),
    // Evaluation only (§6.5 P4): stored, never read by fusion.
    llm_self_confidence: result.llm?.status === "OK" ? result.llm.selfReportedConfidence : null,
    emergency: result.emergency,
    // Quotes are message fragments: redacted like the text (a quote can carry the OTP sentence).
    evidence: redactEvidence(result.evidence),
    tactics: result.tactics.map((t) => ({ ...t, quote: redact(t.quote) })),
    model_info: result.versions.llm ?? null,
    check_results: result.checks.map((c) => ({ ...c, evidence: redactEvidence(c.evidence) })),
    coverage: result.coverage,
    coverage_complete: result.coverage.complete,
    contradictions: result.contradictions,
    missing_evidence: result.missingEvidence,
    versions: result.versions,
    evidence_schema_version: result.versions.evidenceSchemaVersion,
    awaiting_confirmation: (result.pendingConfirmation?.length ?? 0) > 0,
    latency_ms: ctx.latencyMs,
    scam_type: result.llm?.status === "OK" && result.llm.scamType !== "none" && result.llm.scamType !== "unknown" ? result.llm.scamType : null,
  };
}

/** §6.6 case key: normalised phone, UPI id, registrable domain or claimed person. Not org names. */
function caseKey(i: InputValue): string | null {
  if (i.confirmation === "PENDING" || i.confirmation === "REJECTED" || i.confirmation === "TIMED_OUT") return null;
  const v = i.value.trim();
  switch (i.kind) {
    case "phone": {
      const digits = v.replace(/\D/g, "");
      return digits.length >= 10 ? `phone:${digits.slice(-10)}` : null;
    }
    case "upi":
      return `upi:${v.toLowerCase()}`;
    case "url":
    case "app_link": {
      // An unparseable link has no domain to thread a case on (explicit check, no silent catch).
      if (!URL.canParse(v)) return null;
      return `domain:${registrableDomain(new URL(v).hostname)}`;
    }
    case "domain":
      return `domain:${registrableDomain(v)}`;
    case "person_name":
      return `person:${v.normalize("NFKC").toLowerCase().replace(/\s+/g, " ")}`;
    default:
      return null;
  }
}

/** Keyed hashes ('ek:' + HMAC hex) of the case keys, sorted and unique. */
export function entityKeys(result: AnalysisResult, hmacKey: Buffer): string[] {
  const keys = new Set<string>();
  for (const c of result.checks) {
    const k = caseKey(c.input);
    if (k) keys.add(`ek:${createHmac("sha256", hmacKey).update(`entity:${k}`).digest("hex")}`);
  }
  return [...keys].sort();
}

export function createCheckRecorder(
  rpc: RpcFn,
  hmacKey: Buffer,
  retentionDays: number,
  opts: { log?: (e: Record<string, unknown>) => void; timeoutMs?: number; now?: () => number } = {},
): CheckRecorder {
  const timeoutMs = opts.timeoutMs ?? 1500;
  const now = opts.now ?? Date.now;
  const fail = (reason: string) => {
    opts.log?.({ event: "check_record_failed", reason });
    return null;
  };
  return {
    async record(result, ctx) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      });
      try {
        const call = rpc("record_check", {
          p_channel: ctx.channel,
          p_user_key: ctx.userKey,
          p_check: buildCheckRecord(result, ctx),
          p_entity_keys: ctx.userKey ? entityKeys(result, hmacKey) : [],
          p_now: new Date(now()).toISOString(),
          p_retention_days: retentionDays,
        });
        const res = await Promise.race([call, timeout]);
        if (res === "timeout") return fail("timeout");
        if (res.error) return fail("rpc_error");
        const d = res.data as { check_id?: unknown; case_id?: unknown } | null;
        if (!d || typeof d.check_id !== "string" || (d.case_id !== null && typeof d.case_id !== "string")) return fail("bad_response");
        return { checkId: d.check_id, caseId: d.case_id ?? null };
      } catch (e) {
        return fail(e instanceof Error ? e.name : "unknown");
      } finally {
        clearTimeout(timer);
      }
    },
    async forget(channel, userKey) {
      const res = await rpc("g_delete_user", { p_channel: channel, p_key: userKey });
      if (res.error) throw new Error("check record delete failed");
      return res.data === true;
    },
  };
}
