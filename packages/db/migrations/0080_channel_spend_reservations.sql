-- Per-run channel spend reservations.
--
-- Admission reserves a bounded USD slice against the channel's monthly spend
-- cap inside the channel-locked submission transaction. Completed runs settle
-- the reservation and keep actual cost in usage_cost_records; terminal failures
-- release it. One row per run makes worker and HTTP retries idempotent.
create table if not exists channel_spend_reservations (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  channel_id text not null,
  run_id text not null references runs(id) on delete cascade,
  period_start date not null,
  reserved_usd numeric not null default 0 check (reserved_usd >= 0),
  actual_usd numeric not null default 0 check (actual_usd >= 0),
  status text not null default 'reserved'
    check (status in ('reserved', 'settled', 'released')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  settled_at timestamptz,
  unique (run_id),
  constraint channel_spend_reservations_channel_tenant_fk
    foreign key (channel_id, tenant_id)
    references agent_channels(id, tenant_id) on delete cascade
);

create index if not exists channel_spend_reservations_channel_status
  on channel_spend_reservations(tenant_id, channel_id, status, period_start);
create index if not exists channel_spend_reservations_run
  on channel_spend_reservations(run_id);
