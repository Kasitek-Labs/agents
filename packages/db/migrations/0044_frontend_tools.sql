-- Frontend tools and application state (AGT-28): host clients register tool
-- schemas (data only, never code) and publish versioned allowlisted state;
-- invocations are acknowledged by invocation ID and completed with a
-- non-authoritative result receipt.
create table if not exists frontend_tool_registrations (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  principal_id text not null,
  audience text not null,
  deployment_id text,
  tools jsonb not null default '[]'::jsonb,
  state_keys jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, principal_id, audience, deployment_id)
);

create table if not exists frontend_tool_invocations (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  principal_id text not null,
  audience text,
  session_id text,
  run_id text,
  deployment_id text,
  tool_name text not null,
  arguments jsonb not null default '{}'::jsonb,
  status text not null default 'pending'
    check (status in ('pending', 'acked', 'completed', 'unsupported', 'error', 'expired')),
  result jsonb,
  created_at timestamptz not null default now(),
  acked_at timestamptz,
  completed_at timestamptz
);
create index if not exists frontend_tool_invocations_session
  on frontend_tool_invocations(session_id, created_at desc);
create index if not exists frontend_tool_invocations_principal
  on frontend_tool_invocations(tenant_id, principal_id, created_at desc);

create table if not exists app_state_values (
  tenant_id text not null references tenants(id) on delete cascade,
  principal_id text not null,
  audience text not null,
  state_key text not null,
  value jsonb not null,
  version integer not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, principal_id, audience, state_key)
);
