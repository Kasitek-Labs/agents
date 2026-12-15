-- Managed HTTP connections (AGT-14/AGT-12): scoped, secret-free connection
-- definitions. Credentials are referenced by secret_ref id and resolved only
-- at call time; health state stores sanitized status codes only.
create table if not exists http_connections (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  base_url text not null,
  health_path text not null default '/health',
  auth_secret_ref_id text references secret_refs(id) on delete set null,
  status text not null default 'unavailable'
    check (status in ('available', 'unavailable', 'needs_auth', 'error', 'disabled')),
  last_health_at timestamptz,
  last_error_code text,
  revision integer not null default 1,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, name),
  unique (id, tenant_id),
  constraint http_connections_environment_project_check
    check (environment_id is null or project_id is not null),
  constraint http_connections_project_tenant_fk
    foreign key (project_id, tenant_id) references projects(id, tenant_id) on delete cascade,
  constraint http_connections_environment_tenant_fk
    foreign key (environment_id, project_id, tenant_id)
    references environments(id, project_id, tenant_id) on delete cascade
);
create index if not exists http_connections_tenant
  on http_connections(tenant_id, created_at, id);
create index if not exists http_connections_scope
  on http_connections(tenant_id, project_id, environment_id);

alter table tools add column if not exists http_connection_id text
  references http_connections(id) on delete set null;
create index if not exists tools_http_connection
  on tools(http_connection_id) where http_connection_id is not null;
