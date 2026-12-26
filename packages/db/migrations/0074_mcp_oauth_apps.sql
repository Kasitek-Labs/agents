-- Workspace-scoped OAuth apps for officially supported pre-registered provider families.
-- Pending OAuth flows snapshot the initiating client so app changes cannot switch
-- clients between authorization start and callback.

create table if not exists mcp_oauth_apps (
  tenant_id text not null references tenants(id) on delete cascade,
  provider text not null,
  client_id text not null,
  client_secret_encrypted text not null,
  created_by text,
  updated_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, provider)
);

alter table mcp_oauth_states
  add column if not exists oauth_client_id text,
  add column if not exists oauth_client_source text;
