// Mutation check for the safety rules (plan "mutation suite"): each entry breaks one rule on purpose
// and the named tests must FAIL. A surviving mutation means no test guards that rule.
//
//   node scripts/mutation-check.mjs            all mutations
//   node scripts/mutation-check.mjs window g1  only ids containing "window" or "g1"
//
// Every file is restored after each run (also on error or Ctrl-C). An anchor that is missing or not
// unique is reported as BROKEN, never as caught. No dependencies beyond Node and the project's vitest.
/* global process, console */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const UNIT = (...files) => ({ config: null, files });
const DB = (...files) => ({ config: "vitest.db.config.mts", files });

/** @type {{ id: string; file: string; from: string; to: string; run: { config: string | null; files: string[] } }[]} */
const MUTATIONS = [
  // ── Guardian policy (§7.1, §7.2) ──
  { id: "policy-emergency-override", file: "lib/guardian/policy.ts", from: "if (t.emergency && s.emergencyOverride) return", to: "if (false && t.emergency && s.emergencyOverride) return", run: UNIT("tests/guardian-unit.test.ts", "tests/guardian-system.test.ts") },
  { id: "policy-ask-me-first", file: "lib/guardian/policy.ts", from: `if (s.policy === "ASK_ME_FIRST") return relevant ? { action: "ask" }`, to: `if (s.policy === "ASK_ME_FIRST") return relevant ? { action: "alert", level, scope: "primary" }`, run: UNIT("tests/guardian-unit.test.ts", "tests/guardian-system.test.ts") },
  { id: "policy-consent", file: "lib/guardian/policy.ts", from: `  if (!s.consented) return { action: "none" };\n`, to: "", run: UNIT("tests/guardian-unit.test.ts", "tests/guardian-system.test.ts") },
  { id: "policy-paid-to-all", file: "lib/guardian/policy.ts", from: `{ action: "alert", level: "URGENT", scope: "all" } : { action: "ask" }`, to: `{ action: "alert", level: "URGENT", scope: "primary" } : { action: "ask" }`, run: UNIT("tests/guardian-unit.test.ts", "tests/guardian-system.test.ts") },
  // ── Delivery ──
  { id: "window-24h", file: "lib/guardian/service.ts", from: "return g.lastInboundAt !== null && this.now() - g.lastInboundAt < WINDOW_MS - WINDOW_MARGIN_MS;", to: "return g.lastInboundAt !== null;", run: UNIT("tests/guardian-unit.test.ts", "tests/guardian-system.test.ts") },
  { id: "window-131047-retry", file: "lib/guardian/service.ts", from: "if (!r.ok && r.errorCode === ERR_WINDOW_CLOSED && tpl && m.sendTemplate) {", to: "if (false) {", run: UNIT("tests/guardian-unit.test.ts", "tests/guardian-system.test.ts") },
  { id: "fall-through", file: "lib/guardian/service.ts", from: "      if (await send(g)) return 1;", to: "      await send(g);\n      return 1;", run: UNIT("tests/guardian-unit.test.ts", "tests/guardian-system.test.ts") },
  { id: "latency", file: "lib/guardian/service.ts", from: "const latencyMs = sentAt !== null && o.receivedAt !== null ? sentAt - o.receivedAt : null;", to: "const latencyMs = sentAt !== null && o.receivedAt !== null ? 0 : null;", run: UNIT("tests/guardian-unit.test.ts", "tests/guardian-system.test.ts") },
  { id: "addresses-encrypted", file: "lib/guardian/service.ts", from: "return sealAddress({ channel: w.channel, to: w.replyTo }, this.cfg.addressKey);", to: "return JSON.stringify({ channel: w.channel, to: w.replyTo });", run: UNIT("tests/guardian-unit.test.ts", "tests/guardian-system.test.ts") },
  { id: "raw-content-consent", file: "lib/guardian/alert.ts", from: "excerpt: shareRaw && rawText ?", to: "excerpt: rawText ?", run: UNIT("tests/guardian-unit.test.ts", "tests/guardian-system.test.ts") },
  // ── Store authorization (memory + SQL) ──
  { id: "act-authorization-memory", file: "lib/guardian/store.ts", from: "const a = this.alerts.find((x) => x.id === alertId && x.guardianId === guardianId && this.isActiveMember(x.circleId, guardianId));", to: "const a = this.alerts.find((x) => x.id === alertId);", run: UNIT("tests/guardian-store.test.ts", "tests/guardian-system.test.ts") },
  { id: "act-authorization-sql", file: "supabase/migrations/0004_guardian.sql", from: "   where a.id = p_alert and a.guardian_id = p_guardian\n     and exists (select 1 from circle_members m where m.circle_id = a.circle_id and m.user_id = p_guardian and m.status = 'active');", to: "   where a.id = p_alert;", run: DB("tests/db/guardian.test.ts") },
  // The per-row filter (a.realertClaimedAt === null) is backed up by this incident-wide guard, so removing
  // the filter alone is an equivalent mutant; the guard is what makes a re-alert happen once per incident.
  { id: "realert-once-memory", file: "lib/guardian/store.ts", from: "if (incident.some((x) => x.actedAt !== null || x.realertClaimedAt !== null)) continue;", to: "if (incident.some((x) => x.actedAt !== null)) continue;", run: UNIT("tests/guardian-store.test.ts", "tests/guardian-system.test.ts") },
  // As in memory: the incident-wide guard is the one that makes it once (the row filter alone is equivalent).
  { id: "realert-once-sql", file: "supabase/migrations/0004_guardian.sql", from: "(b.acted_at is not null or b.realert_claimed_at is not null)", to: "(b.acted_at is not null)", run: DB("tests/db/guardian.test.ts") },
  { id: "invite-single-use", file: "lib/guardian/store.ts", from: `    if (!i || i.status !== "open" || i.expiresAt <= now) return { ok: false, reason: "invalid" };`, to: `    if (!i || i.expiresAt <= now) return { ok: false, reason: "invalid" };`, run: UNIT("tests/guardian-store.test.ts") },
  { id: "self-guardian", file: "lib/guardian/store.ts", from: `    if (c.elderId === guardianId) return { ok: false, reason: "self" };\n`, to: "", run: UNIT("tests/guardian-store.test.ts", "tests/guardian-system.test.ts") },
  // ── Chat core and golden hour (§7.5) ──
  { id: "pin-dropped", file: "lib/guardian/paid.ts", from: `  if (looksLikeSecret(text)) return { ok: false, reason: "secret" };\n`, to: "", run: UNIT("tests/guardian-unit.test.ts", "tests/guardian-system.test.ts") },
  { id: "emergency-before-question", file: "lib/channels/core.ts", from: "if (pending.length && d.confirm && !result.emergency) {", to: "if (pending.length && d.confirm) {", run: UNIT("tests/voice-fixtures.test.ts", "tests/channels-core.test.ts", "tests/guardian-system.test.ts") },
  { id: "paid-repage", file: "lib/channels/core.ts", from: "const recentlyPaged = session?.paidPagedAt !== undefined && receivedAt - session.paidPagedAt < PAID_REPAGE_MS;", to: "const recentlyPaged = false;", run: UNIT("tests/guardian-system.test.ts") },
  { id: "forwarded-not-an-answer", file: "lib/channels/core.ts", from: "if (msg.forwarded || receivedAt - st.startedAt > PAID_FLOW_TTL_MS) return false;", to: "if (receivedAt - st.startedAt > PAID_FLOW_TTL_MS) return false;", run: UNIT("tests/guardian-system.test.ts") },
  { id: "stored-language-explicit", file: "lib/channels/core.ts", from: `const storeLang: Language | undefined = session?.lang ?? (msg.kind === "text" && !msg.forwarded && matchCommand(msg.text) ? textLang : undefined);`, to: "const storeLang: Language | undefined = session?.lang ?? textLang;", run: UNIT("tests/guardian-system.test.ts", "tests/check-records.test.ts") },
  // ── G1 rate limiter ──
  { id: "g1-key-hashed", file: "lib/server/rateLimit.ts", from: "const hashed = `rl:${createHmac(\"sha256\", hmacKey).update(`ratelimit:${key}`).digest(\"hex\")}`;", to: "const hashed = `rl:${key}`;", run: UNIT("tests/rate-limit.test.ts") },
  { id: "g1-never-allow-on-error", file: "lib/server/rateLimit.ts", from: `if (res.error) return fail("rpc_error", key, limit);`, to: "if (res.error) return { allowed: true, retryAfterSec: 0 };", run: UNIT("tests/rate-limit.test.ts") },
  { id: "g1-timeout", file: "lib/server/rateLimit.ts", from: `        timer = setTimeout(() => resolve("timeout"), timeoutMs);\n`, to: "", run: UNIT("tests/rate-limit.test.ts") },
  // ── G2 records, privacy, retention ──
  { id: "g2-quote-redaction", file: "lib/security/redact.ts", from: "quote: redact(e.claim.quote)", to: "quote: e.claim.quote", run: UNIT("tests/check-records.test.ts", "tests/guardian-system.test.ts") },
  { id: "g2-seed-redaction", file: "lib/guardian/alert.ts", from: "evidence: redactEvidence(r.evidence), // the seed", to: "evidence: r.evidence, // the seed", run: UNIT("tests/guardian-system.test.ts") },
  { id: "g2-web-once", file: "lib/server/checkHandler.ts", from: "if (!confirm) await recordWeb(", to: "await recordWeb(", run: UNIT("tests/check-image.test.ts") },
  { id: "g2-delete-without-guardian", file: "lib/channels/core.ts", from: "        if (d.recorder) await d.recorder.forget(msg.channel, key);\n", to: "", run: UNIT("tests/check-records.test.ts") },
  { id: "g2-retention-independent", file: "lib/server/guardianTick.ts", from: "      guardianOk = false;\n", to: "      return Response.json({ ok: false }, { status: 500 });\n", run: UNIT("tests/retention.test.ts") },
  { id: "g2-touch-participants-sql", file: "supabase/migrations/0005_check_records.sql", from: "     and (exists (select 1 from circles c where c.elder_id = u.id)\n          or exists (select 1 from circle_members m where m.user_id = u.id))\n", to: "", run: DB("tests/db/check-records.test.ts") },
  { id: "g2-purge-keeps-live-users-sql", file: "supabase/migrations/0005_check_records.sql", from: "     and not exists (select 1 from checks k where k.user_id = u.id)\n", to: "", run: DB("tests/db/check-records.test.ts") },
  { id: "g2-user-lang-explicit-sql", file: "supabase/migrations/0005_check_records.sql", from: "coalesce(nullif(p_check->>'user_lang', ''), 'en')", to: "coalesce(nullif(p_check->>'lang', ''), 'en')", run: DB("tests/db/check-records.test.ts") },
  { id: "g2-p-case-compat", file: "lib/guardian/store.ts", from: "...(a.caseId ? { p_case: a.caseId } : {}),", to: "p_case: a.caseId ?? null,", run: UNIT("tests/guardian-store.test.ts") },
  // ── G3 documents ──
  { id: "g3-unread-required", file: "lib/pipeline/provenance.ts", from: `"callback_verification", "document_content"]`, to: `"callback_verification"]`, run: UNIT("tests/documents-contacts.test.ts") },
  { id: "g3-apk-any-script", file: "lib/pipeline/extract.ts", from: "export const APK_FILENAME = /[\\p{L}\\p{M}\\p{N}_\\-()[\\]]+\\.apk(?![\\p{L}\\p{M}\\p{N}_])/iu;", to: "export const APK_FILENAME = /\\b[\\w-]+\\.apk\\b/i;", run: UNIT("tests/documents-contacts.test.ts") },
  // ── G4 language and size ──
  { id: "g4-own-language", file: "lib/guardian/alert.ts", from: "  if (c.lang === lang) return c;\n", to: "  return c;\n", run: UNIT("tests/guardian-system.test.ts") },
  { id: "g4-content-size", file: "lib/guardian/alert.ts", from: "  if (Buffer.byteLength(JSON.stringify(content)) > MAX_CONTENT_BYTES) delete content.seed;\n", to: "", run: UNIT("tests/guardian-system.test.ts") },
];

const filters = process.argv.slice(2);
const selected = MUTATIONS.filter((m) => !filters.length || filters.some((f) => m.id.includes(f)));
const originals = new Map();
const restoreAll = () => {
  for (const [file, text] of originals) writeFileSync(file, text);
  originals.clear();
};
process.on("SIGINT", () => {
  restoreAll();
  process.exit(130);
});

const results = [];
for (const m of selected) {
  const text = readFileSync(m.file, "utf8");
  const n = text.split(m.from).length - 1;
  if (n !== 1) {
    results.push({ id: m.id, outcome: "BROKEN", note: `anchor found ${n} times` });
    continue;
  }
  originals.set(m.file, text);
  try {
    writeFileSync(m.file, text.replace(m.from, () => m.to));
    const args = ["vitest", "run", ...(m.run.config ? ["--config", m.run.config] : []), ...m.run.files];
    const r = spawnSync("npx", args, { shell: process.platform === "win32", encoding: "utf8", timeout: 600_000 });
    results.push({ id: m.id, outcome: r.status === 0 ? "SURVIVED" : "caught" });
  } finally {
    restoreAll();
  }
  const last = results.at(-1);
  console.log(`${last.outcome.padEnd(8)} ${m.id}`);
}

const bad = results.filter((r) => r.outcome !== "caught");
for (const r of results.filter((x) => x.outcome === "BROKEN")) console.log(`BROKEN   ${r.id} (${r.note})`);
console.log(`\n${results.length - bad.length}/${results.length} caught`);
process.exit(bad.length ? 1 : 0);
