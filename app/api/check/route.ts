// POST /api/check — web paste checker (spec §4 architecture, P1 #13 fallback).
import { getEnv } from "../../../lib/env";
import { handleCheck } from "../../../lib/server/checkHandler";
import { serverDeps } from "../../../lib/server/deps";

export async function POST(request: Request): Promise<Response> {
  return handleCheck(request, serverDeps(), getEnv().CHECK_RATE_LIMIT_PER_HOUR);
}
