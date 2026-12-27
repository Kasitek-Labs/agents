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
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

interface MockToolCallResult {
  content: unknown;
  isError?: boolean;
  structuredContent?: unknown;
}

let mockTools: MockTool[] = [];
let failListTools = false;
let listHandler:
  | ((cursor: string | undefined) => { tools: MockTool[]; nextCursor?: string } | null)
  | undefined;
let toolResultHandler:
  | ((name: string, args: Record<string, unknown>) => MockToolCallResult | undefined)
  | undefined;
const listCursors: Array<string | undefined> = [];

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
      const cursor = message.params?.cursor;
      listCursors.push(cursor);
      if (failListTools) {
        json(response, {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32603, message: "mock discovery failure" },
        });
        return;
      }
      let page: { tools: MockTool[]; nextCursor?: string };
      if (listHandler) {
        const resolved = listHandler(cursor);
        if (!resolved) {
          json(response, {
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32603,
              message: `mock page discovery failure for cursor ${cursor ?? ""}`,
            },
          });
          return;
        }
        page = resolved;
      } else {
        page = { tools: mockTools };
      }
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: page.tools.map((tool) => ({
            name: tool.name,
            title: tool.title ?? tool.name,
            description: tool.description ?? tool.name,
            inputSchema: tool.inputSchema,
            ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
            annotations: tool.annotations ?? {},
            ...(tool._meta ? { _meta: tool._meta } : {}),
          })),
          ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
        },
      });
      return;
    }
    if (message.method === "tools/call") {
      const name = String(message.params?.name ?? "");
      const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
      const result = toolResultHandler?.(name, args) ?? {
        content: [{ type: "text", text: "ok" }],
        isError: false,
      };
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result,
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
  listHandler = undefined;
  toolResultHandler = undefined;
  listCursors.length = 0;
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

describe("MCP paginated discovery snapshots", () => {
  const firstPageTools: MockTool[] = [
    {
      name: "list_jobs",
      title: "List Jobs",
      description: "List jobs from the provider",
      inputSchema: {
        type: "object",
        properties: { limit: { type: "number" } },
      },
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "noauth" }] },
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
  const secondPageTool: MockTool = {
    name: "export_jobs",
    title: "Export Jobs",
    description: "Export a job",
    inputSchema: {
      type: "object",
      required: ["jobId"],
      properties: { jobId: { type: "string" } },
    },
    outputSchema: {
      type: "object",
      required: ["exported"],
      properties: { exported: { type: "boolean" } },
    },
    annotations: { readOnlyHint: true },
    _meta: { securitySchemes: [{ type: "oauth2" }] },
  };

  it("discovers all pages, accepts a second-page tool, invokes it through an agent, and reports a stable diff", async () => {
    let exposeSecondPage = false;
    listHandler = (cursor) => {
      if (cursor === undefined) {
        return exposeSecondPage
          ? { tools: firstPageTools, nextCursor: "opaque-page-two-cursor" }
          : { tools: firstPageTools };
      }
      if (exposeSecondPage && cursor === "opaque-page-two-cursor") {
        return { tools: [secondPageTool] };
      }
      return null;
    };

    const connection = await createConnection("Paged Backend");
    expect(connection.status).toBe("connected");
    expect((await request("GET", `/v1/mcp/connections/${connection.id}`)).body.connection.tool_count).toBe(2);

    const materialized = await db.one<{ id: string; config: Record<string, any> }>(
      `select id, config from tools where connection_id = $1 and tenant_id = 'tenant-a'`,
      [connection.id],
    );
    expect(materialized?.config.mcp.includeTools.sort()).toEqual(["create_job", "list_jobs"]);
    const agentConfig = {
      instructions: "Use the paged field backend.",
      model: { model: "scripted" },
      toolIds: [materialized!.id],
    };
    const createdAgent = await request("POST", "/v1/agents", {
      name: "paged-agent",
      config: agentConfig,
    });
    expect(createdAgent.status, JSON.stringify(createdAgent.body)).toBe(200);
    const deployedV1 = await request("POST", `/v1/agents/${createdAgent.body.id}/deploy`, {});
    expect(deployedV1.status, JSON.stringify(deployedV1.body)).toBe(200);
    const oldBindingQuery = `select tv.config from deployments d
      join agent_version_tools avt on avt.version_id = d.version_id
      join tool_versions tv on tv.id = avt.tool_version_id
      where d.id = $1`;
    const oldBindingBefore = await db.one<{ config: Record<string, any> }>(oldBindingQuery, [
      deployedV1.body.id,
    ]);
    expect(oldBindingBefore?.config.mcp.includeTools.sort()).toEqual(["create_job", "list_jobs"]);

    exposeSecondPage = true;
    const staged = await request("POST", `/v1/mcp/connections/${connection.id}/discover`, {});
    expect(staged.status, JSON.stringify(staged.body)).toBe(200);
    expect(listCursors.slice(-2)).toEqual([undefined, "opaque-page-two-cursor"]);
    expect(staged.body.discovery.pending).toMatchObject({ status: "staged" });
    expect(staged.body.discovery.diff.added.map((entry: { name: string }) => entry.name)).toEqual([
      "export_jobs",
    ]);
    expect(staged.body.discovery.diff.changed).toEqual([]);
    expect(staged.body.discovery.diff.removed).toEqual([]);

    // Staging a newly discovered tool does not publish it or widen existing grants.
    const beforeAccept = await request("GET", `/v1/mcp/connections/${connection.id}`);
    expect(beforeAccept.body.connection.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
      "create_job",
      "list_jobs",
    ]);
    const materializedBeforeAccept = await db.one<{ config: Record<string, any> }>(
      `select config from tools where id = $1`,
      [materialized!.id],
    );
    expect(materializedBeforeAccept?.config.mcp.includeTools.sort()).toEqual([
      "create_job",
      "list_jobs",
    ]);
    const oldBindingWhileStaged = await db.one<{ config: Record<string, any> }>(oldBindingQuery, [
      deployedV1.body.id,
    ]);
    expect(oldBindingWhileStaged?.config.mcp.includeTools.sort()).toEqual([
      "create_job",
      "list_jobs",
    ]);

    const accepted = await request(
      "POST",
      `/v1/mcp/connections/${connection.id}/discovery/accept`,
      { names: ["export_jobs"] },
    );
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.discovery.acceptedNames.sort()).toEqual([
      "create_job",
      "export_jobs",
      "list_jobs",
    ]);

    const acceptanceState = await request("GET", `/v1/mcp/connections/${connection.id}/discovery`);
    const acceptedExport = acceptanceState.body.discovery.accepted.tools.find(
      (tool: { name: string }) => tool.name === "export_jobs",
    );
    const acceptedList = acceptanceState.body.discovery.accepted.tools.find(
      (tool: { name: string }) => tool.name === "list_jobs",
    );
    expect(acceptedList.inputSchema.properties.limit).toEqual({ type: "number" });
    expect(acceptedList.securitySchemes).toEqual([{ type: "noauth" }]);
    expect(acceptedExport.inputSchema.required).toEqual(["jobId"]);
    expect(acceptedExport.outputSchema).toEqual(secondPageTool.outputSchema);
    expect(acceptedExport.securitySchemes).toEqual([{ type: "oauth2" }]);

    // Existing agent versions remain pinned to their old tool version.
    const oldBindingAfterAccept = await db.one<{ config: Record<string, any> }>(oldBindingQuery, [
      deployedV1.body.id,
    ]);
    expect(oldBindingAfterAccept?.config.mcp.includeTools.sort()).toEqual([
      "create_job",
      "list_jobs",
    ]);

    const stable = await request("POST", `/v1/mcp/connections/${connection.id}/discover`, {});
    expect(stable.status, JSON.stringify(stable.body)).toBe(200);
    expect(stable.body.discovery.diff.added).toEqual([]);
    expect(stable.body.discovery.diff.changed).toEqual([]);
    expect(stable.body.discovery.diff.removed).toEqual([]);
    expect(stable.body.discovery.diff.unchanged).toEqual([
      "create_job",
      "export_jobs",
      "list_jobs",
    ]);
    expect(stable.body.discovery.pending.digest).toBe(stable.body.discovery.accepted.digest);

    const v2 = await request("POST", `/v1/agents/${createdAgent.body.id}/versions`, {
      config: agentConfig,
    });
    expect(v2.status, JSON.stringify(v2.body)).toBe(200);
    const deployedV2 = await request("POST", `/v1/agents/${createdAgent.body.id}/deploy`, {
      versionId: v2.body.id,
    });
    expect(deployedV2.status, JSON.stringify(deployedV2.body)).toBe(200);

    const calledTools: Array<{ name: string; args: Record<string, unknown> }> = [];
    toolResultHandler = (name, args) => {
      calledTools.push({ name, args });
      if (name === "export_jobs") {
        return {
          content: [{ type: "text", text: `exported:${String(args.jobId ?? "")}` }],
          isError: false,
        };
      }
      return undefined;
    };

    const latestTool = await db.one<{ config: Record<string, any> }>(
      `select config from tools where id = $1`,
      [materialized!.id],
    );
    const prefix = latestTool!.config.mcp.prefix as string;
    await app.close();
    app = buildApp({
      db,
      config,
      modelFactory: () =>
        createScriptedModelAdapter([
          { toolCalls: [{ callId: "export-call", name: `${prefix}export_jobs`, arguments: { jobId: "job-42" } }] },
          { content: "paged export finished" },
        ]),
    });
    await app.ready();
    const auth = { authorization: "Bearer test-key" };
    const conversation = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: auth,
      payload: { deploymentId: deployedV2.body.id },
    });
    expect(conversation.statusCode, conversation.body).toBe(200);
    const message = await app.inject({
      method: "POST",
      url: `/v1/sessions/${conversation.json().id}/messages`,
      headers: auth,
      payload: { content: "export job 42" },
    });
    expect(message.statusCode, message.body).toBe(200);
    expect(message.json().status).toBe("completed");
    expect(calledTools).toEqual([{ name: "export_jobs", args: { jobId: "job-42" } }]);
    const transcript = await app.inject({
      method: "GET",
      url: `/v1/sessions/${conversation.json().id}`,
      headers: auth,
    });
    expect(transcript.json().messages.at(-1).content).toBe("paged export finished");
  });

  it("leaves no partial snapshot or tools when initial paginated discovery fails", async () => {
    listHandler = (cursor) =>
      cursor === undefined
        ? { tools: [firstPageTools[0]!], nextCursor: "opaque-initial-failure-cursor" }
        : null;
    const created = await request("POST", "/v1/mcp/connections", {
      name: "Failing Initial",
      serverUrl: mcpUrl,
      authType: "none",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.connection.status).toBe("error");
    expect(JSON.stringify(created.body)).not.toContain("opaque-initial-failure-cursor");
    const counts = await db.one<{ tools: number; snapshots: number }>(
      `select
         (select count(*)::int from mcp_connection_tools where connection_id = $1) as tools,
         (select count(*)::int from mcp_discovery_snapshots where connection_id = $1) as snapshots`,
      [created.body.connection.id],
    );
    expect(counts).toEqual({ tools: 0, snapshots: 0 });
  });

  it("preserves the accepted snapshot and grants on failed second pages and repeated cursors", async () => {
    let mode: "ok" | "fail_second" | "repeat_cursor" = "ok";
    listHandler = (cursor) => {
      if (mode === "ok") {
        return cursor === undefined ? { tools: firstPageTools } : null;
      }
      if (mode === "fail_second") {
        return cursor === undefined
          ? { tools: firstPageTools, nextCursor: "opaque-failing-second-cursor" }
          : null;
      }
      if (cursor === undefined) {
        return { tools: firstPageTools, nextCursor: "opaque-repeated-cursor" };
      }
      if (cursor === "opaque-repeated-cursor") {
        return { tools: [], nextCursor: "opaque-repeated-cursor" };
      }
      return null;
    };

    const connection = await createConnection("Refresh Backend");
    const initial = await request("GET", `/v1/mcp/connections/${connection.id}/discovery`);
    const initialDigest = initial.body.discovery.accepted.digest as string;
    const initialSnapshotId = initial.body.discovery.accepted.id as string;
    const materialized = await db.one<{ id: string; config: Record<string, any> }>(
      `select id, config from tools where connection_id = $1 and tenant_id = 'tenant-a'`,
      [connection.id],
    );

    mode = "fail_second";
    const failedPage = await request("POST", `/v1/mcp/connections/${connection.id}/discover`, {});
    expect(failedPage.status).toBeGreaterThanOrEqual(400);
    expect(failedPage.body.error.code).toBe("MCP_DISCOVERY_FAILED");
    expect(failedPage.body.error.message).toContain("MCP tool discovery failed");
    expect(JSON.stringify(failedPage.body)).not.toContain("opaque-failing-second-cursor");
    let state = await request("GET", `/v1/mcp/connections/${connection.id}/discovery`);
    expect(state.body.discovery.accepted.id).toBe(initialSnapshotId);
    expect(state.body.discovery.accepted.digest).toBe(initialDigest);
    expect(state.body.discovery.pending).toBeNull();
    expect(
      state.body.discovery.accepted.tools.map((tool: { name: string }) => tool.name).sort(),
    ).toEqual(["create_job", "list_jobs"]);
    expect((await request("GET", `/v1/mcp/connections/${connection.id}`)).body.connection.tools).toHaveLength(2);

    mode = "repeat_cursor";
    const repeated = await request("POST", `/v1/mcp/connections/${connection.id}/discover`, {});
    expect(repeated.status).toBeGreaterThanOrEqual(400);
    expect(repeated.body.error.code).toBe("MCP_DISCOVERY_FAILED");
    expect(repeated.body.error.message).toContain("repeated pagination cursor");
    expect(JSON.stringify(repeated.body)).not.toContain("opaque-repeated-cursor");
    state = await request("GET", `/v1/mcp/connections/${connection.id}/discovery`);
    expect(state.body.discovery.accepted.id).toBe(initialSnapshotId);
    expect(state.body.discovery.accepted.digest).toBe(initialDigest);
    expect(state.body.discovery.pending).toBeNull();
    const acceptedRows = await db.query<{ name: string }>(
      `select name from mcp_connection_tools where connection_id = $1 order by name asc`,
      [connection.id],
    );
    expect(acceptedRows.map((row) => row.name)).toEqual(["create_job", "list_jobs"]);
    const materializedAfter = await db.one<{ config: Record<string, any> }>(
      `select config from tools where id = $1`,
      [materialized!.id],
    );
    expect(materializedAfter?.config.mcp.includeTools.sort()).toEqual(["create_job", "list_jobs"]);
    const stagedCount = await db.one<{ count: number }>(
      `select count(*)::int as count from mcp_discovery_snapshots
       where connection_id = $1 and status = 'staged'`,
      [connection.id],
    );
    expect(stagedCount?.count).toBe(0);
  });
});
