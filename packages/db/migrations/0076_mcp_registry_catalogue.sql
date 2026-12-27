-- Official MCP Registry catalogue sync state, versioned server snapshots,
-- and review flags for existing connections whose upstream listing is deleted.

create table if not exists mcp_registry_sync_state (
  index_id text primary key default 'official',
  active_generation text,
  checkpoint timestamptz,
  last_started_at timestamptz,
  last_succeeded_at timestamptz,
  last_duration_ms integer,
  last_error text,
  last_error_at timestamptz,
  server_count integer not null default 0,
  compatible_count integer not null default 0,
  curated_matched_count integer not null default 0,
  lease_owner text,
  lease_expires_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists mcp_registry_servers (
  index_id text not null default 'official',
  generation text not null,
  stable_id text not null,
  registry_name text not null,
  version text not null,
  is_latest boolean not null default false,
  upstream_status text not null default 'active'
    check (upstream_status in ('active', 'deprecated', 'deleted')),
  curated_id text,
  publisher_namespace text not null,
  display_name text not null,
  description text not null,
  website_url text,
  repository_url text,
  icon_url text,
  compatibility text not null
    check (compatibility in ('compatible', 'compatible_with_setup', 'incompatible')),
  compatibility_reason text,
  remotes jsonb not null default '[]'::jsonb,
  packages jsonb not null default '[]'::jsonb,
  setup_requirements jsonb not null default '{}'::jsonb,
  aliases jsonb not null default '[]'::jsonb,
  published_at timestamptz,
  upstream_updated_at timestamptz,
  metadata_digest text not null,
  synced_at timestamptz not null default now(),
  primary key (index_id, generation, registry_name, version)
);

create index if not exists mcp_registry_servers_lookup_idx
  on mcp_registry_servers (index_id, generation, is_latest, upstream_status, compatibility);

create index if not exists mcp_registry_servers_stable_idx
  on mcp_registry_servers (index_id, generation, stable_id);

create index if not exists mcp_registry_servers_curated_idx
  on mcp_registry_servers (index_id, generation, curated_id);

alter table mcp_connections
  add column if not exists catalogue_review_required boolean not null default false;

alter table mcp_connections
  add column if not exists catalogue_review_reason text;
