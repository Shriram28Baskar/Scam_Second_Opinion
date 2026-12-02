// Re-alert tick (spec §7.2: re-alert after 10 minutes on an unacted emergency). An external
// scheduler calls POST with "Authorization: Bearer <GUARDIAN_TICK_SECRET>" about once a minute.
// The webhooks also tick opportunistically, so this is the belt to their braces. No scheduler is
// configured in the repo: choosing one (Vercel Schedules or another) is an owner decision.
import { getEnv } from "../../../../lib/env";
import { guardianService, retentionJob } from "../../../../lib/server/deps";
import { tickResponse } from "../../../../lib/server/guardianTick";

export async function POST(request: Request): Promise<Response> {
  const env = getEnv();
  return tickResponse(request, env.GUARDIAN_TICK_SECRET, guardianService(env), retentionJob(env) ?? undefined);
}
