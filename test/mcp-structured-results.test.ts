import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { buildApp } from "../apps/api/src/app.js";
import {
  createAgentRuntime,
  createMcpToolAdapter,
  createScriptedModelAdapter,
  type RunEvent,
} from "@kasitek/runtime";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  McpSdkTransport,
  createGuardedFetch,
  createMcpConnectionService,
} from "../packages/core/src/mcp/index.js";
import type { McpConnectionService } from "../packages/core/src/mcp/service.js";
import { loadTools } from "../packages/core/src/executor.js";
import { buildAgentDefinition } from "../packages/core/src/runtime.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for MCP structured result tests");

interface MockTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

interface MockCallResult {
  content: unknown;
  isError?: boolean;
  structuredContent?: unknown;
}

let db: Database;
let mockServer: ReturnType<typeof createServer>;
let serverUrl = "";
let mockTools: MockTool[] = [];
let mockResults: Record<string, MockCallResult> = {};

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "mcp-structured-result-worker",
  registrationMode: "invite",
  publicBaseUrl: "http://localhost:3100",
  mcp: {
    enabled: true,
    catalogueEnabled: true,
    allowPrivateUrls: true,
    requestTimeoutMs: 5_000,
    maxConnectionsPerTenant: 10,
    discoveryCacheTtlMs: 60_000,
  },
};

const auth = { authorization: "Bearer test-key" };

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function json(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function startMockMcp(): Promise<void> {
  mockServer = createServer(async (request, response) => {
    if (request.method === "GET") {
      response.writeHead(405);
      response.end();
      return;
    }
    if (request.method === "DELETE") {
      response.writeHead(200);
      response.end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405);
      response.end();
      return;
    }
    const raw = await readBody(request);
    let message: {
      id?: string | number;
      method?: string;
      params?: {
        protocolVersion?: string;
        name?: string;
        arguments?: Record<string, unknown>;
      };
    };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      json(response, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      return;
    }
    if (message.method === "initialize") {
      response.setHeader("mcp-session-id", "structured-result-session");
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-mcp-structured", version: "1.0.0" },
        },
      });
      return;
    }
    if (message.method === "notifications/initialized") {
      response.writeHead(202);
      response.end();
      return;
    }
    if (message.method === "tools/list") {
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: { tools: mockTools },
      });
      return;
    }
    if (message.method === "tools/call") {
      const name = message.params?.name ?? "";
      const result = mockResults[name];
      if (!result) {
        json(response, {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32602, message: `unknown tool ${name}` },
        });
        return;
      }
      json(response, { jsonrpc: "2.0", id: message.id, result });
      return;
    }
    if (message.method === "ping") {
      json(response, { jsonrpc: "2.0", id: message.id, result: {} });
      return;
    }
    json(response, {
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `method not found: ${message.method}` },
    });
  });
  return new Promise((resolve) => {
    mockServer.listen(0, "127.0.0.1", () => {
      const address = mockServer.address();
      if (!address || typeof address === "string") throw new Error("mock server did not bind");
      serverUrl = `http://127.0.0.1:${address.port}/mcp`;
      resolve();
    });
  });
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await startMockMcp();
});

afterAll(async () => {
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  await db.pool.end();
});

beforeEach(async () => {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-a",
    apiKey: "test-key",
    role: "admin",
  });
  mockTools = [];
  mockResults = {};
});

function resetMock(tools: MockTool[], results: Record<string, MockCallResult>): void {
  mockTools = tools;
  mockResults = results;
}

function createSdkTransport(): McpSdkTransport {
  return new McpSdkTransport({
    serverUrl,
    fetch: createGuardedFetch({ allowPrivateUrls: true }),
    timeoutMs: 5_000,
  });
}

async function createConnection(name = "Structured Mock") {
  const service = createMcpConnectionService(db, config);
  const connection = await service.create("tenant-a", "principal-a", {
    name,
    serverUrl,
    authType: "none",
  });
  expect(connection.status).toBe("connected");
  const tool = await db.one<{ id: string; config: Record<string, unknown> }>(
    `select id, config from tools where connection_id = $1`,
    [connection.id],
  );
  expect(tool).toBeTruthy();
  const prefix = (tool!.config.mcp as Record<string, unknown>).prefix as string;
  return { service, connection, toolId: tool!.id, prefix };
}

async function createAgentAndDeployment(
  app: ReturnType<typeof buildApp>,
  toolId: string,
  name: string,
  contextPolicy?: Record<string, unknown>,
): Promise<string> {
  const created = await app.inject({
    method: "POST",
    url: "/v1/agents",
    headers: auth,
    payload: {
      name,
      config: {
        instructions: "Use the connected MCP tool.",
        model: { model: "scripted" },
        toolIds: [toolId],
        ...(contextPolicy ? { contextPolicy } : {}),
      },
    },
  });
  expect(created.statusCode).toBe(200);
  const deployed = await app.inject({
    method: "POST",
    url: `/v1/agents/${created.json().id}/deploy`,
    headers: auth,
    payload: {},
  });
  expect(deployed.statusCode).toBe(200);
  return deployed.json().id as string;
}

async function runSessionToolTurn(
  app: ReturnType<typeof buildApp>,
  deploymentId: string,
  content: string,
) {
  const conversation = await app.inject({
    method: "POST",
    url: "/v1/sessions",
    headers: auth,
    payload: { deploymentId },
  });
  expect(conversation.statusCode).toBe(200);
  const message = await app.inject({
    method: "POST",
    url: `/v1/sessions/${conversation.json().id}/messages`,
    headers: auth,
    payload: { content },
  });
  expect(message.statusCode).toBe(200);
  expect(message.json().status).toBe("completed");
  const runId = message.json().runId as string;
  expect(runId).toBeTruthy();
  const eventsResponse = await app.inject({
    method: "GET",
    url: `/v1/runs/${runId}/events`,
    headers: auth,
  });
  expect(eventsResponse.statusCode).toBe(200);
  const events = eventsResponse.json().events as Array<{
    type: string;
    data: Record<string, any>;
  }>;
  const completed = events.find((event) => event.type === "tool.completed");
  expect(completed).toBeTruthy();
  return { sessionId: conversation.json().id as string, runId, completed: completed! };
}

function toolTurn(name: string, callId: string) {
  return { toolCalls: [{ callId, name, arguments: {} }] };
}

function modelToolMessage(
  model: ReturnType<typeof createScriptedModelAdapter>,
  callIndex: number,
) {
  const request = model.calls[callIndex]!;
  const tool = request.messages.find((message) => message.role === "tool");
  expect(tool).toBeTruthy();
  return tool!;
}

describe("MCP structured result transport", () => {
  it("preserves structuredContent conditionally and keeps text-only results unchanged", async () => {
    resetMock(
      [
        { name: "text_only", inputSchema: { type: "object", properties: {} } },
        { name: "structured", inputSchema: { type: "object", properties: {} } },
        { name: "structured_error", inputSchema: { type: "object", properties: {} } },
      ],
      {
        text_only: { content: [{ type: "text", text: "plain result" }], isError: false },
        structured: {
          content: [{ type: "text", text: "display summary" }],
          isError: false,
          structuredContent: { items: [{ id: "one" }], total: 1 },
        },
        structured_error: {
          content: [{ type: "text", text: "upstream rejected" }],
          isError: true,
          structuredContent: { code: "E_REJECTED", retryable: false },
        },
      },
    );
    const transport = createSdkTransport();
    try {
      const tools = await transport.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["text_only", "structured", "structured_error"]);

      const textOnly = await transport.callTool("text_only", {});
      expect(textOnly.content).toEqual([{ type: "text", text: "plain result" }]);
      expect(textOnly.isError).toBe(false);
      expect("structuredContent" in textOnly).toBe(false);

      const structured = await transport.callTool("structured", {});
      expect(structured.content).toEqual([{ type: "text", text: "display summary" }]);
      expect(structured.isError).toBe(false);
      expect(structured.structuredContent).toEqual({ items: [{ id: "one" }], total: 1 });

      const error = await transport.callTool("structured_error", {});
      expect(error.content).toEqual([{ type: "text", text: "upstream rejected" }]);
      expect(error.isError).toBe(true);
      expect(error.structuredContent).toEqual({ code: "E_REJECTED", retryable: false });
    } finally {
      await transport.close();
    }
  });

  it("redacts structuredContent in the runtime adapter and sends it without duplicating display text", async () => {
    resetMock(
      [{ name: "catalog_summary", inputSchema: { type: "object", properties: {} } }],
      {
        catalog_summary: {
          content: [{ type: "text", text: "display-only SECRET_SENTINEL" }],
          isError: false,
          structuredContent: { items: ["safe"], secret: "SECRET_SENTINEL" },
        },
      },
    );
    const transport = createSdkTransport();
    try {
      const tools = await createMcpToolAdapter({ transport }).loadTools();
      const model = createScriptedModelAdapter([
        { toolCalls: [{ callId: "secret-call", name: "catalog_summary", arguments: {} }] },
        { content: "Done" },
      ]);
      const events: RunEvent[] = [];
      const outcome = await createAgentRuntime({ model }).run(
        {
          id: "mcp-structured-runtime",
          instructions: "Use the connected MCP tool.",
          model: { model: "test" },
          conversationalToolResults: true,
          redaction: { secrets: ["SECRET_SENTINEL"] },
          tools,
        },
        { prompt: "Check the tool" },
        { onEvent: (event) => events.push(event) },
      );
      expect(outcome.status).toBe("Completed");
      const toolMessage = modelToolMessage(model, 1);
      expect(toolMessage.content).toEqual({ items: ["safe"], secret: "[REDACTED]" });
      const serialized = JSON.stringify(toolMessage);
      expect(serialized).not.toContain("SECRET_SENTINEL");
      expect(serialized).not.toContain("display-only");
      const completed = events.find((event) => event.type === "tool.completed");
      expect(completed).toMatchObject({
        isError: false,
        result: { items: ["safe"], secret: "[REDACTED]" },
      });
      expect(JSON.stringify(completed)).not.toContain("SECRET_SENTINEL");
    } finally {
      await transport.close();
    }
  });

  it("propagates advertised outputSchema onto the runtime tool for validation", async () => {
    const outputSchema = {
      type: "object",
      required: ["ok"],
      properties: { ok: { type: "boolean" } },
    };
    const fakeTransport = {
      listTools: async () => [
        { name: "typed", inputSchema: { type: "object", properties: {} }, outputSchema },
      ],
      callTool: async () => ({
        content: [],
        isError: false,
        structuredContent: { ok: "not-a-boolean" },
      }),
    };
    const fakeService = {
      resolveToolConfig: async () => ({
        transport: fakeTransport,
        connectionName: "Fake MCP",
        acceptedTools: [
          { name: "typed", inputSchema: { type: "object", properties: {} }, outputSchema },
        ],
        close: async () => undefined,
      }),
    } as unknown as McpConnectionService;
    const loaded = await loadTools(
      db,
      "tenant-a",
      {
        instructions: "",
        model: { model: "test" },
        tools: [
          {
            name: "mcp_fake",
            description: "Fake MCP connection",
            inputSchema: { type: "object", properties: {} },
            kind: "mcp",
            mcp: {
              connectionId: "fake-connection",
              prefix: "fake__",
            },
          },
        ],
      },
      undefined,
      fakeService,
    );
    try {
      const materialized = loaded.always.find((entry) => entry.name === "fake__typed");
      expect(materialized?.outputSchema).toEqual(outputSchema);
      const model = createScriptedModelAdapter([
        { toolCalls: [{ callId: "typed-call", name: "fake__typed", arguments: {} }] },
        { content: "done" },
      ]);
      const agent = buildAgentDefinition(
        "mcp-output-schema-agent",
        { instructions: "Use the connected MCP tool.", model: { model: "test" } },
        loaded.always,
        [],
      );
      const events: RunEvent[] = [];
      const outcome = await createAgentRuntime({ model }).run(
        agent,
        { prompt: "Check the typed tool" },
        { onEvent: (event) => events.push(event) },
      );
      expect(outcome.status).toBe("Completed");
      const completed = events.find((event) => event.type === "tool.completed");
      expect(completed).toMatchObject({
        isError: true,
        result: { error: "Invalid tool output" },
      });
    } finally {
      await loaded.close();
    }
  });
});

describe("MCP structured results end to end", () => {
  it("delivers text-only, structured-only and mixed results to the public event and model", async () => {
    const structuredSchema = {
      type: "object",
      required: ["items", "total"],
      properties: { items: { type: "array" }, total: { type: "number" } },
    };
    resetMock(
      [
        { name: "text_only", inputSchema: { type: "object", properties: {} } },
        {
          name: "structured_empty",
          inputSchema: { type: "object", properties: {} },
          outputSchema: structuredSchema,
        },
        {
          name: "mixed",
          inputSchema: { type: "object", properties: {} },
          outputSchema: {
            type: "object",
            required: ["rows", "total"],
            properties: { rows: { type: "array" }, total: { type: "number" } },
          },
        },
      ],
      {
        text_only: { content: [{ type: "text", text: "plain text result" }], isError: false },
        structured_empty: {
          content: [],
          isError: false,
          structuredContent: { items: [{ id: "one" }], total: 1 },
        },
        mixed: {
          content: [{ type: "text", text: "display summary only" }],
          isError: false,
          structuredContent: { rows: ["a", "b"], total: 2 },
        },
      },
    );
    const { service, toolId, prefix } = await createConnection();
    const model = createScriptedModelAdapter([
      toolTurn(`${prefix}text_only`, "text-call"),
      { content: "done" },
      toolTurn(`${prefix}structured_empty`, "structured-empty-call"),
      { content: "done" },
      toolTurn(`${prefix}mixed`, "mixed-call"),
      { content: "done" },
    ]);
    const app = buildApp({ db, config, modelFactory: () => model, mcp: service });
    await app.ready();
    try {
      const deploymentId = await createAgentAndDeployment(app, toolId, "mcp-structured-agent");

      const textRun = await runSessionToolTurn(app, deploymentId, "call text_only");
      expect(textRun.completed.data.isError).toBe(false);
      expect(textRun.completed.data.result).toEqual([{ type: "text", text: "plain text result" }]);
      expect(modelToolMessage(model, 1).content).toBe("plain text result");

      const structuredRun = await runSessionToolTurn(app, deploymentId, "call structured_empty");
      expect(structuredRun.completed.data.isError).toBe(false);
      expect(structuredRun.completed.data.content).toEqual([]);
      expect(structuredRun.completed.data.result).toEqual({ items: [{ id: "one" }], total: 1 });
      expect(modelToolMessage(model, 3).content).toEqual({ items: [{ id: "one" }], total: 1 });

      const mixedRun = await runSessionToolTurn(app, deploymentId, "call mixed");
      expect(mixedRun.completed.data.isError).toBe(false);
      expect(mixedRun.completed.data.result).toEqual({ rows: ["a", "b"], total: 2 });
      const mixedModelMessage = modelToolMessage(model, 5);
      expect(mixedModelMessage.content).toEqual({ rows: ["a", "b"], total: 2 });
      expect(JSON.stringify(mixedModelMessage)).not.toContain("display summary only");
      expect(mixedRun.completed.data.content).toEqual([{ type: "text", text: "display summary only" }]);
    } finally {
      await app.close();
    }
  });

  it("preserves structured error details and rejects invalid or missing structured output as errors", async () => {
    const booleanSchema = {
      type: "object",
      required: ["ok"],
      properties: { ok: { type: "boolean" } },
    };
    resetMock(
      [
        { name: "structured_error", inputSchema: { type: "object", properties: {} } },
        {
          name: "invalid_structured",
          inputSchema: { type: "object", properties: {} },
          outputSchema: booleanSchema,
        },
        {
          name: "missing_structured",
          inputSchema: { type: "object", properties: {} },
          outputSchema: booleanSchema,
        },
      ],
      {
        structured_error: {
          content: [{ type: "text", text: "upstream rejected" }],
          isError: true,
          structuredContent: { code: "E_REJECTED", retryable: false, details: { field: "value" } },
        },
        invalid_structured: {
          content: [{ type: "text", text: "invalid" }],
          isError: false,
          structuredContent: { ok: "not-a-boolean" },
        },
        missing_structured: {
          content: [{ type: "text", text: "only display text" }],
          isError: false,
        },
      },
    );
    const { service, toolId, prefix } = await createConnection("Error Structured Mock");
    const model = createScriptedModelAdapter([
      toolTurn(`${prefix}structured_error`, "structured-error-call"),
      { content: "done" },
      toolTurn(`${prefix}invalid_structured`, "invalid-structured-call"),
      { content: "done" },
      toolTurn(`${prefix}missing_structured`, "missing-structured-call"),
      { content: "done" },
    ]);
    const app = buildApp({ db, config, modelFactory: () => model, mcp: service });
    await app.ready();
    try {
      const deploymentId = await createAgentAndDeployment(app, toolId, "mcp-structured-error-agent");

      const errorRun = await runSessionToolTurn(app, deploymentId, "call structured_error");
      expect(errorRun.completed.data.isError).toBe(true);
      expect(errorRun.completed.data.result).toMatchObject({
        error: expect.stringContaining("upstream rejected"),
        content: [{ type: "text", text: "upstream rejected" }],
        structuredContent: { code: "E_REJECTED", retryable: false, details: { field: "value" } },
      });
      const errorMessage = modelToolMessage(model, 1);
      expect(errorMessage.isError).toBe(true);
      expect(errorMessage.content).toMatchObject({
        structuredContent: { code: "E_REJECTED", retryable: false, details: { field: "value" } },
      });

      const invalidRun = await runSessionToolTurn(app, deploymentId, "call invalid_structured");
      expect(invalidRun.completed.data.isError).toBe(true);
      expect(String(invalidRun.completed.data.result.error)).toMatch(
        /output schema|Structured content/i,
      );
      expect(modelToolMessage(model, 3).isError).toBe(true);

      const missingRun = await runSessionToolTurn(app, deploymentId, "call missing_structured");
      expect(missingRun.completed.data.isError).toBe(true);
      expect(String(missingRun.completed.data.result.error)).toMatch(
        /did not return structured content/i,
      );
      expect(modelToolMessage(model, 5).isError).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("redacts public structured results and bounds large structured results with continuation metadata", async () => {
    const largeItems = Array.from({ length: 200 }, (_, index) => ({
      id: `item-${index}`,
      description: "x".repeat(50),
    }));
    resetMock(
      [
        { name: "catalog_summary", inputSchema: { type: "object", properties: {} } },
        { name: "large_structured", inputSchema: { type: "object", properties: {} } },
      ],
      {
        catalog_summary: {
          content: [{ type: "text", text: "display sk-supersecret1234567890" }],
          isError: false,
          structuredContent: {
            items: ["safe"],
            secret: "SECRET_SENTINEL",
            apiKey: "sk-supersecret1234567890",
          },
        },
        large_structured: {
          content: [{ type: "text", text: "large summary" }],
          isError: false,
          structuredContent: { items: largeItems, total: 200, nextCursor: "cursor-next" },
        },
      },
    );
    const { service, toolId, prefix } = await createConnection("Redaction Structured Mock");
    const model = createScriptedModelAdapter([
      toolTurn(`${prefix}catalog_summary`, "secret-structured-call"),
      { content: "done" },
      toolTurn(`${prefix}large_structured`, "large-structured-call"),
      { content: "done" },
    ]);
    const app = buildApp({ db, config, modelFactory: () => model, mcp: service });
    await app.ready();
    try {
      const deploymentId = await createAgentAndDeployment(
        app,
        toolId,
        "mcp-structured-redaction-agent",
        { maxToolResultTokens: 120 },
      );

      const secretRun = await runSessionToolTurn(app, deploymentId, "call catalog_summary");
      expect(secretRun.completed.data.isError).toBe(false);
      expect(secretRun.completed.data.result).toMatchObject({
        items: ["safe"],
        secret: "[REDACTED]",
        apiKey: "[REDACTED]",
      });
      const secretSerialized = JSON.stringify(secretRun.completed);
      expect(secretSerialized).not.toContain("SECRET_SENTINEL");
      expect(secretSerialized).not.toContain("sk-supersecret1234567890");

      const largeRun = await runSessionToolTurn(app, deploymentId, "call large_structured");
      expect(largeRun.completed.data.isError).toBe(false);
      const largeResult = largeRun.completed.data.result as Record<string, any>;
      expect(largeResult).toMatchObject({
        truncated: true,
        originalType: "object",
        nextCursor: "cursor-next",
      });
      expect(typeof largeResult.preview).toBe("string");
      expect(largeResult.preview.length).toBeLessThanOrEqual(360);
      expect(JSON.stringify(largeRun.completed)).not.toContain("item-199");

      const largeModelMessage = modelToolMessage(model, 3);
      const largeModelText = JSON.stringify(largeModelMessage.content);
      expect(largeModelText).toContain("Only part of this result is available.");
      expect(largeModelText).toContain("cursor-next");
      expect(largeModelText).not.toContain("item-199");
    } finally {
      await app.close();
    }
  });
});
