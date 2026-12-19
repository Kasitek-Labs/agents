create table if not exists password_reset_tokens (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  account_id text not null references user_accounts(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists password_reset_tokens_account_pending
  on password_reset_tokens(tenant_id, account_id)
  where used_at is null;
