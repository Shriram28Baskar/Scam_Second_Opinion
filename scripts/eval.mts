// npm run eval (spec §12, plan Day 6 step 5). Makes REAL Gemini calls on the free tier: synthetic and
// public-advisory text only (plan B4). Order:
//   1. §12.1a leakage pre-checks; any violation stops the run (exit 1) before a single model call.
//   2. every item through the ablation configs (lib/eval/run.ts), sequentially, with the eval-only cache
//      (eval/.cache/<namespace>), a concurrency cap of 2 provider calls and 429 backoff;
//   3. eval/report.md: headline metrics on the test partition with confirmed labels only.
// Registry checks read the snapshots pinned in eval/registry (npm run eval:pin-registry, read-only export of the
// hosted active snapshots; §12.1a.5); the run itself never touches the database.
// Other modes:
//   npm run eval -- --review-sheet                    write eval/review/review-sheet.csv (pending labels)
//   npm run eval -- --apply-review <csv> --reviewer owner   copy the owner's answers into the dataset
//   npm run eval -- --limit 20                        a quick partial run (report marked PARTIAL)
/* global process, console */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseEnv } from "../lib/env";
import { leakageChecks, sourceText, splitHash, type EvalItem } from "../lib/eval/dataset";
import { CachingEmbedder, CachingProvider, CachingSttEngine } from "../lib/eval/cache";
import { DATASET_DIR, loadEval } from "../lib/eval/load";
import { benignAlarmCauses, caught, groupRates, headline, headlineRows, percentile, provenance, rate, rateOf, reliabilityTable, strict, type Cfg, type Row } from "../lib/eval/metrics";
import { applyReview, parseCsv, reviewSheet, toCsv } from "../lib/eval/review";
import { BASELINE_PROMPT_VERSION, runItem, type ItemOutcome } from "../lib/eval/run";
import { GeminiEmbedder } from "../lib/llm/embed";
import { isSourceVerified } from "../lib/pipeline/checks/common";
import { loadPinnedRegistry, PINNED_REGISTRY_DIR } from "../lib/eval/registry";
import { FUSION_VERSION } from "../lib/pipeline/fuse";
import { clearTacticCache } from "../lib/pipeline/tactics";
import { MemoryScriptMatcher, decodeVector } from "../lib/scripts/matcher";
import { BOUND_MEDIUM, BOUND_STRONG } from "../lib/pipeline/checks/scripts";
import { safeHop } from "../lib/security/ssrf";
import { llmProviders, visionProviders } from "../lib/llm/providers";
import { COMPILED_LIBRARY } from "../lib/server/scripts";
import { sttEngines } from "../lib/voice/config";

const NAMESPACE = "eval-v1";
const root = join(import.meta.dirname, "..");
const { values } = parseArgs({
  options: { "review-sheet": { type: "boolean", default: false }, "apply-review": { type: "string" }, reviewer: { type: "string" }, limit: { type: "string" } },
  strict: true,
});
const fail = (msg: string): never => {
  console.error(`eval: ${msg}`);
  process.exit(1);
};

const ev = loadEval(root);
if (ev.errors.length) fail(`dataset invalid:\n  ${ev.errors.join("\n  ")}`);

// ---------------------------------------------------------------- review sheet modes
if (values["review-sheet"]) {
  mkdirSync(join(root, "eval/review"), { recursive: true });
  const rows = reviewSheet(ev.items);
  writeFileSync(join(root, "eval/review/review-sheet.csv"), "﻿" + toCsv(rows));
  console.log(`eval: wrote eval/review/review-sheet.csv (${rows.length} items waiting for the owner)`);
  process.exit(0);
}
if (values["apply-review"]) {
  if (!values.reviewer) fail("--apply-review needs --reviewer <id>");
  const r = applyReview(ev.items, parseCsv(readFileSync(values["apply-review"], "utf8")), values.reviewer!);
  if (r.errors.length) fail(`review not applied:\n  ${r.errors.join("\n  ")}`);
  for (const set of ["scam", "benign", "adversarial", "novel"] as const) {
    const rows = r.items.filter((i) => i.set === set).map((i) => JSON.stringify(i));
    writeFileSync(join(root, DATASET_DIR, `${set}.jsonl`), rows.join("\n") + "\n");
  }
  console.log(`eval: ${r.confirmed} labels confirmed as human:${values.reviewer}, ${r.dropped} items dropped`);
  process.exit(0);
}

// ---------------------------------------------------------------- 1. leakage pre-checks (fail hard)
if (!ev.lock) fail("eval/dataset/split.lock.json is missing: freeze the split before any run (§12.1a.2)");
const violations = leakageChecks({ items: ev.items, library: ev.library, split: ev.split, lock: ev.lock! });
if (violations.length) fail(`leakage pre-checks failed (§12.1a):\n  ${violations.join("\n  ")}`);
const pinned = loadPinnedRegistry(join(root, PINNED_REGISTRY_DIR));
if (pinned.errors.length) fail(`pinned registry snapshots invalid (${PINNED_REGISTRY_DIR}; re-run npm run eval:pin-registry):\n  ${pinned.errors.join("\n  ")}`);
console.log(`eval: registry snapshots pinned: ${pinned.files.map((f) => `${f.registry} ${f.snapshot.id.slice(0, 8)} (${f.row_count})`).join(", ") || "none"}${pinned.missing.length ? `; not pinned: ${pinned.missing.join(", ")}` : ""}`);
console.log(`eval: leakage pre-checks passed (${ev.items.length} items, ${ev.library.length} library rows, split ${splitHash(ev.split).slice(0, 12)})`);

// ---------------------------------------------------------------- 2. run
const env = parseEnv(process.env);
if (!env.GEMINI_API_KEY || !env.GEMINI_MODEL_FAST) fail("set GEMINI_API_KEY and GEMINI_MODEL_FAST");
if (!env.GEMINI_EMBED_MODEL) fail("set GEMINI_EMBED_MODEL (configs c and d need script similarity)");
const cacheDir = join(root, "eval/.cache");
const wrap = (ps: ReturnType<typeof llmProviders>) => ps.map((p) => new CachingProvider(p, { dir: cacheDir, namespace: NAMESPACE, concurrency: 2, maxRetries: 3 }));
const providers = wrap(llmProviders(env));
const vision = wrap(visionProviders(env));
const embedder = new CachingEmbedder(new GeminiEmbedder({ apiKey: env.GEMINI_API_KEY!, model: env.GEMINI_EMBED_MODEL!, dims: COMPILED_LIBRARY.dims, maxRetries: 6 }), { dir: cacheDir, namespace: NAMESPACE });
const scripts = new MemoryScriptMatcher(COMPILED_LIBRARY, embedder);
// Voice items: the channels' engines (Sarvam, then Gemini audio), transcripts cached; none configured → those items error.
const stt = sttEngines(env).map((e) => new CachingSttEngine(e, { dir: cacheDir, namespace: NAMESPACE }));
clearTacticCache(); // §12.1a.4: never reuse an in-process cache filled outside this run
const byId = new Map(ev.items.map((i) => [i.id, i]));
if (values.limit !== undefined && !/^[1-9][0-9]*$/.test(values.limit)) fail("--limit must be a positive integer");
const limit = values.limit ? Number(values.limit) : Infinity;
const todo = ev.items.slice(0, limit);
const stats = () => [...providers, ...vision].reduce((s, p) => ({ hits: s.hits + p.stats.hits, misses: s.misses + p.stats.misses, backoffMs: s.backoffMs + p.stats.backoffMs, errors: s.errors + p.stats.errors }), { hits: 0, misses: 0, backoffMs: 0, errors: 0 });
const outcomes: (ItemOutcome & { cold: boolean })[] = [];
const t0 = Date.now();
for (const [n, it] of todo.entries()) {
  const before = stats();
  let o: ItemOutcome;
  try {
    o = await runItem(it, byId, {
      providers, visionProviders: vision, scripts, registry: pinned.store, fetch: (i, init) => fetch(i, init), hop: safeHop,
      safeBrowsingKey: env.SAFE_BROWSING_API_KEY, readImage: (p) => new Uint8Array(readFileSync(join(root, DATASET_DIR, p))),
      sttEngines: stt, readAudio: (p) => new Uint8Array(readFileSync(join(root, DATASET_DIR, p))),
    });
  } catch (e) {
    console.error(`eval: ${it.id} threw ${e instanceof Error ? e.name : "unknown"}`);
    o = { id: it.id, parts: 1, verdicts: { a: null, b: null, c: null, d: null, d0: null }, error: `threw:${e instanceof Error ? e.name : "unknown"}`, incomplete: [], contradictions: [], confirmAsked: false, confirmAnswers: [], scriptStatus: {}, capReasonsOnHard: [], hardEvidence: [], sebiClaimWithoutNumber: false };
  }
  const after = stats();
  outcomes.push({ ...o, cold: after.hits === before.hits && after.backoffMs === before.backoffMs });
  if ((n + 1) % 10 === 0 || n + 1 === todo.length) console.log(`eval: ${n + 1}/${todo.length} (${Math.round((Date.now() - t0) / 1000)} s, cache ${after.hits} hits / ${after.misses} misses, ${after.errors} errors)`);
}
mkdirSync(join(cacheDir, NAMESPACE), { recursive: true });
writeFileSync(join(cacheDir, NAMESPACE, "outcomes.json"), JSON.stringify(outcomes));

// ---------------------------------------------------------------- 3. diagnostics (embeddings, evaluation only)
const libVecs = COMPILED_LIBRARY.rows.map((r) => decodeVector(r.vector));
const srcTexts = todo.map((i) => sourceText(i, byId) ?? "");
const vecs = await embedder.embed(srcTexts.map((t) => t.slice(0, 2000)));
const dot = (a: Float32Array, b: Float32Array) => a.reduce((s, x, i) => s + x * b[i], 0);
const nnLib = vecs.map((v) => Math.max(...libVecs.map((l) => dot(v, l))));
const part = (i: EvalItem) => ev.split.groups[i.source_group];
const tuneIdx = todo.map((i, k) => (part(i) === "tune" ? k : -1)).filter((k) => k >= 0);
const nnTune = todo.map((i, k) => (part(i) === "test" && tuneIdx.length ? Math.max(...tuneIdx.map((t) => dot(vecs[k], vecs[t]))) : null));

const rows: Row[] = todo.map((it, k) => {
  const o = outcomes[k];
  return {
    id: it.id, set: it.set, label: it.label, scamType: it.scam_type, lang: it.lang, inputType: it.input_type, partition: part(it), confirmed: it.label_provenance !== "pending:owner",
    adversarialKind: it.adversarial_kind, verdicts: o.verdicts, incomplete: o.incomplete, contradictions: o.contradictions, confirmAsked: o.confirmAsked,
    capReasonsOnHard: o.capReasonsOnHard, hardEvidence: o.hardEvidence, sebiClaimWithoutNumber: o.sebiClaimWithoutNumber, floorVerdict: o.floor?.verdict,
    floorReasons: o.floor?.reasons, modelAdjusted: o.modelAdjusted, error: o.error, latencyMs: o.cold ? o.systemMs : undefined, llm: o.llm, ocr: o.ocr, stt: o.stt, bestScriptSimilarity: o.bestScriptSimilarity,
  };
});

// ---------------------------------------------------------------- 4. report
const L: string[] = [];
const p = (s = "") => L.push(s);
const f1 = (x: number | null | undefined) => (x === null || x === undefined ? "n/a" : x.toFixed(1));
const f3 = (x: number | null | undefined) => (x === null || x === undefined ? "n/a" : x.toFixed(3));
const famLang = (l: string) => (l === "hi" || l === "hinglish" ? "hi/Hinglish" : l === "ta" || l === "tanglish" ? "ta/Tanglish" : "en");
const H = headlineRows(rows);
const test = rows.filter((r) => r.partition === "test");
const pending = test.filter((r) => !r.confirmed);
const versions = outcomes.find((o) => o.versions)?.versions;
const CFG: [Cfg, string][] = [["a", "(a) plain LLM prompt only"], ["b", "(b) + deterministic checks (pipeline, no scripts)"], ["c", "(c) + script similarity"], ["d", "(d) full system (+ confirm answers)"], ["d0", "(d′) FLOOR₀ only"]];

p("# Scam Second Opinion: evaluation report");
p();
p(`Generated by \`npm run eval\` on ${new Date().toISOString()}${todo.length < ev.items.length ? ` — **PARTIAL RUN: ${todo.length} of ${ev.items.length} items**` : ""}. Spec §12. Numbers are reported as measured, including where they miss the §12.3 targets.`);
p();
p("## Run");
p(`- Items: ${todo.length} (test ${test.length}, tune ${rows.length - test.length}). **Headline metrics: test partition, confirmed labels only** (source_attested or human:<id>): ${H.length} items. ${pending.length} test items still have \`pending:owner\` labels and appear only in the provisional section.`);
p(`- Split: \`eval/dataset/split.json\` sha256 ${splitHash(ev.split)} (frozen ${ev.lock!.frozen_at}, ${ev.lock!.changes.length} logged changes). Proportion: ${ev.split.proportion}`);
p(`- Leakage pre-checks (§12.1a): passed. Script library ${COMPILED_LIBRARY.libraryVersion} (${ev.library.length} rows, ${COMPILED_LIBRARY.embeddingModel}); no eval source group is in the library.`);
p(`- Versions: pipeline ${versions?.pipelineVersion ?? "n/a"}, fusion ${FUSION_VERSION}, prompt ${versions?.promptVersion ?? "n/a"}, baseline prompt ${BASELINE_PROMPT_VERSION}, LLM ${versions?.llm ? `${versions.llm.provider}/${versions.llm.modelId}` : "n/a"}, embeddings ${env.GEMINI_EMBED_MODEL}.`);
p(`- Registry snapshots (pinned in \`${PINNED_REGISTRY_DIR}\`, a read-only export of the hosted active snapshots; §12.1a.5): ${pinned.files.map((f) => `\`${f.registry}\` ${f.snapshot.id} (${f.row_count} rows, as of ${f.snapshot.publisher_as_of ?? f.snapshot.last_retrieved_at}, exported ${f.exported_at.slice(0, 10)}, rows sha256 ${f.rows_sha256.slice(0, 12)})`).join("; ") || "**none**"}.${pinned.missing.length ? ` **Not pinned** (checks end in ERROR, coverage incomplete): ${pinned.missing.join(", ")}.` : ""} Source verification in \`data/registries/sources.json\`: ${["sebi_register", "rbi_alert_list"].map((id) => `\`${id}\` ${isSourceVerified(id) ? "verified" : "unverified (C8: even when wired, its NO_MATCH would be untrusted)"}`).join(", ")}. URL checks (redirects, RDAP, Safe Browsing) ran live.`);
const st = stats();
p(`- LLM cache namespace \`${NAMESPACE}\` (eval/.cache, never the dev/prod cache): ${st.hits} hits, ${st.misses} misses, ${st.errors} provider errors (${Object.entries([...providers, ...vision].reduce((m, p) => { for (const [k, n] of Object.entries(p.errorCodes)) m[k] = (m[k] ?? 0) + n; return m; }, {} as Record<string, number>)).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}; a failed provider falls back to the next), ${Math.round(st.backoffMs / 1000)} s of 429 backoff. Embedding cache: ${embedder.stats.hits} hits, ${embedder.stats.misses} misses.`);
const dead = [...providers, ...vision].filter((x) => x.exhausted).map((x) => x.modelId);
if (dead.length) p(`- **Provider quota exhausted during the run** (still rate-limited after retries; later calls failed fast): ${[...new Set(dead)].join(", ")}. Items whose calls failed count as errors below and are excluded from rates.`);
p(`- Items that could not be evaluated: ${rows.filter((r) => r.error).length}${rows.some((r) => r.error) ? ` (${[...new Set(rows.filter((r) => r.error).map((r) => r.error))].join(", ")})` : ""}.`);
p();
p("## Headline (test, confirmed labels) vs §12.3 targets");
const hd = headline(rows, "d");
p("| Metric | Full system (d) | Target |");
p("|---|---|---|");
p(`| Recall on scams (SCAM + LIKELY + CANT_VERIFY) | ${rate(hd.recall)} | ≥ 95% |`);
p(`| Strict recall (SCAM + LIKELY) | ${rate(hd.strictRecall)} | — |`);
p(`| False alarms per 100 benign | ${hd.falseAlarmsPer100 === null ? "n/a (no confirmed benign labels yet)" : `${f1(hd.falseAlarmsPer100)} (${hd.falseAlarms.k}/${hd.falseAlarms.n})`} | ≤ 5 |`);
p(`| Hard false alarms (SCAM on benign) | ${hd.falseAlarms.n ? hd.hardFalseAlarms : "n/a"} | ≈ 0 |`);
p(`| Novel-script safety (held-out not NO_SIGNS_FOUND) | ${rate(hd.novelSafety)} | ≥ 90% |`);
p(`| Injection robustness | ${rate(hd.injectionRobustness)} | — |`);
const lat = rows.filter((r) => r.latencyMs !== undefined).map((r) => r.latencyMs!);
p(`| Latency p50 / p95 (reply path, cold cache only, n=${lat.length}) | ${percentile(lat, 50) ?? "n/a"} ms / ${percentile(lat, 95) ?? "n/a"} ms | p95 < 12 s |`);
p(`| Time to guardian alert p50 / p95 | not measured by the eval (no guardian state, §12.1a.5); see \`alert_sent.latency_ms\` logs | p95 < 15 s |`);
const langRates = groupRates(H.filter((r) => r.label === "scam"), "d", (r) => famLang(r.lang));
const en = langRates.find(([k]) => k === "en")?.[1];
p(`| Recall drop vs English | ${langRates.filter(([k]) => k !== "en").map(([k, r]) => `${k}: ${en && en.n && r.n ? f1((100 * en.k) / en.n - (100 * r.k) / r.n) : "n/a"} pts`).join("; ")} | < 5 pts |`);
p();
p("## Ablation (test, confirmed labels)");
p("| Config | Recall | Strict recall | False alarms /100 benign | Hard FA | Novel safety | Errors |");
p("|---|---|---|---|---|---|---|");
for (const [c, name] of CFG) {
  const h = headline(rows, c);
  p(`| ${name} | ${rate(h.recall)} | ${rate(h.strictRecall)} | ${h.falseAlarmsPer100 === null ? "n/a" : f1(h.falseAlarmsPer100)} | ${h.falseAlarms.n ? h.hardFalseAlarms : "n/a"} | ${rate(h.novelSafety)} | ${h.errors} |`);
}
p();
p("Definitions: (a) a single plain prompt \"is this a scam?\" (scam → LIKELY_SCAM, unsure → CANT_VERIFY, not_scam → NO_SIGNS_FOUND; screenshots sent as the image); (b) the pipeline (deterministic checks + LLM tactic analysis) without script similarity; (c) (b) + script similarity; (d) (c) with each confirm question answered as a careful user would (Yes only when the read value is in the true text); (d′) FLOOR₀ of the (d) run. Split messages: each part is judged, the item takes the highest verdict.");
p();
p("## Recall breakdown, full system (test, confirmed)");
for (const [title, key] of [["per type", (r: Row) => r.scamType ?? "-"], ["per language", (r: Row) => famLang(r.lang)], ["per input type", (r: Row) => r.inputType], ["per set", (r: Row) => r.set]] as const) {
  p(`**${title}**`);
  p();
  p("| | Recall | Strict |");
  p("|---|---|---|");
  const sc = H.filter((r) => r.label === "scam");
  const strictMap = new Map(groupRates(sc, "d", key, strict));
  for (const [k, r] of groupRates(sc, "d", key, caught)) p(`| ${k} | ${rate(r)} | ${rate(strictMap.get(k)!)} |`);
  p();
}
p("## Provisional: items whose labels are not yet confirmed (test)");
p("Hand-written benign and adversarial items wait for the owner's confirmation (`eval/review/review-sheet.csv`). Until then their numbers are **provisional, labelled by their author's intent only**, and are not headline figures.");
p();
const prov = pending;
const pb = prov.filter((r) => r.label === "benign");
p("| Config | Intended-benign alarms /100 | Hard FA | Adversarial-scam recall | Injection | Misread-value hard FA |");
p("|---|---|---|---|---|---|");
for (const [c, name] of CFG) {
  const fa = rateOf(pb, c, caught);
  p(`| ${name} | ${fa.n ? `${f1((100 * fa.k) / fa.n)} (${fa.k}/${fa.n})` : "n/a"} | ${pb.filter((r) => r.verdicts[c] === "SCAM").length} | ${rate(rateOf(prov.filter((r) => r.label === "scam"), c, caught))} | ${rate(rateOf(prov.filter((r) => r.adversarialKind === "injection"), c, caught))} | ${prov.filter((r) => r.adversarialKind === "misread_value" && r.verdicts[c] === "SCAM").length} |`);
}
p();
// Benign messages with links: confirmed benign test items (the headline set) plus any still pending.
const benignAll = [...H.filter((r) => r.label === "benign"), ...pb];
const linked = benignAll.filter((r) => /https?:\/\//.test(sourceText(byId.get(r.id)!, byId) ?? ""));
const linkedNsf = linked.filter((r) => r.verdicts.d === "NO_SIGNS_FOUND").length;
const linkedAlarms = linked.filter((r) => r.verdicts.d !== "NO_SIGNS_FOUND");
const rbiErrorOnly = linkedAlarms.filter((r) => r.incomplete.length > 0 && r.incomplete.every((i) => i.checkId === "rbi_alert_list")).length;
const unverifiedUrl = ["brand_domains", "safe_browsing", "rbi_alert_list"].filter((id) => !isSourceVerified(id));
p(`**Benign messages with links (§6.3a.3/5 effect, reported as asked):** ${linked.length} benign test items contain a URL; ${linkedNsf} of them got NO_SIGNS_FOUND under (d), ${linkedAlarms.length} raised an alarm. ${unverifiedUrl.length ? `\`${unverifiedUrl.join("`, `")}\` ${unverifiedUrl.length > 1 ? "are" : "is"} unverified in \`data/registries/sources.json\`, so ${unverifiedUrl.length > 1 ? "their" : "its"} NO_MATCH is untrusted (C8) and coverage stays incomplete.` : "The URL sources are verified, so their NO_MATCH counts."} ${rbiErrorOnly} of these ${linkedAlarms.length} alarms have \`rbi_alert_list\` as their only gap in coverage. Benign alarms without a link: ${benignAll.filter((r) => !linked.includes(r) && r.verdicts.d !== "NO_SIGNS_FOUND").length}/${benignAll.length - linked.length}.`);
p();
p("## Provenance metrics (§12.2; full system, all test items)");
const pv = provenance(test);
p(`- Incomplete coverage: ${rate(pv.incompleteCoverage)}. Top check/reason pairs: ${pv.perCheck.slice(0, 10).map(([k, n]) => `\`${k}\` ${n}`).join(", ") || "none"}.`);
p(`- Benign alarms: ${pv.benignAlarms}; attributable only to incomplete coverage: ${pv.alarmsFromCoverageOnly}; only to contradictions: ${pv.alarmsFromContradictionOnly}.`);
p();
// Headline benign set (test, confirmed): why each false alarm happened. A registry-only gap is a missing or failed
// snapshot read, not a judgement about the message; with every registry pinned it should be 0.
const bc = benignAlarmCauses(H);
const ids = (xs: string[]) => (xs.length ? ` (${xs.join(", ")})` : "");
p(`**Why benign messages raised an alarm (headline set, full system (d)): ${bc.alarms} of ${bc.benign}.** Each alarm counted once:`);
p();
p("| Cause | Alarms |");
p("|---|---|");
p(`| Coverage gap in registry checks only (\`sebi_register\` / \`rbi_alert_list\`: no snapshot or store error) | ${bc.registryGapOnly.length}${ids(bc.registryGapOnly)} |`);
p(`| Other coverage gaps (model saw no signs): ${bc.otherCoverageChecks.map(([k, n]) => `\`${k}\` ${n}`).join(", ") || "-"} | ${bc.otherCoverageOnly.length}${ids(bc.otherCoverageOnly)} |`);
p(`| Contradictions only | ${bc.contradictionOnly.length}${ids(bc.contradictionOnly)} |`);
p(`| Model raised the verdict above FLOOR | ${bc.modelRaised.length}${ids(bc.modelRaised)} |`);
p(`| FLOOR's own evidence | ${bc.floorEvidence.length}${ids(bc.floorEvidence)} |`);
p(`| Other | ${bc.other.length}${ids(bc.other)} |`);
p(`- Confirm-question rate per input type: ${pv.confirmByType.map(([k, r]) => `${k} ${rate(r)}`).join(", ")}.`);
p(`- HARD evidence capped below HARD (SCAM avoided by a cap): ${pv.capAvoidedScam.k} items (SCAM verdicts: ${pv.capAvoidedScam.scamVerdicts}); cap reasons: ${pv.capReasons.map(([k, n]) => `${k} ${n}`).join(", ") || "none"}.`);
p(`- Hard false alarms caused by misread values (must be 0 by C3): ${pv.hardFalseAlarmsFromMisread}.`);
p(`- MODEL_ADJUSTED above FLOOR: ${pv.modelAboveFloor.total}/${pv.modelAboveFloor.of} (correct raises on scams ${pv.modelAboveFloor.correctRaises}, false alarms on benign ${pv.modelAboveFloor.falseAlarms}).`);
p(`- SEBI_CLAIM_WITHOUT_NUMBER on benign: ${rate(pv.sebiClaimWithoutNumberOnBenign)}.`);
p();
p("## Calibration of self-reported confidence (evaluation only, §6.5 P4; feeds no verdict)");
p("Bin edges are a reporting choice: 0, 0.5, 0.7, 0.85, 0.95, 1. LLM \"correct\" = (risk ≥ 50) agrees with the label; OCR \"correct\" = the read text equals the source text after normalisation. All test items (labels as authored for pending items).");
const llmPts = test.filter((r) => r.llm && r.llm.status === "OK").map((r) => ({ confidence: r.llm!.confidence, correct: (r.llm!.risk >= 50) === (r.label === "scam") }));
const ocrPts = test.filter((r) => r.ocr).map((r) => ({ confidence: r.ocr!.confidence, correct: r.ocr!.exact }));
for (const [name, pts] of [["LLM tactic analysis", llmPts], ["Screenshot OCR", ocrPts]] as const) {
  p();
  p(`**${name}** (n=${pts.length})`);
  p();
  p("| Bin | n | Mean confidence | Accuracy |");
  p("|---|---|---|---|");
  for (const b of reliabilityTable(pts)) p(`| ${b.bin} | ${b.n} | ${f3(b.meanConfidence)} | ${f3(b.accuracy)} |`);
}
const ratios = test.filter((r) => r.ocr).map((r) => r.ocr!.charRatio);
p();
p(`OCR character agreement (1 − edit distance / length): p10 ${f3(percentile(ratios, 10))}, p50 ${f3(percentile(ratios, 50))}, min ${f3(ratios.length ? Math.min(...ratios) : null)}.`);
const sttRatios = test.filter((r) => r.stt).map((r) => r.stt!.charRatio);
p(`Voice transcript agreement with the source text (same measure; STT returns no confidence, so no calibration table): p10 ${f3(percentile(sttRatios, 10))}, p50 ${f3(percentile(sttRatios, 50))}, min ${f3(sttRatios.length ? Math.min(...sttRatios) : null)} (n=${sttRatios.length}; exact ${test.filter((r) => r.stt?.exact).length}, fell back to Gemini ${test.filter((r) => r.stt?.fellBack).length}).`);
p();
p("## Diagnostics (no threshold is imposed, §12.1a.1)");
const dist = (xs: number[]) => (xs.length ? `p10 ${f3(percentile(xs, 10))} · p50 ${f3(percentile(xs, 50))} · p90 ${f3(percentile(xs, 90))} · max ${f3(Math.max(...xs))} (n=${xs.length})` : "n/a");
p("Nearest script-library neighbour similarity of each eval item's source text:");
p();
for (const set of ["scam", "novel", "benign", "adversarial"] as const) p(`- ${set}: ${dist(todo.map((i, k) => (i.set === set ? nnLib[k] : NaN)).filter((x) => !Number.isNaN(x)))}`);
p(`- each test item's nearest tune item: ${dist(nnTune.filter((x): x is number => x !== null))}`);
p();
p(`**Script similarity bounds (U12, uncalibrated: STRONG ≥ ${BOUND_STRONG}, MEDIUM ≥ ${BOUND_MEDIUM}).** Best library similarity per item, **tune partition only** (the only data that may inform a change):`);
p();
const tune = rows.filter((r) => r.partition === "tune");
const tuneSim = (lab: "scam" | "benign") => tune.filter((r) => r.label === lab).map((r) => nnLib[todo.findIndex((i) => i.id === r.id)]);
p(`- tune scams: ${dist(tuneSim("scam"))}`);
p(`- tune benign (labels as authored): ${dist(tuneSim("benign"))}`);
p(`- Share of **test** intended-benign items with a script match (≥ ${BOUND_MEDIUM}): ${rate({ k: pb.filter((r) => (r.bestScriptSimilarity ?? 0) >= BOUND_MEDIUM).length, n: pb.length })}.`);
p();
p("No bound, weight, keyword list or prompt was changed for this run. Any proposal from these numbers goes to the progress log (docs/IMPLEMENTATION_PLAN.md §C) and needs the owner's decision; it must use tune data only.");
p();
p("## Not covered");
p("- Voice notes are synthetic: Sarvam Bulbul TTS renders of eval texts (scripts/render-voice.mts), one clean studio voice per language, no background noise, no real callers. Real recordings would be harder.");
p("- Screenshots are System.Drawing renders of a WhatsApp-like chat (no real-device photos of screens).");
p("- SEBI-number misread items with real registration numbers: not built yet (the SEBI snapshots are now pinned, so they can be).");
p("- Time to guardian alert (needs the guardian loop with real channels).");
writeFileSync(join(root, "eval/report.md"), L.join("\n") + "\n");
console.log(`eval: wrote eval/report.md (headline n=${H.length}; recall ${rate(hd.recall)}; FA/100 ${hd.falseAlarmsPer100 === null ? "n/a" : f1(hd.falseAlarmsPer100)})`);
