import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for MCP discovery tests");

let db: Database;
let app: FastifyInstance;
let mcpServer: ReturnType<typeof createServer>;
let mcpUrl = "";

interface MockTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

let mockTools: MockTool[] = [];
let failListTools = false;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "mcp-discovery-test",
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

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function json(response: ServerResponse, body: unknown): void {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function startMockMcp(): Promise<void> {
  mcpServer = createServer(async (request, response) => {
    if (request.method === "GET" || request.method === "DELETE") {
      response.writeHead(request.method === "GET" ? 405 : 200);
      response.end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405);
      response.end();
      return;
    }
    const raw = await readBody(request);
    let message: { id?: string | number; method?: string; params?: { protocolVersion?: string } };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      json(response, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      return;
    }
    if (message.method === "initialize") {
      response.setHeader("mcp-session-id", "discovery-session");
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-mcp-discovery", version: "1.0.0" },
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
      if (failListTools) {
        json(response, {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32603, message: "mock discovery failure" },
        });
        return;
      }
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: mockTools.map((tool) => ({
            name: tool.name,
            title: tool.name,
            description: tool.description ?? tool.name,
            inputSchema: tool.inputSchema,
            annotations: tool.annotations ?? {},
          })),
        },
      });
      return;
    }
    if (message.method === "tools/call") {
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: "ok" }], isError: false },
      });
      return;
    }
    json(response, {
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `unknown method ${message.method}` },
    });
  });
  return new Promise((resolve) => {
    mcpServer.listen(0, "127.0.0.1", () => {
      const address = mcpServer.address() as { port: number };
      mcpUrl = `http://127.0.0.1:${address.port}/mcp`;
      resolve();
    });
  });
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

async function createConnection(name = "Field Backend") {
  const created = await request("POST", "/v1/mcp/connections", {
    name,
    serverUrl: mcpUrl,
    authType: "none",
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.connection as { id: string; status: string };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await startMockMcp();
});

afterAll(async () => {
  if (app) await app.close();
  await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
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
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "builder-a",
    role: "user",
    apiKey: "builder-key",
  });
  failListTools = false;
  mockTools = [
    {
      name: "list_jobs",
      description: "List jobs",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
    },
    {
      name: "create_job",
      description: "Create a job",
      inputSchema: {
        type: "object",
        required: ["slotId"],
        properties: { slotId: { type: "string" } },
      },
      annotations: {},
    },
  ];
  app = buildApp({
    db,
    config,
    modelFactory: () => createScriptedModelAdapter([]),
  });
  await app.ready();
});

describe("AGT-11 MCP discovery as a versioned diff", () => {
  it("auto-accepts the first snapshot with digests and explicit materialized names", async () => {
    const connection = await createConnection();
    expect(connection.status).toBe("connected");

    const discovery = await request("GET", `/v1/mcp/connections/${connection.id}/discovery`);
    expect(discovery.status).toBe(200);
    expect(discovery.body.discovery.accepted).toMatchObject({ status: "accepted" });
    expect(discovery.body.discovery.pending).toBeNull();
    expect(discovery.body.discovery.accepted.digest).toBeTruthy();
    expect(discovery.body.discovery.accepted.tools).toHaveLength(2);
    for (const tool of discovery.body.discovery.accepted.tools as Array<{ digest: string; effect: string }>) {
      expect(tool.digest).toMatch(/^[0-9a-f]{64}$/);
    }

    const tools = await request("GET", `/v1/mcp/connections/${connection.id}/tools`);
    expect(tools.body.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
      "create_job",
      "list_jobs",
    ]);
    const materialized = await db.one<{ config: Record<string, any> }>(
      `select config from tools where connection_id = $1 and tenant_id = 'tenant-a'`,
      [connection.id],
    );
    expect(materialized?.config.mcp.includeTools.sort()).toEqual(["create_job", "list_jobs"]);
    expect(
      (materialized?.config.mcp.includeTools as string[]).every((name) => !name.includes("*")),
    ).toBe(true);
  });

  it("stages added/changed tools without exposing them until selected acceptance", async () => {
    const connection = await createConnection();

    mockTools = [
      mockTools[0]!,
      {
        name: "create_job",
        description: "Create a job",
        inputSchema: {
          type: "object",
          required: ["slotId", "customerId"],
          properties: { slotId: { type: "string" }, customerId: { type: "string" } },
        },
        annotations: {},
      },
      {
        name: "delete_job",
        description: "Delete a job",
        inputSchema: { type: "object", properties: { jobId: { type: "string" } } },
        annotations: { destructiveHint: true },
      },
    ];
    const rediscovered = await request("POST", `/v1/mcp/connections/${connection.id}/discover`, {});
    expect(rediscovered.status).toBe(200);
    expect(rediscovered.body.discovery.pending).toMatchObject({ status: "staged" });
    expect(rediscovered.body.discovery.diff.added.map((entry: { name: string }) => entry.name)).toEqual([
      "delete_job",
    ]);
    expect(rediscovered.body.discovery.diff.changed).toEqual([
      expect.objectContaining({ name: "create_job", incompatible: true }),
    ]);
    expect(rediscovered.body.discovery.diff.removed).toEqual([]);

    // Accepted snapshot is unchanged: new tool unavailable, old schema retained.
    const detail = await request("GET", `/v1/mcp/connections/${connection.id}`);
    const createJob = detail.body.connection.tools.find(
      (tool: { name: string }) => tool.name === "create_job",
    );
    expect(createJob.input_schema.required).toEqual(["slotId"]);
    expect(detail.body.connection.tools.map((tool: { name: string }) => tool.name)).not.toContain(
      "delete_job",
    );

    const builderAccept = await request(
      "POST",
      `/v1/mcp/connections/${connection.id}/discovery/accept`,
      {},
      "builder-key",
    );
    expect(builderAccept.status).toBe(403);

    const partial = await request("POST", `/v1/mcp/connections/${connection.id}/discovery/accept`, {
      names: ["delete_job"],
    });
    expect(partial.status, JSON.stringify(partial.body)).toBe(200);
    expect(partial.body.discovery.status).toBe("accepted");
    expect(partial.body.discovery.acceptedNames.sort()).toEqual(["create_job", "delete_job", "list_jobs"]);

    const afterPartial = await request("GET", `/v1/mcp/connections/${connection.id}`);
    const createAfter = afterPartial.body.connection.tools.find(
      (tool: { name: string }) => tool.name === "create_job",
    );
    expect(createAfter.input_schema.required).toEqual(["slotId"]);
    expect(afterPartial.body.connection.tools.map((tool: { name: string }) => tool.name)).toContain(
      "delete_job",
    );
  });

  it("preserves the previous snapshot when a refresh fails", async () => {
    const connection = await createConnection();
    mockTools = [...mockTools, { name: "export_jobs", inputSchema: { type: "object", properties: {} } }];
    const staged = await request("POST", `/v1/mcp/connections/${connection.id}/discover`, {});
    expect(staged.status).toBe(200);
    const pendingId = staged.body.discovery.pending.id as string;
    const acceptedDigest = staged.body.discovery.accepted.digest as string;

    failListTools = true;
    const failed = await request("POST", `/v1/mcp/connections/${connection.id}/discover`, {});
    expect(failed.status).toBeGreaterThanOrEqual(400);
    failListTools = false;

    const state = await request("GET", `/v1/mcp/connections/${connection.id}/discovery`);
    expect(state.body.discovery.accepted.digest).toBe(acceptedDigest);
    expect(state.body.discovery.pending.id).toBe(pendingId);

    const rejected = await request("POST", `/v1/mcp/connections/${connection.id}/discovery/reject`, {});
    expect(rejected.status).toBe(200);
    const afterReject = await request("GET", `/v1/mcp/connections/${connection.id}/discovery`);
    expect(afterReject.body.discovery.pending).toBeNull();
    expect(afterReject.body.discovery.accepted.digest).toBe(acceptedDigest);
  });

  it("identifies affected deployments and blocks deploy preflight for removed tools", async () => {
    const connection = await createConnection();
    const materialized = await db.one<{ id: string }>(
      `select id from tools where connection_id = $1 and tenant_id = 'tenant-a'`,
      [connection.id],
    );
    const agentConfig = {
      instructions: "Use the field backend.",
      model: { model: "scripted" },
      toolIds: [materialized!.id],
    };
    const created = await request("POST", "/v1/agents", { name: "field-agent", config: agentConfig });
    expect(created.status).toBe(200);
    const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {});
    expect(deployed.status).toBe(200);

    mockTools = [mockTools[1]!];
    const rediscovered = await request("POST", `/v1/mcp/connections/${connection.id}/discover`, {});
    expect(rediscovered.status).toBe(200);
    expect(rediscovered.body.discovery.diff.removed.map((entry: { name: string }) => entry.name)).toEqual([
      "list_jobs",
    ]);
    expect(rediscovered.body.discovery.affectedDeployments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ deploymentId: deployed.body.id, agentName: "field-agent" }),
      ]),
    );

    const v2 = await request("POST", `/v1/agents/${created.body.id}/versions`, { config: agentConfig });
    expect(v2.status).toBe(200);
    const blocked = await request("POST", `/v1/agents/${created.body.id}/deploy`, {
      versionId: v2.body.id,
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("MCP_TOOL_REMOVED");
    expect(blocked.body.error.details.blockers).toEqual(
      expect.arrayContaining([expect.objectContaining({ toolName: "list_jobs", reason: "removed" })]),
    );
  });
});
