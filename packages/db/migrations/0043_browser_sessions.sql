-- Deployment-scoped browser sessions (AGT-26): short-lived tokens minted by
-- a backend-only exchange, bound to audience/origin/user/deployment, so host
-- applications can embed agents without shipping an admin API key. Only the
-- token hash is stored; expiry and revocation are checked on every request.
create table if not exists browser_sessions (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  principal_id text not null,
  business_subject text,
  audience text not null,
  allowed_origins jsonb not null default '[]'::jsonb,
  project_id text,
  environment_id text,
  agent_id text not null,
  deployment_id text not null,
  token_hash text not null unique,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_by_principal_id text,
  created_at timestamptz not null default now()
);
create index if not exists browser_sessions_tenant_principal
  on browser_sessions(tenant_id, principal_id, created_at desc);
