-- Evaluation run events (AGT-65): committed, cursor-addressable progress
-- events for live run following with replay-safe reconnect and snapshot
-- recovery. Payloads are safe diagnostics only (no secrets, no raw traces).
create table if not exists evaluation_run_events (
  id bigserial primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  run_id text not null references evaluation_runs(id) on delete cascade,
  type text not null,
  data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists evaluation_run_events_run
  on evaluation_run_events(run_id, id);
