-- Plan 7 (C11): operations health, private connectivity, enterprise adapters.

-- ---------------------------------------------------------------------------
-- AGT-50: operations health, bounded metrics, budgets and request correlation
-- ---------------------------------------------------------------------------
alter table tenant_quotas
  add column if not exists max_spend_usd numeric(14,4),
  add column if not exists spend_window_days integer not null default 30;

create table if not exists worker_heartbeats (
  worker_id text primary key,
  worker_kind text not null,
  mode text not null default 'unknown',
  capacity integer not null default 1,
  active integer not null default 0,
  state text not null default 'running',
  started_at timestamptz not null default now(),
  heartbeat_at timestamptz not null default now()
);
create index if not exists worker_heartbeats_kind_mode
  on worker_heartbeats(worker_kind, mode, heartbeat_at desc);

create table if not exists operation_metric_samples (
  id bigserial primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  operation text not null,
  mode text not null default 'unknown',
  result_class text not null default 'ok',
  duration_ms numeric,
  value numeric,
  created_at timestamptz not null default now()
);
create index if not exists operation_metric_samples_scope
  on operation_metric_samples(tenant_id, operation, created_at desc);

alter table runs
  add column if not exists request_id text,
  add column if not exists trace_id text;
alter table workflow_runs
  add column if not exists request_id text,
  add column if not exists trace_id text;
alter table evaluation_runs
  add column if not exists request_id text,
  add column if not exists trace_id text;
create index if not exists runs_tenant_request_id on runs(tenant_id, request_id);
create index if not exists workflow_runs_tenant_request_id on workflow_runs(tenant_id, request_id);
create index if not exists evaluation_runs_tenant_request_id on evaluation_runs(tenant_id, request_id);

-- ---------------------------------------------------------------------------
-- AGT-52: outbound authenticated private application connector pilot
-- ---------------------------------------------------------------------------
create table if not exists private_connectors (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  host_label text,
  allowed_services jsonb not null default '[]'::jsonb,
  status text not null default 'active' check (status in ('active', 'disabled', 'revoked')),
  enrollment_token_hash text not null unique,
  enrollment_expires_at timestamptz not null,
  revision integer not null default 1,
  last_seen_at timestamptz,
  last_heartbeat_at timestamptz,
  created_by_principal_id text,
  disabled_at timestamptz,
  revoked_at timestamptz,
  revoke_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists private_connectors_name_scope
  on private_connectors(
    tenant_id, (coalesce(project_id, '')), (coalesce(environment_id, '')), name
  );
create index if not exists private_connectors_status
  on private_connectors(tenant_id, status, updated_at desc);

create table if not exists private_connector_capabilities (
  connector_id text not null references private_connectors(id) on delete cascade,
  tenant_id text not null references tenants(id) on delete cascade,
  service text not null,
  capability text not null,
  effect text not null check (effect in ('read', 'write')),
  primary key (connector_id, capability)
);
create index if not exists private_connector_capabilities_tenant
  on private_connector_capabilities(tenant_id, connector_id);

create table if not exists private_connector_sessions (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  connector_id text not null references private_connectors(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  replaced_by_session_id text,
  last_heartbeat_at timestamptz,
  last_poll_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists private_connector_sessions_connector
  on private_connector_sessions(connector_id, expires_at desc);

create table if not exists private_connector_invocations (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  connector_id text not null references private_connectors(id) on delete cascade,
  capability text not null,
  tool_name text,
  run_id text,
  session_id text,
  idempotency_key text not null,
  arguments jsonb not null default '{}'::jsonb,
  status text not null default 'pending'
    check (status in ('pending', 'claimed', 'completed', 'failed', 'expired', 'cancelled')),
  attempts integer not null default 0,
  claimed_by_session_id text,
  lease_expires_at timestamptz,
  request_expires_at timestamptz not null,
  result jsonb,
  error jsonb,
  result_received_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, connector_id, idempotency_key)
);
create index if not exists private_connector_invocations_claim
  on private_connector_invocations(connector_id, status, created_at);
create index if not exists private_connector_invocations_expiry
  on private_connector_invocations(status, request_expires_at, lease_expires_at);

alter table tools
  add column if not exists connector_id text references private_connectors(id) on delete set null,
  add column if not exists connector_capability text;

-- ---------------------------------------------------------------------------
-- AGT-53: federated identity provider and external secret resolver adapters
-- ---------------------------------------------------------------------------
create table if not exists identity_providers (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  name text not null,
  protocol text not null default 'oidc' check (protocol in ('oidc')),
  issuer text,
  authorization_endpoint text,
  token_endpoint text not null,
  userinfo_endpoint text not null,
  jwks_uri text,
  client_id text not null,
  client_secret_encrypted text,
  scopes jsonb not null default '["openid", "profile", "email"]'::jsonb,
  group_claim text not null default 'groups',
  status text not null default 'active' check (status in ('active', 'disabled')),
  revision integer not null default 1,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, name)
);

create table if not exists identity_group_mappings (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  provider_id text not null references identity_providers(id) on delete cascade,
  group_value text not null,
  role text not null check (role in ('admin', 'user')),
  grants jsonb not null default '[]'::jsonb,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (provider_id, group_value)
);

create table if not exists identity_principals (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  provider_id text not null references identity_providers(id) on delete cascade,
  subject text not null,
  principal_id text not null references principals(id) on delete cascade,
  email text,
  display_name text,
  groups jsonb not null default '[]'::jsonb,
  last_verified_at timestamptz,
  mapping_revision integer,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (provider_id, subject)
);

create table if not exists federation_sessions (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  provider_id text not null references identity_providers(id) on delete cascade,
  principal_id text not null references principals(id) on delete cascade,
  subject text not null,
  api_key_hash text not null unique references api_keys(key_hash) on delete cascade,
  groups jsonb not null default '[]'::jsonb,
  last_verified_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists federation_sessions_principal
  on federation_sessions(principal_id, provider_id);

create table if not exists identity_provider_revisions (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  provider_id text not null references identity_providers(id) on delete cascade,
  revision integer not null,
  snapshot jsonb not null,
  digest text not null,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  unique (provider_id, revision)
);

create table if not exists secret_resolvers (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  provider text not null check (provider in ('vault', 'http')),
  base_url text not null,
  config jsonb not null default '{}'::jsonb,
  auth_secret_ref_id text references secret_refs(id) on delete set null,
  status text not null default 'active'
    check (status in ('active', 'needs_test', 'disabled', 'revoked', 'unavailable')),
  revision integer not null default 1,
  last_tested_at timestamptz,
  last_error_code text,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, name)
);
create index if not exists secret_resolvers_scope
  on secret_resolvers(tenant_id, project_id, environment_id, status);

create table if not exists secret_resolver_revisions (
  id text primary key,
  resolver_id text not null references secret_resolvers(id) on delete cascade,
  tenant_id text not null references tenants(id) on delete cascade,
  revision integer not null,
  provider text not null,
  base_url text not null,
  config jsonb not null default '{}'::jsonb,
  digest text not null,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  unique (resolver_id, revision)
);

alter table secret_refs
  add column if not exists resolver_id text references secret_resolvers(id) on delete restrict,
  add column if not exists project_id text,
  add column if not exists environment_id text;
create index if not exists secret_refs_resolver on secret_refs(tenant_id, resolver_id);
