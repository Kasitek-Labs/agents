-- Workflow definitions and immutable published revisions (AGT-32).
-- Workflows are scoped versioned definitions; published revisions are never
-- mutated so runs pin an exact revision + digest.
create table if not exists workflows (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  description text,
  published_revision integer,
  latest_revision integer not null default 1,
  archived_at timestamptz,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists workflows_scope_name
  on workflows(tenant_id, coalesce(project_id, ''), coalesce(environment_id, ''), name)
  where archived_at is null;

create table if not exists workflow_revisions (
  id text primary key,
  workflow_id text not null references workflows(id) on delete cascade,
  tenant_id text not null references tenants(id) on delete cascade,
  revision integer not null,
  status text not null check (status in ('draft', 'published')),
  definition jsonb not null,
  digest text not null,
  diagnostics jsonb not null default '[]'::jsonb,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  published_at timestamptz,
  unique (workflow_id, revision)
);
create index if not exists workflow_revisions_lookup
  on workflow_revisions(tenant_id, workflow_id, revision desc);
