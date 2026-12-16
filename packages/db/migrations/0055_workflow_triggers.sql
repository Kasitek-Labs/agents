-- Versioned workflow trigger bindings, invocations and duplicate suppression (AGT-38).
create table if not exists workflow_triggers (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  current_version integer,
  latest_version integer not null default 1,
  status text not null default 'draft'
    check (status in ('draft', 'active', 'stopped', 'disabled')),
  deployment_id text not null references deployments(id) on delete cascade,
  workflow_id text not null,
  workflow_revision integer not null,
  kind text not null check (kind in ('schedule', 'event')),
  config jsonb not null default '{}'::jsonb,
  service_principal_id text not null,
  stop_condition text,
  stopped_at timestamptz,
  next_run_at timestamptz,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists workflow_triggers_scope_name
  on workflow_triggers(tenant_id, coalesce(project_id, ''), coalesce(environment_id, ''), name);

create table if not exists workflow_trigger_versions (
  id text primary key,
  trigger_id text not null references workflow_triggers(id) on delete cascade,
  tenant_id text not null references tenants(id) on delete cascade,
  version integer not null,
  status text not null default 'draft' check (status in ('draft', 'active', 'superseded')),
  deployment_id text not null references deployments(id) on delete cascade,
  workflow_id text not null,
  workflow_revision integer not null,
  kind text not null check (kind in ('schedule', 'event')),
  config jsonb not null default '{}'::jsonb,
  service_principal_id text not null,
  digest text not null,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  activated_at timestamptz,
  unique (trigger_id, version)
);

create table if not exists workflow_trigger_invocations (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  trigger_id text not null references workflow_triggers(id) on delete cascade,
  trigger_version integer not null,
  kind text not null,
  dedupe_key text,
  status text not null,
  run_id text references workflow_runs(id) on delete set null,
  scheduled_for timestamptz,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create unique index if not exists workflow_trigger_invocations_dedupe
  on workflow_trigger_invocations(trigger_id, dedupe_key)
  where dedupe_key is not null;
create index if not exists workflow_trigger_invocations_trigger
  on workflow_trigger_invocations(trigger_id, created_at desc);
