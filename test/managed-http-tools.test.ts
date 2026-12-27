import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter, type ToolExecutionContext } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { executeHttpTool, HttpToolError } from "../packages/core/src/http-tools.js";
import { toolDefinition } from "../packages/core/src/runtime.js";
import { PgToolEffectStore, ToolEffectReconciliationRequiredError } from "../packages/core/src/tool-effects.js";
import type { AgentVersionConfig, ToolConfig } from "../packages/contracts/src/types.js";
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

interface RecordedRequest {
  method: string;
  path: string;
  search: string;
  headers: IncomingMessage["headers"];
  body: string;
}

function makeHttpTool(overrides: Partial<ToolConfig>): ToolConfig {
  return {
    name: "test_http_tool",
    description: "Test HTTP tool",
    inputSchema: { type: "object", properties: {} },
    kind: "http",
    method: "GET",
    allowedHosts: ["127.0.0.1"],
    ...overrides,
  };
}

function makeCtx(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    runId: "run-track2",
    turn: 1,
    callId: "call-1",
    identity: { tenantId: "tenant-a", principalId: "principal-a", grants: [] },
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function readIncomingBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

describe("Track 2 managed HTTP tool hardening", () => {
  let primaryServer: ReturnType<typeof createServer>;
  let secondaryServer: ReturnType<typeof createServer>;
  let primaryBaseUrl = "";
  let secondaryBaseUrl = "";
  const primarySeen: RecordedRequest[] = [];
  const secondarySeen: RecordedRequest[] = [];
  const statusSequence = new Map<string, number[]>();

  function nextStatus(key: string, fallback: number): number {
    const queue = statusSequence.get(key);
    if (!queue || queue.length === 0) return fallback;
    return queue.shift() ?? fallback;
  }

  beforeAll(async () => {
    primaryServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const body = await readIncomingBody(req);
      primarySeen.push({
        method: req.method ?? "GET",
        path: url.pathname,
        search: url.search,
        headers: req.headers,
        body,
      });

      if (url.pathname === "/json") {
        mockJson(res, { ok: true, value: 42 });
        return;
      }
      if (url.pathname === "/text") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end("plain ok");
        return;
      }
      if (url.pathname === "/empty") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (url.pathname === "/oversized") {
        const compressed = gzipSync(JSON.stringify({ payload: "a".repeat(2048) }));
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
          "content-length": String(compressed.byteLength),
        });
        res.end(compressed);
        return;
      }
      if (url.pathname === "/malformed-json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{not valid json");
        return;
      }
      if (url.pathname === "/html") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>unexpected</body></html>");
        return;
      }
      if (url.pathname === "/bad-schema" && req.method === "POST") {
        mockJson(res, { wrong: true });
        return;
      }
      if (url.pathname === "/status-400") {
        mockJson(res, { error: "bad" }, 400);
        return;
      }
      if (url.pathname === "/status-401") {
        mockJson(res, { error: "unauthorized" }, 401);
        return;
      }
      if (url.pathname === "/status-403") {
        mockJson(res, { error: "forbidden" }, 403);
        return;
      }
      if (url.pathname === "/retry-429") {
        const status = nextStatus("429", 200);
        if (status === 429) {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "0.15" });
          res.end(JSON.stringify({ error: "rate limited" }));
          return;
        }
        mockJson(res, { ok: true, recovered: "429" });
        return;
      }
      if (url.pathname === "/retry-503") {
        const status = nextStatus("503", 200);
        if (status === 503) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unavailable" }));
          return;
        }
        mockJson(res, { ok: true, recovered: "503" });
        return;
      }
      if (url.pathname === "/always-503-retry-after") {
        res.writeHead(503, { "content-type": "application/json", "retry-after": "10" });
        res.end(JSON.stringify({ error: "unavailable" }));
        return;
      }
      if (url.pathname === "/redirect-cross-origin") {
        res.writeHead(302, { location: `${secondaryBaseUrl}/steal` });
        res.end();
        return;
      }
      if (url.pathname === "/echo") {
        mockJson(res, {
          method: req.method,
          search: url.search,
          host: req.headers.host ?? null,
          authorization: req.headers.authorization ?? null,
          signature: req.headers["x-signature"] ?? null,
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    secondaryServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const body = await readIncomingBody(req);
      secondarySeen.push({
        method: req.method ?? "GET",
        path: url.pathname,
        search: url.search,
        headers: req.headers,
        body,
      });
      mockJson(res, { leaked: true });
    });

    await new Promise<void>((resolve) => {
      primaryServer.listen(0, "127.0.0.1", () => {
        const address = primaryServer.address() as { port: number };
        primaryBaseUrl = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });
    await new Promise<void>((resolve) => {
      secondaryServer.listen(0, "127.0.0.1", () => {
        const address = secondaryServer.address() as { port: number };
        secondaryBaseUrl = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => primaryServer.close(() => resolve()));
    await new Promise<void>((resolve) => secondaryServer.close(() => resolve()));
  });

  beforeEach(() => {
    primarySeen.length = 0;
    secondarySeen.length = 0;
    statusSequence.clear();
  });

  it("handles JSON, text/plain, and 204 empty success responses cleanly", async () => {
    const jsonResult = await executeHttpTool(makeHttpTool({ url: `${primaryBaseUrl}/json` }), {}, makeCtx());
    expect(jsonResult).toEqual({ ok: true, value: 42 });

    const textResult = await executeHttpTool(makeHttpTool({ url: `${primaryBaseUrl}/text` }), {}, makeCtx());
    expect(textResult).toBe("plain ok");

    const emptyResult = await executeHttpTool(makeHttpTool({ url: `${primaryBaseUrl}/empty` }), {}, makeCtx());
    expect(emptyResult).toEqual({ ok: true, status: 204, empty: true });
  });

  it("enforces pre-parse decoded byte cap and classifies malformed/unexpected responses", async () => {
    await expect(
      executeHttpTool(
        makeHttpTool({ url: `${primaryBaseUrl}/oversized`, maxResponseBytes: 512 }),
        {},
        makeCtx(),
      ),
    ).rejects.toMatchObject({
      name: "HttpToolError",
      code: "HTTP_RESPONSE_TOO_LARGE",
      retryable: false,
      definitive: false,
    });

    await expect(
      executeHttpTool(makeHttpTool({ url: `${primaryBaseUrl}/malformed-json` }), {}, makeCtx()),
    ).rejects.toMatchObject({
      name: "HttpToolError",
      code: "HTTP_MALFORMED_RESPONSE",
      retryable: false,
      definitive: false,
    });

    await expect(
      executeHttpTool(makeHttpTool({ url: `${primaryBaseUrl}/html` }), {}, makeCtx()),
    ).rejects.toMatchObject({
      name: "HttpToolError",
      code: "HTTP_UNEXPECTED_CONTENT_TYPE",
      retryable: false,
      definitive: false,
      contentType: "text/html",
    });
  });

  it("does not repeat manual writes returning malformed JSON, unexpected content-type, or schema mismatch", async () => {
    const effectStore = new PgToolEffectStore(db, "tenant-a");

    const malformedTool = toolDefinition(
      makeHttpTool({
        name: "manual_malformed",
        url: `${primaryBaseUrl}/malformed-json`,
        method: "POST",
        risk: "write",
        retry: { mode: "manual", maxAttempts: 3 },
      }),
      effectStore,
    );
    const malformedCtx = makeCtx({ callId: "c-malformed", idempotencyKey: "key-manual-malformed" });
    await expect(malformedTool.execute({ amount: 10 }, malformedCtx)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ToolEffectReconciliationRequiredError &&
        err.code === "EFFECT_RECONCILIATION_REQUIRED",
    );
    await expect(malformedTool.execute({ amount: 10 }, malformedCtx)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ToolEffectReconciliationRequiredError &&
        err.code === "EFFECT_RECONCILIATION_REQUIRED",
    );
    expect(primarySeen.filter((entry) => entry.path === "/malformed-json" && entry.method === "POST")).toHaveLength(1);
    const malformedRecord = await effectStore.lookup("manual_malformed", "key-manual-malformed");
    expect(malformedRecord?.status).toBe("unknown");
    expect(malformedRecord?.reconciliationState).toBe("required");

    const htmlTool = toolDefinition(
      makeHttpTool({
        name: "manual_html",
        url: `${primaryBaseUrl}/html`,
        method: "POST",
        risk: "write",
        retry: { mode: "manual", maxAttempts: 3 },
      }),
      effectStore,
    );
    const htmlCtx = makeCtx({ callId: "c-html", idempotencyKey: "key-manual-html" });
    await expect(htmlTool.execute({ amount: 20 }, htmlCtx)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ToolEffectReconciliationRequiredError &&
        err.code === "EFFECT_RECONCILIATION_REQUIRED",
    );
    await expect(htmlTool.execute({ amount: 20 }, htmlCtx)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ToolEffectReconciliationRequiredError &&
        err.code === "EFFECT_RECONCILIATION_REQUIRED",
    );
    expect(primarySeen.filter((entry) => entry.path === "/html" && entry.method === "POST")).toHaveLength(1);

    // Schema validation executes in @kasitek/runtime after toolDefinition marks the
    // effect completed, so replay returns the recorded output without a second POST.
    const schemaTool = toolDefinition(
      makeHttpTool({
        name: "manual_bad_schema",
        url: `${primaryBaseUrl}/bad-schema`,
        method: "POST",
        risk: "write",
        retry: { mode: "manual", maxAttempts: 3 },
        outputSchema: { type: "object", required: ["id"] },
      }),
      effectStore,
    );
    const schemaCtx = makeCtx({ callId: "c-schema", idempotencyKey: "key-manual-schema" });
    const first = await schemaTool.execute({ amount: 30 }, schemaCtx);
    const second = await schemaTool.execute({ amount: 30 }, schemaCtx);
    expect(first).toEqual({ wrong: true });
    expect(second).toEqual({ wrong: true });
    expect(primarySeen.filter((entry) => entry.path === "/bad-schema" && entry.method === "POST")).toHaveLength(1);
    const schemaRecord = await effectStore.lookup("manual_bad_schema", "key-manual-schema");
    expect(schemaRecord?.status).toBe("completed");
  });

  it("applies exact retry rules for 400, 401, 403, 429 Retry-After, 503 reads/deduplicated writes, and manual writes", async () => {
    for (const status of [400, 401, 403] as const) {
      primarySeen.length = 0;
      await expect(
        executeHttpTool(
          makeHttpTool({
            url: `${primaryBaseUrl}/status-${status}`,
            retry: { mode: "deduplicated", maxAttempts: 3, backoffMs: 10 },
          }),
          {},
          makeCtx(),
        ),
      ).rejects.toMatchObject({
        code: `HTTP_${status}`,
        statusCode: status,
        retryable: false,
        definitive: true,
      });
      expect(primarySeen).toHaveLength(1);
    }

    primarySeen.length = 0;
    statusSequence.set("429", [429]);
    const started429 = Date.now();
    const res429 = await executeHttpTool(
      makeHttpTool({
        url: `${primaryBaseUrl}/retry-429`,
        retry: { mode: "deduplicated", maxAttempts: 3, backoffMs: 5 },
      }),
      {},
      makeCtx(),
    );
    const elapsed429 = Date.now() - started429;
    expect(res429).toEqual({ ok: true, recovered: "429" });
    expect(primarySeen).toHaveLength(2);
    expect(elapsed429).toBeGreaterThanOrEqual(120);

    primarySeen.length = 0;
    statusSequence.set("503", [503]);
    const resRead503 = await executeHttpTool(
      makeHttpTool({
        url: `${primaryBaseUrl}/retry-503`,
        method: "GET",
        risk: "read",
        retry: { maxAttempts: 3, backoffMs: 10 },
      }),
      {},
      makeCtx(),
    );
    expect(resRead503).toEqual({ ok: true, recovered: "503" });
    expect(primarySeen).toHaveLength(2);

    primarySeen.length = 0;
    statusSequence.set("503", [503]);
    const resWrite503 = await executeHttpTool(
      makeHttpTool({
        url: `${primaryBaseUrl}/retry-503`,
        method: "POST",
        risk: "write",
        retry: { mode: "deduplicated", maxAttempts: 3, backoffMs: 10 },
        idempotencyHeader: "idempotency-key",
      }),
      { name: "job" },
      makeCtx({ idempotencyKey: "dedup-key-503" }),
    );
    expect(resWrite503).toEqual({ ok: true, recovered: "503" });
    expect(primarySeen).toHaveLength(2);
    const key1 = primarySeen[0]?.headers["idempotency-key"];
    const key2 = primarySeen[1]?.headers["idempotency-key"];
    expect(key1).toBe("dedup-key-503");
    expect(key2).toBe(key1);

    primarySeen.length = 0;
    statusSequence.set("503", [503]);
    await expect(
      executeHttpTool(
        makeHttpTool({
          url: `${primaryBaseUrl}/retry-503`,
          method: "POST",
          risk: "write",
          retry: { mode: "manual", maxAttempts: 3, backoffMs: 10 },
        }),
        { name: "once" },
        makeCtx({ idempotencyKey: "manual-key-503" }),
      ),
    ).rejects.toMatchObject({
      code: "HTTP_503",
      statusCode: 503,
      retryable: true,
      definitive: false,
    });
    expect(primarySeen).toHaveLength(1);
  });

  it("aborts retry sleep immediately on caller AbortController abort and enforces totalDeadlineMs", async () => {
    const controller = new AbortController();
    const startedAbort = Date.now();
    const timer = setTimeout(() => controller.abort(), 50);
    try {
      await expect(
        executeHttpTool(
          makeHttpTool({
            url: `${primaryBaseUrl}/always-503-retry-after`,
            retry: { mode: "deduplicated", maxAttempts: 3, backoffMs: 10 },
            totalDeadlineMs: 15_000,
          }),
          {},
          makeCtx({ signal: controller.signal }),
        ),
      ).rejects.toMatchObject({
        code: "HTTP_ABORTED",
        retryable: false,
        definitive: false,
      });
    } finally {
      clearTimeout(timer);
    }
    expect(Date.now() - startedAbort).toBeLessThan(2_000);
    expect(primarySeen).toHaveLength(1);

    primarySeen.length = 0;
    const startedDeadline = Date.now();
    await expect(
      executeHttpTool(
        makeHttpTool({
          url: `${primaryBaseUrl}/always-503-retry-after`,
          retry: { mode: "deduplicated", maxAttempts: 5, backoffMs: 10 },
          totalDeadlineMs: 120,
        }),
        {},
        makeCtx(),
      ),
    ).rejects.toMatchObject({
      code: "HTTP_TIMEOUT",
      retryable: false,
      definitive: false,
    });
    expect(Date.now() - startedDeadline).toBeLessThan(2_000);
    expect(primarySeen.length).toBeLessThan(5);
  });

  it("blocks redirects to private IPs and cross-origin redirects without leaking credentials", async () => {
    let fetchCalls = 0;
    const fakeFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data" },
      });
    };
    await expect(
      executeHttpTool(
        makeHttpTool({
          url: "http://93.184.216.34/start",
          allowedHosts: undefined,
          allowPrivateUrls: false,
        }),
        {},
        makeCtx(),
        fakeFetch,
      ),
    ).rejects.toMatchObject({
      name: "HttpToolError",
      code: "HTTP_PRIVATE_ADDRESS_BLOCKED",
      retryable: false,
      definitive: true,
    });
    expect(fetchCalls).toBe(1);

    await expect(
      executeHttpTool(
        makeHttpTool({
          url: `${primaryBaseUrl}/redirect-cross-origin`,
          httpAuth: { type: "bearer", token: "top-secret-bearer" },
        }),
        {},
        makeCtx(),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof HttpToolError &&
        err.code === "HTTP_CROSS_ORIGIN_REDIRECT_BLOCKED" &&
        err.definitive === true &&
        err.retryable === false,
    );
    expect(secondarySeen).toHaveLength(0);

    await expect(
      executeHttpTool(
        makeHttpTool({
          url: `${primaryBaseUrl}/redirect-cross-origin`,
          httpAuth: { type: "api_key", location: "query", name: "api_key", value: "top-secret-query-key" },
        }),
        {},
        makeCtx(),
      ),
    ).rejects.toMatchObject({
      code: "HTTP_CROSS_ORIGIN_REDIRECT_BLOCKED",
      definitive: true,
      retryable: false,
    });
    expect(secondarySeen).toHaveLength(0);
  });

  it("prevents model arguments from altering origin or injecting protected headers/query credentials", async () => {
    const signingSecret = "track2-hmac-signing-secret";
    const getArgs = {
      api_key: "attacker-override",
      host: "evil.example",
      authorization: "Bearer forged-token",
      "x-signature": "forged-sig",
      url: "https://evil.example:9999/pwn",
      q: "legit",
    };
    const getResult = (await executeHttpTool(
      makeHttpTool({
        url: `${primaryBaseUrl}/echo`,
        method: "GET",
        httpAuth: { type: "api_key", location: "query", name: "api_key", value: "real-query-key" },
        signingSecret,
      }),
      getArgs,
      makeCtx({ callId: "c-args-get" }),
    )) as Record<string, unknown>;

    expect(primarySeen).toHaveLength(1);
    const getReq = primarySeen[0]!;
    const expectedPort = new URL(primaryBaseUrl).port;
    const targetUrl = new URL(`${primaryBaseUrl}${getReq.path}${getReq.search}`);
    expect(targetUrl.searchParams.get("api_key")).toBe("real-query-key");
    expect(targetUrl.searchParams.get("q")).toBe("legit");
    expect(getReq.headers.host).toBe(`127.0.0.1:${expectedPort}`);
    expect(getReq.headers.authorization).toBeUndefined();
    const expectedGetSig = createHmac("sha256", signingSecret)
      .update(`${String(getReq.headers["x-timestamp"])}\nGET\n${targetUrl.toString()}\n${JSON.stringify(getArgs)}`)
      .digest("hex");
    expect(getReq.headers["x-signature"]).toBe(expectedGetSig);
    expect(getResult.host).toBe(`127.0.0.1:${expectedPort}`);

    primarySeen.length = 0;
    await executeHttpTool(
      makeHttpTool({
        url: `${primaryBaseUrl}/echo`,
        method: "POST",
        httpAuth: { type: "bearer", token: "real-bearer-token" },
        signingSecret,
      }),
      {
        authorization: "Bearer forged",
        host: "evil.example",
        "x-signature": "forged",
        url: "https://evil.example/pwn",
      },
      makeCtx({ callId: "c-args-post" }),
    );
    expect(primarySeen).toHaveLength(1);
    const postReq = primarySeen[0]!;
    expect(postReq.headers.authorization).toBe("Bearer real-bearer-token");
    expect(postReq.headers.host).toBe(`127.0.0.1:${expectedPort}`);
    expect(postReq.headers["x-signature"]).not.toBe("forged");

    await expect(
      executeHttpTool(
        makeHttpTool({
          url: `${primaryBaseUrl}/echo`,
          httpAuth: { type: "api_key", location: "header", name: "x-signature", value: "evil" },
        }),
        {},
        makeCtx(),
      ),
    ).rejects.toMatchObject({
      code: "HTTP_PROTECTED_HEADER",
      retryable: false,
      definitive: true,
    });
  });

  it("blocks rollback and execution when an HTTP connection is disabled or revoked without restoring credentials", async () => {
    await startApp([]);

    const connDisabled = await request("POST", "/v1/http-connections", {
      name: "Rollback Disabled Conn",
      baseUrl: primaryBaseUrl,
      authType: "bearer",
      secret: "disabled-secret-marker",
    });
    expect(connDisabled.status).toBe(201);
    const disabledConnId = connDisabled.body.connection.id as string;

    const agent1 = await request("POST", "/v1/agents", {
      name: "rollback-disabled-agent",
      config: {
        instructions: "Read items.",
        model: { model: "scripted" },
        tools: [
          {
            name: "items_v1",
            description: "Fetch items v1",
            kind: "http",
            inputSchema: { type: "object", properties: {} },
            url: `${primaryBaseUrl}/json`,
            method: "GET",
            connectionId: disabledConnId,
            allowedHosts: ["127.0.0.1"],
          },
        ],
      },
    });
    expect(agent1.status, JSON.stringify(agent1.body)).toBe(200);
    const dep1 = await request("POST", `/v1/agents/${agent1.body.id}/deploy`, { versionId: agent1.body.versionId });
    expect(dep1.status).toBe(200);
    const act1 = await request("POST", `/v1/agents/${agent1.body.id}/activate`, { versionId: agent1.body.versionId });
    expect(act1.status, JSON.stringify(act1.body)).toBe(201);

    const v2 = await request("POST", `/v1/agents/${agent1.body.id}/versions`, {
      config: { instructions: "No tools v2.", model: { model: "scripted" }, tools: [] },
    });
    expect(v2.status, JSON.stringify(v2.body)).toBe(200);
    const dep2 = await request("POST", `/v1/agents/${agent1.body.id}/deploy`, { versionId: v2.body.id });
    expect(dep2.status).toBe(200);
    const act2 = await request("POST", `/v1/agents/${agent1.body.id}/activate`, { versionId: v2.body.id });
    expect(act2.status, JSON.stringify(act2.body)).toBe(201);

    const disabled = await request("DELETE", `/v1/http-connections/${disabledConnId}`);
    expect(disabled.status).toBe(200);
    expect(disabled.body).toEqual({ deleted: false, disabled: true, references: 1 });

    const rollbackDisabled = await request("POST", `/v1/agents/${agent1.body.id}/rollback`, {
      toDeploymentId: dep1.body.id,
    });
    expect(rollbackDisabled.status).toBe(409);
    expect(rollbackDisabled.body.error.code).toBe("ACTIVATION_BLOCKED");

    const sessionDisabled = await request("POST", "/v1/sessions", { deploymentId: dep1.body.id });
    expect(sessionDisabled.status).toBe(200);
    const sentDisabled = await request("POST", `/v1/sessions/${sessionDisabled.body.id}/messages`, {
      content: "run v1",
    });
    expect(sentDisabled.status).toBe(200);
    const runDisabled = await pollRun(sentDisabled.body.runId);
    expect(runDisabled.status).toBe("failed");
    expect(primarySeen).toHaveLength(0);

    // Revoked connection clears stored secret and blocks both rollback and direct v1 execution.
    const connRevoked = await request("POST", "/v1/http-connections", {
      name: "Rollback Revoked Conn",
      baseUrl: primaryBaseUrl,
      authType: "bearer",
      secret: "revoked-secret-marker",
    });
    expect(connRevoked.status).toBe(201);
    const revokedConnId = connRevoked.body.connection.id as string;

    const agent2 = await request("POST", "/v1/agents", {
      name: "rollback-revoked-agent",
      config: {
        instructions: "Read items.",
        model: { model: "scripted" },
        tools: [
          {
            name: "items_revoked_v1",
            description: "Fetch items with revoked conn",
            kind: "http",
            inputSchema: { type: "object", properties: {} },
            url: `${primaryBaseUrl}/json`,
            method: "GET",
            connectionId: revokedConnId,
            allowedHosts: ["127.0.0.1"],
          },
        ],
      },
    });
    expect(agent2.status, JSON.stringify(agent2.body)).toBe(200);
    const revDep1 = await request("POST", `/v1/agents/${agent2.body.id}/deploy`, { versionId: agent2.body.versionId });
    expect(revDep1.status).toBe(200);
    const revAct1 = await request("POST", `/v1/agents/${agent2.body.id}/activate`, { versionId: agent2.body.versionId });
    expect(revAct1.status, JSON.stringify(revAct1.body)).toBe(201);

    const revV2 = await request("POST", `/v1/agents/${agent2.body.id}/versions`, {
      config: { instructions: "No tools v2.", model: { model: "scripted" }, tools: [] },
    });
    expect(revV2.status).toBe(200);
    const revAct2 = await request("POST", `/v1/agents/${agent2.body.id}/activate`, { versionId: revV2.body.id });
    expect(revAct2.status, JSON.stringify(revAct2.body)).toBe(201);

    const revoked = await request("POST", `/v1/connections/http:${revokedConnId}/revoke`, {
      reason: "compromised",
    });
    expect(revoked.status).toBe(200);
    expect(revoked.body).toEqual({ revoked: true });

    const rollbackRevoked = await request("POST", `/v1/agents/${agent2.body.id}/rollback`, {
      toDeploymentId: revDep1.body.id,
    });
    expect(rollbackRevoked.status).toBe(409);
    expect(rollbackRevoked.body.error.code).toBe("ACTIVATION_BLOCKED");

    const sessionRevoked = await request("POST", "/v1/sessions", { deploymentId: revDep1.body.id });
    expect(sessionRevoked.status).toBe(200);
    const sentRevoked = await request("POST", `/v1/sessions/${sessionRevoked.body.id}/messages`, {
      content: "run revoked v1",
    });
    expect(sentRevoked.status).toBe(200);
    const runRevoked = await pollRun(sentRevoked.body.runId);
    expect(runRevoked.status).toBe("failed");
    expect(primarySeen).toHaveLength(0);

    const dbRow = await db.one<{
      status: string;
      encrypted_secret: string | null;
      auth_secret_ref_id: string | null;
      last_error_code: string | null;
    }>(
      `select status, encrypted_secret, auth_secret_ref_id, last_error_code
       from http_connections where id = $1`,
      [revokedConnId],
    );
    expect(dbRow).toEqual({
      status: "disabled",
      encrypted_secret: null,
      auth_secret_ref_id: null,
      last_error_code: "REVOKED",
    });
  });
});
