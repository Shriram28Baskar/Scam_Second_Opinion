// Renders the eval voice-note items (spec §12.1: "TTS audio" is a derived item) as MP3s from their parent
// item's text with Sarvam Bulbul (the TTS the bot itself uses, lib/voice/tts.ts). Synthetic eval text only
// (plan B4/B7: no real person's voice or message is sent).
//   npm run eval:voice            renders every voice item whose audio file is missing
//   npm run eval:voice -- --force re-renders all of them
// Writes eval/dataset/audio/<id>.mp3. Needs SARVAM_API_KEY, SARVAM_TTS_MODEL and a SARVAM_TTS_SPEAKER for
// each item's language; an item in a language without a speaker is reported and skipped, never voiced by
// another language's speaker. Keys are read from env and never printed.
/* global process, console */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { parseEnv } from "../lib/env";
import { sourceText } from "../lib/eval/dataset";
import { DATASET_DIR, loadEval } from "../lib/eval/load";
import { ttsEngine } from "../lib/voice/config";

const root = join(import.meta.dirname, "..");
const { values } = parseArgs({ options: { force: { type: "boolean", default: false } }, strict: true });
const ev = loadEval(root, { allowMissingAudio: true });
if (ev.errors.length) {
  console.error(`eval:voice: dataset invalid:\n  ${ev.errors.join("\n  ")}`);
  process.exit(1);
}
const tts = ttsEngine(parseEnv(process.env));
if (!tts) {
  console.error("eval:voice: set SARVAM_API_KEY, SARVAM_TTS_MODEL and SARVAM_TTS_SPEAKER");
  process.exit(1);
}
const byId = new Map(ev.items.map((i) => [i.id, i]));
let made = 0;
let failed = 0;
for (const it of ev.items.filter((i) => i.input_type === "voice")) {
  const out = join(root, DATASET_DIR, it.audio_path!);
  if (existsSync(out) && !values.force) continue;
  const text = sourceText(it, byId);
  if (it.lang !== "en" && it.lang !== "hi" && it.lang !== "ta") {
    console.error(`eval:voice: ${it.id}: no TTS voice for ${it.lang}`);
    failed++;
    continue;
  }
  const r = text ? await tts.synthesize(text, it.lang) : { ok: false as const, code: "NO_SOURCE_TEXT" };
  if (!r.ok) {
    console.error(`eval:voice: ${it.id}: ${r.code}`);
    failed++;
    continue;
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, r.bytes);
  made++;
  console.log(`eval:voice: ${it.id} (${it.lang}, ${r.bytes.byteLength} bytes, model ${tts.modelId})`);
}
console.log(`eval:voice: ${made} rendered, ${failed} failed`);
process.exit(failed ? 1 : 0);
