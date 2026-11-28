// POST /api/check/confirm: the answer to "I read X from your screenshot, is that right?" (§6.3a.4).
import { getEnv } from "../../../../lib/env";
import { handleConfirm } from "../../../../lib/server/checkHandler";
import { checkOptions, serverDeps } from "../../../../lib/server/deps";

export async function POST(request: Request): Promise<Response> {
  const env = getEnv();
  return handleConfirm(request, serverDeps(), env.CHECK_RATE_LIMIT_PER_HOUR, checkOptions(env));
}
