-- Revisioned agent drafts (AGT-19): editable candidates that never touch
-- published versions or deployments until an explicit publish flow (AGT-22).
-- Optimistic revision guards concurrent editors; archiving is draft-local.
create table if not exists agent_drafts (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  agent_id text not null references agents(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  config jsonb not null,
  config_hash text not null,
  base_version_id text references agent_versions(id) on delete set null,
  base_version integer,
  revision integer not null default 1,
  archived_at timestamptz,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id),
  constraint agent_drafts_environment_project_check
    check (environment_id is null or project_id is not null),
  constraint agent_drafts_project_tenant_fk
    foreign key (project_id, tenant_id) references projects(id, tenant_id) on delete cascade,
  constraint agent_drafts_environment_tenant_fk
    foreign key (environment_id, project_id, tenant_id)
    references environments(id, project_id, tenant_id) on delete cascade
);
create index if not exists agent_drafts_tenant_created
  on agent_drafts(tenant_id, created_at, id);
create index if not exists agent_drafts_agent
  on agent_drafts(agent_id, created_at, id);
create index if not exists agent_drafts_scope
  on agent_drafts(tenant_id, project_id, environment_id);
