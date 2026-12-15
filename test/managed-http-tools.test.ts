import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";
import { AgentServerClient } from "../sdk/typescript/src/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for managed HTTP tool tests");

let db: Database;
let app: FastifyInstance;
let baseUrl: string;
let mockServer: ReturnType<typeof createServer>;
let mockBaseUrl = "";
const seen: Array<{ method: string; path: string; authorization: string; idempotency?: string }> = [];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "managed-http-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: "managed-http-secrets-key-32chars-long",
};

function mockJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function startMockServer(): Promise<void> {
  mockServer = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    seen.push({
      method: request.method ?? "GET",
      path: url.pathname,
      authorization: String(request.headers.authorization ?? ""),
      idempotency: String(request.headers["x-idempotency-key"] ?? request.headers["idempotency-key"] ?? ""),
    });
    for await (const _chunk of request) {
      // drain body
    }
    if (url.pathname === "/items" && request.method === "GET") {
      mockJson(response, { items: [1, 2] });
      return;
    }
    if (url.pathname === "/items" && request.method === "POST") {
      mockJson(response, { id: "job-1" });
      return;
    }
    if (url.pathname === "/items2") {
      mockJson(response, { items: [3] });
      return;
    }
    if (url.pathname === "/bad-output") {
      mockJson(response, { wrong: true });
      return;
    }
    if (url.pathname === "/slow") {
      setTimeout(() => mockJson(response, { ok: true }), 800);
      return;
    }
    if (url.pathname === "/health") {
      mockJson(response, { ok: true });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  return new Promise((resolve) => {
    mockServer.listen(0, "127.0.0.1", () => {
      const address = mockServer.address() as { port: number };
      mockBaseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
}

async function startApp(turns: Parameters<typeof createScriptedModelAdapter>[0]) {
  const scripted = createScriptedModelAdapter(turns);
  app = buildApp({ db, config, modelFactory: () => scripted });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
  return scripted;
}

async function request(method: string, url: string, payload?: unknown, key = "test-key") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function pollRun(runId: string): Promise<Record<string, any>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await request("GET", `/v1/runs/${runId}`);
    if (["completed", "failed", "cancelled"].includes(result.body.run?.status)) return result.body.run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("run did not finish");
}

async function runAgent(name: string, agentConfig: AgentVersionConfig, prompt: string) {
  const created = await request("POST", "/v1/agents", { name, config: agentConfig });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {});
  expect(deployed.status).toBe(200);
  const session = await request("POST", "/v1/sessions", { deploymentId: deployed.body.id });
  expect(session.status).toBe(200);
  const sent = await request("POST", `/v1/sessions/${session.body.id}/messages`, { content: prompt });
  expect(sent.status).toBe(200);
  const run = await pollRun(sent.body.runId);
  const sessionResult = await request("GET", `/v1/sessions/${session.body.id}`);
  const assistant = [...(sessionResult.body.messages ?? [])].reverse().find((m: any) => m.role === "assistant");
  return { run, assistantContent: String(assistant?.content ?? "") };
}

async function createHttpConnection() {
  const ref = await request("POST", "/v1/secret-refs", {
    name: "backend-token",
    provider: "env",
    reference: "MANAGED_HTTP_SECRET",
  });
  expect(ref.status).toBe(200);
  const conn = await request("POST", "/v1/http-connections", {
    name: "Backend",
    baseUrl: mockBaseUrl,
    healthPath: "/health",
    secretRefId: ref.body.id,
  });
  expect(conn.status, JSON.stringify(conn.body)).toBe(201);
  return conn.body.connection as { id: string };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  process.env.MANAGED_HTTP_SECRET = "alpha-secret";
  await startMockServer();
});

afterAll(async () => {
  delete process.env.MANAGED_HTTP_SECRET;
  if (app) await app.close();
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  if (db) await db.pool.end();
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    apiKey: "test-key",
  });
  seen.length = 0;
});

describe("AGT-12 managed HTTP tools", () => {
  it("registers an HTTP tool against an approved connection without a manifest and executes an authorized read", async () => {
    await startApp([
      { toolCalls: [{ callId: "c1", name: "list_items", arguments: {} }] },
      { content: "listed" },
    ]);
    const connection = await createHttpConnection();
    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const tool = await client.createTool({
      name: "list_items",
      kind: "http",
      inputSchema: { type: "object", properties: {} },
      config: { url: "/items", method: "GET", risk: "read" },
      connectionId: connection.id,
      outputSchema: { type: "object", required: ["items"] },
    });
    expect(tool.httpConnectionId).toBe(connection.id);

    const { run, assistantContent } = await runAgent(
      "reader-agent",
      {
        instructions: "List items.",
        model: { model: "scripted" },
        toolIds: [tool.id],
      },
      "list them",
    );
    expect(run.status).toBe("completed");
    expect(assistantContent).toBe("listed");
    const hit = seen.find((entry) => entry.path === "/items");
    expect(hit?.method).toBe("GET");
    expect(hit?.authorization).toBe("Bearer alpha-secret");
  });

  it("requires explicit retry declarations for writes and sends the idempotency header", async () => {
    await startApp([
      { toolCalls: [{ callId: "c1", name: "create_item", arguments: { name: "x" } }] },
      { content: "created" },
    ]);
    const connection = await createHttpConnection();
    const baseInput = {
      name: "create_item",
      kind: "http",
      inputSchema: { type: "object", properties: { name: { type: "string" } } },
      config: { url: "/items", method: "POST", risk: "write" },
      connectionId: connection.id,
    } as const;

    const missing = await request("POST", "/v1/tools", baseInput);
    expect(missing.status).toBe(400);
    expect(missing.body.error.fieldPath).toBe("retry");

    const noHeader = await request("POST", "/v1/tools", {
      ...baseInput,
      retry: { mode: "deduplicated", maxAttempts: 2 },
    });
    expect(noHeader.status).toBe(400);
    expect(noHeader.body.error.fieldPath).toBe("retry");

    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const tool = await client.createTool({
      ...baseInput,
      retry: { mode: "deduplicated", maxAttempts: 2, backoffMs: 10 },
      idempotencyHeader: "x-idempotency-key",
    });

    const { run } = await runAgent(
      "writer-agent",
      {
        instructions: "Create items.",
        model: { model: "scripted" },
        toolIds: [tool.id],
      },
      "create one",
    );
    expect(run.status).toBe("completed");
    const hit = seen.find((entry) => entry.method === "POST" && entry.path === "/items");
    expect(hit?.idempotency).toBeTruthy();
  });

  it("rejects unapproved destinations and unknown connections at registration", async () => {
    await startApp([]);
    const connection = await createHttpConnection();
    const foreign = await request("POST", "/v1/tools", {
      name: "foreign",
      kind: "http",
      inputSchema: { type: "object", properties: {} },
      config: { url: "https://example.com/items", method: "GET", risk: "read" },
      connectionId: connection.id,
    });
    expect(foreign.status).toBe(400);
    expect(foreign.body.error.fieldPath).toBe("config.url");

    const unknown = await request("POST", "/v1/tools", {
      name: "unknown-conn",
      kind: "http",
      inputSchema: { type: "object", properties: {} },
      config: { url: "/items", method: "GET", risk: "read" },
      connectionId: "00000000-0000-0000-0000-000000000000",
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.fieldPath).toBe("connectionId");
  });

  it("surfaces invalid output and timeouts as tool failures without extra backend effects", async () => {
    await startApp([
      { toolCalls: [{ callId: "c1", name: "bad_items", arguments: {} }] },
      { content: "handled" },
      { toolCalls: [{ callId: "c2", name: "slow_items", arguments: {} }] },
      { content: "timed out handled" },
    ]);
    const connection = await createHttpConnection();
    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const badTool = await client.createTool({
      name: "bad_items",
      kind: "http",
      inputSchema: { type: "object", properties: {} },
      config: { url: "/bad-output", method: "GET", risk: "read" },
      connectionId: connection.id,
      outputSchema: { type: "object", required: ["items"] },
    });
    const slowTool = await client.createTool({
      name: "slow_items",
      kind: "http",
      inputSchema: { type: "object", properties: {} },
      config: { url: "/slow", method: "GET", risk: "read", timeoutMs: 120 },
      connectionId: connection.id,
    });

    const first = await runAgent(
      "bad-output-agent",
      { instructions: "Read.", model: { model: "scripted" }, toolIds: [badTool.id] },
      "read bad",
    );
    expect(first.run.status).toBe("completed");
    expect(first.assistantContent).toBe("handled");
    expect(seen.filter((entry) => entry.path === "/bad-output")).toHaveLength(1);

    const second = await runAgent(
      "slow-agent",
      { instructions: "Read slowly.", model: { model: "scripted" }, toolIds: [slowTool.id] },
      "read slow",
    );
    expect(second.run.status).toBe("completed");
    expect(second.assistantContent).toBe("timed out handled");
    expect(seen.filter((entry) => entry.path === "/slow")).toHaveLength(1);
  });

  it("keeps published versions stable when a new version edits the draft destination", async () => {
    await startApp([]);
    const connection = await createHttpConnection();
    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const tool = await client.createTool({
      name: "versioned_items",
      kind: "http",
      inputSchema: { type: "object", properties: {} },
      config: { url: "/items", method: "GET", risk: "read" },
      connectionId: connection.id,
    });
    const v2 = await client.createToolVersion(tool.id, {
      schema: { type: "object", properties: {} },
      config: { url: "/items2", method: "GET", risk: "read" },
      connectionId: connection.id,
    });
    expect(v2.version).toBe(2);

    const detail = await client.getTool(tool.id);
    const versions = detail.versions as Array<{ version: number; config: Record<string, any> }>;
    const v1 = versions.find((entry) => entry.version === 1);
    const v2Row = versions.find((entry) => entry.version === 2);
    expect(v1?.config.url).toBe("/items");
    expect(v2Row?.config.url).toBe("/items2");
  });

  it("keeps legacy inline HTTP tools readable and executable without a connection", async () => {
    await startApp([
      { toolCalls: [{ callId: "c1", name: "legacy_items", arguments: {} }] },
      { content: "legacy done" },
    ]);
    const { run, assistantContent } = await runAgent(
      "legacy-agent",
      {
        instructions: "Read legacy.",
        model: { model: "scripted" },
        tools: [
          {
            name: "legacy_items",
            description: "Legacy inline read",
            kind: "http",
            inputSchema: { type: "object", properties: {} },
            url: `${mockBaseUrl}/items`,
            method: "GET",
            allowedHosts: ["127.0.0.1"],
          },
        ],
      },
      "read legacy",
    );
    expect(run.status).toBe("completed");
    expect(assistantContent).toBe("legacy done");
    expect(seen.filter((entry) => entry.path === "/items")).toHaveLength(1);
  });
});
