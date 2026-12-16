import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import {
  heartbeatWorker,
  recordOperationMetricSample,
} from "../packages/core/src/operations.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for Plan 7 operations API tests");

let db: Database;
let app: FastifyInstance;

function configFor(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { apiKey: "", model: "deterministic", mode: "deterministic" },
    workerId: "plan7-operations-api-worker",
    rateLimitPerMinute: 20_000,
    registrationMode: "invite",
    ...overrides,
  };
}

async function startApp(overrides: Partial<ServerConfig> = {}) {
  if (app) await app.close();
  app = buildApp({
    db,
    config: configFor(overrides),
    modelFactory: createDeterministicModelFactory(),
  });
  await app.ready();
}

async function request(
  method: string,
  url: string,
  payload?: unknown,
  options: { key?: string; headers?: Record<string, string> } = {},
) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: {
      authorization: `Bearer ${options.key ?? "test-key"}`,
      ...(options.headers ?? {}),
    },
  });
  const contentType = String(response.headers["content-type"] ?? "");
  const body = contentType.includes("json") && response.body
    ? (JSON.parse(response.body) as Record<string, any>)
    : null;
  return {
    status: response.statusCode,
    body,
    raw: response.body,
    headers: response.headers,
  };
}

async function createAgentAndSession(key: string, name: string) {
  const agent = await request(
    "POST",
    "/v1/agents",
    {
      name,
      config: {
        instructions: `Instructions for ${name}`,
        model: { model: "deterministic" },
      },
    },
    { key },
  );
  expect(agent.status, JSON.stringify(agent.body)).toBe(200);
  const deployed = await request("POST", `/v1/agents/${agent.body.id}/deploy`, {}, { key });
  expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
  const session = await request("POST", "/v1/sessions", { agentId: agent.body.id }, { key });
  expect(session.status, JSON.stringify(session.body)).toBe(200);
  return { agentId: agent.body.id as string, deploymentId: deployed.body.id as string, sessionId: session.body.id as string };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Tenant A",
    principalId: "principal-a",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Tenant B",
    principalId: "principal-b",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key-b",
  });
  await startApp();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("Plan 7 operations API (AGT-50)", () => {
  it("correlates request/trace IDs, scopes health and Prometheus metrics, and links incidents", async () => {
    const requestId = "req-plan7-alpha-001";
    const traceId = "0123456789abcdef0123456789abcdef";
    const traceparent = `00-${traceId}-0123456789abcdef-01`;
    const alpha = await createAgentAndSession("test-key", "Alpha ops agent");
    const beta = await createAgentAndSession("test-key-b", "Beta ops agent");

    const alphaMessage = await request(
      "POST",
      `/v1/sessions/${alpha.sessionId}/messages`,
      { content: "ALPHA_PROMPT_MARKER sk_live_ALPHA_SECRET_123456", idempotencyKey: "alpha-msg-1" },
      { headers: { "x-request-id": requestId, traceparent } },
    );
    expect(alphaMessage.status, JSON.stringify(alphaMessage.body)).toBe(200);
    expect(alphaMessage.headers["x-request-id"]).toBe(requestId);
    const alphaRunId = String(alphaMessage.body.runId);
    expect(alphaRunId).toBeTruthy();

    const alphaRun = await db.one<{ request_id: string | null; trace_id: string | null }>(
      `select request_id, trace_id from runs where id = $1`,
      [alphaRunId],
    );
    expect(alphaRun).toEqual({ request_id: requestId, trace_id: traceId });

    const betaMessage = await request(
      "POST",
      `/v1/sessions/${beta.sessionId}/messages`,
      { content: "BETA_PROMPT_MARKER sk_live_BETA_SECRET_999999", idempotencyKey: "beta-msg-1" },
      { key: "test-key-b", headers: { "x-request-id": "req-plan7-beta-001" } },
    );
    expect(betaMessage.status, JSON.stringify(betaMessage.body)).toBe(200);
    const betaRunId = String(betaMessage.body.runId);

    // Make one job in each tenant dead; only tenant A's incident is visible
    // and globally unique lookups never cross the tenant boundary.
    await db.query(`update outbox_jobs set status = 'dead', last_error = 'fixture dead' where run_id = $1`, [alphaRunId]);
    await db.query(`update outbox_jobs set status = 'dead', last_error = 'fixture dead' where run_id = $1`, [betaRunId]);

    // Pending human wait must be reported separately from worker queues.
    const interaction = await request("POST", "/v1/interactions", {
      sessionId: alpha.sessionId,
      runId: alphaRunId,
      kind: "input",
      prompt: "Choose a slot",
      fields: [{ name: "answer", type: "string", required: true }],
    });
    expect(interaction.status, JSON.stringify(interaction.body)).toBe(201);

    // Provider latency samples and worker heartbeats feed the scoped health view.
    await recordOperationMetricSample(db, {
      tenantId: "tenant-a",
      operation: "provider.generate",
      mode: "deterministic",
      resultClass: "ok",
      durationMs: 125,
    });
    await heartbeatWorker(db, {
      workerId: "worker-live-1",
      workerKind: "agent-worker",
      mode: "queue",
      capacity: 2,
      active: 1,
    });
    await heartbeatWorker(db, {
      workerId: "worker-stale-1",
      workerKind: "agent-worker",
      mode: "queue",
      capacity: 1,
      active: 0,
    });
    await db.query(
      `update worker_heartbeats set heartbeat_at = now() - interval '90 seconds' where worker_id = 'worker-stale-1'`,
    );

    // Budget: tenant A has a quota; tenant B spend must not leak into A.
    await db.query(
      `insert into tenant_quotas(tenant_id, max_spend_usd, spend_window_days)
       values ('tenant-a', 5, 7)
       on conflict (tenant_id) do update set max_spend_usd = excluded.max_spend_usd, spend_window_days = excluded.spend_window_days`,
    );
    await db.query(
      `insert into usage_cost_records(id, tenant_id, kind, cost_usd)
       values ('usage-a-1', 'tenant-a', 'model', 1.25), ('usage-b-1', 'tenant-b', 'model', 99)`,
    );

    const healthResponse = await request("GET", "/v1/operations/health", undefined, {
      headers: { "x-request-id": "req-health" },
    });
    expect(healthResponse.status, JSON.stringify(healthResponse.body)).toBe(200);
    const health = healthResponse.body!.health;
    expect(health.tenantId).toBe("tenant-a");
    expect(health.scope).toMatchObject({ tenantId: "tenant-a", legacyDefault: true });
    expect(health.queues.outbox.dead).toBe(1);
    expect(health.humanWait.pending).toBeGreaterThanOrEqual(1);
    expect(health.humanWait.byKind.interaction ?? health.humanWait.byKind.input ?? 0).toBeGreaterThanOrEqual(1);
    expect(health.providerLatency.samples).toBeGreaterThanOrEqual(1);
    expect(health.providerLatency.avgMs).toBeGreaterThan(0);
    expect(health.workers.liveWorkers).toBe(1);
    expect(health.workers.staleWorkers).toBe(1);
    expect(health.budget).toMatchObject({
      limitUsd: 5,
      spendUsd: 1.25,
      exhausted: false,
      windowDays: 7,
      limitSource: "tenant_quota",
    });
    const serializedHealth = JSON.stringify(health);
    expect(serializedHealth).not.toContain("ALPHA_PROMPT_MARKER");
    expect(serializedHealth).not.toContain("sk_live_ALPHA_SECRET");
    expect(serializedHealth).not.toContain("tenant-b");

    const metricsResponse = await request("GET", "/v1/operations/metrics");
    expect(metricsResponse.status).toBe(200);
    expect(metricsResponse.body!.metrics.tenantId).toBe("tenant-a");
    expect(metricsResponse.body!.metrics.queues.outbox.dead).toBe(1);

    const prometheus = await request("GET", "/metrics", undefined, {
      headers: { "x-request-id": requestId },
    });
    expect(prometheus.status).toBe(200);
    const lines = prometheus.raw.split("\n").filter((line) => line.trim() && !line.startsWith("#"));
    expect(lines.length).toBeGreaterThan(20);
    for (const line of lines) {
      expect(line, line).toContain('tenant="tenant-a"');
    }
    expect(prometheus.raw).toContain('kasitek_queue_depth{tenant="tenant-a"} 0');
    expect(prometheus.raw).toContain('kasitek_budget_limit_usd{tenant="tenant-a"} 5');
    expect(prometheus.raw).toContain('kasitek_worker_workers_stale{tenant="tenant-a"} 1');
    expect(prometheus.raw).toContain(`kasitek_provider_latency_ms_count{tenant="tenant-a"}`);
    expect(prometheus.raw).not.toContain("tenant-b");
    expect(prometheus.raw).not.toContain("ALPHA_PROMPT_MARKER");
    expect(prometheus.raw).not.toContain("sk_live_ALPHA_SECRET");

    const incidents = await request("GET", "/v1/operations/incidents");
    expect(incidents.status).toBe(200);
    const deadJob = incidents.body!.incidents.find((entry: any) => entry.type === "dead_job");
    expect(deadJob).toMatchObject({
      resource: { kind: "outbox_job" },
      correlation: { requestId, runId: alphaRunId },
    });
    expect(deadJob.links.filteredView).toContain("/v1/operations/incidents?");
    expect(JSON.stringify(incidents.body)).not.toContain("BETA_PROMPT_MARKER");
    expect(JSON.stringify(incidents.body)).not.toContain("tenant-b");

    const filtered = await request("GET", "/v1/operations/incidents?incidentType=dead_job&operation=agent");
    expect(filtered.status).toBe(200);
    expect(filtered.body!.incidents.length).toBeGreaterThanOrEqual(1);
    expect(filtered.body!.incidents.every((entry: any) => entry.type === "dead_job")).toBe(true);

    const lookup = await request(
      "GET",
      `/v1/operations/incidents/lookup?q=${encodeURIComponent(requestId)}`,
    );
    expect(lookup.status).toBe(200);
    expect(lookup.body!.query).toBe(requestId);
    expect(lookup.body!.matches.some((match: any) => match.id === alphaRunId)).toBe(true);
    const crossTenantLookup = await request(
      "GET",
      "/v1/operations/incidents/lookup?q=req-plan7-beta-001",
    );
    expect(crossTenantLookup.status).toBe(200);
    expect(crossTenantLookup.body!.matches).toEqual([]);

    // The quota API accepts spend limits and windows and returns them.
    const quotaUpdate = await request("PUT", "/v1/quotas", {
      maxSpendUsd: 10,
      spendWindowDays: 14,
    });
    expect(quotaUpdate.status).toBe(200);
    const quotaRead = await request("GET", "/v1/quotas");
    expect(quotaRead.status).toBe(200);
    expect(quotaRead.body!.quota).toMatchObject({ max_spend_usd: "10.0000", spend_window_days: 14 });
  });

  it("blocks new billable work once the tenant budget is exhausted", async () => {
    const agent = await createAgentAndSession("test-key", "Budget agent");

    const suite = await request("POST", "/v1/evaluations/suites", {
      name: "budget-suite",
      payload: {
        schemaVersion: "1.0",
        id: "budget-suite",
        title: "Budget suite",
        suiteKind: "regression",
        tasks: [
          {
            id: "task",
            title: "Task",
            turns: [{ content: "Hello" }],
            graders: [{ type: "text", op: "contains", value: "deterministic" }],
          },
        ],
      },
    });
    expect(suite.status, JSON.stringify(suite.body)).toBe(201);
    await request("POST", `/v1/evaluations/suites/${suite.body.resource.id}/publish`, { expectedRevision: 1 });

    await db.query(
      `insert into tenant_quotas(tenant_id, max_spend_usd, spend_window_days)
       values ('tenant-a', 0.5, 30)
       on conflict (tenant_id) do update set max_spend_usd = 0.5, spend_window_days = 30`,
    );
    await db.query(
      `insert into usage_cost_records(id, tenant_id, kind, cost_usd)
       values ('usage-budget-1', 'tenant-a', 'model', 1.5)`,
    );

    const blockedMessage = await request(
      "POST",
      `/v1/sessions/${agent.sessionId}/messages`,
      { content: "Must not create a billable run" },
    );
    expect(blockedMessage.status).toBe(402);
    expect(blockedMessage.body!.error.code).toBe("BUDGET_EXHAUSTED");
    expect(
      await db.one(`select id from runs where session_id = $1`, [agent.sessionId]),
    ).toBeUndefined();

    const blockedWorkflow = await request("POST", "/v1/workflow-runs", { workflowId: "missing" });
    expect(blockedWorkflow.status).toBe(402);
    expect(blockedWorkflow.body!.error.code).toBe("BUDGET_EXHAUSTED");

    const blockedEvaluation = await request("POST", "/v1/evaluations/runs", {
      suiteId: suite.body.resource.id,
      mode: "mock",
      target: { agentId: agent.agentId },
      repeat: 1,
    });
    expect(blockedEvaluation.status).toBe(402);
    expect(blockedEvaluation.body!.error.code).toBe("BUDGET_EXHAUSTED");

    const health = await request("GET", "/v1/operations/health");
    expect(health.body!.health.budget.exhausted).toBe(true);
    const incidents = await request("GET", "/v1/operations/incidents?incidentType=budget_exhausted");
    expect(incidents.status).toBe(200);
    expect(incidents.body!.incidents.some((entry: any) => entry.type === "budget_exhausted")).toBe(true);
  });
});
