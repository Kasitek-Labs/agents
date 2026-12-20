-- Test-only durable state for isolated evaluation scopes on a persistent
-- Nexus server. Gated by NEXUS_EVALUATION_TEST_CAPABILITIES; never created or
-- exposed on ordinary production deployments unless explicitly enabled.

create table if not exists evaluation_scope_state (
  tenant_id text not null references tenants(id) on delete cascade,
  scope_id text not null,
  seed jsonb,
  generation integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, scope_id)
);

create index if not exists evaluation_scope_state_seeded
  on evaluation_scope_state(tenant_id)
  where seed is not null;
