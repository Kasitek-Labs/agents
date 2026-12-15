-- Draft test runs and publish provenance (AGT-22). Test runs bind the exact
-- draft config hash they executed; publishing snapshots an immutable
-- agent_versions row and remembers it on the draft. Ephemeral sandbox
-- versions created for test runs use negative version numbers and
-- published=false so they never enter the published sequence.
create table if not exists agent_draft_test_runs (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  draft_id text not null references agent_drafts(id) on delete cascade,
  agent_id text not null references agents(id) on delete cascade,
  config_hash text not null,
  mode text not null check (mode in ('fixture', 'live')),
  status text not null default 'recorded',
  run_id text references runs(id) on delete set null,
  session_id text,
  ephemeral_version_id text references agent_versions(id) on delete set null,
  output text,
  result_digest text,
  side_effects jsonb not null default '[]'::jsonb,
  created_by_principal_id text,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists agent_draft_test_runs_draft
  on agent_draft_test_runs(draft_id, created_at desc);

alter table agent_drafts add column if not exists published_version_id text
  references agent_versions(id) on delete set null;
alter table agent_drafts add column if not exists published_at timestamptz;
