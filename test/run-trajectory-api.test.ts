import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for trajectory API tests");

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
    model: { apiKey: "", model: "scripted" },
    workerId: "trajectory-api-worker",
    registrationMode: "invite",
    ...overrides,
  };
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
  return {
    status: response.statusCode,
    contentType,
    headers: response.headers,
    raw: response.body,
    body: /^application\/json\b|application\/[^;]*\+json/.test(contentType) && response.body
      ? (JSON.parse(response.body) as Record<string, any>)
      : null,
  };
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
  const model = createScriptedModelAdapter([
    {
      toolCalls: [
        {
          callId: "call-1",
          name: "echo_tool",
          arguments: { message: "hello world", apiKey: "sk-live-secret1234567890" },
        },
      ],
      servedModel: "scripted-served-model",
      usage: { inputTokens: 40, outputTokens: 8, cachedInputTokens: 4 },
    },
    {
      content: "All done.",
      servedModel: "scripted-served-model",
      usage: { inputTokens: 55, outputTokens: 6 },
    },
  ]);
  app = buildApp({
    db,
    config: configFor(),
    modelFactory: () => model,
  });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

async function createTrajectoryRun(): Promise<string> {
  const agent = await request("POST", "/v1/agents", {
    name: "Trajectory Agent",
    config: {
      instructions: "Use the echo tool. api_key=instructions-secret-value",
      model: { model: "scripted" },
      tools: [
        {
          name: "echo_tool",
          description: "Echo arguments",
          inputSchema: {
            type: "object",
            properties: {
              message: { type: "string" },
              apiKey: { type: "string" },
            },
          },
          kind: "echo",
        },
      ],
    },
  });
  expect(agent.status, JSON.stringify(agent.body)).toBe(200);
  const deployed = await request("POST", `/v1/agents/${agent.body.id}/deploy`, {});
  expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
  const session = await request("POST", "/v1/sessions", { deploymentId: deployed.body.id });
  expect(session.status, JSON.stringify(session.body)).toBe(200);
  const message = await request("POST", `/v1/sessions/${session.body.id}/messages`, {
    content: "Please echo hello.",
  });
  expect(message.status, JSON.stringify(message.body)).toBe(200);
  const runId = message.body.runId as string;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const run = await request("GET", `/v1/runs/${runId}`);
    if (["completed", "failed", "cancelled"].includes(run.body?.run?.status)) {
      expect(run.body.run.status).toBe("completed");
      return runId;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("run did not complete");
}

describe("GET /v1/runs/:id/trajectory", () => {
  it("returns consolidated ATIF v2, event-stream ATIF v2, and redacts secrets", async () => {
    const runId = await createTrajectoryRun();
    const consolidated = await request("GET", `/v1/runs/${runId}/trajectory`);
    expect(consolidated.status, consolidated.raw).toBe(200);
    expect(consolidated.contentType).toContain("application/x-ndjson");
    expect(consolidated.headers["x-atif-schema-version"]).toBe("ATIF-v2.0");
    expect(consolidated.raw).not.toContain("sk-live-secret");
    expect(consolidated.raw).not.toContain("instructions-secret-value");
    expect(consolidated.raw).toContain('"apiKey":"[REDACTED]"');
    const records = consolidated.raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, any>);
    expect(records[0]).toMatchObject({
      type: "meta",
      meta: { schema_version: "ATIF-v2.0", document_type: "trajectories" },
    });
    const trajectoryRecord = records.find((record) => record.type === "trajectory");
    expect(trajectoryRecord?.trajectory_id).toBe(runId);
    expect(trajectoryRecord?.trajectory.agent.name).toBe("Trajectory Agent");
    expect(trajectoryRecord?.trajectory.status).toBe("completed");
    const steps = records.filter((record) => record.type === "step").map((record) => record.step);
    expect(steps.some((step) => step.source === "user")).toBe(true);
    const agentSteps = steps.filter((step) => step.source === "agent");
    expect(agentSteps).toHaveLength(2);
    const firstStep = agentSteps[0];
    expect(firstStep.metrics).toMatchObject({
      input_tokens: 40,
      output_tokens: 8,
      cache_read_tokens: 4,
    });
    expect(firstStep.actions[0]).toMatchObject({
      action_id: "1:call-1",
      name: "echo_tool",
      arguments: { message: "hello world", apiKey: "[REDACTED]" },
      output: [{ type: "data", data: { message: "hello world", apiKey: "[REDACTED]" } }],
    });
    expect(agentSteps[1].content).toEqual([{ type: "text", text: "All done." }]);

    const events = await request("GET", `/v1/runs/${runId}/trajectory?format=atif-v2-events`);
    expect(events.status, events.raw).toBe(200);
    const eventRecords = events.raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, any>);
    expect(eventRecords[0]).toMatchObject({
      type: "meta",
      meta: { schema_version: "ATIF-v2.0", document_type: "events" },
    });
    const eventBodies = eventRecords
      .filter((record) => record.type === "event")
      .map((record) => record.event as Record<string, any>);
    expect(eventBodies.some((event) => event.step?.source === "agent")).toBe(true);
    expect(eventBodies.some((event) => event.action?.output?.length > 0)).toBe(true);
  });

  it("rejects invalid formats and isolates tenants", async () => {
    const runId = await createTrajectoryRun();
    const invalid = await request("GET", `/v1/runs/${runId}/trajectory?format=v1`);
    expect(invalid.status).toBe(400);
    expect(invalid.body?.error?.code).toBe("INVALID_TRAJECTORY_FORMAT");

    const missing = await request("GET", "/v1/runs/does-not-exist/trajectory");
    expect(missing.status).toBe(404);

    const foreign = await request("GET", `/v1/runs/${runId}/trajectory`, undefined, {
      key: "test-key-b",
    });
    expect(foreign.status).toBe(404);

    const unauthorized = await app.inject({
      method: "GET",
      url: `/v1/runs/${runId}/trajectory`,
    });
    expect(unauthorized.statusCode).toBe(401);
  });
});
