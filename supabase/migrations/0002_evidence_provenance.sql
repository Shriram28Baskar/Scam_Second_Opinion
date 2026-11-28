-- 0002_evidence_provenance.sql: spec §8.1 sections 0-3 and 6. That is the registry snapshot lifecycle,
-- snapshot-scoped rows, the checks provenance columns with the floor constraint, and least privilege.
-- NOT APPLIED until the owner approves (plan §B1).
--
-- Sections 1-3 below are copied VERBATIM from spec §8.1. The changes, all additive:
--   * Section 0 checks only the §8 tables that exist after 0001. scam_scripts and indicators are
--     created with their §8.1 columns in 0003/0004.
--   * Section 1b adds stage_registry_snapshot(), which does §6.3a.3 steps 1-3: dedupe by file hash,
--     stage the header and rows in ONE transaction under the per-registry advisory lock, then apply
--     the gates. PostgREST runs each call in its own transaction, so staging has to be a function.
--   * Section 6 covers only this migration's objects, and pins search_path on every function
--     (Supabase advisor lint "function_search_path_mutable").
-- Requires PostgreSQL >= 11 for hashtextextended (V17). Supabase projects run Postgres 17.

begin;

-- ───────────────────────── 0. Precondition: altered §8 tables are empty ─────────────────────────
do $$
begin
  if exists (select 1 from checks) or exists (select 1 from registry_sebi) or exists (select 1 from registry_rbi_alert) then
    raise exception '0002 requires empty checks, registry_sebi and registry_rbi_alert. '
                    'See spec §8.1 preamble: never delete production data to satisfy this';
  end if;
end $$;

-- ───────────────────────── 1. Registry snapshots and lifecycle (§6.3a.3) ─────────────────────────
create table registry_snapshots (
  id uuid primary key default gen_random_uuid(),
  registry text not null,                      -- 'sebi_ia','sebi_ra','sebi_broker','sebi_pms','rbi_alert'
  source_url text not null,                    -- the URL actually fetched
  source_tier text not null check (source_tier in ('PRIMARY_OFFICIAL','AUTHORITATIVE_THIRD_PARTY','CURATED_INTERNAL')),
  sources_json_hash text not null,             -- sources.json version validated against
  publisher_as_of date,                        -- only if the publisher states it; never inferred
  retrieved_at timestamptz not null,           -- first download of this exact file
  last_retrieved_at timestamptz not null,      -- latest download returning the same file_sha256
  file_sha256 text not null,
  row_count int not null check (row_count >= 0),
  format_check_passed boolean,                 -- result under validated_extractor_version; null where no format check applies.
                                               -- A FAILED re-validation of an active snapshot leaves both columns unchanged and
                                               -- appends to validation_report; checks then see EXTRACTOR_VERSION_MISMATCH.
  validated_extractor_version text,            -- SEBI: extractor version the format check passed under
  validation_report jsonb not null,
  status text not null default 'staged'
    check (status in ('staged','validated','pending_review','active','superseded','rejected')),
  pending_reason text check (pending_reason in ('SHRINK','FORMAT_CHECK_FAILED')),
  approved_by text, approved_at timestamptz,
  activated_at timestamptz, superseded_at timestamptz,
  ingest_script_version text not null,
  baseline_snapshot_id uuid,                   -- active snapshot when staged (null if none). Deliberately
                                               -- no FK: it would block retention of old superseded snapshots.
  created_at timestamptz not null default now(),
  unique (registry, file_sha256),
  check ((status = 'pending_review') = (pending_reason is not null)),
  check (registry not like 'sebi_%' or status not in ('validated','active')
         or (format_check_passed is true and validated_extractor_version is not null))
);
create unique index registry_snapshots_one_active
  on registry_snapshots (registry) where status = 'active';     -- backstop for activation races

create function registry_snapshots_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.status not in ('superseded','rejected') then
      raise exception 'snapshot % in status % cannot be deleted (D6)', old.id, old.status;
    end if;
    return old;                                 -- FK from check_registry_snapshots still blocks referenced rows
  end if;
  if (new.registry, new.source_url, new.file_sha256, new.row_count, new.retrieved_at, new.baseline_snapshot_id)
     is distinct from (old.registry, old.source_url, old.file_sha256, old.row_count, old.retrieved_at, old.baseline_snapshot_id) then
    raise exception 'snapshot identity fields are immutable';
  end if;
  if new.status is distinct from old.status and not (
       (old.status = 'staged'         and new.status in ('validated','pending_review','rejected'))
    or (old.status = 'pending_review' and new.status in ('validated','rejected'))
    or (old.status = 'validated'      and new.status in ('active','rejected'))
    or (old.status = 'active'         and new.status = 'superseded')) then
    raise exception 'illegal snapshot transition % -> %', old.status, new.status;
  end if;
  if old.status = 'pending_review' and new.status = 'validated' then
    if old.pending_reason = 'SHRINK' and (new.approved_by is null or new.approved_at is null) then
      raise exception 'shrink requires recorded human approval';
    end if;
    if old.pending_reason = 'FORMAT_CHECK_FAILED' and new.format_check_passed is not true then
      raise exception 'format-invalid snapshot is not approvable; re-validate under a new extractor';
    end if;
  end if;
  if old.status = 'pending_review' and new.status <> 'pending_review' then
    new.pending_reason := null;                 -- reason stays in validation_report; keeps the status/reason CHECK true
  end if;
  if new.validated_extractor_version is distinct from old.validated_extractor_version
     and new.format_check_passed is not true then
    raise exception 'validated_extractor_version may change only on a passing re-validation';
  end if;
  return new;
end $$;
create trigger registry_snapshots_guard before update or delete on registry_snapshots
  for each row execute function registry_snapshots_guard();

-- Activation: one transaction, serialised per registry (§6.3a.3 step 4).
-- p_extractor_version is the caller's current extractorVersion (required for SEBI, ignored otherwise).
-- A stale baseline or extractor version is a property of the SNAPSHOT: the function rejects it and
-- RETURNS (a raise would roll the rejection back). A missing SEBI argument is a CALLER error: it raises.
-- Returns 'activated' | 'rejected_stale_baseline' | 'rejected_extractor_mismatch'.
create function activate_registry_snapshot(p_snapshot uuid, p_extractor_version text) returns text
language plpgsql security invoker as $$
declare v_registry text; v_status text; v_baseline uuid; v_extractor text; v_active uuid; v_reason text;
begin
  select registry into v_registry from registry_snapshots where id = p_snapshot;
  if not found then raise exception 'unknown snapshot %', p_snapshot; end if;
  if v_registry like 'sebi_%' and p_extractor_version is null then
    raise exception 'extractor version is required to activate SEBI snapshot %', p_snapshot;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('registry:' || v_registry, 0));
  select status, baseline_snapshot_id, validated_extractor_version
    into v_status, v_baseline, v_extractor
    from registry_snapshots where id = p_snapshot for update;
  if v_status <> 'validated' then
    raise exception 'snapshot % is %, expected validated', p_snapshot, v_status;
  end if;
  select id into v_active from registry_snapshots where registry = v_registry and status = 'active';
  if v_baseline is distinct from v_active then
    v_reason := 'rejected_stale_baseline';
  elsif v_registry like 'sebi_%' and v_extractor is distinct from p_extractor_version then
    v_reason := 'rejected_extractor_mismatch';
  end if;
  if v_reason is not null then
    update registry_snapshots                       -- validated -> rejected (allowed by the guard)
       set status = 'rejected',
           validation_report = validation_report || jsonb_build_object('activation_refused', jsonb_build_object(
             'reason', v_reason, 'at', now(), 'baseline', v_baseline, 'active', v_active,
             'validated_extractor_version', v_extractor, 'current_extractor_version', p_extractor_version))
     where id = p_snapshot;                         -- the active snapshot is untouched
    return v_reason;
  end if;
  update registry_snapshots set status = 'superseded', superseded_at = now()
   where registry = v_registry and status = 'active';
  update registry_snapshots set status = 'active', activated_at = now()
   where id = p_snapshot;
  return 'activated';
end $$;
-- Ingest (stage + validate) takes the same advisory lock in its own transaction, so ingest and
-- activation for one registry never interleave. Lookups read the active snapshot id once and
-- query rows by that id; old rows are immutable and retained, so a concurrent activation cannot
-- produce a mixed read.

-- ───────────────────────── 1b. Staging + gates (§6.3a.3 steps 1-3), one transaction ─────────────────────────
-- Called by scripts/ingest-registry.mts. Rows arrive already parsed and format-checked in TypeScript,
-- because the §6.2 extractor patterns live there (versioned as extractorVersion).
-- Returns jsonb {outcome: 'duplicate'|'previously_rejected'|'staged', snapshot_id, status,
--                pending_reason, baseline_snapshot_id}.
create function stage_registry_snapshot(
  p_registry text,
  p_source_url text,
  p_source_tier text,
  p_sources_json_hash text,
  p_publisher_as_of date,
  p_file_sha256 text,
  p_parse_ok boolean,
  p_rows jsonb,
  p_format_check_passed boolean,
  p_extractor_version text,
  p_validation_report jsonb,
  p_ingest_script_version text
) returns jsonb
language plpgsql security invoker as $$
declare
  v_existing record;
  v_baseline uuid;
  v_baseline_count int;
  v_id uuid;
  v_count int;
  v_status text;
  v_reason text;
begin
  if p_registry not in ('sebi_ia','sebi_ra','sebi_broker','sebi_pms','rbi_alert') then
    raise exception 'unknown registry %', p_registry;
  end if;
  if p_file_sha256 is null or p_file_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'file_sha256 must be lowercase hex sha256';
  end if;
  if p_rows is not null and jsonb_typeof(p_rows) = 'null' then
    p_rows := null;                                -- JSON null means "no rows", same as SQL NULL
  end if;
  if p_rows is not null and jsonb_typeof(p_rows) <> 'array' then
    raise exception 'p_rows must be a JSON array';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('registry:' || p_registry, 0));

  -- Step 1: same file as an existing snapshot → no new snapshot.
  select id, status into v_existing from registry_snapshots
   where registry = p_registry and file_sha256 = p_file_sha256;
  if found then
    if v_existing.status = 'rejected' then
      return jsonb_build_object('outcome', 'previously_rejected', 'snapshot_id', v_existing.id, 'status', v_existing.status);
    end if;
    update registry_snapshots set last_retrieved_at = now() where id = v_existing.id;
    return jsonb_build_object('outcome', 'duplicate', 'snapshot_id', v_existing.id, 'status', v_existing.status);
  end if;

  -- Step 2: stage the header and rows, recording the active snapshot as the baseline.
  select id, row_count into v_baseline, v_baseline_count from registry_snapshots
   where registry = p_registry and status = 'active';
  v_count := case when p_parse_ok and p_rows is not null then jsonb_array_length(p_rows) else 0 end;
  insert into registry_snapshots (registry, source_url, source_tier, sources_json_hash, publisher_as_of,
                                  retrieved_at, last_retrieved_at, file_sha256, row_count, validation_report,
                                  ingest_script_version, baseline_snapshot_id)
  values (p_registry, p_source_url, p_source_tier, p_sources_json_hash, p_publisher_as_of,
          now(), now(), p_file_sha256, v_count, coalesce(p_validation_report, '{}'::jsonb),
          p_ingest_script_version, v_baseline)
  returning id into v_id;

  if v_count > 0 then
    if p_registry like 'sebi_%' then
      insert into registry_sebi (snapshot_id, reg_no, name, category, valid_from, valid_to, name_normalised)
      select v_id, r.reg_no, r.name, r.category, r.valid_from, r.valid_to, r.name_normalised
        from jsonb_to_recordset(p_rows) as r(reg_no text, name text, category text, valid_from date, valid_to date, name_normalised text);
    else
      insert into registry_rbi_alert (snapshot_id, name, website, name_normalised, domain_normalised)
      select v_id, r.name, r.website, r.name_normalised, r.domain_normalised
        from jsonb_to_recordset(p_rows) as r(name text, website text, name_normalised text, domain_normalised text);
    end if;
  end if;

  -- Step 3: the gates, in spec order.
  if not p_parse_ok or v_count = 0 then
    v_status := 'rejected';
    update registry_snapshots set status = 'rejected' where id = v_id;
  elsif p_registry like 'sebi_%' and p_format_check_passed is not true then
    v_status := 'pending_review'; v_reason := 'FORMAT_CHECK_FAILED';
    update registry_snapshots set status = 'pending_review', pending_reason = v_reason, format_check_passed = false
     where id = v_id;
  elsif v_baseline_count is not null and v_count < v_baseline_count then
    v_status := 'pending_review'; v_reason := 'SHRINK';
    update registry_snapshots
       set status = 'pending_review', pending_reason = v_reason,
           format_check_passed = case when p_registry like 'sebi_%' then true else null end
     where id = v_id;
  else
    v_status := 'validated';
    if p_registry like 'sebi_%' then
      if p_extractor_version is null then
        raise exception 'extractor version is required to validate SEBI snapshots';
      end if;
      update registry_snapshots set status = 'validated', format_check_passed = true,
             validated_extractor_version = p_extractor_version
       where id = v_id;
    else
      update registry_snapshots set status = 'validated' where id = v_id;
    end if;
  end if;
  return jsonb_build_object('outcome', 'staged', 'snapshot_id', v_id, 'status', v_status,
                            'pending_reason', v_reason, 'baseline_snapshot_id', v_baseline);
end $$;

-- ───────────────────────── 2. Snapshot-scoped registry rows ─────────────────────────
alter table registry_sebi drop constraint registry_sebi_pkey;
alter table registry_sebi drop column snapshot_date;          -- replaced by registry_snapshots metadata
alter table registry_sebi add column snapshot_id uuid not null references registry_snapshots(id);
alter table registry_sebi add column name_normalised text not null;
alter table registry_sebi add primary key (snapshot_id, reg_no);

alter table registry_rbi_alert drop column snapshot_date;
alter table registry_rbi_alert add column id bigserial primary key;
alter table registry_rbi_alert add column snapshot_id uuid not null references registry_snapshots(id);
alter table registry_rbi_alert add column name_normalised text not null;
alter table registry_rbi_alert add column domain_normalised text;
create index on registry_rbi_alert (snapshot_id, name_normalised);
create index on registry_rbi_alert (snapshot_id, domain_normalised);

create function registry_rows_guard() returns trigger language plpgsql as $$
declare s_new text; s_old text;
begin
  if tg_op in ('INSERT','UPDATE') then
    select status into s_new from registry_snapshots where id = new.snapshot_id for share;
    if s_new is distinct from 'staged' then
      raise exception 'rows may only be written while their snapshot is staged';
    end if;
  end if;
  if tg_op in ('UPDATE','DELETE') then
    select status into s_old from registry_snapshots where id = old.snapshot_id for share;
    if s_old is distinct from 'staged' and not (tg_op = 'DELETE' and s_old in ('superseded','rejected')) then
      raise exception 'rows of a non-staged snapshot are immutable';
    end if;
  end if;
  -- The snapshot FK protects only the header row; this protects the rows a stored check relied on (D6).
  -- (Only service_role and the owner can delete these rows; both bypass RLS, so this exists() sees all refs.)
  if tg_op = 'DELETE' and exists (select 1 from check_registry_snapshots c where c.snapshot_id = old.snapshot_id) then
    raise exception 'rows of snapshot % are referenced by checks and cannot be deleted (D6)', old.snapshot_id;
  end if;
  return coalesce(new, old);
end $$;
create trigger registry_sebi_rows_guard before insert or update or delete on registry_sebi
  for each row execute function registry_rows_guard();
create trigger registry_rbi_rows_guard before insert or update or delete on registry_rbi_alert
  for each row execute function registry_rows_guard();

-- TRUNCATE fires no row-level DELETE triggers, so it would bypass every guard above.
create function registry_no_truncate() returns trigger language plpgsql as $$
begin raise exception 'TRUNCATE on % is not allowed (D6)', tg_table_name; end $$;
create trigger registry_snapshots_no_truncate before truncate on registry_snapshots
  for each statement execute function registry_no_truncate();
create trigger registry_sebi_no_truncate before truncate on registry_sebi
  for each statement execute function registry_no_truncate();
create trigger registry_rbi_no_truncate before truncate on registry_rbi_alert
  for each statement execute function registry_no_truncate();

-- ───────────────────────── 3. Checks: results, coverage, floor, versions ─────────────────────────
alter table checks rename column confidence to llm_self_confidence;   -- evaluation only (§6.5 P4)
alter table checks rename column score to risk_score;
alter table checks
  add column check_results jsonb not null default '[]',     -- CheckResult[] incl. NO_MATCH/ERROR/SKIPPED
  add column coverage jsonb not null,                       -- Coverage
  add column coverage_complete boolean not null,
  add column floor_verdict text not null,                   -- §6.5 FLOOR
  add column floor_reasons jsonb not null default '[]',
  add column contradictions jsonb not null default '[]',
  add column missing_evidence jsonb not null default '[]',
  add column versions jsonb not null,                       -- VersionManifest
  add column evidence_schema_version text not null,
  add column awaiting_confirmation boolean not null default false,
  add column confirmation_requested_at timestamptz;
alter table checks add constraint checks_verdict_ge_floor check (
  array_position(array['NO_SIGNS_FOUND','CANT_VERIFY','LIKELY_SCAM','SCAM'], verdict)
  >= array_position(array['NO_SIGNS_FOUND','CANT_VERIFY','LIKELY_SCAM','SCAM'], floor_verdict));
-- array_position() returns NULL for an unknown or NULL value, and a CHECK passes on NULL, so the
-- ordering check alone accepts invalid strings. NOT NULL plus the domain checks close that gap.
alter table checks alter column verdict set not null;   -- holds V_unconfirmed while awaiting_confirmation (§6.3a.4)
alter table checks
  add constraint checks_verdict_domain
    check (verdict in ('NO_SIGNS_FOUND','CANT_VERIFY','LIKELY_SCAM','SCAM')),
  add constraint checks_floor_verdict_domain
    check (floor_verdict in ('NO_SIGNS_FOUND','CANT_VERIFY','LIKELY_SCAM','SCAM'));
alter table cases add constraint cases_verdict_domain
  check (verdict is null or verdict in ('NO_SIGNS_FOUND','CANT_VERIFY','LIKELY_SCAM','SCAM'));
comment on column checks.evidence is 'Evidence[] after §6.3a.4 caps (flattened from check_results)';
comment on column checks.llm_self_confidence is 'Model self-report. Evaluation only; never read by fusion.';

create table check_registry_snapshots (
  check_id uuid not null references checks(id) on delete cascade,
  snapshot_id uuid not null references registry_snapshots(id) on delete restrict,
  primary key (check_id, snapshot_id)
);
create index on check_registry_snapshots (snapshot_id);
create trigger check_registry_snapshots_no_truncate before truncate on check_registry_snapshots
  for each statement execute function registry_no_truncate();

-- ───────────────────────── 6. Least privilege (this migration's objects) ─────────────────────────
alter table registry_snapshots       enable row level security;
alter table check_registry_snapshots enable row level security;
-- registry_sebi and registry_rbi_alert already have RLS enabled (0001).
revoke all on registry_snapshots, registry_sebi, registry_rbi_alert, check_registry_snapshots
  from anon, authenticated;
revoke truncate on registry_snapshots, registry_sebi, registry_rbi_alert,
                   check_registry_snapshots from service_role;   -- defence in depth with the triggers
revoke all on function activate_registry_snapshot(uuid, text),
                       stage_registry_snapshot(text, text, text, text, date, text, boolean, jsonb, boolean, text, jsonb, text)
  from public, anon, authenticated;
grant execute on function activate_registry_snapshot(uuid, text),
                          stage_registry_snapshot(text, text, text, text, date, text, boolean, jsonb, boolean, text, jsonb, text)
  to service_role;
-- Trigger functions are not callable as RPC, but revoke anyway:
revoke all on function registry_snapshots_guard(), registry_rows_guard(), registry_no_truncate()
  from public, anon, authenticated;

-- Pin search_path on every function (advisor lint). Behaviour is unchanged.
alter function registry_snapshots_guard() set search_path = public;
alter function registry_rows_guard() set search_path = public;
alter function registry_no_truncate() set search_path = public;
alter function activate_registry_snapshot(uuid, text) set search_path = public;
alter function stage_registry_snapshot(text, text, text, text, date, text, boolean, jsonb, boolean, text, jsonb, text)
  set search_path = public;

commit;
