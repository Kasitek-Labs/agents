import type { Database } from "../../db/src/db.js";
import { redactSecrets } from "./security.js";

/**
 * Safe, browser-facing run activity (issue #145, Phase 1 server side).
 *
 * Chat, the inspect drawer and the Activity view need to answer "what is
 * happening, what finished, what is blocked, what went wrong" from a small
 * allowlisted projection — not from the raw run event stream. `GET
 * /v1/runs/:id/events` stays an admin/debug surface (it still excludes
 * `text.delta` and returns persisted rows), and `GET /v1/runs/:id/activity`
 * keeps its kind-oriented history shape for the SDK. This module owns the
 * shared rules for what an authorized Chat client may see:
 *
 * - only allowlisted event types are projected;
 * - tool arguments, tool results, model prompts and memory values are never
 *   copied, even when the persisted row already carries them;
 * - approval cards expose only safe review fields (`requestId`, `callId`,
 *   `toolName`, `canDecide`, `summary`, `expiresAt`) and never raw arguments;
 * - `provider.resolved` and `provider.served` expose only safe model/binding
 *   identifiers (`model`, `actualModel`, `requestedModel`, `connectionId`,
 *   `presetId`), never credentials, protocol details or raw secrets;
 * - `message.completed` exposes only public assistant content and tool-call
 *   boundaries (`content`, `turn`, `messageId`, `hasToolCalls`, `toolCallIds`),
 *   never raw tool arguments, reasoning parts or private `reasoning.delta`.
 *
 * Everything here is additive: older servers never emit `tool.started`, and
 * an older projection only falls back to `tool.requested` ("Requested").
 */

/**
 * Upper bound for one complete safe activity snapshot. The Activity view
 * loads the complete run history in one response so runs with more than
 * 1,000 events never lose later steps or the terminal outcome.
 */
export const RUN_ACTIVITY_MAX_EVENTS = 10_000;
/** Default page size for the legacy single-page helper. */
export const RUN_ACTIVITY_DEFAULT_EVENTS = 200;
const RUN_ACTIVITY_QUERY_BATCH = 500;
const RUN_ACTIVITY_MAX_SCAN = 100_000;

/** Event types exposed to authorized Chat clients with allowlisted fields. */
export const RUN_ACTIVITY_EVENT_TYPES = [
  "run.started",
  "run.waiting",
  "run.paused",
  "run.handoff",
  "run.completed",
  "run.failed",
  "run.cancelled",
  "run.delegated",
  "run.retried",
  "run.fallback",
  "approval.requested",
  "approval.decided",
  "approval.expired",
  "approval.escalated",
  "tool.requested",
  // Additive execution-start signal (runtime marks it after authorization,
  // approval and hooks, immediately before each real invocation). Older servers
  // never emit it; clients must treat an absent start as "Requested/Pending"
  // and must not invent a duration.
  "tool.started",
  "tool.completed",
  "tool.denied",
  "tool.timed_out",
  "tool.retried",
  "tool.truncated",
  "model.started",
  "model.completed",
  "model.failed",
  "provider.resolved",
  "provider.served",
  "context.retrieval",
  "context.retrieval_failed",
  "context.maintained",
  "context.compacted",
  "context.usage",
  "session.spawned",
  "session.status",
  "session.error",
  "session.closed",
  "session.handoff",
  "message.completed",
  "text.delta",
] as const;

export type RunActivityEventType = (typeof RUN_ACTIVITY_EVENT_TYPES)[number];

const EVENT_TYPE_SET: ReadonlySet<string> = new Set(RUN_ACTIVITY_EVENT_TYPES);

/** Event types that can contribute to a compact transcript summary. */
const SUMMARY_EVENT_TYPES = RUN_ACTIVITY_EVENT_TYPES.filter(
  (type) => type !== "text.delta",
);

export interface SafeRunActivityEvent {
  /** `run_events.id`; monotonic per database and safe as an SSE cursor. */
  id: string;
  type: string;
  data: Record<string, unknown>;
  created_at: string;
}

export interface PendingApprovalView {
  requestId: string;
  callId: string | null;
  toolName: string;
  /** Whether this viewer may decide right now (eligibility, not intent). */
  canDecide: boolean;
  /** Concise, server-rendered reason. Never raw arguments. */
  summary: string | null;
  /** ISO deadline when the server knows it, otherwise null. */
  expiresAt: string | null;
}

export interface RunActivitySummary {
  stepCount: number;
  durationMs: number;
  status: string;
  hasErrors: boolean;
}

export type ApprovalCannotDecideReason =
  | "not_run_owner"
  | "missing_approval_grant"
  | "escalation_role_required"
  | "already_signed_off"
  | "not_pending"
  | "expired"
  | "run_terminal";

export interface RunApprovalEligibility {
  viewer: {
    principalId: string;
    role: string;
    grants: readonly string[];
  };
  runPrincipalId: string;
  runStatus: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isoTimestamp(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
    return new Date(0).toISOString();
  }
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? new Date(0).toISOString() : parsed.toISOString();
}

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  return null;
}

function finiteInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value));
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
    return Math.max(0, Math.trunc(Number(value)));
  }
  return undefined;
}

function shortText(value: unknown, limit = 240): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = redactSecrets(value).replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length <= limit ? cleaned : `${cleaned.slice(0, limit - 1).trimEnd()}…`;
}

const APPROVAL_SCOPE_VALUES = new Set([
  "once",
  "session",
  "conversation",
  "agent",
  "connection",
  "tool",
  "target",
  "always",
]);
const TOOL_SOURCE_VALUES = new Set(["builtin", "mcp", "subagent", "custom", "http", "frontend"]);

function enumList(value: unknown, allowed: ReadonlySet<string>): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries = value
    .filter((entry): entry is string => typeof entry === "string" && allowed.has(entry))
    .map((entry) => (entry === "conversation" ? "session" : entry));
  return entries.length > 0 ? [...new Set(entries)] : undefined;
}

/** Per-event allowlist. Unknown or internal-only events are dropped. */
export function safeRunActivityData(type: string, raw: unknown): Record<string, unknown> | undefined {
  const data = isRecord(raw) ? raw : {};
  const toolName = typeof data.toolName === "string" ? data.toolName : undefined;
  const callId = typeof data.callId === "string" ? data.callId : undefined;
  const turn = finiteInteger(data.turn);
  switch (type) {
    case "message.completed": {
      if (typeof data.role === "string" && data.role !== "assistant") return undefined;
      if (typeof data.content !== "string") return undefined;
      const rawToolCalls = Array.isArray(data.toolCalls) ? data.toolCalls : [];
      const toolCallIds = rawToolCalls
        .filter(isRecord)
        .map((call) =>
          typeof call.callId === "string"
            ? call.callId
            : typeof call.id === "string"
              ? call.id
              : undefined,
        )
        .filter((id): id is string => Boolean(id));
      return {
        content: redactSecrets(data.content),
        ...(turn !== undefined ? { turn } : {}),
        ...(typeof data.messageId === "string" ? { messageId: data.messageId } : {}),
        hasToolCalls: rawToolCalls.length > 0,
        toolCallIds,
      };
    }
    case "text.delta": {
      if (typeof data.delta !== "string") return undefined;
      return {
        ...(typeof data.messageId === "string" ? { messageId: data.messageId } : {}),
        ...(turn !== undefined ? { turn } : {}),
        delta: data.delta,
      };
    }
    case "run.started": {
      return {
        ...(typeof data.agentId === "string" ? { agentId: data.agentId } : {}),
        ...(finiteInteger(data.timestampMs) !== undefined ? { timestampMs: finiteInteger(data.timestampMs) } : {}),
      };
    }
    case "run.waiting": {
      const pending = Array.isArray(data.pendingApprovals) ? data.pendingApprovals : [];
      return {
        approvalCount: pending.length,
        toolNames: [
          ...new Set(
            pending
              .filter(isRecord)
              .map((entry) => (typeof entry.toolName === "string" ? entry.toolName : null))
              .filter((entry): entry is string => Boolean(entry)),
          ),
        ].slice(0, 20),
      };
    }
    case "run.paused": {
      return typeof data.reason === "string" ? { reason: data.reason.slice(0, 40) } : {};
    }
    case "run.cancelled": {
      const reason = shortText(data.reason, 200);
      return reason ? { reason } : {};
    }
    case "run.failed": {
      return {
        ...(typeof data.code === "string" ? { code: data.code.slice(0, 80) } : {}),
        ...(shortText(data.message) ? { message: shortText(data.message) } : {}),
        ...(typeof data.retryable === "boolean" ? { retryable: data.retryable } : {}),
      };
    }
    case "run.completed": {
      const counters = isRecord(data.counters) ? data.counters : {};
      return {
        ...(typeof data.finishReason === "string" ? { finishReason: data.finishReason.slice(0, 40) } : {}),
        ...(finiteInteger(counters.turns) !== undefined ? { turns: finiteInteger(counters.turns) } : {}),
        ...(finiteInteger(counters.toolCalls) !== undefined
          ? { toolCalls: finiteInteger(counters.toolCalls) }
          : {}),
      };
    }
    case "run.handoff": {
      return {
        ...(typeof data.fromAgentId === "string" ? { fromAgentId: data.fromAgentId } : {}),
        ...(typeof data.toAgentId === "string" ? { toAgentId: data.toAgentId } : {}),
        ...(shortText(data.reason, 200) ? { reason: shortText(data.reason, 200) } : {}),
      };
    }
    case "run.delegated": {
      return {
        ...(typeof data.childRunId === "string" ? { childRunId: data.childRunId } : {}),
        ...(typeof data.childAgentId === "string" ? { childAgentId: data.childAgentId } : {}),
        ...(typeof data.parentRunId === "string" ? { parentRunId: data.parentRunId } : {}),
        ...(turn !== undefined ? { turn } : {}),
      };
    }
    case "run.retried": {
      return {
        ...(turn !== undefined ? { turn } : {}),
        ...(finiteInteger(data.attempt) !== undefined ? { attempt: finiteInteger(data.attempt) } : {}),
        ...(finiteInteger(data.delayMs) !== undefined ? { delayMs: finiteInteger(data.delayMs) } : {}),
        ...(shortText(data.reason, 200) ? { reason: shortText(data.reason, 200) } : {}),
      };
    }
    case "run.fallback": {
      return {
        ...(typeof data.fromModel === "string" ? { fromModel: data.fromModel.slice(0, 200) } : {}),
        ...(typeof data.toModel === "string" ? { toModel: data.toModel.slice(0, 200) } : {}),
        ...(shortText(data.reason, 200) ? { reason: shortText(data.reason, 200) } : {}),
      };
    }
    case "approval.requested": {
      const request = isRecord(data.request) ? data.request : {};
      const requestId =
        typeof request.requestId === "string"
          ? request.requestId
          : typeof request.opId === "string"
            ? request.opId
            : typeof data.requestId === "string"
              ? data.requestId
              : undefined;
      const requestTool = typeof request.toolName === "string" ? request.toolName : toolName;
      if (!requestId || !requestTool) return undefined;
      const requestCallId = typeof request.callId === "string" ? request.callId : callId;
      return {
        requestId,
        ...(requestCallId ? { callId: requestCallId } : {}),
        toolName: requestTool,
        ...(shortText(request.reason, 200) ? { summary: shortText(request.reason, 200) } : {}),
        ...(isoOrNull(request.expiresAtMs) ? { expiresAt: isoOrNull(request.expiresAtMs) } : {}),
        ...(typeof request.risk === "string" ? { risk: request.risk.slice(0, 40) } : {}),
        ...(typeof request.source === "string" && TOOL_SOURCE_VALUES.has(request.source)
          ? { source: request.source }
          : {}),
        ...(enumList(request.scopes, APPROVAL_SCOPE_VALUES)
          ? { scopes: enumList(request.scopes, APPROVAL_SCOPE_VALUES) }
          : {}),
        ...(turn !== undefined ? { turn } : {}),
      };
    }
    case "approval.decided": {
      if (typeof data.requestId !== "string") return undefined;
      return {
        requestId: data.requestId,
        ...(typeof data.approved === "boolean" ? { approved: data.approved } : {}),
        ...(typeof data.scope === "string" && APPROVAL_SCOPE_VALUES.has(data.scope)
          ? { scope: data.scope === "conversation" ? "session" : data.scope }
          : {}),
        ...(data.autoReviewed === true ? { autoReviewed: true } : {}),
        ...(shortText(data.reason, 200) ? { reason: shortText(data.reason, 200) } : {}),
      };
    }
    case "approval.expired": {
      if (typeof data.requestId !== "string") return undefined;
      return {
        requestId: data.requestId,
        ...(data.revoked === true ? { revoked: true } : {}),
      };
    }
    case "approval.escalated": {
      if (typeof data.requestId !== "string") return undefined;
      return {
        requestId: data.requestId,
        ...(typeof data.role === "string" ? { role: data.role.slice(0, 80) } : {}),
      };
    }
    case "tool.requested":
    case "tool.started": {
      if (!toolName || !callId) return undefined;
      const provenance = {
        ...(typeof data.toolSource === "string" && TOOL_SOURCE_VALUES.has(data.toolSource)
          ? { toolSource: data.toolSource }
          : {}),
        ...(typeof data.mcpServerName === "string" ? { mcpServerName: data.mcpServerName.slice(0, 120) } : {}),
        ...(typeof data.mcpToolName === "string" ? { mcpToolName: data.mcpToolName.slice(0, 120) } : {}),
        ...(turn !== undefined ? { turn } : {}),
      };
      if (type === "tool.requested") {
        return { callId, toolName, ...provenance };
      }
      // Confirmed execution start: carry the runtime attempt and the server
      // timestamp verbatim. Do not synthesize either one — an absent start must
      // stay "Requested".
      return {
        callId,
        toolName,
        ...provenance,
        ...(finiteInteger(data.attempt) !== undefined ? { attempt: finiteInteger(data.attempt) } : {}),
        ...(finiteInteger(data.timestampMs) !== undefined ? { timestampMs: finiteInteger(data.timestampMs) } : {}),
      };
    }
    case "tool.completed": {
      if (!toolName || !callId) return undefined;
      return {
        callId,
        toolName,
        isError: data.isError === true,
        ...(turn !== undefined ? { turn } : {}),
        ...(finiteInteger(data.latencyMs) !== undefined ? { latencyMs: finiteInteger(data.latencyMs) } : {}),
        ...(typeof data.toolSource === "string" && TOOL_SOURCE_VALUES.has(data.toolSource)
          ? { toolSource: data.toolSource }
          : {}),
      };
    }
    case "tool.denied":
    case "tool.timed_out": {
      if (!toolName || !callId) return undefined;
      const reasonValue =
        type === "tool.denied"
          ? (data.reason ?? data.message)
          : (data.reason ?? data.message);
      const reason = shortText(reasonValue, 200);
      return {
        callId,
        toolName,
        ...(reason ? { reason } : {}),
        ...(finiteInteger(data.timeoutMs) !== undefined ? { timeoutMs: finiteInteger(data.timeoutMs) } : {}),
        ...(finiteInteger(data.latencyMs) !== undefined ? { latencyMs: finiteInteger(data.latencyMs) } : {}),
        ...(turn !== undefined ? { turn } : {}),
      };
    }
    case "tool.retried": {
      if (!toolName || !callId) return undefined;
      return {
        callId,
        toolName,
        ...(finiteInteger(data.attempt) !== undefined ? { attempt: finiteInteger(data.attempt) } : {}),
        ...(finiteInteger(data.delayMs) !== undefined ? { delayMs: finiteInteger(data.delayMs) } : {}),
        ...(shortText(data.reason, 200) ? { reason: shortText(data.reason, 200) } : {}),
      };
    }
    case "tool.truncated": {
      if (!toolName || !callId) return undefined;
      return {
        callId,
        toolName,
        ...(finiteInteger(data.originalLength) !== undefined
          ? { originalLength: finiteInteger(data.originalLength) }
          : {}),
        ...(finiteInteger(data.previewLength) !== undefined
          ? { previewLength: finiteInteger(data.previewLength) }
          : {}),
      };
    }
    case "model.started": {
      if (typeof data.callId !== "string") return undefined;
      return {
        callId: data.callId,
        ...(turn !== undefined ? { turn } : {}),
        ...(typeof data.requestedModel === "string" ? { requestedModel: data.requestedModel.slice(0, 200) } : {}),
        ...(finiteInteger(data.attempt) !== undefined ? { attempt: finiteInteger(data.attempt) } : {}),
        ...(finiteInteger(data.timestampMs) !== undefined ? { timestampMs: finiteInteger(data.timestampMs) } : {}),
      };
    }
    case "model.completed": {
      if (typeof data.callId !== "string") return undefined;
      return {
        callId: data.callId,
        ...(turn !== undefined ? { turn } : {}),
        ...(typeof data.requestedModel === "string" ? { requestedModel: data.requestedModel.slice(0, 200) } : {}),
        ...(finiteInteger(data.latencyMs) !== undefined ? { latencyMs: finiteInteger(data.latencyMs) } : {}),
        ...(typeof data.finishReason === "string" ? { finishReason: data.finishReason.slice(0, 40) } : {}),
        ...(finiteInteger(data.retryCount) !== undefined ? { retryCount: finiteInteger(data.retryCount) } : {}),
        ...(finiteInteger(data.attempt) !== undefined ? { attempt: finiteInteger(data.attempt) } : {}),
        ...(finiteInteger(data.timestampMs) !== undefined ? { timestampMs: finiteInteger(data.timestampMs) } : {}),
      };
    }
    case "model.failed": {
      if (typeof data.callId !== "string") return undefined;
      return {
        callId: data.callId,
        ...(turn !== undefined ? { turn } : {}),
        ...(typeof data.requestedModel === "string" ? { requestedModel: data.requestedModel.slice(0, 200) } : {}),
        ...(typeof data.errorCode === "string" ? { errorCode: data.errorCode.slice(0, 80) } : {}),
        ...(typeof data.retryable === "boolean" ? { retryable: data.retryable } : {}),
        ...(finiteInteger(data.attempt) !== undefined ? { attempt: finiteInteger(data.attempt) } : {}),
        ...(finiteInteger(data.latencyMs) !== undefined ? { latencyMs: finiteInteger(data.latencyMs) } : {}),
      };
    }
    case "provider.resolved":
    case "provider.served": {
      const model = shortText(data.model, 200);
      const actualModel = shortText(data.actualModel, 200);
      const requestedModel = shortText(data.requestedModel, 200);
      const presetId = shortText(data.presetId, 80);
      const connectionId =
        data.connectionId === null
          ? null
          : typeof data.connectionId === "string" && data.connectionId.trim()
            ? data.connectionId.trim().slice(0, 200)
            : undefined;
      return {
        ...(model ? { model } : {}),
        ...(actualModel ? { actualModel } : {}),
        ...(requestedModel ? { requestedModel } : {}),
        ...(connectionId !== undefined ? { connectionId } : {}),
        ...(presetId ? { presetId } : {}),
      };
    }
    case "context.retrieval": {
      return {
        memoryCount: finiteInteger(data.memoryCount) ?? 0,
        knowledgeCount: finiteInteger(data.knowledgeCount) ?? 0,
        ...(finiteInteger(data.estimatedTokens) !== undefined
          ? { estimatedTokens: finiteInteger(data.estimatedTokens) }
          : {}),
        ...(turn !== undefined ? { turn } : {}),
      };
    }
    case "context.retrieval_failed": {
      return {
        ...(shortText(data.reason, 200) ? { reason: shortText(data.reason, 200) } : {}),
        required: data.required === true,
        ...(turn !== undefined ? { turn } : {}),
      };
    }
    case "context.maintained":
    case "context.compacted": {
      return {
        ...(finiteInteger(data.prunedToolOutputs) !== undefined
          ? { prunedToolOutputs: finiteInteger(data.prunedToolOutputs) }
          : {}),
        ...(finiteInteger(data.tokensBefore) !== undefined ? { tokensBefore: finiteInteger(data.tokensBefore) } : {}),
        ...(finiteInteger(data.tokensAfter) !== undefined ? { tokensAfter: finiteInteger(data.tokensAfter) } : {}),
        ...(typeof data.strategy === "string" ? { strategy: data.strategy.slice(0, 40) } : {}),
        ...(turn !== undefined ? { turn } : {}),
      };
    }
    case "context.usage": {
      return {
        ...(typeof data.usageRatio === "number" && Number.isFinite(data.usageRatio)
          ? { usageRatio: Math.max(0, Math.min(1, data.usageRatio)) }
          : {}),
        ...(finiteInteger(data.estimatedInputTokens) !== undefined
          ? { estimatedInputTokens: finiteInteger(data.estimatedInputTokens) }
          : {}),
        ...(finiteInteger(data.contextWindow) !== undefined
          ? { contextWindow: finiteInteger(data.contextWindow) }
          : {}),
      };
    }
    case "session.spawned": {
      return {
        ...(typeof data.rootSessionId === "string" ? { rootSessionId: data.rootSessionId } : {}),
        ...(typeof data.parentSessionId === "string" ? { parentSessionId: data.parentSessionId } : {}),
        ...(typeof data.sessionId === "string" ? { sessionId: data.sessionId } : {}),
        ...(typeof data.agentId === "string" ? { agentId: data.agentId } : {}),
        ...(typeof data.mode === "string" ? { mode: data.mode.slice(0, 40) } : {}),
        ...(finiteInteger(data.depth) !== undefined ? { depth: finiteInteger(data.depth) } : {}),
      };
    }
    case "session.status": {
      return {
        ...(typeof data.sessionId === "string" ? { sessionId: data.sessionId } : {}),
        ...(typeof data.status === "string" ? { status: data.status.slice(0, 40) } : {}),
      };
    }
    case "session.error": {
      return {
        ...(typeof data.sessionId === "string" ? { sessionId: data.sessionId } : {}),
        ...(shortText(data.message) ? { message: shortText(data.message) } : {}),
      };
    }
    case "session.closed": {
      return typeof data.sessionId === "string" ? { sessionId: data.sessionId } : {};
    }
    case "session.handoff": {
      return {
        ...(typeof data.handoffId === "string" ? { handoffId: data.handoffId } : {}),
        ...(typeof data.fromSessionId === "string" ? { fromSessionId: data.fromSessionId } : {}),
        ...(typeof data.toAgentId === "string" ? { toAgentId: data.toAgentId } : {}),
      };
    }
    default:
      return undefined;
  }
}

/**
 * Normalize a persisted run event into a safe activity event, or undefined
 * when the type is not on the allowlist (or has no safe payload).
 */
export function projectRunActivityEvent(row: {
  id: string | number;
  type: string;
  data: unknown;
  created_at: Date | string;
}): SafeRunActivityEvent | undefined {
  if (!EVENT_TYPE_SET.has(row.type)) return undefined;
  const data = safeRunActivityData(row.type, row.data);
  if (!data) return undefined;
  return {
    id: String(row.id),
    type: row.type,
    data,
    created_at: isoTimestamp(row.created_at),
  };
}

/**
 * Approval-card review fields. The caller decides eligibility; this function
 * only refuses to copy raw arguments, fingerprints or decision payloads.
 */
export function pendingApprovalView(
  raw: unknown,
  options: { canDecide: boolean; expiresAt?: Date | string | null } = { canDecide: false },
): PendingApprovalView | undefined {
  if (!isRecord(raw)) return undefined;
  const requestId =
    typeof raw.requestId === "string"
      ? raw.requestId
      : typeof raw.opId === "string"
        ? raw.opId
        : undefined;
  const toolName = typeof raw.toolName === "string" ? raw.toolName : undefined;
  if (!requestId || !toolName) return undefined;
  return {
    requestId,
    callId: typeof raw.callId === "string" ? raw.callId : null,
    toolName,
    canDecide: options.canDecide,
    summary: shortText(raw.reason, 240) ?? null,
    expiresAt: isoOrNull(options.expiresAt ?? raw.expiresAtMs ?? raw.expiresAt ?? null),
  };
}

/**
 * Shared approval eligibility rules (mirrors the decision route).
 *
 * - Only the run owner (or an admin) may decide for chat tool approvals.
 * - Escalated requests require the escalation role or `approvals:decide`.
 * - A terminal run, an expired request or a non-pending request is not
 *   decidable. A second-approver who already signed off cannot sign again.
 *
 * The decision route re-checks the request row under a lock; this predicate
 * only drives `canDecide` so the UI never offers an action the server refuses.
 */
export function approvalEligibility(input: {
  viewer: RunApprovalEligibility["viewer"];
  runPrincipalId: string;
  runStatus: string;
  status: "pending" | "approved" | "denied" | "expired" | "cancelled";
  escalated?: boolean;
  escalationRole?: string | null;
  expiresAt?: Date | null;
  alreadySignedOff?: boolean;
  now?: Date;
}): { canDecide: boolean; reason?: ApprovalCannotDecideReason } {
  const admin = input.viewer.role === "admin";
  if (input.status !== "pending") return { canDecide: false, reason: "not_pending" };
  if (input.expiresAt && input.expiresAt.getTime() <= (input.now ?? new Date()).getTime()) {
    return { canDecide: false, reason: "expired" };
  }
  if (["completed", "failed", "cancelled", "handoff"].includes(input.runStatus)) {
    return { canDecide: false, reason: "run_terminal" };
  }
  if (!admin && input.runPrincipalId !== input.viewer.principalId) {
    return { canDecide: false, reason: "not_run_owner" };
  }
  if (!admin) {
    const grants = input.viewer.grants;
    const canWriteDecision =
      grants.includes("*") ||
      grants.includes("sessions:*") ||
      grants.includes("sessions:write") ||
      grants.includes("approvals:decide");
    if (!canWriteDecision) {
      return { canDecide: false, reason: "missing_approval_grant" };
    }
  }
  if (input.alreadySignedOff) {
    return { canDecide: false, reason: "already_signed_off" };
  }
  if (input.escalated && input.escalationRole) {
    const grants = input.viewer.grants;
    const allowed =
      admin || grants.includes(input.escalationRole) || grants.includes("approvals:decide");
    if (!allowed) return { canDecide: false, reason: "escalation_role_required" };
  }
  return { canDecide: true };
}

/**
 * Compact per-run summary for the transcript batch (`activitySummary`).
 *
 * `stepCount` counts unique user-visible actions: tools by `callId`,
 * delegations by `childRunId` and retrieval actions. Routine `model.*` calls,
 * deltas, status snapshots, approvals (attached to their tool call) and
 * repeated attempts are not counted as separate steps.
 */
export function summarizeRunActivity(
  events: ReadonlyArray<{ type: string; data: Record<string, unknown> }>,
  run: { status: string; created_at?: Date | string | null; updated_at?: Date | string | null },
): RunActivitySummary {
  const tools = new Set<string>();
  const delegations = new Set<string>();
  let retrievals = 0;
  let hasErrors = false;
  for (const event of events) {
    const callId = typeof event.data.callId === "string" ? event.data.callId : undefined;
    switch (event.type) {
      case "tool.requested":
      case "tool.started":
      case "tool.completed":
      case "tool.denied":
      case "tool.timed_out":
      case "tool.retried":
      case "tool.truncated":
        if (callId) tools.add(callId);
        break;
      case "context.retrieval":
      case "context.retrieval_failed":
        retrievals += 1;
        break;
      case "run.delegated":
        if (typeof event.data.childRunId === "string") delegations.add(event.data.childRunId);
        break;
      default:
        break;
    }
    if (
      event.type === "run.failed" ||
      event.type === "tool.denied" ||
      event.type === "tool.timed_out" ||
      event.type === "model.failed" ||
      event.type === "context.retrieval_failed" ||
      event.type === "session.error" ||
      (event.type === "tool.completed" && event.data.isError === true)
    ) {
      hasErrors = true;
    }
  }
  const created = run.created_at ? new Date(run.created_at).getTime() : Number.NaN;
  const updated = run.updated_at ? new Date(run.updated_at).getTime() : Number.NaN;
  const durationMs =
    Number.isFinite(created) && Number.isFinite(updated) ? Math.max(0, updated - created) : 0;
  return {
    stepCount: tools.size + delegations.size + retrievals,
    durationMs,
    status: run.status,
    hasErrors,
  };
}

export interface RunActivityStoreOptions {
  runId: string;
  tenantId: string;
  run: {
    id: string;
    status: string;
    principal_id?: string | null;
    pending_approvals?: unknown;
    created_at?: Date | string | null;
    updated_at?: Date | string | null;
  };
}

function parseEventCursor(value: string | null | undefined): number {
  if (!value) return 0;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * The read model behind `GET /v1/runs/:id/activity?view=activity` and the
 * transcript batch. Authorization of the caller happens before this store is
 * used. Every path uses the same allowlisted projection.
 */
export class RunActivityStore {
  constructor(private readonly db: Database) {}

  private async cursorExists(
    tenantId: string,
    runId: string,
    after: number,
    eventTypes: readonly string[] = RUN_ACTIVITY_EVENT_TYPES,
  ): Promise<boolean> {
    if (after <= 0) return false;
    const row = await this.db.one<{ ok: number }>(
      `select 1 as ok from run_events
       where tenant_id = $1 and run_id = $2 and id = $3
         and type = any($4::text[])`,
      [tenantId, runId, after, [...eventTypes]],
    );
    return Boolean(row);
  }

  /**
   * Allowlisted events for one run, in order. A stale cursor (from another
   * run, ahead of head or for a filtered event) replays from the beginning
   * instead of silently skipping history. By default the full safe snapshot
   * (up to `RUN_ACTIVITY_MAX_EVENTS`) is returned so runs with more than 1,000
   * events never lose later steps or the terminal outcome. Pass
   * `includeDeltas: false` for historical expansion where streamed answer text
   * is already loaded from the transcript.
   */
  async events(
    input: RunActivityStoreOptions & { after?: string | null; limit?: number; includeDeltas?: boolean },
  ): Promise<SafeRunActivityEvent[]> {
    const maxEvents = Math.min(
      Math.max(Math.trunc(input.limit ?? RUN_ACTIVITY_MAX_EVENTS), 1),
      RUN_ACTIVITY_MAX_EVENTS,
    );
    const allowedTypes = input.includeDeltas === false ? SUMMARY_EVENT_TYPES : RUN_ACTIVITY_EVENT_TYPES;
    let cursor = parseEventCursor(input.after);
    if (cursor > 0 && !(await this.cursorExists(input.tenantId, input.runId, cursor, allowedTypes))) {
      cursor = 0;
    }
    const events: SafeRunActivityEvent[] = [];
    let scanned = 0;
    while (events.length < maxEvents && scanned < RUN_ACTIVITY_MAX_SCAN) {
      const rows = await this.db.query<{
        id: string;
        type: string;
        data: unknown;
        created_at: Date;
      }>(
        `select e.id, e.type, e.data, e.created_at
         from run_events e
         where e.tenant_id = $1 and e.run_id = $2 and e.id > $3
           and e.type = any($4::text[])
         order by e.id asc limit $5`,
        [
          input.tenantId,
          input.runId,
          cursor,
          [...allowedTypes],
          RUN_ACTIVITY_QUERY_BATCH,
        ],
      );
      if (rows.length === 0) break;
      const lastRawId = Number.parseInt(String(rows[rows.length - 1]!.id), 10);
      if (Number.isSafeInteger(lastRawId) && lastRawId > cursor) cursor = lastRawId;
      scanned += rows.length;
      for (const row of rows) {
        const projected = projectRunActivityEvent(row);
        if (projected) events.push(projected);
        if (events.length >= maxEvents) break;
      }
      if (rows.length < RUN_ACTIVITY_QUERY_BATCH) break;
    }
    return events;
  }

  /** Pending approval cards from the authoritative pending approval rows. */
  async pendingApprovals(
    input: RunActivityStoreOptions & {
      viewer: { principalId: string; role: string; grants: readonly string[] };
    },
  ): Promise<PendingApprovalView[]> {
    const raw = Array.isArray(input.run.pending_approvals) ? input.run.pending_approvals : [];
    if (raw.length === 0) return [];
    if (["completed", "failed", "cancelled", "handoff"].includes(input.run.status)) return [];
    const requestIds = raw
      .filter(isRecord)
      .map((entry) =>
        typeof entry.requestId === "string"
          ? entry.requestId
          : typeof entry.opId === "string"
            ? entry.opId
            : null,
      )
      .filter((entry): entry is string => Boolean(entry));
    if (requestIds.length === 0) return [];
    const rows = await this.db.query<{
      request_id: string;
      status: string;
      expires_at: Date | null;
      escalated: boolean;
      escalation_role: string | null;
      approvals_required: number;
      approvals_count: number;
      created_at: Date;
      viewer_signed: boolean;
    }>(
      `select ar.request_id, ar.status, ar.expires_at, ar.escalated,
              ar.escalation_role, ar.approvals_required, ar.approvals_count,
              ar.created_at,
              exists(
                select 1 from approval_signoffs s
                where s.tenant_id = ar.tenant_id
                  and s.request_id = ar.request_id
                  and s.principal_id = $4
              ) as viewer_signed
       from approval_requests ar
       where ar.tenant_id = $1 and ar.run_id = $2
         and ar.request_id = any($3::text[])`,
      [input.tenantId, input.runId, requestIds, input.viewer.principalId],
    );
    const byRequest = new Map(rows.map((row) => [row.request_id, row]));
    const now = new Date();
    const cards: PendingApprovalView[] = [];
    for (const entry of raw) {
      if (!isRecord(entry)) continue;
      const requestId =
        typeof entry.requestId === "string"
          ? entry.requestId
          : typeof entry.opId === "string"
            ? entry.opId
            : undefined;
      if (!requestId) continue;
      const row = byRequest.get(requestId);
      if (!row || row.status !== "pending") continue;
      if (row.expires_at && row.expires_at.getTime() <= now.getTime()) continue;
      const eligibility = approvalEligibility({
        viewer: input.viewer,
        runPrincipalId: String(input.run.principal_id ?? ""),
        runStatus: input.run.status,
        status: "pending",
        escalated: row.escalated,
        escalationRole: row.escalation_role,
        expiresAt: row.expires_at,
        alreadySignedOff: row.viewer_signed,
        now,
      });
      const card = pendingApprovalView(entry, {
        canDecide: eligibility.canDecide,
        expiresAt: row.expires_at,
      });
      if (!card) continue;
      cards.push(card);
    }
    return cards;
  }

  /**
   * Batch summaries for transcript assistant messages, in one aggregate
   * query for the whole page (no per-message event fetch).
   */
  async summaries(
    tenantId: string,
    runIds: readonly string[],
  ): Promise<Map<string, RunActivitySummary>> {
    const unique = [...new Set(runIds.filter((id): id is string => typeof id === "string" && id.length > 0))];
    const summaries = new Map<string, RunActivitySummary>();
    if (unique.length === 0) return summaries;
    const rows = await this.db.query<{
      id: string;
      status: string;
      created_at: Date;
      updated_at: Date;
      tool_count: number | string;
      model_count: number | string;
      delegation_count: number | string;
      retrieval_count: number | string;
      has_errors: boolean;
    }>(
      `select r.id, r.status, r.created_at, r.updated_at,
              coalesce(agg.tool_count, 0)::int as tool_count,
              coalesce(agg.model_count, 0)::int as model_count,
              coalesce(agg.delegation_count, 0)::int as delegation_count,
              coalesce(agg.retrieval_count, 0)::int as retrieval_count,
              coalesce(agg.has_errors, false) as has_errors
       from runs r
       left join (
         select e.run_id,
                count(distinct case
                  when e.type like 'tool.%' and e.data->>'callId' is not null
                  then 'tool:' || (e.data->>'callId')
                end) as tool_count,
                count(distinct case
                  when e.type like 'model.%' and e.data->>'callId' is not null
                  then 'model:' || (e.data->>'callId')
                end) as model_count,
                count(distinct case
                  when e.type = 'run.delegated' and e.data->>'childRunId' is not null
                  then 'child:' || (e.data->>'childRunId')
                end) as delegation_count,
                count(*) filter (
                  where e.type in ('context.retrieval', 'context.retrieval_failed')
                ) as retrieval_count,
                bool_or(
                  e.type in (
                    'run.failed', 'tool.denied', 'tool.timed_out',
                    'model.failed', 'context.retrieval_failed', 'session.error'
                  )
                  or (
                    e.type = 'tool.completed'
                    and lower(coalesce(e.data->>'isError', 'false')) = 'true'
                  )
                ) as has_errors
         from run_events e
         where e.tenant_id = $1 and e.run_id = any($2::text[])
           and e.type = any($3::text[])
         group by e.run_id
       ) agg on agg.run_id = r.id
       where r.tenant_id = $1 and r.id = any($2::text[])`,
      [tenantId, unique, [...SUMMARY_EVENT_TYPES]],
    );
    for (const row of rows) {
      const created = row.created_at ? new Date(row.created_at).getTime() : Number.NaN;
      const updated = row.updated_at ? new Date(row.updated_at).getTime() : Number.NaN;
      const durationMs =
        Number.isFinite(created) && Number.isFinite(updated) ? Math.max(0, updated - created) : 0;
      summaries.set(row.id, {
        stepCount:
          Number(row.tool_count ?? 0) +
          Number(row.delegation_count ?? 0) +
          Number(row.retrieval_count ?? 0),
        durationMs,
        status: row.status,
        hasErrors: row.has_errors === true,
      });
    }
    return summaries;
  }
}
