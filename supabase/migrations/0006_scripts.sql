-- 0006_scripts.sql: the scam-script library (spec §6.3 "Scam-script similarity", §6.3a.10, §8 scam_scripts,
-- §8.1 section 4). NOT APPLIED until the owner approves (with 0001–0005).
--
-- Sources, read 2026-12-11:
--   * pgvector README (Context7 /pgvector/pgvector): vector(n), HNSW with vector_cosine_ops, `<=>` = cosine
--     distance, hnsw.ef_search default 40; HNSW indexes `vector` up to 2,000 dimensions (768 here).
--   * Supabase semantic search guide (https://supabase.com/docs/guides/ai/semantic-search):
--     `create extension vector with schema extensions`; a match RPC returning 1 - (embedding <=> query)
--     as similarity, ordered by `<=>`, called through supabase.rpc().
--
-- Design:
--   * The §8 base table plus the §8.1 section-4 columns, written as one CREATE (the table did not exist yet;
--     0001 deferred it). `script_id` is the library's own id (e.g. kyc_block-en-001), unique, so a re-seed is
--     an upsert and matches name the row the eval and the provenance report refer to.
--   * Seeding (scripts/embed-scripts.mts --seed) replaces the rows of one library_version; match_scripts reads
--     every row, so the caller checks library_version and embedding_model on each match and refuses a mix
--     (EMBEDDING_MODEL_MISMATCH, an unusable failure).
--   * `create schema if not exists extensions` is a no-op on Supabase (the schema exists) and lets the same
--     file run on PGlite in tests.
--   * Least privilege as in 0001/0002: RLS on, no policies, revokes from anon/authenticated; only the
--     server's secret key (service_role) reads the table or calls the RPC.

begin;

create schema if not exists extensions;
create extension if not exists vector with schema extensions;

create table scam_scripts (
  id                  uuid primary key default gen_random_uuid(),
  script_id           text not null unique check (script_id ~ '^[a-z_]+-(en|hi|ta)-[0-9]{3}$'),
  scam_type           text not null,
  lang                text not null check (lang in ('en','hi','ta')),
  text                text not null check (length(text) between 1 and 2000),
  tactics             text[] not null default '{}',
  source_url          text not null check (source_url ~ '^https://'),
  source_tier         text not null check (source_tier in ('PRIMARY_OFFICIAL','SECONDARY_REPORTING','SYNTHETIC')),
  source_group        text not null,
  paraphrased         boolean not null,
  source_retrieved_at date not null,
  licence             text,
  library_version     text not null,
  embedding           extensions.vector(768) not null,
  embedding_model     text not null,
  constraint scam_scripts_synthetic_licence check (source_tier <> 'SYNTHETIC' or licence is not null)
);

create index scam_scripts_embedding_hnsw on scam_scripts using hnsw (embedding extensions.vector_cosine_ops);

-- Top-k scripts by cosine similarity. k is capped at 50: the check uses 5 (§6.3).
create function match_scripts(query_embedding extensions.vector(768), match_count int)
returns table (id text, scam_type text, lang text, source_tier text, source_group text,
               library_version text, embedding_model text, similarity double precision)
language plpgsql stable security invoker set search_path = public, extensions as $$
begin
  if match_count is null or match_count < 1 then
    raise exception 'match_count must be at least 1';
  end if;
  return query
    select s.script_id, s.scam_type, s.lang, s.source_tier, s.source_group, s.library_version, s.embedding_model,
           1 - (s.embedding <=> query_embedding) as similarity
    from scam_scripts s
    order by s.embedding <=> query_embedding
    limit least(match_count, 50);
end $$;

-- ───────────────────────── Least privilege ─────────────────────────
alter table scam_scripts enable row level security;
revoke all on scam_scripts from anon, authenticated;
revoke all on function match_scripts(extensions.vector, int) from public, anon, authenticated;
grant execute on function match_scripts(extensions.vector, int) to service_role;

commit;
