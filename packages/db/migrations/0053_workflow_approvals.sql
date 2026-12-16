-- Workflow action approvals bound to canonical action digests (AGT-36).
-- Extends workflow runs with consent/opt-out state and adds exact-action
-- approval records for supervisor and client-portal reviewers.
alter table workflow_runs
  add column if not exists opt_out_at timestamptz;
alter table workflow_runs
  add column if not exists opt_out_reason text;
alter table workflow_runs
  add column if not exists consent jsonb not null default '{"granted":true}'::jsonb;

create table if not exists workflow_action_approvals (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  run_id text not null references workflow_runs(id) on delete cascade,
  wait_id text references workflow_run_waits(id) on delete set null,
  workflow_id text not null,
  workflow_revision integer not null,
  step_id text not null,
  operation text not null,
  action_fields jsonb not null default '[]'::jsonb,
  action_summary jsonb not null default '{}'::jsonb,
  action_digest text not null,
  eligible_responders jsonb not null default '[]'::jsonb,
  separation_of_duty boolean not null default false,
  portal_token text,
  portal_token_hash text,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'denied', 'expired', 'invalidated', 'revoked', 'cancelled')),
  requested_by_principal_id text,
  decided_by_principal_id text,
  decided_by_label text,
  responder_kind text,
  decision_reason text,
  decision_digest text,
  decision_response_id text,
  expires_at timestamptz not null,
  decided_at timestamptz,
  invalidated_at timestamptz,
  invalidation_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists workflow_action_approvals_scope
  on workflow_action_approvals(tenant_id, project_id, environment_id, status, created_at desc);
create index if not exists workflow_action_approvals_run
  on workflow_action_approvals(run_id, step_id, created_at desc);
create index if not exists workflow_action_approvals_portal
  on workflow_action_approvals(portal_token_hash) where portal_token_hash is not null;
