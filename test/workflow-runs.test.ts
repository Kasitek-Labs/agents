import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  acquireWorkflowRunLease,
  createWorkflowRun,
  releaseWorkflowRunLease,
  runWorkflowWorker,
  submitWorkflowSignal,
  type WorkflowWorkerContext,
} from "../packages/core/src/workflows/runtime.js";
import type { WorkflowScope } from "../packages/core/src/workflows/store.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for workflow run tests");

let db: Database;
let app: FastifyInstance | null = null;
let baseUrl = "";
let mockServer: ReturnType<typeof createServer>;
let mockUrl = "";
let countHits = 0;

const baseConfig: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { mode: "deterministic", apiKey: "", model: "deterministic" },
  workerId: "workflow-runs-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const engineConfig: ServerConfig = {
  ...baseConfig,
  executionMode: "engine",
  engine: { baseUrl: "http://127.0.0.1:9", token: "engine-token", tenantId: "tenant-a" },
};

type AppModelFactory = NonNullable<Parameters<typeof buildApp>[0]["modelFactory"]>;

async function startApp(config: ServerConfig, modelFactory?: AppModelFactory) {
  if (app) await app.close();
  app = buildApp({ db, config, ...(modelFactory ? { modelFactory } : {}) });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function call(method: string, path: string, body?: unknown, key = "test-key") {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, body: payload as Record<string, any> };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 15_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function createEchoTool(name = "record_tool") {
  const created = await call("POST", "/v1/tools", {
    name,
    kind: "echo",
    inputSchema: {
      type: "object",
      properties: {
        input: { type: "object" },
        facts: { type: "object" },
        steps: { type: "object" },
      },
    },
    config: { description: `${name} fixture tool` },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return created.body.id as string;
}

async function createPublishedWorkflow(
  name: string,
  definition: Record<string, unknown>,
  key = "test-key",
) {
  const created = await call("POST", "/v1/workflows", { name, definition }, key);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = created.body.workflow.id as string;
  const published = await call("POST", `/v1/workflows/${id}/publish`, { expectedRevision: 1 }, key);
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  return { id, digest: published.body.revision.digest as string };
}

function twoWaitDefinition(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: "1.0",
    id: "two-waits",
    title: "Two durable input waits",
    entry: "select",
    inputSchema: {
      type: "object",
      required: ["caseId"],
      properties: { caseId: { type: "string" } },
    },
    steps: [
      { id: "select", kind: "wait", waitFor: "input", prompt: "Pick a slot", timeoutMs: 600_000 },
      { id: "confirm", kind: "wait", waitFor: "signal", prompt: "Confirm booking", timeoutMs: 600_000 },
      { id: "record", kind: "tool", tool: "record_tool", operation: "record" },
      { id: "done", kind: "complete", result: { done: true } },
      { id: "expired", kind: "complete", result: { expired: true } },
    ],
    edges: [
      { from: "select", to: "confirm", on: "success" },
      { from: "confirm", to: "record", on: "success" },
      { from: "record", to: "done", on: "success" },
      { from: "select", to: "expired", on: "timeout" },
      { from: "confirm", to: "expired", on: "timeout" },
    ],
    ...overrides,
  };
}

function earlyResponseDefinition(id = "early-flow") {
  return {
    schemaVersion: "1.0",
    id,
    entry: "select",
    steps: [
      { id: "select", kind: "wait", waitFor: "input", prompt: "Pick a slot", timeoutMs: 600_000 },
      { id: "record", kind: "tool", tool: "record_tool" },
      { id: "done", kind: "complete", result: { done: true } },
      { id: "expired", kind: "complete", result: { expired: true } },
    ],
    edges: [
      { from: "select", to: "record", on: "success" },
      { from: "record", to: "done", on: "success" },
      { from: "select", to: "expired", on: "timeout" },
    ],
  };
}

function expiryDefinition() {
  return {
    schemaVersion: "1.0",
    id: "expire-flow",
    entry: "select",
    steps: [
      { id: "select", kind: "wait", waitFor: "input", prompt: "Pick a slot", timeoutMs: 60 },
      { id: "record", kind: "tool", tool: "record_tool" },
      { id: "done", kind: "complete", result: { done: true } },
      { id: "expired", kind: "complete", result: { expired: true } },
    ],
    edges: [
      { from: "select", to: "record", on: "success" },
      { from: "record", to: "done", on: "success" },
      { from: "select", to: "expired", on: "timeout" },
    ],
  };
}

async function defaultWorkflowScope(): Promise<WorkflowScope> {
  const me = await call("GET", "/v1/auth/me");
  return {
    tenantId: "tenant-a",
    projectId: me.body.defaultScope.projectId,
    environmentId: me.body.defaultScope.environmentId,
    legacyDefault: true,
  };
}

function workerCtx(config: ServerConfig, modelFactory?: AppModelFactory): WorkflowWorkerContext {
  return {
    db,
    config,
    modelFactory: (modelFactory ??
      (async () => createScriptedModelAdapter([]))) as unknown as WorkflowWorkerContext["modelFactory"],
    workerId: "workflow-test-worker",
  };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  mockServer = createServer((request: IncomingMessage, response: ServerResponse) => {
    if ((request.url ?? "").startsWith("/count")) {
      countHits += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, hits: countHits }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const address = mockServer.address() as { port: number };
  mockUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  if (app) await app.close();
  app = null;
  await resetDatabase(db);
  countHits = 0;
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "operator-a",
    role: "user",
    grants: ["agents:read", "agents:write"],
    apiKey: "operator-key",
  });
});

afterAll(async () => {
  if (app) await app.close();
  if (mockServer) await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  if (db) await db.pool.end();
});

describe("AGT-35 durable workflow runs and input waits", () => {
  it("pins published revisions, survives API/worker restart during a wait and rejects stale wait ids", async () => {
    await startApp(engineConfig);
    await createEchoTool();
    const workflow = await createPublishedWorkflow("two-waits", twoWaitDefinition());

    const started = await call(
      "POST",
      "/v1/workflow-runs",
      { workflowId: workflow.id, input: { caseId: "case-1" }, facts: { customer: "cust-1" } },
      "operator-key",
    );
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const runId = started.body.run.id as string;
    expect(started.body.run).toMatchObject({
      workflowRevision: 1,
      workflowDigest: workflow.digest,
      status: "queued",
    });

    await waitFor(async () => {
      const current = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
      return current.body.run?.status === "waiting";
    }, 15_000, "run waiting on selection");
    let current = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
    const wait1 = current.body.run.wait;
    expect(current.body.run.currentStep).toBe("select");
    expect(wait1).toMatchObject({ kind: "input", status: "pending", prompt: "Pick a slot" });
    expect(current.body.run.approvedIdentity.principalId).toBe("operator-a");
    expect(current.body.run.facts).toEqual({ customer: "cust-1" });

    // Edit and publish a new revision; the existing run stays pinned to revision 1.
    const edited = twoWaitDefinition({ title: "Two waits v2" });
    (edited.steps as Array<Record<string, unknown>>).find((step) => step.id === "done")!.result = {
      done: true,
      revision: 2,
    };
    const draft2 = await call("PUT", `/v1/workflows/${workflow.id}/draft`, {
      definition: edited,
      expectedRevision: 1,
    });
    expect(draft2.status).toBe(200);
    expect((await call("POST", `/v1/workflows/${workflow.id}/publish`, { expectedRevision: 2 })).status).toBe(200);

    // Restart API/worker and observe the same authorized task and wait id.
    await startApp(engineConfig);
    current = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
    expect(current.body.run.status).toBe("waiting");
    expect(current.body.run.currentStep).toBe("select");
    expect(current.body.run.wait.id).toBe(wait1.id);

    const signal1 = await call(
      "POST",
      `/v1/workflow-runs/${runId}/signal`,
      {
        waitId: wait1.id,
        response: { slot: "2026-01-05T10:00" },
        idempotencyKey: "resp-select-1",
      },
      "operator-key",
    );
    expect(signal1.status, JSON.stringify(signal1.body)).toBe(202);
    expect(signal1.body).toMatchObject({ queued: false, waitId: wait1.id });

    await waitFor(async () => {
      const polled = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
      return polled.body.run?.status === "waiting" && polled.body.run?.currentStep === "confirm";
    }, 15_000, "run waiting on confirmation");
    current = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
    const wait2 = current.body.run.wait;
    expect(wait2.id).not.toBe(wait1.id);
    expect(wait2).toMatchObject({ kind: "signal", status: "pending" });
    expect(current.body.run.steps.select).toEqual({ slot: "2026-01-05T10:00" });

    // Old wait identifier cannot resolve the later wait.
    const stale = await call(
      "POST",
      `/v1/workflow-runs/${runId}/signal`,
      { waitId: wait1.id, response: { slot: "stale-retry" } },
      "operator-key",
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("WAIT_STALE");
    current = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
    expect(current.body.run.status).toBe("waiting");
    expect(current.body.run.currentStep).toBe("confirm");
    expect(current.body.run.steps.select).toEqual({ slot: "2026-01-05T10:00" });

    const signal2 = await call(
      "POST",
      `/v1/workflow-runs/${runId}/signal`,
      { waitId: wait2.id, response: { confirmed: true }, idempotencyKey: "resp-confirm-1" },
      "operator-key",
    );
    expect(signal2.status).toBe(202);
    await waitFor(async () => {
      const polled = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
      return polled.body.run?.status === "completed";
    }, 15_000, "run completed");
    current = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
    expect(current.body.run.workflowRevision).toBe(1);
    expect(current.body.run.result).toEqual({ done: true });
    expect(current.body.run.steps.record.steps.select).toEqual({ slot: "2026-01-05T10:00" });
    expect(current.body.run.steps.record.steps.confirm).toEqual({ confirmed: true });
    // Duplicate idempotent delivery returns the original response without another step.
    const duplicate = await call(
      "POST",
      `/v1/workflow-runs/${runId}/signal`,
      { waitId: wait2.id, response: { confirmed: true }, idempotencyKey: "resp-confirm-1" },
      "operator-key",
    );
    expect(duplicate.status).toBe(202);
    expect(duplicate.body.duplicate).toBe(true);
    const outbox = await db.query<{ status: string }>(`select status from workflow_outbox where run_id = $1`, [runId]);
    expect(outbox.every((row) => row.status === "done")).toBe(true);
    const responses = await db.query<{ status: string }>(`select status from workflow_wait_responses where run_id = $1`, [runId]);
    expect(responses.every((row) => row.status === "delivered")).toBe(true);
  }, 90_000);

  it("bridges early committed responses at wait registration and reconciles persisted outbox after restart", async () => {
    await startApp(engineConfig);
    await createEchoTool();
    const workflow = await createPublishedWorkflow("early-flow", earlyResponseDefinition());
    const scope = await defaultWorkflowScope();

    // Early response persisted before the wait is registered (worker has not run yet).
    const queuedRun = await createWorkflowRun(db, {
      scope,
      workflowId: workflow.id,
      input: { caseId: "early-1" },
      principalId: "operator-a",
      principalGrants: ["agents:read", "agents:write"],
      config: engineConfig,
    });
    const early = await submitWorkflowSignal(db, {
      scope,
      runId: String(queuedRun.id),
      stepId: "select",
      response: { slot: "s-early" },
      idempotencyKey: "early-resp-1",
      principalId: "operator-a",
    });
    expect(early.queued).toBe(true);
    expect(early.waitId).toBeNull();
    const pendingResponse = await db.one<{ status: string; wait_id: string | null }>(
      `select status, wait_id from workflow_wait_responses where run_id = $1`,
      [queuedRun.id],
    );
    expect(pendingResponse).toMatchObject({ status: "pending", wait_id: null });
    const pendingOutbox = await db.one<{ status: string }>(
      `select status from workflow_outbox where run_id = $1`,
      [queuedRun.id],
    );
    expect(pendingOutbox?.status).toBe("pending");

    await runWorkflowWorker(workerCtx(engineConfig), String(queuedRun.id));
    let current = await call("GET", `/v1/workflow-runs/${queuedRun.id}`, undefined, "operator-key");
    expect(current.body.run.status).toBe("completed");
    expect(current.body.run.result).toEqual({ done: true });
    expect(current.body.run.steps.select).toEqual({ slot: "s-early" });
    expect(current.body.run.steps.record.steps.select).toEqual({ slot: "s-early" });
    const bridgedWait = await db.one<{ status: string; resolution: Record<string, unknown> }>(
      `select status, resolution from workflow_run_waits where run_id = $1`,
      [queuedRun.id],
    );
    expect(bridgedWait).toMatchObject({ status: "resolved", resolution: { slot: "s-early" } });
    const bridgedResponse = await db.one<{ status: string; wait_id: string | null }>(
      `select status, wait_id from workflow_wait_responses where run_id = $1`,
      [queuedRun.id],
    );
    expect(bridgedResponse?.status).toBe("delivered");
    expect(bridgedResponse?.wait_id).toBeTruthy();
    const bridgedOutbox = await db.one<{ status: string; attempts: number }>(
      `select status, attempts from workflow_outbox where run_id = $1`,
      [queuedRun.id],
    );
    expect(bridgedOutbox).toMatchObject({ status: "done", attempts: 1 });

    // Fault after wait registration and response/outbox persistence, before worker delivery;
    // a fresh API/worker reconciliation continues from the committed response.
    const lateRun = await createWorkflowRun(db, {
      scope,
      workflowId: workflow.id,
      input: { caseId: "late-1" },
      principalId: "operator-a",
      principalGrants: ["agents:read", "agents:write"],
      config: engineConfig,
    });
    const lateRunId = String(lateRun.id);
    await runWorkflowWorker(workerCtx(engineConfig), lateRunId);
    current = await call("GET", `/v1/workflow-runs/${lateRunId}`, undefined, "operator-key");
    expect(current.body.run.status).toBe("waiting");
    const waitId = current.body.run.wait.id as string;
    const persisted = await submitWorkflowSignal(db, {
      scope,
      runId: lateRunId,
      waitId,
      response: { slot: "s-late" },
      idempotencyKey: "late-resp-1",
      principalId: "operator-a",
    });
    expect(persisted.queued).toBe(false);
    const beforeRestart = await db.one<{ status: string }>(
      `select status from workflow_outbox where run_id = $1`,
      [lateRunId],
    );
    expect(beforeRestart?.status).toBe("pending");
    const waitStillPending = await db.one<{ status: string }>(
      `select status from workflow_run_waits where run_id = $1 and id = $2`,
      [lateRunId, waitId],
    );
    expect(waitStillPending?.status).toBe("pending");

    await startApp(engineConfig);
    const reconciled = await call("GET", `/v1/workflow-runs/${lateRunId}`, undefined, "operator-key");
    expect(reconciled.body.run.status).toBe("completed");
    expect(reconciled.body.run.steps.record.steps.select).toEqual({ slot: "s-late" });
    const deliveredOutbox = await db.one<{ status: string; attempts: number }>(
      `select status, attempts from workflow_outbox where run_id = $1`,
      [lateRunId],
    );
    expect(deliveredOutbox).toMatchObject({ status: "done", attempts: 1 });
  }, 90_000);

  it("expires waits deterministically on timeout and prevents writes after cancellation", async () => {
    await startApp(engineConfig);
    await createEchoTool();
    const expiry = await createPublishedWorkflow("expire-flow", expiryDefinition());
    const started = await call("POST", "/v1/workflow-runs", {
      workflowId: expiry.id,
      input: { caseId: "expire-1" },
    }, "operator-key");
    expect(started.status).toBe(202);
    const expiryRunId = started.body.run.id as string;
    await waitFor(async () => {
      const current = await call("GET", `/v1/workflow-runs/${expiryRunId}`, undefined, "operator-key");
      return current.body.run?.status === "waiting";
    }, 15_000, "expiry run waiting");
    await new Promise((resolve) => setTimeout(resolve, 90));
    const expired = await call("GET", `/v1/workflow-runs/${expiryRunId}`, undefined, "operator-key");
    expect(expired.body.run.status).toBe("completed");
    expect(expired.body.run.result).toEqual({ expired: true });
    expect(expired.body.run.steps.record).toBeUndefined();
    const expiredWait = await db.one<{ status: string }>(
      `select status from workflow_run_waits where run_id = $1`,
      [expiryRunId],
    );
    expect(expiredWait?.status).toBe("expired");

    // Cancel while waiting: signal and later writes are rejected.
    const cancelFlow = await createPublishedWorkflow("cancel-flow", earlyResponseDefinition("cancel-flow"));
    const cancelStarted = await call("POST", "/v1/workflow-runs", {
      workflowId: cancelFlow.id,
      input: { caseId: "cancel-1" },
    }, "operator-key");
    const cancelRunId = cancelStarted.body.run.id as string;
    await waitFor(async () => {
      const current = await call("GET", `/v1/workflow-runs/${cancelRunId}`, undefined, "operator-key");
      return current.body.run?.status === "waiting";
    }, 15_000, "cancel run waiting");
    const waitingRun = await call("GET", `/v1/workflow-runs/${cancelRunId}`, undefined, "operator-key");
    const cancelled = await call(
      "POST",
      `/v1/workflow-runs/${cancelRunId}/cancel`,
      { reason: "operator cancelled selection" },
      "operator-key",
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.run.status).toBe("cancelled");
    const lateSignal = await call(
      "POST",
      `/v1/workflow-runs/${cancelRunId}/signal`,
      { waitId: waitingRun.body.run.wait.id, response: { slot: "too-late" } },
      "operator-key",
    );
    expect(lateSignal.status).toBe(409);
    expect(lateSignal.body.error.code).toBe("WORKFLOW_CANCELLED");
    const afterCancel = await call("GET", `/v1/workflow-runs/${cancelRunId}`, undefined, "operator-key");
    expect(afterCancel.body.run.status).toBe("cancelled");
    expect(afterCancel.body.run.steps.record).toBeUndefined();
    // Signal endpoint must not have written the tool effect for the cancelled run.
    const effects = await db.query<{ scope: string }>(
      `select scope from tool_effects where tenant_id = 'tenant-a' and key like $1`,
      [`${cancelRunId}:%`],
    );
    expect(effects).toHaveLength(0);

    // Response persisted, then cancellation before worker delivery: the outbox is neutralized,
    // response is stale, and the later tool write never executes.
    const scope = await defaultWorkflowScope();
    const pendingCancel = await createWorkflowRun(db, {
      scope,
      workflowId: cancelFlow.id,
      input: { caseId: "cancel-pending-1" },
      principalId: "operator-a",
      principalGrants: ["agents:read", "agents:write"],
      config: engineConfig,
    });
    const pendingRunId = String(pendingCancel.id);
    await runWorkflowWorker(workerCtx(engineConfig), pendingRunId);
    const waiting = await call("GET", `/v1/workflow-runs/${pendingRunId}`, undefined, "operator-key");
    const waitId = waiting.body.run.wait.id as string;
    await submitWorkflowSignal(db, {
      scope,
      runId: pendingRunId,
      waitId,
      response: { slot: "s-pending" },
      idempotencyKey: "pending-cancel-resp",
      principalId: "operator-a",
    });
    await call("POST", `/v1/workflow-runs/${pendingRunId}/cancel`, { reason: "cancelled before delivery" }, "operator-key");
    const staleResponse = await db.one<{ status: string }>(
      `select status from workflow_wait_responses where run_id = $1`,
      [pendingRunId],
    );
    expect(staleResponse?.status).toBe("stale");
    const outboxRow = await db.one<{ status: string; last_error: string }>(
      `select status, last_error from workflow_outbox where run_id = $1`,
      [pendingRunId],
    );
    expect(outboxRow).toMatchObject({ status: "done", last_error: "run_cancelled" });
    await runWorkflowWorker(workerCtx(engineConfig), pendingRunId);
    const afterPendingCancel = await call("GET", `/v1/workflow-runs/${pendingRunId}`, undefined, "operator-key");
    expect(afterPendingCancel.body.run.status).toBe("cancelled");
    expect(afterPendingCancel.body.run.steps.record).toBeUndefined();
    const pendingEffects = await db.query<{ scope: string }>(
      `select scope from tool_effects where tenant_id = 'tenant-a' and key like $1`,
      [`${pendingRunId}:%`],
    );
    expect(pendingEffects).toHaveLength(0);
  }, 90_000);

  it("blocks execution modes without durable wait capability during preflight while allowing compatible modes and typed agent steps", async () => {
    // Inline mode discovery advertises no durable waits; wait workflows are blocked before any run is created.
    await startApp(baseConfig);
    await createEchoTool();
    const waitWorkflow = await createPublishedWorkflow("mode-wait", twoWaitDefinition());
    const capabilities = await call("GET", "/v1/capabilities");
    expect(capabilities.body.execution.mode).toBe("inline");
    expect(capabilities.body.execution.capabilities).toEqual(["workflow-steps"]);
    expect(capabilities.body.execution.modes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mode: "inline", capabilities: ["workflow-steps"] }),
        expect.objectContaining({ mode: "queue", capabilities: ["workflow-steps"] }),
      ]),
    );

    const blocked = await call("POST", "/v1/workflow-runs", {
      workflowId: waitWorkflow.id,
      input: { caseId: "blocked-1" },
    }, "operator-key");
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("WORKFLOW_DURABILITY_REQUIRED");
    expect(blocked.body.error.details).toMatchObject({
      requiredCapabilities: ["durable-waits"],
      missingCapabilities: ["durable-waits"],
      mode: "inline",
      supportedCapabilities: ["workflow-steps"],
    });
    const noRuns = await db.query(`select id from workflow_runs`);
    expect(noRuns).toHaveLength(0);

    // A workflow without durable waits runs in inline mode.
    const simpleDefinition = {
      schemaVersion: "1.0",
      id: "simple-flow",
      entry: "record",
      steps: [
        { id: "record", kind: "tool", tool: "record_tool" },
        { id: "done", kind: "complete", result: { done: true } },
      ],
      edges: [{ from: "record", to: "done", on: "success" }],
    };
    const simple = await createPublishedWorkflow("simple-flow", simpleDefinition);
    const simpleStarted = await call("POST", "/v1/workflow-runs", {
      workflowId: simple.id,
      input: { caseId: "simple-1" },
    }, "operator-key");
    expect(simpleStarted.status).toBe(202);
    await waitFor(async () => {
      const current = await call("GET", `/v1/workflow-runs/${simpleStarted.body.run.id}`, undefined, "operator-key");
      return current.body.run?.status === "completed";
    }, 15_000, "simple inline run");

    // Queue mode advertisement remains incompatible for the same graph.
    await startApp({ ...baseConfig, executionMode: "queue" });
    const queueCaps = await call("GET", "/v1/capabilities");
    expect(queueCaps.body.execution.mode).toBe("queue");
    expect(queueCaps.body.execution.capabilities).toEqual(["workflow-steps"]);
    const queueBlocked = await call("POST", "/v1/workflow-runs", {
      workflowId: waitWorkflow.id,
      input: { caseId: "blocked-queue" },
    }, "operator-key");
    expect(queueBlocked.status).toBe(409);
    expect(queueBlocked.body.error.code).toBe("WORKFLOW_DURABILITY_REQUIRED");

    // Engine mode with an engine connection advertises durable waits and accepts the same graph.
    await startApp(engineConfig);
    const engineCaps = await call("GET", "/v1/capabilities");
    expect(engineCaps.body.execution.mode).toBe("engine");
    expect(engineCaps.body.execution.capabilities).toContain("durable-waits");
    const accepted = await call("POST", "/v1/workflow-runs", {
      workflowId: waitWorkflow.id,
      input: { caseId: "engine-run" },
    }, "operator-key");
    expect(accepted.status).toBe(202);
    await waitFor(async () => {
      const current = await call("GET", `/v1/workflow-runs/${accepted.body.run.id}`, undefined, "operator-key");
      return current.body.run?.status === "waiting";
    }, 15_000, "engine mode durable wait");
    await call("POST", `/v1/workflow-runs/${accepted.body.run.id}/cancel`, {}, "operator-key");

    // Typed agent step runs through the coordinator and stores validated structured data.
    const scripted = createScriptedModelAdapter([
      { content: JSON.stringify({ date: "2026-01-05", zone: "A", region: "EU" }) },
    ]);
    await startApp(baseConfig, async () => scripted);
    const agentCreated = await call("POST", "/v1/agents", {
      name: "extractor",
      config: { instructions: "Extract service fields as JSON.", model: { model: "scripted" } },
    });
    expect(agentCreated.status).toBe(200);
    const agentWorkflow = await createPublishedWorkflow("agent-flow", {
      schemaVersion: "1.0",
      id: "agent-flow",
      entry: "extract",
      steps: [
        {
          id: "extract",
          kind: "agent",
          agent: "extractor",
          outputSchema: {
            type: "object",
            required: ["date", "zone", "region"],
            additionalProperties: false,
            properties: {
              date: { type: "string" },
              zone: { type: "string" },
              region: { type: "string" },
            },
          },
          maxTurns: 2,
        },
        { id: "done", kind: "complete", result: { done: true } },
      ],
      edges: [{ from: "extract", to: "done", on: "success" }],
    });
    const agentRun = await call("POST", "/v1/workflow-runs", {
      workflowId: agentWorkflow.id,
      input: { caseId: "agent-case" },
    }, "operator-key");
    expect(agentRun.status, JSON.stringify(agentRun.body)).toBe(202);
    await waitFor(async () => {
      const current = await call("GET", `/v1/workflow-runs/${agentRun.body.run.id}`, undefined, "operator-key");
      return current.body.run?.status === "completed" || current.body.run?.status === "failed";
    }, 15_000, "agent workflow completed");
    const finished = await call("GET", `/v1/workflow-runs/${agentRun.body.run.id}`, undefined, "operator-key");
    expect(finished.body.run.status, JSON.stringify(finished.body.run.error)).toBe("completed");
    expect(finished.body.run.steps.extract).toEqual({
      date: "2026-01-05",
      zone: "A",
      region: "EU",
    });
    expect(finished.body.run.result).toEqual({ done: true });
  }, 120_000);

  it("surfaces completed effects when a run is cancelled after the write committed", async () => {
    await startApp(engineConfig);
    await createEchoTool();
    const workflow = await createPublishedWorkflow("cancel-after-write", {
      schemaVersion: "1.0",
      id: "cancel-after-write",
      entry: "record",
      steps: [
        { id: "record", kind: "tool", tool: "record_tool" },
        { id: "hold", kind: "wait", waitFor: "input", prompt: "Wait before notification", timeoutMs: 600_000 },
        { id: "done", kind: "complete", result: { done: true } },
        { id: "expired", kind: "complete", result: { expired: true } },
      ],
      edges: [
        { from: "record", to: "hold", on: "success" },
        { from: "hold", to: "done", on: "success" },
        { from: "hold", to: "expired", on: "timeout" },
      ],
    });
    const started = await call("POST", "/v1/workflow-runs", {
      workflowId: workflow.id,
      input: { caseId: "cancel-after-write" },
    }, "operator-key");
    expect(started.status).toBe(202);
    const runId = started.body.run.id as string;
    await waitFor(async () => {
      const current = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
      return current.body.run?.status === "waiting" && current.body.run?.currentStep === "hold";
    }, 15_000, "hold after write");
    const beforeCancel = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
    expect(beforeCancel.body.run.steps.record).toBeTruthy();
    const cancelled = await call("POST", `/v1/workflow-runs/${runId}/cancel`, { reason: "stop after booking" }, "operator-key");
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.run.status).toBe("cancelled");
    const completedEffects = cancelled.body.run.error.completedEffects as Array<Record<string, any>>;
    expect(completedEffects).toHaveLength(1);
    expect(completedEffects[0].scope).toBe("record_tool");
    expect(completedEffects[0].key.startsWith(`${runId}:`)).toBe(true);
    expect(completedEffects[0].receipt).toEqual(completedEffects[0].output);
    expect(completedEffects[0].receipt.steps).toBeDefined();
  }, 90_000);

  it("leases workflow runs so another worker cannot process the same run while a lease is active or unexpired", async () => {
    await startApp(engineConfig);
    await createEchoTool();
    const workflow = await createPublishedWorkflow("lease-flow", earlyResponseDefinition("lease-flow"));
    const started = await call("POST", "/v1/workflow-runs", {
      workflowId: workflow.id,
      input: { caseId: "lease-1" },
    }, "operator-key");
    expect(started.status).toBe(202);
    const runId = started.body.run.id as string;
    await waitFor(async () => {
      const current = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
      return current.body.run?.status === "waiting";
    }, 15_000, "lease run waiting");
    const waiting = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
    const waitId = waiting.body.run.wait.id as string;

    expect(await acquireWorkflowRunLease(db, runId, "external-worker")).toBe(true);
    expect(await acquireWorkflowRunLease(db, runId, "second-worker")).toBe(false);
    const signalled = await call("POST", `/v1/workflow-runs/${runId}/signal`, {
      waitId,
      response: { slot: "s-lease" },
      idempotencyKey: "lease-signal-1",
    }, "operator-key");
    expect(signalled.status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const blocked = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
    expect(blocked.body.run.status).toBe("waiting");
    expect(blocked.body.run.currentStep).toBe("select");
    expect(blocked.body.run.steps.record).toBeUndefined();

    // Expire the lease; a replacement worker can take over and consume the pending response.
    await db.query(
      `update workflow_runs set worker_lease_expires_at = now() - interval '1 minute' where id = $1`,
      [runId],
    );
    expect(await acquireWorkflowRunLease(db, runId, "replacement-worker")).toBe(true);
    await releaseWorkflowRunLease(db, runId, "replacement-worker");
    await waitFor(async () => {
      const current = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
      return current.body.run?.status === "completed";
    }, 15_000, "lease run completed after takeover");
    const completed = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
    expect(completed.body.run.steps.select).toEqual({ slot: "s-lease" });
    expect(completed.body.run.result).toEqual({ done: true });
  }, 90_000);

  it("loads configured tools for workflow agent steps and reuses committed provider effects when a step replays", async () => {
    const scripted = createScriptedModelAdapter([
      { toolCalls: [{ callId: "call-a", name: "count_tool", arguments: { value: "same" } }] },
      { content: JSON.stringify({ date: "2026-01-05", zone: "A", region: "EU" }) },
      { toolCalls: [{ callId: "call-b", name: "count_tool", arguments: { value: "same" } }] },
      { content: JSON.stringify({ date: "2026-01-05", zone: "A", region: "EU" }) },
    ]);
    await startApp(engineConfig, async () => scripted);
    const agent = await call("POST", "/v1/agents", {
      name: "tool-agent",
      config: {
        instructions: "Extract fields; use count_tool when needed.",
        model: { model: "scripted" },
        tools: [
          {
            name: "count_tool",
            description: "Count a call",
            kind: "http",
            inputSchema: { type: "object", properties: { value: { type: "string" } } },
            url: `${mockUrl}/count`,
            method: "GET",
            allowedHosts: ["127.0.0.1"],
            config: { timeoutMs: 2_000 },
          },
        ],
      },
    });
    expect(agent.status, JSON.stringify(agent.body)).toBe(200);
    const workflow = await createPublishedWorkflow("agent-tool-flow", {
      schemaVersion: "1.0",
      id: "agent-tool-flow",
      entry: "extract",
      steps: [
        {
          id: "extract",
          kind: "agent",
          agent: "tool-agent",
          outputSchema: {
            type: "object",
            required: ["date", "zone", "region"],
            additionalProperties: false,
            properties: {
              date: { type: "string" },
              zone: { type: "string" },
              region: { type: "string" },
            },
          },
          maxTurns: 3,
        },
        { id: "done", kind: "complete", result: { done: true } },
      ],
      edges: [{ from: "extract", to: "done", on: "success" }],
    });
    const started = await call("POST", "/v1/workflow-runs", {
      workflowId: workflow.id,
      input: { caseId: "agent-replay-1" },
    }, "operator-key");
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const runId = started.body.run.id as string;
    await waitFor(async () => {
      const current = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
      return current.body.run?.status === "completed" || current.body.run?.status === "failed";
    }, 15_000, "agent tool workflow completed");
    const finished = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
    expect(finished.body.run.status, JSON.stringify(finished.body.run.error)).toBe("completed");
    expect(finished.body.run.steps.extract).toEqual({ date: "2026-01-05", zone: "A", region: "EU" });
    expect(countHits).toBe(1);
    const effectsBefore = await db.query<{ scope: string; key: string; status: string; attempts: number }>(
      `select scope, key, status, attempts from tool_effects where tenant_id = 'tenant-a' and key like $1`,
      [`${runId}:%`],
    );
    expect(effectsBefore).toHaveLength(1);
    expect(effectsBefore[0]).toMatchObject({ scope: "count_tool", status: "completed", attempts: 1 });
    expect(effectsBefore[0]!.key).toContain(":extract#1:count_tool:");

    // Simulate a crash after the provider effect committed but before the
    // workflow step checkpoint persisted: replaying extract must reuse the
    // completed effect rather than calling the provider again.
    const freshState = {
      facts: { caseId: "agent-replay-1" },
      steps: {},
      completedOps: {},
      visits: {},
      loopCounts: {},
    };
    await db.query(
      `update workflow_runs
       set status = 'running', current_step = 'extract', result = null, error = null,
           completed_at = null, cancelled_at = null, state = $2::jsonb,
           worker_lease_owner = null, worker_lease_expires_at = null
       where id = $1`,
      [runId, JSON.stringify(freshState)],
    );
    let replayed: Awaited<ReturnType<typeof call>> | null = null;
    await waitFor(async () => {
      replayed = await call("GET", `/v1/workflow-runs/${runId}`, undefined, "operator-key");
      return replayed.body.run?.status === "completed" || replayed.body.run?.status === "failed";
    }, 10_000, "replayed agent workflow completed");
    expect(replayed!.body.run.status, JSON.stringify(replayed!.body.run.error)).toBe("completed");
    expect(replayed!.body.run.steps.extract).toEqual({ date: "2026-01-05", zone: "A", region: "EU" });
    expect(countHits).toBe(1);
    expect(scripted.calls).toHaveLength(4);
    const effectsAfter = await db.query<{ key: string; status: string; attempts: number }>(
      `select key, status, attempts from tool_effects where tenant_id = 'tenant-a' and key like $1`,
      [`${runId}:%`],
    );
    expect(effectsAfter).toHaveLength(1);
    expect(effectsAfter[0]).toMatchObject({ key: effectsBefore[0]!.key, status: "completed", attempts: 1 });
  }, 90_000);
});


