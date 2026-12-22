-- Persistent agent chat (December 2026).
--
-- Chats extend the unified sessions table instead of introducing a second
-- authoritative conversation record. The session row owns user-facing chat
-- metadata (owner, mode, title, archive state, model override, optimistic
-- revision) while session_transcript remains the single authoritative
-- transcript. Runs record per-turn execution provenance and retries.
--
-- Additive and safe on both empty and populated databases. Existing live
-- sessions are backfilled only when ownership and live origin are provable;
-- ambiguous rows keep a null owner and remain out of personal chat history.

alter table sessions add column if not exists mode text not null default 'live';
alter table sessions add column if not exists owner_principal_id text;
alter table sessions add column if not exists owner_kind text;
alter table sessions add column if not exists origin text not null default 'api';
alter table sessions add column if not exists title_manual boolean not null default false;
alter table sessions add column if not exists auto_title_at timestamptz;
alter table sessions add column if not exists archived_at timestamptz;
alter table sessions add column if not exists deleted_at timestamptz;
alter table sessions add column if not exists revision integer not null default 1;
alter table sessions add column if not exists last_activity_at timestamptz;
alter table sessions add column if not exists draft_id text references agent_drafts(id) on delete set null;
alter table sessions add column if not exists draft_revision integer;
alter table sessions add column if not exists draft_config_hash text;
alter table sessions add column if not exists model_connection_id text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'sessions_mode_check') then
    alter table sessions add constraint sessions_mode_check check (mode in ('live', 'draft'));
  end if;
end $$;

update sessions s
set last_activity_at = coalesce(s.last_activity_at, s.updated_at),
    auto_title_at = case
      when s.title is not null and s.title <> '' and s.title_manual = false then s.updated_at
      else s.auto_title_at
    end
where s.last_activity_at is null
   or (s.auto_title_at is null and s.title is not null and s.title <> '' and s.title_manual = false);

-- Draft test-run sandbox sessions are draft-origin; one-off test runs still
-- use this marker when present. Durable draft chats are created with mode
-- draft and never reference an ephemeral deployment.
update sessions s
set mode = 'draft',
    draft_id = coalesce(s.draft_id, t.draft_id),
    draft_config_hash = coalesce(s.draft_config_hash, t.config_hash)
from agent_draft_test_runs t
where t.session_id = s.session_id and t.tenant_id = s.tenant_id;

-- Provable ownership for legacy live root/fork chats:
--   * only user-visible root/fork sessions,
--   * live origin (a deployment, not a draft test sandbox),
--   * never embedded browser sessions (not distinguishable historically),
--   * ownership link creator when unambiguous, otherwise the sole run
--     principal. Multiple candidates stay null (ambiguous).
update sessions s
set owner_principal_id = candidate.owner,
    owner_kind = candidate.owner_kind
from (
  select
    s2.session_id,
    case
      when ol.created_by_principal_id is not null then
        'principal:' || ol.created_by_principal_id
      when run_principals.cnt = 1 then
        'principal:' || run_principals.only_principal
      else null
    end as owner,
    case
      when ol.created_by_principal_id is not null then 'principal'
      when run_principals.cnt = 1 then 'principal'
      else null
    end as owner_kind
  from sessions s2
  left join ownership_links ol
    on ol.resource_type = 'session'
   and ol.resource_id = s2.session_id
   and ol.owning_tenant_id = s2.tenant_id
  left join (
    select r.session_id,
           count(distinct r.principal_id)::int as cnt,
           min(r.principal_id) as only_principal
    from runs r
    group by r.session_id
  ) run_principals on run_principals.session_id = s2.session_id
  where s2.tenant_id is not null
    and s2.kind in ('root', 'fork')
    and s2.visibility = 'user'
    and s2.mode = 'live'
    and s2.deployment_id is not null
    and not exists (
      select 1 from agent_draft_test_runs t
      where t.session_id = s2.session_id and t.tenant_id = s2.tenant_id
    )
) candidate
where candidate.session_id = s.session_id
  and candidate.owner is not null
  and s.owner_principal_id is null;

-- Live origin must point at a real deployment/version (not an ephemeral draft
-- test deployment). Ownership is only provable when both identity and origin
-- are present; clear ownership for rows whose origin cannot be proven live.
update sessions s
set owner_principal_id = null,
    owner_kind = null
where s.owner_principal_id is not null
  and s.mode = 'live'
  and not exists (
    select 1
    from deployments d
    join agent_versions av on av.id = d.version_id
    where d.id = s.deployment_id
      and d.tenant_id = s.tenant_id
      and av.published = true
  );

alter table runs add column if not exists client_request_id text;
alter table runs add column if not exists attempt integer not null default 1;
alter table runs add column if not exists retry_of_run_id text references runs(id) on delete set null;
alter table runs add column if not exists resolved_model text;
alter table runs add column if not exists provider jsonb;
alter table runs add column if not exists draft_id text;
alter table runs add column if not exists draft_revision integer;
alter table runs add column if not exists config_hash text;
alter table runs add column if not exists mode text;
alter table runs add column if not exists ephemeral_deployment_id text;

update runs r
set mode = coalesce(r.mode, s.mode),
    draft_id = coalesce(r.draft_id, s.draft_id),
    draft_revision = coalesce(r.draft_revision, s.draft_revision),
    config_hash = coalesce(r.config_hash, s.draft_config_hash)
from sessions s
where s.session_id = r.session_id and s.tenant_id = r.tenant_id
  and (r.mode is null or r.draft_id is null or r.config_hash is null);

-- Idempotent create-on-first-send and message retry receipts scoped to the
-- stable authenticated owner rather than a rotating token or browser key.
create table if not exists chat_requests (
  tenant_id text not null references tenants(id) on delete cascade,
  owner_principal_id text not null,
  client_request_id text not null,
  request_hash text not null,
  session_id text not null references sessions(session_id) on delete cascade,
  run_id text references runs(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, owner_principal_id, client_request_id)
);
create index if not exists chat_requests_session
  on chat_requests(session_id);

-- Scoped recent-activity pagination (updated_at, id tie-breaker) and search.
create index if not exists sessions_chat_recent
  on sessions (
    tenant_id, owner_principal_id, active_agent_id, mode, archived_at,
    coalesce(last_activity_at, updated_at) desc, session_id desc
  )
  where kind in ('root', 'fork') and visibility = 'user' and deleted_at is null;
create index if not exists sessions_chat_agent
  on sessions (tenant_id, active_agent_id, mode, owner_principal_id)
  where kind in ('root', 'fork') and visibility = 'user' and deleted_at is null;
create index if not exists sessions_chat_title_search
  on sessions using gin (to_tsvector('simple', coalesce(title, '')))
  where kind in ('root', 'fork') and visibility = 'user' and deleted_at is null;
create index if not exists session_transcript_content_search
  on session_transcript using gin (to_tsvector('simple', coalesce(payload->>'content', '')))
  where ui_visible = true;

create unique index if not exists runs_session_client_request
  on runs (tenant_id, session_id, client_request_id)
  where client_request_id is not null;
create index if not exists runs_session_attempt
  on runs (session_id, created_at, id);
