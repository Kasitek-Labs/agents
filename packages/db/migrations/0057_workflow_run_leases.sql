-- Multi-instance workflow worker claim leases (Plan 5 hardening).
alter table workflow_runs
  add column if not exists worker_lease_owner text;
alter table workflow_runs
  add column if not exists worker_lease_expires_at timestamptz;
create index if not exists workflow_runs_lease
  on workflow_runs(status, worker_lease_expires_at)
  where status in ('queued', 'running');
