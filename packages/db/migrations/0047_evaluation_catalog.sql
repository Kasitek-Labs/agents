-- Scoped evaluation catalog (AGT-61): suites, datasets and graders owned by
-- a tenant/project/environment scope. Each resource has immutable published
-- revisions; drafts are mutable under optimistic revision control. Portable
-- payloads are stored once per revision with a canonical digest.
create table if not exists evaluation_suites (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  created_by_principal_id text,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists evaluation_suites_name_scope
  on evaluation_suites(tenant_id, (coalesce(project_id, '')), (coalesce(environment_id, '')), name)
  where archived_at is null;

create table if not exists evaluation_datasets (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  created_by_principal_id text,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists evaluation_datasets_name_scope
  on evaluation_datasets(tenant_id, (coalesce(project_id, '')), (coalesce(environment_id, '')), name)
  where archived_at is null;

create table if not exists evaluation_graders (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  created_by_principal_id text,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists evaluation_graders_name_scope
  on evaluation_graders(tenant_id, (coalesce(project_id, '')), (coalesce(environment_id, '')), name)
  where archived_at is null;

create table if not exists evaluation_suite_revisions (
  id text primary key,
  suite_id text not null references evaluation_suites(id) on delete cascade,
  tenant_id text not null references tenants(id) on delete cascade,
  revision integer not null,
  status text not null default 'draft' check (status in ('draft', 'published')),
  payload jsonb not null,
  digest text not null,
  dependencies jsonb not null default '{}'::jsonb,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  published_at timestamptz,
  unique (suite_id, revision)
);

create table if not exists evaluation_dataset_revisions (
  id text primary key,
  dataset_id text not null references evaluation_datasets(id) on delete cascade,
  tenant_id text not null references tenants(id) on delete cascade,
  revision integer not null,
  status text not null default 'draft' check (status in ('draft', 'published')),
  payload jsonb not null,
  digest text not null,
  dependencies jsonb not null default '{}'::jsonb,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  published_at timestamptz,
  unique (dataset_id, revision)
);

create table if not exists evaluation_grader_revisions (
  id text primary key,
  grader_id text not null references evaluation_graders(id) on delete cascade,
  tenant_id text not null references tenants(id) on delete cascade,
  revision integer not null,
  status text not null default 'draft' check (status in ('draft', 'published')),
  payload jsonb not null,
  digest text not null,
  dependencies jsonb not null default '{}'::jsonb,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  published_at timestamptz,
  unique (grader_id, revision)
);
