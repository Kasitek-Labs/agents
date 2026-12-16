-- Interaction requests (AGT-29): durable, scoped requests a run can wait on,
-- with a schema snapshot, deadline, revision and delivery record. Responses
-- commit exactly once; identical retries return the stored receipt.
create table if not exists interaction_requests (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  session_id text,
  run_id text,
  principal_id text not null,
  created_by_principal_id text,
  kind text not null default 'input' check (kind in ('input', 'selection', 'approval')),
  prompt text,
  schema_snapshot jsonb not null default '{}'::jsonb,
  status text not null default 'pending'
    check (status in ('pending', 'responded', 'cancelled', 'expired')),
  response jsonb,
  revision integer not null default 1,
  deadline_at timestamptz,
  delivered_at timestamptz,
  responded_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  responded_at timestamptz
);
create index if not exists interaction_requests_pending
  on interaction_requests(tenant_id, principal_id, status, deadline_at);
create index if not exists interaction_requests_session
  on interaction_requests(session_id, created_at desc);
