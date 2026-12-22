import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for chat output-length tests");

let db: Database;
let app: FastifyInstance;

const baseConfig: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-length",
  principalId: "principal-length",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "chat-length-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const agentConfig: AgentVersionConfig = {
  instructions: "Answer questions.",
  model: { model: "scripted" },
};

async function start(turns: Parameters<typeof createScriptedModelAdapter>[0]) {
  if (app) await app.close();
  const model = createScriptedModelAdapter(turns);
  app = buildApp({
    db,
    config: baseConfig,
    modelFactory: () => model,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  return { model };
}

async function request(method: string, url: string, payload?: unknown) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: "Bearer test-key" },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function createAgent() {
  const created = await request("POST", "/v1/agents", { name: "length-agent", config: agentConfig });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {});
  expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
  return { agentId: created.body.id as string };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-length",
    tenantName: "Length",
    principalId: "principal-length",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("chat truncation and manual continuation", () => {
  it("persists a genuine length finish and continues only on request", async () => {
    await start([
      { content: "Half an answer", finishReason: "length" },
      { content: " and the rest." },
    ]);
    const { agentId } = await createAgent();
    const created = await request("POST", "/v1/sessions", {
      agentId,
      message: "Write a long answer",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const chatId = created.body.id as string;

    const detail = await request("GET", `/v1/sessions/${chatId}`);
    expect(detail.status).toBe(200);
    const lastAssistant = [...detail.body.messages]
      .reverse()
      .find((message: Record<string, any>) => message.role === "assistant");
    expect(lastAssistant.metadata.finishReason).toBe("max_tokens");
    expect(lastAssistant.metadata.truncated).toBe(true);
    expect(lastAssistant.metadata.resumable).toBe(true);
    expect(detail.body.latestRun.finish_reason).toBe("max_tokens");

    // No automatic retry or hidden replay happened.
    expect(detail.body.messages).toHaveLength(2);

    const continued = await request("POST", `/v1/sessions/${chatId}/continue`, {});
    expect(continued.status, JSON.stringify(continued.body)).toBe(200);
    const after = await request("GET", `/v1/sessions/${chatId}`);
    expect(after.status).toBe(200);
    expect(after.body.messages).toHaveLength(3);
    expect(
      after.body.messages.filter((message: Record<string, any>) => message.role === "user"),
    ).toHaveLength(1);
    expect(after.body.messages[2].content).toContain("and the rest.");
    expect(after.body.messages[2].metadata.truncated).not.toBe(true);

    const nothing = await request("POST", `/v1/sessions/${chatId}/continue`, {});
    expect(nothing.status).toBe(409);
    expect(nothing.body.error.code).toBe("NOTHING_TO_CONTINUE");
  });

  it("never marks a normal completion as truncated and refuses to continue", async () => {
    await start([{ content: "Complete answer" }]);
    const { agentId } = await createAgent();
    const created = await request("POST", "/v1/sessions", {
      agentId,
      message: "Normal question",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const chatId = created.body.id as string;
    const detail = await request("GET", `/v1/sessions/${chatId}`);
    const assistant = detail.body.messages.find(
      (message: Record<string, any>) => message.role === "assistant",
    );
    expect(assistant.metadata.finishReason).toBe("stop");
    expect(assistant.metadata.truncated).not.toBe(true);
    expect(detail.body.latestRun.finish_reason).toBe("stop");

    const nothing = await request("POST", `/v1/sessions/${chatId}/continue`, {});
    expect(nothing.status).toBe(409);
    expect(nothing.body.error.code).toBe("NOTHING_TO_CONTINUE");
  });
});
