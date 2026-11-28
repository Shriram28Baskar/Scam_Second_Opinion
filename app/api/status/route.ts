// GET /api/status — which integrations are configured (booleans only, no secrets).
import { integrationStatus } from "../../../lib/env";

export async function GET(): Promise<Response> {
  return Response.json(integrationStatus(), { headers: { "cache-control": "no-store" } });
}
