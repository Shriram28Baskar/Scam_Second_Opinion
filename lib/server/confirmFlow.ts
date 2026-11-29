// One implementation of "the user answered the confirm question" (§6.3a.4), shared by the web
// endpoint and the chat channels: Yes → CONFIRMED; No → REJECTED (+ typed corrections, add-only);
// Skip → TIMED_OUT (the unconfirmed verdict stands and nothing is asked again).

import { analyze, type AnalyzeDeps } from "../pipeline";
import type { AnalysisResult, Confirmation, Language } from "../pipeline/types";
import { openCheckToken } from "../security/checkToken";

export type ConfirmAnswer = "yes" | "no" | "skip";

export type ConfirmOutcome =
  | { ok: true; result: AnalysisResult; text: string; lang?: Language; origin: "ocr" | "stt" }
  | { ok: false; code: "TOKEN_INVALID" | "TOKEN_EXPIRED" };

export async function resolveConfirmation(token: string, answer: ConfirmAnswer, corrections: string[] | undefined, deps: AnalyzeDeps, key: Buffer): Promise<ConfirmOutcome> {
  const opened = openCheckToken(token, key);
  if (!opened.ok) return { ok: false, code: opened.code };
  const state: Confirmation = answer === "yes" ? "CONFIRMED" : answer === "no" ? "REJECTED" : "TIMED_OUT";
  const confirmations = Object.fromEntries(opened.payload.pending.map((ref) => [ref, state]));
  const origin = opened.payload.origin ?? "ocr";
  const result = await analyze(
    { text: opened.payload.text, origin, supplementText: opened.payload.supplement, confirmations, corrections: answer === "no" ? corrections : undefined, language: opened.payload.lang },
    deps,
  );
  return { ok: true, result, text: opened.payload.text, lang: opened.payload.lang, origin };
}
