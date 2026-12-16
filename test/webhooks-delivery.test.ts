import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { webhookSignature } from "../packages/core/src/webhooks.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for webhook delivery tests");

let db: Database;
let app: FastifyInstance;
let baseUrl = "";
let mockServer: ReturnType<typeof createServer>;
let mockUrl = "";

interface ReceivedWebhook {
  path: string;
  eventId: string;
  eventType: string;
  keyId: string;
  signature: string;
  signatureValid: boolean;
  previousKeyId: string;
  previousSignature: string;
  previousSignatureValid: boolean;
  attempt: string;
  body: string;
  duplicate: boolean;
}

const secretsByKey = new Map<string, string>();
const received: ReceivedWebhook[] = [];
const processedByPath = new Map<string, Set<string>>();
const processedCounts = new Map<string, number>();
const flakyCounts = new Map<string, number>();
let businessHits = 0;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { mode: "deterministic", apiKey: "", model: "deterministic" },
  workerId: "webhook-test-worker",
  rateLimitPerMinute: 20_000,
  registrationMode: "invite",
  secretsKey: "webhook-test-secrets-key-32chars",
};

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

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 15_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function createTool(name: string, url: string, method = "POST", retry?: Record<string, unknown>, idempotencyHeader?: string) {
  const created = await call("POST", "/v1/tools", {
    name,
    kind: "http",
    inputSchema: { type: "object", properties: { caseId: { type: "string" } } },
    url,
    method,
    risk: method === "GET" ? "read" : "write",
    allowedHosts: ["127.0.0.1"],
    ...(retry ? { retry } : {}),
    ...(idempotencyHeader ? { idempotencyHeader } : {}),
    config: { timeoutMs: 2000 },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
}

async function createPublishedWorkflow(name: string, toolName: string) {
  const created = await call("POST", "/v1/workflows", {
    name,
    definition: {
      schemaVersion: "1.0",
      id: name,
      entry: "record",
      steps: [
        { id: "record", kind: "tool", tool: toolName },
        { id: "done", kind: "complete", result: { done: true } },
      ],
      edges: [{ from: "record", to: "done", on: "success" }],
    },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const workflowId = created.body.workflow.id as string;
  const published = await call("POST", `/v1/workflows/${workflowId}/publish`, { expectedRevision: 1 });
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  return workflowId;
}

async function startWorkflowRun(workflowId: string, expectTerminal: "completed" | "failed") {
  const started = await call("POST", "/v1/workflow-runs", {
    workflowId,
    input: { caseId: `case-${Date.now()}-${Math.random()}` },
  });
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  const runId = started.body.run.id as string;
  await waitFor(async () => {
    const current = await call("GET", `/v1/workflow-runs/${runId}`);
    return current.body.run?.status === expectTerminal;
  }, 15_000, `workflow run ${expectTerminal}`);
  return runId;
}

async function createEndpoint(input: {
  name: string;
  url: string;
  eventFilters: string[];
  maxAttempts?: number;
  timeoutMs?: number;
  retryBackoffMs?: number;
  allowedHosts?: string[];
}, key = "test-key") {
  const created = await call(
    "POST",
    "/v1/webhook-endpoints",
    {
      name: input.name,
      url: input.url,
      allowedHosts: input.allowedHosts ?? ["127.0.0.1"],
      eventFilters: input.eventFilters,
      maxAttempts: input.maxAttempts ?? 3,
      timeoutMs: input.timeoutMs ?? 1000,
      retryBackoffMs: input.retryBackoffMs ?? 50,
    },
    key,
  );
  if (created.status === 201) {
    secretsByKey.set(created.body.signingKeyId, created.body.signingSecret);
  }
  return created;
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  mockServer = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const path = new URL(request.url || "/", "http://local").pathname;
      const rawBody = Buffer.concat(chunks).toString("utf8");
      if (path === "/business-job") {
        businessHits += 1;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jobId: "job-1", businessHits }));
        return;
      }
      if (path === "/fail-job") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "invalid job" }));
        return;
      }
      const header = (name: string) => {
        const value = request.headers[name];
        return Array.isArray(value) ? value[0] ?? "" : String(value ?? "");
      };
      const keyId = header("x-kasitek-signature-key");
      const signature = header("x-kasitek-signature");
      const secret = secretsByKey.get(keyId);
      const signatureValid = secret ? webhookSignature(secret, rawBody) === signature : false;
      const previousKeyId = header("x-kasitek-signature-key-previous");
      const previousSignature = header("x-kasitek-signature-previous");
      const previousSecret = previousKeyId ? secretsByKey.get(previousKeyId) : undefined;
      const previousSignatureValid = previousSecret
        ? webhookSignature(previousSecret, rawBody) === previousSignature
        : false;
      const eventId = header("x-kasitek-event-id");
      const seen = processedByPath.get(path) ?? new Set<string>();
      const duplicate = seen.has(eventId);
      if (!duplicate) {
        seen.add(eventId);
        processedByPath.set(path, seen);
        processedCounts.set(path, (processedCounts.get(path) ?? 0) + 1);
      }
      received.push({
        path,
        eventId,
        eventType: header("x-kasitek-event-type"),
        keyId,
        signature,
        signatureValid,
        previousKeyId,
        previousSignature,
        previousSignatureValid,
        attempt: header("x-kasitek-attempt"),
        body: rawBody,
        duplicate,
      });
      if (path === "/flaky") {
        const count = (flakyCounts.get(eventId) ?? 0) + 1;
        flakyCounts.set(eventId, count);
        if (count === 1) {
          // Receiver processed the event, but lost its acknowledgement.
          request.socket.destroy();
          return;
        }
      }
      if (path === "/always-fail") {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "unavailable" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ received: true, duplicate }));
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const address = mockServer.address() as { port: number };
  mockUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  secretsByKey.clear();
  received.length = 0;
  processedByPath.clear();
  processedCounts.clear();
  flakyCounts.clear();
  businessHits = 0;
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
    principalId: "builder-a",
    role: "user",
    grants: ["agents:read", "agents:write"],
    apiKey: "builder-key",
  });
  app = buildApp({ db, config });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  for (const endpoint of [...secretsByKey.keys()]) void endpoint;
  if (app) await app.close();
  if (mockServer) await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  if (db) await db.pool.end();
});

describe("AGT-60 signed outbound webhooks, filtering, rotation and replay", () => {
  it("retries a lost acknowledgement with a stable event ID and valid signature, exhausts retry budgets, and records one processed event", async () => {
    const forbidden = await createEndpoint(
      { name: "builder-denied", url: `${mockUrl}/hook`, eventFilters: ["workflow.run.completed"] },
      "builder-key",
    );
    expect(forbidden.status).toBe(403);
    const unsafe = await createEndpoint({
      name: "unsafe-url",
      url: `${mockUrl}/hook`,
      eventFilters: ["workflow.run.completed"],
      allowedHosts: [],
    });
    expect(unsafe.status).toBe(400);
    expect(unsafe.body.error.code).toBe("INVALID_WEBHOOK_URL");

    const created = await createEndpoint({
      name: "flaky-receiver",
      url: `${mockUrl}/flaky`,
      eventFilters: ["workflow.run.completed"],
      maxAttempts: 3,
      timeoutMs: 400,
      retryBackoffMs: 50,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const endpointId = created.body.endpoint.id as string;
    expect(created.body.signingSecret).toMatch(/^whsec_/);
    expect(created.body.signingKeyId).toMatch(/^whk_/);
    expect(created.body.endpoint).toMatchObject({
      status: "active",
      eventFilters: ["workflow.run.completed"],
      maxAttempts: 3,
      timeoutMs: 400,
      retryBackoffMs: 50,
      activeKeyId: created.body.signingKeyId,
    });
    const list = await call("GET", "/v1/webhook-endpoints");
    expect(JSON.stringify(list.body)).not.toContain(created.body.signingSecret);

    const baseNow = new Date("2026-01-05T12:00:00.000Z");
    const testDelivery = await call(
      "POST",
      `/v1/webhook-endpoints/${endpointId}/test`,
      { now: baseNow.toISOString() },
    );
    expect(testDelivery.status, JSON.stringify(testDelivery.body)).toBe(200);
    const eventId = testDelivery.body.event.id as string;
    expect(testDelivery.body.delivery).toMatchObject({
      endpointId,
      eventId,
      eventType: "webhook.test",
      status: "retrying",
      attempts: 1,
      maxAttempts: 3,
      lastError: expect.any(String),
    });
    const nextAttemptAt = testDelivery.body.delivery.nextAttemptAt as string;
    expect(Date.parse(nextAttemptAt)).toBe(baseNow.getTime() + 50);
    expect(received.filter((entry) => entry.eventId === eventId)).toHaveLength(1);

    const dispatched = await call("POST", "/v1/webhook-deliveries/dispatch", { now: nextAttemptAt });
    expect(dispatched.status, JSON.stringify(dispatched.body)).toBe(200);
    const completed = dispatched.body.processed.find((entry: any) => entry.eventId === eventId);
    expect(completed).toMatchObject({ status: "delivered", attempts: 2, lastStatusCode: 200 });
    const attempts = received.filter((entry) => entry.eventId === eventId);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.eventId).toBe(attempts[1]!.eventId);
    expect(attempts[0]!.body).toBe(attempts[1]!.body);
    expect(attempts[0]!.signatureValid).toBe(true);
    expect(attempts[1]!.signatureValid).toBe(true);
    expect(attempts[0]!.keyId).toBe(created.body.signingKeyId);
    expect(attempts[1]!.keyId).toBe(created.body.signingKeyId);
    expect(attempts[0]!.signature).toBe(attempts[1]!.signature);
    expect(attempts[0]!.attempt).toBe("1");
    expect(attempts[1]!.attempt).toBe("2");
    expect(attempts[1]!.duplicate).toBe(true);
    expect(processedCounts.get("/flaky")).toBe(1);

    const delivery = await call("GET", `/v1/webhook-deliveries/${testDelivery.body.delivery.id}`);
    expect(delivery.status).toBe(200);
    expect(delivery.body.delivery).toMatchObject({
      status: "delivered",
      attempts: 2,
      maxAttempts: 3,
      lastStatusCode: 200,
    });
    expect(delivery.body.delivery.attemptLog).toHaveLength(2);
    expect(delivery.body.delivery.attemptLog[0]).toMatchObject({ attempt: 1, statusCode: null });
    expect(delivery.body.delivery.attemptLog[1]).toMatchObject({ attempt: 2, statusCode: 200 });

    // Retry budget exhaustion: a receiver returning 503 is attempted at most maxAttempts.
    const alwaysFail = await createEndpoint({
      name: "always-fail",
      url: `${mockUrl}/always-fail`,
      eventFilters: ["workflow.run.completed"],
      maxAttempts: 2,
      timeoutMs: 300,
      retryBackoffMs: 10,
    });
    expect(alwaysFail.status).toBe(201);
    const failNow = new Date("2026-01-05T13:00:00.000Z");
    const failTest = await call(
      "POST",
      `/v1/webhook-endpoints/${alwaysFail.body.endpoint.id}/test`,
      { now: failNow.toISOString() },
    );
    expect(failTest.body.delivery).toMatchObject({ status: "retrying", attempts: 1, maxAttempts: 2 });
    const failDead = await call("POST", "/v1/webhook-deliveries/dispatch", {
      now: failTest.body.delivery.nextAttemptAt,
    });
    const dead = failDead.body.processed.find((entry: any) => entry.id === failTest.body.delivery.id);
    expect(dead).toMatchObject({ status: "dead", attempts: 2, lastStatusCode: 503 });
    const future = new Date("2026-01-05T14:00:00.000Z");
    const noMore = await call("POST", "/v1/webhook-deliveries/dispatch", { now: future.toISOString() });
    expect(noMore.body.processed).toHaveLength(0);
    expect(received.filter((entry) => entry.eventId === failTest.body.event.id)).toHaveLength(2);
  }, 90_000);

  it("delivers only subscribed events, stops inactive endpoints, rotates signing keys, and audits replay without invoking the business tool again", async () => {
    await createTool("business_job", `${mockUrl}/business-job`, "POST", { mode: "deduplicated", maxAttempts: 1 }, "idempotency-key");
    await createTool("failing_job", `${mockUrl}/fail-job`, "GET");
    const bookingWorkflow = await createPublishedWorkflow("booking-flow", "business_job");
    const failingWorkflow = await createPublishedWorkflow("failing-flow", "failing_job");

    const completedEndpoint = await createEndpoint({
      name: "completed-only",
      url: `${mockUrl}/hook`,
      eventFilters: ["workflow.run.completed"],
    });
    const failedEndpoint = await createEndpoint({
      name: "failed-only",
      url: `${mockUrl}/hook`,
      eventFilters: ["workflow.run.failed", "workflow.approval.decided"],
    });
    const rotateEndpoint = await createEndpoint({
      name: "rotate-endpoint",
      url: `${mockUrl}/rotate-hook`,
      eventFilters: ["workflow.run.completed"],
    });
    expect(completedEndpoint.status).toBe(201);
    expect(failedEndpoint.status).toBe(201);
    expect(rotateEndpoint.status).toBe(201);

    const completedRunId = await startWorkflowRun(bookingWorkflow, "completed");
    expect(businessHits).toBe(1);
    const failedRunId = await startWorkflowRun(failingWorkflow, "failed");

    const completedDeliveries = await call(
      "GET",
      `/v1/webhook-deliveries?endpointId=${completedEndpoint.body.endpoint.id}`,
    );
    expect(completedDeliveries.body.deliveries).toHaveLength(1);
    const completedDelivery = completedDeliveries.body.deliveries[0];
    expect(completedDelivery).toMatchObject({
      eventType: "workflow.run.completed",
      status: "pending",
      attempts: 0,
    });
    const failedDeliveries = await call(
      "GET",
      `/v1/webhook-deliveries?endpointId=${failedEndpoint.body.endpoint.id}`,
    );
    expect(failedDeliveries.body.deliveries).toHaveLength(1);
    const failedDelivery = failedDeliveries.body.deliveries[0];
    expect(failedDelivery).toMatchObject({ eventType: "workflow.run.failed", status: "pending" });
    // Unsubscribed events stay absent: no failed event delivery on completed-only endpoint.
    expect(completedDeliveries.body.deliveries.some((entry: any) => entry.eventType === "workflow.run.failed")).toBe(false);
    expect(failedDeliveries.body.deliveries.some((entry: any) => entry.eventType === "workflow.run.completed")).toBe(false);

    const dispatchNow = new Date(Date.now() + 5_000).toISOString();
    const dispatched = await call("POST", "/v1/webhook-deliveries/dispatch", { now: dispatchNow });
    expect(dispatched.status, JSON.stringify(dispatched.body)).toBe(200);
    expect(
      dispatched.body.processed.some(
        (entry: any) => entry.id === completedDelivery.id && entry.status === "delivered",
      ),
    ).toBe(true);
    expect(
      dispatched.body.processed.some(
        (entry: any) => entry.id === failedDelivery.id && entry.status === "delivered",
      ),
    ).toBe(true);
    const completedReceipts = received.filter((entry) => entry.eventType === "workflow.run.completed");
    expect(completedReceipts).toHaveLength(2); // completed-only + rotate-endpoint
    expect(completedReceipts.every((entry) => entry.signatureValid)).toBe(true);
    expect(completedReceipts.every((entry) => entry.eventId === completedDelivery.eventId)).toBe(true);
    expect(completedReceipts.some((entry) => entry.eventType === "workflow.run.failed")).toBe(false);
    const failedReceipts = received.filter((entry) => entry.eventType === "workflow.run.failed");
    expect(failedReceipts).toHaveLength(1);
    expect(failedReceipts[0]!.eventId).toBe(failedDelivery.eventId);
    expect(failedReceipts[0]!.signatureValid).toBe(true);
    const completedEventBody = JSON.parse(completedReceipts[0]!.body);
    expect(completedEventBody).toMatchObject({
      id: completedDelivery.eventId,
      type: "workflow.run.completed",
      schemaVersion: "1.0",
      data: {
        workflowRunId: completedRunId,
        status: "completed",
      },
    });

    // Replay the stored notification: same event ID/body, no new event, no business tool call.
    const eventCountBefore = await db.one<{ count: number }>(`select count(*)::int as count from webhook_events`);
    const runCountBefore = await db.one<{ count: number }>(`select count(*)::int as count from workflow_runs`);
    const replay = await call(
      "POST",
      `/v1/webhook-deliveries/${completedDelivery.id}/replay`,
      { now: new Date(Date.now() + 6_000).toISOString() },
    );
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.delivery).toMatchObject({
      eventId: completedDelivery.eventId,
      status: "delivered",
      attempts: 1,
      replayCount: 1,
    });
    const afterReplay = received.filter(
      (entry) => entry.path === "/hook" && entry.eventId === completedDelivery.eventId,
    );
    expect(afterReplay).toHaveLength(2);
    expect(afterReplay[0]!.body).toBe(afterReplay[1]!.body);
    expect(afterReplay[0]!.signatureValid).toBe(true);
    expect(afterReplay[1]!.signatureValid).toBe(true);
    expect(afterReplay[1]!.duplicate).toBe(true);
    expect(businessHits).toBe(1);
    expect(Number((await db.one<{ count: number }>(`select count(*)::int as count from webhook_events`))?.count)).toBe(
      Number(eventCountBefore?.count),
    );
    expect(Number((await db.one<{ count: number }>(`select count(*)::int as count from workflow_runs`))?.count)).toBe(
      Number(runCountBefore?.count),
    );
    const audit = await db.query<{ action: string; resource_id: string }>(
      `select action, resource_id from audit_log where action = 'webhook_delivery.replay' and resource_id = $1`,
      [completedDelivery.id],
    );
    expect(audit).toHaveLength(1);

    // Signing key rotation: new secret/secret shown once, new deliveries signed with new key.
    const oldSecret = rotateEndpoint.body.signingSecret as string;
    const oldKeyId = rotateEndpoint.body.signingKeyId as string;
    const rotated = await call(
      "POST",
      `/v1/webhook-endpoints/${rotateEndpoint.body.endpoint.id}/rotate-key`,
      { graceSeconds: 120 },
    );
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
    const newSecret = rotated.body.signingSecret as string;
    const newKeyId = rotated.body.signingKeyId as string;
    expect(newSecret).not.toBe(oldSecret);
    expect(newKeyId).not.toBe(oldKeyId);
    secretsByKey.set(newKeyId, newSecret);
    expect(rotated.body.endpoint).toMatchObject({
      activeKeyId: newKeyId,
      previousKeyId: oldKeyId,
    });
    expect(rotated.body.endpoint.previousKeyExpiresAt).toBeTruthy();
    const listed = await call("GET", "/v1/webhook-endpoints");
    expect(JSON.stringify(listed.body)).not.toContain(oldSecret);
    expect(JSON.stringify(listed.body)).not.toContain(newSecret);
    const rotatedTest = await call(
      "POST",
      `/v1/webhook-endpoints/${rotated.body.endpoint.id}/test`,
      { now: new Date(Date.now() + 7_000).toISOString() },
    );
    expect(rotatedTest.status).toBe(200);
    const rotatedReceipt = received.find((entry) => entry.eventId === rotatedTest.body.event.id);
    expect(rotatedReceipt).toMatchObject({
      keyId: newKeyId,
      signatureValid: true,
      previousKeyId: oldKeyId,
      previousSignatureValid: true,
    });

    // Inactive endpoint stops delivery: pending retry is cancelled, replay is refused, and new events create no deliveries.
    const inactiveEndpoint = await createEndpoint({
      name: "inactive-endpoint",
      url: `${mockUrl}/flaky`,
      eventFilters: ["workflow.run.completed"],
      maxAttempts: 3,
      timeoutMs: 300,
      retryBackoffMs: 50,
    });
    expect(inactiveEndpoint.status).toBe(201);
    const pendingTest = await call(
      "POST",
      `/v1/webhook-endpoints/${inactiveEndpoint.body.endpoint.id}/test`,
      { now: new Date(Date.now() + 8_000).toISOString() },
    );
    expect(pendingTest.body.delivery.status).toBe("retrying");
    const deactivated = await call(
      "POST",
      `/v1/webhook-endpoints/${inactiveEndpoint.body.endpoint.id}/deactivate`,
      {},
    );
    expect(deactivated.status).toBe(200);
    expect(deactivated.body.endpoint.status).toBe("inactive");
    const cancelledDelivery = await call("GET", `/v1/webhook-deliveries/${pendingTest.body.delivery.id}`);
    expect(cancelledDelivery.body.delivery).toMatchObject({
      status: "cancelled",
      lastError: "endpoint_inactive",
    });
    const afterDeactivateDispatch = await call("POST", "/v1/webhook-deliveries/dispatch", {
      now: new Date(Date.now() + 9_000).toISOString(),
    });
    expect(
      afterDeactivateDispatch.body.processed.some(
        (entry: any) => entry.id === pendingTest.body.delivery.id,
      ),
    ).toBe(false);
    expect(received.filter((entry) => entry.eventId === pendingTest.body.event.id)).toHaveLength(1);
    expect(
      (await call("POST", `/v1/webhook-endpoints/${inactiveEndpoint.body.endpoint.id}/test`, {})).body.error.code,
    ).toBe("ENDPOINT_INACTIVE");
    expect(
      (await call("POST", `/v1/webhook-deliveries/${pendingTest.body.delivery.id}/replay`, {})).body.error.code,
    ).toBe("ENDPOINT_INACTIVE");
    const businessBeforeSecondRun = businessHits;
    const secondCompletedRun = await startWorkflowRun(bookingWorkflow, "completed");
    expect(secondCompletedRun).toBeTruthy();
    expect(businessHits).toBe(businessBeforeSecondRun + 1);
    const inactiveDeliveries = await call(
      "GET",
      `/v1/webhook-deliveries?endpointId=${inactiveEndpoint.body.endpoint.id}`,
    );
    expect(inactiveDeliveries.body.deliveries).toHaveLength(1);
    expect(inactiveDeliveries.body.deliveries[0].id).toBe(pendingTest.body.delivery.id);
    expect(failedRunId).toBeTruthy();
  }, 120_000);
});
