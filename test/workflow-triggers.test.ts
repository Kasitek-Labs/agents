import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { nextScheduledOccurrence } from "../packages/core/src/workflows/triggers.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for workflow trigger tests");

let db: Database;
let app: FastifyInstance;
let baseUrl = "";

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "engine",
  engine: { baseUrl: "http://127.0.0.1:9", token: "engine-token", tenantId: "tenant-a" },
  model: { mode: "deterministic", apiKey: "", model: "deterministic" },
  workerId: "workflow-trigger-worker",
  rateLimitPerMinute: 20_000,
  registrationMode: "invite",
};

async function call(method: string, path: string, body?: unknown, key = "test-key") {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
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

async function createTool(name = "record_tool") {
  const created = await call("POST", "/v1/tools", {
    name,
    kind: "echo",
    inputSchema: { type: "object", properties: {} },
    config: { description: `${name} echo` },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
}

async function createWorkflow(name: string, definition: Record<string, unknown>) {
  const created = await call("POST", "/v1/workflows", { name, definition });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = created.body.workflow.id as string;
  const published = await call("POST", `/v1/workflows/${id}/publish`, { expectedRevision: 1 });
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  return id;
}

async function createActiveDeployment(name = "trigger-agent") {
  const agent = await call("POST", "/v1/agents", {
    name,
    config: { instructions: "Triggered workflow.", model: { model: "deterministic" } },
  });
  expect(agent.status, JSON.stringify(agent.body)).toBe(200);
  const deployed = await call("POST", `/v1/agents/${agent.body.id}/deploy`, {
    versionId: agent.body.versionId,
  });
  expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
  const activated = await call("POST", `/v1/agents/${agent.body.id}/activate`, {
    versionId: agent.body.versionId,
  });
  expect(activated.status, JSON.stringify(activated.body)).toBe(201);
  const deploymentId = activated.body.pointer.deploymentId as string;
  void deployed;
  return { agentId: agent.body.id as string, deploymentId };
}

function simpleWorkflow(id = "trigger-record") {
  return {
    schemaVersion: "1.0",
    id,
    entry: "record",
    steps: [
      { id: "record", kind: "tool", tool: "record_tool" },
      { id: "done", kind: "complete", result: { done: true } },
    ],
    edges: [{ from: "record", to: "done", on: "success" }],
  };
}

function waitWorkflow(id = "trigger-wait") {
  return {
    schemaVersion: "1.0",
    id,
    entry: "select",
    steps: [
      { id: "select", kind: "wait", waitFor: "input", prompt: "Waiting for browser input", timeoutMs: 120 },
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

async function createEventTrigger(input: {
  name: string;
  deploymentId: string;
  workflowId: string;
  eventName: string;
  config?: Record<string, unknown>;
}) {
  const created = await call("POST", "/v1/workflow-triggers", {
    name: input.name,
    deploymentId: input.deploymentId,
    workflowId: input.workflowId,
    kind: "event",
    config: { eventName: input.eventName, ...(input.config ?? {}) },
    servicePrincipalId: "service-scheduler",
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const triggerId = created.body.trigger.id as string;
  const activated = await call("POST", `/v1/workflow-triggers/${triggerId}/activate`, { version: 1 });
  expect(activated.status, JSON.stringify(activated.body)).toBe(200);
  return { triggerId, trigger: activated.body.trigger, version: activated.body.version };
}

async function createScheduleTrigger(input: {
  name: string;
  deploymentId: string;
  workflowId: string;
  config: Record<string, unknown>;
}) {
  const created = await call("POST", "/v1/workflow-triggers", {
    name: input.name,
    deploymentId: input.deploymentId,
    workflowId: input.workflowId,
    kind: "schedule",
    config: { timezone: "UTC", at: "09:00", ...input.config },
    servicePrincipalId: "service-scheduler",
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const triggerId = created.body.trigger.id as string;
  const activated = await call("POST", `/v1/workflow-triggers/${triggerId}/activate`, { version: 1 });
  expect(activated.status, JSON.stringify(activated.body)).toBe(200);
  return { triggerId, trigger: activated.body.trigger };
}

async function runCount(): Promise<number> {
  const row = await db.one<{ count: number }>(`select count(*)::int as count from workflow_runs`);
  return Number(row?.count ?? 0);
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
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "service-scheduler",
    role: "user",
    grants: ["agents:read", "agents:write", "workflows:run", "jobs:write"],
    apiKey: "service-scheduler-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "event-producer",
    role: "user",
    grants: ["agents:write", "workflows:trigger"],
    apiKey: "producer-key",
  });
  app = buildApp({ db, config });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
  await createTool();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-38 workflow triggers by schedule or authenticated event", () => {
  it("computes timezone-aware schedules across local date and DST transitions", () => {
    const schedule = { timezone: "America/New_York", at: "09:00" };
    // 2026-01-05 12:00Z is 08:00 local standard time; next 09:00 local is 14:00Z.
    expect(nextScheduledOccurrence(schedule, new Date("2026-01-05T12:00:00Z")).toISOString()).toBe(
      "2026-01-05T14:00:00.000Z",
    );
    // Exactly at 09:00 local advances to the next day.
    expect(nextScheduledOccurrence(schedule, new Date("2026-01-05T14:00:00Z")).toISOString()).toBe(
      "2026-01-06T14:00:00.000Z",
    );
    // Crossing the spring-forward transition: 09:00 EDT is 13:00Z, not 14:00Z.
    expect(nextScheduledOccurrence(schedule, new Date("2026-03-07T15:00:00Z")).toISOString()).toBe(
      "2026-03-08T13:00:00.000Z",
    );
    // Day-of-week filter (Monday only) skips Tuesday-Sunday.
    const mondays = { timezone: "UTC", at: "09:00", daysOfWeek: [1] };
    expect(nextScheduledOccurrence(mondays, new Date("2026-01-05T09:00:00Z")).toISOString()).toBe(
      "2026-01-12T09:00:00.000Z",
    );
  });

  it("runs one logical run per event, suppresses duplicates, versions bindings, blocks untrusted scope and revoked service identity, and stops on a declared condition", async () => {
    const workflowId = await createWorkflow("trigger-record", simpleWorkflow());
    const { deploymentId } = await createActiveDeployment();
    const { triggerId } = await createEventTrigger({
      name: "ticket-reply",
      deploymentId,
      workflowId,
      eventName: "customer.reply",
      config: { stopConditions: ["reply", "booking", "opt_out"], maxConcurrentRuns: 1 },
    });

    const delivered = await call(
      "POST",
      "/v1/workflow-trigger-events/customer.reply",
      { eventId: "evt-1", payload: { input: { caseId: "case-1" } } },
      "producer-key",
    );
    expect(delivered.status, JSON.stringify(delivered.body)).toBe(202);
    expect(delivered.body.invocation).toMatchObject({ status: "started", triggerVersion: 1 });
    expect(delivered.body.duplicate).toBe(false);
    const runId = delivered.body.runId as string;
    expect(runId).toBeTruthy();
    await waitFor(async () => (await call("GET", `/v1/workflow-runs/${runId}`)).body.run?.status === "completed", 15_000, "triggered run completed");
    const run = await call("GET", `/v1/workflow-runs/${runId}`);
    expect(run.body.run.result).toEqual({ done: true });
    expect(run.body.run.approvedIdentity.principalId).toBe("service-scheduler");
    expect(await runCount()).toBe(1);

    // Duplicate delivery returns the same invocation/run and starts no new work.
    const replay = await call(
      "POST",
      "/v1/workflow-trigger-events/customer.reply",
      { eventId: "evt-1", payload: { input: { caseId: "case-1" } } },
      "producer-key",
    );
    expect(replay.status).toBe(202);
    expect(replay.body.duplicate).toBe(true);
    expect(replay.body.invocation.id).toBe(delivered.body.invocation.id);
    expect(replay.body.runId).toBe(runId);
    expect(await runCount()).toBe(1);

    // New version binding keeps old version immutable and records triggerVersion on invocation.
    const version2 = await call("POST", `/v1/workflow-triggers/${triggerId}/versions`, {
      config: { eventName: "customer.reply", stopConditions: ["reply", "opt_out"], maxConcurrentRuns: 1 },
    });
    expect(version2.status).toBe(201);
    expect(version2.body.version).toMatchObject({ version: 2, status: "draft" });
    const activated2 = await call("POST", `/v1/workflow-triggers/${triggerId}/activate`, { version: 2 });
    expect(activated2.status).toBe(200);
    expect(activated2.body.trigger.currentVersion).toBe(2);
    const detail = await call("GET", `/v1/workflow-triggers/${triggerId}`);
    expect(detail.body.versions.map((version: any) => [version.version, version.status])).toEqual([
      [1, "superseded"],
      [2, "active"],
    ]);
    const event2 = await call(
      "POST",
      "/v1/workflow-trigger-events/customer.reply",
      { eventId: "evt-2", payload: { input: { caseId: "case-2" } } },
      "producer-key",
    );
    expect(event2.status).toBe(202);
    expect(event2.body.invocation.triggerVersion).toBe(2);
    await waitFor(async () => {
      const current = await call("GET", `/v1/workflow-runs/${event2.body.runId}`);
      return current.body.run?.status === "completed";
    }, 15_000, "version 2 event run");

    // Declared stop condition stops the trigger and blocks later events without a run.
    const stopEvent = await call(
      "POST",
      "/v1/workflow-trigger-events/customer.reply",
      { eventId: "evt-stop", payload: { stopCondition: "opt_out" } },
      "producer-key",
    );
    expect(stopEvent.status).toBe(202);
    expect(stopEvent.body.stopped).toBe(true);
    expect(stopEvent.body.invocation.status).toBe("stopped");
    const stopped = await call("GET", `/v1/workflow-triggers/${triggerId}`);
    expect(stopped.body.trigger).toMatchObject({ status: "stopped", stopCondition: "opt_out" });
    const afterStop = await call(
      "POST",
      "/v1/workflow-trigger-events/customer.reply",
      { eventId: "evt-after-stop", payload: { input: { caseId: "case-3" } } },
      "producer-key",
    );
    expect(afterStop.status).toBe(202);
    expect(afterStop.body.invocation.status).toBe("skipped_stop");
    expect(afterStop.body.runId).toBeNull();
    expect(await runCount()).toBe(2);

    // Untrusted event scope is rejected and creates no run.
    await createEventTrigger({
      name: "untrusted-trigger",
      deploymentId,
      workflowId,
      eventName: "other.event",
    });
    const untrusted = await call(
      "POST",
      "/v1/workflow-trigger-events/other.event",
      { eventId: "evt-untrusted", payload: { input: { caseId: "case-x" } }, scope: { projectId: "other-project" } },
      "producer-key",
    );
    expect(untrusted.status).toBe(403);
    expect(untrusted.body.error.code).toBe("UNTRUSTED_EVENT_SCOPE");
    expect(untrusted.body.invocation.status).toBe("blocked");
    expect(untrusted.body.invocation.detail.code).toBe("UNTRUSTED_EVENT_SCOPE");
    expect(await runCount()).toBe(2);

    // Revoked service identity blocks event execution without creating a run.
    await createEventTrigger({
      name: "billing-trigger",
      deploymentId,
      workflowId,
      eventName: "billing.event",
    });
    await db.query(
      `update principals set grants = '["agents:read","agents:write"]'::jsonb
       where id = 'service-scheduler' and tenant_id = 'tenant-a'`,
    );
    const revoked = await call(
      "POST",
      "/v1/workflow-trigger-events/billing.event",
      { eventId: "evt-revoked", payload: { input: { caseId: "case-r" } } },
      "producer-key",
    );
    expect(revoked.status).toBe(202);
    expect(revoked.body.invocation).toMatchObject({
      status: "blocked",
      detail: { code: "SERVICE_IDENTITY_REVOKED" },
    });
    expect(revoked.body.runId).toBeNull();
    expect(await runCount()).toBe(2);
  }, 120_000);

  it("fires schedules with controlled clock, is idempotent per occurrence, skips paused/missed runs and honors bounded concurrency and wait expiry", async () => {
    const workflowId = await createWorkflow("trigger-record", simpleWorkflow());
    const { deploymentId } = await createActiveDeployment();
    const { triggerId, trigger } = await createScheduleTrigger({
      name: "daily-dispatch",
      deploymentId,
      workflowId,
      config: { timezone: "UTC", at: "09:00", graceMs: 60_000, missedRunBehavior: "skip" },
    });
    const firstDue = new Date(trigger.nextRunAt as string);
    expect(firstDue.getUTCHours()).toBe(9);
    expect(firstDue.getUTCMinutes()).toBe(0);

    const firstTick = await call("POST", "/v1/workflow-triggers/tick", { now: firstDue.toISOString() });
    expect(firstTick.status).toBe(200);
    expect(firstTick.body.invocations).toHaveLength(1);
    expect(firstTick.body.invocations[0]).toMatchObject({ status: "started", triggerId });
    const firstInvocationId = firstTick.body.invocations[0].id;
    await waitFor(async () => (await call("GET", `/v1/workflow-runs/${firstTick.body.invocations[0].runId}`)).body.run?.status === "completed", 15_000, "first schedule run");
    const afterFirst = await call("GET", `/v1/workflow-triggers/${triggerId}`);
    const secondDue = new Date(afterFirst.body.trigger.nextRunAt as string);
    expect(secondDue.getTime()).toBe(firstDue.getTime() + 24 * 3600 * 1000);
    // Same controlled clock replay does not double-fire.
    const repeatTick = await call("POST", "/v1/workflow-triggers/tick", { now: firstDue.toISOString() });
    expect(repeatTick.body.invocations).toHaveLength(0);
    expect(await runCount()).toBe(1);
    expect(firstInvocationId).toBeTruthy();

    // Paused deployment skips the due run immediately and advances the schedule.
    const paused = await call("POST", `/v1/deployments/${deploymentId}/pause`, { reason: "maintenance" });
    expect(paused.status).toBe(200);
    const pausedTick = await call("POST", "/v1/workflow-triggers/tick", {
      now: new Date(secondDue.getTime() + 1000).toISOString(),
    });
    expect(pausedTick.status).toBe(200);
    expect(pausedTick.body.invocations).toHaveLength(1);
    expect(pausedTick.body.invocations[0]).toMatchObject({
      status: "skipped_paused",
      detail: { reason: "DEPLOYMENT_PAUSED" },
    });
    const afterPaused = await call("GET", `/v1/workflow-triggers/${triggerId}`);
    const thirdDue = new Date(afterPaused.body.trigger.nextRunAt as string);
    expect(thirdDue.getTime()).toBe(secondDue.getTime() + 24 * 3600 * 1000);
    // Resume does not silently backfill the skipped occurrence.
    const resumed = await call("POST", `/v1/deployments/${deploymentId}/resume`, {});
    expect(resumed.status).toBe(200);
    const resumeTick = await call("POST", "/v1/workflow-triggers/tick", {
      now: new Date(secondDue.getTime() + 3600 * 1000).toISOString(),
    });
    expect(resumeTick.body.invocations).toHaveLength(0);
    expect(await runCount()).toBe(1);

    // Missed-run behavior "skip" records missed invocations without runs.
    const skipDue = thirdDue;
    const skippedTick = await call("POST", "/v1/workflow-triggers/tick", {
      now: new Date(skipDue.getTime() + 25 * 3600 * 1000).toISOString(),
    });
    const skipInvocations = skippedTick.body.invocations as Array<Record<string, any>>;
    expect(skipInvocations.length).toBeGreaterThanOrEqual(1);
    expect(skipInvocations.every((entry) => entry.status === "missed")).toBe(true);
    expect(await runCount()).toBe(1);

    // Explicit missed-run behavior "catch_up_once" runs at most one missed occurrence.
    const catchUpTrigger = await createScheduleTrigger({
      name: "catchup-dispatch",
      deploymentId,
      workflowId,
      config: { timezone: "UTC", at: "10:00", graceMs: 1000, missedRunBehavior: "catch_up_once" },
    });
    const catchUpDue = new Date(catchUpTrigger.trigger.nextRunAt as string);
    const catchUpTick = await call("POST", "/v1/workflow-triggers/tick", {
      now: new Date(catchUpDue.getTime() + 25 * 3600 * 1000).toISOString(),
    });
    const catchUpInvocations = (catchUpTick.body.invocations as Array<Record<string, any>>)
      .filter((entry) => entry.triggerId === catchUpTrigger.triggerId);
    expect(catchUpInvocations.filter((entry) => entry.status === "started")).toHaveLength(1);
    expect(catchUpInvocations.find((entry) => entry.status === "started")?.detail.missed).toBe(true);
    expect(catchUpInvocations.some((entry) => entry.status === "missed")).toBe(true);
    await waitFor(async () => {
      const runId = catchUpInvocations.find((entry) => entry.status === "started")?.runId;
      const current = await call("GET", `/v1/workflow-runs/${runId}`);
      return current.body.run?.status === "completed";
    }, 15_000, "catch-up run");
    expect(await runCount()).toBe(2);

    // Wait expiry + bounded concurrency on an event trigger: missing browser input routes to timeout,
    // concurrent event is skipped, and a later event can run after expiry.
    const waitWorkflowId = await createWorkflow("trigger-wait", waitWorkflow());
    const waitingDeployment = await createActiveDeployment("trigger-wait-agent");
    const { triggerId: waitTriggerId } = await createEventTrigger({
      name: "wait-trigger",
      deploymentId: waitingDeployment.deploymentId,
      workflowId: waitWorkflowId,
      eventName: "case.ready",
      config: { maxConcurrentRuns: 1, stopConditions: ["reply"] },
    });
    const first = await call(
      "POST",
      "/v1/workflow-trigger-events/case.ready",
      { eventId: "wait-1", payload: { input: { caseId: "wait-case-1" } } },
      "producer-key",
    );
    expect(first.status).toBe(202);
    const waitingRunId = first.body.runId as string;
    await waitFor(async () => (await call("GET", `/v1/workflow-runs/${waitingRunId}`)).body.run?.status === "waiting", 15_000, "waiting triggered run");
    const concurrent = await call(
      "POST",
      "/v1/workflow-trigger-events/case.ready",
      { eventId: "wait-2", payload: { input: { caseId: "wait-case-2" } } },
      "producer-key",
    );
    expect(concurrent.status).toBe(202);
    expect(concurrent.body.invocation).toMatchObject({
      status: "skipped_concurrency",
      detail: { activeRuns: 1, maxConcurrentRuns: 1 },
    });
    expect(concurrent.body.runId).toBeNull();
    // Missing input expires deterministically via timeout branch and frees the concurrency slot.
    await new Promise((resolve) => setTimeout(resolve, 160));
    const expired = await call("GET", `/v1/workflow-runs/${waitingRunId}`);
    expect(expired.body.run.status).toBe("completed");
    expect(expired.body.run.result).toEqual({ expired: true });
    expect(expired.body.run.steps.record).toBeUndefined();
    const afterExpiry = await call(
      "POST",
      "/v1/workflow-trigger-events/case.ready",
      { eventId: "wait-3", payload: { input: { caseId: "wait-case-3" } } },
      "producer-key",
    );
    expect(afterExpiry.status).toBe(202);
    expect(afterExpiry.body.invocation.status).toBe("started");
    expect(afterExpiry.body.invocation.triggerId).toBe(waitTriggerId);
    const thirdRunId = afterExpiry.body.runId as string;
    // Stop condition from an event cancels the active run immediately.
    await waitFor(async () => (await call("GET", `/v1/workflow-runs/${thirdRunId}`)).body.run?.status === "waiting", 15_000, "second waiting run");
    const stop = await call(
      "POST",
      "/v1/workflow-trigger-events/case.ready",
      { eventId: "wait-stop", payload: { stopCondition: "reply" } },
      "producer-key",
    );
    expect(stop.status).toBe(202);
    expect(stop.body.stopped).toBe(true);
    expect(stop.body.cancelledRunIds).toContain(thirdRunId);
    const cancelled = await call("GET", `/v1/workflow-runs/${thirdRunId}`);
    expect(cancelled.body.run.status).toBe("cancelled");
  }, 150_000);
});
