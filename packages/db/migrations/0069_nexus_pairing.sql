-- Secure Nexus server pairing.
--
-- An Agent Server keeps a persistent asymmetric server identity, accepts
-- short-lived single-use pairing codes bound to an exact Cloud issuer,
-- Cloud workspace, local tenant and permission ceiling, and records the
-- per-user identities and DPoP replay state created through a pairing.
-- No Cloud password, API key or shared bearer credential is stored here.

create table if not exists nexus_server_identity (
  id text primary key,
  server_id text not null unique,
  kid text not null,
  public_jwk jsonb not null,
  private_jwk_encrypted text not null,
  previous_public_jwks jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  rotated_at timestamptz
);

create table if not exists nexus_pairings (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  server_id text not null,
  cloud_issuer text not null,
  cloud_workspace_id text not null,
  product text not null default 'nexus' check (product = 'nexus'),
  server_origin text not null,
  permission_ceiling jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'active', 'revoked')),
  code_hash text unique,
  code_expires_at timestamptz,
  code_used_at timestamptz,
  cloud_jwks jsonb,
  cloud_jwks_fetched_at timestamptz,
  approved_by_principal_id text,
  created_at timestamptz not null default now(),
  activated_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text
);

create index if not exists nexus_pairings_tenant_created
  on nexus_pairings(tenant_id, created_at desc);
create index if not exists nexus_pairings_cloud_workspace
  on nexus_pairings(cloud_issuer, cloud_workspace_id, status);

create table if not exists nexus_pairing_identities (
  pairing_id text not null references nexus_pairings(id) on delete cascade,
  cloud_subject text not null,
  local_principal_id text not null references principals(id) on delete cascade,
  display_name text,
  email text,
  grants jsonb not null default '[]'::jsonb,
  status text not null default 'active' check (status in ('active', 'revoked')),
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  revoked_at timestamptz,
  primary key (pairing_id, cloud_subject)
);

create index if not exists nexus_pairing_identities_principal
  on nexus_pairing_identities(local_principal_id);

create table if not exists nexus_dpop_replays (
  jti text primary key,
  jkt text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists nexus_dpop_replays_expires
  on nexus_dpop_replays(expires_at);

-- Keep one active pairing per exact Cloud workspace and local tenant.
-- Completed rows keep their code hash for audit; pending and active rows
-- never share an identical code because codes are generated with 256 bits.
create unique index if not exists nexus_pairings_active_workspace_unique
  on nexus_pairings(tenant_id, cloud_issuer, cloud_workspace_id)
  where status = 'active';
