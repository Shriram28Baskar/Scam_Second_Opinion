// In-process ChannelStore: development, tests, and a single-instance fallback. On serverless each
// instance has its own memory, so production uses the Supabase store (processed_messages, chat_sessions).
import type { ChannelId, ChannelStore, ChatSession } from "./types";

const MAX_IDS = 50_000;
const MAX_SESSIONS = 10_000;

export class MemoryChannelStore implements ChannelStore {
  private readonly seen = new Map<string, number>();
  private readonly sessions = new Map<string, ChatSession>();

  constructor(
    private readonly sessionTtlMs = 24 * 3600_000,
    private readonly now: () => number = Date.now,
  ) {}

  async claimMessage(channel: ChannelId, messageId: string): Promise<boolean> {
    const key = `${channel}:${messageId}`;
    if (this.seen.has(key)) return false;
    if (this.seen.size >= MAX_IDS) this.seen.delete(this.seen.keys().next().value as string);
    this.seen.set(key, this.now());
    return true;
  }

  async getSession(userKey: string): Promise<ChatSession | null> {
    const s = this.sessions.get(userKey);
    if (!s) return null;
    if (this.now() - s.updatedAt > this.sessionTtlMs) {
      this.sessions.delete(userKey);
      return null;
    }
    return s;
  }

  async putSession(userKey: string, session: ChatSession): Promise<void> {
    if (!this.sessions.has(userKey) && this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value as string);
    this.sessions.set(userKey, { ...session, updatedAt: this.now() });
  }

  async deleteSession(userKey: string): Promise<void> {
    this.sessions.delete(userKey);
  }
}
