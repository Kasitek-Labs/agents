import type { Database } from "../../db/src/db.js";
import type { ServerConfig } from "./config.js";
import type { EvaluationQueueLimits } from "./evaluations/worker.js";

/**
 * Plan 7 operations core (AGT-50).
 *
 * Scoped operational health, bounded metrics/budgets, worker heartbeats and
 * structured incident lookup. Every query against a scoped table is filtered
 * by tenant + project/environment (including legacy-default compatibility);
 * health and incident payloads never include prompts, payloads, outputs,
 * receipts, URLs or secret material.
 */

export const WORKER_HEARTBEAT_TTL_SECONDS = 30;
export const OPERATIONS_MIN_WINDOW_SECONDS = 60;
export const OPERATIONS_MAX_WINDOW_SECONDS = 86_400;
export const OPERATIONS_DEFAULT_WINDOW_SECONDS = 3_600;

export interface OperationsScope {
  tenantId: string;
  projectId: string | null;
  environmentId?: string | null;
  legacyDefault?: boolean;
}

export type OperationsBudgetConfig = {
  model?: { workspaceBudgetUsd?: number } | null;
} | Pick<ServerConfig, "model">;

function scopeWhere(alias: string, start: number): string {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${col("tenant_id")} = $${start} and ((${col("project_id")} = $${start + 1} and ${col("environment_id")} = $${start + 2}) or ($${start + 3}::boolean and ${col("project_id")} is null and ${col("environment_id")} is null)))`;
}

function scopeValues(scope: OperationsScope): [string, string | null, string | null, boolean] {
  return [
    String(scope.tenantId),
    scope.projectId ?? null,
    scope.environmentId ?? null,
    scope.legacyDefault === true,
  ];
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "string") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
  }
  return null;
}

function timestampMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function toNonNegativeNumber(value: unknown, fallback = 0): number {
  return Math.max(0, toNumber(value, fallback));
}

function toInt(value: unknown, fallback = 0): number {
  const number = toNumber(value, fallback);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.trunc(number));
}

function roundNumber(value: number, digits = 6): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function clampWindowSeconds(value: unknown): number {
  if (value === undefined || value === null) return OPERATIONS_DEFAULT_WINDOW_SECONDS;
  const number = Number(value);
  if (!Number.isFinite(number)) return OPERATIONS_DEFAULT_WINDOW_SECONDS;
  return Math.min(
    OPERATIONS_MAX_WINDOW_SECONDS,
    Math.max(OPERATIONS_MIN_WINDOW_SECONDS, Math.trunc(number)),
  );
}

function resolveNow(value: unknown): Date {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value : new Date();
}

function normalizeDayWindow(value: unknown): number {
  const days = toInt(value, 30);
  return days > 0 ? Math.min(days, 3650) : 30;
}

function safeOptionalBudget(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Bounded label sets
// ---------------------------------------------------------------------------

export const OPERATION_METRIC_OPERATIONS = [
  "provider.generate",
  "provider.generate_primary",
  "provider.request",
  "model.generate",
  "model.request",
  "run.execute",
  "workflow.run",
  "workflow.step",
  "evaluation.run",
  "evaluation.trial",
  "evaluation.cleanup",
  "knowledge.ingest",
  "knowledge.job",
  "webhook.delivery",
  "tool.effect",
  "approval.decide",
  "interaction.request",
  "http.request",
  "other",
] as const;

export const OPERATION_METRIC_MODES = [
  "inline",
  "queue",
  "engine",
  "mock",
  "sandbox",
  "replay",
  "worker",
  "provider",
  "deterministic",
  "webhook",
  "knowledge",
  "evaluation",
  "approval",
  "interaction",
  "budget",
  "quarantined",
  "unknown",
  "other",
] as const;

export const OPERATION_METRIC_RESULT_CLASSES = [
  "ok",
  "error",
  "timeout",
  "retry",
  "rate_limited",
  "denied",
  "cancelled",
  "budget_exhausted",
  "unavailable",
  "unknown",
  "other",
] as const;

const ALLOWED_OPERATION_SET = new Set<string>(OPERATION_METRIC_OPERATIONS);
const ALLOWED_MODE_SET = new Set<string>(OPERATION_METRIC_MODES);
const ALLOWED_RESULT_CLASS_SET = new Set<string>(OPERATION_METRIC_RESULT_CLASSES);

export function normalizeOperationLabel(value: unknown): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (ALLOWED_OPERATION_SET.has(raw)) return raw;
  if (/^provider\b/.test(raw) || /^model\b/.test(raw) || /^llm\b/.test(raw)) {
    return "provider.generate";
  }
  if (/^workflow\b/.test(raw)) return "workflow.run";
  if (/^evaluation\b/.test(raw)) return "evaluation.run";
  if (/^knowledge\b/.test(raw)) return "knowledge.ingest";
  if (/^webhook\b/.test(raw)) return "webhook.delivery";
  if (/^tool\b/.test(raw) || /^effect\b/.test(raw)) return "tool.effect";
  if (/^approval\b/.test(raw)) return "approval.decide";
  if (/^interaction\b/.test(raw)) return "interaction.request";
  if (/^run\b/.test(raw) || /^agent\b/.test(raw)) return "run.execute";
  if (/^http\b/.test(raw)) return "http.request";
  return "other";
}

export function normalizeModeLabel(value: unknown, fallback = "unknown"): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!raw) return fallback;
  if (raw === "background") return "worker";
  if (raw === "api") return "inline";
  if (ALLOWED_MODE_SET.has(raw)) return raw;
  if (/^(inline|queue|engine|worker|provider|mock|sandbox|replay|webhook|knowledge|evaluation|approval|interaction|budget)\b/.test(raw)) {
    const prefix = raw.split(/[^a-z0-9]/)[0] ?? "";
    return ALLOWED_MODE_SET.has(prefix) ? prefix : "other";
  }
  return "other";
}

export function normalizeResultClassLabel(value: unknown, fallback = "ok"): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!raw) return fallback;
  if (ALLOWED_RESULT_CLASS_SET.has(raw)) return raw;
  if (["success", "succeeded", "completed", "passed", "fine"].includes(raw)) return "ok";
  if (["failed", "failure", "exception", "err", "errored"].includes(raw)) return "error";
  if (["timed_out", "timeout_exceeded", "deadline_exceeded", "deadline"].includes(raw)) return "timeout";
  if (["retried", "retrying", "backoff"].includes(raw)) return "retry";
  if (["rate_limit", "ratelimited", "throttled", "429"].includes(raw)) return "rate_limited";
  if (["denied", "forbidden", "unauthorized", "blocked", "401", "403"].includes(raw)) return "denied";
  if (["canceled", "aborted"].includes(raw)) return "cancelled";
  if (["budget_exceeded", "budget", "over_budget"].includes(raw)) return "budget_exhausted";
  if (["unavailable", "overloaded", "503"].includes(raw)) return "unavailable";
  if (raw === "unknown") return "unknown";
  return "other";
}

const KNOWN_STATUS_LABELS = new Set([
  "queued",
  "accepted",
  "pending",
  "running",
  "waiting",
  "retrying",
  "completed",
  "failed",
  "cancelled",
  "done",
  "dead",
  "delivered",
  "delivering",
  "stale",
  "in_progress",
  "unknown",
  "expired",
  "approved",
  "denied",
  "invalidated",
  "revoked",
  "resolved",
  "responded",
  "exhausted",
  "paused",
  "stopped",
  "reserved",
  "settled",
  "released",
  "cleanup_failed",
  "other",
]);

function normalizeStatusLabel(value: unknown): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (KNOWN_STATUS_LABELS.has(raw)) return raw;
  if (raw === "success" || raw === "ok") return "completed";
  if (raw === "failure" || raw === "error") return "failed";
  if (raw === "canceled") return "cancelled";
  const token = labelToken(raw, "other");
  return KNOWN_STATUS_LABELS.has(token) ? token : "other";
}

function labelToken(value: unknown, fallback = "other", maxLength = 48): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  const cleaned = raw
    .replace(/[^a-z0-9_.:-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, maxLength);
  return cleaned || fallback;
}

function humanWaitKindLabel(value: unknown): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return ["input", "selection", "signal", "approval"].includes(raw) ? raw : "other";
}

const KNOWN_WORKER_KINDS = new Set([
  "agent",
  "agent-worker",
  "workflow",
  "workflow-worker",
  "evaluation",
  "evaluation-worker",
  "evaluation-reconciler",
  "knowledge",
  "knowledge-worker",
  "webhook",
  "webhook-dispatcher",
  "engine-worker",
  "engine-dispatcher",
  "engine-reconciler",
  "engine-event-projector",
  "dispatcher",
  "reconciler",
  "scheduler",
  "supervisor",
  "manager",
  "api",
  "api-worker",
  "worker",
  "general",
  "queue",
  "engine",
  "inline",
  "unknown",
  "other",
]);

function workerKindLabel(value: unknown): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return KNOWN_WORKER_KINDS.has(raw) ? raw : "other";
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OperationMetricSample {
  id?: string;
  tenantId: string;
  operation: string;
  mode?: string;
  resultClass?: string;
  durationMs?: number | null;
  value?: number | null;
  createdAt?: string;
}

export interface OperationMetricSampleInput {
  tenantId: string;
  operation: string;
  mode?: string;
  resultClass?: string;
  durationMs?: number | null;
  value?: number | null;
}

export interface WorkerHeartbeatInput {
  workerId: string;
  workerKind: string;
  mode?: string;
  capacity?: number;
  active?: number;
  state?: string;
}

export interface WorkerHeartbeat {
  workerId: string;
  workerKind: string;
  mode: string;
  capacity: number;
  active: number;
  state: string;
  startedAt: string;
  heartbeatAt: string;
  ageSeconds: number;
  stale: boolean;
  live: boolean;
}

export interface WorkerCapacityGroup {
  kind: string;
  mode: string;
  workers: number;
  liveWorkers: number;
  staleWorkers: number;
  capacity: number;
  active: number;
  saturation: number;
  saturationRatio: number;
}

export interface WorkerCapacitySummary {
  now: string;
  ttlSeconds: number;
  liveWorkers: number;
  staleWorkers: number;
  stale: number;
  totalWorkers: number;
  capacity: number;
  active: number;
  activeLeases: number;
  saturation: number;
  saturationRatio: number;
  groups: WorkerCapacityGroup[];
  byKind: WorkerCapacityGroup[];
}

export interface HumanWaitSummary {
  pending: number;
  oldestSeconds: number;
  byKind: Record<string, number>;
  oldestByKind: Record<string, number>;
}

export interface BudgetSummary {
  limitUsd: number | null;
  spendUsd: number;
  remainingUsd: number | null;
  remaining: number | null;
  exhausted: boolean;
  utilization: number | null;
  utilizationRatio: number | null;
  windowDays: number;
  spend24hUsd: number;
  byKind: Record<string, number> & {
    model: number;
    execution: number;
    external: number;
  };
  limitSource: "tenant_quota" | "config" | "none";
}

export interface AgentRunQueueHealth {
  total: number;
  queued: number;
  running: number;
  completed: number;
  failed: number;
  cancelled: number;
  byStatus: Record<string, number>;
}

export interface AgentOutboxHealth {
  pending: number;
  running: number;
  dead: number;
  done: number;
  oldestPendingSeconds: number;
  oldestRunningSeconds: number;
  expiredLeases: number;
  ready: number;
}

export interface WorkflowRunQueueHealth {
  total: number;
  queued: number;
  running: number;
  waiting: number;
  completed: number;
  failed: number;
  cancelled: number;
  oldestQueuedSeconds: number;
  oldestPendingSeconds: number;
  oldestRunningSeconds: number;
  byStatus: Record<string, number>;
}

export interface WorkflowOutboxHealth {
  pending: number;
  running: number;
  dead: number;
  done: number;
  oldestPendingSeconds: number;
  ready: number;
  stalled: number;
}

export interface WorkflowWaitResponseHealth {
  pending: number;
  delivered: number;
  stale: number;
  failed: number;
  oldestPendingSeconds: number;
}

export interface OperationsQueues {
  agentRuns: AgentRunQueueHealth;
  outbox: AgentOutboxHealth;
  workflowRuns: WorkflowRunQueueHealth;
  workflowOutbox: WorkflowOutboxHealth;
  workflowWaitResponses: WorkflowWaitResponseHealth;
}

export interface OperationLeaseHealth {
  expired: number;
  expiredLeases: number;
  expiredOutbox: number;
  expiredWorkflow: number;
  expiredEvaluation: number;
  expiredKnowledge: number;
  failures: number;
  failuresWindow: number;
  retriesWindow: number;
  windowSeconds: number;
}

export interface OperationApprovalHealth {
  pending: number;
  oldestPendingSeconds: number;
  workflowPending: number;
  workflowOldestPendingSeconds: number;
  interactionsPending: number;
  interactionsOldestPendingSeconds: number;
}

export interface ToolEffectHealth {
  total: number;
  byStatus: Record<string, number>;
  unresolved: number;
  unknown: number;
  stale: number;
  failed: number;
  inProgress: number;
  completed: number;
}

export interface ProviderLatencyByResultClass {
  samples: number;
  sumMs: number;
  avgMs: number;
  p95Ms: number;
}

export interface ProviderLatencySummary {
  avgMs: number;
  p95Ms: number;
  samples: number;
  sampleCount: number;
  sumMs: number;
  byResultClass: Record<string, ProviderLatencyByResultClass>;
}

export interface OperationCancellationHealth {
  windowSeconds: number;
  count24h: number;
  rate24h: number;
  rate: number;
  runs24h: number;
  workflowRuns24h: number;
  evaluationRuns24h: number;
  totalRuns24h: number;
}

export interface EvaluationOperationsHealth {
  queuedRuns: number;
  runningRuns: number;
  pendingTrials: number;
  runningTrials: number;
  activeLeases: number;
  staleLeases: number;
  cleanupPending: number;
  cleanupFailed: number;
  settledReservations: number;
  activeReservationsUsd: number;
  limits: EvaluationQueueLimits;
  paused: boolean;
  reservedInteractiveSlots: number;
  evaluationCapacity: number;
  oldestQueuedSeconds: number;
}

export interface KnowledgeQueueHealth {
  jobsPending: number;
  jobsRunning: number;
  jobsDead: number;
  pending: number;
  running: number;
  dead: number;
  oldestPendingSeconds: number;
  documentsFailed: number;
  webhookDeliveriesPending: number;
  webhookDeliveriesRunning: number;
  webhookDeliveriesDead: number;
  oldestWebhookPendingSeconds: number;
  webhookOldestPendingSeconds: number;
}

export interface WebhookQueueHealth {
  pending: number;
  delivering: number;
  retrying: number;
  dead: number;
  delivered: number;
  oldestPendingSeconds: number;
  staleLeases: number;
}

export interface OperationsMetricsSnapshot {
  tenantId: string;
  generatedAt: string;
  now: string;
  windowSeconds: number;
  queues: OperationsQueues;
  leases: OperationLeaseHealth;
  approvals: OperationApprovalHealth;
  humanWait: HumanWaitSummary;
  toolEffects: ToolEffectHealth;
  providerLatency: ProviderLatencySummary;
  budget: BudgetSummary;
  cancellations: OperationCancellationHealth;
  evaluations: EvaluationOperationsHealth;
  knowledge: KnowledgeQueueHealth;
  webhooks: WebhookQueueHealth;
  workers: WorkerCapacitySummary;
}

export interface OperationsHealth extends OperationsMetricsSnapshot {
  scope: {
    tenantId: string;
    projectId: string | null;
    environmentId: string | null;
    legacyDefault: boolean;
  };
}

export type OperationalIncidentType =
  | "dead_job"
  | "expired_lease"
  | "stalled_workflow"
  | "unresolved_tool_effect"
  | "pending_human_wait"
  | "approval_stuck"
  | "evaluation_cleanup_failed"
  | "evaluation_stale_lease"
  | "webhook_dead"
  | "budget_exhausted";

export interface OperationalIncidentCorrelation {
  runId?: string;
  workflowRunId?: string;
  sessionId?: string;
  requestId?: string;
  stepId?: string;
  approvalId?: string;
  effectScope?: string;
  effectKey?: string;
  workerLeaseOwner?: string;
}

export interface OperationalIncidentLinks {
  timelineId?: string;
  filteredView: string;
}

export interface OperationalIncident {
  type: OperationalIncidentType;
  operation: string;
  mode: string;
  status: string;
  ageSeconds: number;
  resource: { kind: string; id: string };
  correlation: OperationalIncidentCorrelation;
  links: OperationalIncidentLinks;
}

export interface OperationalIncidentFilters {
  operation?: string;
  incidentType?: string;
  minAgeSeconds?: number;
  limit?: number;
}

export interface OperationalIncidentLookupMatch {
  type: string;
  id: string;
  operation: string;
  mode: string;
  status: string | null;
  timelineId: string | null;
  resource: { kind: string; id: string };
  correlation: OperationalIncidentCorrelation;
  links: OperationalIncidentLinks;
}

export interface OperationalIncidentLookupResult {
  query: string;
  requestId: string;
  matches: OperationalIncidentLookupMatch[];
  resolved: string | null;
}

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

export class BudgetExhaustedError extends Error {
  readonly code = "BUDGET_EXHAUSTED";
  readonly details: Record<string, unknown>;

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "BudgetExhaustedError";
    this.details = details;
  }
}

const EMPTY_BY_KIND = (): Record<string, number> & {
  model: number;
  execution: number;
  external: number;
} => ({ model: 0, execution: 0, external: 0 });

export async function workspaceSpendUsdInWindow(
  db: Database,
  tenantId: string,
  windowDays = 30,
  now: Date = new Date(),
): Promise<number> {
  const days = normalizeDayWindow(windowDays);
  const row = await db.one<Record<string, unknown>>(
    `/* ops:spend-window */
     select coalesce(sum(cost_usd), 0) as total
     from usage_cost_records
     where tenant_id = $1
       and created_at >= $2::timestamptz - ($3::int * interval '1 day')`,
    [tenantId, now.toISOString(), days],
  );
  return roundNumber(toNonNegativeNumber(row?.total, 0));
}

async function computeBudgetSummary(
  db: Database,
  config: OperationsBudgetConfig | undefined,
  tenantId: string,
  now: Date,
): Promise<BudgetSummary> {
  const nowIso = now.toISOString();
  const quotaRow = await db.one<Record<string, unknown>>(
    `/* ops:budget-quota */
     select max_spend_usd, spend_window_days
     from tenant_quotas
     where tenant_id = $1`,
    [tenantId],
  );
  const windowDays = normalizeDayWindow(quotaRow?.spend_window_days);
  const [usageRows, usage24hRow] = await Promise.all([
    db.query<Record<string, unknown>>(
      `/* ops:budget-usage-by-kind */
       select kind, coalesce(sum(cost_usd), 0)::float8 as total, count(*)::int as records
       from usage_cost_records
       where tenant_id = $1
         and created_at >= $2::timestamptz - ($3::int * interval '1 day')
       group by kind`,
      [tenantId, nowIso, windowDays],
    ),
    db.one<Record<string, unknown>>(
      `/* ops:budget-usage-24h */
       select coalesce(sum(cost_usd), 0)::float8 as total
       from usage_cost_records
       where tenant_id = $1
         and created_at >= $2::timestamptz - interval '24 hours'`,
      [tenantId, nowIso],
    ),
  ]);
  let limitUsd: number | null = null;
  let limitSource: BudgetSummary["limitSource"] = "none";
  const quotaLimit = safeOptionalBudget(quotaRow?.max_spend_usd);
  if (quotaLimit !== null) {
    limitUsd = quotaLimit;
    limitSource = "tenant_quota";
  } else {
    const configLimit = safeOptionalBudget(config?.model?.workspaceBudgetUsd);
    if (configLimit !== null) {
      limitUsd = configLimit;
      limitSource = "config";
    }
  }

  const byKind = EMPTY_BY_KIND();
  for (const row of usageRows) {
    const kind = typeof row.kind === "string" ? row.kind : "";
    const total = toNonNegativeNumber(row.total, 0);
    if (kind === "model" || kind === "execution" || kind === "external") {
      byKind[kind] = roundNumber(byKind[kind] + total);
    }
  }
  const spendUsd = roundNumber(byKind.model + byKind.execution + byKind.external);
  const spend24hUsd = roundNumber(toNonNegativeNumber(usage24hRow?.total, 0));
  const exhausted = limitUsd !== null && spendUsd >= limitUsd;
  const remainingUsd = limitUsd === null ? null : roundNumber(Math.max(0, limitUsd - spendUsd));
  const utilization =
    limitUsd === null
      ? null
      : limitUsd > 0
        ? roundNumber(spendUsd / limitUsd)
        : exhausted
          ? 1
          : 0;

  return {
    limitUsd,
    spendUsd,
    remainingUsd,
    remaining: remainingUsd,
    exhausted,
    utilization,
    utilizationRatio: utilization,
    windowDays,
    spend24hUsd,
    byKind,
    limitSource,
  };
}

export async function resolveTenantBudget(
  db: Database,
  config: OperationsBudgetConfig | undefined,
  tenantId: string,
): Promise<BudgetSummary> {
  return computeBudgetSummary(db, config, tenantId, new Date());
}

export async function assertTenantBudgetAvailable(
  db: Database,
  config: OperationsBudgetConfig | undefined,
  tenantId: string,
  input: { projectId?: string; environmentId?: string; additionalUsd?: number } = {},
): Promise<void> {
  const budget = await resolveTenantBudget(db, config, tenantId);
  if (budget.limitUsd === null) return;
  const additionalUsd = toNonNegativeNumber(input.additionalUsd, 0);
  const projectedSpend = budget.spendUsd + additionalUsd;
  if (projectedSpend < budget.limitUsd) return;
  throw new BudgetExhaustedError(
    `tenant budget exhausted: spend $${budget.spendUsd.toFixed(2)} of $${budget.limitUsd.toFixed(2)} over ${budget.windowDays} day(s)`,
    {
      tenantId,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.environmentId !== undefined ? { environmentId: input.environmentId } : {}),
      limitUsd: budget.limitUsd,
      spendUsd: budget.spendUsd,
      additionalUsd,
      remainingUsd: budget.remainingUsd,
      utilization: budget.utilization,
      windowDays: budget.windowDays,
      limitSource: budget.limitSource,
    },
  );
}

// ---------------------------------------------------------------------------
// Metric samples
// ---------------------------------------------------------------------------

export async function recordOperationMetricSample(
  db: Database,
  input: OperationMetricSampleInput,
): Promise<OperationMetricSample> {
  const tenantId = String(input.tenantId ?? "").trim();
  if (!tenantId) throw new TypeError("tenantId is required");
  const operation = normalizeOperationLabel(input.operation);
  const mode = normalizeModeLabel(input.mode, "unknown");
  const resultClass = normalizeResultClassLabel(input.resultClass, "ok");
  const durationMs =
    input.durationMs === null || input.durationMs === undefined
      ? null
      : toNumber(input.durationMs, Number.NaN);
  const normalizedDuration =
    durationMs !== null && Number.isFinite(durationMs) && durationMs >= 0
      ? roundNumber(durationMs, 3)
      : null;
  const value =
    input.value === null || input.value === undefined
      ? null
      : toNumber(input.value, Number.NaN);
  const normalizedValue =
    value !== null && Number.isFinite(value) ? roundNumber(value, 6) : null;

  const row = await db.one<Record<string, unknown>>(
    `/* ops:record-metric-sample */
     insert into operation_metric_samples(tenant_id, operation, mode, result_class, duration_ms, value)
     values ($1, $2, $3, $4, $5, $6)
     returning id::text as id, tenant_id, operation, mode, result_class, duration_ms, value, created_at`,
    [tenantId, operation, mode, resultClass, normalizedDuration, normalizedValue],
  );
  return {
    ...(row?.id != null ? { id: String(row.id) } : {}),
    tenantId,
    operation,
    mode,
    resultClass,
    durationMs: normalizedDuration,
    value: normalizedValue,
    ...(row?.created_at != null ? { createdAt: iso(row.created_at) ?? undefined } : {}),
  };
}

// ---------------------------------------------------------------------------
// Worker heartbeats
// ---------------------------------------------------------------------------

function storedToken(value: unknown, fallback: string, maxLength = 128): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  let cleaned = "";
  for (const character of trimmed) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) continue;
    cleaned += character;
  }
  const safe = cleaned.slice(0, maxLength);
  return safe || fallback;
}

function serializeWorkerHeartbeat(row: Record<string, unknown>, now: Date): WorkerHeartbeat {
  const heartbeatAt = iso(row.heartbeat_at) ?? now.toISOString();
  const startedAt = iso(row.started_at) ?? heartbeatAt;
  const heartbeatMs = timestampMs(row.heartbeat_at);
  const ageSeconds = roundNumber(Math.max(0, (now.getTime() - heartbeatMs) / 1000), 3);
  const state = storedToken(row.state, "running", 64);
  const stale = now.getTime() - heartbeatMs >= WORKER_HEARTBEAT_TTL_SECONDS * 1000;
  return {
    workerId: storedToken(row.worker_id, "unknown"),
    workerKind: storedToken(row.worker_kind, "unknown", 64),
    mode: storedToken(row.mode, "unknown", 64),
    capacity: toInt(row.capacity, 0),
    active: toInt(row.active, 0),
    state,
    startedAt,
    heartbeatAt,
    ageSeconds,
    stale,
    live: !stale && state !== "stopped",
  };
}

export async function heartbeatWorker(
  db: Database,
  input: WorkerHeartbeatInput,
): Promise<WorkerHeartbeat> {
  const workerId = storedToken(input.workerId, "");
  if (!workerId) throw new TypeError("workerId is required");
  const workerKind = storedToken(input.workerKind, "unknown", 64);
  const mode = storedToken(input.mode, "unknown", 64);
  const capacity = toInt(input.capacity, 1);
  const active = toInt(input.active, 0);
  const state = storedToken(input.state, "running", 64);
  const row = await db.one<Record<string, unknown>>(
    `/* ops:heartbeat-upsert */
     insert into worker_heartbeats(worker_id, worker_kind, mode, capacity, active, state)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (worker_id) do update set
       worker_kind = excluded.worker_kind,
       mode = excluded.mode,
       capacity = excluded.capacity,
       active = excluded.active,
       state = excluded.state,
       heartbeat_at = now()
     returning *`,
    [workerId, workerKind, mode, capacity, active, state],
  );
  const now = new Date();
  if (row) return serializeWorkerHeartbeat(row, now);
  return {
    workerId,
    workerKind,
    mode,
    capacity,
    active,
    state,
    startedAt: now.toISOString(),
    heartbeatAt: now.toISOString(),
    ageSeconds: 0,
    stale: false,
    live: state !== "stopped",
  };
}

export async function markWorkerStopped(
  db: Database,
  workerId: string,
): Promise<WorkerHeartbeat | undefined> {
  const id = storedToken(workerId, "");
  if (!id) return undefined;
  const row = await db.one<Record<string, unknown>>(
    `/* ops:heartbeat-stop */
     update worker_heartbeats
     set state = 'stopped', active = 0
     where worker_id = $1
     returning *`,
    [id],
  );
  return row ? serializeWorkerHeartbeat(row, new Date()) : undefined;
}

export async function listWorkerHeartbeats(
  db: Database,
  options: { now?: Date } = {},
): Promise<WorkerHeartbeat[]> {
  const now = resolveNow(options.now);
  const rows = await db.query<Record<string, unknown>>(
    `/* ops:worker-heartbeats */
     select worker_id, worker_kind, mode, capacity, active, state, started_at, heartbeat_at
     from worker_heartbeats
     order by heartbeat_at desc, worker_id asc`,
  );
  return rows.map((row) => serializeWorkerHeartbeat(row, now));
}

export function aggregateWorkerCapacity(
  heartbeats: readonly WorkerHeartbeat[],
  now: Date = new Date(),
): WorkerCapacitySummary {
  const groupMap = new Map<string, WorkerCapacityGroup>();
  let liveWorkers = 0;
  let staleWorkers = 0;
  let capacity = 0;
  let active = 0;

  for (const heartbeat of heartbeats) {
    const kind = heartbeat.workerKind;
    const mode = heartbeat.mode;
    const key = `${kind}\u0000${mode}`;
    const group =
      groupMap.get(key) ??
      ({
        kind,
        mode,
        workers: 0,
        liveWorkers: 0,
        staleWorkers: 0,
        capacity: 0,
        active: 0,
        saturation: 0,
        saturationRatio: 0,
      } satisfies WorkerCapacityGroup);
    group.workers += 1;
    if (heartbeat.stale) {
      group.staleWorkers += 1;
      staleWorkers += 1;
    }
    if (heartbeat.live) {
      group.liveWorkers += 1;
      group.capacity += heartbeat.capacity;
      group.active += heartbeat.active;
      liveWorkers += 1;
      capacity += heartbeat.capacity;
      active += heartbeat.active;
    }
    groupMap.set(key, group);
  }

  const groups = [...groupMap.values()]
    .map((group) => {
      const saturation = group.capacity > 0 ? roundNumber(group.active / group.capacity) : 0;
      return { ...group, saturation, saturationRatio: saturation };
    })
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.mode.localeCompare(b.mode));
  const saturation = capacity > 0 ? roundNumber(active / capacity) : 0;
  return {
    now: now.toISOString(),
    ttlSeconds: WORKER_HEARTBEAT_TTL_SECONDS,
    liveWorkers,
    staleWorkers,
    stale: staleWorkers,
    totalWorkers: heartbeats.length,
    capacity,
    active,
    activeLeases: active,
    saturation,
    saturationRatio: saturation,
    groups,
    byKind: groups,
  };
}

// ---------------------------------------------------------------------------
// Operational health
// ---------------------------------------------------------------------------

const DEFAULT_EVALUATION_LIMITS: EvaluationQueueLimits = {
  maxConcurrentRuns: 4,
  maxConcurrentTrials: 32,
  maxCostUsdPerDay: null,
  reservedInteractiveSlots: 0,
  paused: false,
};

function accumulateByStatus(
  rows: Array<Record<string, unknown>>,
  field = "status",
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const row of rows) {
    const key = typeof row[field] === "string" && row[field] ? String(row[field]) : "unknown";
    result[key] = (result[key] ?? 0) + toInt(row.count, 0);
  }
  return result;
}

function maxByKind(rows: Array<Record<string, unknown>>): {
  byKind: Record<string, number>;
  oldestByKind: Record<string, number>;
  pending: number;
  oldestSeconds: number;
} {
  const byKind: Record<string, number> = {};
  const oldestByKind: Record<string, number> = {};
  let pending = 0;
  let oldestSeconds = 0;
  for (const row of rows) {
    const kind = humanWaitKindLabel(row.kind);
    const count = toInt(row.count, 0);
    const oldest = roundNumber(toNonNegativeNumber(row.oldest_seconds, 0), 3);
    if (count <= 0 && oldest <= 0) continue;
    byKind[kind] = (byKind[kind] ?? 0) + count;
    oldestByKind[kind] = Math.max(oldestByKind[kind] ?? 0, oldest);
    pending += count;
    oldestSeconds = Math.max(oldestSeconds, oldest);
  }
  return { byKind, oldestByKind, pending, oldestSeconds };
}

function parseEvaluationLimits(row: Record<string, unknown> | undefined): EvaluationQueueLimits {
  if (!row) return { ...DEFAULT_EVALUATION_LIMITS };
  return {
    maxConcurrentRuns: Math.max(1, toInt(row.max_concurrent_runs, DEFAULT_EVALUATION_LIMITS.maxConcurrentRuns)),
    maxConcurrentTrials: Math.max(
      1,
      toInt(row.max_concurrent_trials, DEFAULT_EVALUATION_LIMITS.maxConcurrentTrials),
    ),
    maxCostUsdPerDay:
      row.max_cost_usd_per_day === null || row.max_cost_usd_per_day === undefined
        ? null
        : toNonNegativeNumber(row.max_cost_usd_per_day, 0),
    reservedInteractiveSlots: toInt(
      row.reserved_interactive_slots,
      DEFAULT_EVALUATION_LIMITS.reservedInteractiveSlots,
    ),
    paused: row.paused === true,
  };
}

export async function getOperationsHealth(
  db: Database,
  scope: OperationsScope,
  options: {
    now?: Date;
    windowSeconds?: number;
    config?: ServerConfig | OperationsBudgetConfig;
  } = {},
): Promise<OperationsHealth> {
  const resolvedScope = {
    tenantId: String(scope.tenantId),
    projectId: scope.projectId ?? null,
    environmentId: scope.environmentId ?? null,
    legacyDefault: scope.legacyDefault === true,
  };
  const now = resolveNow(options.now);
  const nowIso = now.toISOString();
  const windowSeconds = clampWindowSeconds(options.windowSeconds);
  const sv = scopeValues(resolvedScope);
  const scopedNow = [...sv, nowIso];

  const [
    runStatusRows,
    outboxRow,
    workflowRunRows,
    workflowOutboxRow,
    workflowWaitResponseRow,
    workflowExpiredRow,
    leaseFailuresRow,
    approvalRequestRow,
    workflowApprovalRow,
    interactionRows,
    workflowWaitRows,
    orphanWorkflowApprovalRow,
    toolEffectRows,
    toolEffectStaleRow,
    providerLatencyRow,
    providerLatencyByClassRows,
    cancellationsRow,
    workflowCancellationsRow,
    evaluationCancellationsRow,
    evaluationRunRow,
    evaluationTrialRow,
    evaluationReservationRow,
    evaluationLimitsRow,
    knowledgeJobsRow,
    knowledgeDocumentsRow,
    knowledgeWebhookRow,
    knowledgeExpiredRow,
    webhookRow,
    heartbeats,
    budget,
  ] = await Promise.all([
    db.query<Record<string, unknown>>(
      `/* ops:health-runs-by-status */
       select r.status as status, count(*)::int as count,
              coalesce(max(extract(epoch from ($5::timestamptz - r.created_at))), 0)::float8 as oldest_seconds
       from runs r
       where ${scopeWhere("r", 1)}
       group by r.status`,
      scopedNow,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-outbox */
       select
         count(*) filter (where o.status = 'pending')::int as pending,
         count(*) filter (where o.status = 'running')::int as running,
         count(*) filter (where o.status = 'dead')::int as dead,
         count(*) filter (where o.status = 'done')::int as done,
         coalesce(max(extract(epoch from ($5::timestamptz - o.created_at))) filter (where o.status = 'pending'), 0)::float8 as oldest_pending_seconds,
         coalesce(max(extract(epoch from ($5::timestamptz - o.created_at))) filter (where o.status = 'running'), 0)::float8 as oldest_running_seconds,
         count(*) filter (where o.status = 'running' and o.lease_expires_at is not null and o.lease_expires_at <= $5::timestamptz)::int as expired_leases,
         count(*) filter (where o.status = 'pending' and o.available_at <= $5::timestamptz)::int as ready
       from outbox_jobs o
       join runs r on r.id = o.run_id and r.tenant_id = o.tenant_id
       where o.tenant_id = $1 and ${scopeWhere("r", 1)}`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:health-workflow-runs */
       select wr.status as status, count(*)::int as count,
              coalesce(max(extract(epoch from ($5::timestamptz - wr.created_at))) filter (where wr.status = 'queued'), 0)::float8 as oldest_queued_seconds,
              coalesce(max(extract(epoch from ($5::timestamptz - wr.created_at))) filter (where wr.status = 'queued'), 0)::float8 as oldest_pending_seconds,
              coalesce(max(extract(epoch from ($5::timestamptz - wr.updated_at))) filter (where wr.status = 'running'), 0)::float8 as oldest_running_seconds
       from workflow_runs wr
       where ${scopeWhere("wr", 1)}
       group by wr.status`,
      scopedNow,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-workflow-outbox */
       select
         count(*) filter (where o.status = 'pending')::int as pending,
         count(*) filter (where o.status = 'running')::int as running,
         count(*) filter (where o.status = 'dead')::int as dead,
         count(*) filter (where o.status = 'done')::int as done,
         coalesce(max(extract(epoch from ($5::timestamptz - o.created_at))) filter (where o.status = 'pending'), 0)::float8 as oldest_pending_seconds,
         count(*) filter (where o.status = 'pending' and o.available_at <= $5::timestamptz)::int as ready,
         count(*) filter (where o.status in ('pending', 'running') and o.updated_at <= $5::timestamptz - interval '60 seconds')::int as stalled
       from workflow_outbox o
       join workflow_runs wr on wr.id = o.run_id and wr.tenant_id = o.tenant_id
       where o.tenant_id = $1 and ${scopeWhere("wr", 1)}`,
      scopedNow,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-workflow-wait-responses */
       select
         count(*) filter (where w.status = 'pending')::int as pending,
         count(*) filter (where w.status = 'delivered')::int as delivered,
         count(*) filter (where w.status = 'stale')::int as stale,
         count(*) filter (where w.status = 'failed')::int as failed,
         coalesce(max(extract(epoch from ($5::timestamptz - w.created_at))) filter (where w.status = 'pending'), 0)::float8 as oldest_pending_seconds
       from workflow_wait_responses w
       join workflow_runs wr on wr.id = w.run_id and wr.tenant_id = w.tenant_id
       where w.tenant_id = $1 and ${scopeWhere("wr", 1)}`,
      scopedNow,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-workflow-expired-leases */
       select count(*)::int as count
       from workflow_runs wr
       where ${scopeWhere("wr", 1)}
         and wr.status in ('queued', 'running')
         and wr.worker_lease_expires_at is not null
         and wr.worker_lease_expires_at <= $5::timestamptz`,
      scopedNow,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-lease-failures */
       select
         count(*) filter (
           where e.type in ('run.claim_lost', 'run.worker_crash')
              or (e.type = 'run.retrying' and coalesce(e.data->>'reason', '') = 'expired_worker_lease')
         )::int as failures,
         count(*) filter (where e.type = 'run.retrying')::int as retries
       from run_events e
       join runs r on r.id = e.run_id and r.tenant_id = e.tenant_id
       where e.tenant_id = $1 and ${scopeWhere("r", 1)}
         and e.created_at >= $5::timestamptz - ($6::float8 * interval '1 second')`,
      [...scopedNow, windowSeconds],
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-approval-requests */
       select count(*)::int as pending,
              coalesce(max(extract(epoch from ($5::timestamptz - ar.created_at))), 0)::float8 as oldest_pending_seconds
       from approval_requests ar
       join runs r on r.id = ar.run_id and r.tenant_id = ar.tenant_id
       where ar.tenant_id = $1 and ${scopeWhere("r", 1)} and ar.status = 'pending'`,
      scopedNow,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-workflow-approvals */
       select count(*)::int as pending,
              coalesce(max(extract(epoch from ($5::timestamptz - a.created_at))), 0)::float8 as oldest_pending_seconds
       from workflow_action_approvals a
       join workflow_runs wr on wr.id = a.run_id and wr.tenant_id = a.tenant_id
         and ${scopeWhere("wr", 1)}
       where a.tenant_id = $1 and a.status = 'pending'`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:health-interactions */
       select i.kind as kind, count(*)::int as count,
              coalesce(max(extract(epoch from ($5::timestamptz - i.created_at))), 0)::float8 as oldest_seconds
       from interaction_requests i
       where i.tenant_id = $1 and i.status = 'pending'
         and (
           (
             i.run_id is not null
             and exists (
               select 1 from runs r
               where r.id = i.run_id and r.tenant_id = i.tenant_id and ${scopeWhere("r", 1)}
             )
           )
           or (
             i.run_id is null
             and i.session_id is not null
             and exists (
               select 1 from sessions s
               where s.session_id = i.session_id and s.tenant_id = i.tenant_id and ${scopeWhere("s", 1)}
             )
           )
         )
       group by i.kind`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:health-workflow-waits */
       select w.kind as kind, count(*)::int as count,
              coalesce(max(extract(epoch from ($5::timestamptz - w.created_at))), 0)::float8 as oldest_seconds
       from workflow_run_waits w
       join workflow_runs wr on wr.id = w.run_id and wr.tenant_id = w.tenant_id
       where w.tenant_id = $1 and ${scopeWhere("wr", 1)}
         and w.status = 'pending' and w.kind <> 'timer'
       group by w.kind`,
      scopedNow,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-orphan-workflow-approvals */
       select count(*)::int as pending,
              coalesce(max(extract(epoch from ($5::timestamptz - a.created_at))), 0)::float8 as oldest_seconds
       from workflow_action_approvals a
       join workflow_runs wr on wr.id = a.run_id and wr.tenant_id = a.tenant_id
         and ${scopeWhere("wr", 1)}
       where a.tenant_id = $1 and a.status = 'pending'
         and (
           a.wait_id is null
           or not exists (
             select 1 from workflow_run_waits w
             where w.id = a.wait_id and w.tenant_id = a.tenant_id
               and w.status = 'pending' and w.kind <> 'timer'
           )
         )`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:health-tool-effects */
       select te.status as status, count(*)::int as count
       from tool_effects te
       where te.tenant_id = $1
         and (
           exists (
             select 1 from runs r
             where r.id = split_part(te.key, ':', 1) and r.tenant_id = te.tenant_id
               and ${scopeWhere("r", 1)}
           )
           or exists (
             select 1 from workflow_runs wr
             where wr.id = split_part(te.key, ':', 1) and wr.tenant_id = te.tenant_id
               and ${scopeWhere("wr", 1)}
           )
         )
       group by te.status`,
      sv,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-tool-effects-stale */
       select count(*)::int as stale
       from tool_effects te
       where te.tenant_id = $1 and te.status = 'in_progress'
         and (
           (te.lease_expires_at is not null and te.lease_expires_at <= $5::timestamptz)
           or (te.lease_expires_at is null and te.updated_at <= $5::timestamptz - interval '5 minutes')
         )
         and (
           exists (
             select 1 from runs r
             where r.id = split_part(te.key, ':', 1) and r.tenant_id = te.tenant_id
               and ${scopeWhere("r", 1)}
           )
           or exists (
             select 1 from workflow_runs wr
             where wr.id = split_part(te.key, ':', 1) and wr.tenant_id = te.tenant_id
               and ${scopeWhere("wr", 1)}
           )
         )`,
      scopedNow,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-provider-latency */
       select count(*)::int as samples,
              coalesce(sum(s.duration_ms), 0)::float8 as sum_ms,
              coalesce(avg(s.duration_ms), 0)::float8 as avg_ms,
              coalesce(percentile_cont(0.95) within group (order by s.duration_ms), 0)::float8 as p95_ms
       from operation_metric_samples s
       where s.tenant_id = $1
         and s.created_at >= $2::timestamptz - ($3::float8 * interval '1 second')
         and s.duration_ms is not null
         and (s.operation like 'provider%' or s.operation like 'model%' or s.operation like 'llm%' or s.operation = 'completion')`,
      [resolvedScope.tenantId, nowIso, windowSeconds],
    ),
    db.query<Record<string, unknown>>(
      `/* ops:health-provider-latency-by-class */
       select s.result_class as result_class, count(*)::int as samples,
              coalesce(sum(s.duration_ms), 0)::float8 as sum_ms,
              coalesce(avg(s.duration_ms), 0)::float8 as avg_ms,
              coalesce(percentile_cont(0.95) within group (order by s.duration_ms), 0)::float8 as p95_ms
       from operation_metric_samples s
       where s.tenant_id = $1
         and s.created_at >= $2::timestamptz - ($3::float8 * interval '1 second')
         and s.duration_ms is not null
         and (s.operation like 'provider%' or s.operation like 'model%' or s.operation like 'llm%' or s.operation = 'completion')
       group by s.result_class
       order by s.result_class asc`,
      [resolvedScope.tenantId, nowIso, windowSeconds],
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-cancellations */
       select
         count(*) filter (where r.status = 'cancelled' and r.updated_at >= $5::timestamptz - interval '24 hours')::int as cancelled,
         count(*) filter (where r.created_at >= $5::timestamptz - interval '24 hours')::int as total
       from runs r
       where ${scopeWhere("r", 1)}`,
      scopedNow,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-workflow-cancellations */
       select count(*)::int as count
       from workflow_runs wr
       where ${scopeWhere("wr", 1)}
         and wr.status = 'cancelled'
         and coalesce(wr.cancelled_at, wr.updated_at) >= $5::timestamptz - interval '24 hours'`,
      scopedNow,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-evaluation-cancellations */
       select count(*)::int as count
       from evaluation_runs r
       where ${scopeWhere("r", 1)}
         and r.status = 'cancelled'
         and coalesce(r.cancelled_at, r.updated_at) >= $5::timestamptz - interval '24 hours'`,
      scopedNow,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-evaluation-runs */
       select
         count(*) filter (where r.status = 'queued')::int as queued_runs,
         count(*) filter (where r.status = 'running')::int as running_runs,
         count(*) filter (
           where r.status in ('queued', 'running')
             and r.lease_owner is not null and r.lease_expires_at is not null
             and r.lease_expires_at > $5::timestamptz
         )::int as active_leases,
         count(*) filter (
           where r.status in ('queued', 'running')
             and r.lease_expires_at is not null and r.lease_expires_at <= $5::timestamptz
         )::int as stale_leases,
         count(*) filter (where r.status in ('completed', 'failed', 'cancelled') and r.cleanup_status = 'pending')::int as cleanup_pending,
         count(*) filter (where r.cleanup_status = 'failed')::int as cleanup_failed,
         coalesce(max(extract(epoch from ($5::timestamptz - r.created_at))) filter (where r.status = 'queued'), 0)::float8 as oldest_queued_seconds
       from evaluation_runs r
       where ${scopeWhere("r", 1)}`,
      scopedNow,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-evaluation-trials */
       select
         count(*) filter (where t.status = 'pending')::int as pending_trials,
         count(*) filter (where t.status = 'running')::int as running_trials
       from evaluation_trials t
       join evaluation_runs r on r.id = t.run_id and r.tenant_id = t.tenant_id
       where t.tenant_id = $1 and ${scopeWhere("r", 1)}`,
      sv,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-evaluation-reservations */
       select
         count(*) filter (where res.status = 'settled')::int as settled_reservations,
         coalesce(sum(res.reserved_usd) filter (where res.status = 'reserved'), 0)::float8 as active_reservations_usd
       from evaluation_cost_reservations res
       join evaluation_runs r on r.id = res.evaluation_run_id and r.tenant_id = res.tenant_id
       where res.tenant_id = $1 and ${scopeWhere("r", 1)}`,
      sv,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-evaluation-limits */
       select tenant_id, max_concurrent_runs, max_concurrent_trials, max_cost_usd_per_day,
              reserved_interactive_slots, paused
       from evaluation_queue_limits
       where tenant_id = $1`,
      [resolvedScope.tenantId],
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-knowledge-jobs */
       select
         count(*) filter (where j.status = 'pending')::int as pending,
         count(*) filter (where j.status = 'running')::int as running,
         count(*) filter (where j.status = 'dead')::int as dead,
         coalesce(max(extract(epoch from ($5::timestamptz - j.created_at))) filter (where j.status = 'pending'), 0)::float8 as oldest_pending_seconds
       from knowledge_jobs j
       join knowledge_bases kb on kb.id = j.kb_id and kb.tenant_id = j.tenant_id
       where j.tenant_id = $1 and ${scopeWhere("kb", 1)}`,
      scopedNow,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-knowledge-documents */
       select count(*)::int as failed
       from knowledge_documents d
       join knowledge_bases kb on kb.id = d.kb_id and kb.tenant_id = d.tenant_id
       where d.tenant_id = $1 and ${scopeWhere("kb", 1)} and d.status = 'failed'`,
      sv,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-knowledge-webhooks */
       select
         count(*) filter (where d.status = 'pending')::int as pending,
         count(*) filter (where d.status = 'running')::int as running,
         count(*) filter (where d.status = 'dead')::int as dead,
         coalesce(max(extract(epoch from ($5::timestamptz - d.created_at))) filter (where d.status = 'pending'), 0)::float8 as oldest_pending_seconds
       from knowledge_webhook_deliveries d
       join knowledge_webhooks kw on kw.id = d.webhook_id and kw.tenant_id = d.tenant_id
       join knowledge_bases kb on kb.id = kw.kb_id and kb.tenant_id = kw.tenant_id
       where d.tenant_id = $1 and ${scopeWhere("kb", 1)}`,
      scopedNow,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-knowledge-expired-leases */
       select count(*)::int as count
       from knowledge_jobs j
       join knowledge_bases kb on kb.id = j.kb_id and kb.tenant_id = j.tenant_id
       where j.tenant_id = $1 and ${scopeWhere("kb", 1)}
         and j.status = 'running'
         and j.lease_expires_at is not null and j.lease_expires_at <= $5::timestamptz`,
      scopedNow,
    ),
    db.one<Record<string, unknown>>(
      `/* ops:health-webhooks */
       select
         count(*) filter (where d.status = 'pending')::int as pending,
         count(*) filter (where d.status = 'delivering')::int as delivering,
         count(*) filter (where d.status = 'retrying')::int as retrying,
         count(*) filter (where d.status = 'dead')::int as dead,
         count(*) filter (where d.status = 'delivered')::int as delivered,
         coalesce(max(extract(epoch from ($5::timestamptz - d.created_at))) filter (where d.status in ('pending', 'retrying')), 0)::float8 as oldest_pending_seconds,
         count(*) filter (
           where d.status = 'delivering' and d.lease_expires_at is not null and d.lease_expires_at <= $5::timestamptz
         )::int as stale_leases
       from webhook_deliveries d
       join webhook_endpoints e on e.id = d.endpoint_id and e.tenant_id = d.tenant_id
       where d.tenant_id = $1 and ${scopeWhere("e", 1)}`,
      scopedNow,
    ),
    listWorkerHeartbeats(db, { now }),
    computeBudgetSummary(db, options.config, resolvedScope.tenantId, now),
  ]);

  const runByStatus = accumulateByStatus(runStatusRows);
  const agentRuns: AgentRunQueueHealth = {
    total: Object.values(runByStatus).reduce((sum, count) => sum + count, 0),
    queued: runByStatus.queued ?? 0,
    running: runByStatus.running ?? 0,
    completed: runByStatus.completed ?? 0,
    failed: runByStatus.failed ?? 0,
    cancelled: runByStatus.cancelled ?? 0,
    byStatus: runByStatus,
  };
  const outbox: AgentOutboxHealth = {
    pending: toInt(outboxRow?.pending, 0),
    running: toInt(outboxRow?.running, 0),
    dead: toInt(outboxRow?.dead, 0),
    done: toInt(outboxRow?.done, 0),
    oldestPendingSeconds: roundNumber(toNonNegativeNumber(outboxRow?.oldest_pending_seconds, 0), 3),
    oldestRunningSeconds: roundNumber(toNonNegativeNumber(outboxRow?.oldest_running_seconds, 0), 3),
    expiredLeases: toInt(outboxRow?.expired_leases, 0),
    ready: toInt(outboxRow?.ready, 0),
  };

  const workflowByStatus = accumulateByStatus(workflowRunRows);
  let workflowOldestQueued = 0;
  let workflowOldestPending = 0;
  let workflowOldestRunning = 0;
  for (const row of workflowRunRows) {
    const status = typeof row.status === "string" ? row.status : "";
    if (status === "queued") {
      workflowOldestQueued = Math.max(
        workflowOldestQueued,
        toNonNegativeNumber(row.oldest_queued_seconds ?? row.oldest_pending_seconds, 0),
      );
      workflowOldestPending = Math.max(
        workflowOldestPending,
        toNonNegativeNumber(row.oldest_pending_seconds ?? row.oldest_queued_seconds, 0),
      );
    }
    if (status === "running") {
      workflowOldestRunning = Math.max(
        workflowOldestRunning,
        toNonNegativeNumber(row.oldest_running_seconds, 0),
      );
    }
    // Waiting runs are awaiting human/timer input, never worker queue age.
  }
  const workflowRuns: WorkflowRunQueueHealth = {
    total: Object.values(workflowByStatus).reduce((sum, count) => sum + count, 0),
    queued: workflowByStatus.queued ?? 0,
    running: workflowByStatus.running ?? 0,
    waiting: workflowByStatus.waiting ?? 0,
    completed: workflowByStatus.completed ?? 0,
    failed: workflowByStatus.failed ?? 0,
    cancelled: workflowByStatus.cancelled ?? 0,
    oldestQueuedSeconds: roundNumber(workflowOldestQueued, 3),
    oldestPendingSeconds: roundNumber(workflowOldestPending, 3),
    oldestRunningSeconds: roundNumber(workflowOldestRunning, 3),
    byStatus: workflowByStatus,
  };
  const workflowOutbox: WorkflowOutboxHealth = {
    pending: toInt(workflowOutboxRow?.pending, 0),
    running: toInt(workflowOutboxRow?.running, 0),
    dead: toInt(workflowOutboxRow?.dead, 0),
    done: toInt(workflowOutboxRow?.done, 0),
    oldestPendingSeconds: roundNumber(
      toNonNegativeNumber(workflowOutboxRow?.oldest_pending_seconds, 0),
      3,
    ),
    ready: toInt(workflowOutboxRow?.ready, 0),
    stalled: toInt(workflowOutboxRow?.stalled, 0),
  };
  const workflowWaitResponses: WorkflowWaitResponseHealth = {
    pending: toInt(workflowWaitResponseRow?.pending, 0),
    delivered: toInt(workflowWaitResponseRow?.delivered, 0),
    stale: toInt(workflowWaitResponseRow?.stale, 0),
    failed: toInt(workflowWaitResponseRow?.failed, 0),
    oldestPendingSeconds: roundNumber(
      toNonNegativeNumber(workflowWaitResponseRow?.oldest_pending_seconds, 0),
      3,
    ),
  };
  const queues: OperationsQueues = {
    agentRuns,
    outbox,
    workflowRuns,
    workflowOutbox,
    workflowWaitResponses,
  };

  const evaluationLimits = parseEvaluationLimits(evaluationLimitsRow);
  const evaluationCapacity = Math.max(
    0,
    evaluationLimits.maxConcurrentRuns - evaluationLimits.reservedInteractiveSlots,
  );
  const evaluations: EvaluationOperationsHealth = {
    queuedRuns: toInt(evaluationRunRow?.queued_runs, 0),
    runningRuns: toInt(evaluationRunRow?.running_runs, 0),
    pendingTrials: toInt(evaluationTrialRow?.pending_trials, 0),
    runningTrials: toInt(evaluationTrialRow?.running_trials, 0),
    activeLeases: toInt(evaluationRunRow?.active_leases, 0),
    staleLeases: toInt(evaluationRunRow?.stale_leases, 0),
    cleanupPending: toInt(evaluationRunRow?.cleanup_pending, 0),
    cleanupFailed: toInt(evaluationRunRow?.cleanup_failed, 0),
    settledReservations: toInt(evaluationReservationRow?.settled_reservations, 0),
    activeReservationsUsd: roundNumber(
      toNonNegativeNumber(evaluationReservationRow?.active_reservations_usd, 0),
    ),
    limits: evaluationLimits,
    paused: evaluationLimits.paused,
    reservedInteractiveSlots: evaluationLimits.reservedInteractiveSlots,
    evaluationCapacity,
    oldestQueuedSeconds: roundNumber(
      toNonNegativeNumber(evaluationRunRow?.oldest_queued_seconds, 0),
      3,
    ),
  };

  const expiredOutbox = outbox.expiredLeases;
  const expiredWorkflow = toInt(workflowExpiredRow?.count, 0);
  const expiredEvaluation = evaluations.staleLeases;
  const expiredKnowledge = toInt(knowledgeExpiredRow?.count, 0);
  const leaseFailures = toInt(leaseFailuresRow?.failures, 0);
  const leases: OperationLeaseHealth = {
    expired: expiredOutbox + expiredWorkflow + expiredEvaluation + expiredKnowledge,
    expiredLeases: expiredOutbox + expiredWorkflow + expiredEvaluation + expiredKnowledge,
    expiredOutbox,
    expiredWorkflow,
    expiredEvaluation,
    expiredKnowledge,
    failures: leaseFailures,
    failuresWindow: leaseFailures,
    retriesWindow: toInt(leaseFailuresRow?.retries, 0),
    windowSeconds,
  };

  const approvalPending = toInt(approvalRequestRow?.pending, 0);
  const approvalOldest = roundNumber(
    toNonNegativeNumber(approvalRequestRow?.oldest_pending_seconds, 0),
    3,
  );
  const workflowApprovalPending = toInt(workflowApprovalRow?.pending, 0);
  const workflowApprovalOldest = roundNumber(
    toNonNegativeNumber(workflowApprovalRow?.oldest_pending_seconds, 0),
    3,
  );
  const interactionSummary = maxByKind(interactionRows);

  const approvals: OperationApprovalHealth = {
    pending: approvalPending,
    oldestPendingSeconds: approvalOldest,
    workflowPending: workflowApprovalPending,
    workflowOldestPendingSeconds: workflowApprovalOldest,
    interactionsPending: interactionSummary.pending,
    interactionsOldestPendingSeconds: interactionSummary.oldestSeconds,
  };

  // Human waits exclude timer waits and approvals already represented by a
  // pending workflow wait so summaries never double count.
  const waitSummary = maxByKind(
    workflowWaitRows.filter((row) => String(row.kind ?? "").toLowerCase() !== "timer"),
  );
  const humanByKind: Record<string, number> = {};
  const humanOldestByKind: Record<string, number> = {};
  let humanPending = 0;
  let humanOldest = 0;
  const mergeHuman = (kind: string, count: number, oldest: number) => {
    if (count <= 0 && oldest <= 0) return;
    humanByKind[kind] = (humanByKind[kind] ?? 0) + count;
    humanOldestByKind[kind] = Math.max(humanOldestByKind[kind] ?? 0, oldest);
    humanPending += count;
    humanOldest = Math.max(humanOldest, oldest);
  };
  for (const [kind, count] of Object.entries(waitSummary.byKind)) {
    mergeHuman(kind, count, waitSummary.oldestByKind[kind] ?? 0);
  }
  for (const [kind, count] of Object.entries(interactionSummary.byKind)) {
    mergeHuman(kind, count, interactionSummary.oldestByKind[kind] ?? 0);
  }
  if (approvalPending > 0 || approvalOldest > 0) {
    mergeHuman("approval", approvalPending, approvalOldest);
  }
  const orphanPending = toInt(orphanWorkflowApprovalRow?.pending, 0);
  const orphanOldest = roundNumber(
    toNonNegativeNumber(orphanWorkflowApprovalRow?.oldest_seconds, 0),
    3,
  );
  if (orphanPending > 0 || orphanOldest > 0) {
    mergeHuman("approval", orphanPending, orphanOldest);
  }
  const humanWait: HumanWaitSummary = {
    pending: humanPending,
    oldestSeconds: roundNumber(humanOldest, 3),
    byKind: humanByKind,
    oldestByKind: humanOldestByKind,
  };

  const toolEffectByStatus: Record<string, number> = {
    in_progress: 0,
    completed: 0,
    failed: 0,
    unknown: 0,
  };
  let toolEffectTotal = 0;
  for (const row of toolEffectRows) {
    const status = typeof row.status === "string" && row.status ? row.status : "unknown";
    const count = toInt(row.count, 0);
    toolEffectByStatus[status] = (toolEffectByStatus[status] ?? 0) + count;
    toolEffectTotal += count;
  }
  const toolEffectStale = toInt(toolEffectStaleRow?.stale, 0);
  const toolEffectUnknown = toolEffectByStatus.unknown ?? 0;
  const toolEffects: ToolEffectHealth = {
    total: toolEffectTotal,
    byStatus: toolEffectByStatus,
    unresolved: toolEffectUnknown + toolEffectStale,
    unknown: toolEffectUnknown,
    stale: toolEffectStale,
    failed: toolEffectByStatus.failed ?? 0,
    inProgress: toolEffectByStatus.in_progress ?? 0,
    completed: toolEffectByStatus.completed ?? 0,
  };

  const providerLatencyByClass: Record<string, ProviderLatencyByResultClass> = {};
  for (const row of providerLatencyByClassRows) {
    const key = normalizeResultClassLabel(row.result_class, "unknown");
    const samples = toInt(row.samples, 0);
    const sumMs = roundNumber(toNonNegativeNumber(row.sum_ms, 0), 3);
    const avgMs = roundNumber(toNonNegativeNumber(row.avg_ms, 0), 3);
    const p95Ms = roundNumber(toNonNegativeNumber(row.p95_ms, 0), 3);
    const existing = providerLatencyByClass[key];
    if (existing) {
      existing.samples += samples;
      existing.sumMs = roundNumber(existing.sumMs + sumMs, 3);
      existing.avgMs = existing.samples > 0 ? roundNumber(existing.sumMs / existing.samples, 3) : 0;
      existing.p95Ms = Math.max(existing.p95Ms, p95Ms);
    } else {
      providerLatencyByClass[key] = { samples, sumMs, avgMs, p95Ms };
    }
  }
  const providerSamples = toInt(providerLatencyRow?.samples, 0);
  const providerSum = roundNumber(toNonNegativeNumber(providerLatencyRow?.sum_ms, 0), 3);
  const providerLatency: ProviderLatencySummary = {
    avgMs:
      providerSamples > 0
        ? roundNumber(toNonNegativeNumber(providerLatencyRow?.avg_ms, 0), 3)
        : Object.keys(providerLatencyByClass).length > 0
          ? roundNumber(
              Object.values(providerLatencyByClass).reduce((sum, entry) => sum + entry.avgMs, 0) /
                Object.values(providerLatencyByClass).length,
              3,
            )
          : 0,
    p95Ms: roundNumber(toNonNegativeNumber(providerLatencyRow?.p95_ms, 0), 3),
    samples: providerSamples,
    sampleCount: providerSamples,
    sumMs: providerSum,
    byResultClass: providerLatencyByClass,
  };

  const cancelledRuns24h = toInt(cancellationsRow?.cancelled, 0);
  const totalRuns24h = toInt(cancellationsRow?.total, 0);
  const cancellationRate = totalRuns24h > 0 ? roundNumber(cancelledRuns24h / totalRuns24h) : 0;
  const cancellations: OperationCancellationHealth = {
    windowSeconds: 86_400,
    count24h: cancelledRuns24h,
    rate24h: cancellationRate,
    rate: cancellationRate,
    runs24h: cancelledRuns24h,
    workflowRuns24h: toInt(workflowCancellationsRow?.count, 0),
    evaluationRuns24h: toInt(evaluationCancellationsRow?.count, 0),
    totalRuns24h,
  };

  const knowledgeJobsPending = toInt(knowledgeJobsRow?.pending, 0);
  const knowledgeJobsRunning = toInt(knowledgeJobsRow?.running, 0);
  const knowledgeJobsDead = toInt(knowledgeJobsRow?.dead, 0);
  const knowledgeWebhookPending = toInt(knowledgeWebhookRow?.pending, 0);
  const knowledgeOldest = roundNumber(
    toNonNegativeNumber(knowledgeJobsRow?.oldest_pending_seconds, 0),
    3,
  );
  const knowledgeWebhookOldest = roundNumber(
    toNonNegativeNumber(knowledgeWebhookRow?.oldest_pending_seconds, 0),
    3,
  );
  const knowledge: KnowledgeQueueHealth = {
    jobsPending: knowledgeJobsPending,
    jobsRunning: knowledgeJobsRunning,
    jobsDead: knowledgeJobsDead,
    pending: knowledgeJobsPending,
    running: knowledgeJobsRunning,
    dead: knowledgeJobsDead,
    oldestPendingSeconds: knowledgeOldest,
    documentsFailed: toInt(knowledgeDocumentsRow?.failed, 0),
    webhookDeliveriesPending: knowledgeWebhookPending,
    webhookDeliveriesRunning: toInt(knowledgeWebhookRow?.running, 0),
    webhookDeliveriesDead: toInt(knowledgeWebhookRow?.dead, 0),
    oldestWebhookPendingSeconds: knowledgeWebhookOldest,
    webhookOldestPendingSeconds: knowledgeWebhookOldest,
  };

  const webhooks: WebhookQueueHealth = {
    pending: toInt(webhookRow?.pending, 0),
    delivering: toInt(webhookRow?.delivering, 0),
    retrying: toInt(webhookRow?.retrying, 0),
    dead: toInt(webhookRow?.dead, 0),
    delivered: toInt(webhookRow?.delivered, 0),
    oldestPendingSeconds: roundNumber(
      toNonNegativeNumber(webhookRow?.oldest_pending_seconds, 0),
      3,
    ),
    staleLeases: toInt(webhookRow?.stale_leases, 0),
  };

  const workers = aggregateWorkerCapacity(heartbeats, now);

  return {
    tenantId: resolvedScope.tenantId,
    generatedAt: nowIso,
    now: nowIso,
    windowSeconds,
    scope: resolvedScope,
    queues,
    leases,
    approvals,
    humanWait,
    toolEffects,
    providerLatency,
    budget,
    cancellations,
    evaluations,
    knowledge,
    webhooks,
    workers,
  };
}

// ---------------------------------------------------------------------------
// Prometheus rendering (tenant + bounded labels only)
// ---------------------------------------------------------------------------

const ALLOWED_LABEL_KEYS = new Set([
  "tenant",
  "operation",
  "mode",
  "result_class",
  "status",
  "kind",
]);

export function escapePrometheusLabelValue(value: unknown): string {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/"/g, '\\"');
}

function promNumber(value: unknown): string {
  const number = toNumber(value, 0);
  if (!Number.isFinite(number)) return "0";
  if (Number.isInteger(number)) return String(number);
  return String(roundNumber(number, 6));
}

function promLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels).filter(
    ([key, value]) => ALLOWED_LABEL_KEYS.has(key) && value !== undefined,
  );
  if (entries.length === 0) return "";
  return `{${entries
    .map(([key, value]) => `${key}="${escapePrometheusLabelValue(value)}"`)
    .join(",")}}`;
}

function promLine(
  metric: string,
  labels: Record<string, string>,
  value: number | boolean,
): string {
  const numeric = typeof value === "boolean" ? (value ? 1 : 0) : toNumber(value, 0);
  return `${metric}${promLabels(labels)} ${promNumber(numeric)}`;
}

function sortedKeys(record: Record<string, unknown> | undefined): string[] {
  return Object.keys(record ?? {}).sort((a, b) => a.localeCompare(b));
}

export function renderTenantPrometheusMetrics(
  snapshot: OperationsMetricsSnapshot,
  options: { processCounters?: Record<string, number> } = {},
): string {
  const tenant = String(snapshot.tenantId ?? "unknown");
  const base = { tenant };
  const lines: string[] = [];
  const emit = (
    metric: string,
    extra: Record<string, string>,
    value: number | boolean,
  ) => {
    lines.push(promLine(metric, { ...base, ...extra }, value));
  };

  const queues = snapshot.queues;
  const agentRuns = queues?.agentRuns;
  const outbox = queues?.outbox;
  const workflowRuns = queues?.workflowRuns;
  const workflowOutbox = queues?.workflowOutbox;
  const workflowWaitResponses = queues?.workflowWaitResponses;
  const leases = snapshot.leases;
  const approvals = snapshot.approvals;
  const humanWait = snapshot.humanWait;
  const toolEffects = snapshot.toolEffects;
  const providerLatency = snapshot.providerLatency;
  const budget = snapshot.budget;
  const cancellations = snapshot.cancellations;
  const evaluations = snapshot.evaluations;
  const knowledge = snapshot.knowledge;
  const webhooks = snapshot.webhooks;
  const workers = snapshot.workers;

  for (const status of sortedKeys(agentRuns?.byStatus)) {
    emit(
      "kasitek_runs_total",
      { status: normalizeStatusLabel(status) },
      agentRuns?.byStatus?.[status] ?? 0,
    );
  }
  emit("kasitek_queue_depth", {}, outbox?.pending ?? 0);
  emit("kasitek_queue_oldest_pending_seconds", {}, outbox?.oldestPendingSeconds ?? 0);
  emit("kasitek_dead_jobs", {}, outbox?.dead ?? 0);
  emit("kasitek_expired_leases", {}, leases?.expired ?? 0);
  emit("kasitek_lease_failures_total", {}, leases?.failuresWindow ?? leases?.failures ?? 0);
  emit("kasitek_pending_approvals", {}, approvals?.pending ?? 0);
  emit("kasitek_workflow_pending_approvals", {}, approvals?.workflowPending ?? 0);
  emit("kasitek_pending_interactions", {}, approvals?.interactionsPending ?? 0);

  emit("kasitek_human_wait_pending", {}, humanWait?.pending ?? 0);
  emit("kasitek_human_wait_oldest_seconds", {}, humanWait?.oldestSeconds ?? 0);
  emit("kasitek_human_wait_oldest", {}, humanWait?.oldestSeconds ?? 0);
  for (const kind of sortedKeys(humanWait?.byKind)) {
    emit(
      "kasitek_human_wait_pending",
      { kind: humanWaitKindLabel(kind) },
      humanWait?.byKind?.[kind] ?? 0,
    );
  }
  for (const kind of sortedKeys(humanWait?.oldestByKind)) {
    emit(
      "kasitek_human_wait_oldest_seconds",
      { kind: humanWaitKindLabel(kind) },
      humanWait?.oldestByKind?.[kind] ?? 0,
    );
  }

  for (const status of sortedKeys(toolEffects?.byStatus)) {
    emit(
      "kasitek_tool_effects",
      { status: normalizeStatusLabel(status) },
      toolEffects?.byStatus?.[status] ?? 0,
    );
  }
  emit("kasitek_tool_effects_unresolved", {}, toolEffects?.unresolved ?? 0);
  emit("kasitek_tool_effects_stale", {}, toolEffects?.stale ?? 0);

  emit("kasitek_provider_latency_ms_sum", {}, providerLatency?.sumMs ?? 0);
  emit("kasitek_provider_latency_ms_count", {}, providerLatency?.samples ?? 0);
  emit("kasitek_provider_latency_ms_avg", {}, providerLatency?.avgMs ?? 0);
  emit("kasitek_provider_latency_ms_p95", {}, providerLatency?.p95Ms ?? 0);
  for (const resultClass of sortedKeys(providerLatency?.byResultClass)) {
    const entry = providerLatency?.byResultClass?.[resultClass];
    if (!entry) continue;
    const label = normalizeResultClassLabel(resultClass, "unknown");
    emit("kasitek_provider_latency_ms_sum", { result_class: label }, entry.sumMs ?? 0);
    emit("kasitek_provider_latency_ms_count", { result_class: label }, entry.samples ?? 0);
    emit("kasitek_provider_latency_ms_avg", { result_class: label }, entry.avgMs ?? 0);
  }

  emit("kasitek_worker_capacity", {}, workers?.capacity ?? 0);
  emit("kasitek_worker_active_leases", {}, workers?.active ?? 0);
  emit("kasitek_worker_saturation_ratio", {}, workers?.saturation ?? 0);
  emit("kasitek_worker_workers_stale", {}, workers?.staleWorkers ?? 0);
  emit("kasitek_workers_stale", {}, workers?.staleWorkers ?? 0);
  for (const group of workers?.groups ?? []) {
    const kind = workerKindLabel(group.kind);
    const mode = normalizeModeLabel(group.mode, "unknown");
    emit(
      "kasitek_worker_capacity",
      { kind, mode },
      group.capacity ?? 0,
    );
    emit(
      "kasitek_worker_active_leases",
      { kind, mode },
      group.active ?? 0,
    );
    emit(
      "kasitek_worker_saturation_ratio",
      { kind, mode },
      group.saturation ?? 0,
    );
    emit(
      "kasitek_worker_workers_stale",
      { kind, mode },
      group.staleWorkers ?? 0,
    );
    emit(
      "kasitek_workers_stale",
      { kind, mode },
      group.staleWorkers ?? 0,
    );
  }

  emit("kasitek_usage_cost_usd_24h", {}, budget?.spend24hUsd ?? 0);
  for (const kind of sortedKeys(budget?.byKind)) {
    const kindLabel = ["model", "execution", "external"].includes(kind) ? kind : "other";
    emit(
      "kasitek_usage_cost_usd_window",
      { kind: kindLabel },
      budget?.byKind?.[kind] ?? 0,
    );
  }
  emit("kasitek_budget_limit_usd", {}, budget?.limitUsd ?? 0);
  emit("kasitek_budget_spend_usd", {}, budget?.spendUsd ?? 0);
  emit("kasitek_budget_remaining_usd", {}, budget?.remainingUsd ?? 0);
  emit("kasitek_budget_utilization_ratio", {}, budget?.utilization ?? 0);
  emit("kasitek_budget_exhausted", {}, budget?.exhausted === true);

  emit("kasitek_cancellation_rate_24h", {}, cancellations?.rate24h ?? 0);
  emit("kasitek_cancellations_24h", {}, cancellations?.count24h ?? 0);
  emit(
    "kasitek_cancelled_runs_24h",
    { kind: "agent" },
    cancellations?.runs24h ?? cancellations?.count24h ?? 0,
  );
  emit(
    "kasitek_cancelled_runs_24h",
    { kind: "workflow" },
    cancellations?.workflowRuns24h ?? 0,
  );
  emit(
    "kasitek_cancelled_runs_24h",
    { kind: "evaluation" },
    cancellations?.evaluationRuns24h ?? 0,
  );

  for (const status of sortedKeys(workflowRuns?.byStatus)) {
    emit(
      "kasitek_workflow_runs_total",
      { status: normalizeStatusLabel(status) },
      workflowRuns?.byStatus?.[status] ?? 0,
    );
  }
  emit("kasitek_workflow_queue_depth", {}, workflowRuns?.queued ?? 0);
  emit(
    "kasitek_workflow_queue_oldest_pending_seconds",
    {},
    workflowRuns?.oldestPendingSeconds ?? 0,
  );
  emit("kasitek_workflow_waiting_runs", {}, workflowRuns?.waiting ?? 0);
  emit("kasitek_workflow_outbox_pending", {}, workflowOutbox?.pending ?? 0);
  emit("kasitek_workflow_outbox_oldest_pending_seconds", {}, workflowOutbox?.oldestPendingSeconds ?? 0);
  emit("kasitek_workflow_outbox_dead", {}, workflowOutbox?.dead ?? 0);
  emit("kasitek_workflow_wait_responses_pending", {}, workflowWaitResponses?.pending ?? 0);
  emit(
    "kasitek_workflow_wait_responses_oldest_pending_seconds",
    {},
    workflowWaitResponses?.oldestPendingSeconds ?? 0,
  );

  emit("kasitek_evaluation_queued_runs", {}, evaluations?.queuedRuns ?? 0);
  emit("kasitek_evaluation_running_runs", {}, evaluations?.runningRuns ?? 0);
  emit("kasitek_evaluation_pending_trials", {}, evaluations?.pendingTrials ?? 0);
  emit("kasitek_evaluation_running_trials", {}, evaluations?.runningTrials ?? 0);
  emit("kasitek_evaluation_active_leases", {}, evaluations?.activeLeases ?? 0);
  emit("kasitek_evaluation_stale_leases", {}, evaluations?.staleLeases ?? 0);
  emit("kasitek_evaluation_cleanup_pending", {}, evaluations?.cleanupPending ?? 0);
  emit("kasitek_evaluation_cleanup_failed", {}, evaluations?.cleanupFailed ?? 0);
  emit(
    "kasitek_evaluation_active_reservations_usd",
    {},
    evaluations?.activeReservationsUsd ?? 0,
  );

  emit(
    "kasitek_knowledge_jobs_pending",
    {},
    (knowledge?.jobsPending ?? 0) + (knowledge?.jobsRunning ?? 0),
  );
  emit("kasitek_knowledge_jobs_queued", {}, knowledge?.jobsPending ?? 0);
  emit("kasitek_knowledge_jobs_running", {}, knowledge?.jobsRunning ?? 0);
  emit("kasitek_knowledge_jobs_dead", {}, knowledge?.jobsDead ?? 0);
  emit("kasitek_knowledge_documents_failed", {}, knowledge?.documentsFailed ?? 0);
  emit("kasitek_knowledge_oldest_pending_job_seconds", {}, knowledge?.oldestPendingSeconds ?? 0);
  emit(
    "kasitek_knowledge_webhook_deliveries_pending",
    {},
    knowledge?.webhookDeliveriesPending ?? 0,
  );
  emit(
    "kasitek_knowledge_webhook_deliveries_dead",
    {},
    knowledge?.webhookDeliveriesDead ?? 0,
  );

  emit("kasitek_webhook_deliveries_pending", {}, webhooks?.pending ?? 0);
  emit("kasitek_webhook_deliveries_retrying", {}, webhooks?.retrying ?? 0);
  emit("kasitek_webhook_deliveries_delivering", {}, webhooks?.delivering ?? 0);
  emit("kasitek_webhook_deliveries_dead", {}, webhooks?.dead ?? 0);
  emit("kasitek_webhook_deliveries_oldest_pending_seconds", {}, webhooks?.oldestPendingSeconds ?? 0);
  emit("kasitek_webhook_delivery_stale_leases", {}, webhooks?.staleLeases ?? 0);

  for (const [name, rawValue] of Object.entries(options.processCounters ?? {}).sort(
    ([a], [b]) => a.localeCompare(b),
  )) {
    if (!/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(name) || name.length > 128) continue;
    emit(name, {}, typeof rawValue === "number" && Number.isFinite(rawValue) ? rawValue : 0);
  }

  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Incidents
// ---------------------------------------------------------------------------

function filteredView(operation: string, incidentType?: string): string {
  const params = [`operation=${encodeURIComponent(labelToken(operation, "other"))}`];
  if (incidentType) {
    params.push(`incidentType=${encodeURIComponent(labelToken(incidentType, "other"))}`);
  }
  return `/v1/operations/incidents?${params.join("&")}`;
}

function incidentLinks(
  operation: string,
  incidentType: string,
  timelineId?: string | null,
): OperationalIncidentLinks {
  const links: OperationalIncidentLinks = {
    filteredView: filteredView(operation, incidentType),
  };
  if (timelineId) links.timelineId = timelineId;
  return links;
}

function correlationOf(fields: {
  runId?: unknown;
  workflowRunId?: unknown;
  sessionId?: unknown;
  requestId?: unknown;
  stepId?: unknown;
  approvalId?: unknown;
  effectScope?: unknown;
  effectKey?: unknown;
  workerLeaseOwner?: unknown;
}): OperationalIncidentCorrelation {
  const correlation: OperationalIncidentCorrelation = {};
  if (typeof fields.runId === "string" && fields.runId) correlation.runId = fields.runId;
  if (typeof fields.workflowRunId === "string" && fields.workflowRunId) {
    correlation.workflowRunId = fields.workflowRunId;
  }
  if (typeof fields.sessionId === "string" && fields.sessionId) {
    correlation.sessionId = fields.sessionId;
  }
  if (typeof fields.requestId === "string" && fields.requestId) {
    correlation.requestId = fields.requestId;
  }
  if (typeof fields.stepId === "string" && fields.stepId) correlation.stepId = fields.stepId;
  if (typeof fields.approvalId === "string" && fields.approvalId) {
    correlation.approvalId = fields.approvalId;
  }
  if (typeof fields.effectScope === "string" && fields.effectScope) {
    correlation.effectScope = fields.effectScope;
  }
  if (typeof fields.effectKey === "string" && fields.effectKey) {
    correlation.effectKey = fields.effectKey;
  }
  if (typeof fields.workerLeaseOwner === "string" && fields.workerLeaseOwner) {
    correlation.workerLeaseOwner = fields.workerLeaseOwner;
  }
  return correlation;
}

const OPERATION_FILTER_ALIASES: Record<string, string> = {
  agent: "agent",
  agents: "agent",
  run: "agent",
  runs: "agent",
  agent_run: "agent",
  agent_runs: "agent",
  outbox: "agent",
  outbox_jobs: "agent",
  workflow: "workflow",
  workflows: "workflow",
  workflow_run: "workflow",
  workflow_runs: "workflow",
  workflow_outbox: "workflow",
  evaluation: "evaluation",
  evaluations: "evaluation",
  knowledge: "knowledge",
  webhook: "webhook",
  webhooks: "webhook",
  approval: "approval",
  approvals: "approval",
  interaction: "interaction",
  interactions: "interaction",
  human_wait: "interaction",
  human_waits: "interaction",
  tool_effect: "tool_effect",
  tool_effects: "tool_effect",
  effects: "tool_effect",
  budget: "budget",
  budgets: "budget",
};

const INCIDENT_TYPE_FILTER_ALIASES: Record<string, OperationalIncidentType> = {
  dead_job: "dead_job",
  dead_jobs: "dead_job",
  dead: "dead_job",
  expired_lease: "expired_lease",
  expired_leases: "expired_lease",
  lease: "expired_lease",
  stalled_workflow: "stalled_workflow",
  stalled_workflows: "stalled_workflow",
  stalled: "stalled_workflow",
  unresolved_tool_effect: "unresolved_tool_effect",
  unresolved_tool_effects: "unresolved_tool_effect",
  tool_effect: "unresolved_tool_effect",
  pending_human_wait: "pending_human_wait",
  pending_human_waits: "pending_human_wait",
  human_wait: "pending_human_wait",
  approval_stuck: "approval_stuck",
  stuck_approval: "approval_stuck",
  approval: "approval_stuck",
  evaluation_cleanup_failed: "evaluation_cleanup_failed",
  evaluation_cleanup: "evaluation_cleanup_failed",
  cleanup_failed: "evaluation_cleanup_failed",
  evaluation_stale_lease: "evaluation_stale_lease",
  evaluation_lease: "evaluation_stale_lease",
  stale_lease: "evaluation_stale_lease",
  webhook_dead: "webhook_dead",
  webhook: "webhook_dead",
  budget_exhausted: "budget_exhausted",
  budget: "budget_exhausted",
};

function matchesOperationFilter(incident: OperationalIncident, filter: string | undefined): boolean {
  if (!filter || !filter.trim()) return true;
  const normalized = filter.trim().toLowerCase();
  if (normalized === "all" || normalized === "*") return true;
  const mapped = OPERATION_FILTER_ALIASES[normalized] ?? normalized;
  return incident.operation === mapped;
}

function matchesIncidentTypeFilter(
  incident: OperationalIncident,
  filter: string | undefined,
): boolean {
  if (!filter || !filter.trim()) return true;
  const normalized = filter.trim().toLowerCase();
  if (normalized === "all" || normalized === "*") return true;
  const mapped = INCIDENT_TYPE_FILTER_ALIASES[normalized] ?? normalized;
  return incident.type === mapped;
}

export async function listOperationalIncidents(
  db: Database,
  scope: OperationsScope,
  filters: OperationalIncidentFilters = {},
  options: { config?: OperationsBudgetConfig; now?: Date } = {},
): Promise<OperationalIncident[]> {
  const resolvedScope = {
    tenantId: String(scope.tenantId),
    projectId: scope.projectId ?? null,
    environmentId: scope.environmentId ?? null,
    legacyDefault: scope.legacyDefault === true,
  };
  const sv = scopeValues(resolvedScope);
  const now = resolveNow(options.now);
  const nowIso = now.toISOString();
  const scopedNow = [...sv, nowIso];

  const [
    deadOutboxRows,
    deadWorkflowOutboxRows,
    deadKnowledgeRows,
    expiredOutboxRows,
    expiredKnowledgeRows,
    stalledWorkflowRows,
    toolEffectRows,
    pendingWaitRows,
    pendingInteractionRows,
    approvalRequestRows,
    workflowApprovalRows,
    approvalDispatchRows,
    evaluationCleanupRows,
    evaluationLeaseRows,
    webhookDeadRows,
    knowledgeWebhookDeadRows,
    budget,
  ] = await Promise.all([
    db.query<Record<string, unknown>>(
      `/* ops:incidents-dead-outbox */
       select o.id::text as id, o.run_id, o.status, r.session_id, r.request_id,
              extract(epoch from ($5::timestamptz - coalesce(o.updated_at, o.created_at)))::float8 as age_seconds
       from outbox_jobs o
       join runs r on r.id = o.run_id and r.tenant_id = o.tenant_id
       where o.tenant_id = $1 and ${scopeWhere("r", 1)} and o.status = 'dead'
       order by coalesce(o.updated_at, o.created_at) asc
       limit 200`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:incidents-dead-workflow-outbox */
       select o.id, o.run_id, o.status, wr.request_id, wr.orchestration_mode,
              extract(epoch from ($5::timestamptz - coalesce(o.updated_at, o.created_at)))::float8 as age_seconds
       from workflow_outbox o
       join workflow_runs wr on wr.id = o.run_id and wr.tenant_id = o.tenant_id
       where o.tenant_id = $1 and ${scopeWhere("wr", 1)} and o.status = 'dead'
       order by coalesce(o.updated_at, o.created_at) asc
       limit 200`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:incidents-dead-knowledge-jobs */
       select j.id, j.status, j.kb_id,
              extract(epoch from ($5::timestamptz - coalesce(j.updated_at, j.created_at)))::float8 as age_seconds
       from knowledge_jobs j
       join knowledge_bases kb on kb.id = j.kb_id and kb.tenant_id = j.tenant_id
       where j.tenant_id = $1 and ${scopeWhere("kb", 1)} and j.status = 'dead'
       order by coalesce(j.updated_at, j.created_at) asc
       limit 200`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:incidents-expired-outbox */
       select o.id::text as id, o.run_id, o.status, o.lease_owner, r.session_id, r.request_id,
              extract(epoch from ($5::timestamptz - o.lease_expires_at))::float8 as age_seconds
       from outbox_jobs o
       join runs r on r.id = o.run_id and r.tenant_id = o.tenant_id
       where o.tenant_id = $1 and ${scopeWhere("r", 1)}
         and o.status = 'running'
         and o.lease_expires_at is not null and o.lease_expires_at <= $5::timestamptz
       limit 200`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:incidents-expired-knowledge */
       select j.id, j.status, j.lease_owner, j.kb_id,
              extract(epoch from ($5::timestamptz - j.lease_expires_at))::float8 as age_seconds
       from knowledge_jobs j
       join knowledge_bases kb on kb.id = j.kb_id and kb.tenant_id = j.tenant_id
       where j.tenant_id = $1 and ${scopeWhere("kb", 1)}
         and j.status = 'running'
         and j.lease_expires_at is not null and j.lease_expires_at <= $5::timestamptz
       limit 200`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:incidents-stalled-workflows */
       select wr.id, wr.status, wr.current_step, wr.request_id, wr.worker_lease_owner, wr.orchestration_mode,
              coalesce(extract(epoch from ($5::timestamptz - wr.worker_lease_expires_at)), 0)::float8 as lease_age_seconds,
              coalesce(extract(epoch from ($5::timestamptz - cw.timeout_at)), 0)::float8 as wait_age_seconds,
              case
                when cw.id is not null and cw.status <> 'pending'
                  then coalesce(extract(epoch from ($5::timestamptz - coalesce(cw.resolved_at, cw.created_at))), 0)::float8
                else 0
              end as closed_wait_age_seconds,
              coalesce(ob.age_seconds, 0)::float8 as outbox_age_seconds,
              coalesce(extract(epoch from ($5::timestamptz - coalesce(wr.updated_at, wr.created_at))), 0)::float8 as updated_age_seconds
       from workflow_runs wr
       left join workflow_run_waits cw on cw.id = wr.current_wait_id and cw.tenant_id = wr.tenant_id
       left join lateral (
         select extract(epoch from ($5::timestamptz - least(o.created_at, o.available_at)))::float8 as age_seconds
         from workflow_outbox o
         where o.run_id = wr.id and o.tenant_id = wr.tenant_id
           and (
             (o.status = 'pending' and (o.available_at <= $5::timestamptz or o.created_at <= $5::timestamptz - interval '60 seconds'))
             or (o.status = 'running' and o.updated_at <= $5::timestamptz - interval '60 seconds')
           )
         order by o.created_at asc
         limit 1
       ) ob on true
       where ${scopeWhere("wr", 1)}
         and wr.status in ('queued', 'running', 'waiting')
         and (
           (wr.status in ('queued', 'running') and wr.worker_lease_expires_at is not null and wr.worker_lease_expires_at <= $5::timestamptz)
           or (wr.status = 'waiting' and wr.current_wait_id is not null and cw.id is null)
           or (wr.status = 'waiting' and cw.id is not null and ((cw.status = 'pending' and cw.timeout_at <= $5::timestamptz) or cw.status <> 'pending'))
           or (wr.status = 'waiting' and exists (
             select 1 from workflow_run_waits w2
             where w2.run_id = wr.id and w2.tenant_id = wr.tenant_id
               and w2.status = 'pending' and w2.timeout_at <= $5::timestamptz
           ))
           or ob.age_seconds is not null
         )
       limit 200`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:incidents-tool-effects */
       select te.scope, te.key, te.status, te.lease_owner, te.reconciliation_state,
              r.id as run_id, r.session_id, r.request_id as run_request_id,
              wr.id as workflow_run_id, wr.request_id as workflow_request_id,
              case
                when te.status = 'unknown'
                  then extract(epoch from ($5::timestamptz - coalesce(te.updated_at, te.created_at)))::float8
                else extract(epoch from ($5::timestamptz - coalesce(te.lease_expires_at, te.updated_at, te.created_at)))::float8
              end as age_seconds
       from tool_effects te
       left join runs r on r.id = split_part(te.key, ':', 1) and r.tenant_id = te.tenant_id
         and ${scopeWhere("r", 1)}
       left join workflow_runs wr on wr.id = split_part(te.key, ':', 1) and wr.tenant_id = te.tenant_id
         and ${scopeWhere("wr", 1)}
       where te.tenant_id = $1
         and (
           te.status = 'unknown'
           or (
             te.status = 'in_progress'
             and (
               (te.lease_expires_at is not null and te.lease_expires_at <= $5::timestamptz)
               or (te.lease_expires_at is null and te.updated_at <= $5::timestamptz - interval '5 minutes')
             )
           )
         )
         and (r.id is not null or wr.id is not null)
       limit 200`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:incidents-pending-waits */
       select w.id, w.run_id, w.kind, w.step_id, w.status, wr.request_id, wr.orchestration_mode,
              extract(epoch from ($5::timestamptz - w.created_at))::float8 as age_seconds
       from workflow_run_waits w
       join workflow_runs wr on wr.id = w.run_id and wr.tenant_id = w.tenant_id
       where w.tenant_id = $1 and ${scopeWhere("wr", 1)}
         and w.status = 'pending' and w.kind <> 'timer'
       order by w.created_at asc
       limit 200`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:incidents-pending-interactions */
       select i.id, i.kind, i.status, i.run_id, i.session_id,
              extract(epoch from ($5::timestamptz - i.created_at))::float8 as age_seconds
       from interaction_requests i
       where i.tenant_id = $1 and i.status = 'pending'
         and (
           (
             i.run_id is not null
             and exists (
               select 1 from runs r
               where r.id = i.run_id and r.tenant_id = i.tenant_id and ${scopeWhere("r", 1)}
             )
           )
           or (
             i.run_id is null
             and i.session_id is not null
             and exists (
               select 1 from sessions s
               where s.session_id = i.session_id and s.tenant_id = i.tenant_id and ${scopeWhere("s", 1)}
             )
           )
         )
       order by i.created_at asc
       limit 200`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:incidents-approval-requests */
       select ar.id, ar.run_id, ar.request_id, ar.status, r.session_id,
              extract(epoch from ($5::timestamptz - ar.created_at))::float8 as age_seconds
       from approval_requests ar
       join runs r on r.id = ar.run_id and r.tenant_id = ar.tenant_id
       where ar.tenant_id = $1 and ${scopeWhere("r", 1)} and ar.status = 'pending'
       order by ar.created_at asc
       limit 200`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:incidents-workflow-approvals */
       select a.id, a.run_id, a.step_id, a.status, a.wait_id, wr.request_id, wr.orchestration_mode,
              extract(epoch from ($5::timestamptz - a.created_at))::float8 as age_seconds
       from workflow_action_approvals a
       join workflow_runs wr on wr.id = a.run_id and wr.tenant_id = a.tenant_id
         and ${scopeWhere("wr", 1)}
       where a.tenant_id = $1 and a.status = 'pending'
       order by a.created_at asc
       limit 200`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:incidents-approval-dispatch */
       select d.id::text as id, d.run_id, d.request_id, d.status, r.session_id,
              extract(epoch from ($5::timestamptz - coalesce(d.updated_at, d.created_at)))::float8 as age_seconds
       from approval_dispatch d
       join runs r on r.id = d.run_id and r.tenant_id = d.tenant_id
       where d.tenant_id = $1 and ${scopeWhere("r", 1)}
         and (
           d.status = 'failed'
           or (d.status in ('pending', 'dispatching') and d.available_at <= $5::timestamptz - interval '60 seconds')
         )
       order by coalesce(d.updated_at, d.created_at) asc
       limit 200`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:incidents-evaluation-cleanup */
       select r.id, r.status, r.mode, r.request_id, r.cleanup_status,
              extract(epoch from ($5::timestamptz - coalesce(r.completed_at, r.updated_at, r.created_at)))::float8 as age_seconds
       from evaluation_runs r
       where ${scopeWhere("r", 1)} and r.cleanup_status = 'failed'
       order by coalesce(r.completed_at, r.updated_at, r.created_at) asc
       limit 200`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:incidents-evaluation-stale-lease */
       select r.id, r.status, r.mode, r.request_id, r.lease_owner, r.lease_expires_at,
              extract(epoch from ($5::timestamptz - r.lease_expires_at))::float8 as age_seconds
       from evaluation_runs r
       where ${scopeWhere("r", 1)}
         and r.status in ('queued', 'running')
         and r.lease_expires_at is not null and r.lease_expires_at <= $5::timestamptz
       limit 200`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:incidents-webhook-dead */
       select d.id, d.endpoint_id, d.status, d.attempts,
              extract(epoch from ($5::timestamptz - coalesce(d.updated_at, d.created_at)))::float8 as age_seconds
       from webhook_deliveries d
       join webhook_endpoints e on e.id = d.endpoint_id and e.tenant_id = d.tenant_id
       where d.tenant_id = $1 and ${scopeWhere("e", 1)} and d.status = 'dead'
       order by coalesce(d.updated_at, d.created_at) asc
       limit 200`,
      scopedNow,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:incidents-knowledge-webhook-dead */
       select d.id::text as id, d.webhook_id, d.status,
              extract(epoch from ($5::timestamptz - coalesce(d.updated_at, d.created_at)))::float8 as age_seconds
       from knowledge_webhook_deliveries d
       join knowledge_webhooks kw on kw.id = d.webhook_id and kw.tenant_id = d.tenant_id
       join knowledge_bases kb on kb.id = kw.kb_id and kb.tenant_id = kw.tenant_id
       where d.tenant_id = $1 and ${scopeWhere("kb", 1)} and d.status = 'dead'
       order by coalesce(d.updated_at, d.created_at) asc
       limit 200`,
      scopedNow,
    ),
    computeBudgetSummary(db, options.config, resolvedScope.tenantId, now),
  ]);

  const incidents: OperationalIncident[] = [];
  const push = (incident: OperationalIncident) => incidents.push(incident);
  const ageOf = (row: Record<string, unknown>, fallbackKeys: string[] = []): number => {
    let age = toNonNegativeNumber(row.age_seconds, 0);
    for (const key of fallbackKeys) {
      age = Math.max(age, toNonNegativeNumber(row[key], 0));
    }
    return roundNumber(age, 3);
  };

  for (const row of deadOutboxRows) {
    const runId = typeof row.run_id === "string" ? row.run_id : undefined;
    push({
      type: "dead_job",
      operation: "agent",
      mode: "queue",
      status: "dead",
      ageSeconds: ageOf(row),
      resource: { kind: "outbox_job", id: String(row.id) },
      correlation: correlationOf({
        runId,
        sessionId: row.session_id,
        requestId: row.request_id,
      }),
      links: incidentLinks("agent", "dead_job", runId),
    });
  }
  for (const row of deadWorkflowOutboxRows) {
    const workflowRunId = typeof row.run_id === "string" ? row.run_id : undefined;
    push({
      type: "dead_job",
      operation: "workflow",
      mode: normalizeModeLabel(row.orchestration_mode, "unknown"),
      status: "dead",
      ageSeconds: ageOf(row),
      resource: { kind: "workflow_outbox", id: String(row.id) },
      correlation: correlationOf({ workflowRunId, requestId: row.request_id }),
      links: incidentLinks("workflow", "dead_job", workflowRunId),
    });
  }
  for (const row of deadKnowledgeRows) {
    push({
      type: "dead_job",
      operation: "knowledge",
      mode: "knowledge",
      status: "dead",
      ageSeconds: ageOf(row),
      resource: { kind: "knowledge_job", id: String(row.id) },
      correlation: correlationOf({}),
      links: incidentLinks("knowledge", "dead_job"),
    });
  }
  for (const row of expiredOutboxRows) {
    const runId = typeof row.run_id === "string" ? row.run_id : undefined;
    push({
      type: "expired_lease",
      operation: "agent",
      mode: "queue",
      status: "running",
      ageSeconds: ageOf(row),
      resource: { kind: "outbox_job", id: String(row.id) },
      correlation: correlationOf({
        runId,
        sessionId: row.session_id,
        requestId: row.request_id,
        workerLeaseOwner: row.lease_owner,
      }),
      links: incidentLinks("agent", "expired_lease", runId),
    });
  }
  for (const row of expiredKnowledgeRows) {
    push({
      type: "expired_lease",
      operation: "knowledge",
      mode: "knowledge",
      status: "running",
      ageSeconds: ageOf(row),
      resource: { kind: "knowledge_job", id: String(row.id) },
      correlation: correlationOf({ workerLeaseOwner: row.lease_owner }),
      links: incidentLinks("knowledge", "expired_lease"),
    });
  }
  for (const row of stalledWorkflowRows) {
    const workflowRunId = String(row.id);
    const ageSeconds = ageOf(row, [
      "lease_age_seconds",
      "wait_age_seconds",
      "closed_wait_age_seconds",
      "outbox_age_seconds",
      "updated_age_seconds",
    ]);
    push({
      type: "stalled_workflow",
      operation: "workflow",
      mode: normalizeModeLabel(row.orchestration_mode, "unknown"),
      status: String(row.status ?? "unknown"),
      ageSeconds,
      resource: { kind: "workflow_run", id: workflowRunId },
      correlation: correlationOf({
        workflowRunId,
        requestId: row.request_id,
        stepId: row.current_step,
        workerLeaseOwner: row.worker_lease_owner,
      }),
      links: incidentLinks("workflow", "stalled_workflow", workflowRunId),
    });
  }
  for (const row of toolEffectRows) {
    const effectScope = String(row.scope ?? "");
    const effectKey = String(row.key ?? "");
    const runId = typeof row.run_id === "string" ? row.run_id : undefined;
    const workflowRunId =
      typeof row.workflow_run_id === "string" ? row.workflow_run_id : undefined;
    const timelineId = runId ?? workflowRunId;
    push({
      type: "unresolved_tool_effect",
      operation: "tool_effect",
      mode: "unknown",
      status: String(row.status ?? "unknown"),
      ageSeconds: ageOf(row),
      resource: { kind: "tool_effect", id: `${effectScope}/${effectKey}` },
      correlation: correlationOf({
        runId,
        workflowRunId,
        sessionId: row.session_id,
        requestId: row.run_request_id ?? row.workflow_request_id,
        effectScope,
        effectKey,
        workerLeaseOwner: row.lease_owner,
      }),
      links: incidentLinks("tool_effect", "unresolved_tool_effect", timelineId),
    });
  }
  for (const row of pendingWaitRows) {
    const kind = String(row.kind ?? "").toLowerCase();
    if (kind === "timer") continue;
    const workflowRunId = String(row.run_id);
    push({
      type: "pending_human_wait",
      operation: "workflow",
      mode: normalizeModeLabel(row.orchestration_mode, "unknown"),
      status: "pending",
      ageSeconds: ageOf(row),
      resource: { kind: "workflow_wait", id: String(row.id) },
      correlation: correlationOf({
        workflowRunId,
        requestId: row.request_id,
        stepId: row.step_id,
      }),
      links: incidentLinks("workflow", "pending_human_wait", workflowRunId),
    });
  }
  for (const row of pendingInteractionRows) {
    const runId = typeof row.run_id === "string" ? row.run_id : undefined;
    const sessionId = typeof row.session_id === "string" ? row.session_id : undefined;
    const timelineId = runId ?? sessionId;
    push({
      type: "pending_human_wait",
      operation: "interaction",
      mode: "interaction",
      status: "pending",
      ageSeconds: ageOf(row),
      resource: { kind: "interaction_request", id: String(row.id) },
      correlation: correlationOf({ runId, sessionId }),
      links: incidentLinks("interaction", "pending_human_wait", timelineId),
    });
  }
  for (const row of approvalRequestRows) {
    const runId = String(row.run_id);
    push({
      type: "approval_stuck",
      operation: "approval",
      mode: "approval",
      status: "pending",
      ageSeconds: ageOf(row),
      resource: { kind: "approval_request", id: String(row.id) },
      correlation: correlationOf({
        runId,
        sessionId: row.session_id,
        requestId: row.request_id,
        approvalId: String(row.id),
      }),
      links: incidentLinks("approval", "approval_stuck", runId),
    });
  }
  for (const row of workflowApprovalRows) {
    const workflowRunId = String(row.run_id);
    push({
      type: "approval_stuck",
      operation: "workflow",
      mode: normalizeModeLabel(row.orchestration_mode, "unknown"),
      status: "pending",
      ageSeconds: ageOf(row),
      resource: { kind: "workflow_action_approval", id: String(row.id) },
      correlation: correlationOf({
        workflowRunId,
        requestId: row.request_id,
        stepId: row.step_id,
        approvalId: String(row.id),
      }),
      links: incidentLinks("workflow", "approval_stuck", workflowRunId),
    });
  }
  for (const row of approvalDispatchRows) {
    const runId = String(row.run_id);
    push({
      type: "approval_stuck",
      operation: "approval",
      mode: "approval",
      status: String(row.status ?? "failed"),
      ageSeconds: ageOf(row),
      resource: { kind: "approval_dispatch", id: String(row.id) },
      correlation: correlationOf({
        runId,
        sessionId: row.session_id,
        requestId: row.request_id,
      }),
      links: incidentLinks("approval", "approval_stuck", runId),
    });
  }
  for (const row of evaluationCleanupRows) {
    push({
      type: "evaluation_cleanup_failed",
      operation: "evaluation",
      mode: normalizeModeLabel(row.mode, "unknown"),
      status: String(row.cleanup_status ?? "failed"),
      ageSeconds: ageOf(row),
      resource: { kind: "evaluation_run", id: String(row.id) },
      correlation: correlationOf({ requestId: row.request_id }),
      links: incidentLinks("evaluation", "evaluation_cleanup_failed"),
    });
  }
  for (const row of evaluationLeaseRows) {
    push({
      type: "evaluation_stale_lease",
      operation: "evaluation",
      mode: normalizeModeLabel(row.mode, "unknown"),
      status: String(row.status ?? "running"),
      ageSeconds: ageOf(row),
      resource: { kind: "evaluation_run", id: String(row.id) },
      correlation: correlationOf({
        requestId: row.request_id,
        workerLeaseOwner: row.lease_owner,
      }),
      links: incidentLinks("evaluation", "evaluation_stale_lease"),
    });
  }
  for (const row of webhookDeadRows) {
    push({
      type: "webhook_dead",
      operation: "webhook",
      mode: "webhook",
      status: "dead",
      ageSeconds: ageOf(row),
      resource: { kind: "webhook_delivery", id: String(row.id) },
      correlation: correlationOf({}),
      links: incidentLinks("webhook", "webhook_dead"),
    });
  }
  for (const row of knowledgeWebhookDeadRows) {
    push({
      type: "webhook_dead",
      operation: "knowledge",
      mode: "knowledge",
      status: "dead",
      ageSeconds: ageOf(row),
      resource: { kind: "knowledge_webhook_delivery", id: String(row.id) },
      correlation: correlationOf({}),
      links: incidentLinks("knowledge", "webhook_dead"),
    });
  }
  if (budget.exhausted) {
    push({
      type: "budget_exhausted",
      operation: "budget",
      mode: "budget",
      status: "exhausted",
      ageSeconds: 0,
      resource: { kind: "tenant_budget", id: resolvedScope.tenantId },
      correlation: correlationOf({}),
      links: incidentLinks("budget", "budget_exhausted"),
    });
  }

  const deduped = new Map<string, OperationalIncident>();
  for (const incident of incidents) {
    const key = `${incident.type}\u0000${incident.resource.kind}\u0000${incident.resource.id}`;
    const existing = deduped.get(key);
    if (!existing || incident.ageSeconds > existing.ageSeconds) deduped.set(key, incident);
  }
  const minAge = Math.max(0, toNumber(filters.minAgeSeconds, 0));
  const limit = Math.min(200, Math.max(1, toInt(filters.limit, 100)));
  return [...deduped.values()]
    .filter((incident) => matchesOperationFilter(incident, filters.operation))
    .filter((incident) => matchesIncidentTypeFilter(incident, filters.incidentType))
    .filter((incident) => incident.ageSeconds >= minAge)
    .sort(
      (a, b) =>
        b.ageSeconds - a.ageSeconds ||
        a.type.localeCompare(b.type) ||
        a.resource.kind.localeCompare(b.resource.kind) ||
        a.resource.id.localeCompare(b.resource.id),
    )
    .slice(0, limit);
}

function lookupLinks(
  operation: string,
  incidentType: string | undefined,
  timelineId: string | null,
): OperationalIncidentLinks {
  const links: OperationalIncidentLinks = {
    filteredView: filteredView(operation, incidentType),
  };
  if (timelineId) links.timelineId = timelineId;
  return links;
}

function lookupMatch(
  input: Omit<OperationalIncidentLookupMatch, "links"> & {
    links: OperationalIncidentLinks;
  },
): OperationalIncidentLookupMatch {
  return input;
}

export async function lookupOperationalIncident(
  db: Database,
  scope: OperationsScope,
  query: string,
): Promise<OperationalIncidentLookupResult> {
  const normalizedQuery = String(query ?? "").trim();
  if (!normalizedQuery) {
    return { query: normalizedQuery, requestId: normalizedQuery, matches: [], resolved: null };
  }
  const resolvedScope = {
    tenantId: String(scope.tenantId),
    projectId: scope.projectId ?? null,
    environmentId: scope.environmentId ?? null,
    legacyDefault: scope.legacyDefault === true,
  };
  const sv = scopeValues(resolvedScope);
  const values = [...sv, normalizedQuery];

  const [
    runRows,
    workflowRunRows,
    waitRows,
    workflowApprovalRows,
    approvalRequestRows,
    outboxRows,
    workflowOutboxRows,
    evaluationRows,
    toolEffectRows,
  ] = await Promise.all([
    db.query<Record<string, unknown>>(
      `/* ops:lookup-runs */
       select r.id, r.session_id, r.status, r.request_id, r.created_at
       from runs r
       where ${scopeWhere("r", 1)}
         and (r.id = $5 or r.request_id = $5 or r.session_id = $5)
       order by r.created_at desc
       limit 20`,
      values,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:lookup-workflow-runs */
       select wr.id, wr.status, wr.request_id, wr.current_step, wr.orchestration_mode, wr.created_at
       from workflow_runs wr
       where ${scopeWhere("wr", 1)}
         and (wr.id = $5 or wr.request_id = $5 or wr.current_step = $5)
       order by wr.created_at desc
       limit 20`,
      values,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:lookup-workflow-waits */
       select w.id, w.run_id, w.step_id, w.op_key, w.kind, w.status,
              wr.request_id, wr.orchestration_mode
       from workflow_run_waits w
       join workflow_runs wr on wr.id = w.run_id and wr.tenant_id = w.tenant_id
       where w.tenant_id = $1 and ${scopeWhere("wr", 1)}
         and (w.id = $5 or w.step_id = $5 or w.op_key = $5)
       limit 20`,
      values,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:lookup-workflow-approvals */
       select a.id, a.run_id, a.step_id, a.status, wr.request_id, wr.orchestration_mode
       from workflow_action_approvals a
       join workflow_runs wr on wr.id = a.run_id and wr.tenant_id = a.tenant_id
         and ${scopeWhere("wr", 1)}
       where a.tenant_id = $1 and a.id = $5
       limit 20`,
      values,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:lookup-approval-requests */
       select ar.id, ar.run_id, ar.request_id, ar.status, r.session_id
       from approval_requests ar
       join runs r on r.id = ar.run_id and r.tenant_id = ar.tenant_id
       where ar.tenant_id = $1 and ${scopeWhere("r", 1)}
         and (ar.id = $5 or ar.request_id = $5)
       limit 20`,
      values,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:lookup-outbox-job */
       select o.id::text as id, o.run_id, o.status, o.lease_owner, r.session_id, r.request_id
       from outbox_jobs o
       join runs r on r.id = o.run_id and r.tenant_id = o.tenant_id
       where o.tenant_id = $1 and ${scopeWhere("r", 1)} and o.id::text = $5
       limit 20`,
      values,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:lookup-workflow-outbox */
       select o.id, o.run_id, o.status, wr.request_id, wr.orchestration_mode
       from workflow_outbox o
       join workflow_runs wr on wr.id = o.run_id and wr.tenant_id = o.tenant_id
       where o.tenant_id = $1 and ${scopeWhere("wr", 1)} and o.id = $5
       limit 20`,
      values,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:lookup-evaluation-runs */
       select r.id, r.status, r.mode, r.request_id, r.cleanup_status, r.lease_owner, r.lease_expires_at
       from evaluation_runs r
       where ${scopeWhere("r", 1)}
         and (r.id = $5 or r.request_id = $5)
       limit 20`,
      values,
    ),
    db.query<Record<string, unknown>>(
      `/* ops:lookup-tool-effects */
       select te.scope, te.key, te.provider_key, te.status, te.reconciliation_state, te.updated_at,
              r.id as run_id, r.session_id, r.request_id as run_request_id,
              wr.id as workflow_run_id, wr.request_id as workflow_request_id
       from tool_effects te
       left join runs r on r.id = split_part(te.key, ':', 1) and r.tenant_id = te.tenant_id
         and ${scopeWhere("r", 1)}
       left join workflow_runs wr on wr.id = split_part(te.key, ':', 1) and wr.tenant_id = te.tenant_id
         and ${scopeWhere("wr", 1)}
       where te.tenant_id = $1
         and (
           te.key = $5
           or te.key like $5 || ':%'
           or te.provider_key = $5
           or te.scope = $5
           or (te.scope || '/' || te.key) = $5
         )
         and (r.id is not null or wr.id is not null)
       order by te.updated_at desc
       limit 20`,
      values,
    ),
  ]);

  const matches: OperationalIncidentLookupMatch[] = [];
  for (const row of runRows) {
    const runId = String(row.id);
    const sessionId = typeof row.session_id === "string" ? row.session_id : undefined;
    matches.push(
      lookupMatch({
        type: "agent_run",
        id: runId,
        operation: "agent",
        mode: "unknown",
        status: typeof row.status === "string" ? row.status : null,
        timelineId: runId,
        resource: { kind: "run", id: runId },
        correlation: correlationOf({
          runId,
          sessionId,
          requestId: row.request_id,
        }),
        links: lookupLinks("agent", undefined, runId),
      }),
    );
  }
  for (const row of workflowRunRows) {
    const workflowRunId = String(row.id);
    matches.push(
      lookupMatch({
        type: "workflow_run",
        id: workflowRunId,
        operation: "workflow",
        mode: normalizeModeLabel(row.orchestration_mode, "unknown"),
        status: typeof row.status === "string" ? row.status : null,
        timelineId: workflowRunId,
        resource: { kind: "workflow_run", id: workflowRunId },
        correlation: correlationOf({
          workflowRunId,
          requestId: row.request_id,
          stepId: row.current_step,
        }),
        links: lookupLinks("workflow", undefined, workflowRunId),
      }),
    );
  }
  for (const row of waitRows) {
    const workflowRunId = String(row.run_id);
    matches.push(
      lookupMatch({
        type: "workflow_wait",
        id: String(row.id),
        operation: "workflow",
        mode: normalizeModeLabel(row.orchestration_mode, "unknown"),
        status: typeof row.status === "string" ? row.status : null,
        timelineId: workflowRunId,
        resource: { kind: "workflow_wait", id: String(row.id) },
        correlation: correlationOf({
          workflowRunId,
          requestId: row.request_id,
          stepId: row.step_id,
        }),
        links: lookupLinks("workflow", "pending_human_wait", workflowRunId),
      }),
    );
  }
  for (const row of workflowApprovalRows) {
    const workflowRunId = String(row.run_id);
    matches.push(
      lookupMatch({
        type: "workflow_action_approval",
        id: String(row.id),
        operation: "workflow",
        mode: normalizeModeLabel(row.orchestration_mode, "unknown"),
        status: typeof row.status === "string" ? row.status : null,
        timelineId: workflowRunId,
        resource: { kind: "workflow_action_approval", id: String(row.id) },
        correlation: correlationOf({
          workflowRunId,
          requestId: row.request_id,
          stepId: row.step_id,
          approvalId: String(row.id),
        }),
        links: lookupLinks("workflow", "approval_stuck", workflowRunId),
      }),
    );
  }
  for (const row of approvalRequestRows) {
    const runId = String(row.run_id);
    matches.push(
      lookupMatch({
        type: "approval_request",
        id: String(row.id),
        operation: "approval",
        mode: "approval",
        status: typeof row.status === "string" ? row.status : null,
        timelineId: runId,
        resource: { kind: "approval_request", id: String(row.id) },
        correlation: correlationOf({
          runId,
          sessionId: row.session_id,
          requestId: row.request_id,
          approvalId: String(row.id),
        }),
        links: lookupLinks("approval", "approval_stuck", runId),
      }),
    );
  }
  for (const row of outboxRows) {
    const runId = String(row.run_id);
    matches.push(
      lookupMatch({
        type: "outbox_job",
        id: String(row.id),
        operation: "agent",
        mode: "queue",
        status: typeof row.status === "string" ? row.status : null,
        timelineId: runId,
        resource: { kind: "outbox_job", id: String(row.id) },
        correlation: correlationOf({
          runId,
          sessionId: row.session_id,
          requestId: row.request_id,
          workerLeaseOwner: row.lease_owner,
        }),
        links: lookupLinks("agent", undefined, runId),
      }),
    );
  }
  for (const row of workflowOutboxRows) {
    const workflowRunId = String(row.run_id);
    matches.push(
      lookupMatch({
        type: "workflow_outbox",
        id: String(row.id),
        operation: "workflow",
        mode: normalizeModeLabel(row.orchestration_mode, "unknown"),
        status: typeof row.status === "string" ? row.status : null,
        timelineId: workflowRunId,
        resource: { kind: "workflow_outbox", id: String(row.id) },
        correlation: correlationOf({
          workflowRunId,
          requestId: row.request_id,
        }),
        links: lookupLinks("workflow", undefined, workflowRunId),
      }),
    );
  }
  for (const row of evaluationRows) {
    matches.push(
      lookupMatch({
        type: "evaluation_run",
        id: String(row.id),
        operation: "evaluation",
        mode: normalizeModeLabel(row.mode, "unknown"),
        status: typeof row.status === "string" ? row.status : null,
        timelineId: null,
        resource: { kind: "evaluation_run", id: String(row.id) },
        correlation: correlationOf({
          requestId: row.request_id,
          workerLeaseOwner: row.lease_owner,
        }),
        links: lookupLinks("evaluation", undefined, null),
      }),
    );
  }
  for (const row of toolEffectRows) {
    const effectScope = String(row.scope ?? "");
    const effectKey = String(row.key ?? "");
    const runId = typeof row.run_id === "string" ? row.run_id : undefined;
    const workflowRunId =
      typeof row.workflow_run_id === "string" ? row.workflow_run_id : undefined;
    const timelineId = runId ?? workflowRunId ?? null;
    matches.push(
      lookupMatch({
        type: "tool_effect",
        id: `${effectScope}/${effectKey}`,
        operation: "tool_effect",
        mode: "unknown",
        status: typeof row.status === "string" ? row.status : null,
        timelineId,
        resource: { kind: "tool_effect", id: `${effectScope}/${effectKey}` },
        correlation: correlationOf({
          runId,
          workflowRunId,
          sessionId: row.session_id,
          requestId: row.run_request_id ?? row.workflow_request_id,
          effectScope,
          effectKey,
        }),
        links: lookupLinks("tool_effect", "unresolved_tool_effect", timelineId),
      }),
    );
  }

  const typeOrder: Record<string, number> = {
    agent_run: 1,
    workflow_run: 2,
    workflow_wait: 3,
    workflow_action_approval: 4,
    approval_request: 5,
    outbox_job: 6,
    workflow_outbox: 7,
    evaluation_run: 8,
    tool_effect: 9,
  };
  const deduped = new Map<string, OperationalIncidentLookupMatch>();
  for (const match of matches) {
    const key = `${match.type}\u0000${match.id}`;
    if (!deduped.has(key)) deduped.set(key, match);
  }
  const sorted = [...deduped.values()].sort(
    (a, b) =>
      (typeOrder[a.type] ?? 99) - (typeOrder[b.type] ?? 99) ||
      a.id.localeCompare(b.id),
  );
  const resolved = sorted.find((match) => match.timelineId)?.timelineId ?? null;
  return {
    query: normalizedQuery,
    requestId: normalizedQuery,
    matches: sorted,
    resolved,
  };
}
