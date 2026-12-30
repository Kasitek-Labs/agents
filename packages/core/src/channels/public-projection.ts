import { CHANNEL_EXECUTION_PRINCIPAL_PREFIX } from "../chat.js";
import { redactSecrets } from "../security.js";
import { ChannelError } from "./contracts.js";
import type { ChannelQueryExecutor } from "./store.js";

/**
 * Public website conversation projection.
 *
 * This is the single safe read model shared by history, resume and public SSE
 * streaming. It never forwards a persisted `run_events` row or transcript
 * payload directly. Only the four visitor-visible event types below are
 * projected, with explicit field allowlists; every other type (including
 * future/unknown runtime events) is dropped fail-closed.
 */

export const PUBLIC_RUN_EVENT_TYPES = [
  "text.delta",
  "message.completed",
  "run.completed",
  "run.failed",
] as const;
export type PublicRunEventType = (typeof PUBLIC_RUN_EVENT_TYPES)[number];

export const PUBLIC_HISTORY_DEFAULT_LIMIT = 50;
export const PUBLIC_HISTORY_MAX_LIMIT = 100;
export const PUBLIC_EVENT_DEFAULT_LIMIT = 100;
export const PUBLIC_EVENT_MAX_LIMIT = 500;
export const PUBLIC_RUN_FAILED_MESSAGE = "The assistant could not complete this response.";

const PUBLIC_RUN_EVENT_TYPE_SET: ReadonlySet<string> = new Set(PUBLIC_RUN_EVENT_TYPES);
const RUN_FINISH_REASONS: ReadonlySet<string> = new Set([
  "stop",
  "budget",
  "max_tokens",
  "limit",
  "output_schema",
  "cancelled",
]);
const PUBLIC_ERROR_CODES = new Set([
  "PROVIDER_ERROR",
  "RUN_FAILED",
  "RUN_CANCELLED",
  "BUDGET_EXCEEDED",
  "RATE_LIMITED",
]);
const MAX_PUBLIC_DELTA_CHARS = 32 * 1024;

export interface PublicHistoryMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  sequence: number;
  createdAt: string;
  runId: string | null;
}

export interface PublicTranscriptRow {
  sequence: string | number;
  message_id: string;
  payload: unknown;
  created_at: Date | string;
  run_id?: string | null;
}

export interface PublicHistoryPage {
  messages: PublicHistoryMessage[];
  hasMore: boolean;
  /** Pass as `before` to fetch older messages; null when no older page remains. */
  nextCursor: string | null;
}

export interface PublicRunEventRow {
  id: string | number;
  run_id?: string | null;
  type: string;
  data: unknown;
  created_at: Date | string;
}

export interface PublicTextDeltaData {
  runId: string;
  delta: string;
  messageId?: string;
  turn?: number;
}

export interface PublicMessageCompletedData {
  runId: string;
  content: string;
  messageId?: string;
  turn?: number;
}

export interface PublicRunCompletedData {
  runId: string;
  finishReason?: string;
}

export interface PublicRunFailedData {
  runId: string;
  code?: string;
  message: string;
}

export type PublicRunEvent =
  | { id: string; type: "text.delta"; data: PublicTextDeltaData; createdAt: string }
  | { id: string; type: "message.completed"; data: PublicMessageCompletedData; createdAt: string }
  | { id: string; type: "run.completed"; data: PublicRunCompletedData; createdAt: string }
  | { id: string; type: "run.failed"; data: PublicRunFailedData; createdAt: string };

export interface PublicRunEventPage {
  events: PublicRunEvent[];
  hasMore: boolean;
  /** Cursor for the next poll/reconnect; null only before any event exists. */
  nextCursor: string | null;
  /** True when a supplied cursor did not belong to this session and replay reset to 0. */
  cursorReset: boolean;
}

export interface ListPublicHistoryInput {
  tenantId: string;
  sessionId: string;
  limit?: number;
  /** Sequence cursor for older messages (strictly `sequence < before`). */
  before?: string | number | null;
}

export interface ListPublicRunEventsInput {
  tenantId: string;
  sessionId: string;
  runId?: string | null;
  /** Event id cursor (strictly `id > after`); invalid/stale cursors reset to 0. */
  after?: string | number | null;
  limit?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validIso(value: unknown): string | undefined {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
  }
  return undefined;
}

function parseSequence(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
  }
  return undefined;
}

function finiteTurn(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? value : undefined;
}

function normalizeLimit(
  value: number | undefined,
  fallback: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw new ChannelError(400, "INVALID_PAGINATION_LIMIT", "limit must be a positive integer.", {
      fieldPath: "limit",
    });
  }
  return Math.min(value, maximum);
}

function requireScopeId(value: unknown, fieldPath: string): string {
  if (typeof value !== "string" || !value.trim() || value !== value.trim()) {
    throw new ChannelError(400, "INVALID_REQUEST", `${fieldPath} is required.`, { fieldPath });
  }
  return value;
}

function parseHistoryCursor(value: string | number): number {
  const parsed = parseSequence(value);
  if (parsed === undefined) {
    throw new ChannelError(400, "INVALID_CURSOR", "Cursor is invalid.", {
      fieldPath: "cursor",
    });
  }
  return parsed;
}

function parseEventCursor(value: string | number | null | undefined): number | undefined {
  if (value === null || value === undefined || value === "") return 0;
  return parseSequence(value);
}

/**
 * Project one transcript row to the visitor-visible message shape. Only plain
 * user text and final assistant text are exposed; tool/system/summary rows,
 * assistant tool-call turns, non-string payloads, metadata and parts are
 * dropped fail-closed.
 */
export function projectPublicTranscriptRow(
  row: PublicTranscriptRow,
): PublicHistoryMessage | undefined {
  if (!isRecord(row)) return undefined;
  if (!isRecord(row.payload)) return undefined;
  const payload = row.payload;
  const role = payload.role;
  if (role !== "user" && role !== "assistant") return undefined;
  if (typeof payload.content !== "string") return undefined;
  if (role === "assistant") {
    if (payload.toolCalls !== undefined) {
      if (!Array.isArray(payload.toolCalls) || payload.toolCalls.length > 0) return undefined;
    }
  }

  const sequence = parseSequence(row.sequence);
  if (sequence === undefined) return undefined;
  const createdAt = validIso(row.created_at);
  if (!createdAt) return undefined;

  const payloadId = nonEmptyString(payload.id);
  const rowMessageId = nonEmptyString(row.message_id);
  const id = payloadId ?? rowMessageId;
  if (!id) return undefined;

  const runId =
    typeof row.run_id === "string" && row.run_id.trim() ? row.run_id : null;
  return {
    id,
    role,
    content: redactSecrets(payload.content),
    sequence,
    createdAt,
    runId,
  };
}

/**
 * Project one persisted run event. Unknown or non-public event types and
 * malformed payloads return undefined. Tool arguments/results, reasoning,
 * traces, provider secrets, raw error messages and unknown fields are never
 * copied.
 */
export function projectPublicRunEvent(
  row: PublicRunEventRow,
): PublicRunEvent | undefined {
  if (!isRecord(row)) return undefined;
  if (typeof row.type !== "string" || !PUBLIC_RUN_EVENT_TYPE_SET.has(row.type)) {
    return undefined;
  }
  if (!isRecord(row.data)) return undefined;
  const id = nonEmptyString(String(row.id ?? ""));
  if (!id) return undefined;
  const createdAt = validIso(row.created_at);
  if (!createdAt) return undefined;

  const data = row.data;
  const rowRunId = nonEmptyString(row.run_id);
  const dataRunId = nonEmptyString(data.runId);
  const runId = rowRunId ?? dataRunId;
  if (!runId) return undefined;

  const turn = finiteTurn(data.turn);
  const messageId = nonEmptyString(data.messageId);

  switch (row.type) {
    case "text.delta": {
      if (typeof data.delta !== "string") return undefined;
      const delta =
        data.delta.length > MAX_PUBLIC_DELTA_CHARS
          ? data.delta.slice(0, MAX_PUBLIC_DELTA_CHARS)
          : data.delta;
      return {
        id,
        type: "text.delta",
        data: {
          runId,
          delta: redactSecrets(delta),
          ...(messageId ? { messageId } : {}),
          ...(turn !== undefined ? { turn } : {}),
        },
        createdAt,
      };
    }
    case "message.completed": {
      if (data.role !== "assistant") return undefined;
      if (typeof data.content !== "string") return undefined;
      if (data.toolCalls !== undefined) {
        if (!Array.isArray(data.toolCalls) || data.toolCalls.length > 0) return undefined;
      }
      return {
        id,
        type: "message.completed",
        data: {
          runId,
          content: redactSecrets(data.content),
          ...(messageId ? { messageId } : {}),
          ...(turn !== undefined ? { turn } : {}),
        },
        createdAt,
      };
    }
    case "run.completed": {
      const finishReason =
        typeof data.finishReason === "string" && RUN_FINISH_REASONS.has(data.finishReason)
          ? data.finishReason
          : undefined;
      return {
        id,
        type: "run.completed",
        data: {
          runId,
          ...(finishReason ? { finishReason } : {}),
        },
        createdAt,
      };
    }
    case "run.failed": {
      const rawCode = nonEmptyString(data.code);
      const code =
        rawCode && PUBLIC_ERROR_CODES.has(rawCode)
          ? redactSecrets(rawCode)
          : undefined;
      return {
        id,
        type: "run.failed",
        data: {
          runId,
          ...(code ? { code } : {}),
          message: PUBLIC_RUN_FAILED_MESSAGE,
        },
        createdAt,
      };
    }
    default:
      return undefined;
  }
}

/**
 * Page visitor-visible transcript history for one verified conversation
 * session. Returns messages oldest-to-newest within the page; `nextCursor`
 * pages backwards to older rows.
 */
export async function listPublicHistory(
  exec: ChannelQueryExecutor,
  input: ListPublicHistoryInput,
): Promise<PublicHistoryPage> {
  const tenantId = requireScopeId(input.tenantId, "tenantId");
  const sessionId = requireScopeId(input.sessionId, "sessionId");
  const limit = normalizeLimit(
    input.limit,
    PUBLIC_HISTORY_DEFAULT_LIMIT,
    PUBLIC_HISTORY_MAX_LIMIT,
  );
  const before =
    input.before === null || input.before === undefined
      ? null
      : parseHistoryCursor(input.before);

  const rows = await exec.query<PublicTranscriptRow>(
    `select t.sequence::text as sequence, t.message_id, t.payload, t.created_at, t.run_id
     from session_transcript t
     join sessions s
       on s.session_id = t.session_id and s.tenant_id = $1
     where t.session_id = $2
       and t.ui_visible = true
       and ($3::bigint is null or t.sequence < $3)
     order by t.sequence desc
     limit $4`,
    [tenantId, sessionId, before, limit + 1],
  );

  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const nextCursor =
    hasMore && pageRows.length > 0
      ? String(pageRows[pageRows.length - 1]!.sequence)
      : null;
  const messages = pageRows
    .slice()
    .reverse()
    .map(projectPublicTranscriptRow)
    .filter((message): message is PublicHistoryMessage => message !== undefined);

  return { messages, hasMore, nextCursor };
}

/**
 * Page projected public run events for one verified conversation session.
 * Cursors are durable `run_events.id` values. A stale/invalid/foreign cursor
 * resets to the beginning and sets `cursorReset` so the caller can resync
 * history instead of silently skipping events.
 */
export async function listPublicRunEvents(
  exec: ChannelQueryExecutor,
  input: ListPublicRunEventsInput,
): Promise<PublicRunEventPage> {
  const tenantId = requireScopeId(input.tenantId, "tenantId");
  const sessionId = requireScopeId(input.sessionId, "sessionId");
  const runId =
    input.runId === null || input.runId === undefined
      ? null
      : requireScopeId(input.runId, "runId");
  const limit = normalizeLimit(
    input.limit,
    PUBLIC_EVENT_DEFAULT_LIMIT,
    PUBLIC_EVENT_MAX_LIMIT,
  );
  let cursor = parseEventCursor(input.after);
  let cursorReset = false;
  if (cursor === undefined) {
    cursor = 0;
    cursorReset = true;
  }
  if (cursor > 0) {
    const existing = await exec.one<{ ok: number }>(
      `select 1 as ok
       from run_events e
       join sessions s
         on s.session_id = e.session_id and s.tenant_id = e.tenant_id
       where e.tenant_id = $1 and e.session_id = $2 and e.id = $3
         and ($4::text is null or e.run_id = $4)`,
      [tenantId, sessionId, cursor, runId],
    );
    if (!existing) {
      cursor = 0;
      cursorReset = true;
    }
  }

  const rows = await exec.query<PublicRunEventRow>(
    `select e.id::text as id, e.run_id, e.type, e.data, e.created_at
     from run_events e
     join sessions s
       on s.session_id = e.session_id and s.tenant_id = e.tenant_id
     where e.tenant_id = $1
       and e.session_id = $2
       and e.id > $3
       and e.type = any($4::text[])
       and ($5::text is null or e.run_id = $5)
       and (
         -- Channel completion is a public projection barrier: the audited
         -- run.completed event is written immediately, but visitors must not
         -- observe it until commitTranscript durably records both the final
         -- transcript messages and runs.committed_sequence in the same
         -- transaction. Non-channel runs keep their existing semantics.
         e.type <> 'run.completed'
         or not exists (
           select 1
           from runs r
           where r.id = e.run_id
             and r.tenant_id = e.tenant_id
             and r.principal_id like $7
             and r.committed_sequence is null
         )
       )
     order by e.id asc
     limit $6`,
    [
      tenantId,
      sessionId,
      cursor,
      [...PUBLIC_RUN_EVENT_TYPES],
      runId,
      limit + 1,
      `${CHANNEL_EXECUTION_PRINCIPAL_PREFIX}%`,
    ],
  );

  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const events = pageRows
    .map(projectPublicRunEvent)
    .filter((event): event is PublicRunEvent => event !== undefined);
  const lastId = pageRows.length > 0 ? String(pageRows[pageRows.length - 1]!.id) : undefined;
  const nextCursor =
    lastId ?? (cursor > 0 && !cursorReset ? String(cursor) : null);

  return { events, hasMore, nextCursor, cursorReset };
}
