// LLM provider abstraction (§4.1). Providers return raw JSON text; schema
// validation happens in the caller so every provider is held to one schema.
// Model ids always come from env, never hardcoded.

export interface LlmRequest {
  system: string;
  input: string;
  jsonSchema: object;
  /** Optional inline image (screenshots, §6.1). Never stored by us; sent with store:false. */
  image?: { mimeType: "image/png" | "image/jpeg" | "image/webp"; base64: string };
}

export interface LlmResponse {
  text: string;
  provider: string;
  modelId: string;
}

export class LlmError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export interface LlmProvider {
  readonly name: string;
  readonly modelId: string;
  generateJson(req: LlmRequest): Promise<LlmResponse>;
}

/** Try each provider in order; throw the last error code when all fail. */
export async function generateWithFallback(providers: LlmProvider[], req: LlmRequest): Promise<LlmResponse> {
  if (providers.length === 0) throw new LlmError("MODEL_NOT_CONFIGURED");
  let last: LlmError = new LlmError("ALL_PROVIDERS_FAILED");
  for (const p of providers) {
    try {
      return await p.generateJson(req);
    } catch (e) {
      last = e instanceof LlmError ? e : new LlmError("PROVIDER_ERROR");
    }
  }
  throw last;
}
