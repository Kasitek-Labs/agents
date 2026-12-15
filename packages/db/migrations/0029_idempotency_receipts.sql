-- Scoped idempotency receipts for mutating public operations. Receipts are
-- keyed by tenant, principal, operation scope and key so two identities can
-- never replay each other's mutation. Response bodies are stored redacted.
create table if not exists idempotency_receipts (
  tenant_id text not null references tenants(id) on delete cascade,
  principal_id text not null,
  scope text not null,
  key text not null,
  request_hash text not null,
  response_status integer not null,
  response_body jsonb not null default '{}'::jsonb,
  resource_id text,
  created_at timestamptz not null default now(),
  primary key (tenant_id, principal_id, scope, key)
);
create index if not exists idempotency_receipts_created
  on idempotency_receipts(tenant_id, created_at);
