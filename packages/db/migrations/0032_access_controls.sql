-- Centralized effective-access state (AGT-08):
-- one tenant-scoped access-control row carrying workspace pause and bounded
-- delegation constraints, plus a per-deployment pause flag. The same row is
-- read by the preview endpoint and by execution-time reauthorization, so a
-- preview decision matches the decision enforced at dispatch/resume.
create table if not exists access_controls (
  tenant_id text primary key references tenants(id) on delete cascade,
  workspace_paused boolean not null default false,
  delegation_mode text check (delegation_mode in ('assistant', 'supervised', 'autonomous')),
  delegation_expires_at timestamptz,
  delegation_started_at timestamptz,
  delegation_max_spend_usd numeric,
  delegation_max_actions integer,
  delegation_stop_conditions jsonb not null default '[]'::jsonb,
  version integer not null default 1,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

alter table deployments add column if not exists paused boolean not null default false;
alter table deployments add column if not exists paused_at timestamptz;
alter table deployments add column if not exists pause_reason text;
