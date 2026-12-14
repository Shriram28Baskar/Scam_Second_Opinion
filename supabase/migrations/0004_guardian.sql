-- 0004_guardian.sql: guardian loop and golden hour (spec §7.1, §7.2, §7.5, §8, §11; plan Day 5).
-- NOT APPLIED until the owner approves. Builds on the §8 tables in 0001 (users, circles,
-- circle_members, alerts), which are not applied anywhere yet either.
--
-- Design:
--   * Every operation the app performs is a function below (security invoker, executable by
--     service_role only). The server's GuardianStore calls them through PostgREST RPC, and the PGlite
--     DB tests call the very same functions, so the tested SQL is the production SQL.
--   * Users get a row only when they join a circle (an elder who creates an invite, a guardian who
--     accepts one). Plain checkers leave no user row (§11 purpose limitation).
--   * Identifiers: users.channel_user_key = HMAC(USER_ID_HMAC_KEY, ...); channel_address_enc and
--     callback_phone_enc are AES-256-GCM ciphertext made by the server (ADDRESS_ENC_KEY). The
--     database never sees a plaintext address, phone number or key.
--   * invites: single-use codes, stored only as an HMAC (code_hash), expiring (24 h by default).
--     0001's circle_members.invite_code_hash is not used: a guardian has no users row until accepting.
--   * alerts: one row per (guardian, attempt). All rows raised by one event share incident_id;
--     acting on any of them stops re-alerts for the incident. content holds the rendered, redacted
--     alert (never raw forwarded text unless circles.share_raw_content). provider_message_id links
--     WhatsApp status webhooks (delivered_at) and template quick-reply taps (context.id) to the row.
--   * Deletion (§11 "delete my data"): deleting a users row cascades to the circle, its members,
--     invites and alerts (elder), or to the memberships and alerts (guardian).

begin;

-- ───────────────────────── Columns ─────────────────────────
alter table users add column last_inbound_at timestamptz;   -- WhatsApp 24-hour customer service window
alter table users add constraint users_display_name_plain check (display_name is null or display_name !~ '[[:cntrl:]]');

alter table circles add column created_at timestamptz not null default now();
alter table circles add column consent_revoked_at timestamptz;  -- "stop alerts" (§11)

alter table circle_members add constraint circle_members_priority_pos check (priority >= 1);

alter table alerts add column incident_id uuid not null default gen_random_uuid();
alter table alerts add column circle_id uuid references circles(id) on delete cascade;
alter table alerts add column channel text check (channel in ('whatsapp','telegram'));
alter table alerts add column mode text check (mode in ('freeform','template'));
alter table alerts add column provider_message_id text check (provider_message_id is null or length(provider_message_id) between 1 and 256);
alter table alerts add column error_code int;
alter table alerts add column content jsonb not null default '{}'::jsonb
  check (jsonb_typeof(content) = 'object' and pg_column_size(content) < 32768);
alter table alerts add column realert_claimed_at timestamptz;
alter table alerts add column created_at timestamptz not null default now();
alter table alerts add constraint alerts_action_known check (action is null or action in ('handling','details'));
-- A guardian's deletion must remove their alerts (0001 had no cascade).
alter table alerts drop constraint alerts_guardian_id_fkey;
alter table alerts add constraint alerts_guardian_id_fkey foreign key (guardian_id) references users(id) on delete cascade;
create unique index alerts_provider_message on alerts (provider_message_id) where provider_message_id is not null;
create index alerts_incident on alerts (incident_id);
create index alerts_realert_due on alerts (sent_at) where level = 'URGENT' and attempt = 1 and realert_claimed_at is null and acted_at is null;

create table invites (
  code_hash text primary key check (code_hash ~ '^[0-9a-f]{64}$'),
  circle_id uuid not null references circles(id) on delete cascade,
  status text not null default 'open' check (status in ('open','accepted','declined','superseded')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  used_by uuid references users(id) on delete set null,
  check (expires_at > created_at)
);
create index invites_circle on invites (circle_id);

-- ───────────────────────── Functions ─────────────────────────

-- A user row for someone joining a circle. Refreshes the sendable address and the window clock.
create function g_ensure_user(p_channel text, p_key text, p_address_enc text, p_name text, p_lang text, p_now timestamptz)
returns uuid language plpgsql security invoker set search_path = public as $$
declare v_id uuid;
begin
  insert into users (channel, channel_user_key, channel_address_enc, display_name, lang, last_inbound_at)
  values (p_channel, p_key, p_address_enc, nullif(p_name, ''), coalesce(p_lang, 'en'), p_now)
  on conflict (channel, channel_user_key) do update
    set channel_address_enc = excluded.channel_address_enc,
        display_name = coalesce(excluded.display_name, users.display_name),
        lang = coalesce(p_lang, users.lang),
        last_inbound_at = greatest(users.last_inbound_at, p_now)
  returning id into v_id;
  return v_id;
end $$;

-- Every inbound message: update only EXISTING users (circle participants). Returns the id or null.
create function g_touch_user(p_channel text, p_key text, p_address_enc text, p_name text, p_lang text, p_now timestamptz)
returns uuid language plpgsql security invoker set search_path = public as $$
declare v_id uuid;
begin
  update users set channel_address_enc = p_address_enc,
                   display_name = coalesce(nullif(p_name, ''), display_name),
                   lang = coalesce(p_lang, lang),
                   last_inbound_at = greatest(last_inbound_at, p_now)
   where channel = p_channel and channel_user_key = p_key
  returning id into v_id;
  return v_id;
end $$;

create function g_find_user(p_channel text, p_key text) returns uuid
language sql stable security invoker set search_path = public as $$
  select id from users where channel = p_channel and channel_user_key = p_key
$$;

-- New invite for the elder's circle (created on first use). Older open invites are superseded,
-- so at most one code is live per circle. At most p_max_guardians active guardians.
create function g_create_invite(p_elder uuid, p_code_hash text, p_now timestamptz, p_expires timestamptz, p_max_guardians int)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare v_circle uuid; v_active int;
begin
  insert into circles (elder_id) values (p_elder) on conflict (elder_id) do nothing;
  select id into v_circle from circles where elder_id = p_elder;
  select count(*) into v_active from circle_members where circle_id = v_circle and status = 'active';
  if v_active >= p_max_guardians then
    return jsonb_build_object('ok', false, 'reason', 'circle_full');
  end if;
  update invites set status = 'superseded' where circle_id = v_circle and status = 'open';
  insert into invites (code_hash, circle_id, created_at, expires_at) values (p_code_hash, v_circle, p_now, p_expires);
  return jsonb_build_object('ok', true, 'circle_id', v_circle);
end $$;

-- What the guardian sees before accepting. Never reveals anything for a dead code.
create function g_peek_invite(p_code_hash text, p_now timestamptz) returns jsonb
language plpgsql stable security invoker set search_path = public as $$
declare v record;
begin
  select i.status, i.expires_at, u.display_name, u.lang, u.id as elder_id into v
    from invites i join circles c on c.id = i.circle_id join users u on u.id = c.elder_id
   where i.code_hash = p_code_hash;
  if not found or v.status <> 'open' or v.expires_at <= p_now then
    return jsonb_build_object('ok', false);
  end if;
  return jsonb_build_object('ok', true, 'elder_name', v.display_name, 'elder_lang', v.lang, 'elder_id', v.elder_id);
end $$;

-- Atomic, single-use acceptance (row lock on the invite).
create function g_accept_invite(p_code_hash text, p_guardian uuid, p_now timestamptz, p_max_guardians int)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare v_inv invites; v_elder uuid; v_active int; v_priority int; v_prev text;
begin
  select * into v_inv from invites where code_hash = p_code_hash for update;
  if not found or v_inv.status <> 'open' or v_inv.expires_at <= p_now then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  select elder_id into v_elder from circles where id = v_inv.circle_id;
  if v_elder = p_guardian then
    return jsonb_build_object('ok', false, 'reason', 'self');
  end if;
  select status into v_prev from circle_members where circle_id = v_inv.circle_id and user_id = p_guardian;
  if v_prev = 'active' then
    return jsonb_build_object('ok', false, 'reason', 'already');
  end if;
  select count(*), coalesce(max(priority), 0) + 1 into v_active, v_priority
    from circle_members where circle_id = v_inv.circle_id and status = 'active';
  if v_active >= p_max_guardians then
    return jsonb_build_object('ok', false, 'reason', 'circle_full');
  end if;
  insert into circle_members (circle_id, user_id, role, status, priority, invited_at, accepted_at)
  values (v_inv.circle_id, p_guardian, 'guardian', 'active', v_priority, v_inv.created_at, p_now)
  on conflict (circle_id, user_id) do update
    set status = 'active', priority = excluded.priority, invited_at = excluded.invited_at, accepted_at = excluded.accepted_at;
  update invites set status = 'accepted', used_at = p_now, used_by = p_guardian where code_hash = p_code_hash;
  return jsonb_build_object('ok', true, 'circle_id', v_inv.circle_id, 'elder_id', v_elder, 'priority', v_priority);
end $$;

create function g_decline_invite(p_code_hash text, p_guardian uuid, p_now timestamptz) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare v_elder uuid;
begin
  update invites i set status = 'declined', used_at = p_now, used_by = p_guardian
   where i.code_hash = p_code_hash and i.status = 'open' and i.expires_at > p_now
  returning (select elder_id from circles c where c.id = i.circle_id) into v_elder;
  if v_elder is null then return jsonb_build_object('ok', false); end if;
  return jsonb_build_object('ok', true, 'elder_id', v_elder);
end $$;

-- The elder's circle with its active guardians (priority order). Addresses stay ciphertext.
create function g_circle_for_elder(p_elder uuid) returns jsonb
language sql stable security invoker set search_path = public as $$
  select case when c.id is null then null else jsonb_build_object(
    'circle_id', c.id,
    'alert_policy', c.alert_policy,
    'emergency_override', c.emergency_override,
    'share_raw_content', c.share_raw_content,
    'consent_at', c.consent_at,
    'consent_version', c.consent_version,
    'elder_name', e.display_name,
    'elder_lang', e.lang,
    'elder_channel', e.channel,
    'elder_address_enc', e.channel_address_enc,
    'callback_phone_enc', e.callback_phone_enc,
    'guardians', coalesce((
      select jsonb_agg(jsonb_build_object(
               'user_id', u.id, 'channel', u.channel, 'address_enc', u.channel_address_enc,
               'name', u.display_name, 'lang', u.lang, 'last_inbound_at', u.last_inbound_at,
               'priority', m.priority) order by m.priority)
        from circle_members m join users u on u.id = m.user_id
       where m.circle_id = c.id and m.status = 'active'), '[]'::jsonb)
  ) end
  from users e left join circles c on c.elder_id = e.id
  where e.id = p_elder
$$;

-- Consent (§7.1 step 4): policy, override, raw sharing, the policy text version, consent_at.
create function g_set_policy(p_elder uuid, p_policy text, p_override boolean, p_share_raw boolean, p_version text, p_now timestamptz)
returns boolean language plpgsql security invoker set search_path = public as $$
begin
  update circles set alert_policy = p_policy, emergency_override = p_override, share_raw_content = p_share_raw,
                     consent_at = p_now, consent_version = p_version, consent_revoked_at = null
   where elder_id = p_elder;
  return found;
end $$;

create function g_set_callback_phone(p_elder uuid, p_phone_enc text) returns boolean
language plpgsql security invoker set search_path = public as $$
begin
  update users set callback_phone_enc = p_phone_enc where id = p_elder;
  return found;
end $$;

-- "stop alerts" (§11): as an elder, withdraw consent; as a guardian, leave every circle.
-- Returns who should be told (ciphertext addresses only).
create function g_stop_alerts(p_user uuid, p_now timestamptz) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare v_guardians jsonb; v_elders jsonb; v_was_elder boolean;
begin
  select coalesce(jsonb_agg(jsonb_build_object('channel', u.channel, 'address_enc', u.channel_address_enc, 'lang', u.lang)), '[]'::jsonb)
    into v_guardians
    from circles c join circle_members m on m.circle_id = c.id and m.status = 'active' join users u on u.id = m.user_id
   where c.elder_id = p_user and c.consent_at is not null;
  update circles set consent_at = null, consent_revoked_at = p_now where elder_id = p_user and consent_at is not null;
  v_was_elder := found;
  with left_circles as (
    update circle_members set status = 'revoked' where user_id = p_user and status = 'active' returning circle_id
  )
  select coalesce(jsonb_agg(jsonb_build_object('channel', u.channel, 'address_enc', u.channel_address_enc, 'lang', u.lang)), '[]'::jsonb)
    into v_elders
    from left_circles l join circles c on c.id = l.circle_id join users u on u.id = c.elder_id;
  return jsonb_build_object('was_elder', v_was_elder,
                            'notify_guardians', case when v_was_elder then v_guardians else '[]'::jsonb end,
                            'notify_elders', v_elders);
end $$;

create function g_insert_alert(p_id uuid, p_incident uuid, p_circle uuid, p_guardian uuid, p_level text, p_attempt int,
                               p_channel text, p_mode text, p_provider_message_id text, p_error_code int,
                               p_sent_at timestamptz, p_latency_ms int, p_content jsonb)
returns uuid language plpgsql security invoker set search_path = public as $$
declare v_id uuid;
begin
  insert into alerts (id, incident_id, circle_id, guardian_id, level, attempt, channel, mode, provider_message_id,
                      error_code, sent_at, latency_ms, content)
  values (p_id, p_incident, p_circle, p_guardian, p_level, p_attempt, p_channel, p_mode, p_provider_message_id,
          p_error_code, p_sent_at, p_latency_ms, p_content)
  returning id into v_id;
  return v_id;
end $$;

-- WhatsApp statuses webhook → delivered_at ("read" implies delivered). Unknown ids are not errors.
create function g_alert_status(p_provider_message_id text, p_status text, p_at timestamptz, p_error_code int)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare v_id uuid; v_sent timestamptz;
begin
  if p_status in ('delivered', 'read') then
    update alerts set delivered_at = coalesce(delivered_at, p_at)
     where provider_message_id = p_provider_message_id returning id, sent_at into v_id, v_sent;
  elsif p_status = 'failed' then
    update alerts set error_code = coalesce(p_error_code, error_code, 0)
     where provider_message_id = p_provider_message_id returning id, sent_at into v_id, v_sent;
  else
    select id, sent_at into v_id, v_sent from alerts where provider_message_id = p_provider_message_id;
  end if;
  if v_id is null then return jsonb_build_object('matched', false); end if;
  return jsonb_build_object('matched', true, 'alert_id', v_id,
                            'ms_since_sent', (extract(epoch from (p_at - v_sent)) * 1000)::bigint);
end $$;

-- [I'll handle it] / [See details]: only the guardian the alert was sent to (authorization here,
-- not in the client). "handling" sets acted_at on every row of the incident, which stops re-alerts.
create function g_act_alert(p_alert uuid, p_guardian uuid, p_action text, p_now timestamptz)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare v alerts; v_first boolean; v_elder record; v_name text; v_consent boolean;
begin
  -- Only the alert's own guardian, and only while still an active member of that circle.
  select a.* into v from alerts a
   where a.id = p_alert and a.guardian_id = p_guardian
     and exists (select 1 from circle_members m where m.circle_id = a.circle_id and m.user_id = p_guardian and m.status = 'active');
  if not found then return jsonb_build_object('ok', false); end if;
  select consent_at is not null into v_consent from circles where id = v.circle_id;
  if p_action = 'handling' then
    select not exists (select 1 from alerts where incident_id = v.incident_id and acted_at is not null) into v_first;
    update alerts set acted_at = coalesce(acted_at, p_now) where incident_id = v.incident_id;
    update alerts set action = 'handling' where id = p_alert;
  else
    v_first := false;
    update alerts set action = coalesce(action, 'details') where id = p_alert;
  end if;
  select u.channel, u.channel_address_enc, u.lang, u.callback_phone_enc into v_elder
    from circles c join users u on u.id = c.elder_id where c.id = v.circle_id;
  select display_name into v_name from users where id = p_guardian;
  return jsonb_build_object('ok', true, 'first', v_first, 'content', v.content, 'level', v.level,
                            'ms_since_sent', (extract(epoch from (p_now - v.sent_at)) * 1000)::bigint,
                            'elder_channel', v_elder.channel, 'elder_address_enc', v_elder.channel_address_enc,
                            'elder_lang', v_elder.lang,
                            -- the callback number only while the elder's consent stands
                            'elder_phone_enc', case when v_consent then v_elder.callback_phone_enc end,
                            'guardian_name', v_name);
end $$;

-- Template quick-reply taps carry only context.id (the template message id).
create function g_alert_by_provider_message(p_provider_message_id text, p_guardian uuid) returns uuid
language sql stable security invoker set search_path = public as $$
  select a.id from alerts a
   where a.provider_message_id = p_provider_message_id and a.guardian_id = p_guardian
     and exists (select 1 from circle_members m where m.circle_id = a.circle_id and m.user_id = p_guardian and m.status = 'active')
$$;

-- Due re-alerts (§7.2): URGENT incidents whose first successful alert went out ≥ p_after ago, nobody
-- acted, not yet claimed. One claim per INCIDENT, even with concurrent ticks on several instances:
-- each incident is claimed under a transaction-scoped advisory lock on its id, and re-checked inside
-- the lock by a new statement (a fresh READ COMMITTED snapshot), so a claim another session committed
-- is seen, and one it holds uncommitted makes this session skip the incident. (Row locks alone were
-- not enough: an incident paged to two guardians has two attempt-1 rows that two ticks could each lock.)
create function g_claim_realerts(p_now timestamptz, p_after interval, p_limit int) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare v_out jsonb := '[]'::jsonb; v_inc uuid; v_row alerts; v_n int := 0;
begin
  for v_inc in
    select a.incident_id from alerts a
     where a.level = 'URGENT' and a.attempt = 1 and a.realert_claimed_at is null and a.sent_at <= p_now - p_after
     group by a.incident_id
     order by min(a.sent_at)
  loop
    exit when v_n >= p_limit;
    continue when not pg_try_advisory_xact_lock(hashtextextended('ssop-realert:' || v_inc::text, 0));
    continue when exists (select 1 from alerts b where b.incident_id = v_inc and (b.acted_at is not null or b.realert_claimed_at is not null));
    select * into v_row from alerts where incident_id = v_inc and attempt = 1 and sent_at is not null order by sent_at limit 1;
    update alerts set realert_claimed_at = p_now where id = v_row.id;
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'incident_id', v_inc, 'circle_id', v_row.circle_id, 'level', v_row.level, 'content', v_row.content,
      'first_sent_at', v_row.sent_at,
      'elder_id', (select elder_id from circles where id = v_row.circle_id),
      'alerted', (select coalesce(jsonb_agg(distinct guardian_id), '[]'::jsonb) from alerts where incident_id = v_inc and sent_at is not null)));
    v_n := v_n + 1;
  end loop;
  return v_out;
end $$;

-- "delete my data" (§11): the users row and everything that cascades from it.
create function g_delete_user(p_channel text, p_key text) returns boolean
language plpgsql security invoker set search_path = public as $$
begin
  delete from users where channel = p_channel and channel_user_key = p_key;
  return found;
end $$;

-- Retention: invites are short-lived; alerts follow DATA_RETENTION_DAYS (§11).
create function g_purge(p_now timestamptz, p_alert_retention interval) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare v_inv int; v_alerts int;
begin
  delete from invites where expires_at < p_now - interval '1 day';
  get diagnostics v_inv = row_count;
  delete from alerts where coalesce(sent_at, created_at) < p_now - p_alert_retention;
  get diagnostics v_alerts = row_count;
  return jsonb_build_object('invites', v_inv, 'alerts', v_alerts);
end $$;

-- ───────────────────────── Least privilege ─────────────────────────
alter table invites enable row level security;
revoke all on invites from anon, authenticated;

do $$
declare f text;
begin
  foreach f in array array[
    'g_ensure_user(text,text,text,text,text,timestamptz)',
    'g_touch_user(text,text,text,text,text,timestamptz)',
    'g_find_user(text,text)',
    'g_create_invite(uuid,text,timestamptz,timestamptz,int)',
    'g_peek_invite(text,timestamptz)',
    'g_accept_invite(text,uuid,timestamptz,int)',
    'g_decline_invite(text,uuid,timestamptz)',
    'g_circle_for_elder(uuid)',
    'g_set_policy(uuid,text,boolean,boolean,text,timestamptz)',
    'g_set_callback_phone(uuid,text)',
    'g_stop_alerts(uuid,timestamptz)',
    'g_insert_alert(uuid,uuid,uuid,uuid,text,int,text,text,text,int,timestamptz,int,jsonb)',
    'g_alert_status(text,text,timestamptz,int)',
    'g_act_alert(uuid,uuid,text,timestamptz)',
    'g_alert_by_provider_message(text,uuid)',
    'g_claim_realerts(timestamptz,interval,int)',
    'g_delete_user(text,text)',
    'g_purge(timestamptz,interval)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

commit;
