-- 0001_core.sql: core tables (spec §8), adapted per docs/IMPLEMENTATION_PLAN.md §A1/§A2.
-- NOT APPLIED until the owner approves (plan §B1, §B2).
--
-- Deviations from the §8 sketch (each needs owner sign-off):
--   * users: no raw channel id. channel_user_key = HMAC-SHA256(USER_ID_HMAC_KEY, channel:id) for lookup;
--     channel_address_enc = AES-256-GCM ciphertext of the sendable address (WhatsApp BSUID or wa_id,
--     Telegram chat id), encrypted by the server with ADDRESS_ENC_KEY. Keys never reach the database.
--     callback_phone_enc holds the elder's own phone number ONLY if they shared it for the guardian's
--     "Call" button (WhatsApp may omit phone numbers from webhooks since 2026, §A2).
--   * circle_members: invite_code_hash / invited_at / accepted_at, and status 'revoked' (guardian removal).
--   * alerts: latency_ms and attempt (re-alerts, §7.2).
--   * processed_messages (webhook idempotency, §5.4) and rate_limits (durable limiter) from plan v1.
--   * scam_scripts, indicators and user_baseline are deferred to 0003/0004 with the features that use them.
-- Every table: RLS on, no policies, explicit revokes from anon/authenticated. Only the server's secret key
-- (service_role) reads or writes. Guardian-dashboard policies come with the dashboard (P1).

begin;

create table users (
  id uuid primary key default gen_random_uuid(),
  channel text not null check (channel in ('whatsapp','telegram','web')),
  channel_user_key text not null check (channel_user_key ~ '^[0-9a-f]{64}$'),   -- HMAC hex, never the raw id
  channel_address_enc text,                                                      -- AES-GCM ciphertext (server key)
  callback_phone_enc text,                                                       -- only with explicit consent (§7.1)
  display_name text check (display_name is null or length(display_name) <= 60),  -- what the elder wants to be called
  lang text not null default 'en' check (lang in ('en','hi','ta')),
  created_at timestamptz not null default now(),
  unique (channel, channel_user_key)
);

create table circles (
  id uuid primary key default gen_random_uuid(),
  elder_id uuid not null references users(id) on delete cascade,
  alert_policy text not null default 'ALWAYS_HIGH'
    check (alert_policy in ('ALWAYS_HIGH','ASK_ME_FIRST','ONLY_EMERGENCY')),
  emergency_override boolean not null default true,
  share_raw_content boolean not null default false,
  consent_at timestamptz,
  consent_version text,
  unique (elder_id)
);

create table circle_members (
  circle_id uuid not null references circles(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role text not null check (role in ('guardian','member')),
  status text not null check (status in ('invited','active','declined','revoked')),
  priority int not null default 1,
  invite_code_hash text check (invite_code_hash is null or invite_code_hash ~ '^[0-9a-f]{64}$'),
  invited_at timestamptz,
  accepted_at timestamptz,
  primary key (circle_id, user_id)
);
create unique index circle_members_invite_code on circle_members (invite_code_hash) where invite_code_hash is not null;

create table cases (
  id uuid primary key default gen_random_uuid(),
  elder_id uuid references users(id),
  scam_type text,
  verdict text,
  max_score int,
  entity_keys text[] not null default '{}',
  status text not null default 'open' check (status in ('open','closed')),
  opened_at timestamptz not null default now(),
  updated_at timestamptz
);
create index cases_entity_keys on cases using gin (entity_keys);

create table checks (
  id uuid primary key default gen_random_uuid(),
  case_id uuid references cases(id),
  user_id uuid references users(id),
  channel_message_id text unique,                -- idempotency (§5.4)
  input_type text check (input_type in ('text','image','audio','document','contacts','web')),
  lang text,
  forwarded boolean,
  text_redacted text,                            -- redacted excerpt only; never raw text (§11)
  verdict text,
  score int,                                     -- renamed risk_score by 0002
  confidence real,                               -- renamed llm_self_confidence by 0002 (evaluation only)
  emergency boolean,
  evidence jsonb,
  tactics jsonb,
  model_info jsonb,
  latency_ms int,
  created_at timestamptz not null default now(),
  expires_at timestamptz                         -- retention (§11)
);
create index checks_user_created on checks (user_id, created_at desc);
create index checks_expires on checks (expires_at) where expires_at is not null;

create table alerts (
  id uuid primary key default gen_random_uuid(),
  case_id uuid references cases(id),
  check_id uuid references checks(id) on delete set null,
  guardian_id uuid references users(id),
  level text check (level in ('URGENT','HIGH','INFO')),
  attempt int not null default 1 check (attempt >= 1),
  sent_at timestamptz,
  delivered_at timestamptz,
  acted_at timestamptz,
  action text,
  latency_ms int                                 -- check received → alert sent (§7.2 metric)
);
create index alerts_case on alerts (case_id);

-- §8 registry tables; 0002 makes them snapshot-scoped.
create table registry_sebi (
  reg_no text primary key,
  name text,
  category text,
  valid_from date,
  valid_to date,
  snapshot_date date
);
create table registry_rbi_alert (
  name text,
  website text,
  snapshot_date date
);

-- Webhook idempotency: Meta and Telegram retry deliveries (§5.4).
create table processed_messages (
  provider text not null check (provider in ('whatsapp','telegram')),
  message_id text not null check (length(message_id) between 1 and 256),
  received_at timestamptz not null default now(),
  primary key (provider, message_id)
);

-- Durable fixed-window rate limiter (replaces the per-instance in-memory limiter).
create table rate_limits (
  key text not null check (length(key) between 1 and 128),   -- a keyed hash, never a raw IP or id
  window_start timestamptz not null,
  count int not null default 0 check (count >= 0),
  primary key (key, window_start)
);

-- Atomic hit: returns true while the caller is within p_limit for the current window.
create function rate_limit_hit(p_key text, p_window_seconds int, p_limit int) returns boolean
language plpgsql security invoker set search_path = public as $$
declare v_window timestamptz; v_count int;
begin
  if p_window_seconds <= 0 or p_limit <= 0 then
    raise exception 'invalid rate limit parameters';
  end if;
  v_window := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  insert into rate_limits (key, window_start, count) values (p_key, v_window, 1)
  on conflict (key, window_start) do update set count = rate_limits.count + 1
  returning count into v_count;
  return v_count <= p_limit;
end $$;

-- ───────────────────────── Least privilege ─────────────────────────
alter table users              enable row level security;
alter table circles            enable row level security;
alter table circle_members     enable row level security;
alter table cases              enable row level security;
alter table checks             enable row level security;
alter table alerts             enable row level security;
alter table registry_sebi      enable row level security;
alter table registry_rbi_alert enable row level security;
alter table processed_messages enable row level security;
alter table rate_limits        enable row level security;

revoke all on users, circles, circle_members, cases, checks, alerts,
              registry_sebi, registry_rbi_alert, processed_messages, rate_limits
  from anon, authenticated;
revoke all on function rate_limit_hit(text, int, int) from public, anon, authenticated;
grant execute on function rate_limit_hit(text, int, int) to service_role;

commit;
