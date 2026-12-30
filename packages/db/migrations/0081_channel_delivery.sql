-- Durable channel messaging delivery (Phase 2A).
--
-- One durable row covers both verified inbound provider events and outbound
-- reply intent. Inbound rows are deduplicated per channel and provider event
-- id; outbound rows carry a stable delivery key per channel, run and reply
-- part. The existing outbox_jobs/runs path remains the only run queue: an
-- accepted inbound event links to its run and the transaction inserts the
-- normal outbox job and channel spend reservation.

create table if not exists channel_delivery_events (
  id text primary key,
  tenant_id text not null references tenants(id) on delete cascade,
  channel_id text not null,
  conversation_id text,
  session_id text references sessions(session_id) on delete set null,
  run_id text references runs(id) on delete set null,
  direction text not null
    check (direction in ('inbound', 'outbound')),
  event_kind text not null default 'message'
    check (event_kind in ('message', 'receipt', 'unsupported')),
  external_event_id text,
  delivery_key text,
  reply_part integer not null default 0 check (reply_part >= 0),
  external_peer_id text,
  provider_asset_id text,
  provider_message_id text,
  reply_to_provider_message_id text,
  payload jsonb not null default '{}'::jsonb
    check (jsonb_typeof(payload) = 'object'),
  payload_ref text,
  status text not null default 'pending'
    check (status in (
      'pending', 'processing', 'queued', 'retrying', 'sending',
      'sent', 'delivered', 'read', 'completed', 'failed', 'dead',
      'skipped', 'cancelled', 'unknown'
    )),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 5 check (max_attempts > 0),
  next_attempt_at timestamptz not null default now(),
  lease_owner text,
  lease_expires_at timestamptz,
  error_code text,
  error_message text,
  occurred_at timestamptz,
  completed_at timestamptz,
  sent_at timestamptz,
  delivered_at timestamptz,
  read_at timestamptz,
  failed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id),
  constraint channel_delivery_events_channel_tenant_fk
    foreign key (channel_id, tenant_id)
    references agent_channels(id, tenant_id) on delete cascade,
  constraint channel_delivery_events_conversation_tenant_fk
    foreign key (conversation_id, tenant_id)
    references channel_conversations(id, tenant_id) on delete cascade,
  constraint channel_delivery_events_inbound_identity_check
    check (
      direction <> 'inbound'
      or (external_event_id is not null and btrim(external_event_id) <> '')
    ),
  constraint channel_delivery_events_outbound_identity_check
    check (
      direction <> 'outbound'
      or (delivery_key is not null and btrim(delivery_key) <> '')
    )
);

-- Provider webhook retries are idempotent per channel and external event id.
create unique index if not exists channel_delivery_events_inbound_dedupe
  on channel_delivery_events(channel_id, external_event_id)
  where direction = 'inbound' and external_event_id is not null;

-- A reply part has one durable row per channel/run/part. Re-running reply
-- materialization after a crash is therefore an insert-no-op.
create unique index if not exists channel_delivery_events_outbound_key
  on channel_delivery_events(channel_id, delivery_key)
  where direction = 'outbound' and delivery_key is not null;

create index if not exists channel_delivery_events_inbound_due
  on channel_delivery_events(status, next_attempt_at, created_at, id)
  where direction = 'inbound';

create index if not exists channel_delivery_events_outbound_due
  on channel_delivery_events(status, next_attempt_at, created_at, id)
  where direction = 'outbound';

create index if not exists channel_delivery_events_conversation_order
  on channel_delivery_events(tenant_id, conversation_id, direction, created_at, id);

create index if not exists channel_delivery_events_channel_direction
  on channel_delivery_events(tenant_id, channel_id, direction, status, created_at);

create index if not exists channel_delivery_events_run
  on channel_delivery_events(tenant_id, run_id)
  where run_id is not null;

create index if not exists channel_delivery_events_provider_message
  on channel_delivery_events(tenant_id, channel_id, provider_message_id)
  where provider_message_id is not null;
