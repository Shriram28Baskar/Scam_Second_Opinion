// POST /api/check — web paste checker (spec §4 architecture, P1 #13 fallback).
import { getEnv } from "../../../lib/env";
import { handleCheck } from "../../../lib/server/checkHandler";
import { checkOptions, serverDeps } from "../../../lib/server/deps";

// POST /api/check: JSON {text, language?} or multipart/form-data {image, language?} (screenshots, §6.1).
export async function POST(request: Request): Promise<Response> {
  const env = getEnv();
  return handleCheck(request, serverDeps(), env.CHECK_RATE_LIMIT_PER_HOUR, checkOptions(env));
}
