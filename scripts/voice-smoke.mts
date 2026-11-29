// Live voice smoke test (Day 4), for the owner once keys are in .env.local. Makes REAL provider calls.
//   npm run voice:smoke -- --file note.ogg                 STT (Sarvam < 30 s, else Gemini), then the pipeline
//   npm run voice:smoke -- --say "text" --lang ta --out reply.mp3      TTS only (Bulbul)
//   npm run voice:smoke -- --say "text" --lang hi --roundtrip          TTS → STT: what does STT hear? (V11 aid)
// Prints the transcript of YOUR file to this terminal only. Prints no keys. Use synthetic or your own
// audio, never someone else's private voice note.
/* global process, console, fetch */
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { parseEnv, supabaseServerKey } from "../lib/env";
import { analyze } from "../lib/pipeline";
import type { Language } from "../lib/pipeline/types";
import { GeminiProvider } from "../lib/llm/gemini";
import type { AnalyzeDeps } from "../lib/pipeline";
import { EMPTY_REGISTRY_STORE } from "../lib/pipeline/checks/registry";
import { safeHop } from "../lib/security/ssrf";
import { SupabaseRegistryStore } from "../lib/server/registryStore";
import { createServerSupabase } from "../lib/server/supabase";
import { sttEngines, ttsEngine } from "../lib/voice/config";
import { transcribeAudio } from "../lib/voice/stt";

const { values } = parseArgs({
  options: { file: { type: "string" }, say: { type: "string" }, lang: { type: "string", default: "en" }, out: { type: "string" }, roundtrip: { type: "boolean", default: false } },
  strict: true,
});
const env = parseEnv(process.env);
const lang = values.lang as Language;
if (!["en", "hi", "ta"].includes(lang)) {
  console.error("voice: --lang must be en, hi or ta");
  process.exit(1);
}

async function stt(bytes: Uint8Array): Promise<string | null> {
  const engines = sttEngines(env);
  console.log(`stt engines: ${engines.map((e) => `${e.name}(${e.modelId})`).join(" → ") || "none (set SARVAM_API_KEY + SARVAM_STT_MODEL and/or GEMINI_API_KEY + GEMINI_MODEL_STT)"}`);
  const started = Date.now();
  const out = await transcribeAudio(bytes, {}, engines);
  if (!out.ok) {
    console.log(`stt: FAILED code=${out.code} (${Date.now() - started} ms)`);
    return null;
  }
  console.log(`stt: ${out.provider}(${out.modelId}) fellBack=${out.fellBack} duration=${out.durationSeconds ?? "unknown"}s lang=${out.languageCode ?? "?"} (${Date.now() - started} ms)`);
  console.log(`transcript: ${out.text}`);
  return out.text;
}

if (values.file) {
  const text = await stt(new Uint8Array(readFileSync(values.file)));
  if (!text) process.exit(1);
  // Same wiring as lib/server/deps.ts (which also pulls in the channel adapters, so it isn't imported here).
  const key = supabaseServerKey(env);
  const models = [env.GEMINI_MODEL_FAST, env.GEMINI_MODEL_FALLBACK].filter((m, i, a): m is string => !!m && a.indexOf(m) === i);
  const deps: AnalyzeDeps = {
    providers: env.GEMINI_API_KEY && env.GEMINI_MODEL_FAST ? models.map((m) => new GeminiProvider(env.GEMINI_API_KEY as string, m)) : [],
    registry: env.SUPABASE_URL && key ? new SupabaseRegistryStore(createServerSupabase(env.SUPABASE_URL, key)) : EMPTY_REGISTRY_STORE,
    fetch: (input, init) => fetch(input, init),
    hop: safeHop,
    safeBrowsingKey: env.SAFE_BROWSING_API_KEY,
  };
  const r = await analyze({ text, origin: "stt" }, deps);
  console.log(`verdict: ${r.verdict} (floor ${r.floor.verdict}) emergency=${r.emergency} coverageComplete=${r.coverage.complete}`);
  console.log(`confirm question: ${r.pendingConfirmation?.length ? r.pendingConfirmation.map((i) => `${i.kind}:${i.value}`).join(", ") : "none"}`);
  process.exit(0);
}

if (values.say) {
  const tts = ttsEngine(env);
  if (!tts) {
    console.error("voice: set SARVAM_API_KEY, SARVAM_TTS_MODEL and SARVAM_TTS_SPEAKER in .env.local");
    process.exit(1);
  }
  const started = Date.now();
  const audio = await tts.synthesize(values.say, lang);
  if (!audio.ok) {
    console.log(`tts: FAILED code=${audio.code}`);
    process.exit(1);
  }
  console.log(`tts: ${audio.bytes.byteLength} bytes ${audio.mimeType} (${Date.now() - started} ms)`);
  if (values.out) {
    writeFileSync(values.out, audio.bytes);
    console.log(`wrote ${values.out}`);
  }
  if (values.roundtrip) {
    const heard = await stt(audio.bytes);
    console.log(`roundtrip: ${heard === null ? "STT failed" : heard.replace(/\s+/g, " ") === values.say.replace(/\s+/g, " ") ? "exact match" : "DIFFERS from the input text"}`);
  }
  process.exit(0);
}

console.error("voice: pass --file <audio> or --say <text> [--lang en|hi|ta] [--out reply.mp3] [--roundtrip]");
process.exit(1);
