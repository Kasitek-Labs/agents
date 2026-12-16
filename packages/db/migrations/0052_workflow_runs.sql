-- Workflow runs, durable waits and response/outbox ledger (AGT-35).
-- Runs pin an immutable workflow revision. Wait responses and their outbox
-- row are committed together before delivery; continuation reconciles
-- incomplete deliveries after worker restarts.
create table if not exists workflow_runs (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  workflow_id text not null,
  workflow_revision integer not null,
  workflow_digest text not null,
  definition jsonb not null,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'waiting', 'completed', 'failed', 'cancelled')),
  input jsonb not null default '{}'::jsonb,
  state jsonb not null default '{}'::jsonb,
  result jsonb,
  error jsonb,
  current_step text,
  current_wait_id text,
  approved_identity jsonb not null default '{}'::jsonb,
  orchestration_mode text not null default 'inline',
  engine_execution_id text,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  cancelled_at timestamptz
);
create index if not exists workflow_runs_scope_created
  on workflow_runs(tenant_id, project_id, environment_id, created_at desc);

create table if not exists workflow_run_waits (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  run_id text not null references workflow_runs(id) on delete cascade,
  step_id text not null,
  op_key text not null,
  kind text not null check (kind in ('input', 'signal', 'approval', 'timer')),
  status text not null default 'pending' check (status in ('pending', 'resolved', 'expired', 'cancelled')),
  prompt text,
  schema jsonb,
  timeout_at timestamptz not null,
  resolution jsonb,
  resolved_by text,
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists workflow_run_waits_op
  on workflow_run_waits(run_id, op_key);
create index if not exists workflow_run_waits_pending
  on workflow_run_waits(run_id, status, timeout_at);

create table if not exists workflow_outbox (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  run_id text not null references workflow_runs(id) on delete cascade,
  kind text not null,
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'pending' check (status in ('pending', 'running', 'done', 'dead')),
  attempts integer not null default 0,
  available_at timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists workflow_outbox_pending
  on workflow_outbox(run_id, status, available_at);

create table if not exists workflow_wait_responses (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  run_id text not null references workflow_runs(id) on delete cascade,
  wait_id text references workflow_run_waits(id) on delete set null,
  step_id text not null,
  response jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'delivered', 'stale', 'failed')),
  idempotency_key text,
  outbox_id text not null references workflow_outbox(id) on delete cascade,
  created_by_principal_id text,
  attempts integer not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  delivered_at timestamptz
);
create index if not exists workflow_wait_responses_pending
  on workflow_wait_responses(run_id, status, created_at);
create unique index if not exists workflow_wait_responses_idempotency
  on workflow_wait_responses(tenant_id, run_id, idempotency_key)
  where idempotency_key is not null;
