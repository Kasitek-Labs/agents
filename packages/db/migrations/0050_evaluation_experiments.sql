-- Paired evaluation experiments and scoped baseline history (AGT-66).
-- Experiments pin two runs (baseline + candidate) plus the intended variable.
-- Baselines are append-only scoped decisions: promotion uses a revision CAS,
-- never overwrites history, and never deploys the target.
create table if not exists evaluation_experiments (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  description text,
  suite_id text not null,
  baseline_run_id text not null references evaluation_runs(id) on delete cascade,
  candidate_run_id text not null references evaluation_runs(id) on delete cascade,
  variable text not null default 'unspecified',
  task_ids jsonb,
  fixture_ref text,
  created_by_principal_id text,
  created_at timestamptz not null default now()
);
create index if not exists evaluation_experiments_scope
  on evaluation_experiments(tenant_id, project_id, environment_id, created_at desc);

create table if not exists evaluation_baselines (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  scope_key text not null,
  revision integer not null,
  run_id text not null references evaluation_runs(id) on delete cascade,
  suite_id text not null,
  suite_digest text not null,
  label text not null,
  note text,
  approved_by_principal_id text,
  is_active boolean not null default true,
  superseded_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, scope_key, revision)
);
create index if not exists evaluation_baselines_scope
  on evaluation_baselines(tenant_id, project_id, environment_id, scope_key, revision desc);
