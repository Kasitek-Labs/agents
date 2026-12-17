-- Agent-centric workspace lifecycle (pre-production). Additive only:
-- * projects become optional groups; archived groups disappear from inventory
--   without cascading agents or deployment history;
-- * agents distinguish the new per-agent Draft/Live lifecycle from legacy
--   environment-scoped rows so old clients retain a bounded compatibility path;
-- * API keys can be restricted to one group on the server;
-- * at most one current lifecycle draft exists per agent while legacy draft
--   history rows remain untouched (lifecycle_current defaults false).

alter table projects add column if not exists archived_at timestamptz;

alter table agents add column if not exists lifecycle_mode boolean not null default false;
alter table agents add column if not exists created_via text;

alter table ownership_links add column if not exists created_via text;

alter table agent_drafts add column if not exists lifecycle_current boolean not null default false;

create unique index if not exists agent_drafts_one_lifecycle_current
  on agent_drafts(tenant_id, agent_id)
  where lifecycle_current and archived_at is null;

alter table api_keys add column if not exists project_id text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'api_keys_project_tenant_fk') then
    alter table api_keys
      add constraint api_keys_project_tenant_fk
      foreign key (project_id, tenant_id) references projects(id, tenant_id);
  end if;
end $$;

create index if not exists api_keys_project
  on api_keys(tenant_id, project_id)
  where project_id is not null;

create index if not exists agents_workspace_inventory
  on agents(tenant_id, created_at desc, id desc);
