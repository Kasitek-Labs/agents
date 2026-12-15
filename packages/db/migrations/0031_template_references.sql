-- Read-only cross-tenant references to an agent template definition. The
-- target tenant can inspect a sanitized definition; source credentials and
-- client data are never shared.
create table if not exists template_references (
  id text primary key,
  source_tenant_id text not null references tenants(id) on delete cascade,
  source_agent_id text not null references agents(id) on delete cascade,
  target_tenant_id text not null references tenants(id) on delete cascade,
  target_project_id text,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by_principal_id text,
  revision integer not null default 1,
  constraint template_references_distinct_tenants check (source_tenant_id <> target_tenant_id),
  constraint template_references_project_tenant_fk
    foreign key (target_project_id, target_tenant_id) references projects(id, tenant_id) on delete cascade
);
create unique index if not exists template_references_active
  on template_references(source_tenant_id, source_agent_id, target_tenant_id, coalesce(target_project_id, ''))
  where revoked_at is null;
create index if not exists template_references_target
  on template_references(target_tenant_id, revoked_at, created_at, id);
create index if not exists template_references_source
  on template_references(source_tenant_id, created_at, id);
