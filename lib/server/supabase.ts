// Server-only Supabase client using the secret key (bypasses RLS). Never import this from
// client components: the key would ship to the browser. Supabase also refuses secret keys
// sent with a browser User-Agent.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export function createServerSupabase(url: string, secretKey: string, fetchImpl?: FetchLike): SupabaseClient {
  return createClient(url, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: fetchImpl ? { fetch: fetchImpl } : undefined,
  });
}
