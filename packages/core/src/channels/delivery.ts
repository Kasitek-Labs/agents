import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Database } from "../../../db/src/db.js";
import type { ServerConfig } from "../config.js";
import {
  EntitlementError,
  createManagedEntitlements,
  type ManagedEntitlements,
} from "../managed-entitlements.js";
import { channelChatOwner, channelExecutionPrincipalId, ACTIVE_RUN_STATUSES, shortChatTitle } from "../chat.js";
import { redactSecrets } from "../security.js";
import { PgSessionTranscriptStore } from "../session-transcript.js";
import { decryptUiSecret } from "../ui-auth.js";
import {
  ChannelAdapterError,
  channelInboundEventSchema,
  containsControlCharacter,
  messagingChannelAdapter,
  parseMessagingRoutingConfig,
  routingInboundAssetId,
  type ChannelInboundEvent,
  type ChannelProviderContext,
  type ChannelSendRequest,
  type ChannelSendResult,
  type MessagingChannelKind,
  type MessagingRoutingConfig,
} from "./adapters/contracts.js";
import {
  ChannelError,
  channelUsageLimitsSchema,
  type ChannelKind,
  type ChannelUsageLimits,
} from "./contracts.js";
import { recoverPendingChannelTranscripts } from "./transcript-recovery.js";
import {
  channelDeliveryBackoffMs,
  channelReplyDeliveryKey,
  generateChannelDeliveryEventId,
  serializeChannelDeliveryEvent,
  type ChannelDeliveryEventRow,
  type ChannelDeliveryEventView,
  type ChannelDeliveryStatus,
} from "./delivery-store.js";
import {
  checkChannelSpendCapacity,
  configuredPerRunSpendLimit,
  insertChannelSpendReservation,
} from "./spend.js";
import {
  executorForClient,
  generateChannelConversationId,
  insertChannelConversationRow,
  type AgentChannelRow,
  type ChannelConversationRow,
} from "./store.js";

const MESSAGING_KINDS: ReadonlySet<string> = new Set([
  "whatsapp",
  "facebook",
  "instagram",
  "telegram",
]);
const RECEIPT_RANK: Record<string, number> = {
  accepted: 1,
  sent: 1,
  delivered: 2,
  read: 3,
};
const TERMINAL_SUCCESS_STATUSES: ReadonlySet<string> = new Set([
  "sent",
  "delivered",
  "read",
]);
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_LEASE_MS = 45_000;
const INBOUND_LEASE_MS = 60_000;
const MAX_MESSAGE_CHARS_BY_KIND: Record<string, number> = {
  whatsapp: 4096,
  telegram: 4096,
  facebook: 1000,
  instagram: 1000,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asDate(value: unknown): Date {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

function isMessagingKind(value: string): value is MessagingChannelKind {
  return MESSAGING_KINDS.has(value);
}

interface DeliveryChannelConfig {
  limits: ChannelUsageLimits;
  routing?: MessagingRoutingConfig;
}

function parseDeliveryChannelConfig(channel: AgentChannelRow): DeliveryChannelConfig {
  if (!isMessagingKind(channel.kind)) {
    throw new ChannelError(400, "CHANNEL_KIND_UNSUPPORTED", "Channel does not support messaging delivery.");
  }
  const raw = isRecord(channel.config_json) ? channel.config_json : undefined;
  if (!raw) {
    throw new ChannelError(500, "CHANNEL_CONFIG_INVALID", "Stored channel configuration is invalid.");
  }
  const limitsResult = channelUsageLimitsSchema.safeParse(
    raw.limits === undefined ? {} : raw.limits,
  );
  if (!limitsResult.success) {
    throw new ChannelError(500, "CHANNEL_CONFIG_INVALID", "Stored channel configuration is invalid.");
  }
  let routing: MessagingRoutingConfig | undefined;
  if (raw.routing !== undefined) {
    try {
      routing = parseMessagingRoutingConfig(channel.kind, raw.routing);
    } catch (error) {
      if (error instanceof ChannelAdapterError) {
        throw new ChannelError(500, "CHANNEL_CONFIG_INVALID", "Stored channel configuration is invalid.");
      }
      throw error;
    }
  }
  return {
    limits: limitsResult.data,
    ...(routing ? { routing } : {}),
  };
}

function assertEventAssetMatchesRouting(
  config: DeliveryChannelConfig,
  assetId: string,
): void {
  if (!config.routing) return;
  const expected = routingInboundAssetId(config.routing);
  if (assetId !== expected) {
    throw new ChannelError(
      400,
      "CHANNEL_ASSET_MISMATCH",
      "Provider asset does not match the configured channel route.",
      { fieldPath: "assetId" },
    );
  }
}

function outboundRecipientId(
  kind: ChannelKind,
  assetId: string,
  externalPeerId: string,
): string {
  if (kind === "facebook" || kind === "instagram") {
    const prefix = `${assetId}:`;
    if (externalPeerId.startsWith(prefix) && externalPeerId.length > prefix.length) {
      return externalPeerId.slice(prefix.length);
    }
    if (externalPeerId.includes(":")) {
      throw new ChannelError(
        409,
        "CHANNEL_DESTINATION_INVALID",
        "The channel conversation destination is unavailable.",
      );
    }
  }
  return externalPeerId;
}

function splitReplyParts(text: string, kind: ChannelKind): string[] {
  const maximum = MAX_MESSAGE_CHARS_BY_KIND[kind] ?? 4096;
  const points = Array.from(text);
  const parts: string[] = [];
  for (let offset = 0; offset < points.length; offset += maximum) {
    parts.push(points.slice(offset, offset + maximum).join(""));
  }
  return parts.length > 0 ? parts : [""];
}

function parseRequestPayload(payload: Record<string, unknown>): ChannelSendRequest {
  const assetId = payload.assetId;
  const recipientId = payload.recipientId;
  const text = payload.text;
  if (
    typeof assetId !== "string" ||
    !assetId ||
    containsControlCharacter(assetId) ||
    typeof recipientId !== "string" ||
    !recipientId ||
    containsControlCharacter(recipientId) ||
    typeof text !== "string"
  ) {
    throw new ChannelError(
      400,
      "CHANNEL_DELIVERY_REQUEST_INVALID",
      "Stored outbound channel request is invalid.",
    );
  }
  const request: ChannelSendRequest = { assetId, recipientId, text };
  if (payload.attachments !== undefined) {
    if (!Array.isArray(payload.attachments)) {
      throw new ChannelError(400, "CHANNEL_DELIVERY_REQUEST_INVALID", "Stored outbound attachments are invalid.");
    }
    request.attachments = payload.attachments as ChannelSendRequest["attachments"];
  }
  if (typeof payload.replyToProviderMessageId === "string" && payload.replyToProviderMessageId) {
    request.replyToProviderMessageId = payload.replyToProviderMessageId;
  }
  if (payload.template !== undefined) {
    if (!isRecord(payload.template)) {
      throw new ChannelError(400, "CHANNEL_DELIVERY_REQUEST_INVALID", "Stored outbound template is invalid.");
    }
    request.template = payload.template as ChannelSendRequest["template"];
  }
  if (payload.buttons !== undefined) {
    if (!Array.isArray(payload.buttons)) {
      throw new ChannelError(400, "CHANNEL_DELIVERY_REQUEST_INVALID", "Stored outbound buttons are invalid.");
    }
    request.buttons = payload.buttons as ChannelSendRequest["buttons"];
  }
  return request;
}

function decryptChannelCredentials(
  secretsKey: string,
  encrypted: string | null,
): Record<string, string> {
  if (!encrypted) return {};
  try {
    const raw = decryptUiSecret(secretsKey, encrypted);
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) throw new Error("invalid credentials");
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== "string" || !value) throw new Error("invalid credential entry");
      result[key] = value;
    }
    return result;
  } catch {
    throw new ChannelError(
      500,
      "CHANNEL_CREDENTIAL_UNAVAILABLE",
      "Channel credentials could not be resolved.",
    );
  }
}

interface ReceiptUpdate {
  tenantId: string;
  channelId: string;
  providerMessageId: string;
  status: "accepted" | "sent" | "delivered" | "read" | "failed";
  occurredAt?: Date | string | null;
  errorCode?: string | null;
  now: Date;
}

async function applyReceiptToOutbound(
  client: PoolClient,
  update: ReceiptUpdate,
): Promise<number> {
  const rows = await client.query<ChannelDeliveryEventRow>(
    `select *
     from channel_delivery_events
     where tenant_id = $1
       and channel_id = $2
       and direction = 'outbound'
       and provider_message_id = $3
     for update`,
    [update.tenantId, update.channelId, update.providerMessageId],
  );
  let changed = 0;
  const occurredAt = update.occurredAt ? asDate(update.occurredAt) : update.now;
  for (const row of rows.rows) {
    if (update.status === "failed") {
      if (row.status === "delivered" || row.status === "read") continue;
      const updated = await client.query(
        `update channel_delivery_events
         set status = 'failed',
             error_code = coalesce($2, error_code),
             failed_at = coalesce(failed_at, $3),
             completed_at = coalesce(completed_at, $3),
             updated_at = $4
         where id = $1
         returning id`,
        [row.id, update.errorCode ?? null, occurredAt, update.now],
      );
      changed += updated.rowCount ?? 0;
      continue;
    }
    const incomingRank = RECEIPT_RANK[update.status] ?? 0;
    const currentRank = RECEIPT_RANK[row.status] ?? 0;
    if (incomingRank <= currentRank) continue;
    const nextStatus =
      update.status === "accepted" ? "sent" : update.status;
    const updated = await client.query(
      `update channel_delivery_events
       set status = $2,
           sent_at = case when $2 in ('sent', 'delivered', 'read')
             then coalesce(sent_at, $3) else sent_at end,
           delivered_at = case when $2 in ('delivered', 'read')
             then coalesce(delivered_at, $3) else delivered_at end,
           read_at = case when $2 = 'read' then coalesce(read_at, $3) else read_at end,
           completed_at = coalesce(completed_at, $3),
           error_code = case when $2 = 'read' then null else error_code end,
           error_message = case when $2 = 'read' then null else error_message end,
           updated_at = $4
       where id = $1
       returning id`,
      [row.id, nextStatus, occurredAt, update.now],
    );
    changed += updated.rowCount ?? 0;
  }
  return changed;
}

async function replayReceiptsForOutbound(
  client: PoolClient,
  input: {
    tenantId: string;
    channelId: string;
    providerMessageId: string;
    now: Date;
  },
): Promise<void> {
  const receipts = await client.query<{ payload: Record<string, unknown> }>(
    `select payload
     from channel_delivery_events
     where tenant_id = $1
       and channel_id = $2
       and direction = 'inbound'
       and event_kind = 'receipt'
       and payload->>'providerMessageId' = $3
     order by created_at asc, id asc`,
    [input.tenantId, input.channelId, input.providerMessageId],
  );
  for (const receipt of receipts.rows) {
    const payload = isRecord(receipt.payload) ? receipt.payload : {};
    const status = payload.status;
    if (
      status !== "accepted" &&
      status !== "sent" &&
      status !== "delivered" &&
      status !== "read" &&
      status !== "failed"
    ) {
      continue;
    }
    await applyReceiptToOutbound(client, {
      tenantId: input.tenantId,
      channelId: input.channelId,
      providerMessageId: input.providerMessageId,
      status,
      occurredAt: typeof payload.occurredAt === "string" ? payload.occurredAt : null,
      errorCode: typeof payload.errorCode === "string" ? payload.errorCode : null,
      now: input.now,
    });
  }
}

async function cancelLaterReplyParts(
  client: PoolClient,
  event: ChannelDeliveryEventRow,
  errorCode: string,
  now: Date,
): Promise<void> {
  if (!event.run_id) return;
  await client.query(
    `update channel_delivery_events
     set status = 'cancelled',
         error_code = $4,
         lease_owner = null,
         lease_expires_at = null,
         completed_at = coalesce(completed_at, $3),
         updated_at = $3
     where tenant_id = $1
       and direction = 'outbound'
       and run_id = $2
       and reply_part > $5
       and status in ('pending', 'retrying')`,
    [event.tenant_id, event.run_id, now, errorCode, Number(event.reply_part ?? 0)],
  );
}

export type RecordChannelInboundEventInput =
  | {
      channelId: string;
      tenantId?: string;
      now?: Date;
      event: unknown;
    }
  | ({
      channelId: string;
      tenantId?: string;
      now?: Date;
    } & ChannelInboundEvent);

export interface RecordChannelInboundEventResult {
  event: ChannelDeliveryEventView;
  duplicate: boolean;
  created: boolean;
}

function normalizeInboundEventInput(input: RecordChannelInboundEventInput): {
  channelId: string;
  tenantId?: string;
  now: Date;
  event: ChannelInboundEvent;
} {
  const channelId = input.channelId;
  if (typeof channelId !== "string" || !channelId.trim() || containsControlCharacter(channelId)) {
    throw new ChannelError(400, "INVALID_CHANNEL_EVENT", "channelId is required.", {
      fieldPath: "channelId",
    });
  }
  const raw =
    "event" in input && input.event !== undefined
      ? input.event
      : Object.fromEntries(
          Object.entries(input).filter(([key]) => key !== "channelId" && key !== "tenantId" && key !== "now"),
        );
  const candidate = isRecord(raw)
    ? {
        attachments: [],
        echo: false,
        occurredAt: null,
        providerMessageId: null,
        ...raw,
      }
    : raw;
  const parsed = channelInboundEventSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new ChannelError(400, "INVALID_CHANNEL_EVENT", "Channel event is invalid.");
  }
  return {
    channelId,
    ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
    now: asDate(input.now),
    event: parsed.data,
  };
}

/**
 * Persist one already-verified, normalized provider event and make its work
 * durable before the webhook layer acknowledges the provider. Duplicate
 * (channel, external event id) receipts return the existing row without
 * re-queueing any work. Receipts update matching outbound rows atomically.
 */
export async function recordVerifiedInboundEvent(
  db: Database,
  input: RecordChannelInboundEventInput,
): Promise<RecordChannelInboundEventResult> {
  const normalized = normalizeInboundEventInput(input);
  const event = normalized.event;
  try {
    return await db.tx(async (client) => {
      const channelResult = await client.query<AgentChannelRow>(
        `select *
         from agent_channels
         where id = $1
           and ($2::text is null or tenant_id = $2)
         for update`,
        [normalized.channelId, normalized.tenantId ?? null],
      );
      const channel = channelResult.rows[0];
      if (!channel) {
        throw new ChannelError(404, "CHANNEL_NOT_FOUND", "Channel not found.");
      }
      if (!isMessagingKind(channel.kind)) {
        throw new ChannelError(400, "CHANNEL_KIND_UNSUPPORTED", "Channel does not accept provider webhooks.");
      }
      const config = parseDeliveryChannelConfig(channel);
      assertEventAssetMatchesRouting(config, event.assetId);

      const now = normalized.now;
      const isReceipt = event.kind === "receipt";
      const isEcho = event.kind === "message" && event.echo === true;
      const initialStatus: ChannelDeliveryStatus = isReceipt
        ? "completed"
        : isEcho
          ? "skipped"
          : "pending";
      const initialError = isEcho ? "ECHO" : null;
      const initialCompletedAt = initialStatus === "pending" ? null : now;
      const eventId = generateChannelDeliveryEventId();

      const inserted = await client.query<ChannelDeliveryEventRow>(
        `insert into channel_delivery_events(
           id, tenant_id, channel_id, direction, event_kind, external_event_id,
           reply_part, external_peer_id, provider_asset_id, provider_message_id,
           reply_to_provider_message_id, payload, status, attempts, max_attempts,
           next_attempt_at, error_code, occurred_at, completed_at, created_at, updated_at
         ) values (
           $1, $2, $3, 'inbound', $4, $5,
           0, $6, $7, $8,
           $9, $10::jsonb, $11, 0, $12,
           $13, $14, $15, $16, $13, $13
         )
         on conflict do nothing
         returning *`,
        [
          eventId,
          channel.tenant_id,
          channel.id,
          isReceipt ? "receipt" : "message",
          event.eventId,
          event.externalConversationId,
          event.assetId,
          event.providerMessageId ?? null,
          event.replyToProviderMessageId ?? null,
          JSON.stringify(event),
          initialStatus,
          DEFAULT_MAX_ATTEMPTS,
          now,
          initialError,
          event.occurredAt ?? null,
          initialCompletedAt,
        ],
      );

      await client.query(
        `update agent_channels
         set last_event_at = greatest(coalesce(last_event_at, $2), $2)
         where id = $1 and tenant_id = $3`,
        [channel.id, now, channel.tenant_id],
      );

      const insertedRow = inserted.rows[0];
      if (insertedRow) {
        if (
          isReceipt &&
          event.providerMessageId &&
          (event.status === "accepted" ||
            event.status === "sent" ||
            event.status === "delivered" ||
            event.status === "read" ||
            event.status === "failed")
        ) {
          await applyReceiptToOutbound(client, {
            tenantId: channel.tenant_id,
            channelId: channel.id,
            providerMessageId: event.providerMessageId,
            status: event.status,
            occurredAt: event.occurredAt ?? null,
            errorCode: event.errorCode ?? null,
            now,
          });
        }
        return {
          event: serializeChannelDeliveryEvent(insertedRow),
          duplicate: false,
          created: true,
        };
      }

      const existing = await client.query<ChannelDeliveryEventRow>(
        `select *
         from channel_delivery_events
         where channel_id = $1
           and direction = 'inbound'
           and external_event_id = $2`,
        [channel.id, event.eventId],
      );
      if (!existing.rows[0]) {
        throw new ChannelError(
          503,
          "CHANNEL_EVENT_PERSISTENCE_FAILED",
          "The channel event could not be persisted.",
          { retryable: true },
        );
      }
      return {
        event: serializeChannelDeliveryEvent(existing.rows[0]),
        duplicate: true,
        created: false,
      };
    });
  } catch (error) {
    if (error instanceof ChannelError) throw error;
    throw new ChannelError(
      503,
      "CHANNEL_EVENT_PERSISTENCE_FAILED",
      "The channel event could not be persisted.",
      { retryable: true },
    );
  }
}

/** Alias kept explicit for the public webhook layer. */
export const recordVerifiedChannelInboundEvent = recordVerifiedInboundEvent;

export interface RecordChannelDeliveryReceiptInput {
  channelId: string;
  tenantId?: string;
  providerMessageId: string;
  status: "accepted" | "sent" | "delivered" | "read" | "failed";
  occurredAt?: Date | string | null;
  errorCode?: string | null;
  now?: Date;
}

/** Apply a provider delivery/read/failure receipt directly to outbound rows. */
export async function recordChannelDeliveryReceipt(
  db: Database,
  input: RecordChannelDeliveryReceiptInput,
): Promise<{ updated: number }> {
  if (!input.providerMessageId || containsControlCharacter(input.providerMessageId)) {
    throw new ChannelError(400, "INVALID_CHANNEL_RECEIPT", "providerMessageId is required.");
  }
  const now = asDate(input.now);
  return db.tx(async (client) => {
    const channel = await client.query<AgentChannelRow>(
      `select * from agent_channels
       where id = $1 and ($2::text is null or tenant_id = $2)`,
      [input.channelId, input.tenantId ?? null],
    );
    const row = channel.rows[0];
    if (!row) throw new ChannelError(404, "CHANNEL_NOT_FOUND", "Channel not found.");
    const updated = await applyReceiptToOutbound(client, {
      tenantId: row.tenant_id,
      channelId: row.id,
      providerMessageId: input.providerMessageId,
      status: input.status,
      occurredAt: input.occurredAt ?? null,
      errorCode: input.errorCode ?? null,
      now,
    });
    return { updated };
  });
}

export interface EnqueueChannelOutboundInput {
  channelId: string;
  tenantId?: string;
  conversationId?: string | null;
  sessionId?: string | null;
  runId?: string | null;
  externalPeerId?: string | null;
  deliveryKey?: string;
  replyPart?: number;
  request: ChannelSendRequest;
  payloadRef?: string | null;
  availableAt?: Date | null;
  maxAttempts?: number;
  now?: Date;
}

export interface EnqueueChannelOutboundResult {
  event: ChannelDeliveryEventView;
  duplicate: boolean;
  created: boolean;
}

/** Persist outbound intent (never contacts a provider) with a stable key. */
export async function enqueueChannelOutbound(
  db: Database,
  input: EnqueueChannelOutboundInput,
): Promise<EnqueueChannelOutboundResult> {
  const replyPart = input.replyPart ?? 0;
  if (!Number.isInteger(replyPart) || replyPart < 0) {
    throw new ChannelError(400, "INVALID_CHANNEL_DELIVERY", "replyPart must be a non-negative integer.");
  }
  const deliveryKey =
    input.deliveryKey ??
    (input.runId ? channelReplyDeliveryKey(input.channelId, input.runId, replyPart) : undefined);
  if (!deliveryKey || !deliveryKey.trim() || containsControlCharacter(deliveryKey)) {
    throw new ChannelError(
      400,
      "INVALID_CHANNEL_DELIVERY",
      "A stable deliveryKey or runId is required for outbound delivery.",
    );
  }
  const request = parseRequestPayload(input.request as unknown as Record<string, unknown>);
  const now = asDate(input.now);
  return db.tx(async (client) => {
    const channelResult = await client.query<AgentChannelRow>(
      `select * from agent_channels
       where id = $1 and ($2::text is null or tenant_id = $2)`,
      [input.channelId, input.tenantId ?? null],
    );
    const channel = channelResult.rows[0];
    if (!channel) throw new ChannelError(404, "CHANNEL_NOT_FOUND", "Channel not found.");
    if (!isMessagingKind(channel.kind)) {
      throw new ChannelError(400, "CHANNEL_KIND_UNSUPPORTED", "Channel does not support messaging delivery.");
    }
    const config = parseDeliveryChannelConfig(channel);
    assertEventAssetMatchesRouting(config, request.assetId);

    const id = generateChannelDeliveryEventId();
    const inserted = await client.query<ChannelDeliveryEventRow>(
      `insert into channel_delivery_events(
         id, tenant_id, channel_id, conversation_id, session_id, run_id,
         direction, event_kind, delivery_key, reply_part, external_peer_id,
         provider_asset_id, provider_message_id, reply_to_provider_message_id,
         payload, payload_ref, status, attempts, max_attempts, next_attempt_at,
         created_at, updated_at
       ) values (
         $1, $2, $3, $4, $5, $6,
         'outbound', 'message', $7, $8, $9,
         $10, null, $11,
         $12::jsonb, $13, 'pending', 0, $14, $15,
         $16, $16
       )
       on conflict do nothing
       returning *`,
      [
        id,
        channel.tenant_id,
        channel.id,
        input.conversationId ?? null,
        input.sessionId ?? null,
        input.runId ?? null,
        deliveryKey,
        replyPart,
        input.externalPeerId ?? null,
        request.assetId,
        request.replyToProviderMessageId ?? null,
        JSON.stringify(request),
        input.payloadRef ?? null,
        Math.max(1, Math.trunc(input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)),
        input.availableAt ? asDate(input.availableAt) : now,
        now,
      ],
    );
    const insertedRow = inserted.rows[0];
    if (insertedRow) {
      return {
        event: serializeChannelDeliveryEvent(insertedRow),
        duplicate: false,
        created: true,
      };
    }
    const existing = await client.query<ChannelDeliveryEventRow>(
      `select * from channel_delivery_events
       where channel_id = $1 and direction = 'outbound' and delivery_key = $2`,
      [channel.id, deliveryKey],
    );
    if (!existing.rows[0]) {
      throw new ChannelError(500, "CHANNEL_DELIVERY_PERSISTENCE_FAILED", "Outbound delivery could not be persisted.");
    }
    return {
      event: serializeChannelDeliveryEvent(existing.rows[0]),
      duplicate: true,
      created: false,
    };
  });
}

export const enqueueChannelOutboundMessage = enqueueChannelOutbound;

export interface ProcessInboundOptions {
  limit?: number;
  now?: Date;
  workerId?: string;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  config?: ServerConfig;
  managedEntitlements?: ManagedEntitlements;
}

export interface InboundProcessSummary {
  processed: number;
  queued: number;
  skipped: number;
  deferred: number;
  failed: number;
  events: ChannelDeliveryEventView[];
}

interface InboundClaim extends ChannelDeliveryEventRow {
  claim_owner: string;
}

async function claimInboundEvent(
  db: Database,
  options: ProcessInboundOptions,
  excludeIds: readonly string[] = [],
): Promise<InboundClaim | undefined> {
  const now = asDate(options.now);
  const leaseOwner = `${options.workerId ?? "channel-delivery"}:${randomUUID().slice(0, 12)}`;
  return db.tx(async (client) => {
    await client.query(
      `update channel_delivery_events
       set status = 'dead',
           error_code = coalesce(error_code, 'PROCESSING_LEASE_EXPIRED'),
           lease_owner = null,
           lease_expires_at = null,
           completed_at = coalesce(completed_at, $1),
           updated_at = $1
       where direction = 'inbound'
         and status = 'processing'
         and lease_expires_at is not null
         and lease_expires_at < $1
         and attempts >= max_attempts`,
      [now],
    );
    const result = await client.query<ChannelDeliveryEventRow>(
      `with ready as (
         select e.id
         from channel_delivery_events e
         where e.direction = 'inbound'
           and e.status in ('pending', 'processing')
           and e.attempts < e.max_attempts
           and e.next_attempt_at <= $2
           and (e.lease_expires_at is null or e.lease_expires_at < $2)
           and (e.status = 'pending' or e.status = 'processing')
           and (cardinality($4::text[]) = 0 or not (e.id = any($4::text[])))
           and not exists (
             select 1
             from channel_delivery_events prior
             where prior.direction = 'inbound'
               and prior.channel_id = e.channel_id
               and prior.id <> e.id
               and prior.status in ('pending', 'processing')
               and (prior.created_at, prior.id) < (e.created_at, e.id)
               and (
                 (prior.conversation_id is not null and prior.conversation_id = e.conversation_id)
                 or coalesce(prior.external_peer_id, prior.payload->>'externalConversationId')
                    = coalesce(e.external_peer_id, e.payload->>'externalConversationId')
               )
           )
         order by e.created_at asc, e.id asc
         for update skip locked
         limit 1
       )
       update channel_delivery_events e
       set status = 'processing',
           attempts = e.attempts + 1,
           lease_owner = $1,
           lease_expires_at = $2 + ($3::int * interval '1 millisecond'),
           updated_at = $2
       from ready
       where e.id = ready.id
       returning e.*`,
      [leaseOwner, now, INBOUND_LEASE_MS, [...excludeIds]],
    );
    if (!result.rows[0]) return undefined;
    return { ...result.rows[0], claim_owner: leaseOwner };
  });
}

type InboundOutcome =
  | { kind: "queued" | "skipped"; row: ChannelDeliveryEventRow }
  | { kind: "deferred"; row: ChannelDeliveryEventRow };

async function finishInboundDeferred(
  client: PoolClient,
  event: InboundClaim,
  now: Date,
): Promise<ChannelDeliveryEventRow> {
  const updated = await client.query<ChannelDeliveryEventRow>(
    `update channel_delivery_events
     set status = 'pending',
         attempts = greatest(attempts - 1, 0),
         lease_owner = null,
         lease_expires_at = null,
         next_attempt_at = $4,
         updated_at = $4
     where id = $1 and status = 'processing' and lease_owner = $2 and attempts = $3
     returning *`,
    [event.id, event.claim_owner, event.attempts, now],
  );
  return updated.rows[0] as ChannelDeliveryEventRow;
}

async function markInboundSkipped(
  client: PoolClient,
  event: InboundClaim,
  errorCode: string,
  now: Date,
): Promise<ChannelDeliveryEventRow> {
  const updated = await client.query<ChannelDeliveryEventRow>(
    `update channel_delivery_events
     set status = 'skipped',
         error_code = $4,
         error_message = null,
         lease_owner = null,
         lease_expires_at = null,
         completed_at = coalesce(completed_at, $3),
         updated_at = $3
     where id = $1 and status = 'processing' and lease_owner = $2
     returning *`,
    [event.id, event.claim_owner, now, errorCode],
  );
  return updated.rows[0] as ChannelDeliveryEventRow;
}

async function processClaimedInboundEvent(
  db: Database,
  event: InboundClaim,
  options: ProcessInboundOptions,
): Promise<InboundOutcome> {
  const now = asDate(options.now);
  return db.tx(async (client) => {
    const locked = await client.query<ChannelDeliveryEventRow>(
      `select * from channel_delivery_events
       where id = $1 and status = 'processing' and lease_owner = $2
       for update`,
      [event.id, event.claim_owner],
    );
    const current = locked.rows[0];
    if (!current) {
      return { kind: "deferred", row: event };
    }

    const parsed = channelInboundEventSchema.safeParse(
      isRecord(current.payload)
        ? {
            attachments: [],
            echo: false,
            occurredAt: null,
            providerMessageId: null,
            ...current.payload,
          }
        : current.payload,
    );
    if (!parsed.success) {
      return {
        kind: "skipped",
        row: await markInboundSkipped(client, event, "UNSUPPORTED_EVENT", now),
      };
    }
    const inbound = parsed.data;

    if (inbound.kind === "receipt") {
      if (inbound.providerMessageId) {
        if (
          inbound.status === "accepted" ||
          inbound.status === "sent" ||
          inbound.status === "delivered" ||
          inbound.status === "read" ||
          inbound.status === "failed"
        ) {
          await applyReceiptToOutbound(client, {
            tenantId: current.tenant_id,
            channelId: current.channel_id,
            providerMessageId: inbound.providerMessageId,
            status: inbound.status,
            occurredAt: inbound.occurredAt,
            errorCode: inbound.errorCode ?? null,
            now,
          });
        }
      }
      const completed = await markInboundSkipped(client, event, "RECEIPT_PROCESSED", now);
      const updated = await client.query<ChannelDeliveryEventRow>(
        `update channel_delivery_events
         set status = 'completed', error_code = null, completed_at = coalesce(completed_at, $2), updated_at = $2
         where id = $1 returning *`,
        [completed.id, now],
      );
      return { kind: "skipped", row: updated.rows[0] as ChannelDeliveryEventRow };
    }

    if (inbound.echo) {
      return {
        kind: "skipped",
        row: await markInboundSkipped(client, event, "ECHO", now),
      };
    }

    const channelResult = await client.query<AgentChannelRow>(
      `select * from agent_channels
       where id = $1 and tenant_id = $2
       for update`,
      [current.channel_id, current.tenant_id],
    );
    const channel = channelResult.rows[0];
    if (!channel) {
      return {
        kind: "skipped",
        row: await markInboundSkipped(client, event, "CHANNEL_NOT_FOUND", now),
      };
    }
    if (!isMessagingKind(channel.kind)) {
      return {
        kind: "skipped",
        row: await markInboundSkipped(client, event, "UNSUPPORTED_CHANNEL_KIND", now),
      };
    }
    if (channel.status !== "active") {
      return {
        kind: "skipped",
        row: await markInboundSkipped(client, event, "CHANNEL_PAUSED", now),
      };
    }
    if (options.managedEntitlements?.enabled) {
      try {
        await options.managedEntitlements.requireExecution(channel.tenant_id);
      } catch (error) {
        if (error instanceof EntitlementError) {
          return {
            kind: "skipped",
            row: await markInboundSkipped(client, event, error.code, now),
          };
        }
        throw error;
      }
    }

    let config: DeliveryChannelConfig;
    try {
      config = parseDeliveryChannelConfig(channel);
      assertEventAssetMatchesRouting(config, inbound.assetId);
    } catch (error) {
      return {
        kind: "skipped",
        row: await markInboundSkipped(
          client,
          event,
          error instanceof ChannelError ? error.code : "CHANNEL_CONFIG_INVALID",
          now,
        ),
      };
    }

    const liveResult = await client.query<{
      deployment_id: string;
      version_id: string;
      version: number;
      config: unknown;
    }>(
      `select ep.deployment_id, d.version_id, av.version, av.config
       from environment_pointers ep
       join deployments d
         on d.id = ep.deployment_id
        and d.tenant_id = ep.tenant_id
        and d.agent_id = ep.agent_id
       join agent_versions av on av.id = d.version_id
       where ep.tenant_id = $1
         and ep.agent_id = $2
         and (
           $3::text is null
           or (ep.project_id = $3 and ep.environment_id is not distinct from $4)
         )
         and d.paused = false
         and av.published = true
       order by ep.updated_at desc, ep.revision desc, ep.created_at desc
       limit 1`,
      [channel.tenant_id, channel.agent_id, channel.project_id, channel.environment_id],
    );
    const live = liveResult.rows[0];
    if (!live) {
      return {
        kind: "skipped",
        row: await markInboundSkipped(client, event, "AGENT_NOT_DEPLOYED", now),
      };
    }

    const peer = inbound.externalConversationId;
    const conversationResult = await client.query<ChannelConversationRow>(
      `select * from channel_conversations
       where tenant_id = $1 and channel_id = $2 and external_peer_id = $3
       for update`,
      [channel.tenant_id, channel.id, peer],
    );
    let conversation = conversationResult.rows[0];

    if (conversation && conversation.status === "paused_handoff") {
      return {
        kind: "skipped",
        row: await markInboundSkipped(client, event, "CONVERSATION_HANDOFF", now),
      };
    }

    const agentResult = await client.query<{
      id: string;
      tenant_id: string;
      project_id: string | null;
      environment_id: string | null;
    }>(
      `select id, tenant_id, project_id, environment_id
       from agents where id = $1 and tenant_id = $2`,
      [channel.agent_id, channel.tenant_id],
    );
    const agent = agentResult.rows[0];
    if (!agent) {
      return {
        kind: "skipped",
        row: await markInboundSkipped(client, event, "CHANNEL_AGENT_NOT_FOUND", now),
      };
    }
    const scopeProjectId = channel.project_id ?? agent.project_id ?? null;
    const scopeEnvironmentId = channel.environment_id ?? agent.environment_id ?? null;
    const executionPrincipalId = channelExecutionPrincipalId(channel.id);

    if (!conversation) {
      const conversationId = generateChannelConversationId();
      const sessionId = randomUUID();
      const conversationOwner = channelChatOwner({
        tenantId: channel.tenant_id,
        channelId: channel.id,
        conversationId,
      });
      await client.query(
        `insert into sessions(
           session_id, tenant_id, kind, visibility, root_session_id, deployment_id,
           active_agent_id, model, reasoning_effort, title, descriptor, created_at, updated_at,
           project_id, environment_id, memory_subject_type, memory_subject_id, memory_temporary,
           mode, owner_principal_id, owner_kind, origin, title_manual, revision,
           last_activity_at, deployment_pinned, deployment_pinned_at
         ) values (
           $1, $2, 'root', 'user', $1, $3, $4, null, null, null,
           jsonb_build_object(
             'sessionId', $1::text,
             'agentId', $4::text,
             'status', 'idle',
             'createdAtMs', (extract(epoch from now()) * 1000)::bigint,
             'updatedAtMs', (extract(epoch from now()) * 1000)::bigint
           ),
           now(), now(), $5, $6, 'channel-visitor', $7, false,
           'live', $8, 'channel-visitor', 'channel', false, 1,
           now(), false, null
         )`,
        [
          sessionId,
          channel.tenant_id,
          live.deployment_id,
          channel.agent_id,
          scopeProjectId,
          scopeEnvironmentId,
          conversationId,
          conversationOwner.ownerPrincipalId,
        ],
      );
      conversation = await insertChannelConversationRow(executorForClient(client), {
        id: conversationId,
        tenantId: channel.tenant_id,
        channelId: channel.id,
        sessionId,
        externalPeerId: peer,
        status: "active",
        lastMessageAt: now,
      });
      await client.query(
        `insert into ownership_links(
           resource_type, resource_id, owning_tenant_id, project_id, environment_id,
           created_by_tenant_id, created_by_principal_id, created_via
         ) values ('session', $1, $2, $3, $4, $2, $5, 'channel')
         on conflict (resource_type, resource_id) do nothing`,
        [
          sessionId,
          channel.tenant_id,
          scopeProjectId,
          scopeEnvironmentId,
          executionPrincipalId,
        ],
      );
    }

    const sessionResult = await client.query<{
      session_id: string;
      deleted_at: Date | string | null;
    }>(
      `select session_id, deleted_at
       from sessions
       where session_id = $1 and tenant_id = $2
       for update`,
      [conversation.session_id, channel.tenant_id],
    );
    const session = sessionResult.rows[0];
    if (!session || session.deleted_at !== null) {
      return {
        kind: "skipped",
        row: await markInboundSkipped(client, event, "CONVERSATION_SESSION_MISSING", now),
      };
    }

    await client.query(
      `update channel_delivery_events
       set conversation_id = $3, session_id = $4, updated_at = $2
       where id = $1 and status = 'processing' and lease_owner = $5`,
      [current.id, now, conversation.id, conversation.session_id, event.claim_owner],
    );

    const earlier = await client.query<{ ok: number }>(
      `select 1 as ok
       from channel_delivery_events prior
       where prior.direction = 'inbound'
         and prior.channel_id = $1
         and prior.id <> $2
         and prior.status in ('pending', 'processing')
         and (prior.created_at, prior.id) < ($3::timestamptz, $4)
         and (
           prior.conversation_id = $5
           or coalesce(prior.external_peer_id, prior.payload->>'externalConversationId') = $6
         )
       limit 1`,
      [
        channel.id,
        current.id,
        current.created_at,
        current.id,
        conversation.id,
        conversation.external_peer_id,
      ],
    );
    if (earlier.rows[0]) {
      return { kind: "deferred", row: await finishInboundDeferred(client, event, now) };
    }

    const activeRun = await client.query<{ id: string }>(
      `select id from runs
       where tenant_id = $1 and session_id = $2 and status = any($3::text[])
       order by created_at asc, id asc
       limit 1`,
      [channel.tenant_id, conversation.session_id, [...ACTIVE_RUN_STATUSES]],
    );
    if (activeRun.rows[0]) {
      return { kind: "deferred", row: await finishInboundDeferred(client, event, now) };
    }

    const limits = config.limits;
    const visitorMessageCount = await client.query<{ count: string }>(
      `select count(*)::text as count from runs
       where tenant_id = $1 and session_id = $2`,
      [channel.tenant_id, conversation.session_id],
    );
    if (Number(visitorMessageCount.rows[0]?.count ?? 0) >= limits.maxVisitorMessagesPerConversation) {
      return {
        kind: "skipped",
        row: await markInboundSkipped(client, event, "VISITOR_MESSAGE_LIMIT", now),
      };
    }

    const activeChannelRuns = await client.query<{ count: string }>(
      `select count(*)::text as count
       from runs r
       join channel_conversations cc
         on cc.tenant_id = r.tenant_id and cc.session_id = r.session_id
       where cc.tenant_id = $1 and cc.channel_id = $2
         and r.status = any($3::text[])`,
      [channel.tenant_id, channel.id, [...ACTIVE_RUN_STATUSES]],
    );
    if (Number(activeChannelRuns.rows[0]?.count ?? 0) >= limits.maxConcurrentRuns) {
      return { kind: "deferred", row: await finishInboundDeferred(client, event, now) };
    }

    let channelSpendBudgetUsd: number | undefined;
    if (limits.monthlySpendCapUsd !== null && limits.monthlySpendCapUsd !== undefined) {
      const capacity = await checkChannelSpendCapacity(client as never, {
        tenantId: channel.tenant_id,
        channelId: channel.id,
        capUsd: limits.monthlySpendCapUsd,
        perRunLimitUsd: configuredPerRunSpendLimit(live.config),
      });
      if (!capacity.allowed) {
        return {
          kind: "skipped",
          row: await markInboundSkipped(client, event, "CHANNEL_USAGE_LIMIT", now),
        };
      }
      channelSpendBudgetUsd = capacity.reservedUsd;
    }

    const text =
      (inbound.text ?? "").trim() ||
      (inbound.attachments.length > 0
        ? `[${inbound.attachments.length} attachment${inbound.attachments.length === 1 ? "" : "s"} received]`
        : "");
    if (!text) {
      return {
        kind: "skipped",
        row: await markInboundSkipped(client, event, "UNSUPPORTED_EVENT", now),
      };
    }

    const runId = randomUUID();
    const inputPayload: Record<string, unknown> = {
      prompt: text,
      channelId: channel.id,
      conversationId: conversation.id,
      deliveryEventId: current.id,
      channelAssetId: inbound.assetId,
      externalConversationId: inbound.externalConversationId,
      ...(inbound.providerMessageId ? { providerMessageId: inbound.providerMessageId } : {}),
      ...(channelSpendBudgetUsd !== undefined ? { channelSpendBudgetUsd } : {}),
    };
    await client.query(
      `insert into runs(
         id, tenant_id, principal_id, session_id,
         agent_id, agent_version_id, status, input, idempotency_key,
         project_id, environment_id, client_request_id, attempt, mode,
         deployment_id, agent_version, version_source
       ) values (
         $1, $2, $3, $4,
         $5, $6, 'queued', $7::jsonb, null,
         $8, $9, $10, 1, 'live',
         $11, $12, 'active'
       )`,
      [
        runId,
        channel.tenant_id,
        executionPrincipalId,
        conversation.session_id,
        channel.agent_id,
        live.version_id,
        JSON.stringify(inputPayload),
        scopeProjectId,
        scopeEnvironmentId,
        `channel_event:${current.id}`,
        live.deployment_id,
        Number(live.version),
      ],
    );
    const transcript = new PgSessionTranscriptStore(db, channel.tenant_id);
    const prompt = await transcript.appendUserPrompt(client, {
      sessionId: conversation.session_id,
      runId,
      messageId: `message:${runId}:user`,
      content: text,
      agentId: channel.agent_id,
    });
    await client.query(`update runs set base_sequence = $2 where id = $1`, [runId, prompt.sequence]);
    if (channelSpendBudgetUsd !== undefined) {
      await insertChannelSpendReservation(client as never, {
        tenantId: channel.tenant_id,
        channelId: channel.id,
        runId,
        reservedUsd: channelSpendBudgetUsd,
      });
    }
    await client.query(
      `insert into outbox_jobs(tenant_id, run_id) values ($1, $2)`,
      [channel.tenant_id, runId],
    );
    await client.query(
      `update sessions
       set deployment_id = $3,
           title = case when coalesce(title, '') = '' then $4 else title end,
           revision = revision + 1,
           last_activity_at = $5,
           updated_at = $5
       where session_id = $1 and tenant_id = $2`,
      [conversation.session_id, channel.tenant_id, live.deployment_id, shortChatTitle(text), now],
    );
    await client.query(
      `update channel_conversations
       set last_message_at = $3, updated_at = $3
       where id = $1 and tenant_id = $2`,
      [conversation.id, channel.tenant_id, now],
    );
    await client.query(
      `update agent_channels
       set last_event_at = greatest(coalesce(last_event_at, $2), $2)
       where id = $1 and tenant_id = $3`,
      [channel.id, now, channel.tenant_id],
    );
    const updated = await client.query<ChannelDeliveryEventRow>(
      `update channel_delivery_events
       set status = 'queued',
           conversation_id = $4,
           session_id = $5,
           run_id = $6,
           error_code = null,
           error_message = null,
           lease_owner = null,
           lease_expires_at = null,
           completed_at = null,
           updated_at = $3
       where id = $1 and status = 'processing' and lease_owner = $2
       returning *`,
      [
        current.id,
        event.claim_owner,
        now,
        conversation.id,
        conversation.session_id,
        runId,
      ],
    );
    return { kind: "queued", row: updated.rows[0] as ChannelDeliveryEventRow };
  });
}

async function failClaimedInboundEvent(
  db: Database,
  event: InboundClaim,
  error: unknown,
  options: ProcessInboundOptions,
): Promise<ChannelDeliveryEventRow> {
  const now = asDate(options.now);
  const code =
    error instanceof ChannelError
      ? error.code
      : error instanceof ChannelAdapterError
        ? error.code
        : typeof (error as { code?: unknown } | null)?.code === "string"
          ? String((error as { code: string }).code)
          : "CHANNEL_INBOUND_PROCESSING_FAILED";
  const message = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 500);
  const exhausted = Number(event.attempts) >= Number(event.max_attempts);
  const delay = channelDeliveryBackoffMs(Number(event.attempts), {
    baseDelayMs: options.baseBackoffMs ?? 1_000,
    maxDelayMs: options.maxBackoffMs ?? 5 * 60_000,
  });
  const updated = await db.query<ChannelDeliveryEventRow>(
    `update channel_delivery_events
     set status = $4,
         error_code = $5,
         error_message = $6,
         lease_owner = null,
         lease_expires_at = null,
         next_attempt_at = $7,
         completed_at = case when $4 in ('failed', 'dead') then coalesce(completed_at, $3) else completed_at end,
         updated_at = $3
     where id = $1 and status = 'processing' and lease_owner = $2
     returning *`,
    [
      event.id,
      event.claim_owner,
      now,
      exhausted ? "dead" : "pending",
      code,
      message,
      new Date(now.getTime() + delay),
    ],
  );
  return updated[0] as ChannelDeliveryEventRow;
}

/** Process due durable inbound channel events without contacting providers. */
export async function processDueChannelInboundEvents(
  db: Database,
  options: ProcessInboundOptions = {},
): Promise<InboundProcessSummary> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20), 1), 200);
  const managedEntitlements =
    options.managedEntitlements ??
    (options.config ? createManagedEntitlements(db, options.config) : undefined);
  const summary: InboundProcessSummary = {
    processed: 0,
    queued: 0,
    skipped: 0,
    deferred: 0,
    failed: 0,
    events: [],
  };
  const deferredIds: string[] = [];
  for (let index = 0; index < limit; index += 1) {
    const claimed = await claimInboundEvent(db, options, deferredIds);
    if (!claimed) break;
    summary.processed += 1;
    try {
      const outcome = await processClaimedInboundEvent(db, claimed, {
        ...options,
        ...(managedEntitlements ? { managedEntitlements } : {}),
      });
      summary.events.push(serializeChannelDeliveryEvent(outcome.row));
      if (outcome.kind === "queued") summary.queued += 1;
      else if (outcome.kind === "skipped") summary.skipped += 1;
      else {
        summary.deferred += 1;
        deferredIds.push(claimed.id);
      }
    } catch (error) {
      const row = await failClaimedInboundEvent(db, claimed, error, options);
      summary.failed += 1;
      summary.events.push(serializeChannelDeliveryEvent(row));
    }
  }
  return summary;
}

export interface MaterializeChannelRepliesOptions {
  now?: Date;
  limit?: number;
  runId?: string;
}

export async function processChannelRunReplies(
  db: Database,
  options: MaterializeChannelRepliesOptions = {},
): Promise<{ created: number; deliveries: ChannelDeliveryEventView[] }> {
  const now = asDate(options.now);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const runs = await db.query<{
    run_id: string;
    tenant_id: string;
    session_id: string;
    output: unknown;
    conversation_id: string;
    channel_id: string;
    external_peer_id: string;
    kind: ChannelKind;
    config_json: unknown;
  }>(
    `select r.id as run_id, r.tenant_id, r.session_id, r.output,
            cc.id as conversation_id, cc.channel_id, cc.external_peer_id,
            c.kind, c.config_json
     from runs r
     join channel_conversations cc
       on cc.tenant_id = r.tenant_id and cc.session_id = r.session_id
     join agent_channels c on c.id = cc.channel_id and c.tenant_id = cc.tenant_id
     where r.principal_id like 'channel-execution:%'
       and r.status = 'completed'
       and c.kind <> 'website'
       and ($1::text is null or r.id = $1)
       and (
         coalesce(nullif(btrim(r.output->>'output'), ''), '') <> ''
         or exists (
           select 1 from session_transcript t
           where t.session_id = r.session_id
             and t.role = 'assistant'
             and t.ui_visible = true
             and coalesce(t.payload->>'content', '') <> ''
         )
       )
       and not exists (
         select 1 from channel_delivery_events e
         where e.tenant_id = r.tenant_id
           and e.channel_id = cc.channel_id
           and e.direction = 'outbound'
           and e.run_id = r.id
       )
     order by r.updated_at asc, r.id asc
     limit $2`,
    [options.runId ?? null, limit],
  );

  const created: ChannelDeliveryEventView[] = [];
  for (const run of runs) {
    const deliveries = await db.tx(async (client) => {
      const lockedRun = await client.query<{ id: string; output: unknown }>(
        `select id, output from runs
         where id = $1 and tenant_id = $2 and status = 'completed'
         for update`,
        [run.run_id, run.tenant_id],
      );
      if (!lockedRun.rows[0]) return [] as ChannelDeliveryEventView[];
      const existing = await client.query<{ id: string }>(
        `select id from channel_delivery_events
         where tenant_id = $1 and channel_id = $2 and direction = 'outbound' and run_id = $3
         limit 1`,
        [run.tenant_id, run.channel_id, run.run_id],
      );
      if (existing.rows[0]) return [] as ChannelDeliveryEventView[];

      const output = isRecord(lockedRun.rows[0].output) ? lockedRun.rows[0].output : {};
      let text = typeof output.output === "string" ? output.output : "";
      if (!text.trim()) {
        const transcriptRow = await client.query<{ content: string }>(
          `select payload->>'content' as content
           from session_transcript
           where session_id = $1
             and role = 'assistant'
             and ui_visible = true
             and coalesce(payload->>'content', '') <> ''
             and (
               payload->'toolCalls' is null
               or jsonb_typeof(payload->'toolCalls') <> 'array'
               or jsonb_array_length(payload->'toolCalls') = 0
             )
           order by sequence desc
           limit 1`,
          [run.session_id],
        );
        text = transcriptRow.rows[0]?.content ?? "";
      }
      if (!text.trim()) return [] as ChannelDeliveryEventView[];
      const safeText = redactSecrets(text);

      const channelRow = await client.query<AgentChannelRow>(
        `select * from agent_channels where id = $1 and tenant_id = $2`,
        [run.channel_id, run.tenant_id],
      );
      const channel = channelRow.rows[0];
      if (!channel || !isMessagingKind(channel.kind)) return [] as ChannelDeliveryEventView[];
      let config: DeliveryChannelConfig;
      try {
        config = parseDeliveryChannelConfig(channel);
      } catch {
        return [] as ChannelDeliveryEventView[];
      }
      const inboundResult = await client.query<{
        provider_asset_id: string | null;
        payload: Record<string, unknown>;
      }>(
        `select provider_asset_id, payload
         from channel_delivery_events
         where tenant_id = $1 and run_id = $2 and direction = 'inbound'
         order by created_at desc, id desc
         limit 1`,
        [run.tenant_id, run.run_id],
      );
      const inboundRow = inboundResult.rows[0];
      const inboundPayload = isRecord(inboundRow?.payload) ? inboundRow.payload : {};
      const assetId =
        inboundRow?.provider_asset_id ??
        (typeof inboundPayload.assetId === "string" && inboundPayload.assetId
          ? inboundPayload.assetId
          : undefined) ??
        (config.routing ? routingInboundAssetId(config.routing) : undefined);
      if (!assetId) return [] as ChannelDeliveryEventView[];
      let recipientId: string;
      try {
        recipientId = outboundRecipientId(channel.kind, assetId, run.external_peer_id);
      } catch {
        return [] as ChannelDeliveryEventView[];
      }

      const parts = splitReplyParts(safeText, channel.kind);
      const insertedRows: ChannelDeliveryEventView[] = [];
      for (const [replyPart, part] of parts.entries()) {
        const deliveryKey = channelReplyDeliveryKey(channel.id, run.run_id, replyPart);
        const request: ChannelSendRequest = {
          assetId,
          recipientId,
          text: part,
        };
        const insert = await client.query<ChannelDeliveryEventRow>(
          `insert into channel_delivery_events(
             id, tenant_id, channel_id, conversation_id, session_id, run_id,
             direction, event_kind, delivery_key, reply_part, external_peer_id,
             provider_asset_id, provider_message_id, payload, status, attempts,
             max_attempts, next_attempt_at, created_at, updated_at
           ) values (
             $1, $2, $3, $4, $5, $6,
             'outbound', 'message', $7, $8, $9,
             $10, null, $11::jsonb, 'pending', 0,
             $12, $13, $14, $14
           )
           on conflict do nothing
           returning *`,
          [
            generateChannelDeliveryEventId(),
            channel.tenant_id,
            channel.id,
            run.conversation_id,
            run.session_id,
            run.run_id,
            deliveryKey,
            replyPart,
            run.external_peer_id,
            assetId,
            JSON.stringify(request),
            DEFAULT_MAX_ATTEMPTS,
            now,
            now,
          ],
        );
        if (insert.rows[0]) {
          insertedRows.push(serializeChannelDeliveryEvent(insert.rows[0]));
        }
      }
      return insertedRows;
    });
    created.push(...deliveries);
  }
  return { created: created.length, deliveries: created };
}

export interface ChannelOutboundSendInput {
  channel: AgentChannelRow;
  credentials: Record<string, string>;
  routing?: MessagingRoutingConfig;
  request: ChannelSendRequest;
  providerContext?: ChannelProviderContext;
  event: ChannelDeliveryEventRow;
  idempotencyKey: string;
  signal: AbortSignal;
}

export type ChannelOutboundSend = (
  input: ChannelOutboundSendInput,
) => Promise<ChannelSendResult>;

export function sendChannelDeliveryWithAdapter(
  input: ChannelOutboundSendInput,
): Promise<ChannelSendResult> {
  if (!input.providerContext) {
    return Promise.reject(
      new ChannelAdapterError("CHANNEL_CREDENTIAL_UNAVAILABLE", "rejected", 500),
    );
  }
  const kind = input.channel.kind;
  if (!isMessagingKind(kind)) {
    return Promise.reject(
      new ChannelAdapterError("CHANNEL_KIND_UNSUPPORTED", "rejected", 400),
    );
  }
  return messagingChannelAdapter(kind).send(input.request, input.providerContext);
}

export interface ChannelDeliveryRuntimeOptions {
  secretsKey?: string;
  send?: ChannelOutboundSend;
  fetch?: typeof fetch;
  fetchImpl?: typeof fetch;
  workerId?: string;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  leaseMs?: number;
  maxAttempts?: number;
  outboundEffectsDisabled?: boolean;
  now?: () => Date;
  config?: ServerConfig;
  managedEntitlements?: ManagedEntitlements;
}

export interface ProcessOutboundOptions extends Omit<ChannelDeliveryRuntimeOptions, "now"> {
  limit?: number;
  now?: Date;
}

export interface OutboundProcessSummary {
  processed: number;
  sent: number;
  unknown: number;
  retrying: number;
  failed: number;
  cancelled: number;
  events: ChannelDeliveryEventView[];
}

function classifySendError(error: unknown): {
  code: string;
  message: string;
  outcome: "rejected" | "unknown" | "transient";
  retryAfterMs?: number;
} {
  const record = isRecord(error) ? error : undefined;
  const code =
    error instanceof ChannelAdapterError
      ? error.code
      : record && typeof record.code === "string"
        ? record.code
        : "CHANNEL_SEND_FAILED";
  const message = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 500);
  const retryAfterRaw = record?.retryAfterMs;
  const retryAfterMs =
    typeof retryAfterRaw === "number" && Number.isFinite(retryAfterRaw) && retryAfterRaw > 0
      ? retryAfterRaw
      : undefined;
  const statusRaw = record?.status ?? record?.statusCode;
  const status = typeof statusRaw === "number" ? statusRaw : undefined;
  const outcomeRaw = record?.outcome ?? (error instanceof ChannelAdapterError ? error.outcome : undefined);
  const retryableFlag = record?.retryable === true;
  if (outcomeRaw === "unknown") {
    return { code, message, outcome: "unknown" };
  }
  if (outcomeRaw === "rejected") {
    if (
      retryAfterMs !== undefined ||
      status === 408 ||
      status === 429 ||
      retryableFlag ||
      code.includes("RATE_LIMITED")
    ) {
      return { code, message, outcome: "transient", ...(retryAfterMs ? { retryAfterMs } : {}) };
    }
    return { code, message, outcome: "rejected" };
  }
  // Unstructured transport errors are treated as transient unless a provider
  // adapter explicitly declared the outcome unknown.
  if (retryableFlag || status === 408 || status === 429 || (status !== undefined && status >= 500)) {
    return { code, message, outcome: "transient", ...(retryAfterMs ? { retryAfterMs } : {}) };
  }
  return { code, message, outcome: "transient", ...(retryAfterMs ? { retryAfterMs } : {}) };
}

async function recoverExpiredOutboundLeases(
  db: Database,
  now: Date,
  limit = 100,
): Promise<number> {
  const rows = await db.query<{ id: string }>(
    `with expired as (
       select id from channel_delivery_events
       where direction = 'outbound'
         and status = 'sending'
         and lease_expires_at is not null
         and lease_expires_at < $1
       order by lease_expires_at asc
       limit $2
       for update skip locked
     )
     update channel_delivery_events e
     set status = 'unknown',
         error_code = 'SEND_ACKNOWLEDGEMENT_LOST',
         error_message = null,
         lease_owner = null,
         lease_expires_at = null,
         completed_at = coalesce(completed_at, $1),
         updated_at = $1
     from expired
     where e.id = expired.id
     returning e.id`,
    [now, limit],
  );
  return rows.length;
}

async function claimOutboundDelivery(
  db: Database,
  options: ProcessOutboundOptions,
): Promise<ChannelDeliveryEventRow | undefined> {
  const now = asDate(options.now);
  const claimOwner = `${options.workerId ?? "channel-delivery"}:${randomUUID().slice(0, 12)}`;
  const leaseMs = Math.max(1_000, Math.trunc(options.leaseMs ?? DEFAULT_LEASE_MS));
  return db.tx(async (client) => {
    const result = await client.query<ChannelDeliveryEventRow>(
      `with ready as (
         select e.id
         from channel_delivery_events e
         where e.direction = 'outbound'
           and e.status in ('pending', 'retrying')
           and e.attempts < e.max_attempts
           and e.next_attempt_at <= $2
           and (e.lease_expires_at is null or e.lease_expires_at < $2)
           and not exists (
             select 1
             from channel_delivery_events prior
             where prior.direction = 'outbound'
               and prior.channel_id = e.channel_id
               and prior.id <> e.id
               and (prior.created_at, prior.id) < (e.created_at, e.id)
               and (
                 (e.run_id is not null and prior.run_id = e.run_id and prior.reply_part < e.reply_part)
                 or (e.conversation_id is not null and prior.conversation_id = e.conversation_id)
               )
               and prior.status not in ('sent', 'delivered', 'read', 'cancelled', 'skipped')
               and not (
                 prior.status = 'failed'
                 and (e.run_id is null or prior.run_id is distinct from e.run_id)
               )
           )
         order by e.created_at asc, e.id asc
         for update skip locked
         limit 1
       )
       update channel_delivery_events e
       set status = 'sending',
           attempts = e.attempts + 1,
           lease_owner = $1,
           lease_expires_at = $2 + ($3::int * interval '1 millisecond'),
           updated_at = $2
       from ready
       where e.id = ready.id
       returning e.*`,
      [claimOwner, now, leaseMs],
    );
    if (!result.rows[0]) return undefined;
    return {
      ...result.rows[0],
      lease_owner: claimOwner,
    };
  });
}

async function cancelOutboundBeforeSend(
  client: PoolClient,
  event: ChannelDeliveryEventRow,
  errorCode: string,
  now: Date,
): Promise<ChannelDeliveryEventRow> {
  const updated = await client.query<ChannelDeliveryEventRow>(
    `update channel_delivery_events
     set status = 'cancelled',
         error_code = $4,
         error_message = null,
         lease_owner = null,
         lease_expires_at = null,
         completed_at = coalesce(completed_at, $3),
         updated_at = $3
     where id = $1 and status = 'sending' and lease_owner = $2
     returning *`,
    [event.id, event.lease_owner, now, errorCode],
  );
  const row = updated.rows[0] ?? event;
  await cancelLaterReplyParts(client, row, errorCode, now);
  return row;
}

async function failOutboundBeforeSend(
  client: PoolClient,
  event: ChannelDeliveryEventRow,
  errorCode: string,
  errorMessage: string | null,
  now: Date,
): Promise<ChannelDeliveryEventRow> {
  const updated = await client.query<ChannelDeliveryEventRow>(
    `update channel_delivery_events
     set status = 'failed',
         error_code = $4,
         error_message = $5,
         lease_owner = null,
         lease_expires_at = null,
         failed_at = coalesce(failed_at, $3),
         completed_at = coalesce(completed_at, $3),
         updated_at = $3
     where id = $1 and status = 'sending' and lease_owner = $2
     returning *`,
    [event.id, event.lease_owner, now, errorCode, errorMessage],
  );
  const row = updated.rows[0] ?? event;
  await cancelLaterReplyParts(client, row, "EARLIER_REPLY_FAILED", now);
  return row;
}

async function prepareOutboundAttempt(
  db: Database,
  event: ChannelDeliveryEventRow,
  options: ProcessOutboundOptions,
  now: Date,
): Promise<
  | {
      kind: "ready";
      channel: AgentChannelRow;
      credentials: Record<string, string>;
      routing?: MessagingRoutingConfig;
      request: ChannelSendRequest;
      providerContext?: ChannelProviderContext;
    }
  | { kind: "cancelled" | "failed"; row: ChannelDeliveryEventRow }
> {
  return db.tx(async (client) => {
    const eventResult = await client.query<ChannelDeliveryEventRow>(
      `select * from channel_delivery_events
       where id = $1 and status = 'sending' and lease_owner = $2
       for update`,
      [event.id, event.lease_owner],
    );
    const lockedEvent = eventResult.rows[0];
    if (!lockedEvent) {
      return { kind: "cancelled", row: event };
    }
    const channelResult = await client.query<AgentChannelRow>(
      `select * from agent_channels
       where id = $1 and tenant_id = $2
       for share`,
      [lockedEvent.channel_id, lockedEvent.tenant_id],
    );
    const channel = channelResult.rows[0];
    if (!channel) {
      const row = await failOutboundBeforeSend(
        client,
        lockedEvent,
        "CHANNEL_NOT_FOUND",
        null,
        now,
      );
      return { kind: "failed", row };
    }
    if (channel.status !== "active") {
      const row = await cancelOutboundBeforeSend(client, lockedEvent, "CHANNEL_PAUSED", now);
      return { kind: "cancelled", row };
    }
    if (lockedEvent.conversation_id) {
      const conversation = await client.query<{ status: string }>(
        `select status from channel_conversations
         where id = $1 and tenant_id = $2`,
        [lockedEvent.conversation_id, lockedEvent.tenant_id],
      );
      if (conversation.rows[0]?.status === "paused_handoff") {
        const row = await cancelOutboundBeforeSend(
          client,
          lockedEvent,
          "CONVERSATION_HANDOFF",
          now,
        );
        return { kind: "cancelled", row };
      }
    }
    if (options.outboundEffectsDisabled === true) {
      const row = await cancelOutboundBeforeSend(
        client,
        lockedEvent,
        "OUTBOUND_EFFECTS_DISABLED",
        now,
      );
      return { kind: "cancelled", row };
    }
    const managedEntitlements =
      options.managedEntitlements ??
      (options.config ? createManagedEntitlements(db, options.config) : undefined);
    if (managedEntitlements?.enabled) {
      try {
        await managedEntitlements.requireExecution(channel.tenant_id);
      } catch (error) {
        if (error instanceof EntitlementError) {
          const row = await cancelOutboundBeforeSend(client, lockedEvent, error.code, now);
          return { kind: "cancelled", row };
        }
        throw error;
      }
    }

    let config: DeliveryChannelConfig;
    try {
      config = parseDeliveryChannelConfig(channel);
    } catch (error) {
      const row = await failOutboundBeforeSend(
        client,
        lockedEvent,
        error instanceof ChannelError ? error.code : "CHANNEL_CONFIG_INVALID",
        null,
        now,
      );
      return { kind: "failed", row };
    }

    let request: ChannelSendRequest;
    try {
      request = parseRequestPayload(
        isRecord(lockedEvent.payload) ? lockedEvent.payload : {},
      );
      assertEventAssetMatchesRouting(config, request.assetId);
    } catch (error) {
      const row = await failOutboundBeforeSend(
        client,
        lockedEvent,
        error instanceof ChannelError ? error.code : "CHANNEL_DELIVERY_REQUEST_INVALID",
        error instanceof Error ? redactSecrets(error.message).slice(0, 500) : null,
        now,
      );
      return { kind: "failed", row };
    }

    let credentials: Record<string, string>;
    try {
      if (options.secretsKey) {
        credentials = decryptChannelCredentials(options.secretsKey, channel.credentials_encrypted);
      } else if (channel.credentials_encrypted) {
        throw new ChannelError(
          500,
          "CHANNEL_CREDENTIAL_UNAVAILABLE",
          "Channel credentials could not be resolved.",
        );
      } else {
        credentials = {};
      }
    } catch (error) {
      const row = await failOutboundBeforeSend(
        client,
        lockedEvent,
        error instanceof ChannelError ? error.code : "CHANNEL_CREDENTIAL_UNAVAILABLE",
        null,
        now,
      );
      return { kind: "failed", row };
    }

    let providerContext: ChannelProviderContext | undefined;
    if (isMessagingKind(channel.kind) && config.routing) {
      const routing = config.routing;
      const credential =
        channel.kind === "telegram" ? credentials.botToken : credentials.accessToken;
      if (!credential && !options.send) {
        const row = await failOutboundBeforeSend(
          client,
          lockedEvent,
          "CHANNEL_CREDENTIAL_UNAVAILABLE",
          null,
          now,
        );
        return { kind: "failed", row };
      }
      const fetchImpl = options.fetchImpl ?? options.fetch ?? globalThis.fetch;
      const routingContext: Partial<ChannelProviderContext> =
        routing.kind === "whatsapp"
          ? { apiVersion: routing.apiVersion }
          : routing.kind === "facebook"
            ? { mode: routing.mode, apiVersion: routing.apiVersion }
            : routing.kind === "instagram"
              ? {
                  mode: routing.mode,
                  apiVersion: routing.apiVersion,
                  ...(routing.pageId ? { pageId: routing.pageId } : {}),
                }
              : {};
      providerContext = {
        credential: credential ?? "",
        fetch: fetchImpl,
        routing,
        ...routingContext,
      };
    }

    return {
      kind: "ready",
      channel,
      credentials,
      ...(config.routing ? { routing: config.routing } : {}),
      request,
      ...(providerContext ? { providerContext } : {}),
    };
  });
}

async function finishOutboundSuccess(
  db: Database,
  event: ChannelDeliveryEventRow,
  result: ChannelSendResult,
  now: Date,
): Promise<ChannelDeliveryEventRow> {
  return db.tx(async (client) => {
    const accepted = result.status === "accepted";
    const updated = await client.query<ChannelDeliveryEventRow>(
      `update channel_delivery_events
       set status = $4,
           provider_message_id = $5,
           sent_at = case when $4 = 'sent' then coalesce(sent_at, $3) else sent_at end,
           completed_at = case when $4 = 'sent' then coalesce(completed_at, $3) else completed_at end,
           error_code = case when $4 = 'unknown' then 'PROVIDER_ACKNOWLEDGEMENT_UNKNOWN' else null end,
           error_message = null,
           lease_owner = null,
           lease_expires_at = null,
           updated_at = $3
       where id = $1 and status = 'sending' and lease_owner = $2
       returning *`,
      [
        event.id,
        event.lease_owner,
        now,
        accepted ? "sent" : "unknown",
        result.providerMessageId ?? null,
      ],
    );
    let row = updated.rows[0];
    if (!row) return event;
    if (!accepted) {
      await cancelLaterReplyParts(client, row, "EARLIER_REPLY_UNKNOWN", now);
      return row;
    }
    if (result.providerMessageId) {
      await replayReceiptsForOutbound(client, {
        tenantId: row.tenant_id,
        channelId: row.channel_id,
        providerMessageId: result.providerMessageId,
        now,
      });
      const refreshed = await client.query<ChannelDeliveryEventRow>(
        `select * from channel_delivery_events where id = $1`,
        [row.id],
      );
      row = refreshed.rows[0] ?? row;
    }
    return row;
  });
}

async function finishOutboundError(
  db: Database,
  event: ChannelDeliveryEventRow,
  error: unknown,
  options: ProcessOutboundOptions,
  now: Date,
): Promise<ChannelDeliveryEventRow> {
  const classified = classifySendError(error);
  return db.tx(async (client) => {
    if (classified.outcome === "unknown") {
      const updated = await client.query<ChannelDeliveryEventRow>(
        `update channel_delivery_events
         set status = 'unknown',
             error_code = $4,
             error_message = $5,
             lease_owner = null,
             lease_expires_at = null,
             completed_at = coalesce(completed_at, $3),
             updated_at = $3
         where id = $1 and status = 'sending' and lease_owner = $2
         returning *`,
        [event.id, event.lease_owner, now, classified.code, classified.message],
      );
      const row = updated.rows[0] ?? event;
      await cancelLaterReplyParts(client, row, "EARLIER_REPLY_UNKNOWN", now);
      return row;
    }
    if (classified.outcome === "rejected") {
      const updated = await client.query<ChannelDeliveryEventRow>(
        `update channel_delivery_events
         set status = 'failed',
             error_code = $4,
             error_message = $5,
             lease_owner = null,
             lease_expires_at = null,
             failed_at = coalesce(failed_at, $3),
             completed_at = coalesce(completed_at, $3),
             updated_at = $3
         where id = $1 and status = 'sending' and lease_owner = $2
         returning *`,
        [event.id, event.lease_owner, now, classified.code, classified.message],
      );
      const row = updated.rows[0] ?? event;
      await cancelLaterReplyParts(client, row, "EARLIER_REPLY_FAILED", now);
      return row;
    }

    const exhausted = Number(event.attempts) >= Number(event.max_attempts);
    if (exhausted) {
      const updated = await client.query<ChannelDeliveryEventRow>(
        `update channel_delivery_events
         set status = 'dead',
             error_code = coalesce($4, 'CHANNEL_RETRY_EXHAUSTED'),
             error_message = $5,
             lease_owner = null,
             lease_expires_at = null,
             failed_at = coalesce(failed_at, $3),
             completed_at = coalesce(completed_at, $3),
             updated_at = $3
         where id = $1 and status = 'sending' and lease_owner = $2
         returning *`,
        [event.id, event.lease_owner, now, classified.code, classified.message],
      );
      const row = updated.rows[0] ?? event;
      await cancelLaterReplyParts(client, row, "EARLIER_REPLY_FAILED", now);
      return row;
    }
    const delay = channelDeliveryBackoffMs(Number(event.attempts), {
      baseDelayMs: options.baseBackoffMs ?? 1_000,
      maxDelayMs: options.maxBackoffMs ?? 5 * 60_000,
      retryAfterMs: classified.retryAfterMs,
    });
    const updated = await client.query<ChannelDeliveryEventRow>(
      `update channel_delivery_events
       set status = 'retrying',
           error_code = $4,
           error_message = $5,
           lease_owner = null,
           lease_expires_at = null,
           next_attempt_at = $6,
           updated_at = $3
       where id = $1 and status = 'sending' and lease_owner = $2
       returning *`,
      [
        event.id,
        event.lease_owner,
        now,
        classified.code,
        classified.message,
        new Date(now.getTime() + delay),
      ],
    );
    return updated.rows[0] ?? event;
  });
}

/** Dispatch due outbound channel deliveries with pause/handoff rechecks. */
export async function dispatchDueChannelOutboundDeliveries(
  db: Database,
  options: ProcessOutboundOptions = {},
): Promise<OutboundProcessSummary> {
  const now = asDate(options.now);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20), 1), 200);
  const summary: OutboundProcessSummary = {
    processed: 0,
    sent: 0,
    unknown: 0,
    retrying: 0,
    failed: 0,
    cancelled: 0,
    events: [],
  };
  await recoverExpiredOutboundLeases(db, now);
  for (let index = 0; index < limit; index += 1) {
    const claimed = await claimOutboundDelivery(db, { ...options, now });
    if (!claimed) break;
    summary.processed += 1;
    const prepared = await prepareOutboundAttempt(db, claimed, { ...options, now }, now);
    if (prepared.kind !== "ready") {
      summary.events.push(serializeChannelDeliveryEvent(prepared.row));
      if (prepared.kind === "cancelled") summary.cancelled += 1;
      else summary.failed += 1;
      continue;
    }
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new Error("channel delivery timeout")),
      Math.max(5_000, Math.trunc(options.leaseMs ?? DEFAULT_LEASE_MS) - 5_000),
    );
    (timeout as unknown as { unref?: () => void }).unref?.();
    try {
      const sender = options.send ?? sendChannelDeliveryWithAdapter;
      const result = await sender({
        channel: prepared.channel,
        credentials: prepared.credentials,
        ...(prepared.routing ? { routing: prepared.routing } : {}),
        request: prepared.request,
        ...(prepared.providerContext ? { providerContext: prepared.providerContext } : {}),
        event: claimed,
        idempotencyKey: claimed.delivery_key ?? claimed.id,
        signal: controller.signal,
      });
      const normalized: ChannelSendResult =
        result && result.status === "accepted"
          ? {
              providerMessageId:
                typeof result.providerMessageId === "string" && result.providerMessageId
                  ? result.providerMessageId
                  : null,
              status: "accepted",
            }
          : {
              providerMessageId:
                typeof result?.providerMessageId === "string" && result.providerMessageId
                  ? result.providerMessageId
                  : null,
              status: "unknown",
            };
      const row = await finishOutboundSuccess(db, claimed, normalized, now);
      summary.events.push(serializeChannelDeliveryEvent(row));
      if (row.status === "sent" || TERMINAL_SUCCESS_STATUSES.has(row.status)) summary.sent += 1;
      else if (row.status === "unknown") summary.unknown += 1;
      else if (row.status === "retrying") summary.retrying += 1;
      else if (row.status === "cancelled") summary.cancelled += 1;
      else summary.failed += 1;
    } catch (error) {
      const row = await finishOutboundError(db, claimed, error, { ...options, now }, now);
      summary.events.push(serializeChannelDeliveryEvent(row));
      if (row.status === "retrying") summary.retrying += 1;
      else if (row.status === "unknown") summary.unknown += 1;
      else if (row.status === "cancelled") summary.cancelled += 1;
      else summary.failed += 1;
    } finally {
      clearTimeout(timeout);
    }
  }
  return summary;
}

/** Reconcile queued inbound rows with their run's terminal outcome. */
export async function syncChannelInboundRunOutcomes(
  db: Database,
  options: { now?: Date } = {},
): Promise<{ updated: number; handoffs: number }> {
  const now = asDate(options.now);
  const updated = await db.query<{ id: string }>(
    `update channel_delivery_events e
     set status = case when r.status in ('completed', 'handoff') then 'completed' else 'failed' end,
         error_code = case
           when r.status in ('completed', 'handoff') then e.error_code
           else coalesce(r.error->>'code', 'RUN_FAILED')
         end,
         completed_at = coalesce(e.completed_at, $1),
         updated_at = $1
     from runs r
     where e.tenant_id = r.tenant_id
       and e.run_id = r.id
       and e.direction = 'inbound'
       and e.status = 'queued'
       and r.status in ('completed', 'failed', 'cancelled', 'handoff')
     returning e.id`,
    [now],
  );
  const handoffs = await db.query<{ id: string }>(
    `update channel_conversations cc
     set status = 'paused_handoff', updated_at = $1
     from runs r
     where cc.tenant_id = r.tenant_id
       and cc.session_id = r.session_id
       and r.principal_id like 'channel-execution:%'
       and r.status = 'handoff'
       and cc.status <> 'paused_handoff'
     returning cc.id`,
    [now],
  );
  return { updated: updated.length, handoffs: handoffs.length };
}

export interface ChannelDeliveryTickSummary {
  replies: { created: number; deliveries: ChannelDeliveryEventView[] };
  inbound: InboundProcessSummary;
  outbound: OutboundProcessSummary;
  synced: { updated: number; handoffs: number };
}

export async function runChannelDeliveryTick(
  db: Database,
  options: ProcessOutboundOptions = {},
): Promise<ChannelDeliveryTickSummary> {
  const now = asDate(options.now);
  await recoverPendingChannelTranscripts(db, {
    limit: options.limit ?? 50,
  }).catch(() => 0);
  const synced = await syncChannelInboundRunOutcomes(db, { now });
  const replies = await processChannelRunReplies(db, { now, limit: options.limit });
  const inbound = await processDueChannelInboundEvents(db, {
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    now,
    ...(options.workerId ? { workerId: options.workerId } : {}),
    ...(options.baseBackoffMs !== undefined ? { baseBackoffMs: options.baseBackoffMs } : {}),
    ...(options.maxBackoffMs !== undefined ? { maxBackoffMs: options.maxBackoffMs } : {}),
    ...(options.config ? { config: options.config } : {}),
    ...(options.managedEntitlements ? { managedEntitlements: options.managedEntitlements } : {}),
  });
  const outbound = await dispatchDueChannelOutboundDeliveries(db, {
    ...options,
    now,
  });
  return { replies, inbound, outbound, synced };
}

export class ChannelDeliveryRuntime {
  constructor(
    private readonly db: Database,
    private readonly options: ChannelDeliveryRuntimeOptions,
  ) {}

  recordInbound(input: RecordChannelInboundEventInput): Promise<RecordChannelInboundEventResult> {
    return recordVerifiedInboundEvent(this.db, input);
  }

  enqueueOutbound(
    input: EnqueueChannelOutboundInput,
  ): Promise<EnqueueChannelOutboundResult> {
    return enqueueChannelOutbound(this.db, input);
  }

  recordReceipt(
    input: RecordChannelDeliveryReceiptInput,
  ): Promise<{ updated: number }> {
    return recordChannelDeliveryReceipt(this.db, input);
  }

  async runOnce(now?: Date): Promise<ChannelDeliveryTickSummary> {
    const effectiveNow = now ?? this.options.now?.() ?? new Date();
    const { now: _now, ...baseOptions } = this.options;
    void _now;
    return runChannelDeliveryTick(this.db, { ...baseOptions, now: effectiveNow });
  }

  async drain(limit = 20, now?: Date): Promise<ChannelDeliveryTickSummary> {
    const effectiveNow = now ?? this.options.now?.() ?? new Date();
    const { now: _now, ...baseOptions } = this.options;
    void _now;
    return runChannelDeliveryTick(this.db, { ...baseOptions, limit, now: effectiveNow });
  }

  async start(signal: AbortSignal, intervalMs = 1_000): Promise<void> {
    while (!signal.aborted) {
      await this.runOnce().catch(() => undefined);
      if (signal.aborted) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, intervalMs);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}

export function createChannelDeliveryRuntime(
  db: Database,
  options: ChannelDeliveryRuntimeOptions,
): ChannelDeliveryRuntime {
  return new ChannelDeliveryRuntime(db, options);
}
