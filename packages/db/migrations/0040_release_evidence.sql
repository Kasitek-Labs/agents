-- Release evidence and gating (AGT-25): scoped, digest-bound evals results
-- that environment release policies may require before activation. Evidence
-- never confers deployment authority by itself; it is read back by reviewers
-- and checked against the exact definition digest at activation time.
create table if not exists release_evidence (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  agent_id text not null references agents(id) on delete cascade,
  definition_digest text not null,
  suite_id text not null,
  suite_hash text,
  fixture_versions jsonb not null default '[]'::jsonb,
  tested_at timestamptz not null,
  verdict text not null check (verdict in ('passed', 'failed', 'incomplete', 'cancelled', 'invalid')),
  coverage jsonb,
  eligibility jsonb,
  qualification_summary jsonb,
  commit_digest text,
  source text not null default 'import',
  submitted_by_principal_id text,
  created_at timestamptz not null default now()
);
create index if not exists release_evidence_agent_digest
  on release_evidence(agent_id, definition_digest, tested_at desc);

create table if not exists release_policies (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  require_evidence boolean not null default false,
  max_age_seconds integer,
  updated_by_principal_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists release_policies_scope
  on release_policies(
    tenant_id,
    (coalesce(project_id, '')),
    (coalesce(environment_id, ''))
  );

alter table release_evidence
  add constraint release_evidence_environment_project_check
  check (environment_id is null or project_id is not null);
alter table release_policies
  add constraint release_policies_environment_project_check
  check (environment_id is null or project_id is not null);
