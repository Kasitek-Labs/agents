import type { Database } from "../../../db/src/db.js";
import { redactSecrets } from "../security.js";

export const ATIF_V2_SCHEMA_VERSION = "ATIF-v2.0" as const;

export interface TrajectoryScope {
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  legacyDefault: boolean;
}

export interface AtifRunEventRow {
  id: string | number;
  type: string;
  data: unknown;
  created_at: Date | string;
}

export interface AtifRunInput {
  run: Record<string, unknown>;
  events: readonly AtifRunEventRow[];
  agentName?: string;
  agentVersion?: string | number;
  agentInstructions?: string;
  modelName?: string;
  modelProvider?: string;
  agentNames?: Record<string, string>;
  now?: Date;
}

export interface AtifV2Bundle {
  eventRecords: Array<Record<string, unknown>>;
  trajectoryRecords: Array<Record<string, unknown>>;
  eventsNdjson: string;
  trajectoriesNdjson: string;
}

const EXTRA_SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:sk|rk|pk)[-_][A-Za-z0-9_-]{8,}\b/g, "sk-[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, "ghp_[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "github_pat_[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "AKIA[REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
];

const SENSITIVE_KEY =
  /(?:^|[_-])(?:secret|token|password|passwd|credential|credentials|authorization|cookie|api_?key|apikey|private_?key|client_?secret|access_?key|signing_?secret|refresh_?token|access_?token|auth_?token|session_?token|x_?api_?key)(?:$|[_-])/i;

function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  return SENSITIVE_KEY.test(normalized);
}

export function redactTrajectoryString(value: string): string {
  let out = redactSecrets(value);
  for (const [pattern, replacement] of EXTRA_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function redactTrajectoryValue(value: unknown, depth = 0): unknown {
  if (depth > 40) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactTrajectoryString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((entry) => redactTrajectoryValue(entry, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key) ? "[REDACTED]" : redactTrajectoryValue(entry, depth + 1);
    }
    return out;
  }
  return String(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

function laterIso(current: string | undefined, candidate: string | undefined): string | undefined {
  if (!candidate) return current;
  if (!current) return candidate;
  return Date.parse(candidate) >= Date.parse(current) ? candidate : current;
}

function earlierIso(current: string | undefined, candidate: string | undefined): string | undefined {
  if (!candidate) return current;
  if (!current) return candidate;
  return Date.parse(candidate) <= Date.parse(current) ? candidate : current;
}

function textPart(text: string): Record<string, unknown> {
  return { type: "text", text };
}

function redactJsonObject(value: unknown): Record<string, unknown> {
  const redacted = redactTrajectoryValue(value);
  return redacted && typeof redacted === "object" && !Array.isArray(redacted)
    ? (redacted as Record<string, unknown>)
    : {};
}

function jsonOutputParts(value: unknown): Array<Record<string, unknown>> {
  const redacted = redactTrajectoryValue(value);
  if (typeof redacted === "string") return [textPart(redacted)];
  if (redacted && typeof redacted === "object" && !Array.isArray(redacted)) {
    return [{ type: "data", data: redacted as Record<string, unknown> }];
  }
  if (redacted === undefined || redacted === null) return [];
  return [textPart(JSON.stringify(redacted))];
}

function mergeNexusExtension(
  extensions: Record<string, Record<string, unknown>> | undefined,
  patch: Record<string, unknown>,
): Record<string, Record<string, unknown>> {
  const next = extensions ? structuredClone(extensions) : {};
  next["com.kasitek.nexus"] = {
    ...(next["com.kasitek.nexus"] ?? {}),
    ...patch,
  };
  return next;
}

function compact<T extends Record<string, unknown>>(value: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) out[key] = entry;
  }
  return out;
}

interface ActionState {
  action_id: string;
  event_ids: string[];
  type: "tool" | "policy" | "internal";
  name: string;
  arguments?: Record<string, unknown>;
  executor?: "client" | "environment" | "provider" | "external";
  errored?: boolean;
  error?: Record<string, unknown>;
  approval?: Record<string, unknown>;
  output?: Array<Record<string, unknown>>;
  canonical?: Record<string, unknown>;
  metrics?: Record<string, unknown>;
  start_time?: string;
  end_time?: string;
  extensions?: Record<string, Record<string, unknown>>;
}

interface StepState {
  step_id: number;
  event_ids: string[];
  source: "system" | "user" | "agent";
  agent_name?: string;
  start_time?: string;
  end_time?: string;
  model?: Record<string, unknown>;
  compaction?: Record<string, unknown>;
  content?: Array<Record<string, unknown>>;
  actions?: ActionState[];
  citations?: Array<Record<string, unknown>>;
  error?: Record<string, unknown>;
  stop_reason?: string;
  metrics?: Record<string, unknown>;
  extensions?: Record<string, Record<string, unknown>>;
}

interface ModelCallState {
  callId: string;
  provider: string;
  requestedModel: string;
  attempt: number;
  startedAt: string;
  completed?: Record<string, unknown>;
  failed?: Record<string, unknown>;
}

interface TurnState {
  turn: number;
  startTime?: string;
  messageId?: string;
  messageStartedEventId?: string;
  messageStartedAt?: string;
  stepEventId?: string;
  assistantContent?: string;
  reasoning: string[];
  toolCalls: Array<{ callId: string; name: string; arguments: Record<string, unknown> }>;
  modelCalls: ModelCallState[];
  usage?: Record<string, unknown>;
  context: Record<string, unknown>;
  actionByCallId: Map<string, string>;
  toolStartedAt: Map<string, string>;
  step?: StepState;
}

interface TrajectoryState {
  id: string;
  sessionId?: string;
  parentTrajectoryId?: string;
  parentReason?: string;
  parentEventId?: string;
  parentActionId?: string;
  agent?: Record<string, unknown>;
  status?: string;
  error?: Record<string, unknown>;
  startedAt?: string;
  endedAt?: string;
  events: Array<Record<string, unknown>>;
  rawExtensions: Array<Record<string, unknown>>;
  lifecycle: Array<Record<string, unknown>>;
  steps: StepState[];
  actionsById: Map<string, ActionState>;
  turns: Map<number, TurnState>;
  lastEventId?: string;
  createdAt: string;
  ordinal: number;
  extensions?: Record<string, Record<string, unknown>>;
}

function scopedActionId(turn: number, callId: string): string {
  return `${turn}:${callId}`;
}

function mapFinishReason(finishReason: unknown, hasToolCalls: boolean): string {
  if (finishReason === "tool_calls" || hasToolCalls) return "tools";
  if (finishReason === "length") return "max_tokens";
  if (finishReason === "error") return "errored";
  return "completed";
}

function mapCostSource(costSource: unknown): string | undefined {
  if (costSource === "provider") return "reported";
  if (costSource === "estimated") return "estimated";
  return undefined;
}

function normalizeUsageForMetrics(provider: string, requestedModel: string, usage: Record<string, unknown>) {
  const inputRaw = asNumber(usage.inputTokens);
  const outputRaw = asNumber(usage.outputTokens);
  const cached = asNumber(usage.cachedTokens);
  const reasoning = asNumber(usage.reasoningTokens);
  const anthropicLike = /anthropic|claude/i.test(`${provider} ${requestedModel}`);
  const input = inputRaw !== undefined
    ? anthropicLike && cached !== undefined
      ? inputRaw + cached
      : cached !== undefined
        ? Math.max(inputRaw, cached)
        : inputRaw
    : undefined;
  const output = outputRaw !== undefined
    ? reasoning !== undefined
      ? Math.max(outputRaw, reasoning)
      : outputRaw
    : undefined;
  const metrics: Record<string, unknown> = {};
  if (input !== undefined) metrics.input_tokens = input;
  if (output !== undefined) metrics.output_tokens = output;
  if (cached !== undefined && input !== undefined) metrics.cache_read_tokens = cached;
  if (reasoning !== undefined && output !== undefined) metrics.reasoning_tokens = reasoning;
  return metrics;
}

function computeStepMetrics(turn: TurnState): Record<string, unknown> | undefined {
  const completedCall = [...turn.modelCalls].reverse().find((call) => call.completed);
  const metrics: Record<string, unknown> = {};
  if (completedCall?.completed) {
    const completed = completedCall.completed;
    const usage = asRecord(completed.usage);
    Object.assign(
      metrics,
      normalizeUsageForMetrics(completedCall.provider, completedCall.requestedModel, usage),
    );
    const costUsd = asNumber(completed.costUsd);
    const costSource = mapCostSource(completed.costSource);
    if (costUsd !== undefined && costUsd >= 0) metrics.cost_usd = costUsd;
    if (costSource && costUsd !== undefined) metrics.cost_source = costSource;
  } else if (turn.usage) {
    const usage = turn.usage;
    const provider = turn.modelCalls[0]?.provider ?? "";
    const requestedModel = turn.modelCalls[0]?.requestedModel ?? "";
    Object.assign(
      metrics,
      normalizeUsageForMetrics(provider, requestedModel, {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedTokens: usage.cachedInputTokens,
        reasoningTokens: usage.reasoningTokens,
      }),
    );
    const costUsd = asNumber(usage.costUsd);
    if (costUsd !== undefined && costUsd >= 0) {
      metrics.cost_usd = costUsd;
      metrics.cost_source = "reported";
    }
  }
  let durationMs = 0;
  let sawDuration = false;
  for (const call of turn.modelCalls) {
    const latency =
      asNumber(call.completed?.latencyMs) ?? asNumber(call.failed?.latencyMs);
    if (latency !== undefined) {
      durationMs += latency;
      sawDuration = true;
    }
  }
  if (sawDuration) metrics.duration_ms = durationMs;
  const completedRetry = asNumber(completedCall?.completed?.retryCount) ?? 0;
  const failedCount = turn.modelCalls.filter((call) => call.failed).length;
  const retryCount = Math.max(completedRetry, failedCount);
  if (retryCount > 0 || turn.modelCalls.length > 0) metrics.retry_count = retryCount;
  if (turn.messageId) metrics.response_id = turn.messageId;
  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

function modelCallsExtension(turn: TurnState): Array<Record<string, unknown>> {
  return turn.modelCalls.map((call) =>
    compact({
      callId: call.callId,
      provider: call.provider,
      requestedModel: call.requestedModel,
      attempt: call.attempt,
      startedAt: call.startedAt,
      ...(call.completed
        ? {
            servedModel: call.completed.servedModel,
            finishReason: call.completed.finishReason,
            latencyMs: call.completed.latencyMs,
            usage: redactTrajectoryValue(call.completed.usage),
            costUsd: call.completed.costUsd,
            costSource: call.completed.costSource,
            retryCount: call.completed.retryCount,
            completedAt: call.completed.timestampMs,
          }
        : {}),
      ...(call.failed
        ? {
            errorCode: call.failed.errorCode,
            retryable: call.failed.retryable,
            latencyMs: call.failed.latencyMs,
            failedAt: call.failed.timestampMs,
          }
        : {}),
    }),
  );
}

function actionDeclaration(action: ActionState): Record<string, unknown> {
  return compact({
    action_id: action.action_id,
    type: action.type,
    name: action.name,
    ...(action.arguments ? { arguments: action.arguments } : {}),
    ...(action.executor ? { executor: action.executor } : {}),
  });
}

function actionEventPayload(action: ActionState): Record<string, unknown> {
  return compact({
    action_id: action.action_id,
    type: action.type,
    ...(action.name ? { name: action.name } : {}),
    ...(action.arguments ? { arguments: action.arguments } : {}),
    ...(action.executor ? { executor: action.executor } : {}),
    ...(action.start_time ? { start_time: action.start_time } : {}),
    ...(action.end_time ? { end_time: action.end_time } : {}),
    ...(action.output ? { output: action.output } : {}),
    ...(action.errored !== undefined ? { errored: action.errored } : {}),
    ...(action.error ? { error: action.error } : {}),
    ...(action.approval ? { approval: action.approval } : {}),
    ...(action.canonical ? { canonical: action.canonical } : {}),
    ...(action.metrics ? { metrics: action.metrics } : {}),
    ...(action.extensions ? { extensions: action.extensions } : {}),
  });
}

function stepEventPayload(step: StepState): Record<string, unknown> {
  return compact({
    ...(step.agent_name ? { agent_name: step.agent_name } : {}),
    source: step.source,
    ...(step.start_time ? { start_time: step.start_time } : {}),
    ...(step.end_time ? { end_time: step.end_time } : {}),
    ...(step.model ? { model: step.model } : {}),
    ...(step.compaction ? { compaction: step.compaction } : {}),
    ...(step.content ? { content: step.content } : {}),
    ...(step.actions
      ? { actions: step.actions.map((action) => actionDeclaration(action)) }
      : {}),
    ...(step.citations ? { citations: step.citations } : {}),
    ...(step.error ? { error: step.error } : {}),
    ...(step.stop_reason ? { stop_reason: step.stop_reason } : {}),
    ...(step.metrics ? { metrics: step.metrics } : {}),
    ...(step.extensions ? { extensions: step.extensions } : {}),
  });
}

function consolidatedAction(action: ActionState): Record<string, unknown> {
  return compact({
    action_id: action.action_id,
    event_ids: [...action.event_ids],
    type: action.type,
    name: action.name,
    ...(action.arguments ? { arguments: action.arguments } : {}),
    ...(action.executor ? { executor: action.executor } : {}),
    ...(action.start_time ? { start_time: action.start_time } : {}),
    ...(action.end_time ? { end_time: action.end_time } : {}),
    ...(action.output ? { output: action.output } : {}),
    ...(action.errored !== undefined ? { errored: action.errored } : {}),
    ...(action.error ? { error: action.error } : {}),
    ...(action.approval ? { approval: action.approval } : {}),
    ...(action.canonical ? { canonical: action.canonical } : {}),
    ...(action.metrics ? { metrics: action.metrics } : {}),
    ...(action.extensions ? { extensions: action.extensions } : {}),
  });
}

function stepRollup(steps: readonly StepState[]): {
  metrics: Record<string, unknown>;
  inputTotal: number | undefined;
  outputTotal: number | undefined;
  cacheTotal: number | undefined;
  reasoningTotal: number | undefined;
  costTotal: number | undefined;
  costSource: string | undefined;
  llmCalls: number;
} {
  let inputTotal = 0;
  let outputTotal = 0;
  let cacheTotal = 0;
  let reasoningTotal = 0;
  let sawInput = false;
  let sawOutput = false;
  let sawCache = false;
  let sawReasoning = false;
  let llmCalls = 0;
  let costSum = 0;
  let costAll = true;
  let costSawAny = false;
  const costSources = new Set<string>();
  for (const step of steps) {
    const metrics = step.metrics ?? {};
    if (asNumber(metrics.input_tokens) !== undefined) {
      inputTotal += metrics.input_tokens as number;
      sawInput = true;
    }
    if (asNumber(metrics.output_tokens) !== undefined) {
      outputTotal += metrics.output_tokens as number;
      sawOutput = true;
    }
    if (asNumber(metrics.cache_read_tokens) !== undefined) {
      cacheTotal += metrics.cache_read_tokens as number;
      sawCache = true;
    }
    if (asNumber(metrics.reasoning_tokens) !== undefined) {
      reasoningTotal += metrics.reasoning_tokens as number;
      sawReasoning = true;
    }
    const explicitCalls = asNumber(
      asRecord(step.extensions?.["com.harborframework.v1"]).llm_call_count,
    );
    if (explicitCalls !== undefined) {
      llmCalls += explicitCalls;
    } else if (step.source === "agent") {
      const hasNonActionContent = (step.content ?? []).some((part) => part.type !== "action");
      if (step.metrics || hasNonActionContent || step.stop_reason) llmCalls += 1;
    }
    const isLlmStep = step.source === "agent" && Boolean(step.metrics || step.stop_reason || step.content);
    if (isLlmStep) {
      const stepCost = asNumber(metrics.cost_usd);
      if (stepCost === undefined) {
        costAll = false;
      } else {
        costSum += stepCost;
        costSawAny = true;
        if (typeof metrics.cost_source === "string") costSources.add(metrics.cost_source);
      }
    }
    for (const action of step.actions ?? []) {
      const actionCost = asNumber(action.metrics?.cost_usd);
      if (action.metrics) {
        if (actionCost === undefined) {
          costAll = false;
        } else {
          costSum += actionCost;
          costSawAny = true;
          if (typeof action.metrics.cost_source === "string") {
            costSources.add(action.metrics.cost_source);
          }
        }
      }
    }
  }
  const metrics: Record<string, unknown> = {
    total_steps: steps.length,
    total_llm_calls: llmCalls,
  };
  if (sawInput) metrics.total_input_tokens = inputTotal;
  if (sawOutput) metrics.total_output_tokens = outputTotal;
  if (sawCache && sawInput) metrics.total_cache_read_tokens = cacheTotal;
  if (sawReasoning && sawOutput) metrics.total_reasoning_tokens = reasoningTotal;
  let costTotal: number | undefined;
  let costSource: string | undefined;
  if (costAll && costSawAny) {
    costTotal = costSum;
    metrics.total_cost_usd = costSum;
    if (costSources.size === 1) {
      costSource = [...costSources][0];
      metrics.cost_source = costSource;
    }
  }
  return {
    metrics,
    inputTotal: sawInput ? inputTotal : undefined,
    outputTotal: sawOutput ? outputTotal : undefined,
    cacheTotal: sawCache ? cacheTotal : undefined,
    reasoningTotal: sawReasoning ? reasoningTotal : undefined,
    costTotal,
    costSource,
    llmCalls,
  };
}

function finalizeStep(step: StepState): Record<string, unknown> {
  return compact({
    step_id: step.step_id,
    event_ids: [...step.event_ids],
    source: step.source,
    ...(step.agent_name ? { agent_name: step.agent_name } : {}),
    ...(step.start_time ? { start_time: step.start_time } : {}),
    ...(step.end_time ? { end_time: step.end_time } : {}),
    ...(step.model ? { model: step.model } : {}),
    ...(step.compaction ? { compaction: step.compaction } : {}),
    ...(step.content ? { content: step.content } : {}),
    ...(step.actions && step.actions.length > 0
      ? { actions: step.actions.map((action) => consolidatedAction(action)) }
      : {}),
    ...(step.citations ? { citations: step.citations } : {}),
    ...(step.error ? { error: step.error } : {}),
    ...(step.stop_reason ? { stop_reason: step.stop_reason } : {}),
    ...(step.metrics ? { metrics: step.metrics } : {}),
    ...(step.extensions ? { extensions: step.extensions } : {}),
  });
}

export function renderAtifNdjson(records: readonly Record<string, unknown>[]): string {
  return records.map((record) => JSON.stringify(record)).join("\n") + (records.length > 0 ? "\n" : "");
}

export function buildAtifV2FromRun(input: AtifRunInput): AtifV2Bundle {
  const run = asRecord(input.run);
  const runId = String(run.id ?? "run");
  const sessionId = asString(run.session_id);
  const now = (input.now ?? new Date()).toISOString();
  const events: Array<Record<string, unknown>> = [];
  const trajectories: TrajectoryState[] = [];
  const trajectoryByRunId = new Map<string, TrajectoryState>();
  const approvalActionById = new Map<string, { trajectoryId: string; turn: number; actionId: string }>();
  const openToolsByRun = new Map<string, Map<string, { turn: number; actionId: string; arguments: Record<string, unknown> }>>();
  let ordinal = 0;

  const createTrajectory = (opts: {
    runId: string;
    parentTrajectoryId?: string;
    parentReason?: string;
    parentEventId?: string;
    parentActionId?: string;
    agent?: Record<string, unknown>;
    sessionId?: string;
    startedAt: string;
  }): TrajectoryState => {
    const existing = trajectoryByRunId.get(opts.runId);
    if (existing) return existing;
    const state: TrajectoryState = {
      id: opts.runId,
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.parentTrajectoryId ? { parentTrajectoryId: opts.parentTrajectoryId } : {}),
      ...(opts.parentReason ? { parentReason: opts.parentReason } : {}),
      ...(opts.parentEventId ? { parentEventId: opts.parentEventId } : {}),
      ...(opts.parentActionId ? { parentActionId: opts.parentActionId } : {}),
      ...(opts.agent ? { agent: opts.agent } : {}),
      startedAt: opts.startedAt,
      events: [],
      rawExtensions: [],
      lifecycle: [],
      steps: [],
      actionsById: new Map(),
      turns: new Map(),
      createdAt: opts.startedAt,
      ordinal: ordinal++,
    };
    trajectories.push(state);
    trajectoryByRunId.set(opts.runId, state);
    return state;
  };

  const rootAgent: Record<string, unknown> = {
    name: input.agentName?.trim() || String(run.agent_id ?? "agent"),
    ...(input.agentVersion !== undefined ? { version: String(input.agentVersion) } : {}),
    ...(input.modelName || input.modelProvider
      ? {
          model: compact({
            ...(input.modelName ? { name: input.modelName } : {}),
            ...(input.modelProvider ? { provider: input.modelProvider } : {}),
          }),
        }
      : {}),
    ...(input.agentInstructions ? { system_instructions: redactTrajectoryString(input.agentInstructions) } : {}),
  };
  const root = createTrajectory({
    runId,
    ...(sessionId ? { sessionId } : {}),
    agent: rootAgent,
    startedAt: iso(run.created_at),
  });

  const pushEventRecord = (
    trajectory: TrajectoryState,
    eventId: string,
    timestamp: string,
    eventBody: Record<string, unknown>,
  ) => {
    const event: Record<string, unknown> = {
      event_id: eventId,
      timestamp,
      ...eventBody,
    };
    const record: Record<string, unknown> = {
      type: "event",
      ...(trajectory.sessionId ? { session_id: trajectory.sessionId } : {}),
      trajectory_id: trajectory.id,
      event: structuredClone(event),
    };
    trajectory.events.push(record);
    events.push(record);
    trajectory.lastEventId = eventId;
  };

  const applyTrajectoryPatch = (
    trajectory: TrajectoryState,
    patch: Record<string, unknown>,
  ): void => {
    if (patch.parent_trajectory_id) trajectory.parentTrajectoryId = String(patch.parent_trajectory_id);
    if (patch.parent_reason) trajectory.parentReason = String(patch.parent_reason);
    if (patch.parent_event_id) trajectory.parentEventId = String(patch.parent_event_id);
    if (patch.parent_action_id) trajectory.parentActionId = String(patch.parent_action_id);
    if (patch.status) trajectory.status = String(patch.status);
    if (patch.error) trajectory.error = asRecord(patch.error);
    if (patch.agent) {
      const agentPatch = asRecord(patch.agent);
      trajectory.agent = {
        ...(trajectory.agent ?? {}),
        ...agentPatch,
        ...(agentPatch.model
          ? { model: { ...asRecord(trajectory.agent?.model), ...asRecord(agentPatch.model) } }
          : {}),
      };
    }
    if (patch.extensions) {
      const incoming = asRecord(patch.extensions);
      const merged: Record<string, Record<string, unknown>> = { ...(trajectory.extensions ?? {}) };
      for (const [namespace, data] of Object.entries(incoming)) {
        merged[namespace] = { ...(merged[namespace] ?? {}), ...asRecord(data) };
      }
      trajectory.extensions = merged;
    }
  };

  const emitTrajectoryPatch = (
    trajectory: TrajectoryState,
    eventId: string,
    timestamp: string,
    patch: Record<string, unknown>,
  ) => {
    const safePatch = redactTrajectoryValue(patch) as Record<string, unknown>;
    pushEventRecord(trajectory, eventId, timestamp, { trajectory: safePatch });
    applyTrajectoryPatch(trajectory, safePatch);
  };

  const getTurn = (trajectory: TrajectoryState, turn: number, timestamp?: string): TurnState => {
    let state = trajectory.turns.get(turn);
    if (!state) {
      state = {
        turn,
        ...(timestamp ? { startTime: timestamp } : {}),
        reasoning: [],
        toolCalls: [],
        modelCalls: [],
        context: {},
        actionByCallId: new Map(),
        toolStartedAt: new Map(),
      };
      trajectory.turns.set(turn, state);
    } else if (timestamp) {
      state.startTime = earlierIso(state.startTime, timestamp);
    }
    return state;
  };

  const ensureTrajectoryForRun = (
    eventRunId: string,
    timestamp: string,
    agentId?: string,
  ): TrajectoryState => {
    const found = trajectoryByRunId.get(eventRunId);
    if (found) return found;
    // Events for an unknown child runtime (for example a session task) attach
    // to the root as a delegated sub-agent trajectory.
    const child = createTrajectory({
      runId: eventRunId,
      parentTrajectoryId: root.id,
      parentReason: "subagent",
      ...(root.lastEventId ? { parentEventId: root.lastEventId } : {}),
      ...(sessionId ? { sessionId } : {}),
      agent: { name: agentId || input.agentNames?.[eventRunId] || eventRunId },
      startedAt: timestamp,
    });
    emitTrajectoryPatch(child, `ev-child-${eventRunId}`, timestamp, {
      parent_trajectory_id: root.id,
      parent_reason: "subagent",
      ...(root.lastEventId ? { parent_event_id: root.lastEventId } : {}),
      agent: { name: agentId || input.agentNames?.[eventRunId] || eventRunId },
      status: "running",
    });
    return child;
  };

  const addUserStep = (
    trajectory: TrajectoryState,
    eventId: string,
    timestamp: string,
    text: string,
    source: "user" | "system" = "user",
  ) => {
    const content = [{ type: "text", text: redactTrajectoryString(text) }];
    const step: StepState = {
      step_id: trajectory.steps.length + 1,
      event_ids: [eventId],
      source,
      start_time: timestamp,
      end_time: timestamp,
      content,
    };
    trajectory.steps.push(step);
    pushEventRecord(trajectory, eventId, timestamp, {
      step: { source, content, start_time: timestamp, end_time: timestamp },
    });
  };

  const emitActionUpdate = (
    trajectory: TrajectoryState,
    eventId: string,
    timestamp: string,
    action: ActionState,
    patch: {
      name?: string;
      arguments?: Record<string, unknown>;
      executor?: ActionState["executor"];
      start_time?: string;
      end_time?: string;
      output?: Array<Record<string, unknown>>;
      errored?: boolean;
      error?: Record<string, unknown>;
      approval?: Record<string, unknown>;
      canonical?: Record<string, unknown>;
      metrics?: Record<string, unknown>;
      extensions?: Record<string, Record<string, unknown>>;
    },
  ) => {
    const safePatch = redactTrajectoryValue(patch) as typeof patch;
    action.event_ids.push(eventId);
    if (safePatch.name) action.name = safePatch.name;
    if (safePatch.arguments) action.arguments = safePatch.arguments;
    if (safePatch.executor) action.executor = safePatch.executor;
    if (safePatch.start_time) action.start_time = earlierIso(action.start_time, safePatch.start_time);
    if (safePatch.end_time) action.end_time = laterIso(action.end_time, safePatch.end_time);
    if (safePatch.output) {
      action.output = [...(action.output ?? []), ...safePatch.output];
    }
    if (safePatch.errored !== undefined) action.errored = action.errored === true || safePatch.errored;
    if (safePatch.error) {
      action.error = safePatch.error;
      action.errored = true;
    }
    if (safePatch.approval) action.approval = safePatch.approval;
    if (safePatch.canonical) action.canonical = safePatch.canonical;
    if (safePatch.metrics) action.metrics = { ...(action.metrics ?? {}), ...safePatch.metrics };
    if (safePatch.extensions) {
      const merged: Record<string, Record<string, unknown>> = { ...(action.extensions ?? {}) };
      for (const [namespace, data] of Object.entries(safePatch.extensions)) {
        merged[namespace] = { ...(merged[namespace] ?? {}), ...asRecord(data) };
      }
      action.extensions = merged;
    }
    const ownerStep = trajectory.steps.find((step) => step.actions?.includes(action));
    if (ownerStep && (safePatch.end_time || safePatch.output)) {
      ownerStep.end_time = laterIso(ownerStep.end_time, action.end_time ?? safePatch.end_time ?? timestamp);
    }
    const payload = actionEventPayload(action);
    pushEventRecord(trajectory, eventId, timestamp, { action: payload });
  };

  const ensureAction = (
    trajectory: TrajectoryState,
    turnNumber: number,
    callId: string,
    toolName: string,
    timestamp: string,
  ): ActionState => {
    const actionId = scopedActionId(turnNumber, callId);
    const existing = trajectory.actionsById.get(actionId);
    if (existing) return existing;
    const turn = getTurn(trajectory, turnNumber, timestamp);
    const action: ActionState = {
      action_id: actionId,
      event_ids: [],
      type: "tool",
      name: toolName || "tool",
    };
    turn.actionByCallId.set(callId, actionId);
    turn.toolStartedAt.set(callId, timestamp);
    trajectory.actionsById.set(actionId, action);
    const step = turn.step ?? [...trajectory.steps].reverse().find((entry) => entry.source === "agent");
    if (step) {
      step.actions = [...(step.actions ?? []), action];
      step.content = [...(step.content ?? []), { type: "action", action_id: actionId }];
    }
    return action;
  };

  // Root trajectory initialization and initial prompt/messages.
  const createdAt = iso(run.created_at);
  emitTrajectoryPatch(root, "ev-root-init", createdAt, {
    agent: rootAgent,
    status: "running",
  });
  const runInput = asRecord(run.input);
  const inputPrompt = typeof runInput.prompt === "string" ? runInput.prompt : undefined;
  const inputMessages = Array.isArray(runInput.messages) ? runInput.messages : [];
  let userIndex = 0;
  const nextUserEventId = (): string => {
    const id = `ev-user-${userIndex}`;
    userIndex += 1;
    return id;
  };
  for (const rawMessage of inputMessages) {
    const message = asRecord(rawMessage);
    const role = message.role;
    const content = message.content;
    if (typeof content !== "string" || !content.trim()) continue;
    if (role === "user") {
      addUserStep(root, nextUserEventId(), createdAt, content, "user");
    } else if (role === "system") {
      addUserStep(root, nextUserEventId(), createdAt, content, "system");
    }
  }
  if (inputPrompt && inputPrompt.trim()) {
    addUserStep(root, nextUserEventId(), createdAt, inputPrompt, "user");
  }

  const orderedEvents = [...input.events].sort((a, b) => {
    const aNum = Number(a.id);
    const bNum = Number(b.id);
    if (Number.isFinite(aNum) && Number.isFinite(bNum) && aNum !== bNum) return aNum - bNum;
    return String(a.id).localeCompare(String(b.id));
  });

  for (const row of orderedEvents) {
    const data = asRecord(row.data);
    const timestamp = iso(row.created_at ?? data.timestampMs);
    const rowEventId = `ev-${String(row.id)}`;
    const eventRunId = asString(data.runId) ?? runId;
    const trajectory = ensureTrajectoryForRun(eventRunId, timestamp);
    const turnNumber = asNumber(data.turn) ?? 0;

    // Every persisted run event is preserved verbatim (after redaction) in an
    // ATIF extension record. Structured handlers below additionally project
    // the events into steps and actions; this guarantees no event type is
    // silently dropped and no payload field is lost.
    const rawExtensionRecord: Record<string, unknown> = {
      type: "extension",
      ...(trajectory.sessionId ? { session_id: trajectory.sessionId } : {}),
      trajectory_id: trajectory.id,
      extension: {
        namespace: "com.kasitek.nexus.run-event",
        data: compact({
          event_id: rowEventId,
          run_id: eventRunId,
          event_type: row.type,
          turn: asNumber(data.turn),
          timestamp,
          payload: redactTrajectoryValue(data),
        }),
      },
    };
    trajectory.rawExtensions.push(rawExtensionRecord);
    events.push(rawExtensionRecord);

    switch (row.type) {
      case "state.transition": {
        trajectory.lifecycle.push(
          compact({
            eventId: rowEventId,
            timestamp,
            from: asString(data.from),
            to: asString(data.to),
            turn: asNumber(data.turn),
          }),
        );
        break;
      }
      case "run.started": {
        if (trajectory.id === runId) {
          // Root trajectory is already initialized.
          break;
        }
        const agentId = asString(data.agentId);
        if (agentId) {
          trajectory.agent = { ...(trajectory.agent ?? {}), name: input.agentNames?.[agentId] ?? agentId };
        }
        emitTrajectoryPatch(trajectory, rowEventId, timestamp, {
          ...(agentId
            ? { agent: { name: input.agentNames?.[agentId] ?? agentId } }
            : {}),
          status: "running",
        });
        break;
      }
      case "turn.started": {
        const turn = getTurn(trajectory, turnNumber, timestamp);
        turn.startTime = earlierIso(turn.startTime, timestamp);
        break;
      }
      case "message.started": {
        const turn = getTurn(trajectory, turnNumber, timestamp);
        turn.messageId = asString(data.messageId) ?? turn.messageId;
        turn.messageStartedEventId = rowEventId;
        turn.messageStartedAt = timestamp;
        turn.startTime = earlierIso(turn.startTime, timestamp);
        break;
      }
      case "reasoning.delta": {
        const turn = getTurn(trajectory, turnNumber, timestamp);
        if (typeof data.delta === "string" && data.delta) {
          turn.reasoning.push(redactTrajectoryString(data.delta));
        }
        break;
      }
      case "model.started": {
        const turn = getTurn(trajectory, turnNumber, timestamp);
        turn.startTime = earlierIso(turn.startTime, timestamp);
        const callId = asString(data.callId) ?? `${turnNumber}-call-${turn.modelCalls.length + 1}`;
        turn.modelCalls.push({
          callId,
          provider: asString(data.provider) ?? "unknown",
          requestedModel: asString(data.requestedModel) ?? "unknown",
          attempt: asNumber(data.attempt) ?? 1,
          startedAt: timestamp,
        });
        break;
      }
      case "model.completed": {
        const turn = getTurn(trajectory, turnNumber, timestamp);
        const callId = asString(data.callId);
        const call =
          (callId ? [...turn.modelCalls].reverse().find((entry) => entry.callId === callId) : undefined) ??
          turn.modelCalls[turn.modelCalls.length - 1];
        const completed = {
          servedModel: asString(data.servedModel),
          finishReason: asString(data.finishReason),
          latencyMs: asNumber(data.latencyMs),
          usage: asRecord(data.usage),
          costUsd: asNumber(data.costUsd),
          costSource: asString(data.costSource),
          retryCount: asNumber(data.retryCount) ?? 0,
          timestampMs: asNumber(data.timestampMs) ?? Date.parse(timestamp),
        };
        if (call) call.completed = completed;
        else {
          turn.modelCalls.push({
            callId: callId ?? `${turnNumber}-call`,
            provider: asString(data.provider) ?? "unknown",
            requestedModel: asString(data.requestedModel) ?? "unknown",
            attempt: 1,
            startedAt: timestamp,
            completed,
          });
        }
        break;
      }
      case "model.failed": {
        const turn = getTurn(trajectory, turnNumber, timestamp);
        const callId = asString(data.callId);
        const call =
          (callId ? [...turn.modelCalls].reverse().find((entry) => entry.callId === callId) : undefined) ??
          turn.modelCalls[turn.modelCalls.length - 1];
        const failed = {
          errorCode: asString(data.errorCode) ?? "MODEL_ERROR",
          retryable: data.retryable === true,
          latencyMs: asNumber(data.latencyMs),
          timestampMs: asNumber(data.timestampMs) ?? Date.parse(timestamp),
        };
        if (call) call.failed = failed;
        else {
          turn.modelCalls.push({
            callId: callId ?? `${turnNumber}-call`,
            provider: asString(data.provider) ?? "unknown",
            requestedModel: asString(data.requestedModel) ?? "unknown",
            attempt: asNumber(data.attempt) ?? 1,
            startedAt: timestamp,
            failed,
          });
        }
        break;
      }
      case "turn.completed": {
        const turn = getTurn(trajectory, turnNumber, timestamp);
        const usage = asRecord(data.usage);
        if (Object.keys(usage).length > 0) turn.usage = redactTrajectoryValue(usage) as Record<string, unknown>;
        break;
      }
      case "message.completed": {
        const turn = getTurn(trajectory, turnNumber, timestamp);
        const messageId = asString(data.messageId) ?? turn.messageId;
        if (messageId) turn.messageId = messageId;
        const contentText = typeof data.content === "string" ? redactTrajectoryString(data.content) : "";
        turn.assistantContent = contentText;
        const rawToolCalls = Array.isArray(data.toolCalls) ? data.toolCalls : [];
        const toolCalls = rawToolCalls.map((raw) => {
          const call = asRecord(raw);
          return {
            callId: asString(call.callId) ?? `call-${turn.toolCalls.length}`,
            name: asString(call.name) ?? "tool",
            arguments: redactJsonObject(call.arguments),
          };
        });
        turn.toolCalls = toolCalls;
        const stepContent: Array<Record<string, unknown>> = [];
        const reasoningText = turn.reasoning.join("");
        if (reasoningText.trim()) {
          stepContent.push({ type: "reasoning", reasoning: { text: reasoningText } });
        }
        if (contentText) stepContent.push({ type: "text", text: contentText });
        const actions: ActionState[] = [];
        for (const call of toolCalls) {
          const actionId = scopedActionId(turnNumber, call.callId);
          const action: ActionState = {
            action_id: actionId,
            event_ids: [rowEventId],
            type: "tool",
            name: call.name,
            arguments: call.arguments,
          };
          actions.push(action);
          trajectory.actionsById.set(actionId, action);
          turn.actionByCallId.set(call.callId, actionId);
          stepContent.push({ type: "action", action_id: actionId });
        }
        const completedCall = [...turn.modelCalls].reverse().find((call) => call.completed);
        const stopReason = mapFinishReason(
          completedCall?.completed?.finishReason,
          toolCalls.length > 0,
        );
        const metrics = computeStepMetrics(turn);
        const model = completedCall?.completed
          ? compact({
              name: asString(completedCall.completed.servedModel) ?? completedCall.requestedModel,
              provider: completedCall.provider,
            })
          : undefined;
        const stepExtensions: Record<string, Record<string, unknown>> = {
          "com.kasitek.nexus": compact({
            runId,
            turn: turnNumber,
            ...(turn.messageId ? { messageId: turn.messageId } : {}),
            ...(turn.messageStartedEventId
              ? { messageStartedEventId: turn.messageStartedEventId }
              : {}),
            ...(turn.messageStartedAt ? { messageStartedAt: turn.messageStartedAt } : {}),
            ...(completedCall?.completed?.finishReason
              ? { finishReason: completedCall.completed.finishReason }
              : {}),
            modelCalls: modelCallsExtension(turn),
            ...(Object.keys(turn.context).length > 0 ? { context: turn.context } : {}),
          }),
        };
        if (turn.modelCalls.length > 0) {
          stepExtensions["com.harborframework.v1"] = { llm_call_count: turn.modelCalls.length };
        }
        const step: StepState = {
          step_id: trajectory.steps.length + 1,
          event_ids: [rowEventId],
          source: "agent",
          ...(completedCall?.completed?.servedModel
            ? { agent_name: (trajectory.agent?.name as string | undefined) ?? undefined }
            : {}),
          start_time: turn.startTime ?? timestamp,
          end_time: timestamp,
          ...(model ? { model } : {}),
          content: stepContent,
          ...(actions.length > 0 ? { actions } : {}),
          stop_reason: stopReason,
          ...(metrics ? { metrics } : {}),
          extensions: stepExtensions,
        };
        if (!step.agent_name) delete step.agent_name;
        turn.step = step;
        turn.stepEventId = rowEventId;
        trajectory.steps.push(step);
        pushEventRecord(trajectory, rowEventId, timestamp, {
          ...(messageId ? { response_id: messageId } : {}),
          step: stepEventPayload(step),
        });
        break;
      }
      case "run.steered": {
        const message = typeof data.message === "string" ? data.message : "";
        if (message.trim()) {
          addUserStep(trajectory, rowEventId, timestamp, message, "user");
        }
        break;
      }
      case "run.followup_queued": {
        const message = typeof data.message === "string" ? data.message : "";
        if (message.trim()) {
          addUserStep(trajectory, rowEventId, timestamp, message, "user");
        }
        break;
      }
      case "tool.requested": {
        const callId = asString(data.callId) ?? `call-${timestamp}`;
        const toolName = asString(data.toolName) ?? "tool";
        const turn = getTurn(trajectory, turnNumber, timestamp);
        const action = ensureAction(trajectory, turnNumber, callId, toolName, timestamp);
        const toolSource = asString(data.toolSource);
        const mcpServerName = asString(data.mcpServerName);
        const mcpToolName = asString(data.mcpToolName);
        const executor: ActionState["executor"] | undefined =
          toolSource === "subagent"
            ? "client"
            : toolSource === "mcp"
              ? "external"
              : toolSource === "builtin"
                ? "environment"
                : undefined;
        const canonical =
          toolSource === "mcp"
            ? {
                type: "mcp_tool",
                mcp: {
                  server_name: mcpServerName ?? "unknown",
                  tool_name: mcpToolName ?? toolName,
                },
              }
            : action.canonical;
        const args = redactJsonObject(data.arguments);
        emitActionUpdate(trajectory, rowEventId, timestamp, action, {
          name: toolName,
          arguments: args,
          ...(executor ? { executor } : {}),
          start_time: timestamp,
          ...(canonical ? { canonical } : {}),
          extensions: mergeNexusExtension(action.extensions, {
            ...(toolSource ? { toolSource } : {}),
            ...(mcpServerName ? { mcpServerName } : {}),
            ...(mcpToolName ? { mcpToolName } : {}),
          }),
        });
        turn.toolStartedAt.set(callId, earlierIso(turn.toolStartedAt.get(callId), timestamp) ?? timestamp);
        let open = openToolsByRun.get(eventRunId);
        if (!open) {
          open = new Map();
          openToolsByRun.set(eventRunId, open);
        }
        open.set(callId, { turn: turnNumber, actionId: action.action_id, arguments: args });
        break;
      }
      case "tool.completed": {
        const callId = asString(data.callId) ?? `call-${timestamp}`;
        const toolName = asString(data.toolName) ?? "tool";
        const turn = getTurn(trajectory, turnNumber, timestamp);
        const action = ensureAction(trajectory, turnNumber, callId, toolName, timestamp);
        const startedAt = turn.toolStartedAt.get(callId) ?? action.start_time;
        const latencyMs =
          asNumber(data.latencyMs) ??
          (startedAt ? Math.max(0, Date.parse(timestamp) - Date.parse(startedAt)) : undefined);
        const isError = data.isError === true;
        const resultValue = redactTrajectoryValue(data.result);
        const resultRecord = asRecord(resultValue);
        const errorMessage = isError
          ? typeof resultRecord.error === "string"
            ? resultRecord.error
            : typeof resultRecord.message === "string"
              ? resultRecord.message
              : "Tool execution failed"
          : undefined;
        const toolSource = asString(data.toolSource);
        const mcpServerName = asString(data.mcpServerName);
        const mcpToolName = asString(data.mcpToolName);
        emitActionUpdate(trajectory, rowEventId, timestamp, action, {
          end_time: timestamp,
          output: jsonOutputParts(resultValue),
          ...(isError
            ? {
                errored: true,
                error: {
                  code: "TOOL_ERROR",
                  message: redactTrajectoryString(errorMessage ?? "Tool execution failed"),
                },
              }
            : { errored: false }),
          ...(latencyMs !== undefined
            ? { metrics: { duration_ms: latencyMs } }
            : {}),
          extensions: mergeNexusExtension(action.extensions, {
            ...(toolSource ? { toolSource } : {}),
            ...(mcpServerName ? { mcpServerName } : {}),
            ...(mcpToolName ? { mcpToolName } : {}),
            ...(latencyMs !== undefined ? { latencyMs } : {}),
            isError,
          }),
        });
        openToolsByRun.get(eventRunId)?.delete(callId);
        break;
      }
      case "tool.denied": {
        const callId = asString(data.callId) ?? `call-${timestamp}`;
        const toolName = asString(data.toolName) ?? "tool";
        const action = ensureAction(trajectory, turnNumber, callId, toolName, timestamp);
        const reason =
          asString(data.reason) ?? "Tool denied by policy or approval";
        const latencyMs = asNumber(data.latencyMs);
        emitActionUpdate(trajectory, rowEventId, timestamp, action, {
          errored: true,
          error: { code: "TOOL_DENIED", message: redactTrajectoryString(reason) },
          ...(latencyMs !== undefined ? { metrics: { duration_ms: latencyMs } } : {}),
          extensions: mergeNexusExtension(action.extensions, {
            denied: true,
            deniedReason: redactTrajectoryString(reason),
            ...(latencyMs !== undefined ? { latencyMs } : {}),
            ...(asString(data.toolSource) ? { toolSource: asString(data.toolSource) } : {}),
          }),
        });
        break;
      }
      case "tool.timed_out": {
        const callId = asString(data.callId) ?? `call-${timestamp}`;
        const toolName = asString(data.toolName) ?? "tool";
        const action = ensureAction(trajectory, turnNumber, callId, toolName, timestamp);
        const timeoutMs = asNumber(data.timeoutMs);
        const latencyMs = asNumber(data.latencyMs);
        emitActionUpdate(trajectory, rowEventId, timestamp, action, {
          errored: true,
          error: {
            code: "TOOL_TIMEOUT",
            message: timeoutMs !== undefined
              ? `Tool timed out after ${timeoutMs}ms`
              : "Tool timed out",
          },
          extensions: mergeNexusExtension(action.extensions, {
            timedOut: true,
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            ...(latencyMs !== undefined ? { latencyMs } : {}),
          }),
        });
        break;
      }
      case "tool.retried": {
        const callId = asString(data.callId) ?? `call-${timestamp}`;
        const toolName = asString(data.toolName) ?? "tool";
        const action = ensureAction(trajectory, turnNumber, callId, toolName, timestamp);
        const attempt = asNumber(data.attempt) ?? 0;
        const delayMs = asNumber(data.delayMs);
        emitActionUpdate(trajectory, rowEventId, timestamp, action, {
          extensions: mergeNexusExtension(action.extensions, {
            toolRetry: {
              attempt,
              ...(delayMs !== undefined ? { delayMs } : {}),
              ...(asString(data.reason)
                ? { reason: redactTrajectoryString(String(data.reason)) }
                : {}),
            },
          }),
        });
        break;
      }
      case "tool.truncated": {
        const callId = asString(data.callId) ?? `call-${timestamp}`;
        const toolName = asString(data.toolName) ?? "tool";
        const action = ensureAction(trajectory, turnNumber, callId, toolName, timestamp);
        emitActionUpdate(trajectory, rowEventId, timestamp, action, {
          extensions: mergeNexusExtension(action.extensions, {
            truncated: true,
            originalLength: data.originalLength,
            previewLength: data.previewLength,
            ...(asString(data.artifactRef) ? { artifactRef: asString(data.artifactRef) } : {}),
          }),
        });
        break;
      }
      case "approval.requested": {
        const request = asRecord(data.request);
        const callId = asString(request.callId);
        const toolName = asString(request.toolName) ?? "tool";
        if (!callId) break;
        const action = ensureAction(trajectory, turnNumber, callId, toolName, timestamp);
        const requestId = asString(request.requestId) ?? asString(request.opId) ?? rowEventId;
        approvalActionById.set(`${eventRunId}:${requestId}`, {
          trajectoryId: trajectory.id,
          turn: turnNumber,
          actionId: action.action_id,
        });
        approvalActionById.set(`*:${requestId}`, {
          trajectoryId: trajectory.id,
          turn: turnNumber,
          actionId: action.action_id,
        });
        emitActionUpdate(trajectory, rowEventId, timestamp, action, {
          extensions: mergeNexusExtension(action.extensions, {
            approvalRequested: compact({
              requestId,
              reason: asString(request.reason) ? redactTrajectoryString(String(request.reason)) : undefined,
              risk: request.risk,
              source: request.source,
              scopes: request.scopes,
            }),
          }),
        });
        break;
      }
      case "approval.decided":
      case "approval.expired": {
        const requestId = asString(data.requestId);
        if (!requestId) break;
        const target =
          approvalActionById.get(`${eventRunId}:${requestId}`) ??
          approvalActionById.get(`*:${requestId}`);
        if (!target) break;
        const targetTrajectory = trajectories.find((entry) => entry.id === target.trajectoryId);
        const action = targetTrajectory?.actionsById.get(target.actionId);
        if (!targetTrajectory || !action) break;
        const expired = row.type === "approval.expired";
        const approved = data.approved === true;
        const autoReviewed = data.autoReviewed === true;
        const decision = expired ? "timeout" : approved ? "approved" : "rejected";
        const authority = autoReviewed || expired ? "policy" : "user";
        const approval = compact({
          decision,
          authority,
          ...(asString(data.reason) ? { reason: redactTrajectoryString(String(data.reason)) } : {}),
          ...(asString(data.decidedBy) ? { reviewer: asString(data.decidedBy) } : {}),
          decision_time: timestamp,
        });
        emitActionUpdate(targetTrajectory, rowEventId, timestamp, action, {
          approval,
          extensions: mergeNexusExtension(action.extensions, {
            approvalDecision: compact({
              decision,
              authority,
              scope: asString(data.scope),
              autoReviewed: data.autoReviewed,
            }),
          }),
        });
        break;
      }
      case "run.delegated": {
        const parentRunId = asString(data.parentRunId) ?? eventRunId;
        const childRunId = asString(data.childRunId);
        const childAgentId = asString(data.childAgentId) ?? "subagent";
        if (!childRunId) break;
        const parentTrajectory =
          trajectoryByRunId.get(parentRunId) ?? root;
        const openTools = openToolsByRun.get(parentRunId);
        let parentTool:
          | { callId: string; turn: number; actionId: string; arguments: Record<string, unknown> }
          | undefined;
        if (openTools && openTools.size > 0) {
          const entries = [...openTools.entries()];
          const last = entries[entries.length - 1]!;
          parentTool = { callId: last[0], ...last[1] };
        }
        const promptCandidate =
          typeof parentTool?.arguments.prompt === "string"
            ? parentTool.arguments.prompt
            : typeof parentTool?.arguments.message === "string"
              ? parentTool.arguments.message
              : typeof parentTool?.arguments.task === "string"
                ? parentTool.arguments.task
                : undefined;
        const childAgentName = input.agentNames?.[childAgentId] ?? childAgentId;
        const child = createTrajectory({
          runId: childRunId,
          parentTrajectoryId: parentTrajectory.id,
          parentReason: "subagent",
          ...(parentTrajectory.lastEventId ? { parentEventId: parentTrajectory.lastEventId } : {}),
          ...(parentTool?.actionId ? { parentActionId: parentTool.actionId } : {}),
          agent: { name: childAgentName },
          ...(sessionId ? { sessionId } : {}),
          startedAt: timestamp,
        });
        emitTrajectoryPatch(child, rowEventId, timestamp, {
          parent_trajectory_id: parentTrajectory.id,
          parent_reason: "subagent",
          ...(parentTrajectory.lastEventId ? { parent_event_id: parentTrajectory.lastEventId } : {}),
          ...(parentTool?.actionId ? { parent_action_id: parentTool.actionId } : {}),
          agent: { name: childAgentName },
          status: "running",
        });
        if (promptCandidate && promptCandidate.trim()) {
          addUserStep(child, `${rowEventId}-user`, timestamp, promptCandidate, "user");
        }
        if (parentTool?.actionId) {
          const parentAction = parentTrajectory.actionsById.get(parentTool.actionId);
          if (parentAction) {
            const canonicalSubagent = {
              type: "subagent",
              subagent: compact({
                trajectory_id: childRunId,
                agent_name: childAgentName,
                ...(promptCandidate ? { prompt: redactTrajectoryString(promptCandidate) } : {}),
              }),
            };
            emitActionUpdate(parentTrajectory, `${rowEventId}-parent`, timestamp, parentAction, {
              canonical: canonicalSubagent,
              extensions: mergeNexusExtension(parentAction.extensions, {
                childTrajectoryId: childRunId,
                childAgentId,
              }),
            });
          }
        }
        break;
      }
      case "provider.resolved":
      case "provider.served": {
        const providerInfo = compact({
          ...(asString(data.model) ? { model: asString(data.model) } : {}),
          ...(asString(data.actualModel) ? { actualModel: asString(data.actualModel) } : {}),
          ...(asString(data.requestedModel) ? { requestedModel: asString(data.requestedModel) } : {}),
          ...(asString(data.presetId) ? { presetId: asString(data.presetId) } : {}),
          ...(asString(data.protocol) ? { protocol: asString(data.protocol) } : {}),
        });
        if (Object.keys(providerInfo).length > 0) {
          emitTrajectoryPatch(trajectory, rowEventId, timestamp, {
            extensions: { "com.kasitek.nexus": { provider: redactTrajectoryValue(providerInfo) } },
          });
        }
        break;
      }
      case "context.retrieval":
      case "context.retrieval_failed":
      case "context.compacted":
      case "context.maintained":
      case "context.budget":
      case "context.usage":
      case "context.managed_memory_retrieved":
      case "context.managed_memory_resolved":
      case "context.managed_memory_failed":
      case "tool.catalog.loaded":
      case "tool.search":
      case "tool.loaded":
      case "memory.written": {
        const turn = getTurn(trajectory, turnNumber, timestamp);
        const safe = redactTrajectoryValue({
          type: row.type,
          eventId: rowEventId,
          timestamp,
          ...data,
        });
        const existing = Array.isArray(turn.context.contextEvents)
          ? (turn.context.contextEvents as unknown[])
          : [];
        turn.context.contextEvents = [...existing, safe];
        break;
      }
      case "run.retried":
      case "run.fallback":
      case "output.invalid": {
        const turn = getTurn(trajectory, turnNumber, timestamp);
        const safe = redactTrajectoryValue({
          type: row.type,
          eventId: rowEventId,
          timestamp,
          ...data,
        });
        const existing = Array.isArray(turn.context.runEvents)
          ? (turn.context.runEvents as unknown[])
          : [];
        turn.context.runEvents = [...existing, safe];
        break;
      }
      case "run.completed": {
        emitTrajectoryPatch(trajectory, rowEventId, timestamp, {
          status: "completed",
        });
        trajectory.endedAt = laterIso(trajectory.endedAt, timestamp);
        break;
      }
      case "run.failed": {
        const currentTurn =
          trajectory.turns.get(turnNumber) ?? [...trajectory.turns.values()].at(-1);
        if (currentTurn && !currentTurn.step && currentTurn.modelCalls.length > 0) {
          const errorMessage = asString(data.message) ?? "Run failed";
          const errorCode = asString(data.code) ?? "RUN_FAILED";
          const step: StepState = {
            step_id: trajectory.steps.length + 1,
            event_ids: [rowEventId],
            source: "agent",
            start_time: currentTurn.startTime ?? timestamp,
            end_time: timestamp,
            content: [],
            error: { code: errorCode, message: redactTrajectoryString(errorMessage) },
            stop_reason: "errored",
            ...(computeStepMetrics(currentTurn)
              ? { metrics: computeStepMetrics(currentTurn) }
              : {}),
            extensions: {
              "com.kasitek.nexus": compact({
                runId,
                turn: currentTurn.turn,
                modelCalls: modelCallsExtension(currentTurn),
                ...(Object.keys(currentTurn.context).length > 0
                  ? { context: currentTurn.context }
                  : {}),
              }),
            },
          };
          currentTurn.step = step;
          currentTurn.stepEventId = rowEventId;
          trajectory.steps.push(step);
          pushEventRecord(trajectory, rowEventId, timestamp, {
            step: stepEventPayload(step),
          });
          emitTrajectoryPatch(trajectory, `${rowEventId}-trajectory`, timestamp, {
            status: "failed",
            error: { code: errorCode, message: redactTrajectoryString(errorMessage) },
          });
        } else {
          emitTrajectoryPatch(trajectory, rowEventId, timestamp, {
            status: "failed",
            error: compact({
              code: asString(data.code) ?? "RUN_FAILED",
              message: redactTrajectoryString(asString(data.message) ?? "Run failed"),
            }),
          });
        }
        trajectory.endedAt = laterIso(trajectory.endedAt, timestamp);
        break;
      }
      case "run.cancelled": {
        emitTrajectoryPatch(trajectory, rowEventId, timestamp, {
          status: "cancelled",
          error: {
            code: "RUN_CANCELLED",
            message: redactTrajectoryString(asString(data.reason) ?? "Run cancelled"),
          },
        });
        trajectory.endedAt = laterIso(trajectory.endedAt, timestamp);
        break;
      }
      case "run.paused":
      case "run.waiting": {
        const turn = getTurn(trajectory, turnNumber, timestamp);
        turn.context.rowEvent = redactTrajectoryValue({
          type: row.type,
          eventId: rowEventId,
          timestamp,
          ...data,
        });
        break;
      }
      default:
        break;
    }
  }

  const runStatus = asString(run.status);
  if (!root.status) {
    root.status =
      runStatus === "completed"
        ? "completed"
        : runStatus === "failed"
          ? "failed"
          : runStatus === "cancelled"
            ? "cancelled"
            : "running";
  }
  if (root.error === undefined && run.error && typeof run.error === "object") {
    const errorRecord = asRecord(run.error);
    root.error = compact({
      code: asString(errorRecord.code),
      message: asString(errorRecord.message)
        ? redactTrajectoryString(String(errorRecord.message))
        : undefined,
    });
  }

  const orderedTrajectories = [...trajectories].sort((a, b) => {
    if (a.id === root.id) return -1;
    if (b.id === root.id) return 1;
    return a.ordinal - b.ordinal;
  });

  // Derive status, times, step ids, and rollups.
  for (const trajectory of orderedTrajectories) {
    trajectory.steps.forEach((step, index) => {
      step.step_id = index + 1;
    });
    const lastStep = trajectory.steps[trajectory.steps.length - 1];
    if (!trajectory.status) {
      const lastStop = lastStep?.stop_reason;
      if (lastStop === "completed") trajectory.status = "completed";
      else if (lastStop === "cancelled") trajectory.status = "cancelled";
      else if (lastStop === "context_limit") trajectory.status = "context_limit";
      else if (
        lastStop === "max_tokens" ||
        lastStop === "errored" ||
        lastStop === "timed_out" ||
        lastStop === "refused"
      ) {
        trajectory.status = "failed";
      } else trajectory.status = "running";
    }
    const firstStepStart = trajectory.steps.find((step) => step.start_time)?.start_time;
    const lastStepEnd = [...trajectory.steps].reverse().find((step) => step.end_time)?.end_time;
    trajectory.startedAt = earlierIso(trajectory.startedAt, firstStepStart) ?? trajectory.createdAt;
    trajectory.endedAt = laterIso(laterIso(trajectory.endedAt, lastStepEnd), lastStepEnd) ?? lastStepEnd;
    if (!trajectory.agent) trajectory.agent = { name: input.agentNames?.[trajectory.id] ?? trajectory.id };
    if (!asString(trajectory.agent.name)) {
      trajectory.agent = { ...trajectory.agent, name: input.agentNames?.[trajectory.id] ?? trajectory.id };
    }
  }

  const childrenByParent = new Map<string, TrajectoryState[]>();
  for (const trajectory of orderedTrajectories) {
    if (!trajectory.parentTrajectoryId) continue;
    const list = childrenByParent.get(trajectory.parentTrajectoryId) ?? [];
    list.push(trajectory);
    childrenByParent.set(trajectory.parentTrajectoryId, list);
  }
  const ancestorsOf = (trajectory: TrajectoryState): string[] => {
    const ancestors: string[] = [];
    let parentId = trajectory.parentTrajectoryId;
    const seen = new Set<string>();
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      ancestors.unshift(parentId);
      parentId = orderedTrajectories.find((entry) => entry.id === parentId)?.parentTrajectoryId;
    }
    return ancestors;
  };

  const trajectoryRecords: Array<Record<string, unknown>> = [];
  trajectoryRecords.push({
    type: "meta",
    meta: {
      schema_version: ATIF_V2_SCHEMA_VERSION,
      document_type: "trajectories",
      create_time: now,
    },
  });

  const allFinalMetricsInput: StepState[] = [];
  const startBounds: string[] = [];
  const endBounds: string[] = [];
  const trajectoryPayloads: Array<{
    trajectory: TrajectoryState;
    record: Record<string, unknown>;
    steps: Array<Record<string, unknown>>;
  }> = [];

  for (const trajectory of orderedTrajectories) {
    const rollup = stepRollup(trajectory.steps);
    allFinalMetricsInput.push(...trajectory.steps);
    if (trajectory.startedAt) startBounds.push(trajectory.startedAt);
    if (trajectory.endedAt) endBounds.push(trajectory.endedAt);
    if (trajectory.startedAt && trajectory.endedAt) {
      const duration = Math.max(0, Date.parse(trajectory.endedAt) - Date.parse(trajectory.startedAt));
      rollup.metrics.total_duration_ms = duration;
    }
    const ancestors = ancestorsOf(trajectory);
    const children = childrenByParent.get(trajectory.id) ?? [];
    if (trajectory.lifecycle.length > 0) {
      trajectory.extensions = mergeNexusExtension(trajectory.extensions, {
        lifecycle: trajectory.lifecycle,
      });
    }
    const payload: Record<string, unknown> = compact({
      parent_trajectory_id: trajectory.parentTrajectoryId,
      parent_reason: trajectory.parentReason,
      parent_event_id: trajectory.parentEventId,
      parent_action_id: trajectory.parentActionId,
      ancestor_trajectory_ids: ancestors,
      child_trajectory_ids: children.map((child) => child.id),
      trajectory_depth: ancestors.length,
      status: trajectory.status,
      error: trajectory.error,
      start_time: trajectory.startedAt,
      end_time: trajectory.endedAt,
      agent: trajectory.agent,
      step_count: trajectory.steps.length,
      first_step_id: trajectory.steps.length > 0 ? 1 : undefined,
      final_metrics: rollup.metrics,
      extensions: trajectory.extensions,
    });
    const record: Record<string, unknown> = {
      type: "trajectory",
      ...(trajectory.sessionId ? { session_id: trajectory.sessionId } : {}),
      trajectory_id: trajectory.id,
      trajectory: payload,
    };
    const stepRecords = trajectory.steps.map((step) => ({
      type: "step",
      ...(trajectory.sessionId ? { session_id: trajectory.sessionId } : {}),
      trajectory_id: trajectory.id,
      step: finalizeStep(step),
    }));
    trajectoryPayloads.push({ trajectory, record, steps: stepRecords });
  }

  const sessionTrajectories = orderedTrajectories.filter(
    (trajectory) => trajectory.sessionId && trajectory.sessionId === sessionId,
  );
  if (sessionId && sessionTrajectories.length > 0) {
    const sessionSteps: StepState[] = [];
    for (const trajectory of sessionTrajectories) {
      const nativeSteps = trajectory.steps.filter((step) => step.source !== "system");
      sessionSteps.push(...nativeSteps);
    }
    const sessionRollup = stepRollup(sessionSteps);
    if (startBounds.length > 0 && endBounds.length > 0) {
      const start = startBounds.sort((a, b) => Date.parse(a) - Date.parse(b))[0]!;
      const end = endBounds.sort((a, b) => Date.parse(b) - Date.parse(a))[0]!;
      sessionRollup.metrics.total_duration_ms = Math.max(0, Date.parse(end) - Date.parse(start));
      trajectoryRecords.push({
        type: "session",
        session_id: sessionId,
        session: {
          start_time: start,
          end_time: end,
          final_metrics: sessionRollup.metrics,
        },
      });
    } else {
      trajectoryRecords.push({
        type: "session",
        session_id: sessionId,
        session: { final_metrics: sessionRollup.metrics },
      });
    }
  }

  for (const entry of trajectoryPayloads) {
    trajectoryRecords.push(entry.record);
    trajectoryRecords.push(...entry.steps);
  }
  for (const trajectory of orderedTrajectories) {
    trajectoryRecords.push(...trajectory.rawExtensions);
  }

  const eventRecords = [
    {
      type: "meta",
      meta: {
        schema_version: ATIF_V2_SCHEMA_VERSION,
        document_type: "events",
        create_time: now,
      },
    },
    ...events,
  ];

  return {
    eventRecords,
    trajectoryRecords,
    eventsNdjson: renderAtifNdjson(eventRecords),
    trajectoriesNdjson: renderAtifNdjson(trajectoryRecords),
  };
}

export async function loadRunAtifV2(
  db: Database,
  scope: TrajectoryScope,
  runId: string,
  options: { now?: Date } = {},
): Promise<AtifV2Bundle | undefined> {
  const run = await db.one<Record<string, unknown>>(
    `select * from runs
     where id = $1 and tenant_id = $2
       and ((project_id = $3 and environment_id = $4)
         or ($5::boolean and project_id is null and environment_id is null))`,
    [runId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!run) return undefined;

  const agentRow = await db.one<{
    agent_name: string | null;
    version: number | null;
    config: Record<string, unknown> | null;
  }>(
    `select a.name as agent_name, av.version, av.config
     from agent_versions av
     left join agents a on a.id = av.agent_id and a.tenant_id = $2
     where av.id = $1`,
    [run.agent_version_id, scope.tenantId],
  );
  const config = asRecord(agentRow?.config);
  const modelConfig = asRecord(config.model);
  const agentNamesRows = await db.query<{ id: string; name: string }>(
    `select id, name from agents where tenant_id = $1`,
    [scope.tenantId],
  );
  const agentNames = Object.fromEntries(agentNamesRows.map((row) => [row.id, row.name]));

  const runTree = await db.query<{ id: string }>(
    `with recursive tree as (
       select id from runs where id = $1 and tenant_id = $2
       union all
       select r.id from runs r
       join tree t on r.parent_run_id = t.id or r.root_run_id = t.id
       where r.tenant_id = $2
     )
     select distinct id from tree`,
    [runId, scope.tenantId],
  );
  const runIds = runTree.length > 0 ? runTree.map((row) => row.id) : [runId];
  const events = await db.query<AtifRunEventRow>(
    `select id, run_id, type, data, created_at
     from run_events
     where tenant_id = $1 and run_id = any($2::text[]) and type <> 'text.delta'
     order by id asc
     limit 10000`,
    [scope.tenantId, runIds],
  );

  return buildAtifV2FromRun({
    run,
    events,
    ...(agentRow?.agent_name ? { agentName: agentRow.agent_name } : {}),
    ...(agentRow?.version !== null && agentRow?.version !== undefined
      ? { agentVersion: agentRow.version }
      : {}),
    ...(typeof config.instructions === "string" ? { agentInstructions: config.instructions } : {}),
    ...(typeof modelConfig.model === "string" ? { modelName: modelConfig.model } : {}),
    ...(typeof modelConfig.provider === "string" ? { modelProvider: modelConfig.provider } : {}),
    agentNames,
    ...(options.now ? { now: options.now } : {}),
  });
}
