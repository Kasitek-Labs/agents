import { createHash } from "node:crypto";
import type { Database } from "../../../db/src/db.js";
import { redactSecrets } from "../security.js";
import {
  CHANNEL_CONVERSATION_STATUSES,
  CHANNEL_KINDS,
  ChannelError,
  type ChannelConversationStatus,
  type ChannelKind,
} from "./contracts.js";

export const CONVERSATION_UNANSWERED_THRESHOLD_MS = 5 * 60_000;
export const CONVERSATION_LIST_DEFAULT_LIMIT = 25;
export const CONVERSATION_LIST_MAX_LIMIT = 100;
export const CONVERSATION_MESSAGES_DEFAULT_LIMIT = 50;
export const CONVERSATION_MESSAGES_MAX_LIMIT = 100;
export const CONVERSATION_DEFAULT_RANGE_DAYS = 7;
export const CONVERSATION_MAX_RANGE_DAYS = 366;
const MAX_SEARCH_CHARS = 200;

export interface ConversationScope {
  tenantId: string;
  projectId: string;
  environmentId: string;
  legacyDefault: boolean;
}

export interface ConversationFilterInput {
  agentId?: string | null;
  channelKind?: ChannelKind | null;
  channelId?: string | null;
  from?: Date | string | null;
  to?: Date | string | null;
  automationStatus?: ChannelConversationStatus | null;
  deliveryFailed?: boolean;
  awaitingResponse?: boolean;
  unanswered?: boolean;
  flagged?: boolean | null;
  review?: "reviewed" | "needs_review" | null;
  archived?: "active" | "archived" | "all" | null;
  search?: string | null;
  attention?: boolean;
}

export interface NormalizedConversationFilters {
  agentId: string | null;
  channelKind: ChannelKind | null;
  channelId: string | null;
  from: Date;
  to: Date;
  automationStatus: ChannelConversationStatus | null;
  deliveryFailed: boolean;
  awaitingResponse: boolean;
  unanswered: boolean;
  flagged: boolean | null;
  review: "reviewed" | "needs_review" | null;
  archived: "active" | "archived" | "all";
  search: string | null;
  attention: boolean;
}

export interface ConversationPermissions {
  read: boolean;
  manage: boolean;
  inspectRuns: boolean;
}

export interface ConversationCapabilities {
  canRead: boolean;
  canManage: boolean;
  canInspectRuns: boolean;
  canFlag: boolean;
  canReview: boolean;
  canArchive: boolean;
  canRestore: boolean;
}

export interface ConversationSummary {
  id: string;
  agentId: string;
  agentName: string;
  channelId: string;
  channelKind: ChannelKind;
  channelName: string;
  participantLabel: string;
  lastMessagePreview: string | null;
  lastMessageRole: "user" | "assistant" | null;
  lastActivityAt: string;
  lastMessageAt: string | null;
  lastCustomerMessageAt: string | null;
  createdAt: string;
  messageCount: number;
  status: ChannelConversationStatus;
  awaitingResponse: boolean;
  unanswered: boolean;
  flagged: boolean;
  flaggedAt: string | null;
  flaggedBy: string | null;
  reviewed: boolean;
  reviewedAt: string | null;
  reviewedBy: string | null;
  needsReview: boolean;
  archived: boolean;
  archivedAt: string | null;
  archivedBy: string | null;
  failedDeliveryCount: number;
  hasFailedDelivery: boolean;
}

export interface ConversationCostSummary {
  recordedUsd: number | null;
  complete: boolean;
  runCount: number;
  runsWithCost: number;
  periodLabel: string;
}

export interface ConversationDetail extends ConversationSummary {
  sessionId: string;
  firstCustomerMessageAt: string | null;
  latestRunId: string | null;
  cost: ConversationCostSummary;
  capabilities: ConversationCapabilities;
}

export interface ConversationListResult {
  conversations: ConversationSummary[];
  nextCursor: string | null;
  range: { from: string; to: string };
  evaluatedAt: string;
  unansweredThresholdMs: number;
  capabilities: ConversationCapabilities;
}

export interface ConversationAttachment {
  kind: "image" | "audio" | "video" | "document" | "unknown";
  mimeType: string | null;
  fileName: string | null;
  url: string | null;
  supported: boolean;
}

export type ConversationDeliveryStatus =
  | "generated"
  | "pending"
  | "sent"
  | "delivered"
  | "read"
  | "failed"
  | "partial"
  | "unknown";

export interface ConversationMessageDelivery {
  status: ConversationDeliveryStatus;
  evidence: "transcript" | "delivery_events" | "run_state" | "none";
  attempts: number;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
  errorCode: string | null;
}

export interface ConversationMessage {
  id: string;
  sequence: number;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  runId: string | null;
  agentVersion: number | null;
  versionSource: string | null;
  attachments: ConversationAttachment[];
  delivery: ConversationMessageDelivery | null;
}

export interface ConversationMessagesResult {
  messages: ConversationMessage[];
  hasMore: boolean;
  nextCursor: string | null;
  capabilities: ConversationCapabilities;
}

export interface ConversationAnalytics {
  range: { from: string; to: string; timezone: "UTC"; groupBy: "day" | "hour" };
  evaluatedAt: string;
  unansweredThresholdMs: number;
  capabilities: ConversationCapabilities;
  filters: {
    agentId: string | null;
    channelKind: ChannelKind | null;
    channelId: string | null;
    automationStatus: ChannelConversationStatus | null;
    deliveryFailed: boolean;
    awaitingResponse: boolean;
    unanswered: boolean;
    flagged: boolean | null;
    review: "reviewed" | "needs_review" | null;
    archived: "active" | "archived" | "all";
    attention: boolean;
    search: string | null;
  };
  metrics: {
    conversations: number;
    newConversations: number;
    messages: { total: number; inbound: number; outbound: number };
    knownChannelParticipants: number;
    medianFirstResponseMs: number | null;
    firstResponseSamples: number;
    awaitingResponse: number;
    unanswered: number;
    failedDeliveries: number;
    flagged: number;
    needsReview: number;
    cost: {
      recordedUsd: number | null;
      averageUsd: number | null;
      applicableConversations: number;
      conversationsWithCost: number;
      runsInWindow: number;
      runsWithCostRecords: number;
      complete: boolean;
      windowLabel: string;
    };
  };
  trend: Array<{ bucketStart: string; newConversations: number; messages: number }>;
  channels: Array<{
    channelKind: ChannelKind;
    conversations: number;
    messages: number;
    awaitingResponse: number;
    unanswered: number;
  }>;
  agents: Array<{
    agentId: string;
    agentName: string;
    conversations: number;
    messages: number;
    awaitingResponse: number;
    unanswered: number;
    failedDeliveries: number;
  }>;
  busyPeriods: {
    timezone: "UTC";
    byWeekday: Array<{ weekday: number; messages: number }>;
    byHour: Array<{ hour: number; messages: number }>;
  };
  attentionConversations: ConversationSummary[];
  coverage: {
    firstResponse: { samples: number; unavailableReason: string | null };
    cost: { complete: boolean; note: string };
    receipts: string;
  };
}

export interface ConversationMutationResult {
  flagged: boolean;
  flaggedAt: string | null;
  flaggedBy: string | null;
  reviewed: boolean;
  reviewedAt: string | null;
  reviewedBy: string | null;
  reviewedThroughMessageId: string | null;
  reviewedThroughSequence: number | null;
  needsReview: boolean;
  archived: boolean;
  archivedAt: string | null;
  archivedBy: string | null;
}

const CHANNEL_KIND_SET = new Set<string>(CHANNEL_KINDS);
const CONVERSATION_STATUS_SET = new Set<string>(CHANNEL_CONVERSATION_STATUSES);

const PARTICIPANT_LABELS: Record<ChannelKind, string> = {
  website: "Website visitor",
  whatsapp: "WhatsApp participant",
  facebook: "Messenger participant",
  instagram: "Instagram participant",
  telegram: "Telegram participant",
};

function channelError(
  statusCode: number,
  code: string,
  message: string,
  fieldPath?: string,
): ChannelError {
  return new ChannelError(statusCode, code, message, fieldPath ? { fieldPath } : {});
}

function parseDate(value: Date | string | null | undefined): Date | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return date;
}

export function normalizeConversationFilters(
  input: ConversationFilterInput = {},
  now: Date = new Date(),
): NormalizedConversationFilters {
  const to = parseDate(input.to) ?? now;
  const from =
    parseDate(input.from) ??
    new Date(to.getTime() - CONVERSATION_DEFAULT_RANGE_DAYS * 86_400_000);
  if (from.getTime() >= to.getTime()) {
    throw channelError(400, "INVALID_DATE_RANGE", "from must be before to.", "from");
  }
  const rangeMs = to.getTime() - from.getTime();
  if (rangeMs > CONVERSATION_MAX_RANGE_DAYS * 86_400_000) {
    throw channelError(
      400,
      "INVALID_DATE_RANGE",
      `Date range cannot exceed ${CONVERSATION_MAX_RANGE_DAYS} days.`,
      "from",
    );
  }
  const channelKindRaw = input.channelKind ?? null;
  if (channelKindRaw !== null && !CHANNEL_KIND_SET.has(channelKindRaw)) {
    throw channelError(400, "INVALID_CHANNEL_KIND", "channelKind is invalid.", "channelKind");
  }
  const statusRaw = input.automationStatus ?? null;
  if (statusRaw !== null && !CONVERSATION_STATUS_SET.has(statusRaw)) {
    throw channelError(400, "INVALID_STATUS", "status is invalid.", "status");
  }
  const reviewRaw = input.review ?? null;
  if (reviewRaw !== null && reviewRaw !== "reviewed" && reviewRaw !== "needs_review") {
    throw channelError(400, "INVALID_REVIEW_FILTER", "review is invalid.", "review");
  }
  const archivedRaw = input.archived ?? "active";
  if (archivedRaw !== "active" && archivedRaw !== "archived" && archivedRaw !== "all") {
    throw channelError(400, "INVALID_ARCHIVE_FILTER", "archived is invalid.", "archived");
  }
  const searchRaw = typeof input.search === "string" ? input.search.trim() : "";
  if (searchRaw.length > MAX_SEARCH_CHARS) {
    throw channelError(400, "INVALID_SEARCH", "search is too long.", "search");
  }
  const normalizeId = (value: string | null | undefined, field: string): string | null => {
    if (value === null || value === undefined) return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.length > 256) {
      throw channelError(400, "INVALID_FILTER", `${field} is too long.`, field);
    }
    return trimmed;
  };
  return {
    agentId: normalizeId(input.agentId, "agentId"),
    channelKind: channelKindRaw as ChannelKind | null,
    channelId: normalizeId(input.channelId, "channelId"),
    from,
    to,
    automationStatus: statusRaw as ChannelConversationStatus | null,
    deliveryFailed: input.deliveryFailed === true,
    awaitingResponse: input.awaitingResponse === true,
    unanswered: input.unanswered === true,
    flagged: input.flagged === undefined ? null : input.flagged,
    review: reviewRaw as "reviewed" | "needs_review" | null,
    archived: archivedRaw,
    search: searchRaw ? searchRaw.slice(0, MAX_SEARCH_CHARS) : null,
    attention: input.attention === true,
  };
}

export function conversationCapabilities(
  permissions: ConversationPermissions,
): ConversationCapabilities {
  return {
    canRead: permissions.read,
    canManage: permissions.manage,
    canInspectRuns: permissions.inspectRuns,
    canFlag: permissions.manage,
    canReview: permissions.manage,
    canArchive: permissions.manage,
    canRestore: permissions.manage,
  };
}

class SqlParams {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

interface QueryContext {
  params: SqlParams;
  tenantP: string;
  projectP: string;
  environmentP: string;
  legacyP: string;
  fromP: string;
  toP: string;
  cutoffP: string;
}

function createQueryContext(
  scope: ConversationScope,
  filters: NormalizedConversationFilters,
  evaluatedAt: Date,
): QueryContext {
  const params = new SqlParams();
  return {
    params,
    tenantP: params.add(scope.tenantId),
    projectP: params.add(scope.projectId),
    environmentP: params.add(scope.environmentId),
    legacyP: params.add(scope.legacyDefault),
    fromP: params.add(filters.from.toISOString()),
    toP: params.add(filters.to.toISOString()),
    cutoffP: params.add(
      new Date(evaluatedAt.getTime() - CONVERSATION_UNANSWERED_THRESHOLD_MS).toISOString(),
    ),
  };
}

function buildMetricsCte(
  ctx: QueryContext,
  filters: NormalizedConversationFilters,
  options: {
    requireActivity: boolean;
    applyFilters: boolean;
    conversationId?: string | null;
  },
): string {
  const conditions: string[] = [
    `cc.tenant_id = ${ctx.tenantP}`,
    `(
      (c.project_id = ${ctx.projectP} and c.environment_id = ${ctx.environmentP})
      or (${ctx.legacyP}::boolean and c.project_id is null and c.environment_id is null)
    )`,
    `s.deleted_at is null`,
    `s.origin = 'channel'`,
  ];
  if (options.conversationId) {
    const idP = ctx.params.add(options.conversationId);
    conditions.push(`cc.id = ${idP}`);
  }
  if (options.applyFilters) {
    if (options.requireActivity) {
      conditions.push(`exists (
        select 1 from session_transcript act
        where act.session_id = cc.session_id
          and act.ui_visible = true
          and act.role in ('user', 'assistant')
          and act.created_at >= ${ctx.fromP}::timestamptz
          and act.created_at < ${ctx.toP}::timestamptz
      )`);
    }
    if (filters.agentId) {
      const p = ctx.params.add(filters.agentId);
      conditions.push(`c.agent_id = ${p}`);
    }
    if (filters.channelKind) {
      const p = ctx.params.add(filters.channelKind);
      conditions.push(`c.kind = ${p}`);
    }
    if (filters.channelId) {
      const p = ctx.params.add(filters.channelId);
      conditions.push(`c.id = ${p}`);
    }
    if (filters.automationStatus) {
      const p = ctx.params.add(filters.automationStatus);
      conditions.push(`cc.status = ${p}`);
    }
    if (filters.deliveryFailed) {
      conditions.push(`exists (
        select 1 from channel_delivery_events f
        where f.tenant_id = cc.tenant_id
          and f.conversation_id = cc.id
          and f.direction = 'outbound'
          and f.status in ('failed', 'dead')
          and f.created_at >= ${ctx.fromP}::timestamptz
          and f.created_at < ${ctx.toP}::timestamptz
      )`);
    }
    if (filters.search) {
      const p = ctx.params.add(filters.search);
      conditions.push(`(
        position(lower(${p}::text) in lower(coalesce(c.name, ''))) > 0
        or position(lower(${p}::text) in lower(coalesce(a.name, ''))) > 0
        or position(lower(${p}::text) in lower(coalesce(s.title, ''))) > 0
        or exists (
          select 1 from session_transcript sm
          where sm.session_id = cc.session_id
            and sm.ui_visible = true
            and sm.role in ('user', 'assistant')
            and position(lower(${p}::text) in lower(coalesce(sm.payload->>'content', ''))) > 0
        )
      )`);
    }
  }
  const where = conditions.length > 0 ? `where ${conditions.join("\n      and ")}` : "";
  return `with base as (
    select
      cc.id,
      cc.tenant_id,
      cc.channel_id,
      cc.session_id,
      cc.external_peer_id,
      cc.status,
      cc.last_message_at,
      cc.created_at,
      cc.updated_at,
      cc.flagged,
      cc.flagged_at,
      cc.flagged_by,
      cc.reviewed_at,
      cc.reviewed_by,
      cc.reviewed_through_message_id,
      cc.reviewed_through_sequence,
      cc.archived_at,
      cc.archived_by,
      c.agent_id,
      c.kind as channel_kind,
      c.name as channel_name,
      a.name as agent_name,
      s.title as session_title,
      lc.sequence as last_customer_sequence,
      lc.message_id as last_customer_message_id,
      lc.created_at as last_customer_at,
      fc.created_at as first_customer_at,
      lm.sequence as last_message_sequence,
      lm.role as last_message_role,
      lm.content as last_message_content,
      lm.created_at as last_message_created_at,
      resp.sequence as response_sequence,
      (
        select count(*)::int from session_transcript mc
        where mc.session_id = cc.session_id
          and mc.ui_visible = true
          and mc.role in ('user', 'assistant')
      ) as message_count,
      (
        select count(*)::int from channel_delivery_events fd
        where fd.tenant_id = cc.tenant_id
          and fd.conversation_id = cc.id
          and fd.direction = 'outbound'
          and fd.status in ('failed', 'dead')
          and fd.created_at >= ${ctx.fromP}::timestamptz
          and fd.created_at < ${ctx.toP}::timestamptz
      ) as failed_delivery_count
    from channel_conversations cc
    join agent_channels c
      on c.id = cc.channel_id and c.tenant_id = cc.tenant_id
    join agents a
      on a.id = c.agent_id and a.tenant_id = c.tenant_id
    join sessions s
      on s.session_id = cc.session_id and s.tenant_id = cc.tenant_id
    left join lateral (
      select t.sequence, t.message_id, t.created_at
      from session_transcript t
      where t.session_id = cc.session_id
        and t.ui_visible = true
        and t.role = 'user'
      order by t.sequence desc
      limit 1
    ) lc on true
    left join lateral (
      select t.sequence, t.role, t.created_at, t.payload->>'content' as content
      from session_transcript t
      where t.session_id = cc.session_id
        and t.ui_visible = true
        and t.role in ('user', 'assistant')
      order by t.sequence desc
      limit 1
    ) lm on true
    left join lateral (
      select t.sequence, t.created_at
      from session_transcript t
      where t.session_id = cc.session_id
        and t.ui_visible = true
        and t.role = 'user'
      order by t.sequence asc
      limit 1
    ) fc on true
    left join lateral (
      select t.sequence
      from session_transcript t
      where t.session_id = cc.session_id
        and t.ui_visible = true
        and t.role = 'assistant'
        and coalesce(t.payload->>'content', '') <> ''
        and (
          t.payload->'toolCalls' is null
          or jsonb_typeof(t.payload->'toolCalls') <> 'array'
          or jsonb_array_length(t.payload->'toolCalls') = 0
        )
        and t.sequence > coalesce(lc.sequence, 0)
        and (
          c.kind = 'website'
          or exists (
            select 1 from channel_delivery_events e
            where e.tenant_id = cc.tenant_id
              and e.conversation_id = cc.id
              and e.run_id = t.run_id
              and e.direction = 'outbound'
              and e.status in ('sent', 'delivered', 'read', 'completed')
          )
        )
      order by t.sequence desc
      limit 1
    ) resp on true
    ${where}
  ),
  metrics as (
    select b.*,
      (
        b.archived_at is not null
        and not (b.last_customer_at is not null and b.last_customer_at > b.archived_at)
      ) as effective_archived,
      (
        b.reviewed_at is not null
        and (
          b.last_customer_sequence is null
          or (
            b.reviewed_through_sequence is not null
            and b.reviewed_through_sequence >= b.last_customer_sequence
          )
        )
      ) as is_reviewed,
      (b.last_customer_sequence is not null and b.response_sequence is null) as awaiting_response,
      (
        b.last_customer_sequence is not null
        and b.response_sequence is null
        and b.last_customer_at <= ${ctx.cutoffP}::timestamptz
      ) as unanswered,
      coalesce(b.last_message_created_at, b.last_message_at, b.updated_at, b.created_at) as last_activity_at
    from base b
  )`;
}

function buildOuterFilterConditions(
  ctx: QueryContext,
  filters: NormalizedConversationFilters,
  alias: string,
): string[] {
  const conditions: string[] = [];
  if (filters.awaitingResponse) conditions.push(`${alias}.awaiting_response = true`);
  if (filters.unanswered) conditions.push(`${alias}.unanswered = true`);
  if (filters.flagged !== null) {
    const p = ctx.params.add(filters.flagged);
    conditions.push(`${alias}.flagged = ${p}::boolean`);
  }
  if (filters.review === "reviewed") {
    conditions.push(`${alias}.is_reviewed = true`);
  } else if (filters.review === "needs_review") {
    conditions.push(`${alias}.is_reviewed = false and ${alias}.last_customer_sequence is not null`);
  }
  if (filters.archived === "active") {
    conditions.push(`not ${alias}.effective_archived`);
  } else if (filters.archived === "archived") {
    conditions.push(`${alias}.effective_archived`);
  }
  if (filters.attention) {
    conditions.push(`(${alias}.awaiting_response or ${alias}.failed_delivery_count > 0 or ${alias}.flagged)`);
  }
  return conditions;
}

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "string") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  return null;
}

function previewText(value: unknown, maxChars = 160): string | null {
  if (typeof value !== "string") return null;
  const redacted = redactSecrets(value).replace(/\s+/g, " ").trim();
  if (!redacted) return null;
  return redacted.length > maxChars ? `${redacted.slice(0, maxChars - 1)}…` : redacted;
}

function participantLabel(row: Record<string, any>): string {
  const kind = row.channel_kind as ChannelKind;
  const digest = createHash("sha256")
    .update(`${String(row.tenant_id)}:${String(row.channel_id)}:${String(row.external_peer_id)}`)
    .digest("hex")
    .slice(0, 4);
  return `${PARTICIPANT_LABELS[kind] ?? "Participant"} #${digest}`;
}

function serializeConversationSummary(row: Record<string, any>): ConversationSummary {
  const reviewed = Boolean(row.is_reviewed);
  const effectiveArchived = Boolean(row.effective_archived);
  const failedDeliveryCount = Number(row.failed_delivery_count ?? 0);
  return {
    id: String(row.id),
    agentId: String(row.agent_id),
    agentName: String(row.agent_name),
    channelId: String(row.channel_id),
    channelKind: row.channel_kind as ChannelKind,
    channelName: String(row.channel_name),
    participantLabel: participantLabel(row),
    lastMessagePreview: previewText(row.last_message_content),
    lastMessageRole:
      row.last_message_role === "assistant"
        ? "assistant"
        : row.last_message_role === "user"
          ? "user"
          : null,
    lastActivityAt: isoOrNull(row.last_activity_at) ?? new Date().toISOString(),
    lastMessageAt: isoOrNull(row.last_message_created_at),
    lastCustomerMessageAt: isoOrNull(row.last_customer_at),
    createdAt: isoOrNull(row.created_at) ?? new Date().toISOString(),
    messageCount: Number(row.message_count ?? 0),
    status: row.status as ChannelConversationStatus,
    awaitingResponse: Boolean(row.awaiting_response),
    unanswered: Boolean(row.unanswered),
    flagged: Boolean(row.flagged),
    flaggedAt: isoOrNull(row.flagged_at),
    flaggedBy: row.flagged_by ?? null,
    reviewed,
    reviewedAt: isoOrNull(row.reviewed_at),
    reviewedBy: row.reviewed_by ?? null,
    needsReview: Boolean(row.last_customer_sequence !== null && !reviewed),
    archived: effectiveArchived,
    archivedAt: effectiveArchived ? isoOrNull(row.archived_at) : null,
    archivedBy: effectiveArchived ? row.archived_by ?? null : null,
    failedDeliveryCount,
    hasFailedDelivery: failedDeliveryCount > 0,
  };
}

function encodeListCursor(cursor: string, id: string): string {
  return Buffer.from(JSON.stringify({ t: cursor, id }), "utf8").toString("base64url");
}

function decodeListCursor(value: string): { t: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as {
      t?: unknown;
      id?: unknown;
    };
    if (
      typeof parsed?.t === "string" &&
      parsed.t.length > 0 &&
      typeof parsed.id === "string" &&
      parsed.id.length > 0
    ) {
      const date = new Date(parsed.t);
      if (!Number.isNaN(date.getTime())) return { t: parsed.t, id: parsed.id };
    }
  } catch {
    // fall through
  }
  throw channelError(400, "INVALID_CURSOR", "cursor is invalid", "cursor");
}

function normalizeLimit(
  value: number | undefined,
  fallback: number,
  maximum: number,
  fieldPath = "limit",
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw channelError(400, "INVALID_PAGINATION_LIMIT", "limit must be a positive integer.", fieldPath);
  }
  return Math.min(value, maximum);
}

function parseSequenceCursor(value: string | number | null | undefined, fieldPath: string): number | null {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value);
  if (!/^\d+$/.test(text)) {
    throw channelError(400, "INVALID_CURSOR", "cursor is invalid", fieldPath);
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed)) {
    throw channelError(400, "INVALID_CURSOR", "cursor is invalid", fieldPath);
  }
  return parsed;
}

export async function listConversations(
  db: Database,
  input: {
    scope: ConversationScope;
    filters: NormalizedConversationFilters;
    permissions: ConversationPermissions;
    limit?: number;
    cursor?: string | null;
    evaluatedAt?: Date;
  },
): Promise<ConversationListResult> {
  const evaluatedAt = input.evaluatedAt ?? new Date();
  const limit = normalizeLimit(
    input.limit,
    CONVERSATION_LIST_DEFAULT_LIMIT,
    CONVERSATION_LIST_MAX_LIMIT,
  );
  const ctx = createQueryContext(input.scope, input.filters, evaluatedAt);
  let sql = `${buildMetricsCte(ctx, input.filters, {
    requireActivity: true,
    applyFilters: true,
  })},
  cohort as (
    select m.* from metrics m
    ${(() => {
      const conditions = buildOuterFilterConditions(ctx, input.filters, "m");
      return conditions.length > 0 ? `where ${conditions.join(" and ")}` : "";
    })()}
  )`;
  const outerConditions: string[] = [];
  if (input.cursor) {
    const decoded = decodeListCursor(input.cursor);
    const cursorAtP = ctx.params.add(decoded.t);
    const cursorIdP = ctx.params.add(decoded.id);
    outerConditions.push(`(c.last_activity_at, c.id) < (${cursorAtP}::timestamptz, ${cursorIdP})`);
  }
  const limitP = ctx.params.add(limit + 1);
  sql += `
  select c.*,
         to_char(c.last_activity_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as last_activity_cursor
  from cohort c
  ${outerConditions.length > 0 ? `where ${outerConditions.join(" and ")}` : ""}
  order by c.last_activity_at desc, c.id desc
  limit ${limitP}`;
  const rows = await db.query<Record<string, any>>(sql, ctx.params.values);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeListCursor(String(last.last_activity_cursor), String(last.id))
      : null;
  return {
    conversations: page.map(serializeConversationSummary),
    nextCursor,
    range: { from: input.filters.from.toISOString(), to: input.filters.to.toISOString() },
    evaluatedAt: evaluatedAt.toISOString(),
    unansweredThresholdMs: CONVERSATION_UNANSWERED_THRESHOLD_MS,
    capabilities: conversationCapabilities(input.permissions),
  };
}

export async function getConversationDetail(
  db: Database,
  input: {
    scope: ConversationScope;
    conversationId: string;
    permissions: ConversationPermissions;
    evaluatedAt?: Date;
  },
): Promise<ConversationDetail | undefined> {
  const evaluatedAt = input.evaluatedAt ?? new Date();
  const wideFilters: NormalizedConversationFilters = {
    agentId: null,
    channelKind: null,
    channelId: null,
    from: new Date(0),
    to: new Date(evaluatedAt.getTime() + 86_400_000),
    automationStatus: null,
    deliveryFailed: false,
    awaitingResponse: false,
    unanswered: false,
    flagged: null,
    review: null,
    archived: "all",
    search: null,
    attention: false,
  };
  const ctx = createQueryContext(input.scope, wideFilters, evaluatedAt);
  const sql = `${buildMetricsCte(ctx, wideFilters, {
    requireActivity: false,
    applyFilters: false,
    conversationId: input.conversationId,
  })}
  select m.* from metrics m limit 1`;
  const row = await db.one<Record<string, any>>(sql, ctx.params.values);
  if (!row) return undefined;
  const sessionId = String(row.session_id);
  const costRow = await db.one<Record<string, any>>(
    `select
       (select count(*)::int from runs r
         where r.tenant_id = $1 and r.session_id = $2) as run_count,
       (select count(distinct r.id)::int from runs r
         where r.tenant_id = $1 and r.session_id = $2
           and exists (
             select 1 from usage_cost_records u
             where u.tenant_id = r.tenant_id and u.run_id = r.id
           )) as runs_with_cost,
       (select sum(u.cost_usd)::float8
          from usage_cost_records u
          join runs r on r.id = u.run_id and r.tenant_id = u.tenant_id
         where u.tenant_id = $1 and r.session_id = $2) as recorded_cost,
       (select r.id from runs r
         where r.tenant_id = $1 and r.session_id = $2
         order by r.created_at desc, r.id desc limit 1) as latest_run_id`,
    [input.scope.tenantId, sessionId],
  );
  const runCount = Number(costRow?.run_count ?? 0);
  const runsWithCost = Number(costRow?.runs_with_cost ?? 0);
  const recordedCost =
    costRow?.recorded_cost === null || costRow?.recorded_cost === undefined
      ? null
      : Number(costRow.recorded_cost);
  const capabilities = conversationCapabilities(input.permissions);
  return {
    ...serializeConversationSummary({ ...row, last_activity_at: row.last_activity_at }),
    sessionId,
    firstCustomerMessageAt: isoOrNull(row.first_customer_at),
    latestRunId:
      input.permissions.inspectRuns && costRow?.latest_run_id
        ? String(costRow.latest_run_id)
        : null,
    cost: {
      recordedUsd: recordedCost,
      complete: runCount > 0 && runsWithCost >= runCount,
      runCount,
      runsWithCost,
      periodLabel: "Lifetime recorded run cost",
    },
    capabilities,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function safeAttachment(raw: unknown): ConversationAttachment | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const kindRaw = record.kind;
  const kind =
    kindRaw === "image" || kindRaw === "audio" || kindRaw === "video" || kindRaw === "document"
      ? kindRaw
      : "unknown";
  const mimeType =
    typeof record.mimeType === "string" && record.mimeType.trim()
      ? record.mimeType.trim().slice(0, 128)
      : null;
  const fileName =
    typeof record.fileName === "string" && record.fileName.trim()
      ? record.fileName.trim().slice(0, 256)
      : null;
  let url: string | null = null;
  if (typeof record.url === "string" && record.url.trim()) {
    try {
      const parsed = new URL(record.url);
      if (
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        !parsed.username &&
        !parsed.password
      ) {
        url = parsed.href;
      }
    } catch {
      url = null;
    }
  }
  return {
    kind,
    mimeType,
    fileName,
    url,
    supported: kind !== "unknown",
  };
}

function collectAttachments(payloads: readonly (Record<string, unknown> | undefined)[]): ConversationAttachment[] {
  const attachments: ConversationAttachment[] = [];
  const seen = new Set<string>();
  for (const payload of payloads) {
    if (!payload || !Array.isArray(payload.attachments)) continue;
    for (const raw of payload.attachments) {
      const attachment = safeAttachment(raw);
      if (!attachment) continue;
      const key = JSON.stringify(attachment);
      if (seen.has(key)) continue;
      seen.add(key);
      attachments.push(attachment);
    }
  }
  return attachments;
}

const DELIVERY_SUCCESS_RANK: Record<string, number> = {
  sent: 1,
  completed: 1,
  delivered: 2,
  read: 3,
};

function aggregateOutboundDelivery(events: readonly Record<string, any>[]): ConversationMessageDelivery {
  if (events.length === 0) {
    return {
      status: "generated",
      evidence: "transcript",
      attempts: 0,
      sentAt: null,
      deliveredAt: null,
      readAt: null,
      failedAt: null,
      errorCode: null,
    };
  }
  const successes = events.filter((event) => DELIVERY_SUCCESS_RANK[String(event.status)] !== undefined);
  const failed = events.filter((event) => event.status === "failed" || event.status === "dead");
  const pending = events.filter((event) =>
    ["pending", "processing", "queued", "retrying", "sending"].includes(String(event.status)),
  );
  let status: ConversationDeliveryStatus;
  if (successes.length === events.length) {
    const rank = Math.max(...successes.map((event) => DELIVERY_SUCCESS_RANK[String(event.status)] ?? 0));
    status = rank >= 3 ? "read" : rank >= 2 ? "delivered" : "sent";
  } else if (failed.length > 0 && successes.length > 0) {
    status = "partial";
  } else if (failed.length > 0 && pending.length === 0) {
    status = "failed";
  } else if (pending.length > 0) {
    status = "pending";
  } else if (failed.length > 0) {
    status = "failed";
  } else {
    status = "unknown";
  }
  const timestamps = (field: string) =>
    events
      .map((event) => isoOrNull(event[field]))
      .filter((value): value is string => value !== null)
      .sort()[0] ?? null;
  const maxTimestamp = (field: string) =>
    events
      .map((event) => isoOrNull(event[field]))
      .filter((value): value is string => value !== null)
      .sort()
      .pop() ?? null;
  const failedEvent = failed[0];
  return {
    status,
    evidence: "delivery_events",
    attempts: events.reduce((sum, event) => sum + Number(event.attempts ?? 0), 0),
    sentAt: timestamps("sent_at"),
    deliveredAt: maxTimestamp("delivered_at"),
    readAt: maxTimestamp("read_at"),
    failedAt: maxTimestamp("failed_at"),
    errorCode: failedEvent?.error_code ? String(failedEvent.error_code) : null,
  };
}

function websiteDeliveryForRun(runStatus: string | null | undefined): ConversationMessageDelivery {
  const status: ConversationDeliveryStatus =
    runStatus === "completed"
      ? "generated"
      : runStatus === "failed" || runStatus === "cancelled"
        ? "failed"
        : runStatus
          ? "pending"
          : "unknown";
  return {
    status,
    evidence: runStatus ? "run_state" : "none",
    attempts: 0,
    sentAt: null,
    deliveredAt: null,
    readAt: null,
    failedAt: null,
    errorCode: null,
  };
}

export async function listConversationMessages(
  db: Database,
  input: {
    scope: ConversationScope;
    conversationId: string;
    permissions: ConversationPermissions;
    limit?: number;
    before?: string | number | null;
    after?: string | number | null;
  },
): Promise<ConversationMessagesResult | undefined> {
  const limit = normalizeLimit(
    input.limit,
    CONVERSATION_MESSAGES_DEFAULT_LIMIT,
    CONVERSATION_MESSAGES_MAX_LIMIT,
  );
  const before = parseSequenceCursor(input.before, "before");
  const after = parseSequenceCursor(input.after, "after");
  if (before !== null && after !== null) {
    throw channelError(400, "INVALID_CURSOR", "Use either before or after, not both.", "before");
  }
  const conversation = await db.one<{
    id: string;
    tenant_id: string;
    channel_id: string;
    session_id: string;
    external_peer_id: string;
    channel_kind: ChannelKind;
  }>(
    `select cc.id, cc.tenant_id, cc.channel_id, cc.session_id, cc.external_peer_id,
            c.kind as channel_kind
     from channel_conversations cc
     join agent_channels c on c.id = cc.channel_id and c.tenant_id = cc.tenant_id
     join sessions s on s.session_id = cc.session_id and s.tenant_id = cc.tenant_id
     where cc.id = $1 and cc.tenant_id = $2
       and (
         (c.project_id = $3 and c.environment_id = $4)
         or ($5::boolean and c.project_id is null and c.environment_id is null)
       )
       and s.deleted_at is null
       and s.origin = 'channel'`,
    [
      input.conversationId,
      input.scope.tenantId,
      input.scope.projectId,
      input.scope.environmentId,
      input.scope.legacyDefault,
    ],
  );
  if (!conversation) return undefined;

  const order = after !== null ? "asc" : "desc";
  const rows = await db.query<Record<string, any>>(
    `select t.sequence::text as sequence, t.message_id, t.run_id, t.role, t.payload, t.created_at,
            t.metadata,
            r.agent_version as run_agent_version,
            r.version_source as run_version_source,
            r.status as run_status,
            r.agent_id as run_agent_id,
            r.deployment_id as run_deployment_id
     from session_transcript t
     left join runs r on r.id = t.run_id and r.tenant_id = $2
     where t.session_id = $1
       and t.ui_visible = true
       and t.role in ('user', 'assistant')
       and coalesce(t.payload->>'content', '') <> ''
       and (
         t.role = 'user'
         or t.payload->'toolCalls' is null
         or jsonb_typeof(t.payload->'toolCalls') <> 'array'
         or jsonb_array_length(t.payload->'toolCalls') = 0
       )
       and ($3::bigint is null or t.sequence < $3)
       and ($4::bigint is null or t.sequence > $4)
     order by t.sequence ${order}
     limit $5`,
    [conversation.session_id, conversation.tenant_id, before, after, limit + 1],
  );
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const orderedRows = after !== null ? pageRows : pageRows.slice().reverse();
  const runIds = [
    ...new Set(
      orderedRows
        .map((row) => (typeof row.run_id === "string" && row.run_id ? row.run_id : null))
        .filter((value): value is string => value !== null),
    ),
  ];
  let deliveryRows: Array<Record<string, any>> = [];
  if (runIds.length > 0) {
    deliveryRows = await db.query<Record<string, any>>(
      `select id, conversation_id, session_id, run_id, direction, event_kind, payload,
              status, attempts, sent_at, delivered_at, read_at, failed_at, error_code, created_at
       from channel_delivery_events
       where tenant_id = $1 and conversation_id = $2
         and run_id = any($3::text[])
       order by created_at asc, id asc`,
      [conversation.tenant_id, conversation.id, runIds],
    );
  }
  const inboundByRun = new Map<string, Record<string, any>>();
  const outboundByRun = new Map<string, Array<Record<string, any>>>();
  for (const event of deliveryRows) {
    const runId = typeof event.run_id === "string" ? event.run_id : "";
    if (!runId) continue;
    if (event.direction === "inbound") {
      if (!inboundByRun.has(runId)) inboundByRun.set(runId, event);
    } else if (event.direction === "outbound") {
      const list = outboundByRun.get(runId) ?? [];
      list.push(event);
      outboundByRun.set(runId, list);
    }
  }
  const messages: ConversationMessage[] = [];
  for (const row of orderedRows) {
    const payload = asRecord(row.payload);
    if (!payload) continue;
    const role = payload.role;
    if (role !== "user" && role !== "assistant") continue;
    if (role === "assistant" && Array.isArray(payload.toolCalls) && payload.toolCalls.length > 0) {
      continue;
    }
    const content =
      typeof payload.content === "string" ? redactSecrets(payload.content) : "";
    const internalRunId = typeof row.run_id === "string" && row.run_id ? row.run_id : null;
    const inboundEvent = internalRunId ? inboundByRun.get(internalRunId) : undefined;
    const outboundEvents = internalRunId ? outboundByRun.get(internalRunId) ?? [] : [];
    const attachments = collectAttachments([
      ...(inboundEvent ? [asRecord(inboundEvent.payload)] : []),
      ...outboundEvents.map((event) => asRecord(event.payload)),
    ]);
    if (!content && attachments.length === 0) continue;
    const id =
      typeof payload.id === "string" && payload.id.trim()
        ? payload.id
        : typeof row.message_id === "string" && row.message_id.trim()
          ? row.message_id
          : "";
    if (!id) continue;
    const sequence = Number(row.sequence);
    if (!Number.isSafeInteger(sequence)) continue;
    const createdAt = isoOrNull(row.created_at);
    if (!createdAt) continue;
    let delivery: ConversationMessageDelivery | null = null;
    if (role === "assistant") {
      if (conversation.channel_kind === "website") {
        delivery = websiteDeliveryForRun(row.run_status);
      } else if (outboundEvents.length > 0) {
        delivery = aggregateOutboundDelivery(outboundEvents);
      } else {
        const runStatus = typeof row.run_status === "string" ? row.run_status : null;
        if (runStatus === "completed") {
          delivery = {
            status: "generated",
            evidence: "transcript",
            attempts: 0,
            sentAt: null,
            deliveredAt: null,
            readAt: null,
            failedAt: null,
            errorCode: null,
          };
        } else if (runStatus === "failed" || runStatus === "cancelled") {
          delivery = {
            status: "failed",
            evidence: "run_state",
            attempts: 0,
            sentAt: null,
            deliveredAt: null,
            readAt: null,
            failedAt: null,
            errorCode: null,
          };
        } else {
          delivery = {
            status: runStatus ? "pending" : "unknown",
            evidence: runStatus ? "run_state" : "none",
            attempts: 0,
            sentAt: null,
            deliveredAt: null,
            readAt: null,
            failedAt: null,
            errorCode: null,
          };
        }
      }
    }
    const agentVersion =
      role === "assistant" && row.run_agent_version !== null && row.run_agent_version !== undefined
        ? Number(row.run_agent_version)
        : null;
    messages.push({
      id,
      sequence,
      role,
      content,
      createdAt,
      runId: input.permissions.inspectRuns ? internalRunId : null,
      agentVersion,
      versionSource:
        role === "assistant" && typeof row.run_version_source === "string"
          ? row.run_version_source
          : null,
      attachments,
      delivery,
    });
  }
  const lastSequence =
    orderedRows.length > 0 ? Number(orderedRows[orderedRows.length - 1]!.sequence) : null;
  const oldestSequence =
    orderedRows.length > 0 ? Number(orderedRows[0]!.sequence) : null;
  return {
    messages,
    hasMore,
    nextCursor:
      after !== null
        ? lastSequence !== null
          ? String(lastSequence)
          : null
        : hasMore && oldestSequence !== null
          ? String(oldestSequence)
          : null,
    capabilities: conversationCapabilities(input.permissions),
  };
}

function bucketStartUtc(date: Date, groupBy: "day" | "hour"): Date {
  const bucket = new Date(date);
  bucket.setUTCMinutes(0, 0, 0);
  if (groupBy === "day") bucket.setUTCHours(0, 0, 0, 0);
  return bucket;
}

export async function getConversationAnalytics(
  db: Database,
  input: {
    scope: ConversationScope;
    filters: NormalizedConversationFilters;
    permissions: ConversationPermissions;
    evaluatedAt?: Date;
    groupBy?: "day" | "hour";
  },
): Promise<ConversationAnalytics> {
  const evaluatedAt = input.evaluatedAt ?? new Date();
  const groupBy = input.groupBy ?? "day";
  if (groupBy !== "day" && groupBy !== "hour") {
    throw channelError(400, "INVALID_GROUP_BY", "groupBy must be day or hour.", "groupBy");
  }
  const rangeMs = input.filters.to.getTime() - input.filters.from.getTime();
  if (groupBy === "hour" && rangeMs > 31 * 86_400_000) {
    throw channelError(
      400,
      "INVALID_DATE_RANGE",
      "Hourly grouping supports at most 31 days.",
      "groupBy",
    );
  }
  const ctx = createQueryContext(input.scope, input.filters, evaluatedAt);
  const outerConditions = buildOuterFilterConditions(ctx, input.filters, "m");
  const groupUnitP = ctx.params.add(groupBy);
  const sql = `${buildMetricsCte(ctx, input.filters, {
    requireActivity: true,
    applyFilters: true,
  })},
  cohort as (
    select m.* from metrics m
    ${outerConditions.length > 0 ? `where ${outerConditions.join(" and ")}` : ""}
  ),
  message_stats as (
    select count(*)::int as total,
           count(*) filter (where t.role = 'user')::int as inbound,
           count(*) filter (where t.role = 'assistant')::int as outbound
    from session_transcript t
    join cohort co on co.session_id = t.session_id
    where t.ui_visible = true
      and t.role in ('user', 'assistant')
      and coalesce(t.payload->>'content', '') <> ''
      and t.created_at >= ${ctx.fromP}::timestamptz
      and t.created_at < ${ctx.toP}::timestamptz
  ),
  failed as (
    select count(*)::int as count
    from channel_delivery_events e
    join cohort co on co.id = e.conversation_id and co.tenant_id = e.tenant_id
    where e.tenant_id = ${ctx.tenantP}
      and e.direction = 'outbound'
      and e.status in ('failed', 'dead')
      and e.created_at >= ${ctx.fromP}::timestamptz
      and e.created_at < ${ctx.toP}::timestamptz
  ),
  first_response_rows as (
    select co.id,
           extract(epoch from (
             (
               case when co.channel_kind = 'website' then (
                 select min(t.created_at)
                 from session_transcript t
                 where t.session_id = co.session_id
                   and t.ui_visible = true
                   and t.role = 'assistant'
                   and coalesce(t.payload->>'content', '') <> ''
                   and (
                     t.payload->'toolCalls' is null
                     or jsonb_typeof(t.payload->'toolCalls') <> 'array'
                     or jsonb_array_length(t.payload->'toolCalls') = 0
                   )
                   and t.created_at >= co.first_customer_at
               ) else (
                 select min(coalesce(e.sent_at, e.delivered_at, e.completed_at, e.updated_at))
                 from channel_delivery_events e
                 where e.tenant_id = co.tenant_id
                   and e.conversation_id = co.id
                   and e.direction = 'outbound'
                   and e.status in ('sent', 'delivered', 'read', 'completed')
                   and coalesce(e.sent_at, e.delivered_at, e.completed_at, e.updated_at) >= co.first_customer_at
               ) end
             ) - co.first_customer_at
           ) * 1000)::float8 as duration_ms
    from cohort co
    where co.created_at >= ${ctx.fromP}::timestamptz
      and co.created_at < ${ctx.toP}::timestamptz
      and co.first_customer_at is not null
  ),
  first_response_stats as (
    select count(duration_ms)::int as samples,
           percentile_cont(0.5) within group (order by duration_ms)::float8 as median_ms
    from first_response_rows
    where duration_ms is not null and duration_ms >= 0
  ),
  cost_runs as (
    select r.id, r.session_id,
           exists (
             select 1 from usage_cost_records u
             where u.tenant_id = r.tenant_id and u.run_id = r.id
           ) as has_cost
    from runs r
    join cohort co on co.session_id = r.session_id
    where r.tenant_id = ${ctx.tenantP}
      and r.created_at >= ${ctx.fromP}::timestamptz
      and r.created_at < ${ctx.toP}::timestamptz
  ),
  cost_records as (
    select coalesce(sum(u.cost_usd), 0)::float8 as total, count(u.id)::int as record_count
    from usage_cost_records u
    join runs r on r.id = u.run_id and r.tenant_id = u.tenant_id
    join cohort co on co.session_id = r.session_id
    where u.tenant_id = ${ctx.tenantP}
      and u.created_at >= ${ctx.fromP}::timestamptz
      and u.created_at < ${ctx.toP}::timestamptz
  ),
  trend_new as (
    select date_trunc(${groupUnitP}::text, co.created_at at time zone 'UTC') at time zone 'UTC' as bucket, count(*)::int as count
    from cohort co
    where co.created_at >= ${ctx.fromP}::timestamptz
      and co.created_at < ${ctx.toP}::timestamptz
    group by 1
  ),
  trend_messages as (
    select date_trunc(${groupUnitP}::text, t.created_at at time zone 'UTC') at time zone 'UTC' as bucket, count(*)::int as count
    from session_transcript t
    join cohort co on co.session_id = t.session_id
    where t.ui_visible = true
      and t.role in ('user', 'assistant')
      and coalesce(t.payload->>'content', '') <> ''
      and t.created_at >= ${ctx.fromP}::timestamptz
      and t.created_at < ${ctx.toP}::timestamptz
    group by 1
  ),
  channel_stats as (
    select co.channel_kind,
           count(distinct co.id)::int as conversations,
           count(*) filter (where co.awaiting_response)::int as awaiting_response,
           count(*) filter (where co.unanswered)::int as unanswered
    from cohort co
    group by co.channel_kind
  ),
  channel_messages as (
    select co.channel_kind, count(*)::int as messages
    from session_transcript t
    join cohort co on co.session_id = t.session_id
    where t.ui_visible = true
      and t.role in ('user', 'assistant')
      and coalesce(t.payload->>'content', '') <> ''
      and t.created_at >= ${ctx.fromP}::timestamptz
      and t.created_at < ${ctx.toP}::timestamptz
    group by co.channel_kind
  ),
  channel_combined as (
    select cs.channel_kind, cs.conversations, cs.awaiting_response, cs.unanswered,
           coalesce(cm.messages, 0)::int as messages
    from channel_stats cs
    left join channel_messages cm on cm.channel_kind = cs.channel_kind
  ),
  agent_stats as (
    select co.agent_id, co.agent_name,
           count(distinct co.id)::int as conversations,
           count(*) filter (where co.awaiting_response)::int as awaiting_response,
           count(*) filter (where co.unanswered)::int as unanswered,
           sum(co.failed_delivery_count)::int as failed_deliveries
    from cohort co
    group by co.agent_id, co.agent_name
  ),
  agent_messages as (
    select co.agent_id, count(*)::int as messages
    from session_transcript t
    join cohort co on co.session_id = t.session_id
    where t.ui_visible = true
      and t.role in ('user', 'assistant')
      and coalesce(t.payload->>'content', '') <> ''
      and t.created_at >= ${ctx.fromP}::timestamptz
      and t.created_at < ${ctx.toP}::timestamptz
    group by co.agent_id
  ),
  agent_combined as (
    select ast.agent_id, ast.agent_name, ast.conversations, ast.awaiting_response,
           ast.unanswered, ast.failed_deliveries, coalesce(am.messages, 0)::int as messages
    from agent_stats ast
    left join agent_messages am on am.agent_id = ast.agent_id
  ),
  busy_weekday as (
    select extract(dow from (t.created_at at time zone 'UTC'))::int as weekday, count(*)::int as messages
    from session_transcript t
    join cohort co on co.session_id = t.session_id
    where t.ui_visible = true
      and t.role in ('user', 'assistant')
      and coalesce(t.payload->>'content', '') <> ''
      and t.created_at >= ${ctx.fromP}::timestamptz
      and t.created_at < ${ctx.toP}::timestamptz
    group by 1
  ),
  busy_hour as (
    select extract(hour from (t.created_at at time zone 'UTC'))::int as hour, count(*)::int as messages
    from session_transcript t
    join cohort co on co.session_id = t.session_id
    where t.ui_visible = true
      and t.role in ('user', 'assistant')
      and coalesce(t.payload->>'content', '') <> ''
      and t.created_at >= ${ctx.fromP}::timestamptz
      and t.created_at < ${ctx.toP}::timestamptz
    group by 1
  )
  select
    (select count(*)::int from cohort) as conversations,
    (select count(*)::int from cohort
      where created_at >= ${ctx.fromP}::timestamptz and created_at < ${ctx.toP}::timestamptz) as new_conversations,
    (select total from message_stats) as messages_total,
    (select inbound from message_stats) as messages_inbound,
    (select outbound from message_stats) as messages_outbound,
    (select count(distinct (channel_id, external_peer_id))::int from cohort) as known_participants,
    (select samples from first_response_stats) as first_response_samples,
    (select median_ms from first_response_stats) as median_first_response_ms,
    (select count(*)::int from cohort where awaiting_response) as awaiting_response,
    (select count(*)::int from cohort where unanswered) as unanswered,
    (select count(*)::int from cohort where flagged) as flagged,
    (select count(*)::int from cohort
      where not is_reviewed and last_customer_sequence is not null) as needs_review,
    (select count from failed) as failed_deliveries,
    (select total from cost_records) as cost_total,
    (select record_count from cost_records) as cost_record_count,
    (select count(*)::int from cost_runs) as cost_runs,
    (select count(*)::int from cost_runs where has_cost) as cost_runs_with_records,
    (select count(distinct session_id)::int from cost_runs) as cost_conversations,
    (select count(distinct session_id)::int from cost_runs where has_cost) as cost_conversations_with_records,
    (select coalesce(json_agg(json_build_object('bucket', bucket, 'count', count) order by bucket), '[]'::json)
       from trend_new) as trend_new,
    (select coalesce(json_agg(json_build_object('bucket', bucket, 'count', count) order by bucket), '[]'::json)
       from trend_messages) as trend_messages,
    (select coalesce(json_agg(json_build_object(
        'channelKind', channel_kind,
        'conversations', conversations,
        'messages', messages,
        'awaitingResponse', awaiting_response,
        'unanswered', unanswered
      ) order by conversations desc, channel_kind), '[]'::json) from channel_combined) as channels,
    (select coalesce(json_agg(json_build_object(
        'agentId', agent_id,
        'agentName', agent_name,
        'conversations', conversations,
        'messages', messages,
        'awaitingResponse', awaiting_response,
        'unanswered', unanswered,
        'failedDeliveries', failed_deliveries
      ) order by conversations desc, agent_name), '[]'::json) from agent_combined) as agents,
    (select coalesce(json_agg(json_build_object('weekday', weekday, 'messages', messages) order by weekday), '[]'::json)
       from busy_weekday) as busy_weekday,
    (select coalesce(json_agg(json_build_object('hour', hour, 'messages', messages) order by hour), '[]'::json)
       from busy_hour) as busy_hour`;
  const row = await db.one<Record<string, any>>(sql, ctx.params.values);
  const conversations = Number(row?.conversations ?? 0);
  const newConversations = Number(row?.new_conversations ?? 0);
  const messagesTotal = Number(row?.messages_total ?? 0);
  const costRecordCount = Number(row?.cost_record_count ?? 0);
  const costTotal = costRecordCount > 0 ? Number(row?.cost_total ?? 0) : null;
  const costRuns = Number(row?.cost_runs ?? 0);
  const costRunsWithRecords = Number(row?.cost_runs_with_records ?? 0);
  const costConversations = Number(row?.cost_conversations ?? 0);
  const costConversationsWithRecords = Number(row?.cost_conversations_with_records ?? 0);
  const averageCostUsd =
    costTotal !== null && costConversations > 0 ? costTotal / costConversations : null;
  const firstResponseSamples = Number(row?.first_response_samples ?? 0);
  const medianFirstResponseMs =
    row?.median_first_response_ms === null || row?.median_first_response_ms === undefined
      ? null
      : Number(row.median_first_response_ms);

  const trendNewMap = new Map<string, number>();
  for (const entry of Array.isArray(row?.trend_new) ? row!.trend_new : []) {
    const bucket = isoOrNull(entry?.bucket);
    if (bucket) trendNewMap.set(bucket, Number(entry.count ?? 0));
  }
  const trendMessagesMap = new Map<string, number>();
  for (const entry of Array.isArray(row?.trend_messages) ? row!.trend_messages : []) {
    const bucket = isoOrNull(entry?.bucket);
    if (bucket) trendMessagesMap.set(bucket, Number(entry.count ?? 0));
  }
  const trend: ConversationAnalytics["trend"] = [];
  const cursor = bucketStartUtc(input.filters.from, groupBy);
  const end = input.filters.to.getTime();
  const stepMs = groupBy === "hour" ? 3_600_000 : 86_400_000;
  while (cursor.getTime() < end && trend.length < 800) {
    const bucketIso = cursor.toISOString();
    trend.push({
      bucketStart: bucketIso,
      newConversations: trendNewMap.get(bucketIso) ?? 0,
      messages: trendMessagesMap.get(bucketIso) ?? 0,
    });
    cursor.setTime(cursor.getTime() + stepMs);
  }

  const byWeekdayMap = new Map<number, number>();
  for (const entry of Array.isArray(row?.busy_weekday) ? row!.busy_weekday : []) {
    byWeekdayMap.set(Number(entry.weekday), Number(entry.messages ?? 0));
  }
  const byHourMap = new Map<number, number>();
  for (const entry of Array.isArray(row?.busy_hour) ? row!.busy_hour : []) {
    byHourMap.set(Number(entry.hour), Number(entry.messages ?? 0));
  }
  const attention = await listConversations(db, {
    scope: input.scope,
    filters: { ...input.filters, attention: true, archived: "active" },
    permissions: input.permissions,
    limit: 5,
    evaluatedAt,
  });

  const firstResponseUnavailable =
    firstResponseSamples === 0
      ? "No first-response timing samples were available for conversations started in this interval."
      : null;
  return {
    range: {
      from: input.filters.from.toISOString(),
      to: input.filters.to.toISOString(),
      timezone: "UTC",
      groupBy,
    },
    evaluatedAt: evaluatedAt.toISOString(),
    unansweredThresholdMs: CONVERSATION_UNANSWERED_THRESHOLD_MS,
    capabilities: conversationCapabilities(input.permissions),
    filters: {
      agentId: input.filters.agentId,
      channelKind: input.filters.channelKind,
      channelId: input.filters.channelId,
      automationStatus: input.filters.automationStatus,
      deliveryFailed: input.filters.deliveryFailed,
      awaitingResponse: input.filters.awaitingResponse,
      unanswered: input.filters.unanswered,
      flagged: input.filters.flagged,
      review: input.filters.review,
      archived: input.filters.archived,
      attention: input.filters.attention,
      search: input.filters.search,
    },
    metrics: {
      conversations,
      newConversations,
      messages: {
        total: messagesTotal,
        inbound: Number(row?.messages_inbound ?? 0),
        outbound: Number(row?.messages_outbound ?? 0),
      },
      knownChannelParticipants: Number(row?.known_participants ?? 0),
      medianFirstResponseMs,
      firstResponseSamples,
      awaitingResponse: Number(row?.awaiting_response ?? 0),
      unanswered: Number(row?.unanswered ?? 0),
      failedDeliveries: Number(row?.failed_deliveries ?? 0),
      flagged: Number(row?.flagged ?? 0),
      needsReview: Number(row?.needs_review ?? 0),
      cost: {
        recordedUsd: costTotal,
        averageUsd: averageCostUsd,
        applicableConversations: costConversations,
        conversationsWithCost: costConversationsWithRecords,
        runsInWindow: costRuns,
        runsWithCostRecords: costRunsWithRecords,
        complete: costRuns > 0 && costRunsWithRecords >= costRuns,
        windowLabel: "Recorded run cost created in selected interval",
      },
    },
    trend,
    channels: (Array.isArray(row?.channels) ? row!.channels : []).map((entry: any) => ({
      channelKind: entry.channelKind as ChannelKind,
      conversations: Number(entry.conversations ?? 0),
      messages: Number(entry.messages ?? 0),
      awaitingResponse: Number(entry.awaitingResponse ?? 0),
      unanswered: Number(entry.unanswered ?? 0),
    })),
    agents: (Array.isArray(row?.agents) ? row!.agents : []).map((entry: any) => ({
      agentId: String(entry.agentId),
      agentName: String(entry.agentName),
      conversations: Number(entry.conversations ?? 0),
      messages: Number(entry.messages ?? 0),
      awaitingResponse: Number(entry.awaitingResponse ?? 0),
      unanswered: Number(entry.unanswered ?? 0),
      failedDeliveries: Number(entry.failedDeliveries ?? 0),
    })),
    busyPeriods: {
      timezone: "UTC",
      byWeekday: Array.from({ length: 7 }, (_, weekday) => ({
        weekday,
        messages: byWeekdayMap.get(weekday) ?? 0,
      })),
      byHour: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        messages: byHourMap.get(hour) ?? 0,
      })),
    },
    attentionConversations: attention.conversations,
    coverage: {
      firstResponse: { samples: firstResponseSamples, unavailableReason: firstResponseUnavailable },
      cost: {
        complete: costRuns > 0 && costRunsWithRecords >= costRuns,
        note:
          costTotal === null
            ? "No recorded run cost was available for this interval."
            : costRunsWithRecords < costRuns
              ? "Recorded cost covers only runs with usage cost records; unknown provider costs are not counted as zero."
              : "Recorded cost covers runs with usage cost records in this interval.",
      },
      receipts:
        "Website replies are marked generated from committed transcripts; no read or delivery receipt is claimed. External delivery states use recorded channel delivery events.",
    },
  };
}

async function loadConversationForMutation(
  scope: ConversationScope,
  conversationId: string,
  client: {
    query: <T extends object>(text: string, values?: unknown[]) => Promise<{ rows: T[] }>;
  },
): Promise<Record<string, any>> {
  const result = await client.query<Record<string, any>>(
    `select cc.id, cc.tenant_id, cc.channel_id, cc.session_id, cc.external_peer_id,
            cc.status, cc.flagged, cc.flagged_at, cc.flagged_by,
            cc.reviewed_at, cc.reviewed_by,
            cc.reviewed_through_message_id, cc.reviewed_through_sequence,
            cc.archived_at, cc.archived_by,
            c.agent_id, c.kind as channel_kind, c.name as channel_name,
            a.name as agent_name
     from channel_conversations cc
     join agent_channels c on c.id = cc.channel_id and c.tenant_id = cc.tenant_id
     join agents a on a.id = c.agent_id and a.tenant_id = c.tenant_id
     join sessions s on s.session_id = cc.session_id and s.tenant_id = cc.tenant_id
     where cc.id = $1 and cc.tenant_id = $2
       and (
         (c.project_id = $3 and c.environment_id = $4)
         or ($5::boolean and c.project_id is null and c.environment_id is null)
       )
       and s.deleted_at is null
       and s.origin = 'channel'
     for update of cc`,
    [
      conversationId,
      scope.tenantId,
      scope.projectId,
      scope.environmentId,
      scope.legacyDefault,
    ],
  );
  const row = result.rows[0];
  if (!row) {
    throw channelError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.");
  }
  return row;
}

export async function updateConversationReview(
  db: Database,
  input: {
    scope: ConversationScope;
    conversationId: string;
    principalId: string;
    flagged?: boolean;
    reviewed?: boolean;
    evaluatedAt?: Date;
  },
): Promise<ConversationMutationResult> {
  if (input.flagged === undefined && input.reviewed === undefined) {
    throw channelError(
      400,
      "INVALID_REVIEW_PATCH",
      "Provide flagged and/or reviewed.",
      "flagged",
    );
  }
  const now = input.evaluatedAt ?? new Date();
  return db.tx(async (client) => {
    const row = await loadConversationForMutation(input.scope, input.conversationId, client);
    const nowP = now.toISOString();
    let flagged = Boolean(row.flagged);
    let flaggedAt = row.flagged_at ?? null;
    let flaggedBy = row.flagged_by ?? null;
    let reviewedAt = row.reviewed_at ?? null;
    let reviewedBy = row.reviewed_by ?? null;
    let reviewedThroughMessageId = row.reviewed_through_message_id ?? null;
    let reviewedThroughSequence =
      row.reviewed_through_sequence === null || row.reviewed_through_sequence === undefined
        ? null
        : Number(row.reviewed_through_sequence);
    if (input.flagged !== undefined) {
      flagged = input.flagged;
      if (input.flagged) {
        flaggedAt = flaggedAt ?? nowP;
        flaggedBy = input.principalId;
      } else {
        flaggedAt = null;
        flaggedBy = null;
      }
    }
    if (input.reviewed !== undefined) {
      if (input.reviewed) {
        const latest = await client.query<{
          sequence: string | number;
          message_id: string;
        }>(
          `select sequence, message_id
           from session_transcript
           where session_id = $1 and ui_visible = true and role = 'user'
           order by sequence desc
           limit 1`,
          [row.session_id],
        );
        reviewedAt = nowP;
        reviewedBy = input.principalId;
        reviewedThroughSequence = latest.rows[0] ? Number(latest.rows[0].sequence) : null;
        reviewedThroughMessageId = latest.rows[0]?.message_id ?? null;
      } else {
        reviewedAt = null;
        reviewedBy = null;
        reviewedThroughSequence = null;
        reviewedThroughMessageId = null;
      }
    }
    await client.query(
      `update channel_conversations
       set flagged = $3,
           flagged_at = $4::timestamptz,
           flagged_by = $5,
           reviewed_at = $6::timestamptz,
           reviewed_by = $7,
           reviewed_through_message_id = $8,
           reviewed_through_sequence = $9,
           updated_at = now()
       where id = $1 and tenant_id = $2`,
      [
        row.id,
        row.tenant_id,
        flagged,
        flaggedAt,
        flaggedBy,
        reviewedAt,
        reviewedBy,
        reviewedThroughMessageId,
        reviewedThroughSequence,
      ],
    );
    const latestCustomer = await client.query<{
      sequence: string | number;
      created_at: Date | string;
    }>(
      `select sequence, created_at from session_transcript
       where session_id = $1 and ui_visible = true and role = 'user'
       order by sequence desc limit 1`,
      [row.session_id],
    );
    const latestSequence = latestCustomer.rows[0] ? Number(latestCustomer.rows[0].sequence) : null;
    const latestCustomerAt = latestCustomer.rows[0]?.created_at ?? null;
    const fresh =
      reviewedAt !== null &&
      (latestSequence === null ||
        (reviewedThroughSequence !== null && reviewedThroughSequence >= latestSequence));
    const effectiveArchived =
      row.archived_at !== null &&
      !(
        latestCustomerAt !== null &&
        new Date(latestCustomerAt).getTime() > new Date(row.archived_at).getTime()
      );
    return {
      flagged,
      flaggedAt: isoOrNull(flaggedAt),
      flaggedBy,
      reviewed: fresh,
      reviewedAt: isoOrNull(reviewedAt),
      reviewedBy,
      reviewedThroughMessageId,
      reviewedThroughSequence,
      needsReview: latestSequence !== null && !fresh,
      archived: effectiveArchived,
      archivedAt: effectiveArchived ? isoOrNull(row.archived_at) : null,
      archivedBy: effectiveArchived ? row.archived_by ?? null : null,
    };
  });
}

export async function setConversationArchive(
  db: Database,
  input: {
    scope: ConversationScope;
    conversationId: string;
    principalId: string;
    archived: boolean;
    evaluatedAt?: Date;
  },
): Promise<ConversationMutationResult> {
  const now = input.evaluatedAt ?? new Date();
  return db.tx(async (client) => {
    const row = await loadConversationForMutation(input.scope, input.conversationId, client);
    const archivedAt = input.archived ? now.toISOString() : null;
    const archivedBy = input.archived ? input.principalId : null;
    await client.query(
      `update channel_conversations
       set archived_at = $3::timestamptz,
           archived_by = $4,
           updated_at = now()
       where id = $1 and tenant_id = $2`,
      [row.id, row.tenant_id, archivedAt, archivedBy],
    );
    const latest = await client.query<{
      sequence: string | number;
      message_id: string;
    }>(
      `select sequence, message_id from session_transcript
       where session_id = $1 and ui_visible = true and role = 'user'
       order by sequence desc limit 1`,
      [row.session_id],
    );
    const latestSequence = latest.rows[0] ? Number(latest.rows[0].sequence) : null;
    const reviewedThroughSequence =
      row.reviewed_through_sequence === null || row.reviewed_through_sequence === undefined
        ? null
        : Number(row.reviewed_through_sequence);
    const fresh =
      row.reviewed_at !== null &&
      (latestSequence === null ||
        (reviewedThroughSequence !== null && reviewedThroughSequence >= latestSequence));
    return {
      flagged: Boolean(row.flagged),
      flaggedAt: isoOrNull(row.flagged_at),
      flaggedBy: row.flagged_by ?? null,
      reviewed: fresh,
      reviewedAt: isoOrNull(row.reviewed_at),
      reviewedBy: row.reviewed_by ?? null,
      reviewedThroughMessageId: row.reviewed_through_message_id ?? null,
      reviewedThroughSequence,
      needsReview: latestSequence !== null && !fresh,
      archived: input.archived,
      archivedAt: isoOrNull(archivedAt),
      archivedBy,
    };
  });
}
