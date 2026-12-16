import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import type { CatalogScope } from "../packages/core/src/evaluations/catalog.js";
import {
  EVALUATION_WORKER_DRAIN_DOC,
  EvaluationLeaseLostError,
  EvaluationQueueError,
  checkEvaluationAdmission,
  claimEvaluationRunLease,
  cleanupEvaluationRunResources,
  disableAndDrainEvaluationTenant,
  evaluationLeaseIsCurrent,
  finalizeEvaluationTrialWithLease,
  getEvaluationQueueHealth,
  getEvaluationQueueLimits,
  pauseEvaluationAdmissions,
  reconcileEvaluationWorker,
  releaseCostReservation,
  releaseEvaluationRunLease,
  renewEvaluationRunLease,
  reserveEvaluationAdmission,
  settleEvaluationReservation,
  updateEvaluationQueueLimits,
} from "../packages/core/src/evaluations/worker.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for evaluation worker core tests");

let db: Database;

const scopeA: CatalogScope = {
  tenantId: "tenant-a",
  projectId: null,
  environmentId: null,
  legacyDefault: false,
};

const scopeB: CatalogScope = {
  tenantId: "tenant-b",
  projectId: null,
  environmentId: null,
  legacyDefault: false,
};

const DEFAULT_LIMITS = {
  maxConcurrentRuns: 4,
  maxConcurrentTrials: 32,
  maxCostUsdPerDay: null,
  reservedInteractiveSlots: 0,
  paused: false,
};

async function expectQueueError(
  promise: Promise<unknown>,
  status: number,
  code: string,
): Promise<EvaluationQueueError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EvaluationQueueError);
  const queueError = caught as EvaluationQueueError;
  expect(queueError.status).toBe(status);
  expect(queueError.code).toBe(code);
  return queueError;
}

async function insertRun(
  overrides: {
    id?: string;
    tenantId?: string;
    status?: "queued" | "running" | "completed" | "failed" | "cancelled";
    mode?: "mock" | "sandbox" | "replay";
    deploymentId?: string | null;
    totalTrials?: number;
    budget?: Record<string, unknown>;
    costUsd?: number;
    cleanupStatus?: "pending" | "completed" | "failed" | "not_required";
  } = {},
): Promise<string> {
  const id = overrides.id ?? randomUUID();
  const status = overrides.status ?? "queued";
  const terminal = ["completed", "failed", "cancelled"].includes(status);
  await db.query(
    `insert into evaluation_runs(
       id, tenant_id, suite_id, suite_revision, suite_digest, candidate, mode, status,
       payload_hash, sandbox_deployment_id, budget, total_trials, cost_usd,
       lease_owner, lease_expires_at, lease_epoch, attempt_count, cleanup_status,
       completed_at
     ) values (
       $1, $2, 'suite-a', 1, 'suite-digest', '{}'::jsonb, $3, $4,
       'payload-hash', $5, $6::jsonb, $7, $8,
       null, null, 0, 0, $9, $10
     )`,
    [
      id,
      overrides.tenantId ?? "tenant-a",
      overrides.mode ?? "mock",
      status,
      overrides.deploymentId ?? null,
      JSON.stringify(overrides.budget ?? {}),
      overrides.totalTrials ?? 1,
      overrides.costUsd ?? 0,
      overrides.cleanupStatus ?? "pending",
      terminal ? new Date() : null,
    ],
  );
  return id;
}

async function insertTrial(
  runId: string,
  overrides: {
    id?: string;
    tenantId?: string;
    status?: "pending" | "running" | "completed" | "failed" | "cancelled";
  } = {},
): Promise<string> {
  const id = overrides.id ?? randomUUID();
  await db.query(
    `insert into evaluation_trials(id, run_id, tenant_id, trial_id, task_id, trial, status)
     values ($1, $2, $3, $4, 'task-a', 1, $5)`,
    [
      id,
      runId,
      overrides.tenantId ?? "tenant-a",
      `trial-${id.slice(0, 8)}`,
      overrides.status ?? "pending",
    ],
  );
  return id;
}

async function createSandboxDeployment(tenantId = "tenant-a"): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name)
     values ($1, $2, 'agent-a', 'version-a', $3)`,
    [id, tenantId, `eval-${id.slice(0, 8)}`],
  );
  await db.query(
    `insert into ownership_links(
       resource_type, resource_id, owning_tenant_id, created_by_tenant_id, created_by_principal_id
     ) values ('deployment', $1, $2, $2, 'principal-a')`,
    [id, tenantId],
  );
  return id;
}

async function seedTenantGraph(): Promise<void> {
  await db.query(
    `insert into tenants(id, name) values ('tenant-a', 'Alpha'), ('tenant-b', 'Beta')`,
  );
  await db.query(
    `insert into principals(id, tenant_id, name, grants, role)
     values
       ('principal-a', 'tenant-a', 'Principal A', '["*"]'::jsonb, 'admin'),
       ('principal-b', 'tenant-b', 'Principal B', '["*"]'::jsonb, 'admin')`,
  );
  await db.query(`insert into agents(id, tenant_id, name) values ('agent-a', 'tenant-a', 'Agent A')`);
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash)
     values ('version-a', 'agent-a', 1, '{}'::jsonb, 'hash-a')`,
  );
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  await resetDatabase(db);
  await seedTenantGraph();
});

afterAll(async () => {
  if (db) await db.pool.end();
});

describe("AGT-76 evaluation worker governance core", () => {
  it("returns defaults, validates queue limits and preserves reads while paused", async () => {
    expect(await getEvaluationQueueLimits(db, "tenant-a")).toEqual(DEFAULT_LIMITS);

    const updated = await updateEvaluationQueueLimits(db, {
      tenantId: "tenant-a",
      principalId: "principal-a",
      patch: {
        maxConcurrentRuns: 2,
        maxConcurrentTrials: 3,
        maxCostUsdPerDay: 5,
        reservedInteractiveSlots: 0,
      },
    });
    expect(updated).toEqual({
      maxConcurrentRuns: 2,
      maxConcurrentTrials: 3,
      maxCostUsdPerDay: 5,
      reservedInteractiveSlots: 0,
      paused: false,
    });
    const partial = await updateEvaluationQueueLimits(db, {
      tenantId: "tenant-a",
      principalId: "principal-a",
      patch: { maxConcurrentRuns: 3 },
    });
    expect(partial).toEqual({
      maxConcurrentRuns: 3,
      maxConcurrentTrials: 3,
      maxCostUsdPerDay: 5,
      reservedInteractiveSlots: 0,
      paused: false,
    });

    await expectQueueError(
      updateEvaluationQueueLimits(db, {
        tenantId: "tenant-a",
        principalId: "principal-a",
        patch: { maxConcurrentRuns: 0 },
      }),
      400,
      "INVALID_QUEUE_LIMITS",
    );
    await expectQueueError(
      updateEvaluationQueueLimits(db, {
        tenantId: "tenant-a",
        principalId: "principal-a",
        patch: { maxConcurrentTrials: 1.5 },
      }),
      400,
      "INVALID_QUEUE_LIMITS",
    );
    await expectQueueError(
      updateEvaluationQueueLimits(db, {
        tenantId: "tenant-a",
        principalId: "principal-a",
        patch: { reservedInteractiveSlots: -1 },
      }),
      400,
      "INVALID_QUEUE_LIMITS",
    );
    await expectQueueError(
      updateEvaluationQueueLimits(db, {
        tenantId: "tenant-a",
        principalId: "principal-a",
        patch: { maxCostUsdPerDay: -0.5 },
      }),
      400,
      "INVALID_QUEUE_LIMITS",
    );

    const runId = await insertRun({ status: "completed", cleanupStatus: "not_required" });
    await insertTrial(runId, { status: "completed" });

    await pauseEvaluationAdmissions(db, {
      tenantId: "tenant-a",
      principalId: "principal-a",
      paused: true,
    });
    const pausedError = await expectQueueError(
      checkEvaluationAdmission(db, { scope: scopeA, trials: 1, reservedUsd: 0 }),
      409,
      "EVALUATION_QUEUE_PAUSED",
    );
    expect((pausedError.details?.limits as Record<string, unknown>).paused).toBe(true);
    expect((await getEvaluationQueueLimits(db, "tenant-a")).paused).toBe(true);
    // Read paths and retained evidence remain available while paused.
    const runRow = await db.one<{ status: string }>(
      `select status from evaluation_runs where id = $1`,
      [runId],
    );
    const trialRow = await db.one<{ status: string }>(
      `select status from evaluation_trials where run_id = $1`,
      [runId],
    );
    expect(runRow?.status).toBe("completed");
    expect(trialRow?.status).toBe("completed");
    // Other tenants are unaffected.
    await checkEvaluationAdmission(db, { scope: scopeB, trials: 1, reservedUsd: 0 });

    await pauseEvaluationAdmissions(db, {
      tenantId: "tenant-a",
      principalId: "principal-a",
      paused: false,
    });
    await checkEvaluationAdmission(db, { scope: scopeA, trials: 1, reservedUsd: 0 });
  });

  it("enforces active run and trial admission limits with limits/active details", async () => {
    await updateEvaluationQueueLimits(db, {
      tenantId: "tenant-a",
      principalId: "principal-a",
      patch: { maxConcurrentRuns: 1, maxConcurrentTrials: 2 },
    });
    const run1 = await insertRun({ totalTrials: 1 });
    await insertTrial(run1, { status: "pending" });

    const runError = await expectQueueError(
      checkEvaluationAdmission(db, { scope: scopeA, trials: 0, reservedUsd: 0 }),
      429,
      "EVALUATION_ADMISSION_LIMIT",
    );
    expect(runError.details?.limits).toMatchObject({
      maxConcurrentRuns: 1,
      maxConcurrentTrials: 2,
    });
    expect(runError.details?.active).toEqual({ runs: 1, trials: 1 });

    await db.query(`update evaluation_runs set status = 'completed' where id = $1`, [run1]);
    await db.query(`update evaluation_trials set status = 'completed' where run_id = $1`, [run1]);

    await updateEvaluationQueueLimits(db, {
      tenantId: "tenant-a",
      principalId: "principal-a",
      patch: { maxConcurrentRuns: 2 },
    });
    const run2 = await insertRun({ totalTrials: 2 });
    await insertTrial(run2, { status: "pending" });
    await checkEvaluationAdmission(db, { scope: scopeA, trials: 1, reservedUsd: 0 });

    await insertTrial(run2, { status: "running" });
    const trialError = await expectQueueError(
      checkEvaluationAdmission(db, { scope: scopeA, trials: 0, reservedUsd: 0 }),
      429,
      "EVALUATION_ADMISSION_LIMIT",
    );
    expect(trialError.details?.active).toEqual({ runs: 1, trials: 2 });

    await updateEvaluationQueueLimits(db, {
      tenantId: "tenant-a",
      principalId: "principal-a",
      patch: { maxConcurrentTrials: 5 },
    });
    await expectQueueError(
      checkEvaluationAdmission(db, { scope: scopeA, trials: 4, reservedUsd: 0 }),
      429,
      "EVALUATION_ADMISSION_LIMIT",
    );
    await checkEvaluationAdmission(db, { scope: scopeB, trials: 2, reservedUsd: 0 });

    // Reserving a freshly admitted run must not count the run against itself.
    await updateEvaluationQueueLimits(db, {
      tenantId: "tenant-a",
      principalId: "principal-a",
      patch: { maxConcurrentRuns: 2, maxConcurrentTrials: 5 },
    });
    await db.query(`update evaluation_runs set status = 'completed' where id = $1`, [run2]);
    await db.query(`update evaluation_trials set status = 'completed' where run_id = $1`, [run2]);
    await updateEvaluationQueueLimits(db, {
      tenantId: "tenant-a",
      principalId: "principal-a",
      patch: { maxConcurrentRuns: 1 },
    });
    const soloRun = await insertRun({ totalTrials: 1 });
    await insertTrial(soloRun, { status: "pending" });
    const reserved = await reserveEvaluationAdmission(db, {
      scope: scopeA,
      runId: soloRun,
      reservedUsd: 0,
      principalId: "principal-a",
    });
    expect(reserved.status).toBe("reserved");
  });

  it("tracks daily cost reservations, settlements, releases and daily budget limits", async () => {
    await updateEvaluationQueueLimits(db, {
      tenantId: "tenant-a",
      principalId: "principal-a",
      patch: { maxConcurrentRuns: 5, maxConcurrentTrials: 20, maxCostUsdPerDay: 10 },
    });
    const run1 = await insertRun({
      totalTrials: 1,
      budget: { currency: "USD", limitUsd: 4 },
    });
    const reservation1 = await reserveEvaluationAdmission(db, {
      scope: scopeA,
      runId: run1,
      reservedUsd: 1,
      principalId: "principal-a",
    });
    expect(reservation1.status).toBe("reserved");
    expect(Number(reservation1.reserved_usd)).toBe(4);
    const run1Row = await db.one<{ reserved_cost_usd: number | string }>(
      `select reserved_cost_usd from evaluation_runs where id = $1`,
      [run1],
    );
    expect(Number(run1Row?.reserved_cost_usd)).toBe(4);

    const run2 = await insertRun({ totalTrials: 1, budget: {} });
    const budgetError = await expectQueueError(
      reserveEvaluationAdmission(db, {
        scope: scopeA,
        runId: run2,
        reservedUsd: 6,
        principalId: "principal-a",
      }),
      429,
      "EVALUATION_BUDGET_LIMIT",
    );
    expect((budgetError.details?.limits as Record<string, unknown>).maxCostUsdPerDay).toBe(10);

    const reservation2 = await reserveEvaluationAdmission(db, {
      scope: scopeA,
      runId: run2,
      reservedUsd: 5,
      principalId: "principal-a",
    });
    expect(Number(reservation2.reserved_usd)).toBe(5);

    const settled = await settleEvaluationReservation(db, { runId: run1, actualUsd: 2.5 });
    expect(settled?.status).toBe("settled");
    expect(Number(settled?.actual_usd)).toBe(2.5);
    const released = await releaseCostReservation(db, { runId: run2 });
    expect(released?.status).toBe("released");
    const run2Row = await db.one<{ reserved_cost_usd: number | string }>(
      `select reserved_cost_usd from evaluation_runs where id = $1`,
      [run2],
    );
    expect(Number(run2Row?.reserved_cost_usd)).toBe(0);

    // Committed spend is now the settled 2.5 USD.
    await checkEvaluationAdmission(db, { scope: scopeA, trials: 0, reservedUsd: 7.4 });
    await expectQueueError(
      checkEvaluationAdmission(db, { scope: scopeA, trials: 0, reservedUsd: 7.5 }),
      429,
      "EVALUATION_BUDGET_LIMIT",
    );

    // Reservations from previous days no longer consume today's budget.
    await db.query(
      `update evaluation_cost_reservations
       set created_at = now() - interval '2 days'
       where evaluation_run_id = $1`,
      [run1],
    );
    await checkEvaluationAdmission(db, { scope: scopeA, trials: 0, reservedUsd: 9.9 });
  });

  it("claims, renews, releases and reclaims leases with atomic ownership", async () => {
    const runId = await insertRun();
    const claimed = await claimEvaluationRunLease(db, {
      runId,
      owner: "worker-1",
      leaseSeconds: 30,
    });
    expect(claimed?.lease_owner).toBe("worker-1");
    expect(Number(claimed?.lease_epoch)).toBe(1);
    expect(Number(claimed?.attempt_count)).toBe(1);
    expect(claimed?.status).toBe("running");
    expect(
      await evaluationLeaseIsCurrent(db, { runId, owner: "worker-1", epoch: 1 }),
    ).toBe(true);
    expect(
      await evaluationLeaseIsCurrent(db, { runId, owner: "worker-1", epoch: 2 }),
    ).toBe(false);

    const expiryBefore = new Date(String(claimed?.lease_expires_at)).getTime();
    expect(
      await renewEvaluationRunLease(db, { runId, owner: "worker-1", leaseSeconds: 60 }),
    ).toBe(true);
    const renewed = await db.one<{ lease_expires_at: Date }>(
      `select lease_expires_at from evaluation_runs where id = $1`,
      [runId],
    );
    expect(renewed!.lease_expires_at.getTime()).toBeGreaterThan(expiryBefore);
    expect(await renewEvaluationRunLease(db, { runId, owner: "worker-other" })).toBe(false);

    expect(await releaseEvaluationRunLease(db, { runId, owner: "worker-1" })).toBe(true);
    const released = await db.one<{
      lease_owner: string | null;
      lease_expires_at: Date | null;
    }>(`select lease_owner, lease_expires_at from evaluation_runs where id = $1`, [runId]);
    expect(released?.lease_owner).toBeNull();
    expect(released?.lease_expires_at).toBeNull();

    const secondClaim = await claimEvaluationRunLease(db, {
      runId,
      owner: "worker-2",
      leaseSeconds: 30,
    });
    expect(Number(secondClaim?.lease_epoch)).toBe(2);
    expect(Number(secondClaim?.attempt_count)).toBe(2);

    const trialId = await insertTrial(runId, { status: "running" });
    await db.query(
      `update evaluation_runs
       set lease_expires_at = now() - interval '1 minute'
       where id = $1`,
      [runId],
    );
    expect(
      await evaluationLeaseIsCurrent(db, { runId, owner: "worker-2", epoch: 2 }),
    ).toBe(false);
    expect(await renewEvaluationRunLease(db, { runId, owner: "worker-2" })).toBe(false);

    const reconciled = await reconcileEvaluationWorker(db, { now: new Date() });
    expect(reconciled.reclaimedRuns).toBe(1);
    expect(reconciled.resetTrials).toBe(1);
    const reclaimedRun = await db.one<{
      status: string;
      lease_owner: string | null;
      lease_expires_at: Date | null;
    }>(`select status, lease_owner, lease_expires_at from evaluation_runs where id = $1`, [runId]);
    expect(reclaimedRun).toEqual({
      status: "queued",
      lease_owner: null,
      lease_expires_at: null,
    });
    const resetTrial = await db.one<{ status: string }>(
      `select status from evaluation_trials where id = $1`,
      [trialId],
    );
    expect(resetTrial?.status).toBe("pending");
  });

  it("allows exactly one winner for concurrent lease claims", async () => {
    const runId = await insertRun();
    const claims = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        claimEvaluationRunLease(db, {
          runId,
          owner: `worker-${index}`,
          leaseSeconds: 30,
        }),
      ),
    );
    const winners = claims.filter((row): row is Record<string, unknown> => row !== undefined);
    expect(winners).toHaveLength(1);
    const stored = await db.one<{
      lease_owner: string;
      lease_epoch: number;
      attempt_count: number;
      status: string;
    }>(
      `select lease_owner, lease_epoch, attempt_count, status
       from evaluation_runs where id = $1`,
      [runId],
    );
    expect(stored?.lease_owner).toBe(String(winners[0]!.lease_owner));
    expect(Number(stored?.lease_epoch)).toBe(1);
    expect(Number(stored?.attempt_count)).toBe(1);
    expect(stored?.status).toBe("running");
  });

  it("ignores wrong-epoch and terminal late trial finalization", async () => {
    const tenantId = "tenant-a";
    const runId = await insertRun({ totalTrials: 2 });
    const trialId = await insertTrial(runId, { status: "running" });
    const claimed = await claimEvaluationRunLease(db, { runId, owner: "worker-1" });
    const epoch = Number(claimed?.lease_epoch);
    const base = {
      tenantId,
      runId,
      leaseOwner: "worker-1",
      leaseEpoch: epoch,
      trialRowId: trialId,
      status: "completed" as const,
      score: 0.75,
      passed: true,
      grades: [{ type: "text", passed: true }],
      executionSummary: { costUsd: 0.5, finalOutput: "ok" },
      error: null,
      agentSessionId: "session-1",
      agentRunIds: ["agent-run-1"],
      costUsd: 0.5,
    };

    expect(
      await finalizeEvaluationTrialWithLease(db, {
        ...base,
        leaseEpoch: epoch + 1,
        executionSummary: { costUsd: 9, finalOutput: "late" },
      }),
    ).toBe(false);
    expect(
      await finalizeEvaluationTrialWithLease(db, {
        ...base,
        leaseOwner: "worker-2",
      }),
    ).toBe(false);
    const untouched = await db.one<{ status: string; completed_at: Date | null }>(
      `select status, completed_at from evaluation_trials where id = $1`,
      [trialId],
    );
    expect(untouched?.status).toBe("running");
    expect(untouched?.completed_at).toBeNull();
    const eventsBefore = await db.one<{ count: number }>(
      `select count(*)::int as count from evaluation_run_events where run_id = $1`,
      [runId],
    );
    expect(Number(eventsBefore?.count)).toBe(0);

    expect(await finalizeEvaluationTrialWithLease(db, base)).toBe(true);
    const finalized = await db.one<Record<string, any>>(
      `select * from evaluation_trials where id = $1`,
      [trialId],
    );
    expect(finalized?.status).toBe("completed");
    expect(Number(finalized?.score)).toBe(0.75);
    expect(finalized?.passed).toBe(true);
    expect(finalized?.agent_session_id).toBe("session-1");
    expect(finalized?.completed_at).not.toBeNull();
    const runAfter = await db.one<Record<string, any>>(
      `select * from evaluation_runs where id = $1`,
      [runId],
    );
    expect(Number(runAfter?.completed_trials)).toBe(1);
    expect(Number(runAfter?.failed_trials)).toBe(0);
    expect(Number(runAfter?.cost_usd)).toBe(0.5);
    const event = await db.one<{ type: string; data: Record<string, unknown> }>(
      `select type, data from evaluation_run_events where run_id = $1 order by id desc limit 1`,
      [runId],
    );
    expect(event?.type).toBe("trial.completed");
    expect(event?.data.trialRowId).toBe(trialId);

    // Terminal runs reject late worker finalization even with matching lease fields.
    await db.query(
      `update evaluation_runs
       set status = 'completed', completed_at = now(), completed_trials = 1
       where id = $1`,
      [runId],
    );
    const lateTrial = await insertTrial(runId, { status: "running" });
    expect(
      await finalizeEvaluationTrialWithLease(db, {
        ...base,
        trialRowId: lateTrial,
        status: "failed",
        passed: false,
        score: 0,
        error: "late worker",
        executionSummary: { costUsd: 99 },
      }),
    ).toBe(false);
    const lateRow = await db.one<{ status: string; error: string | null }>(
      `select status, error from evaluation_trials where id = $1`,
      [lateTrial],
    );
    expect(lateRow?.status).toBe("running");
    expect(lateRow?.error).toBeNull();
    const terminalRun = await db.one<Record<string, any>>(
      `select status, completed_trials, cost_usd from evaluation_runs where id = $1`,
      [runId],
    );
    expect(terminalRun?.status).toBe("completed");
    expect(Number(terminalRun?.completed_trials)).toBe(1);
    expect(Number(terminalRun?.cost_usd)).toBe(0.5);
    const eventsAfter = await db.one<{ count: number }>(
      `select count(*)::int as count from evaluation_run_events where run_id = $1`,
      [runId],
    );
    expect(Number(eventsAfter?.count)).toBe(1);
  });

  it("cleans sandbox deployments and quarantines pointer-active resources", async () => {
    const deploymentId = await createSandboxDeployment();
    const runId = await insertRun({
      status: "completed",
      mode: "sandbox",
      deploymentId,
      costUsd: 1.25,
    });
    const trialId = await insertTrial(runId, { status: "completed" });
    await db.query(
      `update evaluation_trials set passed = true, score = 1 where id = $1`,
      [trialId],
    );
    const reservation = await reserveEvaluationAdmission(db, {
      scope: scopeA,
      runId,
      reservedUsd: 2,
      principalId: "principal-a",
    });
    expect(reservation.status).toBe("reserved");

    const cleaned = await cleanupEvaluationRunResources(db, { runId });
    expect(cleaned).toEqual({
      runId,
      cleanupStatus: "completed",
      quarantined: false,
      deploymentId,
    });
    expect(
      await db.one(`select 1 from deployments where id = $1`, [deploymentId]),
    ).toBeUndefined();
    expect(
      await db.one(
        `select 1 from ownership_links
         where resource_type = 'deployment' and resource_id = $1`,
        [deploymentId],
      ),
    ).toBeUndefined();
    const cleanedRun = await db.one<Record<string, any>>(
      `select * from evaluation_runs where id = $1`,
      [runId],
    );
    expect(cleanedRun?.status).toBe("completed");
    expect(cleanedRun?.cleanup_status).toBe("completed");
    const retainedTrial = await db.one<Record<string, any>>(
      `select * from evaluation_trials where id = $1`,
      [trialId],
    );
    expect(retainedTrial?.status).toBe("completed");
    expect(retainedTrial?.passed).toBe(true);
    const settled = await db.one<Record<string, any>>(
      `select * from evaluation_cost_reservations where evaluation_run_id = $1`,
      [runId],
    );
    expect(settled?.status).toBe("settled");
    expect(Number(settled?.actual_usd)).toBe(1.25);

    // A deployment referenced by an active environment pointer is never deleted.
    const pointedDeploymentId = await createSandboxDeployment();
    const pointedRunId = await insertRun({
      status: "failed",
      mode: "sandbox",
      deploymentId: pointedDeploymentId,
      costUsd: 0.5,
    });
    const pointedTrialId = await insertTrial(pointedRunId, { status: "failed" });
    await reserveEvaluationAdmission(db, {
      scope: scopeA,
      runId: pointedRunId,
      reservedUsd: 1,
      principalId: "principal-a",
    });
    await db.query(
      `insert into projects(id, tenant_id, name, is_default)
       values ('project-a', 'tenant-a', 'Default', true)`,
    );
    await db.query(
      `insert into environments(id, tenant_id, project_id, name, is_default)
       values ('env-a', 'tenant-a', 'project-a', 'Default', true)`,
    );
    await db.query(
      `insert into environment_pointers(
         id, tenant_id, project_id, environment_id, agent_id, deployment_id
       ) values ('pointer-a', 'tenant-a', 'project-a', 'env-a', 'agent-a', $1)`,
      [pointedDeploymentId],
    );
    const quarantined = await cleanupEvaluationRunResources(db, { runId: pointedRunId });
    expect(quarantined).toEqual({
      runId: pointedRunId,
      cleanupStatus: "failed",
      quarantined: true,
      deploymentId: pointedDeploymentId,
    });
    expect(
      await db.one(`select 1 from deployments where id = $1`, [pointedDeploymentId]),
    ).toBeDefined();
    expect(
      await db.one(
        `select 1 from ownership_links
         where resource_type = 'deployment' and resource_id = $1`,
        [pointedDeploymentId],
      ),
    ).toBeDefined();
    const pointedRun = await db.one<Record<string, any>>(
      `select * from evaluation_runs where id = $1`,
      [pointedRunId],
    );
    expect(pointedRun?.status).toBe("failed");
    expect(pointedRun?.cleanup_status).toBe("failed");
    const pointedTrial = await db.one<Record<string, any>>(
      `select * from evaluation_trials where id = $1`,
      [pointedTrialId],
    );
    expect(pointedTrial?.status).toBe("failed");
    const pointedReservation = await db.one<Record<string, any>>(
      `select * from evaluation_cost_reservations where evaluation_run_id = $1`,
      [pointedRunId],
    );
    expect(pointedReservation?.status).toBe("settled");
    expect(Number(pointedReservation?.actual_usd)).toBe(0.5);

    const mockRunId = await insertRun({ status: "completed", mode: "mock" });
    const mockCleanup = await cleanupEvaluationRunResources(db, { runId: mockRunId });
    expect(mockCleanup).toEqual({
      runId: mockRunId,
      cleanupStatus: "not_required",
      quarantined: false,
      deploymentId: null,
    });
  });

  it("reconciles expired leases, terminal cleanups and reservations without mutating evidence", async () => {
    const expiredRunId = await insertRun({ status: "running", totalTrials: 1 });
    await insertTrial(expiredRunId, { status: "running" });
    await claimEvaluationRunLease(db, { runId: expiredRunId, owner: "worker-expired" });
    await db.query(
      `update evaluation_runs
       set lease_expires_at = now() - interval '1 minute'
       where id = $1`,
      [expiredRunId],
    );

    const mockRunId = await insertRun({
      status: "completed",
      mode: "mock",
      totalTrials: 1,
      costUsd: 1,
    });
    await insertTrial(mockRunId, { status: "completed" });
    await reserveEvaluationAdmission(db, {
      scope: scopeA,
      runId: mockRunId,
      reservedUsd: 2,
      principalId: "principal-a",
    });

    const deploymentId = await createSandboxDeployment();
    const sandboxRunId = await insertRun({
      status: "completed",
      mode: "sandbox",
      deploymentId,
      totalTrials: 1,
      costUsd: 2,
    });
    const sandboxTrialId = await insertTrial(sandboxRunId, { status: "completed" });
    await db.query(
      `update evaluation_trials set passed = true, score = 1 where id = $1`,
      [sandboxTrialId],
    );
    await reserveEvaluationAdmission(db, {
      scope: scopeA,
      runId: sandboxRunId,
      reservedUsd: 3,
      principalId: "principal-a",
    });

    const pointedDeploymentId = await createSandboxDeployment();
    const pointedRunId = await insertRun({
      status: "failed",
      mode: "sandbox",
      deploymentId: pointedDeploymentId,
      totalTrials: 1,
      costUsd: 0.5,
    });
    await insertTrial(pointedRunId, { status: "failed" });
    await reserveEvaluationAdmission(db, {
      scope: scopeA,
      runId: pointedRunId,
      reservedUsd: 1,
      principalId: "principal-a",
    });
    await db.query(
      `insert into projects(id, tenant_id, name, is_default)
       values ('project-a', 'tenant-a', 'Default', true)`,
    );
    await db.query(
      `insert into environments(id, tenant_id, project_id, name, is_default)
       values ('env-a', 'tenant-a', 'project-a', 'Default', true)`,
    );
    await db.query(
      `insert into environment_pointers(
         id, tenant_id, project_id, environment_id, agent_id, deployment_id
       ) values ('pointer-a', 'tenant-a', 'project-a', 'env-a', 'agent-a', $1)`,
      [pointedDeploymentId],
    );

    const sandboxBefore = await db.one<Record<string, any>>(
      `select status, completed_trials, failed_trials, cancelled_trials, cost_usd
       from evaluation_runs where id = $1`,
      [sandboxRunId],
    );
    const result = await reconcileEvaluationWorker(db, {
      now: new Date(),
      owner: "reconciler-1",
    });
    expect(result).toEqual({
      reclaimedRuns: 1,
      resetTrials: 1,
      completedCleanups: 2,
      quarantined: 1,
      settledReservations: 3,
    });

    const reclaimed = await db.one<Record<string, any>>(
      `select status, lease_owner, lease_expires_at
       from evaluation_runs where id = $1`,
      [expiredRunId],
    );
    expect(reclaimed?.status).toBe("queued");
    expect(reclaimed?.lease_owner).toBeNull();
    expect(reclaimed?.lease_expires_at).toBeNull();
    const resetTrial = await db.one<Record<string, any>>(
      `select status from evaluation_trials where run_id = $1`,
      [expiredRunId],
    );
    expect(resetTrial?.status).toBe("pending");

    const mockAfter = await db.one<Record<string, any>>(
       `select cleanup_status, status from evaluation_runs where id = $1`,
      [mockRunId],
    );
    expect(mockAfter?.cleanup_status).toBe("not_required");
    expect(mockAfter?.status).toBe("completed");
    const settledMock = await db.one<Record<string, any>>(
      `select status, actual_usd from evaluation_cost_reservations where evaluation_run_id = $1`,
      [mockRunId],
    );
    expect(settledMock?.status).toBe("settled");
    expect(Number(settledMock?.actual_usd)).toBe(1);

    const sandboxAfter = await db.one<Record<string, any>>(
      `select status, completed_trials, failed_trials, cancelled_trials, cost_usd, cleanup_status
       from evaluation_runs where id = $1`,
      [sandboxRunId],
    );
    expect(sandboxAfter).toEqual({ ...sandboxBefore, cleanup_status: "completed" });
    expect(
      await db.one(`select 1 from deployments where id = $1`, [deploymentId]),
    ).toBeUndefined();
    const sandboxTrial = await db.one<Record<string, any>>(
      `select status, passed, score from evaluation_trials where id = $1`,
      [sandboxTrialId],
    );
    expect(sandboxTrial?.status).toBe("completed");
    expect(sandboxTrial?.passed).toBe(true);
    expect(Number(sandboxTrial?.score)).toBe(1);

    const pointedAfter = await db.one<Record<string, any>>(
      `select status, cleanup_status from evaluation_runs where id = $1`,
      [pointedRunId],
    );
    expect(pointedAfter).toEqual({ status: "failed", cleanup_status: "failed" });
    expect(
      await db.one(`select 1 from deployments where id = $1`, [pointedDeploymentId]),
    ).toBeDefined();

    const secondPass = await reconcileEvaluationWorker(db, { now: new Date() });
    expect(secondPass).toEqual({
      reclaimedRuns: 0,
      resetTrials: 0,
      completedCleanups: 0,
      quarantined: 0,
      settledReservations: 0,
    });
  });

  it("reports tenant-scoped evaluation queue health", async () => {
    await updateEvaluationQueueLimits(db, {
      tenantId: "tenant-a",
      principalId: "principal-a",
      patch: {
        maxConcurrentRuns: 5,
        maxConcurrentTrials: 9,
        maxCostUsdPerDay: 20,
        reservedInteractiveSlots: 1,
      },
    });

    const queuedRunId = await insertRun({ status: "queued" });
    await insertTrial(queuedRunId, { status: "pending" });

    const activeLeaseRunId = await insertRun({ status: "queued" });
    await claimEvaluationRunLease(db, {
      runId: activeLeaseRunId,
      owner: "worker-active",
    });

    const staleLeaseRunId = await insertRun({ status: "queued" });
    await claimEvaluationRunLease(db, {
      runId: staleLeaseRunId,
      owner: "worker-stale",
    });
    await db.query(
      `update evaluation_runs
       set lease_expires_at = now() - interval '1 minute'
       where id = $1`,
      [staleLeaseRunId],
    );

    await insertRun({
      status: "completed",
      mode: "mock",
      cleanupStatus: "pending",
    });
    await insertRun({
      status: "failed",
      mode: "mock",
      cleanupStatus: "failed",
    });
    const settledRunId = await insertRun({
      status: "completed",
      mode: "mock",
      cleanupStatus: "completed",
    });
    await reserveEvaluationAdmission(db, {
      scope: scopeA,
      runId: settledRunId,
      reservedUsd: 1,
      principalId: "principal-a",
    });
    await settleEvaluationReservation(db, { runId: settledRunId, actualUsd: 1.5 });
    const reservedRunId = await insertRun({ status: "queued", mode: "mock" });
    await reserveEvaluationAdmission(db, {
      scope: scopeA,
      runId: reservedRunId,
      reservedUsd: 2.5,
      principalId: "principal-a",
    });

    const otherRunId = await insertRun({ tenantId: "tenant-b", status: "queued" });
    await insertTrial(otherRunId, { tenantId: "tenant-b", status: "pending" });
    await pauseEvaluationAdmissions(db, {
      tenantId: "tenant-a",
      principalId: "principal-a",
      paused: true,
    });

    const health = await getEvaluationQueueHealth(db, { tenantId: "tenant-a" });
    expect(Number.isNaN(Date.parse(health.now))).toBe(false);
    expect(health.pausedTenants).toBe(1);
    expect(health.queuedRuns).toBe(2);
    expect(health.runningRuns).toBe(2);
    expect(health.activeLeases).toBe(1);
    expect(health.staleLeases).toBe(1);
    expect(health.cleanupPending).toBe(1);
    expect(health.cleanupFailed).toBe(1);
    expect(health.settledReservations).toBe(1);
    expect(health.activeReservationsUsd).toBe(2.5);
    expect(health.limits).toEqual({
      maxConcurrentRuns: 5,
      maxConcurrentTrials: 9,
      maxCostUsdPerDay: 20,
      reservedInteractiveSlots: 1,
      paused: true,
    });
    expect(health.reservedInteractiveSlots).toBe(1);
    expect(health.evaluationCapacity).toBe(4);
    expect(health.pendingTrials).toBe(1);
  });

  it("disables and drains a tenant while preserving terminal evidence", async () => {
    const activeRunId = await insertRun({ status: "queued", totalTrials: 1 });
    const runningTrialId = await insertTrial(activeRunId, { status: "running" });
    await claimEvaluationRunLease(db, { runId: activeRunId, owner: "worker-a" });

    const completedRunId = await insertRun({
      status: "completed",
      mode: "mock",
      totalTrials: 1,
      costUsd: 1,
      cleanupStatus: "completed",
    });
    const completedTrialId = await insertTrial(completedRunId, { status: "completed" });
    await db.query(
      `update evaluation_trials set passed = true, score = 1 where id = $1`,
      [completedTrialId],
    );
    const completedBefore = await db.one<Record<string, any>>(
      `select status, completed_trials, failed_trials, cancelled_trials, cost_usd
       from evaluation_runs where id = $1`,
      [completedRunId],
    );
    const completedTrialBefore = await db.one<Record<string, any>>(
      `select status, passed, score from evaluation_trials where id = $1`,
      [completedTrialId],
    );

    const drain = await disableAndDrainEvaluationTenant(db, {
      tenantId: "tenant-a",
      principalId: "principal-a",
    });
    expect(drain.tenantId).toBe("tenant-a");
    expect(drain.paused).toBe(true);
    expect(drain.reclaimedRuns).toBe(1);
    expect(drain.resetTrials).toBe(1);
    expect(drain.limits.paused).toBe(true);

    const activeRun = await db.one<Record<string, any>>(
      `select status, lease_owner, lease_expires_at from evaluation_runs where id = $1`,
      [activeRunId],
    );
    expect(activeRun).toEqual({
      status: "queued",
      lease_owner: null,
      lease_expires_at: null,
    });
    const runningTrial = await db.one<{ status: string }>(
      `select status from evaluation_trials where id = $1`,
      [runningTrialId],
    );
    expect(runningTrial?.status).toBe("pending");

    const completedAfter = await db.one<Record<string, any>>(
      `select status, completed_trials, failed_trials, cancelled_trials, cost_usd
       from evaluation_runs where id = $1`,
      [completedRunId],
    );
    expect(completedAfter).toEqual(completedBefore);
    const completedTrialAfter = await db.one<Record<string, any>>(
      `select status, passed, score from evaluation_trials where id = $1`,
      [completedTrialId],
    );
    expect(completedTrialAfter).toEqual(completedTrialBefore);

    await expectQueueError(
      checkEvaluationAdmission(db, { scope: scopeA, trials: 1, reservedUsd: 0 }),
      409,
      "EVALUATION_QUEUE_PAUSED",
    );
    await checkEvaluationAdmission(db, { scope: scopeB, trials: 1, reservedUsd: 0 });
  });

  it("exports queue/lease errors and disable-and-drain documentation", () => {
    const queueError = new EvaluationQueueError(429, "EVALUATION_ADMISSION_LIMIT", "limited", {
      limit: 1,
    });
    expect(queueError).toBeInstanceOf(Error);
    expect(queueError.status).toBe(429);
    expect(queueError.code).toBe("EVALUATION_ADMISSION_LIMIT");
    expect(queueError.details).toEqual({ limit: 1 });
    const leaseError = new EvaluationLeaseLostError("run-1", "worker-1", 2);
    expect(leaseError).toBeInstanceOf(Error);
    expect(leaseError.name).toBe("EvaluationLeaseLostError");
    expect(EVALUATION_WORKER_DRAIN_DOC.toLowerCase()).toContain("pause");
    expect(EVALUATION_WORKER_DRAIN_DOC.toLowerCase()).toContain("evidence");
  });
});
