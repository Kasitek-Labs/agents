import { describe, expect, it } from "vitest";
import type { Database } from "../packages/db/src/db.js";
import {
  BudgetExhaustedError,
  OPERATIONS_DEFAULT_WINDOW_SECONDS,
  WORKER_HEARTBEAT_TTL_SECONDS,
  aggregateWorkerCapacity,
  assertTenantBudgetAvailable,
  getOperationsHealth,
  heartbeatWorker,
  listOperationalIncidents,
  listWorkerHeartbeats,
  lookupOperationalIncident,
  markWorkerStopped,
  recordOperationMetricSample,
  renderTenantPrometheusMetrics,
  resolveTenantBudget,
  workspaceSpendUsdInWindow,
  type OperationsMetricsSnapshot,
  type OperationsScope,
} from "../packages/core/src/operations.js";

type Row = Record<string, unknown>;
type Handler = (text: string, values: unknown[]) => Row[] | Promise<Row[]>;

interface FakeDbResult {
  db: Database;
  queries: Array<{ marker: string; text: string; values: unknown[] }>;
}

function markerOf(text: string): string {
  const match = /\/\* ops:([a-z0-9-]+) \*\//.exec(text);
  return match?.[1] ?? "";
}

function createFakeDb(handler: Handler): FakeDbResult {
  const queries: FakeDbResult["queries"] = [];
  const run = async (text: string, values: unknown[] = []): Promise<Row[]> => {
    queries.push({ marker: markerOf(text), text, values: [...values] });
    return (await handler(text, values)) ?? [];
  };
  const db = {
    pool: {} as never,
    query: async (text: string, values?: unknown[]) => (await run(text, values)) as never,
    one: async (text: string, values?: unknown[]) => (await run(text, values))[0],
    tx: async () => {
      throw new Error("transactions are not supported by this test fake");
    },
  } as unknown as Database;
  return { db, queries };
}

function mapHandler(map: Record<string, Row[] | ((values: unknown[]) => Row[])>): Handler {
  return (text, values) => {
    const marker = markerOf(text);
    const entry = map[marker];
    if (!entry) return [];
    return typeof entry === "function" ? entry(values) : entry;
  };
}

function withDefaults(base: Record<string, Row[]>, overrides: Record<string, Row[]> = {}): Handler {
  return mapHandler({ ...base, ...overrides });
}

const FIXED_NOW = new Date("2026-12-16T12:00:00.000Z");

function isoSecondsAgo(seconds: number): string {
  return new Date(FIXED_NOW.getTime() - seconds * 1000).toISOString();
}

function healthRows(): Record<string, Row[]> {
  return {
    "health-runs-by-status": [
      { status: "completed", count: 4, oldest_seconds: 100 },
      { status: "queued", count: 1, oldest_seconds: 2 },
      { status: "running", count: 2, oldest_seconds: 5 },
      { status: "cancelled", count: 1, oldest_seconds: 5 },
    ],
    "health-outbox": [
      {
        pending: 3,
        running: 1,
        dead: 2,
        done: 10,
        oldest_pending_seconds: "42.5",
        oldest_running_seconds: "12",
        expired_leases: 1,
        ready: 2,
      },
    ],
    "health-workflow-runs": [
      {
        status: "waiting",
        count: 1,
        oldest_queued_seconds: 0,
        oldest_pending_seconds: 0,
        oldest_running_seconds: 0,
      },
      {
        status: "queued",
        count: 2,
        oldest_queued_seconds: 15,
        oldest_pending_seconds: 15,
        oldest_running_seconds: 0,
      },
      {
        status: "running",
        count: 1,
        oldest_queued_seconds: 0,
        oldest_pending_seconds: 0,
        oldest_running_seconds: 30,
      },
    ],
    "health-workflow-outbox": [
      { pending: 1, running: 1, dead: 1, done: 5, oldest_pending_seconds: 20, ready: 1, stalled: 1 },
    ],
    "health-workflow-wait-responses": [
      { pending: 2, delivered: 3, stale: 1, failed: 1, oldest_pending_seconds: 25 },
    ],
    "health-workflow-expired-leases": [{ count: 1 }],
    "health-lease-failures": [{ failures: 2, retries: 3 }],
    "health-approval-requests": [{ pending: 1, oldest_pending_seconds: 60 }],
    "health-workflow-approvals": [{ pending: 2, oldest_pending_seconds: 70 }],
    "health-orphan-workflow-approvals": [{ pending: 1, oldest_seconds: 80 }],
    "health-interactions": [
      { kind: "input", count: 1, oldest_seconds: 90 },
      { kind: "selection", count: 2, oldest_seconds: 10 },
    ],
    "health-workflow-waits": [
      { kind: "approval", count: 1, oldest_seconds: 120 },
      { kind: "timer", count: 3, oldest_seconds: 999 },
    ],
    "health-tool-effects": [
      { status: "unknown", count: 1 },
      { status: "in_progress", count: 2 },
      { status: "completed", count: 3 },
      { status: "failed", count: 1 },
    ],
    "health-tool-effects-stale": [{ stale: 1 }],
    "health-provider-latency": [{ samples: "3", sum_ms: "300", avg_ms: "100", p95_ms: "150" }],
    "health-provider-latency-by-class": [
      { result_class: "ok", samples: 2, sum_ms: 150, avg_ms: 75, p95_ms: 100 },
      { result_class: "error", samples: 1, sum_ms: 150, avg_ms: 150, p95_ms: 150 },
    ],
    "health-cancellations": [{ cancelled: 2, total: 8 }],
    "health-workflow-cancellations": [{ count: 1 }],
    "health-evaluation-cancellations": [{ count: 1 }],
    "health-evaluation-runs": [
      {
        queued_runs: 2,
        running_runs: 1,
        active_leases: 1,
        stale_leases: 1,
        cleanup_pending: 1,
        cleanup_failed: 1,
        oldest_queued_seconds: 33,
      },
    ],
    "health-evaluation-trials": [{ pending_trials: 4, running_trials: 2 }],
    "health-evaluation-reservations": [{ settled_reservations: 3, active_reservations_usd: "12.5" }],
    "health-evaluation-limits": [
      {
        tenant_id: "tenant-a",
        max_concurrent_runs: 4,
        max_concurrent_trials: 8,
        max_cost_usd_per_day: null,
        reserved_interactive_slots: 1,
        paused: false,
      },
    ],
    "health-knowledge-jobs": [{ pending: 2, running: 1, dead: 1, oldest_pending_seconds: 44 }],
    "health-knowledge-documents": [{ failed: 2 }],
    "health-knowledge-webhooks": [{ pending: 1, running: 0, dead: 2, oldest_pending_seconds: 5 }],
    "health-knowledge-expired-leases": [{ count: 1 }],
    "health-webhooks": [
      {
        pending: 2,
        delivering: 1,
        retrying: 1,
        dead: 1,
        delivered: 4,
        oldest_pending_seconds: 22,
        stale_leases: 1,
      },
    ],
    "worker-heartbeats": [
      {
        worker_id: "worker-live",
        worker_kind: "agent",
        mode: "queue",
        capacity: 4,
        active: 2,
        state: "running",
        started_at: isoSecondsAgo(300),
        heartbeat_at: isoSecondsAgo(10),
      },
      {
        worker_id: "worker-stale",
        worker_kind: "agent",
        mode: "queue",
        capacity: 4,
        active: 4,
        state: "running",
        started_at: isoSecondsAgo(600),
        heartbeat_at: isoSecondsAgo(40),
      },
      {
        worker_id: "worker-stale-wf",
        worker_kind: "workflow",
        mode: "inline",
        capacity: 2,
        active: 0,
        state: "running",
        started_at: isoSecondsAgo(600),
        heartbeat_at: isoSecondsAgo(40),
      },
      {
        worker_id: "worker-stopped",
        worker_kind: "agent",
        mode: "queue",
        capacity: 8,
        active: 0,
        state: "stopped",
        started_at: isoSecondsAgo(300),
        heartbeat_at: isoSecondsAgo(5),
      },
    ],
    "budget-quota": [{ max_spend_usd: "10", spend_window_days: 7 }],
    "budget-usage-by-kind": [
      { kind: "model", total: "2.5" },
      { kind: "execution", total: "1" },
      { kind: "external", total: "2" },
    ],
    "budget-usage-24h": [{ total: "1.25" }],
  };
}

const SCOPE_A: OperationsScope = {
  tenantId: "tenant-a",
  projectId: "project-a",
  environmentId: "env-a",
  legacyDefault: false,
};

const SCOPED_HEALTH_MARKERS = new Set([
  "health-runs-by-status",
  "health-outbox",
  "health-workflow-runs",
  "health-workflow-outbox",
  "health-workflow-wait-responses",
  "health-workflow-expired-leases",
  "health-lease-failures",
  "health-approval-requests",
  "health-workflow-approvals",
  "health-interactions",
  "health-workflow-waits",
  "health-orphan-workflow-approvals",
  "health-tool-effects",
  "health-tool-effects-stale",
  "health-cancellations",
  "health-workflow-cancellations",
  "health-evaluation-cancellations",
  "health-evaluation-runs",
  "health-evaluation-trials",
  "health-evaluation-reservations",
  "health-knowledge-jobs",
  "health-knowledge-documents",
  "health-knowledge-webhooks",
  "health-knowledge-expired-leases",
  "health-webhooks",
]);

describe("operations health", () => {
  it("aggregates tenant+scope health, human waits, budgets, tool effects and workers safely", async () => {
    const { db, queries } = createFakeDb(withDefaults(healthRows()));
    const health = await getOperationsHealth(db, SCOPE_A, { now: FIXED_NOW });

    expect(health.tenantId).toBe("tenant-a");
    expect(health.generatedAt).toBe(FIXED_NOW.toISOString());
    expect(health.windowSeconds).toBe(OPERATIONS_DEFAULT_WINDOW_SECONDS);
    expect(health.scope).toEqual({
      tenantId: "tenant-a",
      projectId: "project-a",
      environmentId: "env-a",
      legacyDefault: false,
    });

    // Agent queue/outbox lag.
    expect(health.queues.agentRuns.byStatus).toMatchObject({
      completed: 4,
      queued: 1,
      running: 2,
      cancelled: 1,
    });
    expect(health.queues.agentRuns.total).toBe(8);
    expect(health.queues.outbox).toMatchObject({
      pending: 3,
      running: 1,
      dead: 2,
      done: 10,
      oldestPendingSeconds: 42.5,
      oldestRunningSeconds: 12,
      expiredLeases: 1,
      ready: 2,
    });

    // Workflow waiting runs are reported but excluded from worker queue age.
    expect(health.queues.workflowRuns.byStatus).toMatchObject({
      queued: 2,
      running: 1,
      waiting: 1,
    });
    expect(health.queues.workflowRuns.waiting).toBe(1);
    expect(health.queues.workflowRuns.oldestPendingSeconds).toBe(15);
    expect(health.queues.workflowRuns.oldestQueuedSeconds).toBe(15);
    expect(health.queues.workflowRuns.oldestRunningSeconds).toBe(30);
    expect(health.queues.workflowOutbox).toMatchObject({
      pending: 1,
      running: 1,
      dead: 1,
      oldestPendingSeconds: 20,
      stalled: 1,
    });
    expect(health.queues.workflowWaitResponses).toMatchObject({
      pending: 2,
      delivered: 3,
      stale: 1,
      failed: 1,
      oldestPendingSeconds: 25,
    });

    // Expired leases and lease failures accumulate across sources.
    expect(health.leases).toMatchObject({
      expired: 4,
      expiredLeases: 4,
      expiredOutbox: 1,
      expiredWorkflow: 1,
      expiredEvaluation: 1,
      expiredKnowledge: 1,
      failuresWindow: 2,
      retriesWindow: 3,
      windowSeconds: 3600,
    });

    // Approvals + human wait separation. Timer waits are never human waits.
    expect(health.approvals).toMatchObject({
      pending: 1,
      oldestPendingSeconds: 60,
      workflowPending: 2,
      workflowOldestPendingSeconds: 70,
      interactionsPending: 3,
      interactionsOldestPendingSeconds: 90,
    });
    expect(health.humanWait.pending).toBe(6);
    expect(health.humanWait.oldestSeconds).toBe(120);
    expect(health.humanWait.byKind).toEqual({ approval: 3, input: 1, selection: 2 });
    expect(health.humanWait.byKind.timer).toBeUndefined();
    expect(health.humanWait.oldestByKind).toEqual({ approval: 120, input: 90, selection: 10 });

    // Tool effects: unresolved = unknown + stale in-progress.
    expect(health.toolEffects).toMatchObject({
      total: 7,
      unknown: 1,
      stale: 1,
      unresolved: 2,
      failed: 1,
      completed: 3,
      inProgress: 2,
    });
    expect(health.toolEffects.byStatus).toMatchObject({
      unknown: 1,
      in_progress: 2,
      completed: 3,
      failed: 1,
    });

    // Provider latency and per-result-class breakdown.
    expect(health.providerLatency).toMatchObject({
      samples: 3,
      sampleCount: 3,
      sumMs: 300,
      avgMs: 100,
      p95Ms: 150,
    });
    expect(health.providerLatency.byResultClass.ok).toMatchObject({
      samples: 2,
      sumMs: 150,
      avgMs: 75,
      p95Ms: 100,
    });
    expect(health.providerLatency.byResultClass.error).toMatchObject({
      samples: 1,
      sumMs: 150,
      avgMs: 150,
      p95Ms: 150,
    });

    // Budget uses tenant quota max_spend_usd + spend_window_days.
    expect(health.budget).toMatchObject({
      limitUsd: 10,
      spendUsd: 5.5,
      remainingUsd: 4.5,
      exhausted: false,
      utilization: 0.55,
      windowDays: 7,
      spend24hUsd: 1.25,
      limitSource: "tenant_quota",
    });
    expect(health.budget.byKind).toEqual({ model: 2.5, execution: 1, external: 2 });

    expect(health.cancellations).toMatchObject({
      count24h: 2,
      rate24h: 0.25,
      workflowRuns24h: 1,
      evaluationRuns24h: 1,
      totalRuns24h: 8,
    });

    expect(health.evaluations).toMatchObject({
      queuedRuns: 2,
      runningRuns: 1,
      pendingTrials: 4,
      runningTrials: 2,
      activeLeases: 1,
      staleLeases: 1,
      cleanupPending: 1,
      cleanupFailed: 1,
      settledReservations: 3,
      activeReservationsUsd: 12.5,
      paused: false,
      reservedInteractiveSlots: 1,
      evaluationCapacity: 3,
      oldestQueuedSeconds: 33,
    });
    expect(health.evaluations.limits).toMatchObject({
      maxConcurrentRuns: 4,
      maxConcurrentTrials: 8,
      maxCostUsdPerDay: null,
      reservedInteractiveSlots: 1,
      paused: false,
    });

    expect(health.knowledge).toMatchObject({
      jobsPending: 2,
      jobsRunning: 1,
      jobsDead: 1,
      oldestPendingSeconds: 44,
      documentsFailed: 2,
      webhookDeliveriesPending: 1,
      webhookDeliveriesDead: 2,
      oldestWebhookPendingSeconds: 5,
    });
    expect(health.webhooks).toMatchObject({
      pending: 2,
      delivering: 1,
      retrying: 1,
      dead: 1,
      delivered: 4,
      oldestPendingSeconds: 22,
      staleLeases: 1,
    });

    // Worker capacity only counts live heartbeats (> 30s stale, stopped excluded).
    expect(health.workers).toMatchObject({
      ttlSeconds: WORKER_HEARTBEAT_TTL_SECONDS,
      liveWorkers: 1,
      staleWorkers: 2,
      totalWorkers: 4,
      capacity: 4,
      active: 2,
      saturation: 0.5,
      saturationRatio: 0.5,
    });
    const agentGroup = health.workers.groups.find(
      (group) => group.kind === "agent" && group.mode === "queue",
    );
    expect(agentGroup).toMatchObject({
      workers: 3,
      liveWorkers: 1,
      staleWorkers: 1,
      capacity: 4,
      active: 2,
      saturation: 0.5,
    });

    // Every scoped query passed tenant + project + environment + legacyDefault.
    expect(queries.length).toBeGreaterThan(20);
    for (const query of queries) {
      if (query.marker === "worker-heartbeats") {
        expect(query.values).toEqual([]);
        continue;
      }
      expect(query.values[0], query.marker).toBe("tenant-a");
      if (SCOPED_HEALTH_MARKERS.has(query.marker)) {
        expect(query.values[1], query.marker).toBe("project-a");
        expect(query.values[2], query.marker).toBe("env-a");
        expect(query.values[3], query.marker).toBe(false);
        expect(query.text, query.marker).toContain("project_id = $2");
        expect(query.text, query.marker).toContain("environment_id = $3");
      }
    }
    const healthWaitsQuery = queries.find((query) => query.marker === "health-workflow-waits");
    expect(healthWaitsQuery?.text).toContain("w.kind <> 'timer'");
    expect(healthWaitsQuery?.text).toContain("w.status = 'pending'");
    const workflowRunsQuery = queries.find((query) => query.marker === "health-workflow-runs");
    expect(workflowRunsQuery?.text).toContain("wr.status = 'queued'");
    const toolEffectsQuery = queries.find((query) => query.marker === "health-tool-effects");
    expect(toolEffectsQuery?.text).toContain("split_part(te.key, ':', 1)");
    expect(toolEffectsQuery?.text).toContain("from workflow_runs wr");
    const evaluationQuery = queries.find((query) => query.marker === "health-evaluation-runs");
    expect(evaluationQuery?.text).toContain("from evaluation_runs r");
    expect(evaluationQuery?.text).toContain("project_id = $2");
    // No health payload can leak IDs or prompt-like columns.
    const serialized = JSON.stringify(health);
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain("prompt");
    expect(serialized).not.toContain("https://");
  });

  it("clamps the health window to 60..86400 seconds and supports legacy-default scopes", async () => {
    const { db, queries } = createFakeDb(withDefaults(healthRows()));
    const legacyScope: OperationsScope = {
      tenantId: "tenant-a",
      projectId: "project-default",
      environmentId: "env-default",
      legacyDefault: true,
    };
    const short = await getOperationsHealth(db, legacyScope, {
      now: FIXED_NOW,
      windowSeconds: 5,
    });
    expect(short.windowSeconds).toBe(60);
    const zeroWindow = await getOperationsHealth(db, legacyScope, {
      now: FIXED_NOW,
      windowSeconds: 0,
    });
    expect(zeroWindow.windowSeconds).toBe(60);
    const shortLatency = queries.find((query) => query.marker === "health-provider-latency");
    expect(shortLatency?.values).toEqual(["tenant-a", FIXED_NOW.toISOString(), 60]);
    const shortLease = queries.find((query) => query.marker === "health-lease-failures");
    expect(shortLease?.values).toEqual([
      "tenant-a",
      "project-default",
      "env-default",
      true,
      FIXED_NOW.toISOString(),
      60,
    ]);

    queries.length = 0;
    const long = await getOperationsHealth(db, legacyScope, {
      now: FIXED_NOW,
      windowSeconds: 10_000_000,
    });
    expect(long.windowSeconds).toBe(86_400);
    const longLatency = queries.find((query) => query.marker === "health-provider-latency");
    expect(longLatency?.values[2]).toBe(86_400);
    const legacyQuery = queries.find((query) => query.marker === "health-runs-by-status");
    expect(legacyQuery?.values.slice(0, 4)).toEqual([
      "tenant-a",
      "project-default",
      "env-default",
      true,
    ]);
  });

  it("falls back to zero provider latency and handles missing aggregate rows", async () => {
    const rows = healthRows();
    rows["health-provider-latency"] = [{ samples: 0, sum_ms: 0, avg_ms: 0, p95_ms: 0 }];
    rows["health-provider-latency-by-class"] = [];
    rows["health-outbox"] = [];
    rows["health-evaluation-limits"] = [];
    const { db } = createFakeDb(withDefaults(rows));
    const health = await getOperationsHealth(db, SCOPE_A, { now: FIXED_NOW });
    expect(health.providerLatency).toMatchObject({
      avgMs: 0,
      p95Ms: 0,
      samples: 0,
      sumMs: 0,
      byResultClass: {},
    });
    expect(health.queues.outbox.pending).toBe(0);
    expect(health.evaluations.limits).toMatchObject({
      maxConcurrentRuns: 4,
      maxConcurrentTrials: 32,
      reservedInteractiveSlots: 0,
      paused: false,
    });
  });
});

describe("budgets", () => {
  it("resolves tenant quota limits, window days and kind sums with exhaustion", async () => {
    const { db, queries } = createFakeDb(
      withDefaults({
        "budget-quota": [{ max_spend_usd: "5", spend_window_days: 7 }],
        "budget-usage-by-kind": [
          { kind: "model", total: "2" },
          { kind: "execution", total: "1" },
          { kind: "external", total: "2.5" },
        ],
        "budget-usage-24h": [{ total: "3" }],
      }),
    );
    const budget = await resolveTenantBudget(db, { model: { workspaceBudgetUsd: 100 } }, "tenant-a");
    expect(budget).toMatchObject({
      limitUsd: 5,
      spendUsd: 5.5,
      remainingUsd: 0,
      remaining: 0,
      exhausted: true,
      utilization: 1.1,
      utilizationRatio: 1.1,
      windowDays: 7,
      spend24hUsd: 3,
      limitSource: "tenant_quota",
    });
    expect(budget.byKind).toEqual({ model: 2, execution: 1, external: 2.5 });
    const quotaQuery = queries.find((query) => query.marker === "budget-quota");
    expect(quotaQuery?.values).toEqual(["tenant-a"]);
    const usageQuery = queries.find((query) => query.marker === "budget-usage-by-kind");
    expect(usageQuery?.values[0]).toBe("tenant-a");
    expect(usageQuery?.values[2]).toBe(7);
    expect(usageQuery?.values[1]).toBeTypeOf("string");
  });

  it("falls back to config workspaceBudgetUsd, then to unlimited", async () => {
    const { db } = createFakeDb(
      withDefaults({
        "budget-quota": [{ max_spend_usd: null, spend_window_days: 30 }],
        "budget-usage-by-kind": [{ kind: "model", total: "4" }],
        "budget-usage-24h": [{ total: "1" }],
      }),
    );
    const configBudget = await resolveTenantBudget(
      db,
      { model: { workspaceBudgetUsd: 10 } },
      "tenant-a",
    );
    expect(configBudget).toMatchObject({
      limitUsd: 10,
      spendUsd: 4,
      remainingUsd: 6,
      exhausted: false,
      utilization: 0.4,
      windowDays: 30,
      limitSource: "config",
    });

    const unlimitedDb = createFakeDb(
      withDefaults({
        "budget-quota": [{ max_spend_usd: null, spend_window_days: null }],
        "budget-usage-by-kind": [{ kind: "model", total: "4" }],
        "budget-usage-24h": [{ total: 0 }],
      }),
    );
    const unlimited = await resolveTenantBudget(unlimitedDb.db, { model: {} }, "tenant-a");
    expect(unlimited).toMatchObject({
      limitUsd: null,
      remainingUsd: null,
      remaining: null,
      exhausted: false,
      utilization: null,
      utilizationRatio: null,
      windowDays: 30,
      limitSource: "none",
    });
  });

  it("treats zero-budget and additionalUsd checks as typed exhaustion errors", async () => {
    const { db } = createFakeDb(
      withDefaults({
        "budget-quota": [{ max_spend_usd: "5", spend_window_days: 30 }],
        "budget-usage-by-kind": [{ kind: "model", total: "4" }],
        "budget-usage-24h": [{ total: "1" }],
      }),
    );
    await expect(
      assertTenantBudgetAvailable(db, { model: { workspaceBudgetUsd: 100 } }, "tenant-a", {
        additionalUsd: 1,
        projectId: "project-a",
        environmentId: "env-a",
      }),
    ).rejects.toMatchObject({
      name: "BudgetExhaustedError",
      code: "BUDGET_EXHAUSTED",
      details: expect.objectContaining({
        tenantId: "tenant-a",
        projectId: "project-a",
        environmentId: "env-a",
        limitUsd: 5,
        spendUsd: 4,
        additionalUsd: 1,
      }),
    });

    await expect(
      assertTenantBudgetAvailable(db, undefined, "tenant-a", { additionalUsd: 0.5 }),
    ).resolves.toBeUndefined();

    let caught: unknown;
    try {
      await assertTenantBudgetAvailable(db, undefined, "tenant-a", { additionalUsd: 2 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BudgetExhaustedError);
    expect((caught as BudgetExhaustedError).code).toBe("BUDGET_EXHAUSTED");

    const unlimited = createFakeDb(
      withDefaults({
        "budget-quota": [],
        "budget-usage-by-kind": [{ kind: "model", total: "999" }],
        "budget-usage-24h": [{ total: "999" }],
      }),
    );
    await expect(
      assertTenantBudgetAvailable(unlimited.db, { model: {} }, "tenant-a", { additionalUsd: 10 }),
    ).resolves.toBeUndefined();

    const zeroBudget = createFakeDb(
      withDefaults({
        "budget-quota": [{ max_spend_usd: "0", spend_window_days: 30 }],
        "budget-usage-by-kind": [],
        "budget-usage-24h": [{ total: 0 }],
      }),
    );
    const zero = await resolveTenantBudget(zeroBudget.db, { model: {} }, "tenant-a");
    expect(zero.exhausted).toBe(true);
    expect(zero.limitUsd).toBe(0);
    expect(zero.utilization).toBe(1);
    await expect(
      assertTenantBudgetAvailable(zeroBudget.db, { model: {} }, "tenant-a"),
    ).rejects.toBeInstanceOf(BudgetExhaustedError);
  });

  it("exports workspaceSpendUsdInWindow with safe day bounds", async () => {
    const { db, queries } = createFakeDb(
      withDefaults({ "spend-window": [{ total: "7.25" }] }),
    );
    const spend = await workspaceSpendUsdInWindow(db, "tenant-a", 14, FIXED_NOW);
    expect(spend).toBe(7.25);
    expect(queries[0]?.values).toEqual(["tenant-a", FIXED_NOW.toISOString(), 14]);

    await workspaceSpendUsdInWindow(db, "tenant-a", 0, FIXED_NOW);
    expect(queries[1]?.values[2]).toBe(30);
    await workspaceSpendUsdInWindow(db, "tenant-a", Number.NaN, FIXED_NOW);
    expect(queries[2]?.values[2]).toBe(30);
  });
});

describe("worker heartbeats and capacity", () => {
  it("runs the heartbeat -> refresh -> stop lifecycle and excludes stopped/stale workers", async () => {
    const store = new Map<string, Row>();
    let clock = new Date();
    const { db, queries } = createFakeDb((text, values) => {
      const marker = markerOf(text);
      if (marker === "heartbeat-upsert") {
        const workerId = String(values[0]);
        const existing = store.get(workerId);
        const row: Row = {
          worker_id: workerId,
          worker_kind: values[1],
          mode: values[2],
          capacity: values[3],
          active: values[4],
          state: values[5],
          started_at: existing?.started_at ?? clock.toISOString(),
          heartbeat_at: clock.toISOString(),
        };
        store.set(workerId, row);
        return [row];
      }
      if (marker === "heartbeat-stop") {
        const workerId = String(values[0]);
        const existing = store.get(workerId);
        if (!existing) return [];
        const row = { ...existing, state: "stopped", active: 0 };
        store.set(workerId, row);
        return [row];
      }
      if (marker === "worker-heartbeats") {
        return [...store.values()].sort((a, b) =>
          String(b.heartbeat_at).localeCompare(String(a.heartbeat_at)),
        );
      }
      return [];
    });

    const first = await heartbeatWorker(db, {
      workerId: "worker-1",
      workerKind: "agent",
      mode: "queue",
      capacity: 4,
      active: 2,
    });
    expect(first).toMatchObject({
      workerId: "worker-1",
      workerKind: "agent",
      mode: "queue",
      capacity: 4,
      active: 2,
      state: "running",
      stale: false,
      live: true,
    });
    expect(queries[0]?.text).toContain("on conflict (worker_id) do update");

    let listed = await listWorkerHeartbeats(db, { now: clock });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.live).toBe(true);

    clock = new Date(clock.getTime() + 31_000);
    listed = await listWorkerHeartbeats(db, { now: clock });
    expect(listed[0]?.stale).toBe(true);
    expect(listed[0]?.live).toBe(false);
    expect(listed[0]?.ageSeconds).toBeGreaterThanOrEqual(WORKER_HEARTBEAT_TTL_SECONDS);

    // Heartbeat refreshes and returns to live.
    const refreshed = await heartbeatWorker(db, {
      workerId: "worker-1",
      workerKind: "agent",
      mode: "queue",
      capacity: 4,
      active: 3,
    });
    expect(refreshed.active).toBe(3);
    expect(refreshed.heartbeatAt).toBe(clock.toISOString());
    listed = await listWorkerHeartbeats(db, { now: clock });
    expect(listed[0]?.live).toBe(true);

    const stopped = await markWorkerStopped(db, "worker-1");
    expect(stopped).toMatchObject({ state: "stopped", active: 0, live: false });
    listed = await listWorkerHeartbeats(db, { now: clock });
    expect(listed[0]).toMatchObject({ state: "stopped", active: 0, live: false });
    expect(aggregateWorkerCapacity(listed, clock).liveWorkers).toBe(0);
    expect(aggregateWorkerCapacity(listed, clock).capacity).toBe(0);
    expect(await markWorkerStopped(db, "missing-worker")).toBeUndefined();

    // Defaults and invalid numeric coercion.
    store.clear();
    const defaults = await heartbeatWorker(db, {
      workerId: " worker-defaults ",
      workerKind: "workflow",
      capacity: -5,
      active: -2,
    });
    expect(defaults).toMatchObject({
      workerId: "worker-defaults",
      mode: "unknown",
      capacity: 0,
      active: 0,
      state: "running",
    });
    await expect(
      heartbeatWorker(db, { workerId: "  ", workerKind: "agent" }),
    ).rejects.toThrow(/workerId/);
  });

  it("aggregates capacity/active/saturation/stale per worker kind and mode", async () => {
    const rows: Row[] = [
      {
        worker_id: "a1",
        worker_kind: "agent",
        mode: "queue",
        capacity: 4,
        active: 2,
        state: "running",
        started_at: isoSecondsAgo(100),
        heartbeat_at: isoSecondsAgo(5),
      },
      {
        worker_id: "a2",
        worker_kind: "agent",
        mode: "queue",
        capacity: 6,
        active: 3,
        state: "running",
        started_at: isoSecondsAgo(100),
        heartbeat_at: isoSecondsAgo(10),
      },
      {
        worker_id: "a3",
        worker_kind: "agent",
        mode: "queue",
        capacity: 4,
        active: 4,
        state: "running",
        started_at: isoSecondsAgo(100),
        heartbeat_at: isoSecondsAgo(60),
      },
      {
        worker_id: "w1",
        worker_kind: "workflow",
        mode: "queue",
        capacity: 2,
        active: 1,
        state: "running",
        started_at: isoSecondsAgo(100),
        heartbeat_at: isoSecondsAgo(45),
      },
      {
        worker_id: "a4",
        worker_kind: "agent",
        mode: "inline",
        capacity: 8,
        active: 0,
        state: "stopped",
        started_at: isoSecondsAgo(100),
        heartbeat_at: isoSecondsAgo(1),
      },
    ];
    const { db } = createFakeDb(withDefaults({ "worker-heartbeats": rows }));
    const heartbeats = await listWorkerHeartbeats(db, { now: FIXED_NOW });
    expect(heartbeats.find((entry) => entry.workerId === "a1")?.stale).toBe(false);
    expect(heartbeats.find((entry) => entry.workerId === "a2")?.stale).toBe(false);
    expect(heartbeats.find((entry) => entry.workerId === "a3")?.stale).toBe(true);
    expect(heartbeats.find((entry) => entry.workerId === "w1")?.stale).toBe(true);
    expect(heartbeats.find((entry) => entry.workerId === "a4")).toMatchObject({
      stale: false,
      live: false,
      state: "stopped",
    });

    const summary = aggregateWorkerCapacity(heartbeats, FIXED_NOW);
    expect(summary).toMatchObject({
      ttlSeconds: 30,
      liveWorkers: 2,
      staleWorkers: 2,
      totalWorkers: 5,
      capacity: 10,
      active: 5,
      saturation: 0.5,
    });
    const queueGroup = summary.groups.find(
      (group) => group.kind === "agent" && group.mode === "queue",
    );
    expect(queueGroup).toMatchObject({
      workers: 3,
      liveWorkers: 2,
      staleWorkers: 1,
      capacity: 10,
      active: 5,
      saturation: 0.5,
    });
    const workflowGroup = summary.groups.find((group) => group.kind === "workflow");
    expect(workflowGroup).toMatchObject({
      liveWorkers: 0,
      staleWorkers: 1,
      capacity: 0,
      active: 0,
      saturation: 0,
    });
    expect(summary.byKind).toBe(summary.groups);
  });
});

describe("metric samples", () => {
  it("records samples with closed label sets and safe numeric coercion", async () => {
    const { db, queries } = createFakeDb(
      mapHandler({
        "record-metric-sample": (values) => [
          {
            id: "55",
            tenant_id: values[0],
            operation: values[1],
            mode: values[2],
            result_class: values[3],
            duration_ms: values[4],
            value: values[5],
            created_at: FIXED_NOW,
          },
        ],
      }),
    );
    const stored = await recordOperationMetricSample(db, {
      tenantId: "tenant-a",
      operation: 'provider.chat"; DROP TABLE x',
      mode: "Weird Mode!",
      resultClass: "failed",
      durationMs: Number("12.345"),
      value: Number.NaN,
    });
    expect(queries[0]?.text).toContain("insert into operation_metric_samples");
    expect(queries[0]?.values).toEqual([
      "tenant-a",
      "provider.generate",
      "other",
      "error",
      12.345,
      null,
    ]);
    expect(stored).toMatchObject({
      id: "55",
      tenantId: "tenant-a",
      operation: "provider.generate",
      mode: "other",
      resultClass: "error",
      durationMs: 12.345,
      value: null,
      createdAt: FIXED_NOW.toISOString(),
    });

    await recordOperationMetricSample(db, {
      tenantId: "tenant-a",
      operation: "provider.generate",
      mode: "queue",
      resultClass: "rate_limited",
      durationMs: -10,
      value: 2.5,
    });
    expect(queries[1]?.values).toEqual([
      "tenant-a",
      "provider.generate",
      "queue",
      "rate_limited",
      null,
      2.5,
    ]);

    await recordOperationMetricSample(db, {
      tenantId: "tenant-a",
      operation: "custom.operation",
    });
    expect(queries[2]?.values).toEqual(["tenant-a", "other", "unknown", "ok", null, null]);

    await expect(
      recordOperationMetricSample(db, { tenantId: " ", operation: "provider.generate" }),
    ).rejects.toThrow(/tenantId/);
  });
});

function parsePrometheus(output: string): {
  lines: Array<{ name: string; labels: Record<string, string>; value: string; raw: string }>;
  labelKeys: string[];
} {
  const lines: Array<{ name: string; labels: Record<string, string>; value: string; raw: string }> = [];
  const labelKeys = new Set<string>();
  for (const raw of output.split("\n").filter((line) => line.length > 0)) {
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)\{([^}]*)\} ([^\s]+)$/.exec(raw);
    if (!match) throw new Error(`invalid prometheus line: ${raw}`);
    const labels: Record<string, string> = {};
    const labelRegex = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"/g;
    let labelMatch: RegExpExecArray | null;
    let consumed = "";
    while ((labelMatch = labelRegex.exec(match[2]!)) !== null) {
      const key = labelMatch[1]!;
      const value = labelMatch[2]!.replace(/\\(["\\n])/g, (_all, escaped: string) =>
        escaped === "n" ? "\n" : escaped,
      );
      labels[key] = value;
      labelKeys.add(key);
      consumed += labelMatch[0] + ",";
    }
    expect(consumed.length).toBeGreaterThan(0);
    lines.push({ name: match[1]!, labels, value: match[3]!, raw });
  }
  return { lines, labelKeys: [...labelKeys] };
}

function metricValue(
  parsed: ReturnType<typeof parsePrometheus>,
  name: string,
  exactLabels: Record<string, string>,
): number | undefined {
  const line = parsed.lines.find((entry) => {
    if (entry.name !== name) return false;
    const keys = Object.keys(entry.labels);
    const expectedKeys = Object.keys(exactLabels);
    if (keys.length !== expectedKeys.length) return false;
    return expectedKeys.every((key) => entry.labels[key] === exactLabels[key]);
  });
  return line ? Number(line.value) : undefined;
}

describe("tenant Prometheus rendering", () => {
  it("emits tenant-labelled bounded metrics with values, escaping and no raw IDs/prompts", async () => {
    const { db } = createFakeDb(withDefaults(healthRows()));
    const health = await getOperationsHealth(db, SCOPE_A, { now: FIXED_NOW });
    const output = renderTenantPrometheusMetrics(health, {
      processCounters: {
        kasitek_http_requests_total: 7,
        "kasitek_bad name{tenant=\"evil\"}": 99,
        "https://secret.example/hook": 5,
        kasitek_http_errors_total: Number.NaN,
      },
    });

    expect(output.endsWith("\n")).toBe(true);
    const parsed = parsePrometheus(output);
    const allowed = new Set(["tenant", "operation", "mode", "result_class", "status", "kind"]);
    for (const key of parsed.labelKeys) expect(allowed.has(key), key).toBe(true);
    for (const line of parsed.lines) {
      expect(line.labels.tenant, line.raw).toBe("tenant-a");
      expect(line.raw).not.toContain("evil");
      expect(line.raw).not.toContain("https://");
      expect(line.raw).not.toContain("secret.example");
    }
    expect(Number.isFinite(Number(parsed.lines[0]?.value))).toBe(true);

    const tenant = { tenant: "tenant-a" };
    expect(metricValue(parsed, "kasitek_runs_total", { ...tenant, status: "completed" })).toBe(4);
    expect(metricValue(parsed, "kasitek_queue_depth", tenant)).toBe(3);
    expect(metricValue(parsed, "kasitek_queue_oldest_pending_seconds", tenant)).toBe(42.5);
    expect(metricValue(parsed, "kasitek_dead_jobs", tenant)).toBe(2);
    expect(metricValue(parsed, "kasitek_expired_leases", tenant)).toBe(4);
    expect(metricValue(parsed, "kasitek_lease_failures_total", tenant)).toBe(2);
    expect(metricValue(parsed, "kasitek_pending_approvals", tenant)).toBe(1);
    expect(metricValue(parsed, "kasitek_workflow_pending_approvals", tenant)).toBe(2);
    expect(metricValue(parsed, "kasitek_pending_interactions", tenant)).toBe(3);

    expect(metricValue(parsed, "kasitek_human_wait_pending", tenant)).toBe(6);
    expect(metricValue(parsed, "kasitek_human_wait_pending", { ...tenant, kind: "approval" })).toBe(3);
    expect(metricValue(parsed, "kasitek_human_wait_oldest_seconds", tenant)).toBe(120);
    expect(
      metricValue(parsed, "kasitek_human_wait_pending", { ...tenant, kind: "timer" }),
    ).toBeUndefined();

    expect(metricValue(parsed, "kasitek_tool_effects", { ...tenant, status: "unknown" })).toBe(1);
    expect(metricValue(parsed, "kasitek_tool_effects_unresolved", tenant)).toBe(2);
    expect(metricValue(parsed, "kasitek_tool_effects_stale", tenant)).toBe(1);

    expect(metricValue(parsed, "kasitek_provider_latency_ms_sum", tenant)).toBe(300);
    expect(metricValue(parsed, "kasitek_provider_latency_ms_count", tenant)).toBe(3);
    expect(
      metricValue(parsed, "kasitek_provider_latency_ms_sum", {
        ...tenant,
        result_class: "ok",
      }),
    ).toBe(150);
    expect(
      metricValue(parsed, "kasitek_provider_latency_ms_count", {
        ...tenant,
        result_class: "error",
      }),
    ).toBe(1);

    expect(metricValue(parsed, "kasitek_worker_capacity", tenant)).toBe(4);
    expect(metricValue(parsed, "kasitek_worker_active_leases", tenant)).toBe(2);
    expect(metricValue(parsed, "kasitek_worker_saturation_ratio", tenant)).toBe(0.5);
    expect(metricValue(parsed, "kasitek_worker_workers_stale", tenant)).toBe(2);
    expect(metricValue(parsed, "kasitek_workers_stale", tenant)).toBe(2);
    expect(
      metricValue(parsed, "kasitek_worker_capacity", {
        ...tenant,
        kind: "agent",
        mode: "queue",
      }),
    ).toBe(4);

    expect(metricValue(parsed, "kasitek_usage_cost_usd_24h", tenant)).toBe(1.25);
    expect(metricValue(parsed, "kasitek_budget_limit_usd", tenant)).toBe(10);
    expect(metricValue(parsed, "kasitek_budget_utilization_ratio", tenant)).toBe(0.55);
    expect(metricValue(parsed, "kasitek_budget_exhausted", tenant)).toBe(0);
    expect(metricValue(parsed, "kasitek_cancellation_rate_24h", tenant)).toBe(0.25);
    expect(metricValue(parsed, "kasitek_cancellations_24h", tenant)).toBe(2);

    expect(metricValue(parsed, "kasitek_workflow_queue_depth", tenant)).toBe(2);
    expect(metricValue(parsed, "kasitek_workflow_queue_oldest_pending_seconds", tenant)).toBe(15);
    expect(metricValue(parsed, "kasitek_workflow_waiting_runs", tenant)).toBe(1);
    expect(metricValue(parsed, "kasitek_workflow_outbox_pending", tenant)).toBe(1);
    expect(metricValue(parsed, "kasitek_workflow_wait_responses_pending", tenant)).toBe(2);

    expect(metricValue(parsed, "kasitek_evaluation_stale_leases", tenant)).toBe(1);
    expect(metricValue(parsed, "kasitek_evaluation_cleanup_failed", tenant)).toBe(1);
    expect(metricValue(parsed, "kasitek_evaluation_active_reservations_usd", tenant)).toBe(12.5);
    expect(metricValue(parsed, "kasitek_knowledge_jobs_pending", tenant)).toBe(3);
    expect(metricValue(parsed, "kasitek_knowledge_jobs_queued", tenant)).toBe(2);
    expect(metricValue(parsed, "kasitek_knowledge_jobs_dead", tenant)).toBe(1);
    expect(metricValue(parsed, "kasitek_knowledge_documents_failed", tenant)).toBe(2);
    expect(metricValue(parsed, "kasitek_webhook_deliveries_dead", tenant)).toBe(1);

    expect(metricValue(parsed, "kasitek_http_requests_total", tenant)).toBe(7);
    expect(metricValue(parsed, "kasitek_http_errors_total", tenant)).toBe(0);

    // Escaping of tenant label values and defensive bounded labels.
    const malicious: OperationsMetricsSnapshot = {
      ...health,
      tenantId: 'tenant"a\\b\n',
      queues: {
        ...health.queues,
        agentRuns: {
          ...health.queues.agentRuns,
          byStatus: { 'completed"}\nkasitek_evil 1': 1 },
        },
      },
      humanWait: {
        ...health.humanWait,
        byKind: { 'input"}\nkasitek_evil 1': 1 },
        oldestByKind: {},
      },
      workers: {
        ...health.workers,
        groups: [
          {
            kind: 'agent"}\nkasitek_evil 1',
            mode: 'queue\nkasitek_evil 2',
            workers: 1,
            liveWorkers: 1,
            staleWorkers: 0,
            capacity: 1,
            active: 1,
            saturation: 1,
            saturationRatio: 1,
          },
        ],
      },
    };
    const escaped = renderTenantPrometheusMetrics(malicious);
    expect(escaped).toContain('tenant="tenant\\"a\\\\b\\n"');
    expect(escaped).not.toContain("kasitek_evil");
    const escapedParsed = parsePrometheus(escaped);
    for (const line of escapedParsed.lines) {
      expect(line.labels.tenant, line.raw).toBe('tenant"a\\b\n');
      expect(allowed.has(Object.keys(line.labels)[0] ?? "")).toBe(true);
      for (const key of Object.keys(line.labels)) expect(allowed.has(key)).toBe(true);
    }
  });

  it("emits zero provider latency fallbacks and boolean budget exhaustion", async () => {
    const { db } = createFakeDb(withDefaults(healthRows()));
    const health = await getOperationsHealth(db, SCOPE_A, { now: FIXED_NOW });
    const zero: OperationsMetricsSnapshot = {
      ...health,
      providerLatency: {
        avgMs: 0,
        p95Ms: 0,
        samples: 0,
        sampleCount: 0,
        sumMs: 0,
        byResultClass: {},
      },
      budget: { ...health.budget, exhausted: true },
      workers: { ...health.workers, groups: [], capacity: 0, active: 0 },
    };
    const parsed = parsePrometheus(renderTenantPrometheusMetrics(zero));
    const tenant = { tenant: "tenant-a" };
    expect(metricValue(parsed, "kasitek_provider_latency_ms_sum", tenant)).toBe(0);
    expect(metricValue(parsed, "kasitek_provider_latency_ms_count", tenant)).toBe(0);
    expect(metricValue(parsed, "kasitek_budget_exhausted", tenant)).toBe(1);
  });
});

function incidentRows(): Record<string, Row[]> {
  return {
    "incidents-dead-outbox": [
      {
        id: "100",
        run_id: "run-dead",
        status: "dead",
        session_id: "sess-1",
        request_id: "req-run",
        age_seconds: 300,
        prompt: "SECRET_PROMPT",
        output: "SECRET_OUTPUT",
        url: "https://secret.example",
      },
    ],
    "incidents-dead-workflow-outbox": [
      {
        id: "wo-1",
        run_id: "wrun-dead",
        status: "dead",
        request_id: "req-wf",
        orchestration_mode: "queue",
        age_seconds: 200,
        payload: "SECRET_PAYLOAD",
      },
    ],
    "incidents-dead-knowledge-jobs": [
      { id: "kj-1", status: "dead", kb_id: "kb-1", age_seconds: 100 },
    ],
    "incidents-expired-outbox": [
      {
        id: "101",
        run_id: "run-exp",
        status: "running",
        lease_owner: "worker-1",
        session_id: "sess-2",
        request_id: "req-exp",
        age_seconds: 120,
      },
    ],
    "incidents-expired-knowledge": [
      { id: "kj-2", status: "running", lease_owner: "kw-1", kb_id: "kb-1", age_seconds: 90 },
    ],
    "incidents-stalled-workflows": [
      {
        id: "wrun-stall",
        status: "waiting",
        current_step: "approve",
        request_id: "req-stall",
        worker_lease_owner: "wf-worker",
        orchestration_mode: "inline",
        lease_age_seconds: 0,
        wait_age_seconds: 400,
        closed_wait_age_seconds: 0,
        outbox_age_seconds: 0,
        updated_age_seconds: 50,
        prompt: "SECRET_PROMPT",
      },
    ],
    "incidents-tool-effects": [
      {
        scope: "refund",
        key: "run-tool:call-1",
        status: "unknown",
        lease_owner: "tool-worker",
        reconciliation_state: "required",
        run_id: "run-tool",
        session_id: "sess-tool",
        run_request_id: "req-tool",
        workflow_run_id: null,
        workflow_request_id: null,
        age_seconds: 500,
        input: "SECRET_INPUT",
        output: "SECRET_TOOL_OUTPUT",
      },
    ],
    "incidents-pending-waits": [
      {
        id: "wait-1",
        run_id: "wrun-wait",
        kind: "input",
        step_id: "collect",
        status: "pending",
        request_id: "req-wait",
        orchestration_mode: "inline",
        age_seconds: 700,
        prompt: "SECRET_PROMPT",
      },
    ],
    "incidents-pending-interactions": [
      {
        id: "int-1",
        kind: "selection",
        status: "pending",
        run_id: "run-int",
        session_id: "sess-int",
        age_seconds: 150,
        prompt: "SECRET_PROMPT",
      },
    ],
    "incidents-approval-requests": [
      {
        id: "approval-1",
        run_id: "run-app",
        request_id: "tool-req-1",
        status: "pending",
        session_id: "sess-app",
        age_seconds: 600,
        arguments: { secret: "SECRET_ARGS" },
      },
    ],
    "incidents-workflow-approvals": [
      {
        id: "wfa-1",
        run_id: "wrun-app",
        step_id: "deploy",
        status: "pending",
        wait_id: null,
        request_id: "req-wfapp",
        orchestration_mode: "queue",
        age_seconds: 450,
      },
    ],
    "incidents-approval-dispatch": [
      {
        id: "55",
        run_id: "run-dispatch",
        request_id: "tool-req-2",
        status: "failed",
        session_id: "sess-dispatch",
        age_seconds: 350,
        last_error: "SECRET_ERROR",
      },
    ],
    "incidents-evaluation-cleanup": [
      {
        id: "eval-clean",
        status: "completed",
        mode: "sandbox",
        request_id: "req-eval",
        cleanup_status: "failed",
        age_seconds: 250,
        candidate: { prompt: "SECRET_PROMPT" },
      },
    ],
    "incidents-evaluation-stale-lease": [
      {
        id: "eval-lease",
        status: "running",
        mode: "mock",
        request_id: "req-eval2",
        lease_owner: "eval-worker",
        lease_expires_at: isoSecondsAgo(80),
        age_seconds: 80,
      },
    ],
    "incidents-webhook-dead": [
      {
        id: "wh-1",
        endpoint_id: "ep-1",
        status: "dead",
        attempts: 3,
        age_seconds: 220,
        url: "https://secret.example",
        payload: "SECRET_PAYLOAD",
      },
    ],
    "incidents-knowledge-webhook-dead": [
      { id: "99", webhook_id: "kwh-1", status: "dead", age_seconds: 70 },
    ],
    "budget-quota": [],
    "budget-usage-by-kind": [],
    "budget-usage-24h": [{ total: 0 }],
  };
}

const INCIDENT_MARKERS = new Set([
  "incidents-dead-outbox",
  "incidents-dead-workflow-outbox",
  "incidents-dead-knowledge-jobs",
  "incidents-expired-outbox",
  "incidents-expired-knowledge",
  "incidents-stalled-workflows",
  "incidents-tool-effects",
  "incidents-pending-waits",
  "incidents-pending-interactions",
  "incidents-approval-requests",
  "incidents-workflow-approvals",
  "incidents-approval-dispatch",
  "incidents-evaluation-cleanup",
  "incidents-evaluation-stale-lease",
  "incidents-webhook-dead",
  "incidents-knowledge-webhook-dead",
]);

describe("operational incidents", () => {
  it("lists structured scoped incidents without prompts/outputs and supports filters", async () => {
    const { db, queries } = createFakeDb(withDefaults(incidentRows()));
    const incidents = await listOperationalIncidents(db, SCOPE_A, {}, { now: FIXED_NOW });

    expect(incidents).toHaveLength(16);
    const types = incidents.map((incident) => incident.type);
    expect(types.filter((type) => type === "dead_job")).toHaveLength(3);
    expect(types.filter((type) => type === "expired_lease")).toHaveLength(2);
    expect(types.filter((type) => type === "stalled_workflow")).toHaveLength(1);
    expect(types.filter((type) => type === "unresolved_tool_effect")).toHaveLength(1);
    expect(types.filter((type) => type === "pending_human_wait")).toHaveLength(2);
    expect(types.filter((type) => type === "approval_stuck")).toHaveLength(3);
    expect(types.filter((type) => type === "evaluation_cleanup_failed")).toHaveLength(1);
    expect(types.filter((type) => type === "evaluation_stale_lease")).toHaveLength(1);
    expect(types.filter((type) => type === "webhook_dead")).toHaveLength(2);

    // Sorted oldest first.
    for (let index = 1; index < incidents.length; index += 1) {
      expect(incidents[index - 1]!.ageSeconds).toBeGreaterThanOrEqual(
        incidents[index]!.ageSeconds,
      );
    }

    const dead = incidents.find(
      (incident) => incident.type === "dead_job" && incident.resource.id === "100",
    );
    expect(dead).toMatchObject({
      operation: "agent",
      mode: "queue",
      status: "dead",
      ageSeconds: 300,
      resource: { kind: "outbox_job", id: "100" },
      correlation: { runId: "run-dead", sessionId: "sess-1", requestId: "req-run" },
      links: { timelineId: "run-dead" },
    });
    expect(dead?.links.filteredView).toContain("operation=agent");
    expect(dead?.links.filteredView).toContain("incidentType=dead_job");

    const stalled = incidents.find((incident) => incident.type === "stalled_workflow");
    expect(stalled).toMatchObject({
      operation: "workflow",
      mode: "inline",
      status: "waiting",
      ageSeconds: 400,
      resource: { kind: "workflow_run", id: "wrun-stall" },
      correlation: {
        workflowRunId: "wrun-stall",
        requestId: "req-stall",
        stepId: "approve",
        workerLeaseOwner: "wf-worker",
      },
      links: { timelineId: "wrun-stall" },
    });

    const effect = incidents.find((incident) => incident.type === "unresolved_tool_effect");
    expect(effect).toMatchObject({
      operation: "tool_effect",
      status: "unknown",
      resource: { kind: "tool_effect", id: "refund/run-tool:call-1" },
      correlation: {
        runId: "run-tool",
        sessionId: "sess-tool",
        requestId: "req-tool",
        effectScope: "refund",
        effectKey: "run-tool:call-1",
        workerLeaseOwner: "tool-worker",
      },
      links: { timelineId: "run-tool" },
    });

    const workflowApproval = incidents.find(
      (incident) => incident.resource.kind === "workflow_action_approval",
    );
    expect(workflowApproval).toMatchObject({
      type: "approval_stuck",
      operation: "workflow",
      mode: "queue",
      correlation: {
        workflowRunId: "wrun-app",
        requestId: "req-wfapp",
        stepId: "deploy",
        approvalId: "wfa-1",
      },
      links: { timelineId: "wrun-app" },
    });

    const serialized = JSON.stringify(incidents);
    for (const secret of [
      "SECRET_PROMPT",
      "SECRET_OUTPUT",
      "SECRET_PAYLOAD",
      "SECRET_INPUT",
      "SECRET_TOOL_OUTPUT",
      "SECRET_ARGS",
      "SECRET_ERROR",
      "https://secret.example",
    ]) {
      expect(serialized).not.toContain(secret);
    }

    // Scope + tenant + now were passed to every scoped incident query.
    for (const query of queries) {
      if (!INCIDENT_MARKERS.has(query.marker)) continue;
      expect(query.values[0], query.marker).toBe("tenant-a");
      expect(query.values[1], query.marker).toBe("project-a");
      expect(query.values[2], query.marker).toBe("env-a");
      expect(query.values[3], query.marker).toBe(false);
      expect(query.values[4], query.marker).toBe(FIXED_NOW.toISOString());
      expect(query.text, query.marker).toContain("project_id = $2");
      expect(query.text, query.marker).toContain("environment_id = $3");
      expect(query.text, query.marker).not.toMatch(/\bprompt\b|\bpayload\b|\binput\b|\boutput\b/);
    }
    const stalledQuery = queries.find((query) => query.marker === "incidents-stalled-workflows");
    expect(stalledQuery?.text).toContain("wr.worker_lease_expires_at <= $5::timestamptz");
    expect(stalledQuery?.text).toContain("cw.timeout_at <= $5::timestamptz");
    expect(stalledQuery?.text).toContain("from workflow_outbox o");
    const waitQuery = queries.find((query) => query.marker === "incidents-pending-waits");
    expect(waitQuery?.text).toContain("w.kind <> 'timer'");
    const toolEffectQuery = queries.find((query) => query.marker === "incidents-tool-effects");
    expect(toolEffectQuery?.text).toContain("split_part(te.key, ':', 1)");
    expect(toolEffectQuery?.text).toContain("and (r.id is not null or wr.id is not null)");

    // Filters and aliases.
    const workflowOnly = await listOperationalIncidents(
      db,
      SCOPE_A,
      { operation: "workflow" },
      { now: FIXED_NOW },
    );
    expect(workflowOnly.length).toBeGreaterThan(0);
    expect(workflowOnly.every((incident) => incident.operation === "workflow")).toBe(true);

    const approvalAlias = await listOperationalIncidents(
      db,
      SCOPE_A,
      { incidentType: "stuck_approval" },
      { now: FIXED_NOW },
    );
    expect(approvalAlias).toHaveLength(3);
    expect(approvalAlias.every((incident) => incident.type === "approval_stuck")).toBe(true);

    const agentDead = await listOperationalIncidents(
      db,
      SCOPE_A,
      { operation: "outbox_jobs", incidentType: "dead" },
      { now: FIXED_NOW },
    );
    expect(agentDead).toHaveLength(1);
    expect(agentDead[0]?.resource.id).toBe("100");

    const oldOnly = await listOperationalIncidents(
      db,
      SCOPE_A,
      { minAgeSeconds: 300 },
      { now: FIXED_NOW },
    );
    expect(oldOnly.every((incident) => incident.ageSeconds >= 300)).toBe(true);
    expect(oldOnly.some((incident) => incident.resource.id === "100")).toBe(true);

    const limited = await listOperationalIncidents(
      db,
      SCOPE_A,
      { limit: 2 },
      { now: FIXED_NOW },
    );
    expect(limited).toHaveLength(2);
    expect(limited[0]?.ageSeconds).toBe(700);
    expect(limited[1]?.ageSeconds).toBe(600);
  });

  it("adds budget-exhausted incidents from tenant quota usage and config fallback", async () => {
    const rows = incidentRows();
    rows["budget-quota"] = [{ max_spend_usd: "5", spend_window_days: 30 }];
    rows["budget-usage-by-kind"] = [{ kind: "model", total: "6" }];
    rows["budget-usage-24h"] = [{ total: "2" }];
    const { db } = createFakeDb(withDefaults(rows));
    const incidents = await listOperationalIncidents(
      db,
      SCOPE_A,
      { incidentType: "budget_exhausted" },
      { now: FIXED_NOW },
    );
    expect(incidents).toEqual([
      expect.objectContaining({
        type: "budget_exhausted",
        operation: "budget",
        status: "exhausted",
        resource: { kind: "tenant_budget", id: "tenant-a" },
      }),
    ]);

    const configRows = incidentRows();
    const configDb = createFakeDb(withDefaults(configRows));
    const configured = await listOperationalIncidents(
      configDb.db,
      SCOPE_A,
      { incidentType: "budget_exhausted" },
      { now: FIXED_NOW, config: { model: { workspaceBudgetUsd: 1 } } },
    );
    expect(configured.some((incident) => incident.type === "budget_exhausted")).toBe(false);

    const usageOnlyRows = incidentRows();
    usageOnlyRows["budget-usage-by-kind"] = [{ kind: "model", total: "2" }];
    const usageOnlyDb = createFakeDb(withDefaults(usageOnlyRows));
    const configuredExhausted = await listOperationalIncidents(
      usageOnlyDb.db,
      SCOPE_A,
      { incidentType: "budget_exhausted" },
      { now: FIXED_NOW, config: { model: { workspaceBudgetUsd: 1 } } },
    );
    expect(configuredExhausted).toHaveLength(1);
    expect(configuredExhausted[0]?.type).toBe("budget_exhausted");
  });

  it("keeps incident queries isolated to the caller's tenant and scope", async () => {
    const scopedRows = incidentRows();
    const { db, queries } = createFakeDb((text, values) => {
      const marker = markerOf(text);
      const matchesScope =
        values[0] === "tenant-a" &&
        values[1] === "project-a" &&
        values[2] === "env-a" &&
        values[3] === false;
      if (marker === "budget-quota") return [];
      if (marker === "budget-usage-by-kind") return [];
      if (marker === "budget-usage-24h") return [{ total: 0 }];
      if (!matchesScope) return [];
      return scopedRows[marker] ?? [];
    });

    const scopeB: OperationsScope = {
      tenantId: "tenant-b",
      projectId: "project-b",
      environmentId: "env-b",
      legacyDefault: false,
    };
    const incidentsB = await listOperationalIncidents(db, scopeB, {}, { now: FIXED_NOW });
    expect(incidentsB).toEqual([]);
    for (const query of queries) {
      if (!INCIDENT_MARKERS.has(query.marker)) continue;
      expect(query.values.slice(0, 4)).toEqual(["tenant-b", "project-b", "env-b", false]);
    }

    const incidentsA = await listOperationalIncidents(db, SCOPE_A, {}, { now: FIXED_NOW });
    expect(incidentsA).toHaveLength(16);
  });
});

function lookupHandlerValuesMatchScope(values: unknown[]): boolean {
  return (
    values[0] === "tenant-a" &&
    values[1] === "project-a" &&
    values[2] === "env-a" &&
    values[3] === false
  );
}

function lookupRows(): Record<string, Row[]> {
  return {
    "lookup-runs": [
      {
        id: "run-1",
        session_id: "sess-1",
        status: "completed",
        request_id: "req-run-1",
        created_at: FIXED_NOW,
      },
    ],
    "lookup-workflow-runs": [
      {
        id: "wrun-1",
        status: "waiting",
        request_id: "req-wrun-1",
        current_step: "step-1",
        orchestration_mode: "inline",
        created_at: FIXED_NOW,
      },
    ],
    "lookup-workflow-waits": [
      {
        id: "wait-1",
        run_id: "wrun-1",
        step_id: "step-1",
        op_key: "op-1",
        kind: "input",
        status: "pending",
        request_id: "req-wrun-1",
        orchestration_mode: "inline",
      },
    ],
    "lookup-workflow-approvals": [
      {
        id: "wfa-1",
        run_id: "wrun-1",
        step_id: "deploy",
        status: "pending",
        request_id: "req-wrun-1",
        orchestration_mode: "inline",
      },
    ],
    "lookup-approval-requests": [
      {
        id: "approval-1",
        run_id: "run-1",
        request_id: "tool-request-1",
        status: "pending",
        session_id: "sess-1",
      },
    ],
    "lookup-outbox-job": [
      {
        id: "42",
        run_id: "run-1",
        status: "dead",
        lease_owner: "worker-1",
        session_id: "sess-1",
        request_id: "req-run-1",
      },
    ],
    "lookup-workflow-outbox": [
      {
        id: "wo-1",
        run_id: "wrun-1",
        status: "pending",
        request_id: "req-wrun-1",
        orchestration_mode: "inline",
      },
    ],
    "lookup-evaluation-runs": [
      {
        id: "eval-1",
        status: "running",
        mode: "mock",
        request_id: "req-eval-1",
        cleanup_status: "pending",
        lease_owner: "eval-worker",
        lease_expires_at: "2026-12-16T11:00:00.000Z",
      },
    ],
    "lookup-tool-effects": [
      {
        scope: "refund",
        key: "run-1:call-1",
        provider_key: "provider-key-1",
        status: "unknown",
        reconciliation_state: "required",
        updated_at: FIXED_NOW,
        run_id: "run-1",
        session_id: "sess-1",
        run_request_id: "req-run-1",
        workflow_run_id: null,
        workflow_request_id: null,
      },
    ],
  };
}

function lookupResolver(text: string, values: unknown[]): Row[] {
  if (!values || !lookupHandlerValuesMatchScope(values)) return [];
  const marker = markerOf(text);
  const query = String(values[4] ?? "");
  const rows = lookupRows()[marker] ?? [];
  if (marker === "lookup-runs") {
    return ["run-1", "req-run-1", "sess-1"].includes(query) ? rows : [];
  }
  if (marker === "lookup-workflow-runs") {
    return ["wrun-1", "req-wrun-1", "step-1"].includes(query) ? rows : [];
  }
  if (marker === "lookup-workflow-waits") {
    return ["wait-1", "step-1", "op-1"].includes(query) ? rows : [];
  }
  if (marker === "lookup-workflow-approvals") {
    return query === "wfa-1" ? rows : [];
  }
  if (marker === "lookup-approval-requests") {
    return ["approval-1", "tool-request-1"].includes(query) ? rows : [];
  }
  if (marker === "lookup-outbox-job") {
    return query === "42" ? rows : [];
  }
  if (marker === "lookup-workflow-outbox") {
    return query === "wo-1" ? rows : [];
  }
  if (marker === "lookup-evaluation-runs") {
    return ["eval-1", "req-eval-1"].includes(query) ? rows : [];
  }
  if (marker === "lookup-tool-effects") {
    return [
      "run-1",
      "run-1:call-1",
      "provider-key-1",
      "refund",
      "refund/run-1:call-1",
    ].includes(query)
      ? rows
      : [];
  }
  return [];
}

const LOOKUP_MARKERS = new Set([
  "lookup-runs",
  "lookup-workflow-runs",
  "lookup-workflow-waits",
  "lookup-workflow-approvals",
  "lookup-approval-requests",
  "lookup-outbox-job",
  "lookup-workflow-outbox",
  "lookup-evaluation-runs",
  "lookup-tool-effects",
]);

describe("operational incident lookup", () => {
  it("resolves runs, workflows, waits, approvals, outboxes, evaluations and scoped tool effects", async () => {
    const { db, queries } = createFakeDb((text, values) => lookupResolver(text, values));

    const byRun = await lookupOperationalIncident(db, SCOPE_A, "run-1");
    expect(byRun.query).toBe("run-1");
    expect(byRun.resolved).toBe("run-1");
    const agentMatch = byRun.matches.find((match) => match.type === "agent_run");
    expect(agentMatch).toMatchObject({
      id: "run-1",
      operation: "agent",
      timelineId: "run-1",
      status: "completed",
      correlation: { runId: "run-1", sessionId: "sess-1", requestId: "req-run-1" },
      links: { timelineId: "run-1" },
    });
    expect(agentMatch?.links.filteredView).toContain("operation=agent");
    const effectMatch = byRun.matches.find((match) => match.type === "tool_effect");
    expect(effectMatch).toMatchObject({
      id: "refund/run-1:call-1",
      operation: "tool_effect",
      timelineId: "run-1",
      correlation: {
        runId: "run-1",
        sessionId: "sess-1",
        requestId: "req-run-1",
        effectScope: "refund",
        effectKey: "run-1:call-1",
      },
      links: { timelineId: "run-1" },
    });
    expect(effectMatch?.links.filteredView).toContain("incidentType=unresolved_tool_effect");

    for (const query of ["req-run-1", "sess-1"]) {
      const result = await lookupOperationalIncident(db, SCOPE_A, query);
      expect(result.matches.some((match) => match.type === "agent_run")).toBe(true);
    }

    const workflow = await lookupOperationalIncident(db, SCOPE_A, "wrun-1");
    expect(workflow.matches.find((match) => match.type === "workflow_run")).toMatchObject({
      id: "wrun-1",
      timelineId: "wrun-1",
      correlation: {
        workflowRunId: "wrun-1",
        requestId: "req-wrun-1",
        stepId: "step-1",
      },
    });
    expect(workflow.matches.some((match) => match.type === "workflow_wait")).toBe(false);

    const byStep = await lookupOperationalIncident(db, SCOPE_A, "step-1");
    expect(byStep.matches.map((match) => match.type)).toEqual([
      "workflow_run",
      "workflow_wait",
    ]);
    const waitMatch = byStep.matches.find((match) => match.type === "workflow_wait");
    expect(waitMatch).toMatchObject({
      id: "wait-1",
      timelineId: "wrun-1",
      correlation: {
        workflowRunId: "wrun-1",
        requestId: "req-wrun-1",
        stepId: "step-1",
      },
      links: {
        timelineId: "wrun-1",
        filteredView: expect.stringContaining("pending_human_wait"),
      },
    });

    const wait = await lookupOperationalIncident(db, SCOPE_A, "op-1");
    expect(wait.matches.find((match) => match.type === "workflow_wait")?.id).toBe("wait-1");

    const workflowApproval = await lookupOperationalIncident(db, SCOPE_A, "wfa-1");
    expect(
      workflowApproval.matches.find((match) => match.type === "workflow_action_approval"),
    ).toMatchObject({
      id: "wfa-1",
      timelineId: "wrun-1",
      correlation: {
        workflowRunId: "wrun-1",
        requestId: "req-wrun-1",
        stepId: "deploy",
        approvalId: "wfa-1",
      },
      links: { timelineId: "wrun-1" },
    });

    for (const query of ["approval-1", "tool-request-1"]) {
      const result = await lookupOperationalIncident(db, SCOPE_A, query);
      expect(result.matches.find((match) => match.type === "approval_request")).toMatchObject({
        id: "approval-1",
        timelineId: "run-1",
        correlation: {
          runId: "run-1",
          sessionId: "sess-1",
          requestId: "tool-request-1",
          approvalId: "approval-1",
        },
        links: { timelineId: "run-1" },
      });
    }

    const outbox = await lookupOperationalIncident(db, SCOPE_A, "42");
    expect(outbox.matches.find((match) => match.type === "outbox_job")).toMatchObject({
      id: "42",
      timelineId: "run-1",
      correlation: {
        runId: "run-1",
        sessionId: "sess-1",
        requestId: "req-run-1",
        workerLeaseOwner: "worker-1",
      },
      links: { timelineId: "run-1" },
    });

    const workflowOutbox = await lookupOperationalIncident(db, SCOPE_A, "wo-1");
    expect(workflowOutbox.matches.find((match) => match.type === "workflow_outbox")).toMatchObject({
      id: "wo-1",
      timelineId: "wrun-1",
      correlation: { workflowRunId: "wrun-1", requestId: "req-wrun-1" },
      links: { timelineId: "wrun-1" },
    });

    for (const query of ["eval-1", "req-eval-1"]) {
      const result = await lookupOperationalIncident(db, SCOPE_A, query);
      const evaluationMatch = result.matches.find((match) => match.type === "evaluation_run");
      expect(evaluationMatch).toMatchObject({
        id: "eval-1",
        operation: "evaluation",
        mode: "mock",
        timelineId: null,
        status: "running",
        correlation: { requestId: "req-eval-1", workerLeaseOwner: "eval-worker" },
      });
      expect(evaluationMatch?.links.filteredView).toContain("operation=evaluation");
    }

    for (const query of ["provider-key-1", "refund", "refund/run-1:call-1"]) {
      const result = await lookupOperationalIncident(db, SCOPE_A, query);
      expect(result.matches.find((match) => match.type === "tool_effect")?.timelineId).toBe(
        "run-1",
      );
    }

    const empty = await lookupOperationalIncident(db, SCOPE_A, "   ");
    expect(empty).toEqual({ query: "", requestId: "", matches: [], resolved: null });

    const none = await lookupOperationalIncident(db, SCOPE_A, "nothing-matches");
    expect(none.matches).toEqual([]);
    expect(none.resolved).toBeNull();

    for (const query of queries) {
      if (!LOOKUP_MARKERS.has(query.marker)) continue;
      expect(query.values.slice(0, 4)).toEqual([
        "tenant-a",
        "project-a",
        "env-a",
        false,
      ]);
      expect(query.text, query.marker).toContain("project_id = $2");
      expect(query.text, query.marker).toContain("environment_id = $3");
      expect(query.text, query.marker).not.toMatch(/\bprompt\b|\bpayload\b|\binput\b|\boutput\b/);
    }
    const effectLookupQuery = queries.find((query) => query.marker === "lookup-tool-effects");
    expect(effectLookupQuery?.text).toContain("split_part(te.key, ':', 1)");
    expect(effectLookupQuery?.text).toContain("and (r.id is not null or wr.id is not null)");
    expect(effectLookupQuery?.text).toContain("te.provider_key = $5");
    expect(effectLookupQuery?.text).toContain("(te.scope || '/' || te.key) = $5");
  });

  it("never returns matches outside the caller tenant/scope", async () => {
    const { db, queries } = createFakeDb((text, values) => lookupResolver(text, values));
    const scopeB: OperationsScope = {
      tenantId: "tenant-b",
      projectId: "project-b",
      environmentId: "env-b",
      legacyDefault: false,
    };
    for (const query of ["run-1", "wrun-1", "wait-1", "wfa-1", "approval-1", "42", "wo-1", "eval-1", "run-1:call-1"]) {
      const result = await lookupOperationalIncident(db, scopeB, query);
      expect(result.matches, query).toEqual([]);
      expect(result.resolved).toBeNull();
    }
    for (const query of queries) {
      if (!LOOKUP_MARKERS.has(query.marker)) continue;
      expect(query.values.slice(0, 4)).toEqual([
        "tenant-b",
        "project-b",
        "env-b",
        false,
      ]);
    }

    // Same tenant but another project/environment must also miss.
    const otherProject = await lookupOperationalIncident(
      db,
      { ...SCOPE_A, projectId: "project-other" },
      "run-1",
    );
    expect(otherProject.matches).toEqual([]);
  });
});
