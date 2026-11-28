-- 0003_chat_sessions.sql: short-lived chat state for the WhatsApp/Telegram channels (plan Day 3).
-- NOT APPLIED until the owner approves.
--
-- One row per chat user, keyed by HMAC(USER_ID_HMAC_KEY, channel:user id), never the raw id.
-- session jsonb holds only:
--   lang                  reply-language preference
--   pendingToken          the AES-256-GCM confirm token (opaque to the database)
--   awaitingCorrection    boolean
--   more                  the redacted "Tell me more" text for the last verdict
-- Rows expire (expires_at) and are deleted by purge_expired_chat_state(). No raw message text is stored.

begin;

create table chat_sessions (
  user_key text primary key check (user_key ~ '^[0-9a-f]{64}$'),
  session jsonb not null check (jsonb_typeof(session) = 'object' and pg_column_size(session) < 65536),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index chat_sessions_expires on chat_sessions (expires_at);
create index processed_messages_received on processed_messages (received_at);

-- Retention (§11): expired sessions and idempotency keys older than p_keep_ids.
create function purge_expired_chat_state(p_keep_ids interval default interval '7 days') returns jsonb
language plpgsql security invoker set search_path = public as $$
declare v_sessions int; v_ids int;
begin
  delete from chat_sessions where expires_at < now();
  get diagnostics v_sessions = row_count;
  delete from processed_messages where received_at < now() - p_keep_ids;
  get diagnostics v_ids = row_count;
  return jsonb_build_object('sessions', v_sessions, 'processed_messages', v_ids);
end $$;

alter table chat_sessions enable row level security;
revoke all on chat_sessions from anon, authenticated;
revoke all on function purge_expired_chat_state(interval) from public, anon, authenticated;
grant execute on function purge_expired_chat_state(interval) to service_role;

commit;
