-- Per-account identity for OAuth-backed MCP connections. Multiple connections
-- are allowed for the same tool only when they represent distinct accounts.

alter table mcp_connections
  add column if not exists account_identity text,
  add column if not exists account_label text,
  add column if not exists account_email text;

create unique index if not exists mcp_connections_account_identity_uniq
  on mcp_connections (tenant_id, coalesce(catalogue_id, server_url), account_identity)
  where account_identity is not null;
