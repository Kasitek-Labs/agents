import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createMcpConnectionService, type McpConnectionService } from "../packages/core/src/mcp/index.js";
import { loadTools } from "../packages/core/src/executor.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for built-in and MCP audit tests");

interface MockTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

let db: Database;
let app: FastifyInstance;
let mcpService: McpConnectionService;
let mcpServer: ReturnType<typeof createServer>;
let mcpUrl = "";
let listTools: MockTool[] = [];
const listRequests: Array<string | undefined> = [];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "tools-builtin-mcp-audit-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  publicBaseUrl: "http://localhost:3100",
  secretsKey: "tools-builtin-mcp-audit-key-32ch",
  mcp: {
    enabled: true,
    catalogueEnabled: true,
    allowPrivateUrls: true,
    requestTimeoutMs: 5_000,
    maxConnectionsPerTenant: 20,
    discoveryCacheTtlMs: 60_000,
  },
};

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function writeJson(response: ServerResponse, body: unknown): void {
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
    const message = JSON.parse(await readBody(request)) as {
      id?: string | number;
      method?: string;
      params?: { protocolVersion?: string; cursor?: string; name?: string };
    };
    if (message.method === "initialize") {
      response.setHeader("mcp-session-id", "audit-mock-session");
      writeJson(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-mcp-audit", version: "1.0.0" },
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
      listRequests.push(message.params?.cursor);
      writeJson(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: { tools: listTools },
      });
      return;
    }
    if (message.method === "tools/call") {
      writeJson(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: `called:${message.params?.name ?? ""}` }], isError: false },
      });
      return;
    }
    writeJson(response, {
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `unknown ${message.method ?? ""}` },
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

async function startApp(turns: Parameters<typeof createScriptedModelAdapter>[0] = []) {
  if (app) await app.close();
  const model = createScriptedModelAdapter(turns);
  mcpService = createMcpConnectionService(db, config);
  app = buildApp({
    db,
    config,
    mcp: mcpService,
    modelFactory: () => model,
  });
  await app.ready();
  return { model };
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

async function runPrompt(deploymentId: string, content: string) {
  const session = await request("POST", "/v1/sessions", { deploymentId });
  expect(session.status, JSON.stringify(session.body)).toBe(200);
  const sent = await request("POST", `/v1/sessions/${session.body.id}/messages`, { content });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return sent.body;
}

function readToolMessageText(model: ReturnType<typeof createScriptedModelAdapter>, callIndex: number): string {
  const toolMessage = model.calls[callIndex]?.messages.find(
    (message: { role?: string }) => message.role === "tool",
  );
  expect(toolMessage).toBeTruthy();
  return typeof toolMessage?.content === "string"
    ? toolMessage.content
    : JSON.stringify(toolMessage?.content);
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await startMockMcp();
});

afterAll(async () => {
  vi.restoreAllMocks();
  if (app) await app.close();
  await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
  if (db) await db.pool.end();
});

beforeEach(async () => {
  vi.restoreAllMocks();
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
  listTools = [];
  listRequests.length = 0;
  await startApp();
});

describe("tools capabilities and built-in metadata (#176 §7)", () => {
  it("exposes the expected tools flags on GET /v1/capabilities", async () => {
    const response = await request("GET", "/v1/capabilities");
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.tools).toEqual({
      httpConnections: true,
      httpActionBuilder: true,
      httpImporters: ["openapi", "curl"],
      mcpCatalogueSearch: true,
      builtinMetadata: true,
    });
  });

  it("returns enriched metadata on GET /v1/tools/builtin and tracks web_search_settings", async () => {
    const unconfigured = await request("GET", "/v1/tools/builtin");
    expect(unconfigured.status, JSON.stringify(unconfigured.body)).toBe(200);
    const toolsBefore = unconfigured.body.tools as Array<Record<string, any>>;
    expect(toolsBefore.map((tool) => tool.id)).toEqual([
      "web_search",
      "web_fetch",
      "system_health",
      "current_time",
      "calculate",
      "json_extract",
    ]);

    for (const tool of toolsBefore) {
      expect(typeof tool.runtimeToolName).toBe("string");
      expect(tool.risk).toBe("read");
      expect(Array.isArray(tool.prerequisites)).toBe(true);
      expect(tool.inputSchema?.type).toBe("object");
      if (tool.id === "web_search" || tool.id === "web_fetch") {
        expect(tool.configured).toBe(false);
        expect(tool.requiresSetup).toBe(true);
        expect(typeof tool.setupNote).toBe("string");
      } else {
        expect(tool.configured).toBe(true);
        expect(tool.requiresSetup).toBe(false);
      }
      if (tool.id === "system_health") {
        expect(tool.runtimeToolName).toBe("kasitek_service_health");
      }
    }

    await db.query(
      `insert into web_search_settings(tenant_id, provider, enabled) values ('tenant-a', 'tavily', true)`,
    );

    const configured = await request("GET", "/v1/tools/builtin");
    expect(configured.status, JSON.stringify(configured.body)).toBe(200);
    const toolsAfter = new Map(
      (configured.body.tools as Array<Record<string, any>>).map((tool) => [tool.id, tool]),
    );
    expect(toolsAfter.get("web_search")?.configured).toBe(true);
    expect(toolsAfter.get("web_search")?.requiresSetup).toBe(true);
    expect(toolsAfter.get("web_fetch")?.configured).toBe(true);
    expect(toolsAfter.get("web_fetch")?.requiresSetup).toBe(true);
  });
});

describe("restricted system_health output", () => {
  it("reports healthy server and database without leaking connection details", async () => {
    const { model } = await startApp([
      { toolCalls: [{ callId: "h-ok", name: "kasitek_service_health", arguments: {} }] },
      { content: "healthy" },
    ]);
    const agent = await request("POST", "/v1/agents", {
      name: "health-audit-ok",
      config: {
        instructions: "Check health.",
        model: { model: "scripted" },
        builtinTools: ["system_health"],
      },
    });
    expect(agent.status, JSON.stringify(agent.body)).toBe(200);
    const deployed = await request("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    expect(deployed.status).toBe(200);

    const result = await runPrompt(deployed.body.id, "check health");
    expect(result.status).toBe("completed");
    const raw = readToolMessageText(model, 1);
    const parsed = JSON.parse(raw) as Record<string, any>;
    expect(parsed.server).toBe("ok");
    expect(parsed.database).toBe("ok");
    expect(parsed.mcp?.status).toBe("ok");
    expect(raw).not.toMatch(/postgres(ql)?:\/\//i);
    expect(raw).not.toMatch(/\bat\s+\S+\s+\(/);
    expect(raw).not.toContain(databaseUrl);
  });

  it("redacts raw database errors and MCP failure details", async () => {
    const { model } = await startApp([
      { toolCalls: [{ callId: "h-db-mcp", name: "kasitek_service_health", arguments: {} }] },
      { content: "checked degraded" },
      { toolCalls: [{ callId: "h-mcp-throw", name: "kasitek_service_health", arguments: {} }] },
      { content: "checked unavailable" },
      { toolCalls: [{ callId: "h-mcp-fields", name: "kasitek_service_health", arguments: {} }] },
      { content: "checked sanitized" },
    ]);

    await db.query(
      `insert into mcp_connections(id, tenant_id, name, server_url, status, last_error)
       values ('mcp-err-1', 'tenant-a', 'Broken MCP', 'http://127.0.0.1:9/mcp', 'error', $1)`,
      ["connect ECONNREFUSED postgres://admin:s3cr3t-mcp@internal-mcp.corp:5432"],
    );

    const agent = await request("POST", "/v1/agents", {
      name: "health-audit-fail",
      config: {
        instructions: "Check health.",
        model: { model: "scripted" },
        builtinTools: ["system_health"],
      },
    });
    expect(agent.status, JSON.stringify(agent.body)).toBe(200);
    const deployed = await request("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    expect(deployed.status).toBe(200);

    const originalOne = db.one.bind(db);
    vi.spyOn(db, "one").mockImplementation((async (sql: string, params?: unknown[]) => {
      if (sql.trim() === "select 1 as ok") {
        throw new Error(
          "FATAL: password authentication failed for postgres://admin:s3cr3t-db@internal-pg.corp:5432\n    at Pool.query (pg.js:1:1)",
        );
      }
      return originalOne(sql, params);
    }) as typeof db.one);

    // 1. DB error + real errored MCP row with sensitive last_error.
    const first = await runPrompt(deployed.body.id, "check degraded");
    expect(first.status).toBe("completed");
    const firstRaw = readToolMessageText(model, 1);
    const firstParsed = JSON.parse(firstRaw) as Record<string, any>;
    expect(firstParsed.server).toBe("ok");
    expect(firstParsed.database).toBe("unavailable");
    expect(firstParsed.mcp).toEqual({
      status: "degraded",
      connections: { error: 1 },
      failing: 1,
    });
    expect(firstRaw).not.toMatch(/s3cr3t|internal-pg\.corp|internal-mcp\.corp|postgres:\/\/|Pool\.query|password/i);

    // 2. mcp.health() throwing raw error message.
    const healthSpy = vi.spyOn(mcpService, "health");
    healthSpy.mockRejectedValueOnce(new Error("connect ECONNREFUSED secret-mcp.corp:8443 token=topsecret"));
    const second = await runPrompt(deployed.body.id, "check thrown");
    expect(second.status).toBe("completed");
    const secondRaw = readToolMessageText(model, 3);
    const secondParsed = JSON.parse(secondRaw) as Record<string, any>;
    expect(secondParsed.mcp).toEqual({ status: "unavailable" });
    expect(secondRaw).not.toMatch(/secret-mcp\.corp|topsecret|ECONNREFUSED/i);

    // 3. mcp.health() returning sensitive keys and prefixed error strings.
    healthSpy.mockResolvedValueOnce({
      status: "degraded",
      connections: { error: 1 },
      failing: 1,
      error: "raw-error-secret",
      message: "raw-message-secret",
      probe: "unreachable: secret-probe.corp:8443",
      backup: "unavailable: secret-backup.corp",
    } as never);
    const third = await runPrompt(deployed.body.id, "check sanitized");
    expect(third.status).toBe("completed");
    const thirdRaw = readToolMessageText(model, 5);
    const thirdParsed = JSON.parse(thirdRaw) as Record<string, any>;
    expect(thirdParsed.mcp).toEqual({
      status: "degraded",
      connections: { error: 1 },
      failing: 1,
      probe: "unreachable",
      backup: "unavailable",
    });
    expect(thirdRaw).not.toMatch(/raw-error-secret|raw-message-secret|secret-probe\.corp|secret-backup\.corp/i);
  });
});

describe("managed toolRefs HTTP connection preflight checks", () => {
  it("warns on unavailable, blocks on disabled, and blocks on revoked connections via config.toolRefs", async () => {
    const conn = await request("POST", "/v1/http-connections", {
      name: "Managed Backend",
      baseUrl: "http://127.0.0.1:9",
      authType: "bearer",
      secret: "managed-ref-secret",
    });
    expect(conn.status, JSON.stringify(conn.body)).toBe(201);
    const connectionId = conn.body.connection.id as string;
    expect(conn.body.connection.status).toBe("unavailable");

    const tool = await request("POST", "/v1/tools", {
      name: "managed_lookup",
      kind: "http",
      connectionId,
      inputSchema: { type: "object", properties: {} },
      config: { description: "Managed lookup", url: "/items", method: "GET", risk: "read" },
    });
    expect(tool.status, JSON.stringify(tool.body)).toBe(200);
    expect(tool.body.httpConnectionId).toBe(connectionId);

    const def = {
      schemaVersion: "1.0",
      kind: "AgentDefinition",
      name: "toolref-agent",
      declaredPermissions: [],
      config: {
        instructions: "Use managed_lookup.",
        model: { model: "deterministic" },
        toolRefs: ["managed_lookup"],
      },
    };

    // 1. status = 'unavailable' -> warns CONNECTION_UNAVAILABLE, stays ready.
    const unavailable = await request("POST", "/v1/agent-definitions/preflight", { definition: def });
    expect(unavailable.status, JSON.stringify(unavailable.body)).toBe(200);
    expect(unavailable.body.plan.ready).toBe(true);
    expect(unavailable.body.plan.warnings).toContainEqual(
      expect.objectContaining({ code: "CONNECTION_UNAVAILABLE", path: "/config/toolRefs/0" }),
    );
    expect(unavailable.body.plan.bindings.connections).toContainEqual({
      ref: "managed_lookup",
      kind: "http",
      connectionId,
      status: "unavailable",
    });

    // 2. status = 'disabled' -> blocks CONNECTION_DISABLED.
    await db.query(`update http_connections set status = 'disabled' where id = $1`, [connectionId]);
    const disabled = await request("POST", "/v1/agent-definitions/preflight", { definition: def });
    expect(disabled.status, JSON.stringify(disabled.body)).toBe(200);
    expect(disabled.body.plan.ready).toBe(false);
    expect(disabled.body.plan.blockers).toContainEqual(
      expect.objectContaining({ code: "CONNECTION_DISABLED", path: "/config/toolRefs/0" }),
    );

    // 3. status = 'available' then revoked via /v1/connections/http:<id>/revoke -> blocks CONNECTION_DISABLED.
    await db.query(`update http_connections set status = 'available' where id = $1`, [connectionId]);
    const healthy = await request("POST", "/v1/agent-definitions/preflight", { definition: def });
    expect(healthy.status, JSON.stringify(healthy.body)).toBe(200);
    expect(healthy.body.plan.ready).toBe(true);
    expect(healthy.body.plan.blockers).toEqual([]);
    expect(healthy.body.plan.warnings).toEqual([]);

    const revoked = await request("POST", `/v1/connections/http:${connectionId}/revoke`, {
      reason: "compromised",
    });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    expect(revoked.body).toEqual({ revoked: true });

    const afterRevoke = await request("POST", "/v1/agent-definitions/preflight", { definition: def });
    expect(afterRevoke.status, JSON.stringify(afterRevoke.body)).toBe(200);
    expect(afterRevoke.body.plan.ready).toBe(false);
    expect(afterRevoke.body.plan.blockers).toContainEqual(
      expect.objectContaining({ code: "CONNECTION_DISABLED", path: "/config/toolRefs/0" }),
    );
  });
});

describe("published agent version stability for built-in selection", () => {
  it("keeps v1 bound to calculate when v2 switches to current_time", async () => {
    const { model } = await startApp([
      { content: "v1 done" },
      { content: "v2 done" },
    ]);

    const created = await request("POST", "/v1/agents", {
      name: "builtin-versioned",
      config: {
        instructions: "Use calculate.",
        model: { model: "scripted" },
        builtinTools: ["calculate"],
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const agentId = created.body.id as string;
    const depV1 = await request("POST", `/v1/agents/${agentId}/deploy`, { versionId: created.body.versionId });
    expect(depV1.status, JSON.stringify(depV1.body)).toBe(200);

    const v2 = await request("POST", `/v1/agents/${agentId}/versions`, {
      config: {
        instructions: "Use current_time.",
        model: { model: "scripted" },
        builtinTools: ["current_time"],
      },
    });
    expect(v2.status, JSON.stringify(v2.body)).toBe(200);
    const depV2 = await request("POST", `/v1/agents/${agentId}/deploy`, { versionId: v2.body.id });
    expect(depV2.status, JSON.stringify(depV2.body)).toBe(200);

    const fetched = await request("GET", `/v1/agents/${agentId}`);
    expect(fetched.status, JSON.stringify(fetched.body)).toBe(200);
    const versionsByNumber = new Map(
      (fetched.body.versions as Array<{ version: number; config: { builtinTools?: string[] } }>).map((row) => [
        row.version,
        row,
      ]),
    );
    expect(versionsByNumber.get(1)?.config.builtinTools).toEqual(["calculate"]);
    expect(versionsByNumber.get(2)?.config.builtinTools).toEqual(["current_time"]);

    const runV1 = await runPrompt(depV1.body.id, "hello v1");
    expect(runV1.status).toBe("completed");
    const runV2 = await runPrompt(depV2.body.id, "hello v2");
    expect(runV2.status).toBe("completed");

    const v1Tools = model.calls[0]?.tools.map((tool) => tool.name) ?? [];
    const v2Tools = model.calls[1]?.tools.map((tool) => tool.name) ?? [];
    expect(v1Tools).toContain("calculate");
    expect(v1Tools).not.toContain("current_time");
    expect(v2Tools).toContain("current_time");
    expect(v2Tools).not.toContain("calculate");
  });
});

describe("MCP catalogue metadata and selective discovery acceptance", () => {
  it("returns hosting and prerequisites on GET /v1/mcp/catalogue", async () => {
    const response = await request("GET", "/v1/mcp/catalogue");
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const entries = response.body.entries as Array<Record<string, any>>;
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(["hosted", "self_hosted"]).toContain(entry.hosting);
      expect(Array.isArray(entry.prerequisites)).toBe(true);
      expect(entry.prerequisites.length).toBeGreaterThan(0);
    }
  });

  it("does not expand accepted MCP tools until newly discovered tools are explicitly accepted", async () => {
    listTools = [
      { name: "alpha", description: "Alpha tool", inputSchema: { type: "object", properties: {} } },
    ];
    const created = await request("POST", "/v1/mcp/connections", {
      name: "Selective Audit",
      serverUrl: mcpUrl,
      authType: "none",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const connectionId = created.body.connection.id as string;

    const materialized = await db.one<{ id: string }>(
      `select id from tools where connection_id = $1 and tenant_id = 'tenant-a'`,
      [connectionId],
    );
    expect(materialized?.id).toBeTruthy();

    // Server adds beta; staged discovery must not expand the accepted list.
    listTools = [
      { name: "alpha", description: "Alpha tool", inputSchema: { type: "object", properties: {} } },
      { name: "beta", description: "Beta tool", inputSchema: { type: "object", properties: {} } },
    ];
    listRequests.length = 0;

    const staged = await request("POST", `/v1/mcp/connections/${connectionId}/discover`, {});
    expect(staged.status, JSON.stringify(staged.body)).toBe(200);
    expect(listRequests).toHaveLength(1);
    expect(staged.body.discovery.diff.added.map((tool: { name: string }) => tool.name)).toEqual(["beta"]);

    const loadedBeforeAccept = await loadTools(
      db,
      "tenant-a",
      { instructions: "test", model: { model: "scripted" }, toolIds: [materialized!.id] },
      undefined,
      mcpService,
    );
    try {
      const names = [...loadedBeforeAccept.always, ...loadedBeforeAccept.catalog].map((tool) => tool.mcpToolName);
      expect(names).toEqual(["alpha"]);
    } finally {
      await loadedBeforeAccept.close();
    }

    const accepted = await request("POST", `/v1/mcp/connections/${connectionId}/discovery/accept`, {
      names: ["alpha", "beta"],
    });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);

    const loadedAfterAccept = await loadTools(
      db,
      "tenant-a",
      { instructions: "test", model: { model: "scripted" }, toolIds: [materialized!.id] },
      undefined,
      mcpService,
    );
    try {
      const names = [...loadedAfterAccept.always, ...loadedAfterAccept.catalog]
        .map((tool) => tool.mcpToolName)
        .sort();
      expect(names).toEqual(["alpha", "beta"]);
    } finally {
      await loadedAfterAccept.close();
    }
  });
});
