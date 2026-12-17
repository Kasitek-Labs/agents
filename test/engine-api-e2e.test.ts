import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ReplayCrashError,
  createScriptedModelAdapter,
  type ModelProviderPort,
} from "@kasitek/runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { LocalRunExecutor } from "../packages/core/src/executor.js";
import {
  createEngineClient,
  createEngineClientForTenant,
  EngineWorker,
} from "../packages/core/src/engine-executor.js";
import { EngineDispatcher } from "../packages/core/src/engine-dispatcher.js";
import { WorkerCrashError } from "../packages/core/src/run-executor.js";
import { ApprovalDispatcher } from "../packages/core/src/approval-dispatcher.js";
import { PgToolEffectStore, getToolEffect } from "../packages/core/src/tool-effects.js";
import { toolDefinition } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig, ToolConfig } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for engine API tests");

const engineBinary = join(process.cwd(), "..", "execution", "target", "debug", "kasitek-execution-server");
const engineRequired = process.env.ENGINE_BINARY_REQUIRED === "true";
if (!existsSync(engineBinary) && engineRequired) {
  throw new Error(`engine binary is required: ${engineBinary}`);
}

const token = "api-e2e-token";
const tenant = "tenant-engine-api";

const suite = existsSync(engineBinary) ? describe : describe.skip;

let engine: ChildProcess;
let engineDirectory: string;
let engineUrl: string;
let db: Database;
let app: FastifyInstance;
let currentModel: ModelProviderPort;

const config = (): ServerConfig => ({
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: tenant,
  principalId: "principal-engine",
  executionMode: "engine",
  model: { apiKey: "", model: "scripted" },
  workerId: "engine-api-worker",
  rateLimitPerMinute: 10_000,
  engine: { baseUrl: engineUrl, token, tenantId: tenant },
});

async function waitForEngine(): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      const response = await fetch(`${engineUrl}/health`);
      if (response.ok) return;
    } catch {
      // starting
    }
    await sleep(100);
  }
  throw new Error(`engine did not become healthy: ${engineUrl}`);
}

async function request(
  method: string,
  url: string,
  payload?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload } : {}),
    headers: { authorization: "Bearer test-key", ...headers },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function createAgent(name: string, agentConfig: AgentVersionConfig) {
  const created = await request("POST", "/v1/agents", { name, config: agentConfig });
  expect(created.status).toBe(200);
  const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {});
  expect(deployed.status).toBe(200);
  return { agentId: created.body.id as string, deploymentId: deployed.body.id as string };
}

async function createConversation(deploymentId: string): Promise<string> {
  const created = await request("POST", "/v1/sessions", { deploymentId });
  expect(created.status).toBe(200);
  return created.body.id as string;
}

async function dispatchAndWork(): Promise<void> {
  const dispatcher = new EngineDispatcher(
    db,
    (tenantId) => createEngineClientForTenant(config(), tenantId),
    "api-e2e-dispatcher",
  );
  expect(await dispatcher.runOnce()).toBe(true);
  const executor = new LocalRunExecutor({
    db,
    config: config(),
    modelFactory: () => currentModel,
  });
  const worker = new EngineWorker(
    createEngineClient(config()),
    db,
    executor,
    "api-e2e-worker",
  );
  await worker.runOnce();
}

async function dispatchApproval(): Promise<void> {
  const dispatcher = new ApprovalDispatcher(
    db,
    (tenantId) => createEngineClientForTenant(config(), tenantId),
    "api-e2e-approval-dispatcher",
  );
  expect(await dispatcher.runOnce()).toBe(true);
}

async function waitForRun(runId: string, expected: string): Promise<Record<string, any>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await request("GET", `/v1/runs/${runId}`);
    if (result.body.run.status === expected) return result.body;
    await sleep(50);
  }
  const latest = await request("GET", `/v1/runs/${runId}`);
  throw new Error(`run ${runId} did not reach ${expected}; last ${latest.body.run.status}`);
}

beforeAll(async () => {
  if (!existsSync(engineBinary)) return;
  engineDirectory = await mkdtemp(join(tmpdir(), "engine-api-"));
  const port = 23_000 + Math.floor(Math.random() * 10_000);
  engineUrl = `http://127.0.0.1:${port}`;
  const { DATABASE_URL: _serverDatabase, ...baseEnv } = process.env;
  engine = spawn(engineBinary, [], {
    env: {
      ...baseEnv,
      ENGINE_ADDR: `127.0.0.1:${port}`,
      ENGINE_DB: join(engineDirectory, "engine.sqlite"),
      ENGINE_AUTH_TOKEN: token,
      ENGINE_TENANT_ID: tenant,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await waitForEngine();
  db = createDatabase(databaseUrl);
  await migrate(db);
});

afterEach(async () => {
  if (app) {
    await app.close();
    app = undefined as never;
  }
});

afterAll(async () => {
  if (engine) {
    engine.kill("SIGTERM");
    await rm(engineDirectory, { recursive: true, force: true });
  }
  if (db) await db.pool.end();
});

async function startApp(turns: Parameters<typeof createScriptedModelAdapter>[0]) {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: tenant,
    principalId: "principal-engine",
    apiKey: "test-key",
    grants: ["tools:echo"],
    role: "admin",
  });
  currentModel = createScriptedModelAdapter(turns);
  app = buildApp({
    db,
    config: config(),
    modelFactory: () => currentModel,
  });
  await app.ready();
}

suite("public API engine mode", () => {
  it("submits, streams, and completes a run through the engine", async () => {
    await startApp([{ content: "engine api result" }]);
    const { deploymentId } = await createAgent("engine-api-agent", {
      instructions: "Answer.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const submitted = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "run through engine",
    });
    expect(submitted.status).toBe(200);
    expect(submitted.body.runStatus).toBe("queued");

    await dispatchAndWork();
    const run = await waitForRun(submitted.body.runId, "completed");
    expect(run.run.output.output).toBe("engine api result");

    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const controller = new AbortController();
    const stream = await fetch(
      `http://127.0.0.1:${address.port}/v1/runs/${submitted.body.runId}/events/stream`,
      { headers: { authorization: "Bearer test-key" }, signal: controller.signal },
    );
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: run.completed")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    controller.abort();
    expect(text).toContain("event: run.completed");

    const execution = await createEngineClient(config()).get(submitted.body.runId);
    expect(execution.status).toBe("completed");
    expect(execution.input).toMatchObject({ runId: submitted.body.runId });
    expect((execution.input as { traceparent?: string }).traceparent).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
    );
  });

  it("approves a waiting run through the public API and resumes the engine", async () => {
    await startApp([
      { toolCalls: [{ callId: "approve", name: "charge", arguments: { amount: 5 } }] },
      { content: "approved through api" },
    ]);
    const tool: ToolConfig = {
      name: "charge",
      description: "Charge",
      kind: "echo",
      inputSchema: { type: "object", properties: { amount: { type: "number" } } },
      requiresApproval: true,
    };
    const { deploymentId } = await createAgent("engine-approval-agent", {
      instructions: "Charge once.",
      model: { model: "scripted" },
      tools: [tool],
    });
    const conversationId = await createConversation(deploymentId);
    const submitted = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "charge",
    });
    await dispatchAndWork();
    await waitForRun(submitted.body.runId, "waiting");

    const approved = await request("POST", `/v1/runs/${submitted.body.runId}/approve`, {
      approved: true,
    });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe("resuming");
    await dispatchApproval();

    const executor = new LocalRunExecutor({
      db,
      config: config(),
      modelFactory: () => currentModel,
    });
    const worker = new EngineWorker(createEngineClient(config()), db, executor, "api-e2e-worker-2");
    await worker.runOnce();
    const run = await waitForRun(submitted.body.runId, "completed");
    expect(run.run.output.output).toBe("approved through api");
  });

  it("recalls managed memory through the engine and drops a forgotten preference across worker recovery", async () => {
    await startApp([]);
    process.env.ENGINE_MEMORY_DB_URL = databaseUrl!;
    await db.query(
      `insert into secret_refs(id, tenant_id, name, provider, reference)
       values ('sec-engine-memory', $1, 'engine-memory-url', 'env', 'ENGINE_MEMORY_DB_URL')`,
      [tenant],
    );
    const store = await request("POST", "/v1/memory/stores", {
      name: "engine-memory",
      kind: "postgres",
      secretRef: "sec-engine-memory",
    });
    expect(store.status, JSON.stringify(store.body)).toBe(201);
    const category = await request("POST", "/v1/memory/categories", {
      categoryId: "appointment-preferences",
      version: 1,
      schema: {
        id: "slot-v1",
        type: "object",
        fields: {
          weekday: { type: "enum", values: ["monday", "tuesday", "wednesday", "thursday", "friday"] },
          period: { type: "enum", values: ["morning", "afternoon", "evening"] },
          timeZone: { type: "timeZone" },
        },
      },
      subjects: ["customer"],
      keys: { "preferred-slot": { schema: "slot-v1", cardinality: "single" } },
      retentionDays: 90,
      recall: { maxEntries: 4, maxTokens: 400 },
      searchableFields: { "preferred-slot": ["weekday", "period", "timeZone"] },
    });
    expect(category.status, JSON.stringify(category.body)).toBe(201);
    const binding = await request("POST", "/v1/memory/bindings", {
      name: "engine-memory-binding",
      storeId: store.body.store.id,
      categories: [{ categoryId: "appointment-preferences", version: 1 }],
      allowedModes: ["exact", "lexical"],
      defaultMode: "lexical",
      outage: "fail",
      required: true,
      limits: { maxEntries: 4, maxTokens: 400 },
    });
    expect(binding.status, JSON.stringify(binding.body)).toBe(201);
    const remembered = await request(
      "POST",
      "/v1/memory/records",
      {
        storeId: store.body.store.id,
        subject: { type: "customer", id: "c-engine" },
        categoryId: "appointment-preferences",
        key: "preferred-slot",
        value: { weekday: "friday", period: "morning", timeZone: "Africa/Johannesburg" },
        source: { type: "conversation-event", id: "engine-evt-1" },
      },
      { "Idempotency-Key": "engine-remember-1" },
    );
    expect(remembered.status, JSON.stringify(remembered.body)).toBe(201);
    const recordId = remembered.body.receipt.id as string;

    const { deploymentId } = await createAgent("engine-memory-agent", {
      instructions: "Use approved memory.",
      model: { model: "capture" },
      memoryBindingId: binding.body.binding.id,
    });
    const captured: Array<{ messages: unknown[]; systemInstructions: string }> = [];
    currentModel = {
      id: "capture",
      async generate(request) {
        captured.push(
          JSON.parse(
            JSON.stringify({
              systemInstructions: request.systemInstructions,
              messages: request.messages,
            }),
          ),
        );
        return {
          content: "captured",
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
        };
      },
    };

    const dispatcher = new EngineDispatcher(
      db,
      (tenantId) => createEngineClientForTenant(config(), tenantId),
      "memory-engine-dispatcher",
    );
    const liveSession = await request("POST", "/v1/sessions", {
      deploymentId,
      memorySubject: { type: "customer", id: "c-engine" },
    });
    expect(liveSession.status, JSON.stringify(liveSession.body)).toBe(200);
    const liveSubmitted = await request("POST", `/v1/sessions/${liveSession.body.id}/messages`, {
      content: "Do I prefer morning appointments?",
    });
    expect(liveSubmitted.status, JSON.stringify(liveSubmitted.body)).toBe(200);
    expect(await dispatcher.runOnce()).toBe(true);
    const liveWorker = new EngineWorker(
      createEngineClient(config()),
      db,
      new LocalRunExecutor({ db, config: config(), modelFactory: () => currentModel }),
      "memory-engine-live-worker",
    );
    await liveWorker.runOnce();
    const liveRun = await request("GET", `/v1/runs/${liveSubmitted.body.runId}`);
    expect(liveRun.body.run.status, JSON.stringify(liveRun.body)).toBe("completed");
    expect(captured.length).toBeGreaterThan(0);
    expect(JSON.stringify(captured)).toContain("<managed_memory>");
    expect(JSON.stringify(captured)).toContain("friday");
    captured.length = 0;

    const session = await request("POST", "/v1/sessions", {
      deploymentId,
      memorySubject: { type: "customer", id: "c-engine" },
    });
    expect(session.status, JSON.stringify(session.body)).toBe(200);
    const submitted = await request("POST", `/v1/sessions/${session.body.id}/messages`, {
      content: "Do I prefer morning appointments?",
    });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    expect(await dispatcher.runOnce()).toBe(true);
    const crashingExecutor = new LocalRunExecutor({
      db,
      config: config(),
      modelFactory: () => currentModel,
    });
    const crashing = new EngineWorker(
      createEngineClient(config()),
      db,
      crashingExecutor,
      "memory-engine-crash-worker",
      25_000,
      { crashAfterSteps: 1, crashError: () => new ReplayCrashError("memory-retrieval", "after_commit") },
    );
    expect(await crashing.runOnce()).toBe(true);
    expect(captured).toHaveLength(0);
    const crashed = await request("GET", `/v1/runs/${submitted.body.runId}`);
    expect(crashed.body.run.status).not.toBe("completed");

    // Forget the preference after retrieval was journaled but before the model call.
    const forgotten = await request(
      "DELETE",
      `/v1/memory/records/${recordId}`,
      undefined,
      { "If-Match": '"g1.r1"', "Idempotency-Key": "engine-forget-1" },
    );
    expect(forgotten.status, JSON.stringify(forgotten.body)).toBe(202);

    const recoveryClient = createEngineClient(config());
    const recoveringExecutor = new LocalRunExecutor({
      db,
      config: config(),
      modelFactory: () => currentModel,
    });
    const recovering = new EngineWorker(
      recoveryClient,
      db,
      recoveringExecutor,
      "memory-engine-recovery-worker",
      0,
    );
    let completed: Record<string, any> | undefined;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await recoveryClient.tick().catch(() => undefined);
      await recovering.runOnce();
      const current = await request("GET", `/v1/runs/${submitted.body.runId}`);
      if (current.body.run.status === "completed") {
        completed = current.body;
        break;
      }
      await sleep(50);
    }
    expect(completed?.run.status).toBe("completed");
    expect(captured.length).toBeGreaterThan(0);
    const recoveredRequest = JSON.stringify(captured);
    expect(recoveredRequest).not.toContain("friday");
    expect(recoveredRequest).not.toContain("<managed_memory>");

    // The imported/current record remains hidden while cleanup stays pending.
    const hidden = await request("GET", `/v1/memory/records/${recordId}`);
    expect(hidden.status).toBe(404);
    const deletion = await request("GET", `/v1/memory/deletions/${recordId}`);
    expect(deletion.status).toBe(200);
    expect(deletion.body.deletion.status).toBe("pending");

    // A revoked caller grant during recovery cannot invoke the model with memory.
    const secondRemembered = await request(
      "POST",
      "/v1/memory/records",
      {
        storeId: store.body.store.id,
        subject: { type: "customer", id: "c-revoked" },
        categoryId: "appointment-preferences",
        key: "preferred-slot",
        value: { weekday: "friday", period: "morning", timeZone: "Africa/Johannesburg" },
        source: { type: "conversation-event", id: "engine-evt-2" },
      },
      { "Idempotency-Key": "engine-remember-2" },
    );
    expect(secondRemembered.status, JSON.stringify(secondRemembered.body)).toBe(201);
    captured.length = 0;
    const revokedSession = await request("POST", "/v1/sessions", {
      deploymentId,
      memorySubject: { type: "customer", id: "c-revoked" },
    });
    const revokedSubmitted = await request("POST", `/v1/sessions/${revokedSession.body.id}/messages`, {
      content: "Do I prefer morning appointments?",
    });
    expect(revokedSubmitted.status, JSON.stringify(revokedSubmitted.body)).toBe(200);
    expect(await dispatcher.runOnce()).toBe(true);
    const crashingAgain = new EngineWorker(
      createEngineClient(config()),
      db,
      new LocalRunExecutor({ db, config: config(), modelFactory: () => currentModel }),
      "memory-engine-crash-worker-2",
      25_000,
      { crashAfterSteps: 1, crashError: () => new ReplayCrashError("memory-retrieval-2", "after_commit") },
    );
    expect(await crashingAgain.runOnce()).toBe(true);
    expect(captured).toHaveLength(0);
    await db.query(
      `update principals set role = 'user', grants = '[]'::jsonb where id = 'principal-engine' and tenant_id = $1`,
      [tenant],
    );
    const revokedRecoveryClient = createEngineClient(config());
    const revokedRecovering = new EngineWorker(
      revokedRecoveryClient,
      db,
      new LocalRunExecutor({ db, config: config(), modelFactory: () => currentModel }),
      "memory-engine-revoked-recovery-worker",
      0,
    );
    let revokedStatus = "";
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await revokedRecoveryClient.tick().catch(() => undefined);
      await revokedRecovering.runOnce();
      const current = await db.one<{ status: string }>(`select status from runs where id = $1`, [
        revokedSubmitted.body.runId,
      ]);
      revokedStatus = current?.status ?? "";
      if (["completed", "failed", "cancelled"].includes(revokedStatus)) break;
      await sleep(50);
    }
    expect(revokedStatus).toBe("failed");
    expect(captured).toHaveLength(0);
  }, 60_000);

  it("replays a crashed engine worker through the public API", async () => {
    await startApp([
      { toolCalls: [{ callId: "crash-tool", name: "echo_crash", arguments: { value: "x" } }] },
      { content: "after crash" },
    ]);
    const tool: ToolConfig = {
      name: "echo_crash",
      description: "Echo",
      kind: "echo",
      inputSchema: { type: "object", properties: { value: { type: "string" } } },
    };
    const { deploymentId } = await createAgent("engine-crash-agent", {
      instructions: "Use tool.",
      model: { model: "scripted" },
      tools: [tool],
    });
    const conversationId = await createConversation(deploymentId);
    const submitted = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "crash then recover",
    });
    const dispatcher = new EngineDispatcher(
      db,
      (tenantId) => createEngineClientForTenant(config(), tenantId),
      "api-e2e-crash-dispatcher",
    );
    expect(await dispatcher.runOnce()).toBe(true);
    const run = await request("GET", `/v1/runs/${submitted.body.runId}`);
    expect(run.body.run.status).not.toBe("completed");

    const executor = new LocalRunExecutor({
      db,
      config: config(),
      modelFactory: () => currentModel,
    });
    const worker = new EngineWorker(
      createEngineClient(config()),
      db,
      executor,
      "api-e2e-crash-worker",
      25_000,
      { crashAfterSteps: 1, crashError: () => new WorkerCrashError() },
    );
    await worker.runOnce();
    const crashed = await request("GET", `/v1/runs/${submitted.body.runId}`);
    expect(crashed.body.run.status).not.toBe("completed");

    const recoveryClient = createEngineClient(config());
    const recovering = new EngineWorker(
      recoveryClient,
      db,
      executor,
      "api-e2e-recovery-worker",
      0,
    );
    let recovered: Record<string, any> | undefined;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await recoveryClient.tick().catch(() => undefined);
      await recovering.runOnce();
      const current = await request("GET", `/v1/runs/${submitted.body.runId}`);
      if (current.body.run.status === "completed") {
        recovered = current.body;
        break;
      }
      await sleep(50);
    }
    expect(recovered?.run.status).toBe("completed");
    expect(recovered?.run.output.output).toBe("after crash");
  }, 30_000);

  it("denies a waiting run through the public API and continues without the tool", async () => {
    await startApp([
      { toolCalls: [{ callId: "deny", name: "charge_denied", arguments: {} }] },
      { content: "denied path completed" },
    ]);
    const tool: ToolConfig = {
      name: "charge_denied",
      description: "Charge",
      kind: "echo",
      inputSchema: { type: "object", properties: {} },
      requiresApproval: true,
    };
    const { deploymentId } = await createAgent("engine-deny-agent", {
      instructions: "Charge once.",
      model: { model: "scripted" },
      tools: [tool],
    });
    const conversationId = await createConversation(deploymentId);
    const submitted = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "charge",
    });
    await dispatchAndWork();
    await waitForRun(submitted.body.runId, "waiting");
    const denied = await request("POST", `/v1/runs/${submitted.body.runId}/approve`, {
      approved: false,
      reason: "not allowed",
    });
    expect(denied.status).toBe(200);
    expect(denied.body.status).toBe("resuming");
    await dispatchApproval();
    const executor = new LocalRunExecutor({
      db,
      config: config(),
      modelFactory: () => currentModel,
    });
    const worker = new EngineWorker(createEngineClient(config()), db, executor, "api-e2e-worker-deny");
    await worker.runOnce();
    const run = await waitForRun(submitted.body.runId, "completed");
    expect(run.run.output.output).toBe("denied path completed");
  });

  it("lets cancellation win over a pending approval outbox entry", async () => {
    await startApp([
      { toolCalls: [{ callId: "race", name: "race_tool", arguments: {} }] },
      { content: "race content" },
    ]);
    const tool: ToolConfig = {
      name: "race_tool",
      description: "Race",
      kind: "echo",
      inputSchema: { type: "object", properties: {} },
      requiresApproval: true,
    };
    const { deploymentId } = await createAgent("engine-race-agent", {
      instructions: "Race.",
      model: { model: "scripted" },
      tools: [tool],
    });
    const conversationId = await createConversation(deploymentId);
    const submitted = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "race",
    });
    await dispatchAndWork();
    await waitForRun(submitted.body.runId, "waiting");
    const approved = await request("POST", `/v1/runs/${submitted.body.runId}/approve`, {
      approved: true,
    });
    expect(approved.status).toBe(200);
    const cancelled = await request("POST", `/v1/runs/${submitted.body.runId}/cancel`, {
      reason: "cancel wins",
    });
    expect(cancelled.status).toBe(200);
    await dispatchApproval();
    const row = await db.one<{ status: string }>(
      `select status from approval_dispatch where run_id = $1`,
      [submitted.body.runId],
    );
    expect(row?.status).toBe("delivered");
    const run = await request("GET", `/v1/runs/${submitted.body.runId}`);
    expect(run.body.run.status).toBe("cancelled");
  });

  it("cancels a dispatched run through the public API", async () => {
    await startApp([{ content: "should not complete" }]);
    const { deploymentId } = await createAgent("engine-cancel-agent", {
      instructions: "Cancel.",
      model: { model: "scripted" },
    });
    const conversationId = await createConversation(deploymentId);
    const submitted = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "cancel me",
    });
    const dispatcher = new EngineDispatcher(
      db,
      (tenantId) => createEngineClientForTenant(config(), tenantId),
      "api-e2e-dispatcher-cancel",
    );
    expect(await dispatcher.runOnce()).toBe(true);
    const cancelled = await request("POST", `/v1/runs/${submitted.body.runId}/cancel`, {
      reason: "stop",
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe("cancelled");
    const execution = await createEngineClient(config()).get(submitted.body.runId);
    expect(execution.status).toBe("cancelled");
    const run = await request("GET", `/v1/runs/${submitted.body.runId}`);
    expect(run.body.run.status).toBe("cancelled");
  });

  it("recovers uncertain provider writes with deduplicating and unsafe fixtures", async () => {
    await startApp([{ content: "ok" }]);
    const jobs = new Map<string, string>();
    let dedupHits = 0;
    let unsafeHits = 0;
    const mock = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        if (req.url === "/dedup_job") {
          dedupHits += 1;
          const key = String(req.headers["idempotency-key"] ?? "none");
          if (!jobs.has(key)) jobs.set(key, `job-${jobs.size + 1}`);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jobId: jobs.get(key), body }));
          return;
        }
        if (req.url === "/unsafe_job") {
          unsafeHits += 1;
          if (unsafeHits === 1) {
            // Provider acknowledges the write after the client timeout window,
            // leaving the outcome unknown to the caller.
            setTimeout(() => {
              if (!res.writableEnded && !res.destroyed) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ jobId: "job-unsafe-1" }));
              }
            }, 300);
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jobId: "job-unsafe-2" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", resolve));
    const mockAddress = mock.address() as { port: number };
    const mockUrl = `http://127.0.0.1:${mockAddress.port}`;
    try {
      const ctx = (runId: string, callId: string, idempotencyKey: string) => ({
        runId,
        turn: 1,
        callId,
        idempotencyKey,
        identity: { tenantId: tenant, principalId: "principal-engine", grants: ["jobs:write"] },
        signal: new AbortController().signal,
      });

      // Deduplicating provider: provider acknowledged the write, then the worker
      // died before committing the ledger completion. Replay presents the same
      // provider key and returns the original job receipt with one job created.
      const effectKey = "dedup-run-1:create_job#1";
      const dedupTool: ToolConfig = {
        name: "create_job",
        description: "Create job with dedup key",
        kind: "http",
        inputSchema: { type: "object", properties: {} },
        url: `${mockUrl}/dedup_job`,
        method: "POST",
        risk: "write",
        requiredGrants: ["jobs:write"],
        allowedHosts: ["127.0.0.1"],
        retry: { mode: "deduplicated", maxAttempts: 1 },
        idempotencyHeader: "idempotency-key",
        timeoutMs: 2000,
      };
      const deadStore = new PgToolEffectStore(db, tenant, { owner: "worker-1", leaseMs: 1 });
      const claim = await deadStore.begin("create_job", effectKey, { caseId: "c1" } as never, {
        contract: "deduplicated",
        providerKey: effectKey,
      });
      expect(claim.state).toBe("new");
      const acknowledged = await fetch(`${mockUrl}/dedup_job`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": effectKey },
        body: JSON.stringify({ caseId: "c1" }),
      });
      const firstReceipt = (await acknowledged.json()) as { jobId: string };
      expect(firstReceipt.jobId).toBe("job-1");
      expect(dedupHits).toBe(1);
      // Simulate worker death after provider acknowledgement, before ledger commit.
      await db.query(
        `update tool_effects set lease_expires_at = now() - interval '1 minute'
         where tenant_id = $1 and scope = 'create_job' and key = $2`,
        [tenant, effectKey],
      );
      const replacementStore = new PgToolEffectStore(db, tenant, { owner: "worker-2", leaseMs: 5000 });
      const dedupDefinition = toolDefinition(dedupTool, replacementStore);
      const recovered = await dedupDefinition.execute(
        { caseId: "c1" } as never,
        ctx("dedup-run-1", "create_job#1", effectKey),
      );
      expect(recovered).toEqual({ jobId: firstReceipt.jobId, body: expect.any(String) });
      expect(dedupHits).toBe(2, "replacement replays with the same provider idempotency key");
      expect(jobs.size).toBe(1);
      const completedEffect = await getToolEffect(db, tenant, "create_job", effectKey);
      expect(completedEffect).toMatchObject({
        status: "completed",
        attempts: 2,
        contract: "deduplicated",
        providerKey: effectKey,
      });
      expect((completedEffect?.receipt as { jobId: string }).jobId).toBe("job-1");
      expect((completedEffect?.output as { jobId: string }).jobId).toBe("job-1");

      // Unsafe (manual reconciliation) provider: unknown outcome blocks blind
      // replay, API status lookup shows reconciliation required and only an
      // audited operator resolution allows the stored receipt to surface.
      const unsafeKey = "unsafe-run-1:create_job#1";
      const unsafeTool: ToolConfig = {
        name: "unsafe_job",
        description: "Unsafe provider without dedup key",
        kind: "http",
        inputSchema: { type: "object", properties: {} },
        url: `${mockUrl}/unsafe_job`,
        method: "POST",
        risk: "write",
        requiredGrants: ["jobs:write"],
        allowedHosts: ["127.0.0.1"],
        timeoutMs: 120,
        retry: { mode: "manual" },
      };
      const unsafeStore = new PgToolEffectStore(db, tenant, { owner: "worker-unsafe" });
      const unsafeDefinition = toolDefinition(unsafeTool, unsafeStore);
      await expect(
        unsafeDefinition.execute({} as never, ctx("unsafe-run-1", "create_job#1", unsafeKey)),
      ).rejects.toMatchObject({ code: "EFFECT_RECONCILIATION_REQUIRED" });
      expect(unsafeHits).toBe(1);
      await expect(
        unsafeDefinition.execute({} as never, ctx("unsafe-run-1", "create_job#1", unsafeKey)),
      ).rejects.toMatchObject({ code: "EFFECT_RECONCILIATION_REQUIRED" });
      expect(unsafeHits).toBe(1, "blind replay is blocked without another provider call");
      const unknown = await getToolEffect(db, tenant, "unsafe_job", unsafeKey);
      expect(unknown).toMatchObject({
        status: "unknown",
        contract: "manual",
        reconciliationState: "required",
      });
      const lookup = await request("GET", `/v1/tool-effects/unsafe_job/${encodeURIComponent(unsafeKey)}`);
      expect(lookup.status).toBe(200);
      expect(lookup.body.effect.status).toBe("unknown");
      const resolved = await request("POST", `/v1/tool-effects/unsafe_job/${encodeURIComponent(unsafeKey)}/resolve`, {
        resolution: "completed",
        output: { jobId: "job-unsafe-1" },
        note: "provider status lookup confirmed job-unsafe-1",
      });
      expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
      expect(resolved.body.effect).toMatchObject({
        status: "completed",
        reconciliationState: "resolved_completed",
        resolvedBy: "principal-engine",
        resolutionNote: "provider status lookup confirmed job-unsafe-1",
      });
      const surfaced = await unsafeDefinition.execute(
        {} as never,
        ctx("unsafe-run-1", "create_job#1", unsafeKey),
      );
      expect(surfaced).toEqual({ jobId: "job-unsafe-1" });
      expect(unsafeHits).toBe(1);
      const auditRows = await db.query<{ action: string; resource_id: string }>(
        `select action, resource_id from audit_log where tenant_id = $1 and action = 'tool_effect.resolve'`,
        [tenant],
      );
      expect(auditRows.some((row) => row.resource_id === `unsafe_job/${unsafeKey}`)).toBe(true);

      // Notification retries are independent from the completed job receipt.
      const notifyKey = "dedup-run-1:notify#1";
      const notifyStore = new PgToolEffectStore(db, tenant, { owner: "worker-notify" });
      const notifyBegin = await notifyStore.begin("notify_sms", notifyKey, { to: "+100" } as never, {
        contract: "deduplicated",
        providerKey: notifyKey,
      });
      expect(notifyBegin.state).toBe("new");
      expect(await notifyStore.fail("notify_sms", notifyKey, "sms gateway 503", { uncertain: false })).toBe("failed");
      expect(
        (await notifyStore.begin("notify_sms", notifyKey, { to: "+100" } as never, {
          contract: "deduplicated",
          providerKey: notifyKey,
        })).state,
      ).toBe("new");
      await notifyStore.complete("notify_sms", notifyKey, { messageId: "sms-1" } as never);
      const jobAfterNotify = await getToolEffect(db, tenant, "create_job", effectKey);
      expect(jobAfterNotify?.status).toBe("completed");
      expect((jobAfterNotify?.receipt as { jobId: string }).jobId).toBe("job-1");
      expect(jobAfterNotify?.attempts).toBe(2);
    } finally {
      mock.closeAllConnections?.();
      await new Promise<void>((resolve) => mock.close(() => resolve()));
    }
  });
});

