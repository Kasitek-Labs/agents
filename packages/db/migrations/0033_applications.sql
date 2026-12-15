-- Versioned application manifests (AGT-10): tenant-scoped, digest-addressed
-- definitions with no endpoint secrets. Same name+version with different
-- content conflicts; the same digest is repeatable.
create table if not exists applications (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  version text not null,
  digest text not null,
  manifest jsonb not null,
  disabled_at timestamptz,
  revision integer not null default 1,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, name, version),
  unique (id, tenant_id),
  constraint applications_environment_project_check
    check (environment_id is null or project_id is not null),
  constraint applications_project_tenant_fk
    foreign key (project_id, tenant_id) references projects(id, tenant_id) on delete cascade,
  constraint applications_environment_tenant_fk
    foreign key (environment_id, project_id, tenant_id)
    references environments(id, project_id, tenant_id) on delete cascade
);
create index if not exists applications_tenant
  on applications(tenant_id, created_at, id);
create index if not exists applications_scope
  on applications(tenant_id, project_id, environment_id);
