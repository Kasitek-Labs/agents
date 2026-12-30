-- Meta OAuth sessions for 1-click Facebook Messenger and Instagram DM setup,
-- plus unique routing indexes so each connected Page / Instagram account maps
-- unambiguously to one channel per Meta app.

create table if not exists channel_meta_oauth_sessions (
  state text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  agent_id text not null,
  kind text not null check (kind in ('facebook', 'instagram')),
  oauth_app_source text not null check (oauth_app_source in ('deployment', 'workspace')),
  oauth_app_id text not null,
  status text not null default 'pending'
    check (status in ('pending', 'ready', 'completed', 'failed')),
  assets_encrypted text,
  error_message text,
  created_by text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint channel_meta_oauth_sessions_agent_tenant_fk
    foreign key (agent_id, tenant_id)
    references agents(id, tenant_id) on delete cascade
);

create index if not exists channel_meta_oauth_sessions_tenant_expires
  on channel_meta_oauth_sessions(tenant_id, expires_at);

create unique index if not exists agent_channels_meta_deployment_facebook_unique
  on agent_channels ((config_json->'routing'->>'pageId'))
  where kind = 'facebook'
    and oauth_app_source = 'deployment'
    and (config_json->'routing'->>'pageId') is not null;

create unique index if not exists agent_channels_meta_workspace_facebook_unique
  on agent_channels (tenant_id, (config_json->'routing'->>'pageId'))
  where kind = 'facebook'
    and oauth_app_source = 'workspace'
    and (config_json->'routing'->>'pageId') is not null;

create unique index if not exists agent_channels_meta_deployment_instagram_unique
  on agent_channels ((config_json->'routing'->>'accountId'))
  where kind = 'instagram'
    and oauth_app_source = 'deployment'
    and (config_json->'routing'->>'accountId') is not null;

create unique index if not exists agent_channels_meta_workspace_instagram_unique
  on agent_channels (tenant_id, (config_json->'routing'->>'accountId'))
  where kind = 'instagram'
    and oauth_app_source = 'workspace'
    and (config_json->'routing'->>'accountId') is not null;
