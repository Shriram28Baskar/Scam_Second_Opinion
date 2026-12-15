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
  // ── Day 6: script similarity (§6.3, C9, §6.3a.10) ──
  { id: "d6-c9-synthetic-only", file: "lib/pipeline/checks/scripts.ts", from: `const syntheticOnly = qualifying.every((m) => m.sourceTier === "SYNTHETIC");`, to: "const syntheticOnly = false;", run: UNIT("tests/scripts-library.test.ts") },
  { id: "d6-bound-strong", file: "lib/pipeline/checks/scripts.ts", from: "export const BOUND_STRONG = 0.92;", to: "export const BOUND_STRONG = 0.919;", run: UNIT("tests/scripts-library.test.ts") },
  { id: "d6-bound-medium", file: "lib/pipeline/checks/scripts.ts", from: "export const BOUND_MEDIUM = 0.88;", to: "export const BOUND_MEDIUM = 0.879;", run: UNIT("tests/scripts-library.test.ts") },
  { id: "d6-redact-before-embed", file: "lib/pipeline/checks/scripts.ts", from: "matches = await matcher.match(redact(text));", to: "matches = await matcher.match(text);", run: UNIT("tests/scripts-library.test.ts") },
  { id: "d6-ai-inference-provenance", file: "lib/pipeline/checks/scripts.ts", from: `provenance: "SIMILARITY_MATCH",`, to: `provenance: "REGISTRY_LOOKUP",`, run: UNIT("tests/scripts-library.test.ts") },
  { id: "d6-library-licence", file: "lib/scripts/library.ts", from: `if ((row.source_tier === "SYNTHETIC" || row.dataset) && !row.licence) problems.push`, to: `if (false) problems.push`, run: UNIT("tests/scripts-library.test.ts") },
  { id: "d6-library-pool", file: "lib/scripts/library.ts", from: `if (src.pool !== "library") problems.push`, to: `if (false) problems.push`, run: UNIT("tests/scripts-library.test.ts") },
  { id: "d6-sql-synthetic-licence", file: "supabase/migrations/0006_scripts.sql", from: "check (source_tier <> 'SYNTHETIC' or licence is not null)", to: "check (true)", run: DB("tests/db/scripts.test.ts") },
  { id: "d6-sql-rpc-least-privilege", file: "supabase/migrations/0006_scripts.sql", from: "revoke all on function match_scripts(extensions.vector, int) from public, anon, authenticated;", to: "grant execute on function match_scripts(extensions.vector, int) to anon, authenticated;", run: DB("tests/db/scripts.test.ts") },
  // ── Day 6: eval leakage controls (§12.1a) and labels (§12.1) ──
  { id: "d6-leak-library-group", file: "lib/eval/dataset.ts", from: "if (libGroups.has(it.source_group)) v.push", to: "if (false) v.push", run: UNIT("tests/eval-dataset.test.ts") },
  { id: "d6-leak-library-hash", file: "lib/eval/dataset.ts", from: "else if (libHashes.has(textHash(t))) v.push", to: "else if (false) v.push", run: UNIT("tests/eval-dataset.test.ts") },
  { id: "d6-leak-derived-group", file: "lib/eval/dataset.ts", from: "else if (parent.source_group !== it.source_group) v.push", to: "else if (false) v.push", run: UNIT("tests/eval-dataset.test.ts") },
  { id: "d6-leak-tune-test-hash", file: "lib/eval/dataset.ts", from: "if (hit) v.push(`2: test item", to: "if (false) v.push(`2: test item", run: UNIT("tests/eval-dataset.test.ts") },
  { id: "d6-split-frozen", file: "lib/eval/dataset.ts", from: "if (h !== a.lock.sha256 && !a.lock.changes.some((c) => c.sha256 === h)) v.push", to: "if (false) v.push", run: UNIT("tests/eval-dataset.test.ts") },
  { id: "d6-novel-held-out", file: "lib/eval/dataset.ts", from: `if (it.set === "novel" && it.scam_type && libTypes.has(it.scam_type)) v.push`, to: "if (false) v.push", run: UNIT("tests/eval-dataset.test.ts") },
  { id: "d6-attested-eval-pool", file: "lib/eval/dataset.ts", from: `if (src[1].pool !== "eval") e.push`, to: "if (false) e.push", run: UNIT("tests/eval-dataset.test.ts") },
  { id: "d6-headline-confirmed-only", file: "lib/eval/metrics.ts", from: `rows.filter((r) => r.partition === "test" && r.confirmed)`, to: `rows.filter((r) => r.partition === "test")`, run: UNIT("tests/eval-metrics.test.ts") },
  { id: "d6-review-no-benign-to-scam", file: "lib/eval/review.ts", from: `if (it.set === "benign" && answer === "scam") {`, to: "if (false) {", run: UNIT("tests/eval-review.test.ts") },
  { id: "d6-cache-namespace", file: "lib/eval/cache.ts", from: `this.dir = join(o.dir, o.namespace, "llm");`, to: `this.dir = join(o.dir, "llm");`, run: UNIT("tests/eval-cache.test.ts") },
  { id: "d6-script-off-by-default", file: "lib/server/scripts.ts", from: `if (env.SCRIPT_SIMILARITY !== "on" || !env.GEMINI_API_KEY`, to: `if (!env.GEMINI_API_KEY`, run: UNIT("tests/env.test.ts") },
  { id: "d6-review-pending-only", file: "lib/eval/review.ts", from: `if (it.label_provenance !== "pending:owner") {`, to: "if (false) {", run: UNIT("tests/eval-review.test.ts") },
  { id: "realert-alerted-sent-only-memory", file: "lib/guardian/store.ts", from: "incident.filter((x) => x.sentAt !== null).map((x) => x.guardianId)", to: "incident.map((x) => x.guardianId)", run: UNIT("tests/guardian-store.test.ts") },
  { id: "realert-alerted-sent-only-sql", file: "supabase/migrations/0004_guardian.sql", from: "from alerts where incident_id = v_inc and sent_at is not null)));", to: "from alerts where incident_id = v_inc)));", run: DB("tests/db/guardian.test.ts") },
  // ── Step 3 code/spec gaps (2026-12-14) ──
  { id: "s3-upi-category-suffix", file: "lib/pipeline/checks/rules.ts", from: String.raw` && /^[a-z0-9][a-z0-9._-]*\.[a-z]{2,}$/.test(local)`, to: "", run: UNIT("tests/checks.test.ts") },
  { id: "s3-bank-account-masked", file: "lib/pipeline/extract.ts", from: "ACCOUNT_NEAR_KEYWORD)].map((m) => mask(m[2]))", to: "ACCOUNT_NEAR_KEYWORD)].map((m) => m[2])", run: UNIT("tests/extract.test.ts", "tests/guardian-system.test.ts") },
  { id: "s3-redact-acc-keyword", file: "lib/security/redact.ts", from: String.raw`|account|\bacc\b|`, to: String.raw`|account|`, run: UNIT("tests/security.test.ts") },
  { id: "s3-complaint-bank-prefill", file: "lib/channels/core.ts", from: "return [...new Set([...bank, ...values])].slice(0, 5);", to: "return [...new Set(values)].slice(0, 5);", run: UNIT("tests/guardian-system.test.ts") },
  { id: "s3-emergency-wording-report", file: "lib/pipeline/respond.ts", from: "t(lang, emergencyKey(r.emergencyKind))", to: `t(lang, "emergency")`, run: UNIT("tests/pipeline.test.ts") },
  { id: "s3-emergency-wording-todo", file: "lib/channels/core.ts", from: `emergencyKey(s.emergencyKind, "todo.emergency")`, to: `"todo.emergency"`, run: UNIT("tests/guardian-system.test.ts") },
  { id: "s3-emergency-wording-guardian", file: "lib/guardian/alert.ts", from: `emergencyKey(c.emergencyKind, "guardian.emergencyReason")`, to: `"guardian.emergencyReason"`, run: UNIT("tests/guardian-unit.test.ts") },
  { id: "s3-sb-key-header", file: "lib/pipeline/checks/network.ts", from: "const res = await fetchImpl(SB_ENDPOINT, {", to: "const res = await fetchImpl(`${SB_ENDPOINT}?key=${encodeURIComponent(apiKey)}`, {", run: UNIT("tests/checks.test.ts") },
  { id: "g8-spoken-sebi", file: "lib/pipeline/extract.ts", from: `if (origin === "stt") extractSpokenSebi(text, inputs);`, to: "", run: UNIT("tests/extract.test.ts", "tests/pipeline.test.ts") },
  { id: "otp-delivery-medium", file: "lib/pipeline/checks/rules.ts", from: "if (isDeliveryHandoverOnly(text, hit, terms, requests, negations)) {", to: "if (false) {", run: UNIT("tests/checks.test.ts", "tests/pipeline.test.ts") },
  { id: "otp-delivery-every-sentence", file: "lib/pipeline/checks/rules.ts", from: "    if (!containsAnyInflected(h.sentence, contexts)) return false; // Tamil case endings (owner decision 2026-12-15)\n", to: "", run: UNIT("tests/checks.test.ts") },
  { id: "otp-delivery-remote-channel", file: "lib/pipeline/checks/rules.ts", from: "containsAnyStem(text, flatten(d.remote_channels)) || ", to: "", run: UNIT("tests/checks.test.ts") },
  { id: "otp-delivery-stem", file: "lib/pipeline/checks/rules.ts", from: "if (containsAnyStem(text, flatten(d.remote_channels)) || containsAnyStem(text, flatten(d.money_words)))", to: "if (containsAny(text, flatten(d.remote_channels)) || containsAny(text, flatten(d.money_words)))", run: UNIT("tests/checks.test.ts") },
  { id: "otp-delivery-money-words", file: "lib/pipeline/checks/rules.ts", from: " || containsAnyStem(text, flatten(d.money_words))", to: "", run: UNIT("tests/checks.test.ts") },
  { id: "otp-delivery-link", file: "lib/pipeline/checks/rules.ts", from: "if (LINKISH.test(text) || ", to: "if (", run: UNIT("tests/checks.test.ts") },
  { id: "otp-delivery-phone", file: "lib/pipeline/checks/rules.ts", from: " || PHONEISH.test(text)", to: "", run: UNIT("tests/checks.test.ts") },
  { id: "otp-delivery-rupee", file: "lib/pipeline/checks/rules.ts", from: " || RUPEE.test(text)) return false;", to: ") return false;", run: UNIT("tests/checks.test.ts") },
  { id: "otp-delivery-phone-any-script", file: "lib/pipeline/checks/rules.ts", from: "(?:\\p{Nd}[\\s()./+\\u2010-\\u2015-]{0,3}){8,}", to: "(?:\\d[\\s-]?){10,}", run: UNIT("tests/checks.test.ts") },
  { id: "otp-delivery-fail-closed", file: "lib/pipeline/checks/rules.ts", from: "if (n >= OTP_SCAN_MAX) return false;", to: "if (n >= OTP_SCAN_MAX) return true;", run: UNIT("tests/checks.test.ts") },
  { id: "sebi-xls-ole2-only", file: "lib/registry/xls.ts", from: "return bytes.length >= 8 && OLE2_MAGIC.every((b, i) => bytes[i] === b);", to: "return true;", run: UNIT("tests/registry-xls.test.ts") },
  { id: "sebi-xls-title-mismatch", file: "lib/registry/sebi.ts", from: "if (!TITLES[registry].test(list.trim())) return fail(", to: "if (false) return fail(", run: UNIT("tests/registry-xls.test.ts") },
  { id: "sebi-xls-title-required", file: "lib/registry/sebi.ts", from: '} else if (layout === "xls") {', to: "} else if (false) {", run: UNIT("tests/registry-xls.test.ts") },
  { id: "sebi-xls-group-header", file: "lib/registry/sebi.ts", from: "const keys = [headerKey(h), headerKey(`${group} ${h}`)];", to: "const keys = [headerKey(h)];", run: UNIT("tests/registry-xls.test.ts") },
  { id: "sebi-exception-exact-name", file: "lib/registry/sebi.ts", from: "reg === r.reg_no && name === r.name", to: "reg === r.reg_no", run: UNIT("tests/registry-xls.test.ts") },
  { id: "sebi-exception-per-registry", file: "lib/registry/sebi.ts", from: "...(f.skip_patterns[registry] ?? []).map(", to: "...Object.values(f.skip_patterns).flat().map(", run: UNIT("tests/registry-xls.test.ts") },
  { id: "sebi-merge-brokers-only", file: "lib/registry/sebi.ts", from: '} else if (registry === "sebi_broker") {', to: "} else if (true) {", run: UNIT("tests/registry-xls.test.ts") },
  { id: "sebi-merge-separator-refused", file: "lib/registry/sebi.ts", from: 'if (name.includes("|")) report.errors.push(', to: "if (false) report.errors.push(", run: UNIT("tests/registry-xls.test.ts") },
  { id: "sebi-check-any-registered-name", file: "lib/pipeline/checks/registry.ts", from: "const names = registeredNames(row.name);", to: "const names = [row.name];", run: UNIT("tests/checks.test.ts") },
  { id: "sebi-asof-must-agree", file: "lib/registry/ingest.ts", from: "if (r.publisherAsOf && input.statedAsOf && r.publisherAsOf !== input.statedAsOf) {", to: "if (false) {", run: UNIT("tests/registry-xls.test.ts") },
  { id: "eval-voice-origin-stt", file: "lib/eval/run.ts", from: '    texts = [heard.text];\n    origin = "stt";', to: "    texts = [heard.text];", run: UNIT("tests/eval-run.test.ts") },
  { id: "eval-stt-cache-no-errors", file: "lib/eval/cache.ts", from: "    const out = await this.inner.transcribe(bytes, mime);\n", to: '    const out = await this.inner.transcribe(bytes, mime).catch(() => ({ text: "" }));\n', run: UNIT("tests/eval-cache.test.ts") },
  { id: "otp-handover-inflected-contexts", file: "lib/pipeline/checks/rules.ts", from: "if (!containsAnyInflected(h.sentence, contexts)) return false;", to: "if (!containsAnyInflected(h.sentence, contexts.filter((c) => !/[\\u094D\\u0BCD]$/u.test(c)))) return false;", run: UNIT("tests/checks.test.ts") },
  { id: "otp-handover-inflection-strict", file: "lib/pipeline/keywords.ts", from: "if (next !== undefined && VOWEL_SIGN_OR_VIRAMA.test(next)) return true;", to: "if (next !== undefined) return true;", run: UNIT("tests/checks.test.ts") },
  { id: "bank-in-suffix", file: "lib/pipeline/domain.ts", from: '"ind.in", "bank.in",', to: '"ind.in",', run: UNIT("tests/checks.test.ts") },
  { id: "lookalike-alias-no-token", file: "lib/pipeline/checks/lookalike.ts", from: "    if (row.alias_of) continue;\n", to: "", run: UNIT("tests/checks.test.ts") },
  // Caught only while an alias row is unverified (the test checks against the real rows' state).
  { id: "lookalike-alias-trust-scope", file: "lib/pipeline/checks/lookalike.ts", from: "ROWS.filter((r) => !r.alias_of || registrableDomain(r.domain) === reg)", to: "ROWS", run: UNIT("tests/checks.test.ts") },
  // ── Config isolation: one feature's bad setting must not take down unrelated routes ──
  { id: "env-feature-isolation", file: "lib/env.ts", from: "const { env, disabled } = parseEnvIsolated(process.env);", to: "const env = parseEnv(process.env), disabled: DisabledFeature[] = [];", run: UNIT("tests/env-isolation.test.ts") },
  { id: "env-telegram-token-format", file: "lib/env.ts", from: "optionalSecret.refine((v) => v === undefined || TELEGRAM_BOT_TOKEN_FORMAT.test(v),", to: "optionalSecret.refine((v) => v === undefined || true,", run: UNIT("tests/env-isolation.test.ts") },
  { id: "env-group-dropped-whole", file: "lib/env.ts", from: "for (const group of bad.keys()) for (const v of FEATURE_GROUPS[group]) delete rest[v];", to: "for (const vars of bad.values()) for (const v of vars) delete rest[v];", run: UNIT("tests/env-isolation.test.ts") },
  { id: "g8-spoken-sebi-stt-only", file: "lib/pipeline/extract.ts", from: `if (origin === "stt") extractSpokenSebi(text, inputs);`, to: "extractSpokenSebi(text, inputs);", run: UNIT("tests/extract.test.ts") },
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
