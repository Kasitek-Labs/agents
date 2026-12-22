-- Live chat deployment tracking (December 2026).
--
-- Nexus Live chats follow the agent's currently active deployment on each new
-- message, including after rollback. The chat id, transcript and history stay
-- stable. A chat is only pinned to one deployment when it is explicitly bound
-- for tests/evaluation (deploymentId or pinned: true) or belongs to an embedded
-- browser host. Draft chats never use deployment tracking.
--
-- Runs capture the deployment and version that actually executed so in-flight
-- work and idempotent replays remain attributable to their original version
-- even after the environment pointer moves.

alter table sessions add column if not exists deployment_pinned boolean not null default false;
alter table sessions add column if not exists deployment_pinned_at timestamptz;

alter table runs add column if not exists deployment_id text references deployments(id) on delete set null;
alter table runs add column if not exists agent_version integer;
alter table runs add column if not exists version_source text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'runs_version_source_check') then
    alter table runs add constraint runs_version_source_check
      check (version_source is null or version_source in ('pinned', 'active', 'draft'));
  end if;
end $$;

-- Preserve pre-change behaviour for existing non-Nexus live sessions: API and
-- embedded chats stay on the deployment they started with. Chats created by the
-- paired Nexus console begin following the environment pointer.
update sessions
set deployment_pinned = true,
    deployment_pinned_at = coalesce(deployment_pinned_at, now())
where mode = 'live'
  and deployment_id is not null
  and origin <> 'paired'
  and deployment_pinned = false;

update sessions
set deployment_pinned = true,
    deployment_pinned_at = coalesce(deployment_pinned_at, now())
where mode = 'live'
  and origin = 'embedded'
  and deployment_pinned = false;

-- Historical execution provenance. Live runs used the session deployment;
-- draft runs used their ephemeral sandbox deployment.
update runs r
set deployment_id = coalesce(
      r.deployment_id,
      r.ephemeral_deployment_id,
      (select s.deployment_id from sessions s
        where s.session_id = r.session_id and s.tenant_id = r.tenant_id)
    ),
    agent_version = coalesce(
      r.agent_version,
      (select av.version from agent_versions av where av.id = r.agent_version_id)
    ),
    version_source = coalesce(
      r.version_source,
      case when r.mode = 'draft' then 'draft' else 'pinned' end
    )
where r.deployment_id is null
   or r.agent_version is null
   or r.version_source is null;

create index if not exists runs_session_deployment
  on runs(session_id, deployment_id);

create index if not exists sessions_live_follow
  on sessions(tenant_id, active_agent_id, deployment_pinned)
  where mode = 'live' and deleted_at is null;
