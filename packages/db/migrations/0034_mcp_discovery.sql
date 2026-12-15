-- Staged MCP discovery snapshots (AGT-11). Discovery writes a staged
-- snapshot with per-capability digests and a diff; accepted tools in
-- mcp_connection_tools only change on explicit acceptance. The first
-- snapshot for a connection is auto-accepted to preserve legacy flows.
create table if not exists mcp_discovery_snapshots (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  connection_id text not null references mcp_connections(id) on delete cascade,
  digest text not null,
  status text not null default 'staged'
    check (status in ('staged', 'accepted', 'rejected', 'superseded')),
  tools jsonb not null default '[]'::jsonb,
  diff jsonb not null default '{}'::jsonb,
  created_by text,
  accepted_by text,
  accepted_at timestamptz,
  accepted_names jsonb,
  created_at timestamptz not null default now()
);
create index if not exists mcp_discovery_snapshots_connection
  on mcp_discovery_snapshots(connection_id, created_at desc);
create unique index if not exists mcp_discovery_one_staged
  on mcp_discovery_snapshots(connection_id) where status = 'staged';
create unique index if not exists mcp_discovery_one_accepted
  on mcp_discovery_snapshots(connection_id) where status = 'accepted';

alter table mcp_connection_tools add column if not exists digest text;
alter table mcp_connection_tools add column if not exists effect text;
