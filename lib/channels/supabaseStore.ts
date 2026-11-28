// ChannelStore on Supabase (0001 processed_messages, 0003 chat_sessions). Server-only (secret key).
// Errors throw. The webhook decides what to do on failure: process anyway, since a duplicate reply
// is better than silence for an elder.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ChannelId, ChannelStore, ChatSession } from "./types";

export class ChannelStoreError extends Error {
  constructor(readonly op: string) {
    super(`channel store: ${op} failed`);
  }
}

const UNIQUE_VIOLATION = "23505";

export class SupabaseChannelStore implements ChannelStore {
  constructor(
    private readonly db: SupabaseClient,
    private readonly sessionTtlMs = 24 * 3600_000,
    private readonly now: () => number = Date.now,
  ) {}

  async claimMessage(channel: ChannelId, messageId: string): Promise<boolean> {
    const { error } = await this.db.from("processed_messages").insert({ provider: channel, message_id: messageId.slice(0, 256) });
    if (!error) return true;
    if (error.code === UNIQUE_VIOLATION) return false;
    throw new ChannelStoreError("claimMessage");
  }

  async getSession(userKey: string): Promise<ChatSession | null> {
    const { data, error } = await this.db.from("chat_sessions").select("session, expires_at").eq("user_key", userKey).limit(1);
    if (error || !Array.isArray(data)) throw new ChannelStoreError("getSession");
    const row = data[0] as { session: ChatSession; expires_at: string } | undefined;
    if (!row || Date.parse(row.expires_at) < this.now()) return null;
    return row.session;
  }

  async putSession(userKey: string, session: ChatSession): Promise<void> {
    const now = this.now();
    const { error } = await this.db
      .from("chat_sessions")
      .upsert({ user_key: userKey, session: { ...session, updatedAt: now }, updated_at: new Date(now).toISOString(), expires_at: new Date(now + this.sessionTtlMs).toISOString() }, { onConflict: "user_key" });
    if (error) throw new ChannelStoreError("putSession");
  }

  async deleteSession(userKey: string): Promise<void> {
    const { error } = await this.db.from("chat_sessions").delete().eq("user_key", userKey);
    if (error) throw new ChannelStoreError("deleteSession");
  }
}
