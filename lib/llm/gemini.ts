// Gemini Interactions API over REST (no SDK dependency).
// Request shape per https://aistudio.google.com/docs/structured-output.md
// (POST /v1beta/interactions, x-goog-api-key, response_format with a JSON schema).
// The response shape is not documented on those pages, so extraction is
// defensive and FAILS CLOSED: an unrecognised response is an error, which makes
// tactic_analysis coverage incomplete (it can only raise the verdict).
// store:false — forwarded content is not retained by the provider's interaction store.

import { LlmError, type LlmProvider, type LlmRequest, type LlmResponse } from "./provider";

export const INTERACTIONS_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";
const ENDPOINT = INTERACTIONS_ENDPOINT;
const TIMEOUT_MS = 12_000;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function collectText(node: unknown): string | null {
  if (!node || typeof node !== "object") return null;
  const obj = node as Record<string, unknown>;
  if (typeof obj.output_text === "string") return obj.output_text;
  if (typeof obj.outputText === "string") return obj.outputText;
  const steps = (obj.steps ?? obj.outputs) as unknown;
  if (Array.isArray(steps)) {
    const outputs = steps.filter((s) => s && typeof s === "object" && ((s as Record<string, unknown>).type === "model_output" || (s as Record<string, unknown>).type === "text"));
    for (let i = outputs.length - 1; i >= 0; i--) {
      const s = outputs[i] as Record<string, unknown>;
      if (typeof s.text === "string") return s.text;
      if (Array.isArray(s.content)) {
        const texts = s.content.filter((c) => c && typeof c === "object" && (c as Record<string, unknown>).type === "text").map((c) => (c as Record<string, unknown>).text);
        if (texts.length && texts.every((t) => typeof t === "string")) return (texts as string[]).join("");
      }
    }
  }
  return null;
}

export function extractInteractionText(body: unknown): string {
  const text = collectText(body);
  if (text === null) throw new LlmError("SCHEMA_INVALID");
  return text;
}

export class GeminiProvider implements LlmProvider {
  readonly name = "gemini";
  readonly modelId: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;
  constructor(apiKey: string, modelId: string, fetchImpl: FetchLike = fetch) {
    this.apiKey = apiKey;
    this.modelId = modelId;
    this.fetchImpl = fetchImpl;
  }

  async generateJson(req: LlmRequest): Promise<LlmResponse> {
    let res: Response;
    try {
      res = await this.fetchImpl(ENDPOINT, {
        method: "POST",
        headers: { "x-goog-api-key": this.apiKey, "content-type": "application/json" },
        body: JSON.stringify({
          model: this.modelId,
          system_instruction: req.system,
          // Inline image: [{type:"text"}, {type:"image", data, mime_type}] per the image-understanding docs.
          input: req.image
            ? [
                { type: "text", text: req.input },
                { type: "image", data: req.image.base64, mime_type: req.image.mimeType },
              ]
            : req.input,
          store: false,
          response_format: { type: "text", mime_type: "application/json", schema: req.jsonSchema },
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw new LlmError(e instanceof Error && e.name === "TimeoutError" ? "TIMEOUT" : "TRANSPORT_ERROR");
    }
    if (res.status === 429) throw new LlmError("RATE_LIMITED");
    if (!res.ok) throw new LlmError(`HTTP_${res.status}`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new LlmError("SCHEMA_INVALID");
    }
    return { text: extractInteractionText(body), provider: this.name, modelId: this.modelId };
  }
}
