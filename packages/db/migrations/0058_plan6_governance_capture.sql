-- Plan 6 (C10): evaluation governance & capture.
-- Adds sanitized production capture lifecycle, versioned deployment gate
-- policies and target mappings, optional calibrated judge connections,
-- evaluation worker leases/reservations, and replay/sandbox run metadata.

-- ---------------------------------------------------------------------------
-- AGT-71/72: permissioned production capture proposals and approved cases
-- ---------------------------------------------------------------------------
create table if not exists evaluation_capture_proposals (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  source_kind text not null check (source_kind in
    ('agent_run', 'workflow_run', 'evaluation_run', 'evaluation_trial', 'session', 'draft_test_run')),
  source_id text,
  source_session_id text,
  source_trial_id text,
  source_principal_id text,
  source_fingerprint text not null,
  selection jsonb not null default '{}'::jsonb,
  payload jsonb not null,
  payload_digest text not null,
  masking_report jsonb not null default '{}'::jsonb,
  transform_version text not null default 'capture-transform-v1',
  provenance_ref text not null unique,
  status text not null default 'pending_review'
    check (status in ('pending_review', 'approved', 'rejected', 'expired', 'withdrawn')),
  revision integer not null default 1,
  expires_at timestamptz not null,
  created_by_principal_id text,
  reviewed_by_principal_id text,
  reviewed_at timestamptz,
  rejected_by_principal_id text,
  rejected_at timestamptz,
  rejection_reason text,
  expired_at timestamptz,
  withdrawn_by_principal_id text,
  withdrawn_at timestamptz,
  withdrawal_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint evaluation_capture_proposals_env_project
    check (environment_id is null or project_id is not null)
);
create index if not exists evaluation_capture_proposals_scope
  on evaluation_capture_proposals(tenant_id, project_id, environment_id, status, created_at desc);
create index if not exists evaluation_capture_proposals_source
  on evaluation_capture_proposals(tenant_id, source_kind, source_id);

create table if not exists evaluation_capture_cases (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  proposal_id text not null references evaluation_capture_proposals(id) on delete restrict,
  revision integer not null default 1,
  payload jsonb not null,
  digest text not null,
  controls jsonb not null default '{}'::jsonb,
  provenance_ref text not null,
  status text not null default 'active' check (status in ('active', 'withdrawn')),
  created_by_principal_id text,
  reviewed_by_principal_id text,
  created_at timestamptz not null default now(),
  withdrawn_at timestamptz,
  withdrawal_reason text,
  unique (proposal_id, revision),
  constraint evaluation_capture_cases_env_project
    check (environment_id is null or project_id is not null)
);
create index if not exists evaluation_capture_cases_scope
  on evaluation_capture_cases(tenant_id, project_id, environment_id, status, created_at desc);
create index if not exists evaluation_capture_cases_provenance
  on evaluation_capture_cases(provenance_ref);

create table if not exists evaluation_capture_dependencies (
  id bigserial primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  capture_case_id text not null references evaluation_capture_cases(id) on delete cascade,
  artifact_type text not null check (artifact_type in
    ('suite_revision', 'evaluation_run', 'evaluation_trial', 'release_evidence')),
  artifact_id text not null,
  artifact_revision integer,
  artifact_digest text,
  created_at timestamptz not null default now(),
  invalidated_at timestamptz,
  invalidation_reason text,
  unique (capture_case_id, artifact_type, artifact_id)
);
create index if not exists evaluation_capture_dependencies_artifact
  on evaluation_capture_dependencies(tenant_id, artifact_type, artifact_id);

-- ---------------------------------------------------------------------------
-- Evaluation run/evidence extensions for governance, replay and workers
-- ---------------------------------------------------------------------------
alter table evaluation_runs
  add column if not exists invalidated_at timestamptz,
  add column if not exists invalidation_reason text,
  add column if not exists definition_digest text,
  add column if not exists binding_snapshot jsonb not null default '{}'::jsonb,
  add column if not exists gate_policy_id text,
  add column if not exists gate_policy_revision_id text,
  add column if not exists gate_policy_digest text,
  add column if not exists lease_owner text,
  add column if not exists lease_expires_at timestamptz,
  add column if not exists lease_epoch integer not null default 0,
  add column if not exists attempt_count integer not null default 0,
  add column if not exists cleanup_status text not null default 'pending'
    check (cleanup_status in ('pending', 'completed', 'failed', 'not_required')),
  add column if not exists reserved_cost_usd numeric not null default 0,
  add column if not exists replay_of_run_id text,
  add column if not exists evaluation_isolation boolean not null default false;

alter table evaluation_runs drop constraint if exists evaluation_runs_mode_check;
alter table evaluation_runs
  add constraint evaluation_runs_mode_check check (mode in ('mock', 'sandbox', 'replay'));

alter table evaluation_trials
  add column if not exists worker_attempt integer not null default 1,
  add column if not exists replay_observations jsonb;

alter table release_evidence
  add column if not exists invalidated_at timestamptz,
  add column if not exists invalidation_reason text,
  add column if not exists run_id text,
  add column if not exists candidate_version_id text,
  add column if not exists policy_id text,
  add column if not exists policy_revision_id text,
  add column if not exists policy_digest text,
  add column if not exists producer_kind text not null default 'legacy_import'
    check (producer_kind in ('legacy_import', 'evaluation_run', 'signed_import')),
  add column if not exists producer_principal_id text,
  add column if not exists binding_snapshot jsonb not null default '{}'::jsonb;

create unique index if not exists release_evidence_run_unique
  on release_evidence(run_id) where run_id is not null;
create index if not exists release_evidence_scope_suite
  on release_evidence(tenant_id, project_id, environment_id, agent_id, suite_id, tested_at desc);

alter table deployment_history
  add column if not exists gate_decision_id text;

-- ---------------------------------------------------------------------------
-- AGT-74/75: versioned deployment gate policies, mappings and decisions
-- ---------------------------------------------------------------------------
create table if not exists evaluation_gate_policies (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  created_by_principal_id text,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint evaluation_gate_policies_env_project
    check (environment_id is null or project_id is not null)
);
create unique index if not exists evaluation_gate_policies_name_scope
  on evaluation_gate_policies(
    tenant_id, (coalesce(project_id, '')), (coalesce(environment_id, '')), name
  ) where archived_at is null;

create table if not exists evaluation_gate_policy_revisions (
  id text primary key,
  policy_id text not null references evaluation_gate_policies(id) on delete cascade,
  tenant_id text not null references tenants(id) on delete cascade,
  revision integer not null,
  status text not null default 'draft' check (status in ('draft', 'published')),
  payload jsonb not null,
  digest text not null,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  published_by_principal_id text,
  published_at timestamptz,
  unique (policy_id, revision)
);
create index if not exists evaluation_gate_policy_revisions_policy
  on evaluation_gate_policy_revisions(policy_id, revision desc);

create table if not exists evaluation_gate_policy_bindings (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  agent_id text references agents(id) on delete cascade,
  policy_id text not null references evaluation_gate_policies(id) on delete cascade,
  policy_revision_id text not null references evaluation_gate_policy_revisions(id) on delete cascade,
  policy_revision integer not null,
  revision integer not null default 1,
  bound_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists evaluation_gate_bindings_scope_unique
  on evaluation_gate_policy_bindings(
    tenant_id, (coalesce(project_id, '')), (coalesce(environment_id, '')), (coalesce(agent_id, ''))
  );

create table if not exists evaluation_target_mappings (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  created_by_principal_id text,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint evaluation_target_mappings_env_project
    check (environment_id is null or project_id is not null)
);
create unique index if not exists evaluation_target_mappings_name_scope
  on evaluation_target_mappings(
    tenant_id, (coalesce(project_id, '')), (coalesce(environment_id, '')), name
  ) where archived_at is null;

create table if not exists evaluation_target_mapping_revisions (
  id text primary key,
  mapping_id text not null references evaluation_target_mappings(id) on delete cascade,
  tenant_id text not null references tenants(id) on delete cascade,
  revision integer not null,
  status text not null default 'draft' check (status in ('draft', 'approved', 'revoked')),
  payload jsonb not null,
  source_binding_fingerprint text not null,
  target_binding_fingerprint text not null,
  digest text not null,
  created_by_principal_id text,
  approved_by_principal_id text,
  approved_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  unique (mapping_id, revision)
);
create index if not exists evaluation_target_mapping_revisions_mapping
  on evaluation_target_mapping_revisions(mapping_id, revision desc);

create table if not exists evaluation_gate_decisions (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  agent_id text not null,
  version_id text not null,
  action text not null check (action in ('activate', 'rollback')),
  deployment_id text,
  pointer_revision integer,
  gate_kind text not null check (gate_kind in ('versioned', 'legacy', 'ungated', 'not_required')),
  policy_id text,
  policy_revision_id text,
  policy_revision integer,
  policy_digest text,
  binding_id text,
  binding_revision integer,
  evidence_id text,
  run_id text,
  mapping_id text,
  mapping_revision_id text,
  mapping_revision integer,
  state text not null check (state in ('eligible', 'failed', 'incomplete', 'stale', 'untrusted', 'not_required')),
  reason_code text not null,
  explanation jsonb not null default '{}'::jsonb,
  actor_tenant_id text,
  actor_principal_id text,
  created_at timestamptz not null default now()
);
create index if not exists evaluation_gate_decisions_agent
  on evaluation_gate_decisions(tenant_id, agent_id, created_at desc);
create index if not exists evaluation_gate_decisions_scope
  on evaluation_gate_decisions(tenant_id, project_id, environment_id, created_at desc);

-- ---------------------------------------------------------------------------
-- AGT-77: optional calibrated judge connections, calibrations and usage
-- ---------------------------------------------------------------------------
create table if not exists evaluation_judge_connections (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  name text not null,
  provider text not null,
  model text not null,
  base_url text,
  encrypted_api_key text,
  enabled boolean not null default false,
  revision integer not null default 1,
  config_digest text not null,
  data_permissions jsonb not null default '{}'::jsonb,
  budget jsonb not null default '{}'::jsonb,
  created_by_principal_id text,
  updated_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint evaluation_judge_connections_env_project
    check (environment_id is null or project_id is not null)
);
create unique index if not exists evaluation_judge_connections_name_scope
  on evaluation_judge_connections(
    tenant_id, (coalesce(project_id, '')), (coalesce(environment_id, '')), name
  );

create table if not exists evaluation_judge_calibrations (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  judge_connection_id text not null references evaluation_judge_connections(id) on delete cascade,
  connection_revision integer not null,
  connection_config_digest text not null,
  grader_ref text,
  rubric_digest text not null,
  prompt_digest text not null,
  allowed_fields jsonb not null default '[]'::jsonb,
  provider text not null,
  model text not null,
  corpus_dataset_id text,
  corpus_dataset_revision integer,
  corpus_digest text not null,
  repeats integer not null default 1,
  status text not null default 'pending'
    check (status in ('pending', 'qualified', 'rejected', 'invalidated')),
  report jsonb not null default '{}'::jsonb,
  reviewed_by_principal_id text,
  reviewed_at timestamptz,
  review_note text,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  invalidated_at timestamptz,
  invalidation_reason text
);
create index if not exists evaluation_judge_calibrations_connection
  on evaluation_judge_calibrations(judge_connection_id, status, created_at desc);

create table if not exists evaluation_judge_usage (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  evaluation_run_id text,
  evaluation_trial_id text,
  judge_connection_id text references evaluation_judge_connections(id) on delete set null,
  calibration_id text,
  status text not null default 'recorded',
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cost_usd numeric not null default 0,
  duration_ms integer not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists evaluation_judge_usage_scope
  on evaluation_judge_usage(tenant_id, project_id, environment_id, created_at desc);

-- ---------------------------------------------------------------------------
-- AGT-76: per-tenant evaluation queue limits, reservations and recovery
-- ---------------------------------------------------------------------------
create table if not exists evaluation_queue_limits (
  tenant_id text primary key references tenants(id) on delete cascade,
  max_concurrent_runs integer not null default 4 check (max_concurrent_runs >= 1),
  max_concurrent_trials integer not null default 8 check (max_concurrent_trials >= 1),
  max_cost_usd_per_day numeric,
  reserved_interactive_slots integer not null default 1 check (reserved_interactive_slots >= 0),
  paused boolean not null default false,
  updated_by_principal_id text,
  updated_at timestamptz not null default now()
);

create table if not exists evaluation_cost_reservations (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  evaluation_run_id text not null references evaluation_runs(id) on delete cascade,
  reserved_usd numeric not null default 0,
  actual_usd numeric not null default 0,
  status text not null default 'reserved'
    check (status in ('reserved', 'settled', 'released')),
  created_at timestamptz not null default now(),
  settled_at timestamptz
);
create index if not exists evaluation_cost_reservations_run
  on evaluation_cost_reservations(evaluation_run_id, status);
create index if not exists evaluation_cost_reservations_tenant
  on evaluation_cost_reservations(tenant_id, status, created_at desc);
