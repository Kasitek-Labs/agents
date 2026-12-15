-- Usage cost records (AGT-58): model, execution and external-provider costs
-- separated per run, tagged by workspace/agent/deployment and optional
-- source package provenance. History is append-only evidence for budgets.
create table if not exists usage_cost_records (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  run_id text,
  agent_id text,
  deployment_id text,
  source_package_ref text,
  kind text not null check (kind in ('model', 'execution', 'external')),
  model text,
  provider text,
  channel text,
  input_tokens integer,
  output_tokens integer,
  cost_usd numeric not null default 0,
  duration_ms integer,
  created_at timestamptz not null default now()
);
create index if not exists usage_cost_records_tenant_created
  on usage_cost_records(tenant_id, created_at desc);
create index if not exists usage_cost_records_run
  on usage_cost_records(run_id, created_at);
create index if not exists usage_cost_records_agent
  on usage_cost_records(agent_id, created_at desc);
