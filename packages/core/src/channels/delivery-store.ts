import { randomUUID } from "node:crypto";
import type { ChannelQueryExecutor } from "./store.js";

export type ChannelDeliveryDirection = "inbound" | "outbound";

export type ChannelDeliveryEventKind = "message" | "receipt" | "unsupported";

export type ChannelDeliveryStatus =
  | "pending"
  | "processing"
  | "queued"
  | "retrying"
  | "sending"
  | "sent"
  | "delivered"
  | "read"
  | "completed"
  | "failed"
  | "dead"
  | "skipped"
  | "cancelled"
  | "unknown";

export interface ChannelDeliveryEventRow {
  id: string;
  tenant_id: string;
  channel_id: string;
  conversation_id: string | null;
  session_id: string | null;
  run_id: string | null;
  direction: ChannelDeliveryDirection;
  event_kind: ChannelDeliveryEventKind;
  external_event_id: string | null;
  delivery_key: string | null;
  reply_part: number;
  external_peer_id: string | null;
  provider_asset_id: string | null;
  provider_message_id: string | null;
  reply_to_provider_message_id: string | null;
  payload: Record<string, unknown>;
  payload_ref: string | null;
  status: ChannelDeliveryStatus;
  attempts: number;
  max_attempts: number;
  next_attempt_at: Date | string;
  lease_owner: string | null;
  lease_expires_at: Date | string | null;
  error_code: string | null;
  error_message: string | null;
  occurred_at: Date | string | null;
  completed_at: Date | string | null;
  sent_at: Date | string | null;
  delivered_at: Date | string | null;
  read_at: Date | string | null;
  failed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface ChannelDeliveryEventView {
  id: string;
  tenantId: string;
  channelId: string;
  conversationId: string | null;
  sessionId: string | null;
  runId: string | null;
  direction: ChannelDeliveryDirection;
  eventKind: ChannelDeliveryEventKind;
  externalEventId: string | null;
  deliveryKey: string | null;
  replyPart: number;
  externalPeerId: string | null;
  providerAssetId: string | null;
  providerMessageId: string | null;
  replyToProviderMessageId: string | null;
  payload: Record<string, unknown>;
  payloadRef: string | null;
  status: ChannelDeliveryStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  occurredAt: string | null;
  completedAt: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export function generateChannelDeliveryEventId(): string {
  return `cde_${randomUUID().replace(/-/g, "")}`;
}

/** Stable idempotency key for one outbound reply part of a run on a channel. */
export function channelReplyDeliveryKey(
  channelId: string,
  runId: string,
  replyPart = 0,
): string {
  if (!channelId || !runId) {
    throw new Error("A channel id and run id are required for a reply delivery key");
  }
  if (!Number.isInteger(replyPart) || replyPart < 0) {
    throw new Error("replyPart must be a non-negative integer");
  }
  return `channel:${channelId}:run:${runId}:part:${replyPart}`;
}

export interface ChannelDeliveryBackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryAfterMs?: number;
}

/**
 * Bounded exponential backoff for transient outbound failures. Provider
 * Retry-After hints are honored within the same global ceiling.
 */
export function channelDeliveryBackoffMs(
  attempts: number,
  options: ChannelDeliveryBackoffOptions = {},
): number {
  const base = Math.max(1, Math.trunc(options.baseDelayMs ?? 1_000));
  const max = Math.max(base, Math.trunc(options.maxDelayMs ?? 5 * 60_000));
  const exponent = Math.max(0, Math.trunc(attempts) - 1);
  let delay = Math.min(max, base * 2 ** Math.min(exponent, 30));
  if (
    typeof options.retryAfterMs === "number" &&
    Number.isFinite(options.retryAfterMs) &&
    options.retryAfterMs > 0
  ) {
    delay = Math.max(delay, Math.min(max, Math.trunc(options.retryAfterMs)));
  }
  return Math.max(1, Math.min(max, Math.trunc(delay)));
}

function iso(value: Date | string | null | undefined): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "string") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
  }
  return null;
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function serializeChannelDeliveryEvent(
  row: ChannelDeliveryEventRow,
): ChannelDeliveryEventView {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    channelId: row.channel_id,
    conversationId: row.conversation_id ?? null,
    sessionId: row.session_id ?? null,
    runId: row.run_id ?? null,
    direction: row.direction,
    eventKind: row.event_kind,
    externalEventId: row.external_event_id ?? null,
    deliveryKey: row.delivery_key ?? null,
    replyPart: Number(row.reply_part ?? 0),
    externalPeerId: row.external_peer_id ?? null,
    providerAssetId: row.provider_asset_id ?? null,
    providerMessageId: row.provider_message_id ?? null,
    replyToProviderMessageId: row.reply_to_provider_message_id ?? null,
    payload: object(row.payload),
    payloadRef: row.payload_ref ?? null,
    status: row.status,
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 0),
    nextAttemptAt: iso(row.next_attempt_at),
    errorCode: row.error_code ?? null,
    errorMessage: row.error_message ?? null,
    occurredAt: iso(row.occurred_at),
    completedAt: iso(row.completed_at),
    sentAt: iso(row.sent_at),
    deliveredAt: iso(row.delivered_at),
    readAt: iso(row.read_at),
    failedAt: iso(row.failed_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export async function getChannelDeliveryEventRow(
  exec: ChannelQueryExecutor,
  tenantId: string,
  id: string,
): Promise<ChannelDeliveryEventRow | undefined> {
  return exec.one<ChannelDeliveryEventRow>(
    `select * from channel_delivery_events where tenant_id = $1 and id = $2`,
    [tenantId, id],
  );
}

export async function findInboundChannelDeliveryEventRow(
  exec: ChannelQueryExecutor,
  channelId: string,
  externalEventId: string,
): Promise<ChannelDeliveryEventRow | undefined> {
  return exec.one<ChannelDeliveryEventRow>(
    `select * from channel_delivery_events
     where channel_id = $1 and direction = 'inbound' and external_event_id = $2`,
    [channelId, externalEventId],
  );
}

export async function findOutboundChannelDeliveryEventRow(
  exec: ChannelQueryExecutor,
  channelId: string,
  deliveryKey: string,
): Promise<ChannelDeliveryEventRow | undefined> {
  return exec.one<ChannelDeliveryEventRow>(
    `select * from channel_delivery_events
     where channel_id = $1 and direction = 'outbound' and delivery_key = $2`,
    [channelId, deliveryKey],
  );
}

export interface ListChannelDeliveryEventsInput {
  tenantId: string;
  channelId?: string;
  conversationId?: string;
  runId?: string;
  direction?: ChannelDeliveryDirection;
  status?: ChannelDeliveryStatus;
  limit?: number;
}

/** Read-only delivery ledger helper for later management/webhook APIs. */
export async function listChannelDeliveryEvents(
  exec: ChannelQueryExecutor,
  input: ListChannelDeliveryEventsInput,
): Promise<ChannelDeliveryEventView[]> {
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 100), 1), 500);
  const rows = await exec.query<ChannelDeliveryEventRow>(
    `select *
     from channel_delivery_events
     where tenant_id = $1
       and ($2::text is null or channel_id = $2)
       and ($3::text is null or conversation_id = $3)
       and ($4::text is null or run_id = $4)
       and ($5::text is null or direction = $5)
       and ($6::text is null or status = $6)
     order by created_at asc, id asc
     limit $7`,
    [
      input.tenantId,
      input.channelId ?? null,
      input.conversationId ?? null,
      input.runId ?? null,
      input.direction ?? null,
      input.status ?? null,
      limit,
    ],
  );
  return rows.map(serializeChannelDeliveryEvent);
}
