-- Signed outbound webhook endpoints, durable events, deliveries and attempts (AGT-60).
create table if not exists webhook_endpoints (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  description text,
  url text not null,
  allowed_hosts jsonb not null default '[]'::jsonb,
  status text not null default 'active' check (status in ('active', 'inactive')),
  event_filters jsonb not null default '[]'::jsonb,
  max_attempts integer not null default 3 check (max_attempts between 1 and 10),
  timeout_ms integer not null default 5000 check (timeout_ms between 100 and 30000),
  retry_backoff_ms integer not null default 1000 check (retry_backoff_ms between 10 and 3600000),
  active_key_id text not null,
  active_secret_encrypted text not null,
  previous_key_id text,
  previous_secret_encrypted text,
  previous_key_expires_at timestamptz,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deactivated_at timestamptz,
  last_tested_at timestamptz
);
create unique index if not exists webhook_endpoints_scope_name
  on webhook_endpoints(tenant_id, coalesce(project_id, ''), coalesce(environment_id, ''), name);
create index if not exists webhook_endpoints_scope
  on webhook_endpoints(tenant_id, project_id, environment_id, status);

create table if not exists webhook_events (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  type text not null,
  schema_version text not null default '1.0',
  occurred_at timestamptz not null,
  deployment_id text,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists webhook_events_scope
  on webhook_events(tenant_id, project_id, environment_id, occurred_at desc);

create table if not exists webhook_deliveries (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  endpoint_id text not null references webhook_endpoints(id) on delete cascade,
  event_id text not null references webhook_events(id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'delivering', 'delivered', 'retrying', 'dead', 'cancelled')),
  attempts integer not null default 0,
  max_attempts integer not null default 3,
  replay_count integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  lease_owner text,
  lease_expires_at timestamptz,
  last_status_code integer,
  last_error text,
  last_duration_ms integer,
  last_attempt_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (endpoint_id, event_id)
);
create index if not exists webhook_deliveries_due
  on webhook_deliveries(status, next_attempt_at, id);
create index if not exists webhook_deliveries_tenant
  on webhook_deliveries(tenant_id, updated_at desc);

create table if not exists webhook_delivery_attempts (
  id text primary key,
  delivery_id text not null references webhook_deliveries(id) on delete cascade,
  attempt integer not null,
  replay_round integer not null default 0,
  event_id text not null,
  signature_key_id text,
  status_code integer,
  error text,
  duration_ms integer,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists webhook_delivery_attempts_delivery
  on webhook_delivery_attempts(delivery_id, started_at asc);
