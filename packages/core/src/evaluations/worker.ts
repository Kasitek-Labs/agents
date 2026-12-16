import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Database } from "../../../db/src/db.js";
import type { CatalogScope } from "./catalog.js";

/**
 * Evaluation worker governance core (AGT-76).
 *
 * Provides per-tenant admission limits and cost reservations, atomic worker
 * leases for isolated evaluation runs, lease-guarded trial finalization,
 * sandbox resource cleanup/reconciliation and queue health reporting.
 *
 * Terminal run status, counters and retained trial evidence are never
 * mutated by cleanup, reconciliation, pause or drain operations.
 */

export class EvaluationQueueError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "EvaluationQueueError";
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export class EvaluationLeaseLostError extends Error {
  readonly runId: string;
  readonly owner: string;
  readonly epoch?: number;

  constructor(runId: string, owner: string, epoch?: number) {
    super(
      `evaluation run ${runId} lease was lost by ${owner}${epoch !== undefined ? ` at epoch ${epoch}` : ""}`,
    );
    this.name = "EvaluationLeaseLostError";
    this.runId = runId;
    this.owner = owner;
    if (epoch !== undefined) this.epoch = epoch;
  }
}

export interface EvaluationQueueLimits {
  maxConcurrentRuns: number;
  maxConcurrentTrials: number;
  maxCostUsdPerDay: number | null;
  reservedInteractiveSlots: number;
  paused: boolean;
}

export interface EvaluationQueueLimitsPatch {
  maxConcurrentRuns?: number;
  maxConcurrentTrials?: number;
  maxCostUsdPerDay?: number | null;
  reservedInteractiveSlots?: number;
  paused?: boolean;
}

export const DEFAULT_EVALUATION_QUEUE_LIMITS: EvaluationQueueLimits = {
  maxConcurrentRuns: 4,
  maxConcurrentTrials: 32,
  maxCostUsdPerDay: null,
  reservedInteractiveSlots: 0,
  paused: false,
};


type SqlRunner = Database | PoolClient;

interface QueueLimitsRow {
  tenant_id: string;
  max_concurrent_runs: number | string;
  max_concurrent_trials: number | string;
  max_cost_usd_per_day: number | string | null;
  reserved_interactive_slots: number | string;
  paused: boolean;
}

function isDatabase(runner: SqlRunner): runner is Database {
  return typeof (runner as Database).tx === "function";
}

async function sqlRows<T extends object = Record<string, unknown>>(
  runner: SqlRunner,
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  if (isDatabase(runner)) {
    return runner.query<T>(text, values);
  }
  const result = await runner.query(text, values);
  return result.rows as T[];
}

async function sqlOne<T extends object = Record<string, unknown>>(
  runner: SqlRunner,
  text: string,
  values: unknown[] = [],
): Promise<T | undefined> {
  const rows = await sqlRows<T>(runner, text, values);
  return rows[0];
}

function serializeQueueLimits(row: QueueLimitsRow): EvaluationQueueLimits {
  return {
    maxConcurrentRuns: Number(row.max_concurrent_runs),
    maxConcurrentTrials: Number(row.max_concurrent_trials),
    maxCostUsdPerDay:
      row.max_cost_usd_per_day === null || row.max_cost_usd_per_day === undefined
        ? null
        : Number(row.max_cost_usd_per_day),
    reservedInteractiveSlots: Number(row.reserved_interactive_slots),
    paused: Boolean(row.paused),
  };
}

function normalizeLeaseSeconds(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 30;
  return Math.max(1, Math.ceil(value));
}

function normalizeUsdInput(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new EvaluationQueueError(400, "INVALID_COST", `${field} must be a non-negative number`, {
      field,
    });
  }
  return value;
}

function normalizeBudgetUsd(value: unknown): number {
  const numeric = typeof value === "string" ? Number(value) : value;
  if (typeof numeric !== "number" || !Number.isFinite(numeric) || numeric < 0) return 0;
  return numeric;
}

function validateLimitsPatch(patch: EvaluationQueueLimitsPatch): void {
  if (
    patch.maxConcurrentRuns !== undefined &&
    (!Number.isInteger(patch.maxConcurrentRuns) || patch.maxConcurrentRuns < 1)
  ) {
    throw new EvaluationQueueError(
      400,
      "INVALID_QUEUE_LIMITS",
      "maxConcurrentRuns must be an integer >= 1",
      { field: "maxConcurrentRuns" },
    );
  }
  if (
    patch.maxConcurrentTrials !== undefined &&
    (!Number.isInteger(patch.maxConcurrentTrials) || patch.maxConcurrentTrials < 1)
  ) {
    throw new EvaluationQueueError(
      400,
      "INVALID_QUEUE_LIMITS",
      "maxConcurrentTrials must be an integer >= 1",
      { field: "maxConcurrentTrials" },
    );
  }
  if (
    patch.reservedInteractiveSlots !== undefined &&
    (!Number.isInteger(patch.reservedInteractiveSlots) || patch.reservedInteractiveSlots < 0)
  ) {
    throw new EvaluationQueueError(
      400,
      "INVALID_QUEUE_LIMITS",
      "reservedInteractiveSlots must be an integer >= 0",
      { field: "reservedInteractiveSlots" },
    );
  }
  if (
    patch.maxCostUsdPerDay !== undefined &&
    patch.maxCostUsdPerDay !== null &&
    (typeof patch.maxCostUsdPerDay !== "number" ||
      !Number.isFinite(patch.maxCostUsdPerDay) ||
      patch.maxCostUsdPerDay < 0)
  ) {
    throw new EvaluationQueueError(
      400,
      "INVALID_QUEUE_LIMITS",
      "maxCostUsdPerDay must be null or a number >= 0",
      { field: "maxCostUsdPerDay" },
    );
  }
  if (patch.paused !== undefined && typeof patch.paused !== "boolean") {
    throw new EvaluationQueueError(400, "INVALID_QUEUE_LIMITS", "paused must be a boolean", {
      field: "paused",
    });
  }
}

async function loadEvaluationQueueLimits(
  runner: SqlRunner,
  tenantId: string,
  lock = false,
): Promise<EvaluationQueueLimits> {
  const row = await sqlOne<QueueLimitsRow>(
    runner,
    `select tenant_id, max_concurrent_runs, max_concurrent_trials, max_cost_usd_per_day,
            reserved_interactive_slots, paused
     from evaluation_queue_limits
     where tenant_id = $1${lock ? " for update" : ""}`,
    [tenantId],
  );
  return row ? serializeQueueLimits(row) : { ...DEFAULT_EVALUATION_QUEUE_LIMITS };
}

export async function getEvaluationQueueLimits(
  db: Database,
  tenantId: string,
): Promise<EvaluationQueueLimits> {
  return loadEvaluationQueueLimits(db, tenantId);
}

async function updateEvaluationQueueLimitsWithRunner(
  runner: SqlRunner,
  input: {
    tenantId: string;
    principalId: string;
    patch: EvaluationQueueLimitsPatch;
  },
): Promise<EvaluationQueueLimits> {
  validateLimitsPatch(input.patch);
  const current = await loadEvaluationQueueLimits(runner, input.tenantId, true);
  const next: EvaluationQueueLimits = {
    maxConcurrentRuns: input.patch.maxConcurrentRuns ?? current.maxConcurrentRuns,
    maxConcurrentTrials: input.patch.maxConcurrentTrials ?? current.maxConcurrentTrials,
    maxCostUsdPerDay:
      input.patch.maxCostUsdPerDay !== undefined
        ? input.patch.maxCostUsdPerDay
        : current.maxCostUsdPerDay,
    reservedInteractiveSlots:
      input.patch.reservedInteractiveSlots ?? current.reservedInteractiveSlots,
    paused: input.patch.paused !== undefined ? input.patch.paused : current.paused,
  };
  const saved = await sqlOne<QueueLimitsRow>(
    runner,
    `insert into evaluation_queue_limits(
       tenant_id, max_concurrent_runs, max_concurrent_trials, max_cost_usd_per_day,
       reserved_interactive_slots, paused, updated_by_principal_id, updated_at
     ) values ($1, $2, $3, $4, $5, $6, $7, now())
     on conflict (tenant_id) do update set
       max_concurrent_runs = excluded.max_concurrent_runs,
       max_concurrent_trials = excluded.max_concurrent_trials,
       max_cost_usd_per_day = excluded.max_cost_usd_per_day,
       reserved_interactive_slots = excluded.reserved_interactive_slots,
       paused = excluded.paused,
       updated_by_principal_id = excluded.updated_by_principal_id,
       updated_at = now()
     returning tenant_id, max_concurrent_runs, max_concurrent_trials, max_cost_usd_per_day,
               reserved_interactive_slots, paused`,
    [
      input.tenantId,
      next.maxConcurrentRuns,
      next.maxConcurrentTrials,
      next.maxCostUsdPerDay,
      next.reservedInteractiveSlots,
      next.paused,
      input.principalId,
    ],
  );
  return serializeQueueLimits(saved!);
}

export async function updateEvaluationQueueLimits(
  db: Database,
  input: {
    tenantId: string;
    principalId: string;
    patch: EvaluationQueueLimitsPatch;
  },
): Promise<EvaluationQueueLimits> {
  return db.tx((client) => updateEvaluationQueueLimitsWithRunner(client, input));
}

export async function pauseEvaluationAdmissions(
  db: Database,
  input: { tenantId: string; principalId: string; paused: boolean },
): Promise<EvaluationQueueLimits> {
  return updateEvaluationQueueLimits(db, {
    tenantId: input.tenantId,
    principalId: input.principalId,
    patch: { paused: input.paused },
  });
}

export interface EvaluationAdmissionSnapshot {
  limits: EvaluationQueueLimits;
  active: { runs: number; trials: number };
  requestedTrials: number;
  reservedUsd: number;
  dailyReservedUsd: number;
  dailyActualUsd: number;
  dailyCommittedUsd: number;
  projectedUsd: number;
}

interface DailyCostSnapshot {
  reservedUsd: number;
  actualUsd: number;
  committedUsd: number;
}

async function loadDailyEvaluationCost(
  runner: SqlRunner,
  tenantId: string,
  excludeRunId: string | null,
): Promise<DailyCostSnapshot> {
  const reservationRow = await sqlOne<{
    reserved_usd: number | string;
    settled_actual_usd: number | string;
  }>(
    runner,
    `select
       coalesce(sum(case when status = 'reserved' then reserved_usd else 0 end), 0) as reserved_usd,
       coalesce(sum(case when status = 'settled' then actual_usd else 0 end), 0) as settled_actual_usd
     from evaluation_cost_reservations
     where tenant_id = $1
       and created_at >= date_trunc('day', now())
       and ($2::text is null or evaluation_run_id <> $2)`,
    [tenantId, excludeRunId],
  );
  const reservedUsd = Number(reservationRow?.reserved_usd ?? 0) || 0;
  const settledActualUsd = Number(reservationRow?.settled_actual_usd ?? 0) || 0;

  // Completed runs without a daily reservation row still represent actual
  // usage; runs covered by a settled reservation are counted through actual_usd
  // instead to avoid double counting.
  const runUsageRow = await sqlOne<{ total: number | string }>(
    runner,
    `select coalesce(sum(e.cost_usd), 0) as total
     from evaluation_runs e
     where e.tenant_id = $1
       and e.created_at >= date_trunc('day', now())
       and ($2::text is null or e.id <> $2)
       and not exists (
         select 1 from evaluation_cost_reservations r
         where r.evaluation_run_id = e.id
           and r.created_at >= date_trunc('day', now())
           and r.status in ('reserved', 'settled')
       )`,
    [tenantId, excludeRunId],
  );
  const unreservedRunUsd = Number(runUsageRow?.total ?? 0) || 0;

  const judgeUsageRow = await sqlOne<{ total: number | string }>(
    runner,
    `select coalesce(sum(cost_usd), 0) as total
     from evaluation_judge_usage
     where tenant_id = $1 and created_at >= date_trunc('day', now())`,
    [tenantId],
  );
  const judgeUsageUsd = Number(judgeUsageRow?.total ?? 0) || 0;

  const actualUsd = settledActualUsd + unreservedRunUsd + judgeUsageUsd;
  return { reservedUsd, actualUsd, committedUsd: reservedUsd + actualUsd };
}

async function assertEvaluationAdmission(
  runner: SqlRunner,
  input: {
    scope: CatalogScope;
    trials: number;
    reservedUsd: number;
    excludeRunId?: string;
  },
): Promise<EvaluationAdmissionSnapshot> {
  const tenantId = input.scope.tenantId;
  const limits = await loadEvaluationQueueLimits(runner, tenantId);
  if (limits.paused) {
    throw new EvaluationQueueError(
      409,
      "EVALUATION_QUEUE_PAUSED",
      `evaluation admissions are paused for tenant ${tenantId}`,
      { tenantId, limits },
    );
  }

  const excludeRunId = input.excludeRunId ?? null;
  const activeRunsRow = await sqlOne<{ count: number | string }>(
    runner,
    `select count(*)::int as count from evaluation_runs
     where tenant_id = $1
       and status in ('queued', 'running')
       and ($2::text is null or id <> $2)`,
    [tenantId, excludeRunId],
  );
  const activeTrialsRow = await sqlOne<{ count: number | string }>(
    runner,
    `select count(*)::int as count from evaluation_trials
     where tenant_id = $1
       and status in ('pending', 'running')
       and ($2::text is null or run_id <> $2)`,
    [tenantId, excludeRunId],
  );
  const activeRuns = Number(activeRunsRow?.count ?? 0);
  const activeTrials = Number(activeTrialsRow?.count ?? 0);
  const requestedTrials =
    typeof input.trials === "number" && Number.isFinite(input.trials)
      ? Math.max(0, Math.floor(input.trials))
      : 0;
  const projectedTrials = activeTrials + requestedTrials;

  const evaluationCapacity = Math.max(0, limits.maxConcurrentRuns - limits.reservedInteractiveSlots);
  if (
    activeRuns >= evaluationCapacity ||
    activeTrials >= limits.maxConcurrentTrials ||
    projectedTrials > limits.maxConcurrentTrials
  ) {
    throw new EvaluationQueueError(
      429,
      "EVALUATION_ADMISSION_LIMIT",
      "evaluation admission limit reached",
      {
        tenantId,
        limits,
        evaluationCapacity,
        active: { runs: activeRuns, trials: activeTrials },
        activeRuns,
        activeTrials,
        requestedTrials,
        projectedTrials,
      },
    );
  }

  const cost = await loadDailyEvaluationCost(runner, tenantId, excludeRunId);
  const reservedUsd = normalizeUsdInput(input.reservedUsd ?? 0, "reservedUsd");
  const projectedUsd = cost.committedUsd + reservedUsd;
  if (limits.maxCostUsdPerDay !== null && projectedUsd >= limits.maxCostUsdPerDay) {
    throw new EvaluationQueueError(
      429,
      "EVALUATION_BUDGET_LIMIT",
      "daily evaluation budget limit reached",
      {
        tenantId,
        limits,
        active: { runs: activeRuns, trials: activeTrials },
        committedUsd: cost.committedUsd,
        dailyReservedUsd: cost.reservedUsd,
        dailyActualUsd: cost.actualUsd,
        reservedUsd,
        projectedUsd,
      },
    );
  }

  return {
    limits,
    active: { runs: activeRuns, trials: activeTrials },
    requestedTrials,
    reservedUsd,
    dailyReservedUsd: cost.reservedUsd,
    dailyActualUsd: cost.actualUsd,
    dailyCommittedUsd: cost.committedUsd,
    projectedUsd,
  };
}

export async function checkEvaluationAdmission(
  db: Database,
  input: {
    scope: CatalogScope;
    trials: number;
    reservedUsd: number;
  },
): Promise<EvaluationAdmissionSnapshot> {
  return assertEvaluationAdmission(db, {
    scope: input.scope,
    trials: input.trials,
    reservedUsd: input.reservedUsd,
  });
}

function resolveReservationAmount(budget: unknown, reservedUsd: number | null | undefined): number {
  const parsedBudget =
    budget && typeof budget === "object" && !Array.isArray(budget)
      ? (budget as Record<string, unknown>)
      : {};
  const limitUsd = parsedBudget.limitUsd;
  if (typeof limitUsd === "number" && Number.isFinite(limitUsd) && limitUsd >= 0) {
    return limitUsd;
  }
  if (reservedUsd !== undefined && reservedUsd !== null) {
    return normalizeUsdInput(reservedUsd, "reservedUsd");
  }
  return 0;
}

export async function reserveEvaluationAdmission(
  db: Database,
  input: {
    scope: CatalogScope;
    runId: string;
    reservedUsd?: number | null;
    principalId?: string;
  },
): Promise<Record<string, unknown>> {
  return db.tx(async (client) => {
    const tenantId = input.scope.tenantId;
    // Serialize admission decisions per tenant so concurrent reservations
    // cannot both slip under run/trial/budget limits.
    await client.query(`select id from tenants where id = $1 for update`, [tenantId]);
    const run = await sqlOne<Record<string, unknown>>(
      client,
      `select * from evaluation_runs where id = $1 and tenant_id = $2 for update`,
      [input.runId, tenantId],
    );
    if (!run) {
      throw new EvaluationQueueError(404, "NOT_FOUND", "evaluation run not found", {
        runId: input.runId,
      });
    }
    const trialCountRow = await sqlOne<{ count: number | string }>(
      client,
      `select count(*)::int as count from evaluation_trials where run_id = $1`,
      [input.runId],
    );
    const runTrials = Math.max(
      Number(run.total_trials ?? 0) || 0,
      Number(trialCountRow?.count ?? 0) || 0,
    );
    const reservedUsd = resolveReservationAmount(run.budget, input.reservedUsd);
    await assertEvaluationAdmission(client, {
      scope: input.scope,
      trials: runTrials,
      reservedUsd,
      excludeRunId: input.runId,
    });

    const existing = await sqlOne<Record<string, unknown>>(
      client,
      `select * from evaluation_cost_reservations
       where evaluation_run_id = $1 and status = 'reserved'
       order by created_at desc limit 1
       for update`,
      [input.runId],
    );
    let reservation: Record<string, unknown>;
    if (existing) {
      const updated = await sqlOne<Record<string, unknown>>(
        client,
        `update evaluation_cost_reservations
         set reserved_usd = $2, actual_usd = 0, settled_at = null
         where id = $1
         returning *`,
        [existing.id, reservedUsd],
      );
      reservation = updated!;
    } else {
      const inserted = await sqlOne<Record<string, unknown>>(
        client,
        `insert into evaluation_cost_reservations(
           id, tenant_id, project_id, environment_id, evaluation_run_id,
           reserved_usd, actual_usd, status
         ) values ($1, $2, $3, $4, $5, $6, 0, 'reserved')
         returning *`,
        [
          randomUUID(),
          tenantId,
          input.scope.projectId ?? null,
          input.scope.environmentId ?? null,
          input.runId,
          reservedUsd,
        ],
      );
      reservation = inserted!;
    }
    await client.query(
      `update evaluation_runs
       set reserved_cost_usd = $2, updated_at = now()
       where id = $1`,
      [input.runId, reservedUsd],
    );
    return reservation;
  });
}

async function settleReservationInTx(
  client: PoolClient,
  runId: string,
  actualUsd: number,
): Promise<{ row: Record<string, unknown> | undefined; settled: number }> {
  const updated = await sqlRows<Record<string, unknown>>(
    client,
    `update evaluation_cost_reservations
     set status = 'settled', actual_usd = $2, settled_at = now()
     where evaluation_run_id = $1 and status = 'reserved'
     returning *`,
    [runId, actualUsd],
  );
  if (updated.length > 0) {
    await client.query(
      `update evaluation_runs set reserved_cost_usd = 0, updated_at = now() where id = $1`,
      [runId],
    );
  }
  return { row: updated[0], settled: updated.length };
}

export async function settleEvaluationReservation(
  db: Database,
  input: { runId: string; actualUsd: number },
): Promise<Record<string, unknown> | undefined> {
  const actualUsd = normalizeUsdInput(input.actualUsd, "actualUsd");
  return db.tx(async (client) => {
    const result = await settleReservationInTx(client, input.runId, actualUsd);
    return result.row;
  });
}

export async function releaseCostReservation(
  db: Database,
  input: { runId: string; principalId?: string } | string,
): Promise<Record<string, unknown> | undefined> {
  const runId = typeof input === "string" ? input : input.runId;
  return db.tx(async (client) => {
    const updated = await sqlRows<Record<string, unknown>>(
      client,
      `update evaluation_cost_reservations
       set status = 'released', actual_usd = 0, settled_at = now()
       where evaluation_run_id = $1 and status = 'reserved'
       returning *`,
      [runId],
    );
    if (updated.length > 0) {
      await client.query(
        `update evaluation_runs set reserved_cost_usd = 0, updated_at = now() where id = $1`,
        [runId],
      );
    }
    return updated[0];
  });
}

export async function claimEvaluationRunLease(
  db: Database,
  input: { runId: string; owner: string; leaseSeconds?: number },
): Promise<Record<string, unknown> | undefined> {
  const leaseSeconds = normalizeLeaseSeconds(input.leaseSeconds);
  return db.one<Record<string, unknown>>(
    `update evaluation_runs
     set lease_owner = $2,
         lease_expires_at = now() + ($3::text || ' seconds')::interval,
         lease_epoch = lease_epoch + 1,
         attempt_count = attempt_count + 1,
         status = 'running',
         updated_at = now()
     where id = $1
       and status in ('queued', 'running')
       and (
         lease_owner is null
         or lease_expires_at is null
         or lease_expires_at <= now()
         or lease_owner = $2
       )
     returning *`,
    [input.runId, input.owner, String(leaseSeconds)],
  );
}

export async function renewEvaluationRunLease(
  db: Database,
  input: { runId: string; owner: string; leaseSeconds?: number },
): Promise<boolean> {
  const leaseSeconds = normalizeLeaseSeconds(input.leaseSeconds);
  const row = await db.one<{ id: string }>(
    `update evaluation_runs
     set lease_expires_at = now() + ($3::text || ' seconds')::interval,
         updated_at = now()
     where id = $1
       and lease_owner = $2
       and status in ('queued', 'running')
       and lease_expires_at is not null
       and lease_expires_at > now()
     returning id`,
    [input.runId, input.owner, String(leaseSeconds)],
  );
  return Boolean(row);
}

export async function releaseEvaluationRunLease(
  db: Database,
  input: { runId: string; owner: string },
): Promise<boolean> {
  const row = await db.one<{ id: string }>(
    `update evaluation_runs
     set lease_owner = null, lease_expires_at = null, updated_at = now()
     where id = $1 and lease_owner = $2
     returning id`,
    [input.runId, input.owner],
  );
  return Boolean(row);
}

export async function evaluationLeaseIsCurrent(
  db: Database,
  input: { runId: string; owner: string; epoch: number },
): Promise<boolean> {
  const row = await db.one<{ ok: boolean | null }>(
    `select (
       lease_owner = $2
       and lease_epoch = $3
       and lease_expires_at is not null
       and lease_expires_at > now()
       and status in ('queued', 'running')
     ) as ok
     from evaluation_runs
     where id = $1`,
    [input.runId, input.owner, input.epoch],
  );
  return Boolean(row?.ok);
}

export async function finalizeEvaluationTrialWithLease(
  db: Database,
  input: {
    tenantId: string;
    runId: string;
    leaseOwner: string;
    leaseEpoch: number;
    trialRowId: string;
    status: "completed" | "failed" | "cancelled";
    score: number | null;
    passed: boolean | null;
    grades: unknown;
    executionSummary: unknown;
    error: string | null;
    agentSessionId: string | null;
    agentRunIds: string[];
    costUsd: number;
  },
): Promise<boolean> {
  return db.tx(async (client) => {
    const run = await sqlOne<Record<string, unknown>>(
      client,
      `select *, (lease_expires_at is not null and lease_expires_at > now()) as lease_live
       from evaluation_runs
       where id = $1 and tenant_id = $2
       for update`,
      [input.runId, input.tenantId],
    );
    if (!run) return false;
    if (!["queued", "running"].includes(String(run.status))) return false;
    if (run.lease_owner !== input.leaseOwner) return false;
    if (Number(run.lease_epoch) !== Number(input.leaseEpoch)) return false;
    if (run.lease_live !== true) return false;

    const updatedTrial = await sqlOne<{ id: string }>(
      client,
      `update evaluation_trials
       set status = $2, score = $3, passed = $4, grades = $5::jsonb,
           execution_summary = $6::jsonb, error = $7, agent_session_id = $8,
           agent_run_ids = $9::jsonb, completed_at = now(), updated_at = now()
       where id = $1 and run_id = $10 and tenant_id = $11
       returning id`,
      [
        input.trialRowId,
        input.status,
        input.score,
        input.passed,
        JSON.stringify(input.grades ?? []),
        JSON.stringify(input.executionSummary ?? {}),
        input.error,
        input.agentSessionId,
        JSON.stringify(input.agentRunIds ?? []),
        input.runId,
        input.tenantId,
      ],
    );
    if (!updatedTrial) return false;

    const countsRow = await sqlOne<{
      completed: number | string;
      failed: number | string;
      cancelled: number | string;
    }>(
      client,
      `select
         count(*) filter (where status = 'completed')::int as completed,
         count(*) filter (where status = 'failed')::int as failed,
         count(*) filter (where status = 'cancelled')::int as cancelled
       from evaluation_trials
       where run_id = $1`,
      [input.runId],
    );
    const completed = Number(countsRow?.completed ?? 0);
    const failed = Number(countsRow?.failed ?? 0);
    const cancelled = Number(countsRow?.cancelled ?? 0);

    await client
      .query(
        `insert into evaluation_run_events(tenant_id, run_id, type, data)
         values ($1, $2, $3, $4::jsonb)`,
        [
          input.tenantId,
          input.runId,
          input.status === "completed"
            ? "trial.completed"
            : input.status === "failed"
              ? "trial.failed"
              : "trial.cancelled",
          JSON.stringify({
            trialRowId: input.trialRowId,
            status: input.status,
            passed: input.passed,
            score: input.score,
          }),
        ],
      )
      .catch(() => undefined);

    await client.query(
      `update evaluation_runs
       set completed_trials = $2, failed_trials = $3, cancelled_trials = $4,
           cost_usd = (
             select coalesce(sum((execution_summary->>'costUsd')::numeric), 0)
             from evaluation_trials where run_id = $1
           ),
           updated_at = now()
       where id = $1`,
      [input.runId, completed, failed, cancelled],
    );
    return true;
  });
}

export interface EvaluationCleanupResult {
  runId: string;
  cleanupStatus: "completed" | "failed" | "not_required";
  quarantined: boolean;
  deploymentId: string | null;
}

interface InternalCleanupResult {
  result: EvaluationCleanupResult;
  settledReservations: number;
}

async function cleanupRunInTx(client: PoolClient, runId: string): Promise<InternalCleanupResult> {
  const run = await sqlOne<Record<string, unknown>>(
    client,
    `select * from evaluation_runs where id = $1 for update`,
    [runId],
  );
  if (!run) {
    throw new EvaluationQueueError(404, "NOT_FOUND", "evaluation run not found", { runId });
  }
  const deploymentId = run.sandbox_deployment_id ? String(run.sandbox_deployment_id) : null;
  let cleanupStatus: EvaluationCleanupResult["cleanupStatus"];
  let quarantined = false;

  if (!deploymentId) {
    cleanupStatus = "not_required";
  } else {
    const pointer = await sqlOne<{ id: string }>(
      client,
      `select id from environment_pointers where deployment_id = $1 limit 1`,
      [deploymentId],
    );
    if (pointer) {
      // Never delete an actively pointed sandbox deployment; leave it intact
      // and quarantine the run cleanup for operator review.
      cleanupStatus = "failed";
      quarantined = true;
    } else {
      await client.query(`savepoint evaluation_cleanup`);
      try {
        // Preserve retained session evidence while releasing the deployment FK.
        await client.query(
          `update sessions set deployment_id = null where deployment_id = $1`,
          [deploymentId],
        );
        await client.query(
          `delete from ownership_links where resource_type = 'deployment' and resource_id = $1`,
          [deploymentId],
        );
        await client.query(`delete from deployments where id = $1`, [deploymentId]);
        await client.query(`release savepoint evaluation_cleanup`);
        cleanupStatus = "completed";
      } catch {
        await client
          .query(`rollback to savepoint evaluation_cleanup`)
          .catch(() => undefined);
        await client
          .query(`release savepoint evaluation_cleanup`)
          .catch(() => undefined);
        cleanupStatus = "failed";
        quarantined = true;
      }
    }
  }

  await client.query(
    `update evaluation_runs
     set cleanup_status = $2, updated_at = now()
     where id = $1`,
    [runId, cleanupStatus],
  );
  const actualUsd = normalizeBudgetUsd(run.cost_usd);
  const settled = await settleReservationInTx(client, runId, actualUsd);
  return {
    result: {
      runId,
      cleanupStatus,
      quarantined,
      deploymentId,
    },
    settledReservations: settled.settled,
  };
}

async function cleanupEvaluationRunResourcesInternal(
  db: Database,
  input: { runId: string } | string,
): Promise<InternalCleanupResult> {
  const runId = typeof input === "string" ? input : input.runId;
  return db.tx((client) => cleanupRunInTx(client, runId));
}

export async function cleanupEvaluationRunResources(
  db: Database,
  input: { runId: string } | string,
): Promise<EvaluationCleanupResult> {
  const internal = await cleanupEvaluationRunResourcesInternal(db, input);
  return internal.result;
}

export interface ReconcileEvaluationWorkerResult {
  reclaimedRuns: number;
  resetTrials: number;
  completedCleanups: number;
  quarantined: number;
  settledReservations: number;
}

function normalizeNow(value: Date | string | undefined): Date {
  if (value instanceof Date) return value;
  if (typeof value === "string") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

export async function reconcileEvaluationWorker(
  db: Database,
  input: { now?: Date | string; owner?: string } = {},
): Promise<ReconcileEvaluationWorkerResult> {
  const now = normalizeNow(input.now);
  void input.owner;
  let reclaimedRuns = 0;
  let resetTrials = 0;
  let completedCleanups = 0;
  let quarantined = 0;
  let settledReservations = 0;

  await db.tx(async (client) => {
    const reclaimed = await sqlRows<{ id: string }>(
      client,
      `update evaluation_runs
       set lease_owner = null, lease_expires_at = null, status = 'queued', updated_at = now()
       where status in ('queued', 'running')
         and lease_expires_at is not null
         and lease_expires_at <= $1
       returning id`,
      [now],
    );
    reclaimedRuns = reclaimed.length;
    if (reclaimed.length > 0) {
      const ids = reclaimed.map((row) => row.id);
      const reset = await sqlRows<{ id: string }>(
        client,
        `update evaluation_trials
         set status = 'pending', updated_at = now()
         where status = 'running' and run_id = any($1::text[])
         returning id`,
        [ids],
      );
      resetTrials = reset.length;
    }
  });

  const pendingCleanups = await db.query<{ id: string }>(
    `select id from evaluation_runs
     where status in ('completed', 'failed', 'cancelled')
       and cleanup_status = 'pending'
     order by coalesce(completed_at, created_at) asc, id asc`,
  );
  for (const row of pendingCleanups) {
    try {
      const internal = await cleanupEvaluationRunResourcesInternal(db, { runId: row.id });
      settledReservations += internal.settledReservations;
      if (internal.result.cleanupStatus === "failed" || internal.result.quarantined) {
        quarantined += 1;
      } else {
        completedCleanups += 1;
      }
    } catch {
      // A concurrently removed run is skipped; other runs continue to reconcile.
    }
  }

  // Settle any remaining active reservations attached to terminal runs
  // (for example runs whose cleanup completed before a reservation existed).
  const remaining = await db.query<{ evaluation_run_id: string; cost_usd: number | string }>(
    `select distinct r.evaluation_run_id, e.cost_usd
     from evaluation_cost_reservations r
     join evaluation_runs e on e.id = r.evaluation_run_id
     where r.status = 'reserved'
       and e.status in ('completed', 'failed', 'cancelled')`,
  );
  for (const row of remaining) {
    const result = await db.tx((client) =>
      settleReservationInTx(client, row.evaluation_run_id, normalizeBudgetUsd(row.cost_usd)),
    );
    settledReservations += result.settled;
  }

  return {
    reclaimedRuns,
    resetTrials,
    completedCleanups,
    quarantined,
    settledReservations,
  };
}

export interface EvaluationQueueHealth {
  now: string;
  pausedTenants: number;
  queuedRuns: number;
  runningRuns: number;
  activeLeases: number;
  staleLeases: number;
  cleanupPending: number;
  cleanupFailed: number;
  settledReservations: number;
  activeReservationsUsd: number;
  limits: EvaluationQueueLimits | null;
  reservedInteractiveSlots: number;
  evaluationCapacity: number;
  pendingTrials: number;
}

export async function getEvaluationQueueHealth(
  db: Database,
  input: { tenantId?: string } = {},
): Promise<EvaluationQueueHealth> {
  const tenantId = input.tenantId ?? null;
  const row = await db.one<{
    paused_tenants: number | string;
    queued_runs: number | string;
    running_runs: number | string;
    active_leases: number | string;
    stale_leases: number | string;
    cleanup_pending: number | string;
    cleanup_failed: number | string;
    settled_reservations: number | string;
    active_reservations_usd: number | string;
    pending_trials: number | string;
  }>(
    `select
       (select count(*)::int from evaluation_queue_limits
        where paused = true and ($1::text is null or tenant_id = $1)) as paused_tenants,
       (select count(*)::int from evaluation_runs
        where ($1::text is null or tenant_id = $1) and status = 'queued') as queued_runs,
       (select count(*)::int from evaluation_runs
        where ($1::text is null or tenant_id = $1) and status = 'running') as running_runs,
       (select count(*)::int from evaluation_runs
        where ($1::text is null or tenant_id = $1)
          and status in ('queued', 'running')
          and lease_owner is not null
          and lease_expires_at is not null
          and lease_expires_at > now()) as active_leases,
       (select count(*)::int from evaluation_runs
        where ($1::text is null or tenant_id = $1)
          and status in ('queued', 'running')
          and lease_expires_at is not null
          and lease_expires_at <= now()) as stale_leases,
       (select count(*)::int from evaluation_runs
        where ($1::text is null or tenant_id = $1)
          and status in ('completed', 'failed', 'cancelled')
          and cleanup_status = 'pending') as cleanup_pending,
       (select count(*)::int from evaluation_runs
        where ($1::text is null or tenant_id = $1) and cleanup_status = 'failed') as cleanup_failed,
       (select count(*)::int from evaluation_cost_reservations
        where ($1::text is null or tenant_id = $1) and status = 'settled') as settled_reservations,
       (select coalesce(sum(reserved_usd), 0) from evaluation_cost_reservations
        where ($1::text is null or tenant_id = $1) and status = 'reserved') as active_reservations_usd,
       (select count(*)::int from evaluation_trials
        where ($1::text is null or tenant_id = $1) and status = 'pending') as pending_trials`,
    [tenantId],
  );
  const limits = tenantId ? await getEvaluationQueueLimits(db, tenantId) : null;
  const reservedInteractiveSlots = limits?.reservedInteractiveSlots ?? 0;
  const evaluationCapacity = limits
    ? Math.max(0, limits.maxConcurrentRuns - limits.reservedInteractiveSlots)
    : 0;
  return {
    now: new Date().toISOString(),
    pausedTenants: Number(row?.paused_tenants ?? 0),
    queuedRuns: Number(row?.queued_runs ?? 0),
    runningRuns: Number(row?.running_runs ?? 0),
    activeLeases: Number(row?.active_leases ?? 0),
    staleLeases: Number(row?.stale_leases ?? 0),
    cleanupPending: Number(row?.cleanup_pending ?? 0),
    cleanupFailed: Number(row?.cleanup_failed ?? 0),
    settledReservations: Number(row?.settled_reservations ?? 0),
    activeReservationsUsd: Number(
      Number(row?.active_reservations_usd ?? 0).toFixed(6),
    ),
    limits,
    reservedInteractiveSlots,
    evaluationCapacity,
    pendingTrials: Number(row?.pending_trials ?? 0),
  };
}

export interface EvaluationTenantDrainResult {
  tenantId: string;
  paused: boolean;
  reclaimedRuns: number;
  resetTrials: number;
  limits: EvaluationQueueLimits;
}

export async function disableAndDrainEvaluationTenant(
  db: Database,
  input: { tenantId: string; principalId: string },
): Promise<EvaluationTenantDrainResult> {
  return db.tx(async (client) => {
    await client.query(`select id from tenants where id = $1 for update`, [input.tenantId]);
    const limits = await updateEvaluationQueueLimitsWithRunner(client, {
      tenantId: input.tenantId,
      principalId: input.principalId,
      patch: { paused: true },
    });
    const leased = await sqlRows<{ id: string }>(
      client,
      `select id from evaluation_runs
       where tenant_id = $1
         and status in ('queued', 'running')
         and (lease_owner is not null or lease_expires_at is not null)
       for update`,
      [input.tenantId],
    );
    const active = await sqlRows<{ id: string }>(
      client,
      `select id from evaluation_runs
       where tenant_id = $1 and status in ('queued', 'running')
       for update`,
      [input.tenantId],
    );
    const activeIds = active.map((row) => row.id);
    let resetTrials = 0;
    if (activeIds.length > 0) {
      await client.query(
        `update evaluation_runs
         set lease_owner = null, lease_expires_at = null, status = 'queued', updated_at = now()
         where tenant_id = $1 and status in ('queued', 'running')`,
        [input.tenantId],
      );
      const reset = await sqlRows<{ id: string }>(
        client,
        `update evaluation_trials
         set status = 'pending', updated_at = now()
         where status = 'running' and run_id = any($1::text[])
         returning id`,
        [activeIds],
      );
      resetTrials = reset.length;
    }
    return {
      tenantId: input.tenantId,
      paused: true,
      reclaimedRuns: leased.length,
      resetTrials,
      limits,
    };
  });
}

export const EVALUATION_WORKER_DRAIN_DOC = [
  "Evaluation worker disable-and-drain procedure:",
  "1. Pause admissions for the tenant with pauseEvaluationAdmissions or disableAndDrainEvaluationTenant. Pausing only sets evaluation_queue_limits.paused; runs, trials, events, release evidence and other read paths remain intact.",
  "2. Reclaim all in-flight leases for non-terminal tenant runs by clearing lease_owner/lease_expires_at, returning runs to queued and resetting running trials to pending so no stale worker can finalize results.",
  "3. Run reconcileEvaluationWorker until reclaimed runs, cleanup-pending terminal runs and reserved cost reservations are settled. Failed sandbox cleanups (for example pointer-active deployments) are quarantined for operator review.",
  "4. Inspect getEvaluationQueueHealth for staleLeases, cleanupPending, cleanupFailed and activeReservationsUsd. Resolve quarantined deployments/ownership links manually without altering terminal run status or retained evidence.",
  "5. Resume admissions only after the drain and inspection are complete by clearing paused with pauseEvaluationAdmissions(..., paused: false).",
].join("\n");
