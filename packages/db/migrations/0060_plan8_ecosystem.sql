-- Portable integration packages (AGT-57): scoped install records and reviewed
-- package snapshots. Bundles are declarative data only; tenant connections,
-- credentials, grants and local resource ids are injected on install and are
-- never copied from another tenant.
create table if not exists integration_package_installs (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  package_name text not null,
  package_version text not null,
  package_digest text not null,
  bundle jsonb not null,
  application_id text not null references applications(id) on delete cascade,
  workflow_id text references workflows(id) on delete set null,
  agents jsonb not null default '[]'::jsonb,
  accepted_tools jsonb not null default '[]'::jsonb,
  accepted_permissions jsonb not null default '[]'::jsonb,
  connection_bindings jsonb not null default '{}'::jsonb,
  last_diff jsonb not null default '[]'::jsonb,
  revision integer not null default 1,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists integration_package_installs_scope_name
  on integration_package_installs(
    tenant_id,
    coalesce(project_id, ''),
    coalesce(environment_id, ''),
    package_name
  );

create index if not exists integration_package_installs_scope
  on integration_package_installs(tenant_id, project_id, environment_id, updated_at desc);
