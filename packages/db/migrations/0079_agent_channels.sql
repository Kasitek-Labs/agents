-- Agent channels foundation (Phase 1A).
--
-- One channel binds a deployed agent (and its workspace environment) to an
-- external entry point: an embeddable website widget or a messaging provider.
-- Configuration (validated appearance, allowed origins, usage limits) lives in
-- config_json; provider credentials are write-only and encrypted at rest.
-- Conversations map one external peer to one internal session. Website
-- visitor tokens are stored only as hashes and are unique when present.

-- Composite tenant-consistency parents for channel and conversation foreign
-- keys. Both child tables carry tenant_id, so a cross-tenant reference fails
-- even when a caller guesses a globally valid id.
create unique index if not exists agents_id_tenant_unique
  on agents(id, tenant_id);
create unique index if not exists sessions_session_id_tenant_unique
  on sessions(session_id, tenant_id);

create table if not exists agent_channels (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  project_id text,
  environment_id text,
  agent_id text not null,
  kind text not null
    check (kind in ('website', 'whatsapp', 'facebook', 'instagram', 'telegram')),
  name text not null check (btrim(name) <> ''),
  status text not null default 'active'
    check (status in ('active', 'paused')),
  public_key text not null check (btrim(public_key) <> ''),
  revision integer not null default 1 check (revision > 0),
  config_json jsonb not null default '{}'::jsonb
    check (jsonb_typeof(config_json) = 'object'),
  credentials_encrypted text,
  webhook_secret_hash text,
  last_event_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id),
  constraint agent_channels_environment_project_check
    check (environment_id is null or project_id is not null),
  constraint agent_channels_project_tenant_fk
    foreign key (project_id, tenant_id)
    references projects(id, tenant_id) on delete cascade,
  constraint agent_channels_environment_tenant_fk
    foreign key (environment_id, project_id, tenant_id)
    references environments(id, project_id, tenant_id) on delete cascade,
  constraint agent_channels_agent_tenant_fk
    foreign key (agent_id, tenant_id)
    references agents(id, tenant_id) on delete cascade
);

create unique index if not exists agent_channels_public_key
  on agent_channels(public_key);
create index if not exists agent_channels_tenant_agent
  on agent_channels(tenant_id, agent_id, created_at, id);
create index if not exists agent_channels_scope
  on agent_channels(tenant_id, project_id, environment_id);

create table if not exists channel_conversations (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  channel_id text not null,
  external_peer_id text not null check (btrim(external_peer_id) <> ''),
  session_id text not null,
  visitor_token_hash text,
  visitor_token_expires_at timestamptz,
  status text not null default 'active'
    check (status in ('active', 'paused_handoff')),
  last_message_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id),
  unique (channel_id, external_peer_id),
  constraint channel_conversations_visitor_token_check
    check (visitor_token_hash is null or length(btrim(visitor_token_hash)) > 0),
  constraint channel_conversations_visitor_token_expiry_check
    check (visitor_token_hash is not null or visitor_token_expires_at is null),
  constraint channel_conversations_channel_tenant_fk
    foreign key (channel_id, tenant_id)
    references agent_channels(id, tenant_id) on delete cascade,
  constraint channel_conversations_session_tenant_fk
    foreign key (session_id, tenant_id)
    references sessions(session_id, tenant_id) on delete cascade
);

create unique index if not exists channel_conversations_visitor_token
  on channel_conversations(visitor_token_hash)
  where visitor_token_hash is not null;
create index if not exists channel_conversations_channel
  on channel_conversations(tenant_id, channel_id, created_at, id);
create index if not exists channel_conversations_session
  on channel_conversations(tenant_id, session_id);
create index if not exists channel_conversations_status
  on channel_conversations(tenant_id, channel_id, status);
