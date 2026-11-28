// SupabaseChannelStore (fake PostgREST) and the store-failure paths of the chat core and webhooks.
import { beforeEach, describe, expect, it } from "vitest";
import { handleIncoming, type CoreDeps } from "../lib/channels/core";
import { MemoryChannelStore } from "../lib/channels/memoryStore";
import { ChannelStoreError, SupabaseChannelStore } from "../lib/channels/supabaseStore";
import type { ChannelStore } from "../lib/channels/types";
import { clearRdapCache } from "../lib/pipeline/checks/network";
import { clearTacticCache } from "../lib/pipeline/tactics";
import { resetRateLimits } from "../lib/server/rateLimit";
import { createServerSupabase } from "../lib/server/supabase";
import { deps } from "./helpers";

beforeEach(() => {
  clearTacticCache();
  clearRdapCache();
  resetRateLimits();
});

const KEY = "a".repeat(64);

function fakeRest(handler: (method: string, table: string, body: unknown, params: URLSearchParams) => Response) {
  const calls: { method: string; table: string; body: unknown }[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const table = url.pathname.replace("/rest/v1/", "");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? "GET", table, body });
    return handler(init?.method ?? "GET", table, body, url.searchParams);
  };
  return { db: createServerSupabase("https://p.supabase.co", "sb_secret_x", fetchImpl), calls };
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

describe("SupabaseChannelStore", () => {
  it("claim: insert succeeds once; a unique violation means duplicate; other errors throw", async () => {
    let n = 0;
    const { db, calls } = fakeRest(() => (++n === 1 ? new Response(null, { status: 201 }) : json({ code: "23505", message: "duplicate key" }, 409)));
    const s = new SupabaseChannelStore(db);
    expect(await s.claimMessage("whatsapp", "wamid.1")).toBe(true);
    expect(await s.claimMessage("whatsapp", "wamid.1")).toBe(false);
    expect(calls[0]).toMatchObject({ method: "POST", table: "processed_messages", body: { provider: "whatsapp", message_id: "wamid.1" } });
    const broken = new SupabaseChannelStore(fakeRest(() => json({ code: "08006", message: "down" }, 503)).db);
    await expect(broken.claimMessage("telegram", "u1")).rejects.toBeInstanceOf(ChannelStoreError);
  });
  it("sessions: expired rows read as none; upsert sets expiry; delete scoped to the key", async () => {
    const now = Date.parse("2026-11-28T10:00:00Z");
    const { db, calls } = fakeRest((method) => {
      if (method === "GET") return json([{ session: { lang: "ta", updatedAt: 1 }, expires_at: "2026-11-28T09:00:00Z" }]);
      return new Response(null, { status: 204 });
    });
    const s = new SupabaseChannelStore(db, 3600_000, () => now);
    expect(await s.getSession(KEY)).toBeNull();
    await s.putSession(KEY, { lang: "hi", updatedAt: 0 });
    const up = calls.find((c) => c.method === "POST")!;
    expect(up.body).toMatchObject({ user_key: KEY, session: { lang: "hi" }, expires_at: "2026-11-28T11:00:00.000Z" });
    await s.deleteSession(KEY);
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", table: "chat_sessions" });
  });
});

describe("store failures never block a reply", () => {
  const failing: ChannelStore = {
    claimMessage: async () => {
      throw new Error("down");
    },
    getSession: async () => {
      throw new Error("down");
    },
    putSession: async () => {
      throw new Error("down");
    },
    deleteSession: async () => {
      throw new Error("down");
    },
  };
  const d = (store: ChannelStore, events: Record<string, unknown>[]): CoreDeps => ({
    analyze: deps(),
    store,
    userKey: (c, u) => `${c}:${u}`,
    fetchMedia: async () => null,
    vision: [],
    limitPerHour: 30,
    log: (e) => events.push(e),
  });
  const msg = (text: string) => ({ channel: "whatsapp" as const, messageId: "m1", userId: "IN.1", replyTo: { kind: "bsuid" as const, value: "IN.1" }, kind: "text" as const, text });
  it("a check still gets its verdict when the session store is down", async () => {
    const events: Record<string, unknown>[] = [];
    const [out] = await handleIncoming(msg("Share the OTP to unblock your account"), d(failing, events));
    expect(out.text).toContain("This is a scam");
    expect(events.filter((e) => e.event === "session_store_failed").length).toBeGreaterThan(0);
  });
  it("'delete my data' never claims success when the delete failed", async () => {
    const [out] = await handleIncoming(msg("delete my data"), d(failing, []));
    expect(out.text).not.toContain("deleted");
    const [ok] = await handleIncoming(msg("delete my data"), d(new MemoryChannelStore(), []));
    expect(ok.text).toContain("deleted");
  });
});
