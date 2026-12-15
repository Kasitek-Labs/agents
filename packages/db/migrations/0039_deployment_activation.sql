-- Atomic environment activation (AGT-23): one pointer per agent per
-- environment scope, moved only by CAS-checked activation/rollback with a
-- full history trail. Sessions pin to their starting deployment.
create table if not exists environment_pointers (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  agent_id text not null references agents(id) on delete cascade,
  deployment_id text not null references deployments(id) on delete cascade,
  revision integer not null default 1,
  updated_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists environment_pointers_scope_agent
  on environment_pointers(
    tenant_id,
    (coalesce(project_id, '')),
    (coalesce(environment_id, '')),
    agent_id
  );

create table if not exists deployment_history (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  agent_id text not null references agents(id) on delete cascade,
  deployment_id text not null references deployments(id) on delete cascade,
  previous_deployment_id text references deployments(id) on delete set null,
  action text not null check (action in ('activated', 'promoted', 'rolled_back', 'paused', 'resumed')),
  pointer_revision integer,
  source_package_ref text,
  plan_digest text,
  created_by_principal_id text,
  created_at timestamptz not null default now()
);
create index if not exists deployment_history_agent
  on deployment_history(agent_id, created_at desc);

alter table deployments add column if not exists source_package_ref text;
alter table deployments add column if not exists plan_digest text;
