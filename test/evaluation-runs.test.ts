import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter, type ScriptedTurn } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for evaluation run tests");

let db: Database;
let app: FastifyInstance;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "evaluation-run-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const suitePayload = {
  schemaVersion: "1.0",
  id: "field-exceptions",
  title: "Field exceptions",
  suiteKind: "regression",
  tasks: [
    {
      id: "tone",
      title: "Tone",
      turns: [{ content: "Technician is late" }],
      graders: [{ type: "text", op: "contains", value: "deterministic:" }],
    },
    {
      id: "tool-use",
      title: "Tool use",
      turns: [{ content: "Check availability" }],
      graders: [{ type: "tool_calls", op: "must_call", name: "availability" }],
      datasetRef: { name: "faq", version: "1" },
    },
  ],
};

async function request(method: string, url: string, payload?: unknown, key = "test-key") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function startWith(turns: ScriptedTurn[]) {
  if (app) await app.close();
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter(turns) });
  await app.listen({ port: 0, host: "127.0.0.1" });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("waitFor timed out");
}

let agentId: string;
let v1VersionId: string;
let expensiveVersionId: string;
let suiteId: string;

async function seedCatalogAndAgent() {
  const dataset = await request("POST", "/v1/evaluations/datasets", {
    name: "faq",
    payload: {
      format: "jsonl",
      rows: [
        { id: "q1", input: { content: "Where is my invoice?" } },
        { id: "q2", input: { content: "Refund window?" } },
      ],
    },
  });
  expect(dataset.status).toBe(201);
  await request("POST", `/v1/evaluations/datasets/${dataset.body.resource.id}/publish`, { expectedRevision: 1 });

  const suite = await request("POST", "/v1/evaluations/suites", { name: "field-exceptions", payload: suitePayload });
  expect(suite.status).toBe(201);
  suiteId = suite.body.resource.id;
  await request("POST", `/v1/evaluations/suites/${suiteId}/publish`, { expectedRevision: 1 });

  const created = await request("POST", "/v1/agents", {
    name: "candidate-agent",
    config: {
      instructions: "Coordinate field jobs.",
      model: { model: "scripted" },
      tools: [
        {
          name: "availability",
          description: "Check availability",
          kind: "echo",
          inputSchema: { type: "object", properties: { customerId: { type: "string" } } },
        },
      ],
    },
  });
  expect(created.status).toBe(200);
  agentId = created.body.id;
  v1VersionId = created.body.versionId;
  const deployed = await request("POST", `/v1/agents/${agentId}/deploy`, {});
  expect(deployed.status).toBe(200);

  const expensive = await request("POST", `/v1/agents/${agentId}/versions`, {
    config: { instructions: "Expensive.", model: { model: "some-expensive-model" } },
  });
  expect(expensive.status).toBe(200);
  expensiveVersionId = expensive.body.id;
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
  await db.query(
    `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
     values ('tenant-a', 'openai', 'http://127.0.0.1:9', 'scripted', 'dummy-encrypted')`,
  );
  await startWith(Array.from({ length: 40 }, () => ({ content: "sorry, checking now" })));
  await seedCatalogAndAgent();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

async function waitForRunTerminal(runId: string) {
  let last: any;
  await waitFor(async () => {
    last = await request("GET", `/v1/evaluations/runs/${runId}`);
    return ["completed", "failed", "cancelled"].includes(last.body.run.status);
  });
  return last.body.run;
}

describe("AGT-64 customer evaluation runs", () => {
  it("executes a mock suite through the bounded worker and retains sanitized evidence", async () => {
    const before = await request("GET", `/v1/agents/${agentId}`);
    const started = await request("POST", "/v1/evaluations/runs", {
      suiteId,
      mode: "mock",
      target: { versionId: v1VersionId },
      repeat: 1,
      maxConcurrent: 2,
      idempotencyKey: "mock-run-1",
    });
    expect(started.status).toBe(202);
    const runId = started.body.run.id as string;
    expect(started.body.run.statusUrl).toBe(`/v1/evaluations/runs/${runId}`);
    expect(started.body.run.sandboxDeploymentId).toBeNull();
    const deploymentsAfterMock = await request("GET", `/v1/agents/${agentId}`);
    expect(deploymentsAfterMock.body.deployments.map((d: any) => d.id)).toEqual(
      before.body.deployments.map((d: any) => d.id),
    );
    expect(before.body.deployments.length).toBeGreaterThan(0);

    const terminal = await waitForRunTerminal(runId);
    expect(terminal.status).toBe("completed");
    expect(terminal.totalTrials).toBe(3);

    const trials = await request("GET", `/v1/evaluations/runs/${runId}/trials`);
    expect(trials.body.trials).toHaveLength(3);
    const tone = trials.body.trials.find((t: any) => t.taskId === "tone");
    expect(tone).toMatchObject({ status: "completed", passed: true });
    const toolTrials = trials.body.trials.filter((t: any) => t.taskId === "tool-use");
    expect(toolTrials).toHaveLength(2);
    // Deterministic mock never calls tools: graded failed, honestly.
    expect(toolTrials.every((t: any) => t.passed === false)).toBe(true);

    const evidence = await request("GET", `/v1/evaluations/runs/${runId}/evidence`);
    expect(evidence.body.evidence).toMatchObject({ runId, status: "completed", totalTrials: 3, passedTrials: 1 });
    expect(JSON.stringify(evidence.body)).not.toContain("sk_");
  }, 60_000);

  it("deduplicates admission by idempotency key and conflicts on payload change", async () => {
    const first = await request("POST", "/v1/evaluations/runs", {
      suiteId,
      mode: "mock",
      target: { versionId: v1VersionId },
      idempotencyKey: "dup-key-1",
    });
    expect(first.status).toBe(202);
    const second = await request("POST", "/v1/evaluations/runs", {
      suiteId,
      mode: "mock",
      target: { versionId: v1VersionId },
      idempotencyKey: "dup-key-1",
    });
    expect(second.status).toBe(200);
    expect(second.body.run.id).toBe(first.body.run.id);
    expect(second.body.deduplicated).toBe(true);

    const conflict = await request("POST", "/v1/evaluations/runs", {
      suiteId,
      mode: "mock",
      target: { versionId: v1VersionId },
      repeat: 3,
      idempotencyKey: "dup-key-1",
    });
    expect(conflict.status).toBe(409);
    await waitForRunTerminal(first.body.run.id);
  }, 60_000);

  it("rejects stale preview digests and blocked admissions", async () => {
    const stale = await request("POST", "/v1/evaluations/runs", {
      suiteId,
      mode: "mock",
      target: { versionId: v1VersionId },
      previewDigest: "0".repeat(64),
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("STALE_PREVIEW");

    const blocked = await request("POST", "/v1/evaluations/runs", {
      suiteId,
      mode: "sandbox",
      target: { versionId: expensiveVersionId },
      budget: { currency: "USD", limitMinor: 500, hardLimit: true },
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("EVALUATION_BLOCKED");
    expect(blocked.body.error.details.blockers).toContainEqual(expect.objectContaining({ code: "UNKNOWN_BILLING" }));
  });

  it("cancels cleanly and never turns a cancelled run into a completed one", async () => {
    const started = await request("POST", "/v1/evaluations/runs", {
      suiteId,
      mode: "mock",
      target: { versionId: v1VersionId },
      repeat: 3,
      maxConcurrent: 1,
    });
    expect(started.status).toBe(202);
    const runId = started.body.run.id as string;
    const cancelled = await request("POST", `/v1/evaluations/runs/${runId}/cancel`, {});
    expect(cancelled.status).toBe(200);
    const terminal = await waitForRunTerminal(runId);
    expect(terminal.status).toBe("cancelled");
    expect(terminal.cancelledTrials).toBeGreaterThan(0);
  }, 60_000);

  it("resumes interrupted runs after a worker restart", async () => {
    await startWith(
      Array.from({ length: 20 }, () => ({ content: "sorry, checking now", delayMs: 400 } as ScriptedTurn)),
    );
    const started = await request("POST", "/v1/evaluations/runs", {
      suiteId,
      mode: "sandbox",
      target: { versionId: v1VersionId },
      repeat: 2,
      maxConcurrent: 1,
    });
    expect(started.status).toBe(202);
    const runId = started.body.run.id as string;
    await new Promise((resolve) => setTimeout(resolve, 350));
    // Kill the worker (app) mid-run, rebuild against the same DB: boot resume
    // requeues pending trials and the run completes without redispatch loss.
    await startWith(Array.from({ length: 20 }, () => ({ content: "sorry, checking now" })));
    const terminal = await waitForRunTerminal(runId);
    expect(terminal.status).toBe("completed");
    expect(terminal.totalTrials).toBe(6);
  }, 90_000);

  it("repeats a completed run as a new linked run", async () => {
    const started = await request("POST", "/v1/evaluations/runs", {
      suiteId,
      mode: "mock",
      target: { versionId: v1VersionId },
    });
    const runId = started.body.run.id as string;
    await waitForRunTerminal(runId);
    const repeated = await request("POST", `/v1/evaluations/runs/${runId}/repeat`, {});
    expect(repeated.status).toBe(201);
    expect(repeated.body.run.id).not.toBe(runId);
    expect(repeated.body.run.repeatOfRunId).toBe(runId);
    const terminal = await waitForRunTerminal(repeated.body.run.id);
    expect(terminal.status).toBe("completed");
  }, 60_000);
});
