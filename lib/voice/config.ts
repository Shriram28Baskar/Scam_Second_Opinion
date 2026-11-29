// Voice wiring from validated env (no channel imports, so scripts can use it too). Model ids come
// from env only (spec §4.1).
import type { Env } from "../env";
import { GeminiStt, SarvamStt, type SttEngine } from "./stt";
import { parseSpeakerSpec } from "./speakers";
import { SarvamTts } from "./tts";

/** Voice-note engines in routing order (plan §A8): Sarvam REST (< 30 s), then Gemini audio. */
export function sttEngines(env: Env): SttEngine[] {
  const engines: SttEngine[] = [];
  if (env.SARVAM_API_KEY && env.SARVAM_STT_MODEL) engines.push(new SarvamStt(env.SARVAM_API_KEY, env.SARVAM_STT_MODEL));
  if (env.GEMINI_API_KEY && env.GEMINI_MODEL_STT) engines.push(new GeminiStt(env.GEMINI_API_KEY, env.GEMINI_MODEL_STT));
  return engines;
}

/** Bulbul TTS when the key, a model id and at least one speaker are set; otherwise null (text only). */
export function ttsEngine(env: Env): SarvamTts | null {
  const speakers = env.SARVAM_TTS_SPEAKER ? parseSpeakerSpec(env.SARVAM_TTS_SPEAKER) : null;
  if (!env.SARVAM_API_KEY || !env.SARVAM_TTS_MODEL || !speakers) return null;
  return new SarvamTts(env.SARVAM_API_KEY, env.SARVAM_TTS_MODEL, speakers);
}

/** VOICE_REPLIES: "1" → voice notes get voice replies; "all" → every verdict. Off without TTS. */
export function voiceRepliesMode(env: Env): "off" | "voice" | "all" {
  if (!ttsEngine(env)) return "off";
  return env.VOICE_REPLIES === "all" ? "all" : env.VOICE_REPLIES === "1" ? "voice" : "off";
}
