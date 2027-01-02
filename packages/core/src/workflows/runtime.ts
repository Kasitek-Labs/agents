import { createHash, randomUUID } from "node:crypto";
import { createAgentRuntime, createLocalExecutionAdapter } from "@kasitek/runtime";
import type { Database } from "../../../db/src/db.js";
import type { ServerConfig } from "../config.js";
import { buildAgentDefinition, toolDefinition, type ModelFactory } from "../runtime.js";
import { loadTools } from "../executor.js";
import { canonicalManifestJson } from "../applications.js";
import {
  BudgetExhaustedError,
  assertTenantBudgetAvailable,
} from "../operations.js";
import {
  EntitlementError,
  createManagedEntitlements,
} from "../managed-entitlements.js";
import type { AgentVersionConfig } from "../../../contracts/src/types.js";
import { executionModeCapabilities } from "../engine-executor.js";
import { PgToolEffectStore } from "../tool-effects.js";
import type { ToolConfig } from "../../../contracts/src/types.js";
import {
  evaluateWorkflowPredicate,
  validateSchemaValue,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowPredicate,
  type WorkflowStep,
} from "./contract.js";
import { WorkflowError, type WorkflowScope } from "./store.js";
import { emitWebhookEvent } from "../webhooks.js";
import {
  buildWorkflowActionApprovalRecord,
  currentPrincipalGrants,
  grantsSatisfyList,
  insertWorkflowActionApproval,
  recheckWorkflowApprovalAtExecution,
} from "./approvals.js";

/**
 * Durable workflow runtime (AGT-35).
 *
 * Transitions execute against a Postgres run ledger so waits survive worker
 * and API restarts. Wait responses are persisted with an outbox row before
 * delivery; continuation reconciles pending rows and bridges early responses
 * to wait registration. Steps are journaled by op key in `state.completedOps`
 * and external tool calls use the shared tool-effect ledger so replaying a
 * completed transition does not invoke the provider twice.
 */

export interface WorkflowExecutionModeInfo {
  mode: "inline" | "queue" | "engine";
  capabilities: string[];
  engineConfigured: boolean;
}

export function workflowExecutionModes(config: ServerConfig): WorkflowExecutionModeInfo[] {
  return executionModeCapabilities(config);
}

export function workflowModeDiscovery(config: ServerConfig) {
  const modes = workflowExecutionModes(config);
  const current = modes.find((entry) => entry.mode === config.executionMode) ?? modes[0]!;
  return {
    mode: current.mode,
    capabilities: current.capabilities,
    engineConfigured: current.engineConfigured,
    modes,
  };
}

export function requiredWorkflowCapabilities(definition: unknown): string[] {
  const steps = Array.isArray((definition as WorkflowDefinition | undefined)?.steps)
    ? (definition as WorkflowDefinition).steps
    : [];
  const needsDurableWaits = steps.some(
    (step) => step && ["wait", "approval", "timer"].includes(String(step.kind)),
  );
  return needsDurableWaits ? ["durable-waits"] : [];
}

export function assertWorkflowExecutionMode(config: ServerConfig, definition: unknown) {
  const required = requiredWorkflowCapabilities(definition);
  const discovery = workflowModeDiscovery(config);
  const missing = required.filter((capability) => !discovery.capabilities.includes(capability));
  if (missing.length > 0) {
    throw new WorkflowError(
      409,
      "WORKFLOW_DURABILITY_REQUIRED",
      `execution mode "${discovery.mode}" does not provide required durability: ${missing.join(", ")}`,
      {
        requiredCapabilities: required,
        missingCapabilities: missing,
        mode: discovery.mode,
        supportedCapabilities: discovery.capabilities,
        modes: discovery.modes,
      },
    );
  }
  return discovery;
}

export interface WorkflowWorkerContext {
  db: Database;
  config: ServerConfig;
  modelFactory: ModelFactory;
  workerId: string;
}

interface WorkflowRunRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  environment_id: string | null;
  workflow_id: string;
  workflow_revision: number;
  workflow_digest: string;
  definition: WorkflowDefinition;
  status: string;
  input: Record<string, unknown>;
  state: WorkflowRunState;
  result: Record<string, unknown> | null;
  error: Record<string, unknown> | null;
  current_step: string | null;
  current_wait_id: string | null;
  approved_identity: { tenantId?: string; principalId?: string; grants?: string[] };
  opt_out_at: Date | null;
  opt_out_reason: string | null;
  consent: Record<string, unknown> | null;
  orchestration_mode: string;
  worker_lease_owner: string | null;
  worker_lease_expires_at: Date | null;
  engine_execution_id: string | null;
  created_by_principal_id: string | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
  cancelled_at: Date | null;
}

interface WorkflowRunState {
  facts: Record<string, unknown>;
  steps: Record<string, unknown>;
  completedOps: Record<string, { output: unknown; next: string | null }>;
  visits: Record<string, number>;
  loopCounts: Record<string, number>;
}

interface WaitRow {
  id: string;
  tenant_id: string;
  run_id: string;
  step_id: string;
  op_key: string;
  kind: "input" | "signal" | "approval" | "timer";
  status: "pending" | "resolved" | "expired" | "cancelled";
  prompt: string | null;
  schema: Record<string, unknown> | null;
  timeout_at: Date;
  resolution: unknown;
  resolved_by: string | null;
  resolved_at: Date | null;
  created_at: Date;
}

interface ResponseRow {
  id: string;
  tenant_id: string;
  run_id: string;
  wait_id: string | null;
  step_id: string;
  response: unknown;
  status: string;
  idempotency_key: string | null;
  outbox_id: string;
  created_by_principal_id: string | null;
  created_at: Date;
}

const RUN_SCOPE_SQL = (alias: string, start: number): string => {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${col("tenant_id")} = $${start} and ((${col("project_id")} = $${start + 1} and ${col("environment_id")} = $${start + 2}) or ($${start + 3}::boolean and ${col("project_id")} is null and ${col("environment_id")} is null)))`;
};

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return null;
}

function defaultState(input: Record<string, unknown>, facts: Record<string, unknown>): WorkflowRunState {
  return {
    facts,
    steps: {},
    completedOps: {},
    visits: {},
    loopCounts: {},
    ...(input.facts && typeof input.facts === "object" ? {} : {}),
  };
}

function normalizeState(raw: unknown): WorkflowRunState {
  const value = raw && typeof raw === "object" ? (raw as Partial<WorkflowRunState>) : {};
  return {
    facts: value.facts && typeof value.facts === "object" ? value.facts : {},
    steps: value.steps && typeof value.steps === "object" ? value.steps : {},
    completedOps: value.completedOps && typeof value.completedOps === "object" ? value.completedOps : {},
    visits: value.visits && typeof value.visits === "object" ? value.visits : {},
    loopCounts: value.loopCounts && typeof value.loopCounts === "object" ? value.loopCounts : {},
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function serializeWorkflowRun(
  row: WorkflowRunRow,
  wait?: WaitRow | null,
): Record<string, unknown> {
  const state = normalizeState(row.state);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    workflowId: row.workflow_id,
    workflowRevision: Number(row.workflow_revision),
    workflowDigest: row.workflow_digest,
    status: row.status,
    input: row.input ?? {},
    facts: state.facts,
    steps: state.steps,
    currentStep: row.current_step,
    currentWaitId: row.current_wait_id,
    wait: wait
      ? {
          id: wait.id,
          stepId: wait.step_id,
          opKey: wait.op_key,
          kind: wait.kind,
          status: wait.status,
          prompt: wait.prompt,
          schema: wait.schema,
          timeoutAt: iso(wait.timeout_at),
          resolution: wait.resolution ?? null,
          resolvedBy: wait.resolved_by ?? null,
          resolvedAt: iso(wait.resolved_at),
          createdAt: iso(wait.created_at),
        }
      : null,
    result: row.result ?? null,
    error: row.error ?? null,
    approvedIdentity: {
      principalId: row.approved_identity?.principalId ?? row.created_by_principal_id ?? null,
      grants: Array.isArray(row.approved_identity?.grants) ? row.approved_identity.grants : [],
    },
    consent: row.consent ?? { granted: true },
    optOutAt: iso(row.opt_out_at),
    optOutReason: row.opt_out_reason ?? null,
    orchestrationMode: row.orchestration_mode,
    engineExecutionId: row.engine_execution_id ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    completedAt: iso(row.completed_at),
    cancelledAt: iso(row.cancelled_at),
  };
}

export function serializeWorkflowWait(row: WaitRow): Record<string, unknown> {
  return {
    id: row.id,
    runId: row.run_id,
    stepId: row.step_id,
    opKey: row.op_key,
    kind: row.kind,
    status: row.status,
    prompt: row.prompt,
    schema: row.schema,
    timeoutAt: iso(row.timeout_at),
    resolution: row.resolution ?? null,
    resolvedBy: row.resolved_by ?? null,
    resolvedAt: iso(row.resolved_at),
    createdAt: iso(row.created_at),
  };
}

export function serializeWorkflowResponse(row: ResponseRow): Record<string, unknown> {
  return {
    id: row.id,
    runId: row.run_id,
    waitId: row.wait_id,
    stepId: row.step_id,
    response: row.response,
    status: row.status,
    outboxId: row.outbox_id,
    createdAt: iso(row.created_at),
  };
}

async function loadRunRow(db: Database, runId: string): Promise<WorkflowRunRow | undefined> {
  return db.one<WorkflowRunRow>(`select * from workflow_runs where id = $1`, [runId]);
}

async function loadLatestWait(db: Database, run: WorkflowRunRow): Promise<WaitRow | undefined> {
  if (run.current_wait_id) {
    const byId = await db.one<WaitRow>(`select * from workflow_run_waits where id = $1`, [run.current_wait_id]);
    if (byId) return byId;
  }
  return db.one<WaitRow>(
    `select * from workflow_run_waits where run_id = $1 order by created_at desc limit 1`,
    [run.id],
  );
}

export async function createWorkflowRun(
  db: Database,
  input: {
    scope: WorkflowScope;
    workflowId: string;
    revision?: number;
    input?: Record<string, unknown>;
    facts?: Record<string, unknown>;
    principalId: string;
    principalGrants: readonly string[];
    requestId?: string | null;
    traceId?: string | null;
    config: ServerConfig;
  },
): Promise<Record<string, unknown>> {
  const workflow = await db.one<Record<string, unknown>>(
    `select * from workflows where id = $1 and ${RUN_SCOPE_SQL("", 2)} and archived_at is null`,
    [input.workflowId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
  );
  if (!workflow) throw new WorkflowError(404, "NOT_FOUND", "workflow not found");
  let revisionRow: { revision: number; digest: string; definition: WorkflowDefinition; status: string } | undefined;
  if (input.revision !== undefined) {
    const row = await db.one<{ revision: number; digest: string; definition: WorkflowDefinition; status: string }>(
      `select revision, digest, definition, status from workflow_revisions
       where workflow_id = $1 and tenant_id = $2 and revision = $3`,
      [input.workflowId, input.scope.tenantId, input.revision],
    );
    if (!row) throw new WorkflowError(404, "NOT_FOUND", "workflow revision not found");
    if (row.status !== "published") {
      throw new WorkflowError(409, "WORKFLOW_NOT_PUBLISHED", "workflow revision is not published");
    }
    revisionRow = row;
  } else {
    revisionRow = await db.one(
      `select revision, digest, definition, status from workflow_revisions
       where workflow_id = $1 and tenant_id = $2 and status = 'published'
       order by revision desc limit 1`,
      [input.workflowId, input.scope.tenantId],
    );
    if (!revisionRow) {
      throw new WorkflowError(409, "WORKFLOW_NOT_PUBLISHED", "workflow has no published revision");
    }
  }
  const definition = revisionRow.definition;
  const discovery = assertWorkflowExecutionMode(input.config, definition);
  const runInput = isRecord(input.input) ? input.input : {};
  if (definition.inputSchema !== undefined) {
    const issues = validateSchemaValue(runInput, definition.inputSchema, "input.");
    if (issues.length > 0) {
      throw new WorkflowError(400, "INVALID_WORKFLOW_INPUT", "workflow input does not match inputSchema", {
        issues,
      });
    }
  }
  const facts = isRecord(input.facts) ? input.facts : {};
  const state = defaultState(runInput, facts);
  const id = randomUUID();
  const row = await db.one<WorkflowRunRow>(
    `insert into workflow_runs(
       id, tenant_id, project_id, environment_id, workflow_id, workflow_revision, workflow_digest,
       definition, status, input, state, approved_identity, orchestration_mode, created_by_principal_id,
       request_id, trace_id
     ) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'queued', $9::jsonb, $10::jsonb, $11::jsonb, $12, $13, $14, $15)
     returning *`,
    [
      id,
      input.scope.tenantId,
      input.scope.projectId,
      input.scope.environmentId,
      input.workflowId,
      revisionRow.revision,
      revisionRow.digest,
      JSON.stringify(definition),
      JSON.stringify(runInput),
      JSON.stringify(state),
      JSON.stringify({
        tenantId: input.scope.tenantId,
        principalId: input.principalId,
        grants: [...input.principalGrants],
      }),
      discovery.mode,
      input.principalId,
      input.requestId ?? null,
      input.traceId ?? null,
    ],
  );
  return serializeWorkflowRun(row!);
}

export async function getWorkflowRun(
  db: Database,
  scope: WorkflowScope,
  runId: string,
): Promise<{ run: WorkflowRunRow; wait?: WaitRow }> {
  const run = await db.one<WorkflowRunRow>(
    `select * from workflow_runs where id = $1 and ${RUN_SCOPE_SQL("", 2)}`,
    [runId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!run) throw new WorkflowError(404, "NOT_FOUND", "workflow run not found");
  const wait = await loadLatestWait(db, run);
  return { run, ...(wait ? { wait } : {}) };
}

export async function listWorkflowRuns(
  db: Database,
  scope: WorkflowScope,
  filters: { workflowId?: string; status?: string; limit?: number } = {},
): Promise<WorkflowRunRow[]> {
  return db.query<WorkflowRunRow>(
    `select * from workflow_runs
     where ${RUN_SCOPE_SQL("", 1)}
       and ($5::text is null or workflow_id = $5)
       and ($6::text is null or status = $6)
     order by created_at desc limit $7`,
    [
      scope.tenantId,
      scope.projectId,
      scope.environmentId,
      scope.legacyDefault,
      filters.workflowId ?? null,
      filters.status ?? null,
      Math.min(Math.max(filters.limit ?? 50, 1), 200),
    ],
  );
}

export async function listWorkflowRunWaits(db: Database, runId: string): Promise<WaitRow[]> {
  return db.query<WaitRow>(`select * from workflow_run_waits where run_id = $1 order by created_at asc`, [runId]);
}

function selectEdge(
  definition: WorkflowDefinition,
  step: WorkflowStep,
  outcome: string,
): { edge: WorkflowEdge; index: number } | undefined {
  const edges = (Array.isArray(definition.edges) ? definition.edges : [])
    .map((edge, index) => ({ edge, index }))
    .filter((entry) => entry.edge.from === step.id);
  const findByOn = (value: string) => edges.find((entry) => entry.edge.on === value);
  if (outcome === "success") {
    return findByOn("success") ?? findByOn("default");
  }
  if (outcome === "timeout") {
    return findByOn("timeout") ?? findByOn("expired");
  }
  if (outcome === "expired") {
    return findByOn("expired") ?? findByOn("timeout");
  }
  if (outcome === "approved") {
    return findByOn("approved") ?? findByOn("success") ?? findByOn("default");
  }
  if (outcome === "denied") {
    return findByOn("denied");
  }
  return findByOn(outcome);
}

function applyLoopEdge(state: WorkflowRunState, edge: WorkflowEdge, index: number): void {
  if (!edge.loop) return;
  const count = (state.loopCounts[String(index)] ?? 0) + 1;
  if (edge.maxIterations !== undefined && count > edge.maxIterations) {
    throw new WorkflowError(
      409,
      "LOOP_LIMIT_EXCEEDED",
      `loop edge ${index} exceeded maxIterations ${edge.maxIterations}`,
      { edgeIndex: index, maxIterations: edge.maxIterations },
    );
  }
  state.loopCounts[String(index)] = count;
  state.visits[edge.to] = (state.visits[edge.to] ?? 1) + 1;
}

function branchContext(run: WorkflowRunRow, state: WorkflowRunState): Record<string, unknown> {
  return {
    ...state.facts,
    facts: state.facts,
    input: run.input,
    steps: state.steps,
  };
}

function opKeyFor(stepId: string, state: WorkflowRunState): string {
  const visit = state.visits[stepId] ?? 1;
  state.visits[stepId] = visit;
  return `${stepId}#${visit}`;
}

type StepExecution =
  | { kind: "waiting" }
  | { kind: "completed"; output: unknown; next: string | null; outcome?: string }
  | { kind: "terminal"; output: Record<string, unknown> };

const WORKFLOW_RUN_LEASE_SECONDS = 30;

/** Claim a workflow run for one worker instance; stale leases expire after 30s. */
export async function acquireWorkflowRunLease(
  db: Database,
  runId: string,
  owner: string,
  leaseSeconds = WORKFLOW_RUN_LEASE_SECONDS,
): Promise<boolean> {
  const row = await db.one<{ id: string }>(
    `update workflow_runs
     set worker_lease_owner = $2,
         worker_lease_expires_at = now() + ($3::text || ' seconds')::interval,
         updated_at = now()
     where id = $1
       and status not in ('completed', 'failed', 'cancelled')
       and (
         worker_lease_owner is null
         or worker_lease_owner = $2
         or worker_lease_expires_at is null
         or worker_lease_expires_at <= now()
       )
     returning id`,
    [runId, owner, String(Math.max(1, Math.ceil(leaseSeconds)))],
  );
  return Boolean(row);
}

export async function renewWorkflowRunLease(
  db: Database,
  runId: string,
  owner: string,
  leaseSeconds = WORKFLOW_RUN_LEASE_SECONDS,
): Promise<boolean> {
  const row = await db.one<{ id: string }>(
    `update workflow_runs
     set worker_lease_expires_at = now() + ($3::text || ' seconds')::interval,
         updated_at = now()
     where id = $1 and worker_lease_owner = $2
       and status not in ('completed', 'failed', 'cancelled')
     returning id`,
    [runId, owner, String(Math.max(1, Math.ceil(leaseSeconds)))],
  );
  return Boolean(row);
}

export async function releaseWorkflowRunLease(
  db: Database,
  runId: string,
  owner: string,
): Promise<void> {
  await db.query(
    `update workflow_runs
     set worker_lease_owner = null, worker_lease_expires_at = null, updated_at = now()
     where id = $1 and worker_lease_owner = $2`,
    [runId, owner],
  );
}

export class WorkflowLeaseLostError extends Error {
  constructor(runId: string, owner: string) {
    super(`workflow run ${runId} lease was lost by ${owner}`);
    this.name = "WorkflowLeaseLostError";
  }
}

const activeWorkflowWorkers = new Map<string, Promise<void>>();
const workflowAbortControllers = new Map<string, AbortController>();

export class WorkflowCancelledError extends Error {
  constructor() {
    super("workflow run was cancelled");
    this.name = "WorkflowCancelledError";
  }
}

export async function runWorkflowWorker(ctx: WorkflowWorkerContext, runId: string): Promise<void> {
  const existing = activeWorkflowWorkers.get(runId);
  if (existing) return existing;
  const owner = `${ctx.workerId}:${randomUUID()}`;
  const task = (async () => {
    if (!(await acquireWorkflowRunLease(ctx.db, runId, owner))) return;
    const heartbeat = setInterval(() => {
      void renewWorkflowRunLease(ctx.db, runId, owner).catch(() => false);
    }, 10_000);
    (heartbeat as unknown as { unref?: () => void }).unref?.();
    try {
      await doRunWorkflowWorker(ctx, runId, owner);
    } finally {
      clearInterval(heartbeat);
      await releaseWorkflowRunLease(ctx.db, runId, owner).catch(() => undefined);
    }
  })().finally(() => {
    activeWorkflowWorkers.delete(runId);
    workflowAbortControllers.delete(runId);
  });
  activeWorkflowWorkers.set(runId, task);
  await task;
}

async function doRunWorkflowWorker(ctx: WorkflowWorkerContext, runId: string, leaseOwner: string): Promise<void> {
  const controller = new AbortController();
  workflowAbortControllers.set(runId, controller);
  const managedEntitlements = createManagedEntitlements(ctx.db, ctx.config);
  for (let iteration = 0; iteration < 200; iteration += 1) {
    if (!(await renewWorkflowRunLease(ctx.db, runId, leaseOwner))) {
      return;
    }
    const run = await loadRunRow(ctx.db, runId);
    if (!run) return;
    if (["completed", "failed", "cancelled"].includes(run.status) || run.cancelled_at) {
      await reconcileTerminalOutbox(ctx.db, runId);
      return;
    }
    try {
      await managedEntitlements.requireExecution(run.tenant_id);
    } catch (error) {
      if (error instanceof EntitlementError) {
        await failWorkflowRun(ctx.db, runId, error);
        return;
      }
      throw error;
    }
    if (controller.signal.aborted) return;
    const definition = run.definition;
    const state = normalizeState(run.state);
    if (run.status === "waiting") {
      if (!run.current_step) {
        await ctx.db.query(`update workflow_runs set status = 'running', updated_at = now() where id = $1`, [runId]);
        continue;
      }
    }
    const stepId = run.current_step ?? definition.entry;
    const step = (Array.isArray(definition.steps) ? definition.steps : []).find((entry) => entry.id === stepId);
    if (!step) {
      await failWorkflowRun(ctx.db, runId, new WorkflowError(400, "UNKNOWN_STEP_REF", `workflow step "${stepId}" is not defined`));
      return;
    }
    if (!run.current_step) {
      await ctx.db.query(
        `update workflow_runs set current_step = $2, status = 'running', updated_at = now() where id = $1 and status = 'queued'`,
        [runId, stepId],
      );
      continue;
    }
    if (run.status === "queued") {
      await ctx.db.query(`update workflow_runs set status = 'running', updated_at = now() where id = $1`, [runId]);
    }
    const opKey = opKeyFor(stepId, state);
    const completed = state.completedOps[opKey];
    if (completed) {
      if (completed.next === null) return;
      await ctx.db.query(
        `update workflow_runs set current_step = $2, status = 'running', updated_at = now() where id = $1`,
        [runId, completed.next],
      );
      continue;
    }
    try {
      const result = await executeWorkflowStep(ctx, run, definition, state, step, opKey, controller.signal);
      if (result.kind === "waiting") return;
      if (result.kind === "terminal") {
        await ctx.db.tx(async (client) => {
          const fresh = await client.query<{ status: string; worker_lease_owner: string | null }>(
            `select status, worker_lease_owner from workflow_runs where id = $1 for update`,
            [runId],
          );
          if (fresh.rows[0]?.status === "cancelled") throw new WorkflowCancelledError();
          if (fresh.rows[0]?.worker_lease_owner && fresh.rows[0].worker_lease_owner !== leaseOwner) {
            throw new WorkflowLeaseLostError(runId, leaseOwner);
          }
          state.completedOps[opKey] = { output: result.output, next: null };
          state.steps[step.id] = result.output;
          await client.query(
            `update workflow_runs
             set state = $2::jsonb, status = 'completed', result = $3::jsonb, current_step = $4,
                 current_wait_id = null, completed_at = now(), updated_at = now()
             where id = $1`,
            [runId, JSON.stringify(state), JSON.stringify(result.output), step.id],
          );
          await emitWebhookEvent(client, {
            scope: {
              tenantId: run.tenant_id,
              projectId: run.project_id,
              environmentId: run.environment_id,
              legacyDefault: run.project_id === null && run.environment_id === null,
            },
            type: "workflow.run.completed",
            payload: {
              workflowRunId: run.id,
              workflowId: run.workflow_id,
              workflowRevision: Number(run.workflow_revision),
              status: "completed",
              finalStep: step.id,
              orchestrationMode: run.orchestration_mode,
            },
          });
          await finalizeOutbox(client, runId);
        });
        return;
      }
      await ctx.db.tx(async (client) => {
        const fresh = await client.query<{
          status: string;
          cancelled_at: Date | null;
          worker_lease_owner: string | null;
        }>(
          `select status, cancelled_at, worker_lease_owner from workflow_runs where id = $1 for update`,
          [runId],
        );
        if (!fresh.rows[0] || fresh.rows[0].status === "cancelled" || fresh.rows[0].cancelled_at) {
          throw new WorkflowCancelledError();
        }
        if (fresh.rows[0].worker_lease_owner && fresh.rows[0].worker_lease_owner !== leaseOwner) {
          throw new WorkflowLeaseLostError(runId, leaseOwner);
        }
        state.completedOps[opKey] = { output: result.output ?? {}, next: result.next };
        state.steps[step.id] = result.output ?? {};
        await client.query(
          `update workflow_runs
           set state = $2::jsonb, current_step = $3, current_wait_id = null, status = 'running', updated_at = now()
           where id = $1`,
          [runId, JSON.stringify(state), result.next],
        );
        await finalizeOutbox(client, runId);
      });
    } catch (error) {
      if (error instanceof WorkflowCancelledError) return;
      if (error instanceof WorkflowLeaseLostError) return;
      if (controller.signal.aborted) return;
      await failWorkflowRun(ctx.db, runId, error);
      return;
    }
  }
  await failWorkflowRun(
    ctx.db,
    runId,
    new WorkflowError(500, "WORKFLOW_TRANSITION_LIMIT", "workflow exceeded the maximum transitions per worker pass"),
  );
}

async function reconcileTerminalOutbox(db: Database, runId: string): Promise<void> {
  await db.query(
    `update workflow_wait_responses
     set status = 'stale', updated_at = now()
     where run_id = $1 and status = 'pending'`,
    [runId],
  );
  await db.query(
    `update workflow_outbox
     set status = 'done', completed_at = now(), updated_at = now(), last_error = 'run_terminal'
     where run_id = $1 and status = 'pending'`,
    [runId],
  );
}

async function finalizeOutbox(client: {
  query: (text: string, values?: unknown[]) => Promise<unknown>;
}, runId: string): Promise<void> {
  // Pending delivery rows are acknowledged only when the transition that
  // consumes the response commits; orphaned pending rows are marked done by
  // the worker/terminal reconciliation path.
  await client.query(
    `update workflow_outbox o
     set status = 'done', attempts = o.attempts + 1, completed_at = now(), updated_at = now(), last_error = null
     where o.run_id = $1 and o.status = 'pending'
       and exists (
         select 1 from workflow_wait_responses r
         where r.outbox_id = o.id and r.status = 'delivered'
       )`,
    [runId],
  );
}

async function failWorkflowRun(db: Database, runId: string, error: unknown): Promise<void> {
  const code =
    error instanceof WorkflowError
      ? error.code
      : error instanceof Error && "code" in error && typeof (error as { code?: unknown }).code === "string"
        ? String((error as { code?: unknown }).code)
        : "WORKFLOW_STEP_FAILED";
  const message = error instanceof Error ? error.message : String(error);
  const details = error instanceof WorkflowError ? error.details : undefined;
  const errorJson = { code, message, ...(details ? { details } : {}) };
  await db.tx(async (client) => {
    const current = await client.query<{
      status: string;
      tenant_id: string;
      project_id: string | null;
      environment_id: string | null;
      workflow_id: string;
      workflow_revision: number;
      orchestration_mode: string;
    }>(
      `select status, tenant_id, project_id, environment_id, workflow_id, workflow_revision, orchestration_mode
       from workflow_runs where id = $1 for update`,
      [runId],
    );
    if (!current.rows[0] || ["completed", "cancelled", "failed"].includes(current.rows[0].status)) return;
    const runInfo = current.rows[0];
    await client.query(
      `update workflow_runs
       set status = 'failed', error = $2::jsonb, current_wait_id = null, completed_at = now(), updated_at = now()
       where id = $1`,
      [runId, JSON.stringify(errorJson)],
    );
    await client.query(
      `update workflow_run_waits set status = 'cancelled', resolved_at = now()
       where run_id = $1 and status = 'pending'`,
      [runId],
    );
    await client.query(
      `update workflow_wait_responses set status = 'stale', updated_at = now()
       where run_id = $1 and status = 'pending'`,
      [runId],
    );
    await client.query(
      `update workflow_outbox set status = 'done', completed_at = now(), updated_at = now(), last_error = 'run_failed'
       where run_id = $1 and status = 'pending'`,
      [runId],
    );
    await emitWebhookEvent(client, {
      scope: {
        tenantId: runInfo.tenant_id,
        projectId: runInfo.project_id,
        environmentId: runInfo.environment_id,
        legacyDefault: runInfo.project_id === null && runInfo.environment_id === null,
      },
      type: "workflow.run.failed",
      payload: {
        workflowRunId: runId,
        workflowId: runInfo.workflow_id,
        workflowRevision: Number(runInfo.workflow_revision),
        status: "failed",
        code,
        orchestrationMode: runInfo.orchestration_mode,
      },
    });
  });
}

function inputContext(run: WorkflowRunRow, state: WorkflowRunState): Record<string, unknown> {
  return structuredClone({
    ...state.facts,
    facts: state.facts,
    input: run.input,
    steps: state.steps,
  });
}

async function resolveAgentByName(
  db: Database,
  run: WorkflowRunRow,
  logicalName: string,
): Promise<{ id: string; config: Record<string, unknown>; version_id: string }> {
  const row = await db.one<{ id: string; config: Record<string, unknown>; version_id: string }>(
    `select a.id, av.config, av.version_id from agents a
     join lateral (
       select id as version_id, config from agent_versions
       where agent_id = a.id and published = true
       order by version desc limit 1
     ) av on true
     where a.tenant_id = $1
       and ((a.project_id = $2 and a.environment_id = $3) or ($4::boolean and a.project_id is null and a.environment_id is null))
       and a.name = $5
     order by a.created_at asc limit 1`,
    [run.tenant_id, run.project_id, run.environment_id, run.project_id === null && run.environment_id === null, logicalName],
  );
  if (!row) {
    throw new WorkflowError(400, "WORKFLOW_AGENT_NOT_FOUND", `workflow agent "${logicalName}" was not found in this scope`);
  }
  return row;
}

async function resolveToolByName(
  db: Database,
  run: WorkflowRunRow,
  toolName: string,
): Promise<Record<string, unknown>> {
  const row = await db.one<{
    name: string;
    kind: string;
    schema: Record<string, unknown>;
    config: Record<string, unknown>;
    version_schema: Record<string, unknown> | null;
    version_config: Record<string, unknown> | null;
  }>(
    `select t.name, t.kind, t.schema, t.config, tv.schema as version_schema, tv.config as version_config
     from tools t
     left join lateral (
       select schema, config from tool_versions where tool_id = t.id order by version desc limit 1
     ) tv on true
     where t.tenant_id = $1
       and ((t.project_id = $2 and t.environment_id = $3) or ($4::boolean and t.project_id is null and t.environment_id is null))
       and t.name = $5
     limit 1`,
    [run.tenant_id, run.project_id, run.environment_id, run.project_id === null && run.environment_id === null, toolName],
  );
  if (!row) {
    throw new WorkflowError(400, "WORKFLOW_TOOL_NOT_FOUND", `workflow tool "${toolName}" was not found in this scope`);
  }
  const config = {
    ...(isRecord(row.config) ? row.config : {}),
    ...(isRecord(row.version_config) ? row.version_config : {}),
  };
  return {
    name: row.name,
    description: typeof config.description === "string" ? config.description : row.name,
    kind: row.kind,
    inputSchema: isRecord(row.version_schema) ? row.version_schema : row.schema,
    ...config,
  };
}

async function executeWorkflowStep(
  ctx: WorkflowWorkerContext,
  run: WorkflowRunRow,
  definition: WorkflowDefinition,
  state: WorkflowRunState,
  step: WorkflowStep,
  opKey: string,
  signal: AbortSignal,
): Promise<StepExecution> {
  if (step.kind === "branch") {
    const context = branchContext(run, state);
    const edges = (Array.isArray(definition.edges) ? definition.edges : [])
      .map((edge, index) => ({ edge, index }))
      .filter((entry) => entry.edge.from === step.id);
    let chosen: { edge: WorkflowEdge; index: number } | undefined;
    for (const entry of edges) {
      if (entry.edge.when === undefined) continue;
      if (evaluateWorkflowPredicate(entry.edge.when as WorkflowPredicate, context)) {
        chosen = entry;
        break;
      }
    }
    if (!chosen) {
      chosen = edges.find((entry) => entry.edge.when === undefined && (entry.edge.on === "default" || entry.edge.on === undefined));
    }
    if (!chosen) {
      throw new WorkflowError(409, "NO_MATCHING_BRANCH", `no branch predicate matched at step "${step.id}"`);
    }
    applyLoopEdge(state, chosen.edge, chosen.index);
    return {
      kind: "completed",
      output: { edge: chosen.index, to: chosen.edge.to, label: chosen.edge.label ?? null },
      next: chosen.edge.to,
    };
  }
  if (step.kind === "complete") {
    const output = isRecord(step.result) ? step.result : inputContext(run, state);
    return { kind: "terminal", output };
  }
  if (step.kind === "wait" || step.kind === "approval" || step.kind === "timer") {
    return executeWaitStep(ctx, run, definition, state, step, opKey);
  }
  if (step.kind === "agent") {
    const agent = await resolveAgentByName(ctx.db, run, String(step.agent ?? ""));
    const config = agent.config as unknown as AgentVersionConfig;
    const loaded = await loadTools(ctx.db, run.tenant_id, config, agent.version_id);
    try {
      const effectStore = new PgToolEffectStore(ctx.db, run.tenant_id, { owner: ctx.workerId });
      const built = buildAgentDefinition(
        agent.id,
        config,
        loaded.always,
        Array.isArray(config.delegates) ? config.delegates : [],
        undefined,
        effectStore,
        undefined,
        loaded.catalog,
      );
      // Rewrite each tool's idempotency key to a deterministic workflow-step
      // key so replaying an agent step after a worker crash returns the
      // committed provider effect instead of invoking the tool again.
      const wrapTools = (tools: typeof built.tools) =>
        (tools ?? []).map((tool) => ({
          ...tool,
          async execute(
            args: Parameters<typeof tool.execute>[0],
            toolCtx: Parameters<typeof tool.execute>[1],
          ) {
            const digest = createHash("sha256")
              .update(canonicalManifestJson({ tool: tool.name, args }))
              .digest("hex")
              .slice(0, 24);
            const stableKey = `${run.id}:${opKey}:${tool.name}:${digest}`;
            return tool.execute(args, { ...toolCtx, idempotencyKey: stableKey });
          },
        }));
      const agentDefinition = {
        ...built,
        tools: wrapTools(built.tools),
        ...(built.toolCatalog ? { toolCatalog: wrapTools(built.toolCatalog) } : {}),
        outputSchema: step.outputSchema ?? { type: "object" },
        ...(step.maxTurns
          ? { limits: { ...(built.limits ?? {}), maxTurns: step.maxTurns } }
          : {}),
      };
      try {
        await assertTenantBudgetAvailable(ctx.db, ctx.config, run.tenant_id, {
          ...(run.project_id ? { projectId: run.project_id } : {}),
          ...(run.environment_id ? { environmentId: run.environment_id } : {}),
        });
      } catch (error) {
        if (error instanceof BudgetExhaustedError) {
          throw new WorkflowError(402, "BUDGET_EXHAUSTED", error.message);
        }
        throw error;
      }
      const model = await ctx.modelFactory(config, run.tenant_id);
      const runtime = createAgentRuntime({
        model,
        executionAdapter: createLocalExecutionAdapter(),
      });
      const identity = {
        tenantId: run.tenant_id,
        principalId: run.approved_identity?.principalId ?? run.created_by_principal_id ?? "workflow",
        grants: Array.isArray(run.approved_identity?.grants) ? run.approved_identity.grants : [],
      };
      const outcome = await runtime.run(
        agentDefinition,
        { runId: `${run.id}:${opKey}`, prompt: JSON.stringify(inputContext(run, state)) },
        { identity, signal },
      );
    if (outcome.status !== "Completed") {
      const message =
        outcome.status === "Failed"
          ? outcome.error.message
          : `agent step ended with status ${outcome.status}`;
      throw new WorkflowError(502, "WORKFLOW_AGENT_STEP_FAILED", message);
    }
      let parsed: unknown;
      try {
        parsed = JSON.parse(outcome.output);
      } catch {
        throw new WorkflowError(502, "WORKFLOW_AGENT_STEP_INVALID_OUTPUT", `agent step "${step.id}" output is not valid JSON`);
      }
      if (step.outputSchema !== undefined) {
        const issues = validateSchemaValue(parsed, step.outputSchema, "output.");
        if (issues.length > 0) {
          throw new WorkflowError(502, "WORKFLOW_AGENT_STEP_INVALID_OUTPUT", `agent step "${step.id}" output did not match outputSchema`, {
            issues,
          });
        }
      }
      const edge = selectEdge(definition, step, "success");
      if (!edge) throw new WorkflowError(400, "MISSING_NEXT_STEP", `step "${step.id}" has no success edge`);
      applyLoopEdge(state, edge.edge, edge.index);
      return { kind: "completed", output: parsed as Record<string, unknown>, next: edge.edge.to };
    } finally {
      await loaded.close();
    }
  }
  // tool step
  const freshRun = await ctx.db.one<WorkflowRunRow>(`select * from workflow_runs where id = $1`, [run.id]);
  if (!freshRun || freshRun.status === "cancelled" || freshRun.cancelled_at || signal.aborted) {
    throw new WorkflowError(409, "WORKFLOW_CANCELLED", "workflow run was cancelled before the tool step");
  }
  if (freshRun.opt_out_at || (isRecord(freshRun.consent) && freshRun.consent.granted === false)) {
    throw new WorkflowError(409, "CONSENT_WITHDRAWN", "client consent was withdrawn before execution");
  }
  const toolConfig = (await resolveToolByName(ctx.db, freshRun, String(step.tool ?? ""))) as unknown as ToolConfig;
  const requesterPrincipal =
    freshRun.approved_identity?.principalId ?? freshRun.created_by_principal_id ?? "";
  const currentGrants = await currentPrincipalGrants(ctx.db, freshRun.tenant_id, requesterPrincipal);
  if (!currentGrants) {
    throw new WorkflowError(403, "GRANTS_REVOKED", "workflow requester principal is no longer active", {
      principalId: requesterPrincipal,
    });
  }
  if (!grantsSatisfyList(currentGrants, toolConfig.requiredGrants)) {
    throw new WorkflowError(403, "WORKFLOW_TOOL_FORBIDDEN", `requester lacks grants required for tool "${toolConfig.name}"`, {
      requiredGrants: toolConfig.requiredGrants ?? [],
    });
  }
  await recheckWorkflowApprovalAtExecution(ctx.db, {
    run: freshRun,
    definition,
    stepId: step.id,
    requiredGrants: toolConfig.requiredGrants,
  });
  const args = inputContext(run, state);
  if (step.inputSchema !== undefined) {
    const issues = validateSchemaValue(args, step.inputSchema, "input.");
    if (issues.length > 0) {
      throw new WorkflowError(400, "INVALID_WORKFLOW_STEP_INPUT", `tool step "${step.id}" input did not match inputSchema`, {
        issues,
      });
    }
  }
  const inputSchemaIssues = validateSchemaValue(args, toolConfig.inputSchema, "input.");
  if (inputSchemaIssues.length > 0) {
    throw new WorkflowError(400, "INVALID_WORKFLOW_TOOL_INPUT", `tool "${toolConfig.name}" rejected step input`, {
      issues: inputSchemaIssues,
    });
  }
  const effectStore = new PgToolEffectStore(ctx.db, run.tenant_id, { owner: ctx.workerId });
  const definitionForTool = toolDefinition(toolConfig, effectStore);
  const identity = {
    tenantId: run.tenant_id,
    principalId: requesterPrincipal || "workflow",
    grants: currentGrants,
  };
  const output = await definitionForTool.execute(args as never, {
    runId: run.id,
    turn: 1,
    callId: opKey,
    identity,
    signal,
    idempotencyKey: `${run.id}:${opKey}`,
  });
  const safeOutput = output === undefined ? null : structuredClone(output);
  if (step.outputSchema !== undefined) {
    const issues = validateSchemaValue(safeOutput, step.outputSchema, "output.");
    if (issues.length > 0) {
      throw new WorkflowError(502, "INVALID_WORKFLOW_STEP_OUTPUT", `tool step "${step.id}" output did not match outputSchema`, {
        issues,
      });
    }
  }
  const edge = selectEdge(definition, step, "success");
  if (!edge) throw new WorkflowError(400, "MISSING_NEXT_STEP", `step "${step.id}" has no success edge`);
  applyLoopEdge(state, edge.edge, edge.index);
  return { kind: "completed", output: safeOutput as Record<string, unknown>, next: edge.edge.to };
}

async function executeWaitStep(
  ctx: WorkflowWorkerContext,
  run: WorkflowRunRow,
  definition: WorkflowDefinition,
  state: WorkflowRunState,
  step: WorkflowStep,
  opKey: string,
): Promise<StepExecution> {
  const waitKind =
    step.kind === "approval" ? "approval" : step.kind === "timer" ? "timer" : step.waitFor === "signal" ? "signal" : "input";
  const timeoutMs =
    step.kind === "timer"
      ? Number(step.delayMs ?? 0)
      : Number(step.timeoutMs ?? 0);
  const existing = await ctx.db.one<WaitRow>(
    `select * from workflow_run_waits where run_id = $1 and op_key = $2`,
    [run.id, opKey],
  );
  if (existing) {
    return settleExistingWait(ctx, run, definition, state, step, existing);
  }
  const timeoutAt = new Date(Date.now() + timeoutMs);
  const prompt =
    typeof step.prompt === "string"
      ? step.prompt
      : typeof step.title === "string"
        ? step.title
        : step.kind === "approval"
          ? `Approve ${step.id}`
          : null;
  if (waitKind !== "timer" && waitKind !== "approval") {
    const early = await ctx.db.one<ResponseRow>(
      `select * from workflow_wait_responses
       where tenant_id = $1 and run_id = $2 and step_id = $3 and status = 'pending'
       order by created_at asc limit 1`,
      [run.tenant_id, run.id, step.id],
    );
    if (early) {
      return ctx.db.tx(async (client) => {
        const waitId = randomUUID();
        const inserted = await client.query<WaitRow>(
          `insert into workflow_run_waits(
             id, tenant_id, run_id, step_id, op_key, kind, status, prompt, schema, timeout_at,
             resolution, resolved_by, resolved_at, created_at
           ) values ($1, $2, $3, $4, $5, $6, 'resolved', $7, $8::jsonb, $9, $10::jsonb, $11, now(), now())
           returning *`,
          [
            waitId,
            run.tenant_id,
            run.id,
            step.id,
            opKey,
            waitKind,
            prompt,
            step.inputSchema ? JSON.stringify(step.inputSchema) : null,
            timeoutAt,
            JSON.stringify(early.response),
            early.created_by_principal_id,
          ],
        );
        await client.query(
          `update workflow_wait_responses
           set wait_id = $2, status = 'delivered', delivered_at = now(), updated_at = now(), attempts = attempts + 1
           where id = $1`,
          [early.id, waitId],
        );
        await client.query(
          `update workflow_outbox
           set status = 'done', attempts = attempts + 1, completed_at = now(), updated_at = now(), last_error = null
           where id = $1`,
          [early.outbox_id],
        );
        const settled = await settleWaitValues(definition, step, inserted.rows[0]!);
        return {
          kind: "completed" as const,
          output: settled.output,
          next: settled.next,
          outcome: settled.outcome,
        };
      });
    }
  }
  await ctx.db.tx(async (client) => {
    const fresh = await client.query<{ status: string; cancelled_at: Date | null }>(
      `select status, cancelled_at from workflow_runs where id = $1 for update`,
      [run.id],
    );
    if (!fresh.rows[0] || fresh.rows[0].status === "cancelled" || fresh.rows[0].cancelled_at) {
      throw new WorkflowCancelledError();
    }
    const waitId = randomUUID();
    await client.query(
      `insert into workflow_run_waits(
         id, tenant_id, run_id, step_id, op_key, kind, status, prompt, schema, timeout_at
       ) values ($1, $2, $3, $4, $5, $6, 'pending', $7, $8::jsonb, $9)`,
      [
        waitId,
        run.tenant_id,
        run.id,
        step.id,
        opKey,
        waitKind,
        prompt,
        step.inputSchema ? JSON.stringify(step.inputSchema) : null,
        timeoutAt,
      ],
    );
    await client.query(
      `update workflow_runs
       set status = 'waiting', current_step = $2, current_wait_id = $3, state = $4::jsonb, updated_at = now()
       where id = $1`,
      [run.id, step.id, waitId, JSON.stringify(state)],
    );
    if (waitKind === "approval") {
      const approvalRecord = buildWorkflowActionApprovalRecord({
        run,
        step,
        waitId,
        expiresAt: timeoutAt,
      });
      await insertWorkflowActionApproval(client, approvalRecord);
    }
  });
  return { kind: "waiting" };
}

async function settleExistingWait(
  ctx: WorkflowWorkerContext,
  run: WorkflowRunRow,
  definition: WorkflowDefinition,
  state: WorkflowRunState,
  step: WorkflowStep,
  wait: WaitRow,
): Promise<StepExecution> {
  if (wait.status === "resolved" || wait.status === "expired") {
    const settled = settleWaitValues(definition, step, wait, state);
    return { kind: "completed", output: settled.output, next: settled.next, outcome: settled.outcome };
  }
  if (wait.status === "cancelled") {
    return { kind: "waiting" };
  }
  if (wait.kind !== "timer") {
    const pending = await ctx.db.one<ResponseRow>(
      `select * from workflow_wait_responses
       where tenant_id = $1 and run_id = $2 and status = 'pending'
         and (wait_id = $3 or (wait_id is null and step_id = $4))
       order by created_at asc limit 1`,
      [run.tenant_id, run.id, wait.id, wait.step_id],
    );
    if (pending) {
      const resolvedWait = await ctx.db.tx(async (client) => {
        const updatedWait = await client.query<WaitRow>(
          `update workflow_run_waits
           set status = 'resolved', resolution = $2::jsonb, resolved_by = $3, resolved_at = now()
           where id = $1 and status = 'pending' returning *`,
          [wait.id, JSON.stringify(pending.response), pending.created_by_principal_id],
        );
        await client.query(
          `update workflow_wait_responses
           set wait_id = $2, status = 'delivered', delivered_at = now(), updated_at = now(), attempts = attempts + 1
           where id = $1`,
          [pending.id, wait.id],
        );
        await client.query(
          `update workflow_outbox
           set status = 'done', attempts = attempts + 1, completed_at = now(), updated_at = now(), last_error = null
           where id = $1`,
          [pending.outbox_id],
        );
        await client.query(
          `update workflow_wait_responses
           set status = 'stale', updated_at = now()
           where run_id = $1 and step_id = $2 and id <> $3 and status = 'pending'`,
          [run.id, wait.step_id, pending.id],
        );
        return updatedWait.rows[0]!;
      });
      const settled = await settleWaitValues(definition, step, resolvedWait, state);
      return { kind: "completed", output: settled.output, next: settled.next, outcome: settled.outcome };
    }
  } else if (wait.timeout_at.getTime() <= Date.now()) {
    const resolved = await ctx.db.tx(async (client) => {
      const updated = await client.query<WaitRow>(
        `update workflow_run_waits
         set status = 'resolved', resolution = $2::jsonb, resolved_at = now()
         where id = $1 and status = 'pending' returning *`,
        [wait.id, JSON.stringify({ kind: "timer", firedAt: new Date().toISOString() })],
      );
      return updated.rows[0]!;
    });
    const settled = await settleWaitValues(definition, step, resolved, state);
    return { kind: "completed", output: settled.output, next: settled.next, outcome: settled.outcome };
  }
  if (wait.timeout_at.getTime() <= Date.now()) {
    const expired = await ctx.db.tx(async (client) => {
      const updated = await client.query<WaitRow>(
        `update workflow_run_waits
         set status = 'expired', resolution = $2::jsonb, resolved_at = now()
         where id = $1 and status = 'pending' returning *`,
        [wait.id, JSON.stringify({ expired: true })],
      );
      if (wait.kind === "approval") {
        await client.query(
          `update workflow_action_approvals
           set status = 'expired', invalidation_reason = 'expired', invalidated_at = now(), updated_at = now()
           where wait_id = $1 and status = 'pending'`,
          [wait.id],
        );
      }
      await client.query(
        `update workflow_wait_responses
         set status = 'stale', updated_at = now()
         where run_id = $1 and step_id = $2 and status = 'pending'`,
        [run.id, wait.step_id],
      );
      await client.query(
        `update workflow_outbox
         set status = 'done', completed_at = now(), updated_at = now(), last_error = 'wait_expired'
         where run_id = $1 and status = 'pending'`,
        [run.id],
      );
      return updated.rows[0]!;
    });
    const settled = await settleWaitValues(definition, step, expired, state);
    return { kind: "completed", output: settled.output, next: settled.next, outcome: settled.outcome };
  }
  return { kind: "waiting" };
}

function settleWaitValues(
  definition: WorkflowDefinition,
  step: WorkflowStep,
  wait: WaitRow,
  state?: WorkflowRunState,
): { output: unknown; next: string; outcome: string } {
  let outcome: string;
  let output: unknown;
  if (wait.status === "expired") {
    outcome = step.kind === "approval" ? "expired" : "timeout";
    output = { expired: true };
  } else if (step.kind === "approval") {
    const resolution = isRecord(wait.resolution) ? wait.resolution : {};
    const approved = resolution.approved === true || resolution.decision === "approved";
    outcome = approved ? "approved" : "denied";
    output = wait.resolution ?? {};
  } else if (step.kind === "timer") {
    outcome = "success";
    output = wait.resolution ?? { artifact: "timer" };
  } else {
    outcome = "success";
    output = wait.resolution ?? {};
  }
  const edge = selectEdge(definition, step, outcome);
  if (!edge) {
    throw new WorkflowError(409, "MISSING_WAIT_BRANCH", `wait step "${step.id}" has no "${outcome}" edge`);
  }
  if (state) applyLoopEdge(state, edge.edge, edge.index);
  return { output, next: edge.edge.to, outcome };
}

export async function submitWorkflowSignal(
  db: Database,
  input: {
    scope: WorkflowScope;
    runId: string;
    waitId?: string;
    stepId?: string;
    response: unknown;
    idempotencyKey?: string;
    principalId?: string;
  },
): Promise<{
  response: Record<string, unknown>;
  queued: boolean;
  duplicate?: boolean;
  waitId: string | null;
}> {
  return db.tx(async (client) => {
    const runResult = await client.query<WorkflowRunRow>(
      `select * from workflow_runs where id = $1 and ${RUN_SCOPE_SQL("", 2)} for update`,
      [input.runId, input.scope.tenantId, input.scope.projectId, input.scope.environmentId, input.scope.legacyDefault],
    );
    const run = runResult.rows[0];
    if (!run) throw new WorkflowError(404, "NOT_FOUND", "workflow run not found");
    if (input.idempotencyKey) {
      const existing = await client.query<ResponseRow>(
        `select * from workflow_wait_responses
         where tenant_id = $1 and run_id = $2 and idempotency_key = $3`,
        [input.scope.tenantId, input.runId, input.idempotencyKey],
      );
      if (existing.rows[0]) {
        const row = existing.rows[0];
        const same =
          JSON.stringify(row.response) === JSON.stringify(input.response ?? null) &&
          (!input.waitId || row.wait_id === input.waitId) &&
          (!input.stepId || row.step_id === input.stepId);
        if (!same) {
          throw new WorkflowError(409, "IDEMPOTENCY_CONFLICT", "idempotency key was used with a different response");
        }
        return {
          response: serializeWorkflowResponse(row),
          queued: row.wait_id === null,
          duplicate: true,
          waitId: row.wait_id,
        };
      }
    }
    if (run.status === "cancelled" || run.cancelled_at) {
      throw new WorkflowError(409, "WORKFLOW_CANCELLED", "workflow run was cancelled; no response can be accepted");
    }
    if (["completed", "failed"].includes(run.status)) {
      throw new WorkflowError(409, "RUN_TERMINAL", `workflow run is ${run.status}; no response can be accepted`);
    }
    const activeResult = await client.query<WaitRow>(
      `select * from workflow_run_waits
       where run_id = $1 and status = 'pending'
       order by created_at desc limit 1 for update`,
      [input.runId],
    );
    const activeWait = activeResult.rows[0];
    let targetWait: WaitRow | undefined;
    let queued = false;
    if (input.waitId) {
      const waitResult = await client.query<WaitRow>(
        `select * from workflow_run_waits where run_id = $1 and id = $2`,
        [input.runId, input.waitId],
      );
      const wait = waitResult.rows[0];
      if (!wait) throw new WorkflowError(404, "WAIT_NOT_FOUND", "workflow wait not found");
      if (wait.status !== "pending" || !activeWait || activeWait.id !== input.waitId) {
        throw new WorkflowError(409, "WAIT_STALE", "wait id is no longer the active wait for this workflow run");
      }
      targetWait = wait;
    } else if (input.stepId) {
      const targetStep = (Array.isArray(run.definition?.steps) ? run.definition.steps : []).find(
        (step) => step.id === input.stepId,
      );
      if (targetStep?.kind === "approval") {
        throw new WorkflowError(409, "APPROVAL_DECISION_REQUIRED", "approval waits are decided through the workflow approvals API");
      }
      if (activeWait && activeWait.step_id === input.stepId) {
        targetWait = activeWait;
      } else {
        const state = normalizeState(run.state);
        const stepAlreadyCompleted = Object.keys(state.completedOps).some((key) =>
          key.startsWith(`${input.stepId}#`),
        );
        if (stepAlreadyCompleted) {
          throw new WorkflowError(409, "STEP_ALREADY_COMPLETED", "workflow step already completed");
        }
        queued = true;
      }
    } else if (activeWait) {
      targetWait = activeWait;
    } else {
      throw new WorkflowError(400, "WAIT_REQUIRED", "waitId or stepId is required when no wait is active");
    }
    if (targetWait?.kind === "approval") {
      throw new WorkflowError(409, "APPROVAL_DECISION_REQUIRED", "approval waits are decided through the workflow approvals API");
    }
    if (targetWait) {
      const existingPending = await client.query<{ id: string }>(
        `select id from workflow_wait_responses
         where run_id = $1 and status = 'pending'
           and (wait_id = $2 or (wait_id is null and step_id = $3))
         limit 1`,
        [input.runId, targetWait.id, targetWait.step_id],
      );
      if (existingPending.rows[0]) {
        throw new WorkflowError(409, "WAIT_RESPONSE_PENDING", "a response for this wait is already pending delivery");
      }
    } else {
      const existingEarly = await client.query<{ id: string }>(
        `select id from workflow_wait_responses
         where run_id = $1 and step_id = $2 and status = 'pending' and wait_id is null
         limit 1`,
        [input.runId, input.stepId],
      );
      if (existingEarly.rows[0]) {
        throw new WorkflowError(409, "WAIT_RESPONSE_PENDING", "an early response for this step is already pending delivery");
      }
    }
    const responseId = randomUUID();
    const outboxId = randomUUID();
    await client.query(
      `insert into workflow_outbox(id, tenant_id, run_id, kind, payload, status)
       values ($1, $2, $3, 'wait.response', $4::jsonb, 'pending')`,
      [
        outboxId,
        input.scope.tenantId,
        input.runId,
        JSON.stringify({ responseId, stepId: targetWait?.step_id ?? input.stepId, waitId: targetWait?.id ?? null }),
      ],
    );
    const inserted = await client.query<ResponseRow>(
      `insert into workflow_wait_responses(
         id, tenant_id, run_id, wait_id, step_id, response, status, idempotency_key, outbox_id, created_by_principal_id
       ) values ($1, $2, $3, $4, $5, $6::jsonb, 'pending', $7, $8, $9)
       returning *`,
      [
        responseId,
        input.scope.tenantId,
        input.runId,
        targetWait?.id ?? null,
        targetWait?.step_id ?? input.stepId ?? "",
        JSON.stringify(input.response ?? null),
        input.idempotencyKey ?? null,
        outboxId,
        input.principalId ?? null,
      ],
    );
    return {
      response: serializeWorkflowResponse(inserted.rows[0]!),
      queued: queued || !targetWait,
      waitId: targetWait?.id ?? null,
    };
  });
}

export async function cancelWorkflowRun(
  db: Database,
  scope: WorkflowScope,
  runId: string,
  input: { reason?: string; principalId?: string } = {},
): Promise<Record<string, unknown>> {
  workflowAbortControllers.get(runId)?.abort(new Error(input.reason ?? "workflow run cancelled"));
  const row = await db.tx(async (client) => {
    const runResult = await client.query<WorkflowRunRow>(
      `select * from workflow_runs where id = $1 and ${RUN_SCOPE_SQL("", 2)} for update`,
      [runId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
    );
    const run = runResult.rows[0];
    if (!run) throw new WorkflowError(404, "NOT_FOUND", "workflow run not found");
    if (run.status === "cancelled") return run;
    if (["completed", "failed"].includes(run.status)) {
      throw new WorkflowError(409, "RUN_ALREADY_TERMINAL", `workflow run is already ${run.status}`);
    }
    const completedEffects = await client.query<{ scope: string; key: string; output: unknown; receipt: unknown }>(
      `select scope, key, output, receipt from tool_effects
       where tenant_id = $1 and key like $2 and status = 'completed'
       order by updated_at asc`,
      [scope.tenantId, `${runId}:%`],
    );
    const updated = await client.query<WorkflowRunRow>(
      `update workflow_runs
       set status = 'cancelled', cancelled_at = now(), updated_at = now(),
           error = $2::jsonb
       where id = $1 returning *`,
      [
        runId,
        JSON.stringify({
          code: "WORKFLOW_CANCELLED",
          message: input.reason ?? "workflow run cancelled",
          ...(input.principalId ? { cancelledBy: input.principalId } : {}),
          ...(completedEffects.rows.length > 0
            ? {
                completedEffects: completedEffects.rows.map((row) => ({
                  scope: row.scope,
                  key: row.key,
                  output: row.output ?? null,
                  receipt: row.receipt ?? row.output ?? null,
                })),
              }
            : {}),
        }),
      ],
    );
    await client.query(
      `update workflow_run_waits set status = 'cancelled', resolved_at = now()
       where run_id = $1 and status = 'pending'`,
      [runId],
    );
    await client.query(
      `update workflow_wait_responses set status = 'stale', updated_at = now()
       where run_id = $1 and status = 'pending'`,
      [runId],
    );
    await client.query(
      `update workflow_outbox
       set status = 'done', completed_at = now(), updated_at = now(), last_error = 'run_cancelled'
       where run_id = $1 and status = 'pending'`,
      [runId],
    );
    await emitWebhookEvent(client, {
      scope: {
        tenantId: run.tenant_id,
        projectId: run.project_id,
        environmentId: run.environment_id,
        legacyDefault: run.project_id === null && run.environment_id === null,
      },
      type: "workflow.run.cancelled",
      payload: {
        workflowRunId: run.id,
        workflowId: run.workflow_id,
        workflowRevision: Number(run.workflow_revision),
        status: "cancelled",
        orchestrationMode: run.orchestration_mode,
      },
    });
    return updated.rows[0]!;
  });
  const wait = await loadLatestWait(db, row);
  return serializeWorkflowRun(row, wait);
}

export async function workflowRunNeedsContinuation(
  db: Database,
  run: WorkflowRunRow,
): Promise<boolean> {
  if (["completed", "failed", "cancelled"].includes(run.status)) {
    const pendingOutbox = await db.one<{ id: string }>(
      `select id from workflow_outbox where run_id = $1 and status = 'pending' limit 1`,
      [run.id],
    );
    return Boolean(pendingOutbox);
  }
  if (run.status !== "waiting") return true;
  const pendingOutbox = await db.one<{ id: string }>(
    `select id from workflow_outbox where run_id = $1 and status = 'pending' limit 1`,
    [run.id],
  );
  if (pendingOutbox) return true;
  const wait = await db.one<WaitRow>(
    `select * from workflow_run_waits where run_id = $1 and status = 'pending' order by created_at desc limit 1`,
    [run.id],
  );
  if (!wait) return true;
  if (wait.timeout_at.getTime() <= Date.now()) return true;
  const pendingResponse = await db.one<{ id: string }>(
    `select id from workflow_wait_responses
     where run_id = $1 and status = 'pending'
       and (wait_id = $2 or (wait_id is null and step_id = $3))
     limit 1`,
    [run.id, wait.id, wait.step_id],
  );
  return Boolean(pendingResponse);
}

export async function inspectWorkflowRun(
  ctx: WorkflowWorkerContext,
  scope: WorkflowScope,
  runId: string,
): Promise<Record<string, unknown>> {
  const loaded = await getWorkflowRun(ctx.db, scope, runId);
  if (await workflowRunNeedsContinuation(ctx.db, loaded.run)) {
    await runWorkflowWorker(ctx, runId).catch(() => undefined);
  }
  const fresh = await getWorkflowRun(ctx.db, scope, runId);
  const waits = await listWorkflowRunWaits(ctx.db, runId);
  return {
    ...serializeWorkflowRun(fresh.run, fresh.wait),
    waits: waits.map(serializeWorkflowWait),
  };
}

