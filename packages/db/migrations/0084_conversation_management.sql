-- Operator conversation management for Nexus Conversations.
--
-- Review, flag and archive state lives beside the channel conversation so
-- operator organization stays separate from automation status, delivery state
-- and the underlying session archive. Review freshness and archive reopening
-- are derived from newer customer-visible transcript activity at query time;
-- no background worker is required.

alter table channel_conversations
  add column if not exists flagged boolean not null default false,
  add column if not exists flagged_at timestamptz,
  add column if not exists flagged_by text,
  add column if not exists reviewed_at timestamptz,
  add column if not exists reviewed_by text,
  add column if not exists reviewed_through_message_id text,
  add column if not exists reviewed_through_sequence bigint,
  add column if not exists archived_at timestamptz,
  add column if not exists archived_by text;

create index if not exists channel_conversations_operator_review
  on channel_conversations(tenant_id, flagged, reviewed_at, archived_at);

create index if not exists channel_delivery_events_conversation_failed
  on channel_delivery_events(tenant_id, conversation_id, created_at, id)
  where direction = 'outbound' and status in ('failed', 'dead');
