// Tune-partition-only analysis of the SCRIPT_SIMILARITY bounds (§12.1a.2, U12):
//   node --import ./scripts/ts-hooks.mjs scripts/tune-similarity.mts
// Reads the eval embedding cache only (run `npm run eval` first); no API calls. Test items are filtered out
// BEFORE any similarity is computed, so nothing here can be tuned on test. Prints distributions and a
// threshold sweep; it changes no bound. Benign labels are as authored until the owner's review.
/* global console */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sourceText } from "../lib/eval/dataset";
import { loadEval } from "../lib/eval/load";
import { decodeVector } from "../lib/scripts/matcher";
import { COMPILED_LIBRARY } from "../lib/server/scripts";

const root = join(import.meta.dirname, "..");
const ev = loadEval(root);
const byId = new Map(ev.items.map((i) => [i.id, i]));
const tune = ev.items.filter((i) => ev.split.groups[i.source_group] === "tune");
const edir = join(root, "eval/.cache/eval-v1/embed");
const map: Record<string, string> = Object.assign({}, ...readdirSync(edir).map((f) => JSON.parse(readFileSync(join(edir, f), "utf8"))));
const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const lib = COMPILED_LIBRARY.rows.map((r) => ({ v: decodeVector(r.vector), type: r.scam_type }));
const dot = (a: Float32Array, b: Float32Array) => a.reduce((s, x, i) => s + x * b[i], 0);
const rows: { id: string; set: string; label: string; conf: boolean; lang: string; best: number; type: string | null; matchType: string }[] = [];
let missing = 0;
for (const it of tune) {
  const t = (sourceText(it, byId) ?? "").slice(0, 2000);
  const enc = map[sha(t)];
  if (!enc) { missing++; continue; }
  const v = decodeVector(enc);
  let best = -1, mt = "";
  for (const l of lib) { const s = dot(v, l.v); if (s > best) { best = s; mt = l.type; } }
  rows.push({ id: it.id, set: it.set, label: it.label, conf: it.label_provenance !== "pending:owner", lang: it.lang, best, type: it.scam_type, matchType: mt });
}
// Media items share their parent's source text: count each source text once.
const uniq = new Map<string, typeof rows[0]>();
for (const r of rows) { const it = byId.get(r.id); const key = it?.derived_from ?? r.id; if (!uniq.has(key)) uniq.set(key, r); }
const U = [...uniq.values()];
const q = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : NaN; };
const f = (x: number) => x.toFixed(3);
const scam = U.filter((r) => r.label === "scam"), benign = U.filter((r) => r.label === "benign");
console.log(`tune items ${tune.length}, embedded ${rows.length}, missing ${missing}, unique source texts ${U.length} (scam ${scam.length}: ${scam.filter(r=>r.set==="novel").length} novel; benign ${benign.length}: confirmed ${benign.filter(r=>r.conf).length})`);
for (const [n, xs] of [["scam (library types)", scam.filter(r=>r.set!=="novel")], ["scam (novel, held-out types)", scam.filter(r=>r.set==="novel")], ["benign (as authored)", benign]] as const) {
  const s = xs.map((r) => r.best);
  console.log(`${n}: n=${s.length} min ${f(Math.min(...s))} p10 ${f(q(s,10))} p25 ${f(q(s,25))} p50 ${f(q(s,50))} p75 ${f(q(s,75))} p90 ${f(q(s,90))} max ${f(Math.max(...s))}`);
}
console.log("threshold sweep (share at or above):");
console.log("thr  | scam(lib) | scam(novel) | benign");
for (let t = 0.75; t <= 0.951; t += 0.01) {
  const at = (xs: typeof U) => `${xs.filter((r) => r.best >= t).length}/${xs.length}`;
  console.log(`${t.toFixed(2)} | ${at(scam.filter(r=>r.set!=="novel")).padEnd(9)} | ${at(scam.filter(r=>r.set==="novel")).padEnd(11)} | ${at(benign)}`);
}
console.log("top benign:"); for (const r of benign.sort((a,b)=>b.best-a.best).slice(0,6)) console.log(" ", r.id, r.lang, f(r.best), "->", r.matchType);
console.log("lowest library-type scams:"); for (const r of scam.filter(r=>r.set!=="novel").sort((a,b)=>a.best-b.best).slice(0,6)) console.log(" ", r.id, r.lang, r.type, f(r.best), "->", r.matchType);
