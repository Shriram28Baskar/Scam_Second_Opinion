-- 0005_check_records.sql: stored check records, case threads, alert ↔ case links and retention
-- (spec §6.3a.12, §6.6 case key, §8, §8.1, §11; plan gap G2). NOT APPLIED until the owner approves.
--
-- Design:
--   * record_check() is the only writer of checks/cases. One call stores one redacted check with its
--     VersionManifest, links the registry snapshots it used (check_registry_snapshots, §6.3a.12), and
--     threads it into a case: an open case of the same elder, opened ≤ 30 days ago, that shares any
--     entity key (§6.6), else a new case. Web checks have no user and no case.
--   * CHANGE to 0004's "plain checkers leave no user row": a chat user's first check creates a minimal
--     users row (HMAC key + language; no address). Without it, "delete my data" (§11) could not find the
--     user's stored checks, and case threads (§6.6) need an elder. The row holds no plaintext id.
--     It stays minimal: g_touch_user (redefined below) refreshes address/name/last-seen only for circle
--     participants; users.lang is set only from a language the user chose (p_check.user_lang), never
--     from a forwarded message; purge_expired deletes the row once nothing of the user's remains.
--   * Entity keys are keyed hashes made by the server ('ek:' + HMAC hex), never raw phone numbers, UPI ids
--     or domains. Organisation names are not case keys (every "SBI" message would join one case).
--   * Case escalation rules (§6.6 +15 adds, endgame floor) are NOT implemented here (Day 6+).
--   * "delete my data": checks.user_id and cases.elder_id now cascade from users (0001 had no action,
--     so g_delete_user failed once checks existed); checks.case_id and alerts.case_id are set null.
--   * Retention (§11 DATA_RETENTION_DAYS, default 30): purge_expired() deletes expired checks (their
--     check_registry_snapshots rows cascade), then empty cases, rate-limit windows older than a day, and
--     runs g_purge (invites, alerts) and purge_expired_chat_state. Snapshot retention is U3 (owner).

begin;

-- ───────────────────────── Foreign keys for deletion ─────────────────────────
alter table checks drop constraint checks_user_id_fkey;
alter table checks add constraint checks_user_id_fkey foreign key (user_id) references users(id) on delete cascade;
alter table checks drop constraint checks_case_id_fkey;
alter table checks add constraint checks_case_id_fkey foreign key (case_id) references cases(id) on delete set null;
alter table cases drop constraint cases_elder_id_fkey;
alter table cases add constraint cases_elder_id_fkey foreign key (elder_id) references users(id) on delete cascade;
alter table alerts drop constraint alerts_case_id_fkey;
alter table alerts add constraint alerts_case_id_fkey foreign key (case_id) references cases(id) on delete set null;

alter table cases add constraint cases_entity_keys_hashed
  check (entity_keys <@ array[]::text[] or array_to_string(entity_keys, ',') ~ '^(ek:[0-9a-f]{64})(,ek:[0-9a-f]{64})*$');
create index cases_elder_open on cases (elder_id, opened_at desc) where status = 'open';

-- ───────────────────────── record_check ─────────────────────────
create function record_check(p_channel text, p_user_key text, p_check jsonb, p_entity_keys text[],
                             p_now timestamptz, p_retention_days int)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  v_user uuid; v_case uuid; v_check uuid; v_keys text[] := coalesce(p_entity_keys, '{}');
  v_order constant text[] := array['NO_SIGNS_FOUND','CANT_VERIFY','LIKELY_SCAM','SCAM'];
  v_verdict text := p_check->>'verdict';
  v_score int := nullif(p_check->>'risk_score', '')::int;
  v_snap text;
begin
  if p_retention_days is null or p_retention_days < 1 or p_retention_days > 3650 then
    raise exception 'invalid retention';
  end if;
  if exists (select 1 from unnest(v_keys) k where k !~ '^ek:[0-9a-f]{64}$') then
    raise exception 'entity keys must be server-side keyed hashes';
  end if;

  -- Idempotency (§5.4): a webhook retry returns the stored record.
  if p_check->>'channel_message_id' is not null then
    select id, case_id, user_id into v_check, v_case, v_user from checks where channel_message_id = p_check->>'channel_message_id';
    if found then
      return jsonb_build_object('check_id', v_check, 'case_id', v_case, 'user_id', v_user, 'duplicate', true);
    end if;
  end if;

  if p_user_key is not null then
    if p_channel is null or p_channel not in ('whatsapp','telegram') then raise exception 'invalid channel'; end if;
    insert into users (channel, channel_user_key, lang)
    values (p_channel, p_user_key, coalesce(nullif(p_check->>'user_lang', ''), 'en'))
    on conflict (channel, channel_user_key) do nothing;
    select id into v_user from users where channel = p_channel and channel_user_key = p_user_key;

    if cardinality(v_keys) > 0 then
      -- One elder's checks are threaded one at a time (two concurrent checks can't open two cases).
      perform pg_advisory_xact_lock(hashtextextended('case:' || v_user::text, 0));
      select id into v_case from cases
       where elder_id = v_user and status = 'open' and opened_at > p_now - interval '30 days'
         and entity_keys && v_keys
       order by opened_at desc limit 1
       for update;
      if v_case is null then
        insert into cases (elder_id, scam_type, verdict, max_score, entity_keys, opened_at, updated_at)
        values (v_user, p_check->>'scam_type', v_verdict, v_score, v_keys, p_now, p_now)
        returning id into v_case;
      else
        update cases set
          entity_keys = (select array_agg(distinct k order by k) from unnest(entity_keys || v_keys) k),
          verdict = case when array_position(v_order, v_verdict) > coalesce(array_position(v_order, verdict), 0) then v_verdict else verdict end,
          max_score = greatest(max_score, v_score),
          scam_type = coalesce(scam_type, p_check->>'scam_type'),
          updated_at = p_now
        where id = v_case;
      end if;
    end if;
  end if;

  insert into checks (case_id, user_id, channel_message_id, input_type, lang, forwarded, text_redacted, verdict,
                      risk_score, llm_self_confidence, emergency, evidence, tactics, model_info, latency_ms,
                      created_at, expires_at, check_results, coverage, coverage_complete, floor_verdict,
                      floor_reasons, contradictions, missing_evidence, versions, evidence_schema_version,
                      awaiting_confirmation)
  values (v_case, v_user, p_check->>'channel_message_id', p_check->>'input_type', p_check->>'lang',
          (p_check->>'forwarded')::boolean, left(p_check->>'text_redacted', 4000), v_verdict,
          v_score, (p_check->>'llm_self_confidence')::real, (p_check->>'emergency')::boolean,
          p_check->'evidence', p_check->'tactics', p_check->'model_info', (p_check->>'latency_ms')::int,
          p_now, p_now + make_interval(days => p_retention_days),
          coalesce(p_check->'check_results', '[]'::jsonb), p_check->'coverage', (p_check->>'coverage_complete')::boolean,
          p_check->>'floor_verdict', coalesce(p_check->'floor_reasons', '[]'::jsonb),
          coalesce(p_check->'contradictions', '[]'::jsonb), coalesce(p_check->'missing_evidence', '[]'::jsonb),
          p_check->'versions', p_check->>'evidence_schema_version',
          coalesce((p_check->>'awaiting_confirmation')::boolean, false))
  returning id into v_check;

  for v_snap in select distinct jsonb_array_elements_text(coalesce(p_check->'versions'->'registrySnapshotIds', '[]'::jsonb)) loop
    insert into check_registry_snapshots (check_id, snapshot_id) values (v_check, v_snap::uuid);
  end loop;

  return jsonb_build_object('check_id', v_check, 'case_id', v_case, 'user_id', v_user, 'duplicate', false);
end $$;

-- ───────────────────────── g_insert_alert with the case ─────────────────────────
-- Replaces the 0004 signature (an overload with a defaulted extra argument would make named calls
-- ambiguous). A row without p_case inherits the case of its incident, so re-alerts stay linked.
drop function g_insert_alert(uuid,uuid,uuid,uuid,text,int,text,text,text,int,timestamptz,int,jsonb);
create function g_insert_alert(p_id uuid, p_incident uuid, p_circle uuid, p_guardian uuid, p_level text, p_attempt int,
                               p_channel text, p_mode text, p_provider_message_id text, p_error_code int,
                               p_sent_at timestamptz, p_latency_ms int, p_content jsonb, p_case uuid default null)
returns uuid language plpgsql security invoker set search_path = public as $$
declare v_id uuid; v_case uuid := p_case;
begin
  if v_case is null then
    select case_id into v_case from alerts where incident_id = p_incident and case_id is not null limit 1;
  end if;
  insert into alerts (id, incident_id, circle_id, guardian_id, level, attempt, channel, mode, provider_message_id,
                      error_code, sent_at, latency_ms, content, case_id)
  values (p_id, p_incident, p_circle, p_guardian, p_level, p_attempt, p_channel, p_mode, p_provider_message_id,
          p_error_code, p_sent_at, p_latency_ms, p_content, v_case)
  returning id into v_id;
  return v_id;
end $$;

-- ───────────────────────── g_touch_user: circle participants only ─────────────────────────
-- 0004 relied on "only circle participants have a users row"; record_check now creates rows for plain
-- checkers, whose address, name and last-seen must not be collected (purpose limitation, §11).
create or replace function g_touch_user(p_channel text, p_key text, p_address_enc text, p_name text, p_lang text, p_now timestamptz)
returns uuid language plpgsql security invoker set search_path = public as $$
declare v_id uuid;
begin
  update users u set channel_address_enc = p_address_enc,
                     display_name = coalesce(nullif(p_name, ''), u.display_name),
                     lang = coalesce(p_lang, u.lang),
                     last_inbound_at = greatest(u.last_inbound_at, p_now)
   where u.channel = p_channel and u.channel_user_key = p_key
     and (exists (select 1 from circles c where c.elder_id = u.id)
          or exists (select 1 from circle_members m where m.user_id = u.id))
  returning u.id into v_id;
  return v_id;
end $$;

-- ───────────────────────── Retention ─────────────────────────
create function purge_expired(p_now timestamptz, p_retention_days int) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare v_checks int; v_cases int; v_users int; v_rl int; v_g jsonb; v_chat jsonb;
begin
  if p_retention_days is null or p_retention_days < 1 or p_retention_days > 3650 then
    raise exception 'invalid retention';
  end if;
  delete from checks where expires_at is not null and expires_at <= p_now;
  get diagnostics v_checks = row_count;
  delete from cases c where not exists (select 1 from checks k where k.case_id = c.id)
                        and coalesce(c.updated_at, c.opened_at) <= p_now - make_interval(days => p_retention_days);
  get diagnostics v_cases = row_count;
  -- Users with nothing left (no checks, cases, circle or membership), at least a day old so a row made
  -- by g_ensure_user just before g_accept_invite is never removed in between.
  delete from users u
   where u.created_at <= p_now - interval '1 day'
     and not exists (select 1 from checks k where k.user_id = u.id)
     and not exists (select 1 from cases c where c.elder_id = u.id)
     and not exists (select 1 from circles c where c.elder_id = u.id)
     and not exists (select 1 from circle_members m where m.user_id = u.id);
  get diagnostics v_users = row_count;
  delete from rate_limits where window_start < p_now - interval '1 day';
  get diagnostics v_rl = row_count;
  v_g := g_purge(p_now, make_interval(days => p_retention_days));
  v_chat := purge_expired_chat_state();
  return jsonb_build_object('checks', v_checks, 'cases', v_cases, 'users', v_users, 'rate_limits', v_rl) || v_g || v_chat;
end $$;

-- ───────────────────────── Least privilege ─────────────────────────
revoke all on function record_check(text,text,jsonb,text[],timestamptz,int) from public, anon, authenticated;
grant execute on function record_check(text,text,jsonb,text[],timestamptz,int) to service_role;
revoke all on function g_insert_alert(uuid,uuid,uuid,uuid,text,int,text,text,text,int,timestamptz,int,jsonb,uuid) from public, anon, authenticated;
grant execute on function g_insert_alert(uuid,uuid,uuid,uuid,text,int,text,text,text,int,timestamptz,int,jsonb,uuid) to service_role;
revoke all on function purge_expired(timestamptz,int) from public, anon, authenticated;
grant execute on function purge_expired(timestamptz,int) to service_role;

commit;
