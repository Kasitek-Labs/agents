-- Customer evaluation runs (AGT-64): scoped run ledger with one row per
-- logical trial, idempotent admission and sanitized retained evidence.
-- Evaluation IDs are distinct from underlying target run IDs.
create table if not exists evaluation_runs (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  suite_id text not null,
  suite_revision integer not null,
  suite_digest text not null,
  candidate jsonb not null default '{}'::jsonb,
  mode text not null check (mode in ('mock', 'sandbox')),
  status text not null default 'queued'
    check (status in ('queued', 'running', 'completed', 'failed', 'cancelled')),
  preview_digest text,
  payload_hash text not null,
  idempotency_key text,
  repeat_of_run_id text,
  sandbox_deployment_id text,
  repeat_count integer not null default 1,
  max_concurrent integer not null default 1,
  budget jsonb not null default '{}'::jsonb,
  total_trials integer not null default 0,
  completed_trials integer not null default 0,
  failed_trials integer not null default 0,
  cancelled_trials integer not null default 0,
  cost_usd numeric not null default 0,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  cancelled_at timestamptz
);
create unique index if not exists evaluation_runs_idempotency
  on evaluation_runs(tenant_id, idempotency_key)
  where idempotency_key is not null;
create index if not exists evaluation_runs_scope_status
  on evaluation_runs(tenant_id, project_id, environment_id, status, created_at desc);

create table if not exists evaluation_trials (
  id text primary key,
  run_id text not null references evaluation_runs(id) on delete cascade,
  tenant_id text not null references tenants(id) on delete cascade,
  trial_id text not null,
  task_id text not null,
  trial integer not null,
  dataset_row_id text,
  status text not null default 'pending'
    check (status in ('pending', 'running', 'completed', 'failed', 'cancelled')),
  score numeric,
  passed boolean,
  grades jsonb,
  execution_summary jsonb,
  error text,
  agent_session_id text,
  agent_run_ids jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (run_id, trial_id)
);
create index if not exists evaluation_trials_run_status
  on evaluation_trials(run_id, status, trial_id);
