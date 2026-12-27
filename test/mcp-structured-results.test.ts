import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType, jsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/types.js";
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
  execution?: { taskSupport?: "optional" | "required" | "forbidden" };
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
let mockListHandler:
  | ((cursor: string | undefined) => { tools: MockTool[]; nextCursor?: string })
  | undefined;
let toolsCallCount = 0;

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
        cursor?: string;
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
      const result = mockListHandler
        ? mockListHandler(message.params?.cursor)
        : { tools: mockTools };
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result,
      });
      return;
    }
    if (message.method === "tools/call") {
      toolsCallCount += 1;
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
  mockListHandler = undefined;
  toolsCallCount = 0;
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

  it("skips output schema validation on isError results while preserving, redacting and bounding error details", async () => {
    const strictSchema = {
      type: "object",
      required: ["ok"],
      properties: { ok: { type: "boolean" } },
    };
    const largeErrorItems = Array.from({ length: 200 }, (_, index) => ({
      id: `item-${index}`,
      description: "x".repeat(50),
    }));
    resetMock(
      [
        {
          name: "schema_error_with_structured",
          inputSchema: { type: "object", properties: {} },
          outputSchema: strictSchema,
        },
        {
          name: "schema_error_without_structured",
          inputSchema: { type: "object", properties: {} },
          outputSchema: strictSchema,
        },
        {
          name: "schema_error_large",
          inputSchema: { type: "object", properties: {} },
          outputSchema: strictSchema,
        },
      ],
      {
        schema_error_with_structured: {
          content: [{ type: "text", text: "rejected SECRET_SENTINEL sk-supersecret1234567890" }],
          isError: true,
          structuredContent: {
            code: "E_REJECTED",
            details: { field: "email" },
            secret: "SECRET_SENTINEL",
            apiKey: "sk-supersecret1234567890",
          },
        },
        schema_error_without_structured: {
          content: [{ type: "text", text: "plain upstream failure" }],
          isError: true,
        },
        schema_error_large: {
          content: [{ type: "text", text: "large upstream failure" }],
          isError: true,
          structuredContent: {
            code: "E_TOO_LARGE",
            items: largeErrorItems,
            nextCursor: "err-cursor-next",
          },
        },
      },
    );

    const transport = createSdkTransport();
    try {
      await transport.listTools();

      const withStructured = await transport.callTool("schema_error_with_structured", {});
      expect(withStructured).toEqual({
        content: [{ type: "text", text: "rejected SECRET_SENTINEL sk-supersecret1234567890" }],
        isError: true,
        structuredContent: {
          code: "E_REJECTED",
          details: { field: "email" },
          secret: "SECRET_SENTINEL",
          apiKey: "sk-supersecret1234567890",
        },
      });

      const withoutStructured = await transport.callTool("schema_error_without_structured", {});
      expect(withoutStructured).toEqual({
        content: [{ type: "text", text: "plain upstream failure" }],
        isError: true,
      });
      expect("structuredContent" in withoutStructured).toBe(false);

      // Verify runtime redaction scrubs SECRET_SENTINEL across both content and
      // structuredContent on error results for both events and model messages.
      const adapterTools = await createMcpToolAdapter({ transport }).loadTools();
      const runtimeModel = createScriptedModelAdapter([
        toolTurn("schema_error_with_structured", "runtime-schema-error-call"),
        { content: "done" },
      ]);
      const runtimeEvents: RunEvent[] = [];
      const runtimeOutcome = await createAgentRuntime({ model: runtimeModel }).run(
        {
          id: "mcp-schema-error-runtime",
          instructions: "Use the connected MCP tool.",
          model: { model: "test" },
          conversationalToolResults: true,
          redaction: { secrets: ["SECRET_SENTINEL", "sk-supersecret1234567890"] },
          tools: adapterTools,
        },
        { prompt: "Call schema_error_with_structured" },
        { onEvent: (event) => runtimeEvents.push(event) },
      );
      expect(runtimeOutcome.status).toBe("Completed");
      const runtimeCompleted = runtimeEvents.find((event) => event.type === "tool.completed");
      expect(runtimeCompleted).toMatchObject({
        isError: true,
        result: {
          error: expect.stringContaining("rejected [REDACTED] [REDACTED]"),
          content: [{ type: "text", text: "rejected [REDACTED] [REDACTED]" }],
          structuredContent: {
            code: "E_REJECTED",
            details: { field: "email" },
            secret: "[REDACTED]",
            apiKey: "[REDACTED]",
          },
        },
      });
      expect(JSON.stringify(runtimeCompleted)).not.toContain("SECRET_SENTINEL");
      expect(JSON.stringify(runtimeCompleted)).not.toContain("sk-supersecret1234567890");
      const runtimeToolMessage = modelToolMessage(runtimeModel, 1);
      expect(runtimeToolMessage.isError).toBe(true);
      expect(runtimeToolMessage.content).toMatchObject({
        content: [{ type: "text", text: "rejected [REDACTED] [REDACTED]" }],
        structuredContent: {
          code: "E_REJECTED",
          details: { field: "email" },
          secret: "[REDACTED]",
          apiKey: "[REDACTED]",
        },
      });
      expect(JSON.stringify(runtimeToolMessage)).not.toContain("SECRET_SENTINEL");
      expect(JSON.stringify(runtimeToolMessage)).not.toContain("sk-supersecret1234567890");
    } finally {
      await transport.close();
    }

    const { service, toolId, prefix } = await createConnection("Schema Error Mock");
    // In buildApp, appendEvent uses pattern/key-based redactSecrets (no per-agent custom secret list).
    mockResults.schema_error_with_structured = {
      content: [{ type: "text", text: "rejected sk-supersecret1234567890" }],
      isError: true,
      structuredContent: {
        code: "E_REJECTED",
        details: { field: "email" },
        secret: "SECRET_SENTINEL",
        apiKey: "sk-supersecret1234567890",
      },
    };
    const model = createScriptedModelAdapter([
      toolTurn(`${prefix}schema_error_with_structured`, "schema-error-structured-call"),
      { content: "done" },
      toolTurn(`${prefix}schema_error_without_structured`, "schema-error-plain-call"),
      { content: "done" },
      toolTurn(`${prefix}schema_error_large`, "schema-error-large-call"),
      { content: "done" },
    ]);
    const app = buildApp({ db, config, modelFactory: () => model, mcp: service });
    await app.ready();
    try {
      const deploymentId = await createAgentAndDeployment(
        app,
        toolId,
        "mcp-schema-error-agent",
        { maxToolResultTokens: 120 },
      );

      const structuredErrorRun = await runSessionToolTurn(
        app,
        deploymentId,
        "call schema_error_with_structured",
      );
      expect(structuredErrorRun.completed.data.isError).toBe(true);
      expect(structuredErrorRun.completed.data.result).toMatchObject({
        error: expect.stringContaining("sk-[REDACTED]"),
        content: [{ type: "text", text: expect.stringContaining("sk-[REDACTED]") }],
        structuredContent: {
          code: "E_REJECTED",
          details: { field: "email" },
          secret: "[REDACTED]",
          apiKey: "[REDACTED]",
        },
      });
      expect(JSON.stringify(structuredErrorRun.completed)).not.toContain("SECRET_SENTINEL");
      expect(JSON.stringify(structuredErrorRun.completed)).not.toContain("sk-supersecret1234567890");

      const structuredErrorMsg = modelToolMessage(model, 1);
      expect(structuredErrorMsg.isError).toBe(true);
      expect(structuredErrorMsg.content).toMatchObject({
        structuredContent: {
          code: "E_REJECTED",
          details: { field: "email" },
        },
      });

      const plainErrorRun = await runSessionToolTurn(
        app,
        deploymentId,
        "call schema_error_without_structured",
      );
      expect(plainErrorRun.completed.data.isError).toBe(true);
      expect(plainErrorRun.completed.data.result).toMatchObject({
        error: expect.stringContaining("plain upstream failure"),
        content: [{ type: "text", text: "plain upstream failure" }],
      });
      expect(String(plainErrorRun.completed.data.result.error)).not.toMatch(
        /did not return structured content/i,
      );
      expect(modelToolMessage(model, 3).isError).toBe(true);

      const largeErrorRun = await runSessionToolTurn(
        app,
        deploymentId,
        "call schema_error_large",
      );
      expect(largeErrorRun.completed.data.isError).toBe(true);
      const largeErrorResult = largeErrorRun.completed.data.result as Record<string, any>;
      expect(largeErrorResult).toMatchObject({
        truncated: true,
        originalType: "object",
      });
      expect(typeof largeErrorResult.preview).toBe("string");
      expect(largeErrorResult.preview.length).toBeLessThanOrEqual(360);
      expect(JSON.stringify(largeErrorRun.completed)).not.toContain("item-199");
      const largeErrorModelMsg = modelToolMessage(model, 5);
      expect(largeErrorModelMsg.isError).toBe(true);
      expect(JSON.stringify(largeErrorModelMsg.content)).not.toContain("item-199");
    } finally {
      await app.close();
    }
  });

  it("validates output schemas for tools discovered on both the first and last pages", async () => {
    const okSchema = {
      type: "object",
      required: ["ok"],
      properties: { ok: { type: "boolean" } },
    };
    mockListHandler = (cursor) => {
      if (cursor === undefined) {
        return {
          tools: [
            { name: "first_valid", inputSchema: { type: "object", properties: {} }, outputSchema: okSchema },
            { name: "first_invalid", inputSchema: { type: "object", properties: {} }, outputSchema: okSchema },
            { name: "first_missing", inputSchema: { type: "object", properties: {} }, outputSchema: okSchema },
          ],
          nextCursor: "page-2",
        };
      }
      return {
        tools: [
          { name: "last_valid", inputSchema: { type: "object", properties: {} }, outputSchema: okSchema },
          { name: "last_invalid", inputSchema: { type: "object", properties: {} }, outputSchema: okSchema },
          { name: "last_missing", inputSchema: { type: "object", properties: {} }, outputSchema: okSchema },
        ],
      };
    };
    mockResults = {
      first_valid: { content: [], isError: false, structuredContent: { ok: true } },
      first_invalid: { content: [], isError: false, structuredContent: { ok: "nope" } },
      first_missing: { content: [{ type: "text", text: "missing" }], isError: false },
      last_valid: { content: [], isError: false, structuredContent: { ok: false } },
      last_invalid: { content: [], isError: false, structuredContent: { ok: 123 } },
      last_missing: { content: [{ type: "text", text: "missing" }], isError: false },
    };

    const transport = createSdkTransport();
    try {
      const tools = await transport.listTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        "first_valid",
        "first_invalid",
        "first_missing",
        "last_valid",
        "last_invalid",
        "last_missing",
      ]);

      await expect(transport.callTool("first_valid", {})).resolves.toMatchObject({
        isError: false,
        structuredContent: { ok: true },
      });
      await expect(transport.callTool("first_invalid", {})).rejects.toThrow(
        /Structured content does not match the tool's output schema/i,
      );
      await expect(transport.callTool("first_missing", {})).rejects.toThrow(
        /did not return structured content/i,
      );

      await expect(transport.callTool("last_valid", {})).resolves.toMatchObject({
        isError: false,
        structuredContent: { ok: false },
      });
      await expect(transport.callTool("last_invalid", {})).rejects.toThrow(
        /Structured content does not match the tool's output schema/i,
      );
      await expect(transport.callTool("last_missing", {})).rejects.toThrow(
        /did not return structured content/i,
      );
    } finally {
      await transport.close();
    }
  });

  it("compiles output schema validators lazily and reuses them across repeated calls", async () => {
    const tools = Array.from({ length: 10 }, (_, index) => ({
      name: `tool_${index}`,
      inputSchema: { type: "object", properties: {} },
      outputSchema: {
        type: "object",
        required: ["index"],
        properties: { index: { type: "number" } },
      },
    }));
    const results = Object.fromEntries(
      tools.map((tool, index) => [
        tool.name,
        { content: [], isError: false, structuredContent: { index } },
      ]),
    );
    resetMock(tools, results);

    const backing = new AjvJsonSchemaValidator();
    let getValidatorCalls = 0;
    const spyingValidator: jsonSchemaValidator = {
      getValidator<T>(schema: JsonSchemaType) {
        getValidatorCalls += 1;
        return backing.getValidator<T>(schema);
      },
    };
    const transport = new McpSdkTransport({
      serverUrl,
      fetch: createGuardedFetch({ allowPrivateUrls: true }),
      timeoutMs: 5_000,
      jsonSchemaValidator: spyingValidator,
    });
    try {
      const discovered = await transport.listTools();
      expect(discovered).toHaveLength(10);
      expect(getValidatorCalls).toBe(0);

      await expect(transport.callTool("tool_3", {})).resolves.toMatchObject({
        isError: false,
        structuredContent: { index: 3 },
      });
      expect(getValidatorCalls).toBe(1);

      await expect(transport.callTool("tool_3", {})).resolves.toMatchObject({
        isError: false,
        structuredContent: { index: 3 },
      });
      expect(getValidatorCalls).toBe(1);
    } finally {
      await transport.close();
    }
  });

  it("rejects task-required tools before dispatching tools/call directly and from accepted snapshots", async () => {
    resetMock(
      [
        {
          name: "task_only",
          inputSchema: { type: "object", properties: {} },
          execution: { taskSupport: "required" },
        },
      ],
      {
        task_only: {
          content: [{ type: "text", text: "should never run" }],
          isError: false,
        },
      },
    );

    const transport = createSdkTransport();
    try {
      const discovered = await transport.listTools();
      expect(discovered[0]?.execution).toEqual({ taskSupport: "required" });
      await expect(transport.callTool("task_only", {})).rejects.toMatchObject({
        message: expect.stringMatching(/requires task-based execution/i),
        definitive: true,
      });
      expect(toolsCallCount).toBe(0);
    } finally {
      await transport.close();
    }

    const { service, toolId, prefix } = await createConnection("Task Required Mock");
    const model = createScriptedModelAdapter([
      toolTurn(`${prefix}task_only`, "task-only-call"),
      { content: "done" },
    ]);
    const app = buildApp({ db, config, modelFactory: () => model, mcp: service });
    await app.ready();
    try {
      const deploymentId = await createAgentAndDeployment(app, toolId, "mcp-task-required-agent");
      const run = await runSessionToolTurn(app, deploymentId, "call task_only");
      expect(run.completed.data.isError).toBe(true);
      expect(String(run.completed.data.result.error)).toMatch(/requires task-based execution/i);
      expect(modelToolMessage(model, 1).isError).toBe(true);
      expect(toolsCallCount).toBe(0);
    } finally {
      await app.close();
    }
  });

  it("contains no references to private MCP SDK metadata or validator internals", () => {
    const mcpDir = resolve(dirname(fileURLToPath(import.meta.url)), "../packages/core/src/mcp");
    const forbidden = [
      "cacheToolMetadata",
      "_cachedToolOutputValidators",
      "_cachedKnownTaskTools",
      "_cachedRequiredTaskTools",
      "_jsonSchemaValidator",
    ];
    const collectTsFiles = (dir: string): string[] => {
      const entries = readdirSync(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...collectTsFiles(fullPath));
        } else if (entry.isFile() && entry.name.endsWith(".ts")) {
          files.push(fullPath);
        }
      }
      return files;
    };
    const files = collectTsFiles(mcpDir);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const token of forbidden) {
        expect(source, `${file} must not reference ${token}`).not.toContain(token);
      }
    }
  });
});
