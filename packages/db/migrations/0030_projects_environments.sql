-- Workspace scope boundaries: projects within a tenant, environments within a
-- project, durable ownership links and nullable revocable delegated operator
-- grants. Legacy rows start nullable and are scoped by the resumable backfill
-- (packages/db/src/scopes.ts), which records checkpoints and mismatches.

create table if not exists projects (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  name text not null,
  description text,
  is_default boolean not null default false,
  revision integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id)
);
create unique index if not exists projects_tenant_name
  on projects(tenant_id, lower(name));
create unique index if not exists projects_default_per_tenant
  on projects(tenant_id) where is_default;
create index if not exists projects_tenant
  on projects(tenant_id, created_at, id);

create table if not exists environments (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text not null,
  name text not null,
  description text,
  is_default boolean not null default false,
  is_production boolean not null default false,
  revision integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id),
  unique (id, project_id, tenant_id),
  constraint environments_project_tenant_fk
    foreign key (project_id, tenant_id) references projects(id, tenant_id) on delete cascade
);
create unique index if not exists environments_project_name
  on environments(project_id, lower(name));
create unique index if not exists environments_default_per_project
  on environments(project_id) where is_default;
create index if not exists environments_tenant
  on environments(tenant_id, created_at, id);

-- Immutable ownership links separate the owning workspace from the creating
-- organization or delegated operator.
create table if not exists ownership_links (
  resource_type text not null,
  resource_id text not null,
  owning_tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  created_by_tenant_id text not null references tenants(id) on delete cascade,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  primary key (resource_type, resource_id),
  constraint ownership_links_project_tenant_fk
    foreign key (project_id, owning_tenant_id) references projects(id, tenant_id) on delete cascade,
  constraint ownership_links_environment_tenant_fk
    foreign key (environment_id, owning_tenant_id) references environments(id, tenant_id) on delete cascade,
  constraint ownership_links_environment_project_check
    check (environment_id is null or project_id is not null)
);
create index if not exists ownership_links_owner
  on ownership_links(owning_tenant_id, resource_type);

-- Delegated operator grants are nullable in scope (workspace-wide when
-- project_id and environment_id are null) and revocable without deleting the
-- workspace's records or credentials.
create table if not exists operator_grants (
  id text primary key,
  workspace_tenant_id text not null references tenants(id) on delete cascade,
  operator_tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  grants jsonb not null default '[]'::jsonb,
  reason text,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by_principal_id text,
  revision integer not null default 1,
  unique (id, workspace_tenant_id),
  constraint operator_grants_distinct_tenants check (operator_tenant_id <> workspace_tenant_id),
  constraint operator_grants_environment_project_check
    check (environment_id is null or project_id is not null),
  constraint operator_grants_project_tenant_fk
    foreign key (project_id, workspace_tenant_id) references projects(id, tenant_id) on delete cascade,
  constraint operator_grants_environment_tenant_fk
    foreign key (environment_id, project_id, workspace_tenant_id)
    references environments(id, project_id, tenant_id) on delete cascade
);
create index if not exists operator_grants_operator
  on operator_grants(operator_tenant_id, workspace_tenant_id) where revoked_at is null;
create unique index if not exists operator_grants_active_workspace
  on operator_grants(workspace_tenant_id, operator_tenant_id)
  where revoked_at is null and project_id is null and environment_id is null;
create index if not exists operator_grants_workspace
  on operator_grants(workspace_tenant_id, created_at, id);

create table if not exists scope_backfill_checkpoints (
  name text primary key,
  cursor text,
  processed integer not null default 0,
  defaults_created integer not null default 0,
  resources_updated integer not null default 0,
  mismatches jsonb not null default '[]'::jsonb,
  completed_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists scope_backfill_mismatches (
  id bigserial primary key,
  checkpoint_name text not null,
  resource_type text not null,
  resource_id text not null,
  tenant_id text,
  reason text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (checkpoint_name, resource_type, resource_id, reason)
);

-- Add nullable scope references and composite tenant checks to existing
-- resource tables. Deleting a project/environment cascades only its own
-- tenant's rows; cross-tenant parents fail the composite foreign key.
do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'agents',
    'deployments',
    'tools',
    'knowledge_bases',
    'mcp_connections',
    'sessions',
    'runs'
  ]
  loop
    execute format('alter table %I add column if not exists project_id text', table_name);
    execute format('alter table %I add column if not exists environment_id text', table_name);
    execute format(
      'alter table %I drop constraint if exists %I',
      table_name,
      table_name || '_environment_project_check'
    );
    execute format(
      'alter table %I add constraint %I check (environment_id is null or project_id is not null)',
      table_name,
      table_name || '_environment_project_check'
    );
    if not exists (
      select 1 from pg_constraint where conname = table_name || '_project_tenant_fk'
    ) then
      execute format(
        'alter table %I add constraint %I foreign key (project_id, tenant_id) references projects(id, tenant_id) on delete cascade',
        table_name,
        table_name || '_project_tenant_fk'
      );
    end if;
    if not exists (
      select 1 from pg_constraint where conname = table_name || '_environment_tenant_fk'
    ) then
      execute format(
        'alter table %I add constraint %I foreign key (environment_id, project_id, tenant_id) references environments(id, project_id, tenant_id) on delete cascade',
        table_name,
        table_name || '_environment_tenant_fk'
      );
    end if;
    execute format(
      'create index if not exists %I on %I(tenant_id, project_id, environment_id)',
      table_name || '_scope_idx',
      table_name
    );
  end loop;
end $$;
