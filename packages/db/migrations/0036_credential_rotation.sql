-- Versioned credential rotation and revocation (AGT-15). Staged credentials
-- are encrypted at rest and cleared on completion; rotation history keeps
-- metadata only. Revocation tombstones ensure a revoked identity is never
-- resurrected by a deployment rollback.
create table if not exists credential_rotations (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  connection_kind text not null,
  native_id text not null,
  status text not null default 'staged'
    check (status in ('staged', 'succeeded', 'failed', 'superseded')),
  staged_encrypted text,
  staged_reference text,
  staged_secret_ref_id text,
  expected_version integer not null,
  created_by text,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists credential_rotations_connection
  on credential_rotations(tenant_id, connection_kind, native_id, created_at desc);

create table if not exists connection_revocations (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  connection_kind text not null,
  native_id text not null,
  reason text,
  revoked_by text,
  created_at timestamptz not null default now()
);
create index if not exists connection_revocations_connection
  on connection_revocations(tenant_id, connection_kind, native_id, created_at desc);
