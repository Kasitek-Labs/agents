import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  McpDiscoveryRequired,
  McpToolNameConflictError,
  areIdenticalToolBindings,
  createMcpConnectionService,
} from "../packages/core/src/mcp/index.js";
import { loadTools } from "../packages/core/src/executor.js";
import { buildAgentDefinition } from "../packages/core/src/runtime.js";
import { preflightAgentDefinition } from "../packages/core/src/preflight.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for MCP accepted/identity tests");

interface MockTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  execution?: { taskSupport?: "optional" | "required" | "forbidden" };
}

let db: Database;
let app: FastifyInstance;
let mcpServer: ReturnType<typeof createServer>;
let mcpUrl = "";
let listHandler: (cursor: string | undefined) => { tools: MockTool[]; nextCursor?: string } | null;
let callHandler: (name: string, args: Record<string, unknown>) => { content: unknown; isError?: boolean };
const listRequests: Array<string | undefined> = [];
const calledTools: Array<{ name: string; args: Record<string, unknown> }> = [];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "key-a",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "mcp-accepted-identity-test",
  registrationMode: "invite",
  publicBaseUrl: "http://localhost:3100",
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
    const message = JSON.parse(raw) as {
      id?: string | number;
      method?: string;
      params?: { protocolVersion?: string; cursor?: string; name?: string; arguments?: Record<string, unknown> };
    };
    if (message.method === "initialize") {
      response.setHeader("mcp-session-id", "accepted-identity-session");
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-mcp-accepted", version: "1.0.0" },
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
      listRequests.push(cursor);
      const page = listHandler(cursor);
      if (!page) {
        json(response, { jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "mock list failure" } });
        return;
      }
      json(response, { jsonrpc: "2.0", id: message.id, result: page });
      return;
    }
    if (message.method === "tools/call") {
      const name = String(message.params?.name ?? "");
      const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
      calledTools.push({ name, args });
      json(response, { jsonrpc: "2.0", id: message.id, result: callHandler(name, args) });
      return;
    }
    json(response, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `unknown ${message.method}` } });
  });
  return new Promise((resolve) => {
    mcpServer.listen(0, "127.0.0.1", () => {
      const address = mcpServer.address() as { port: number };
      mcpUrl = `http://127.0.0.1:${address.port}/mcp`;
      resolve();
    });
  });
}

const basicTool = (name: string, extra: Partial<MockTool> = {}): MockTool => ({
  name,
  description: `${name} tool`,
  inputSchema: { type: "object", properties: { id: { type: "string" } } },
  ...extra,
});

async function api(method: string, url: string, payload?: unknown, key = "key-a") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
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
  await seedIdentity(db, { tenantId: "tenant-a", tenantName: "Alpha", principalId: "principal-a", role: "admin", apiKey: "key-a" });
  await seedIdentity(db, { tenantId: "tenant-b", tenantName: "Beta", principalId: "principal-b", role: "admin", apiKey: "key-b" });
  listRequests.length = 0;
  calledTools.length = 0;
  listHandler = () => ({ tools: [] });
  callHandler = (name) => ({ content: [{ type: "text", text: `called:${name}` }], isError: false });
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter([]) });
  await app.ready();
});

describe("MCP accepted catalogue and explicit empty allowlists (#179 §1)", () => {
  it("exposes zero tools when accepted snapshot is empty even after provider expansion, and preserves empty PATCH includeTools", async () => {
    const service = createMcpConnectionService(db, config);
    // 1. Accept an empty catalogue initially.
    listHandler = () => ({ tools: [] });
    const created = await api("POST", "/v1/mcp/connections", {
      name: "Empty Start",
      serverUrl: mcpUrl,
      authType: "none",
    });
    expect(created.status).toBe(201);
    const connectionId = created.body.connection.id as string;
    expect(created.body.connection.status).toBe("connected");
    expect(created.body.connection.auth_config.includeTools).toEqual([]);

    const materialized = await db.one<{ id: string; config: Record<string, any> }>(
      `select id, config from tools where connection_id = $1 and tenant_id = 'tenant-a'`,
      [connectionId],
    );
    expect(materialized?.config.mcp.includeTools).toEqual([]);

    // 2. Provider now expands to advertise an unreviewed tool.
    listHandler = () => ({ tools: [basicTool("unreviewed"), basicTool("approved")] });
    listRequests.length = 0;

    // Run preparation uses accepted snapshot: 0 tools exposed, 0 tools/list requests.
    const loadedEmpty = await loadTools(
      db,
      "tenant-a",
      { instructions: "test", model: { model: "scripted" }, toolIds: [materialized!.id] },
      undefined,
      service,
    );
    try {
      expect(loadedEmpty.always).toEqual([]);
      expect(loadedEmpty.catalog).toEqual([]);
      expect(listRequests).toHaveLength(0);
    } finally {
      await loadedEmpty.close();
    }

    // 3. Explicit agent version v1 bound to the empty tool version stays empty.
    const agent = await api("POST", "/v1/agents", {
      name: "empty-agent",
      config: { instructions: "Try unreviewed.", model: { model: "scripted" }, toolIds: [materialized!.id] },
    });
    expect(agent.status).toBe(200);
    const depV1 = await api("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    expect(depV1.status).toBe(200);

    // 4. Explicit discover stages both tools without changing accepted snapshot.
    const staged = await api("POST", `/v1/mcp/connections/${connectionId}/discover`, {});
    expect(staged.status).toBe(200);
    expect(listRequests).toHaveLength(1);
    expect(staged.body.discovery.diff.added.map((t: { name: string }) => t.name).sort()).toEqual(["approved", "unreviewed"]);

    // Rejecting refresh keeps accepted snapshot empty and active metadata unchanged.
    const rejected = await api("POST", `/v1/mcp/connections/${connectionId}/discovery/reject`, {});
    expect(rejected.status).toBe(200);
    const afterReject = await loadTools(
      db,
      "tenant-a",
      { instructions: "test", model: { model: "scripted" }, toolIds: [materialized!.id] },
      undefined,
      service,
    );
    try {
      expect(afterReject.always).toEqual([]);
      expect(afterReject.catalog).toEqual([]);
    } finally {
      await afterReject.close();
    }

    // Rediscover and explicitly approve only "approved".
    await api("POST", `/v1/mcp/connections/${connectionId}/discover`, {});
    const accepted = await api("POST", `/v1/mcp/connections/${connectionId}/discovery/accept`, {
      names: ["approved"],
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.discovery.acceptedNames).toEqual(["approved"]);

    // Old version v1 keeps its empty includeTools selection!
    const v1Row = await db.one<{ version_id: string }>(`select version_id from deployments where id = $1`, [depV1.body.id]);
    const loadedV1 = await loadTools(
      db,
      "tenant-a",
      { instructions: "test", model: { model: "scripted" }, toolIds: [materialized!.id] },
      v1Row!.version_id,
      service,
    );
    try {
      expect(loadedV1.always).toEqual([]);
      expect(loadedV1.catalog).toEqual([]);
    } finally {
      await loadedV1.close();
    }

    // New run against latest tool version sees ONLY "approved", never "unreviewed".
    const loadedV2 = await loadTools(
      db,
      "tenant-a",
      { instructions: "test", model: { model: "scripted" }, toolIds: [materialized!.id] },
      undefined,
      service,
    );
    try {
      const names = [...loadedV2.always, ...loadedV2.catalog].map((t) => t.mcpToolName);
      expect(names).toEqual(["approved"]);
    } finally {
      await loadedV2.close();
    }

    // Explicit PATCH with includeTools: [] must persist [] and yield zero tools.
    const patched = await api("PATCH", `/v1/mcp/connections/${connectionId}`, { includeTools: [] });
    expect(patched.status).toBe(200);
    expect(patched.body.connection.auth_config.includeTools).toEqual([]);
    const afterPatchTool = await db.one<{ config: Record<string, any> }>(
      `select config from tools where id = $1`,
      [materialized!.id],
    );
    expect(afterPatchTool?.config.mcp.includeTools).toEqual([]);
    const loadedAfterPatch = await loadTools(
      db,
      "tenant-a",
      { instructions: "test", model: { model: "scripted" }, toolIds: [materialized!.id] },
      undefined,
      service,
    );
    try {
      expect(loadedAfterPatch.always).toEqual([]);
      expect(loadedAfterPatch.catalog).toEqual([]);
    } finally {
      await loadedAfterPatch.close();
    }
  });

  it("performs zero tools/list calls across repeated run preparations and preserves multi-page explicit discovery", async () => {
    const service = createMcpConnectionService(db, config);
    listHandler = (cursor) => {
      if (cursor === undefined) return { tools: [basicTool("first")], nextCursor: "page-2" };
      if (cursor === "page-2") return { tools: [basicTool("second")] };
      return null;
    };
    const created = await api("POST", "/v1/mcp/connections", {
      name: "Cached Discovery",
      serverUrl: mcpUrl,
      authType: "none",
    });
    expect(created.status).toBe(201);
    const connectionId = created.body.connection.id as string;
    const tool = await db.one<{ id: string }>(`select id from tools where connection_id = $1`, [connectionId]);
    expect(listRequests).toEqual([undefined, "page-2"]);

    listRequests.length = 0;
    const run1 = await loadTools(
      db,
      "tenant-a",
      { instructions: "test", model: { model: "scripted" }, toolIds: [tool!.id] },
      undefined,
      service,
    );
    await run1.close();
    const run2 = await loadTools(
      db,
      "tenant-a",
      { instructions: "test", model: { model: "scripted" }, toolIds: [tool!.id] },
      undefined,
      service,
    );
    await run2.close();
    expect(listRequests).toHaveLength(0);

    // Explicit discovery still follows all pages and stages changes.
    listHandler = (cursor) => {
      if (cursor === undefined) return { tools: [basicTool("first")], nextCursor: "page-2" };
      if (cursor === "page-2") return { tools: [basicTool("second"), basicTool("third")] };
      return null;
    };
    const discovered = await api("POST", `/v1/mcp/connections/${connectionId}/discover`, {});
    expect(discovered.status).toBe(200);
    expect(listRequests).toEqual([undefined, "page-2"]);
    expect(discovered.body.discovery.diff.added.map((entry: { name: string }) => entry.name)).toEqual(["third"]);
  });

  it("fails closed with MCP_DISCOVERY_REQUIRED when snapshot is missing and enforces tenant isolation", async () => {
    const service = createMcpConnectionService(db, config);
    listHandler = () => null;
    const created = await api("POST", "/v1/mcp/connections", {
      name: "No Snapshot",
      serverUrl: mcpUrl,
      authType: "none",
    });
    expect(created.status).toBe(201);
    const connectionId = created.body.connection.id as string;

    const cfg: AgentVersionConfig = {
      instructions: "test",
      model: { model: "scripted" },
      tools: [
        {
          name: "mcp_missing",
          description: "Missing snapshot",
          kind: "mcp",
          inputSchema: { type: "object", properties: {} },
          mcp: { connectionId, prefix: "missing__" },
        },
      ],
    };

    await expect(loadTools(db, "tenant-a", cfg, undefined, service)).rejects.toBeInstanceOf(McpDiscoveryRequired);

    // Mark connection connected manually without an accepted snapshot to verify preflight blocks it too.
    await db.query(`update mcp_connections set status = 'connected' where id = $1`, [connectionId]);
    await expect(loadTools(db, "tenant-a", cfg, undefined, service)).rejects.toMatchObject({
      code: "MCP_DISCOVERY_REQUIRED",
    });

    const preflight = await preflightAgentDefinition(db, config, {
      definition: {
        schemaVersion: "1.0",
        kind: "AgentDefinition",
        name: "preflight-missing-snapshot",
        declaredPermissions: [],
        config: {
          instructions: "test",
          model: { model: "scripted" },
          tools: [
            {
              name: "mcp_missing",
              description: "Missing snapshot",
              kind: "mcp",
              inputSchema: { type: "object", properties: {} },
              mcp: { connectionId, prefix: "missing__" },
            },
          ],
        },
      },
      scope: { tenantId: "tenant-a", projectId: null, environmentId: null, legacyDefault: true },
      principalGrants: ["*"],
    });
    expect(preflight.blockers.some((b) => b.code === "MCP_DISCOVERY_REQUIRED")).toBe(true);

    // Tenant isolation: tenant-b cannot load tenant-a's connection.
    await expect(loadTools(db, "tenant-b", cfg, undefined, service)).rejects.toMatchObject({
      code: "MCP_NOT_FOUND",
    });
  });

  it("honors initial includeTools: [] during connection creation auto-accept", async () => {
    const service = createMcpConnectionService(db, config);
    listHandler = () => ({ tools: [basicTool("alpha"), basicTool("beta")] });
    const created = await api("POST", "/v1/mcp/connections", {
      name: "Explicit Empty Create",
      serverUrl: mcpUrl,
      authType: "none",
      includeTools: [],
    });
    expect(created.status).toBe(201);
    expect(created.body.connection.tool_count).toBe(0);
    expect(created.body.connection.auth_config.includeTools).toEqual([]);
    const tool = await db.one<{ id: string; config: Record<string, any> }>(
      `select id, config from tools where connection_id = $1`,
      [created.body.connection.id],
    );
    expect(tool?.config.mcp.includeTools).toEqual([]);
    const loaded = await loadTools(
      db,
      "tenant-a",
      { instructions: "test", model: { model: "scripted" }, toolIds: [tool!.id] },
      undefined,
      service,
    );
    try {
      expect(loaded.always).toEqual([]);
      expect(loaded.catalog).toEqual([]);
    } finally {
      await loaded.close();
    }
  });
});

describe("MCP tool identity and collision detection (#179 §4)", () => {
  it("rejects get.user vs get_user collisions before execution and names both identities", async () => {
    const service = createMcpConnectionService(db, config);
    listHandler = () => ({ tools: [basicTool("get.user"), basicTool("get_user")] });
    const created = await api("POST", "/v1/mcp/connections", {
      name: "Collide Server",
      serverUrl: mcpUrl,
      authType: "none",
    });
    expect(created.status).toBe(201);
    const connectionId = created.body.connection.id as string;
    const tool = await db.one<{ id: string }>(`select id from tools where connection_id = $1`, [connectionId]);

    const error = await loadTools(
      db,
      "tenant-a",
      { instructions: "test", model: { model: "scripted" }, toolIds: [tool!.id] },
      undefined,
      service,
    ).then(
      () => undefined,
      (err: unknown) => err as McpToolNameConflictError,
    );
    expect(error).toBeInstanceOf(McpToolNameConflictError);
    expect(error?.code).toBe("MCP_TOOL_NAME_CONFLICT");
    expect(error?.message).toContain("get.user");
    expect(error?.message).toContain("get_user");
    expect(calledTools).toHaveLength(0);
  });

  it("keeps get-user and get_user distinct and dispatches with original MCP names", async () => {
    const service = createMcpConnectionService(db, config);
    listHandler = () => ({ tools: [basicTool("get-user"), basicTool("get_user")] });
    const created = await api("POST", "/v1/mcp/connections", {
      name: "Distinct Server",
      serverUrl: mcpUrl,
      authType: "none",
    });
    expect(created.status).toBe(201);
    const tool = await db.one<{ id: string; config: Record<string, any> }>(
      `select id, config from tools where connection_id = $1`,
      [created.body.connection.id],
    );
    const prefix = tool!.config.mcp.prefix as string;

    const loaded = await loadTools(
      db,
      "tenant-a",
      { instructions: "test", model: { model: "scripted" }, toolIds: [tool!.id] },
      undefined,
      service,
    );
    try {
      const names = loaded.always.map((t) => t.name).sort();
      expect(names).toEqual([`${prefix}get-user`, `${prefix}get_user`]);
      const agent = buildAgentDefinition(
        "distinct-agent",
        { instructions: "test", model: { model: "scripted" } },
        loaded.always,
      );
      const dashTool = agent.tools!.find((t) => t.name === `${prefix}get-user`)!;
      const underTool = agent.tools!.find((t) => t.name === `${prefix}get_user`)!;
      const ctx = {
        runId: "r1",
        turn: 1,
        callId: "c1",
        identity: { tenantId: "tenant-a", principalId: "principal-a", grants: [] },
        signal: new AbortController().signal,
      };
      await dashTool.execute({ id: "1" }, ctx);
      await underTool.execute({ id: "2" }, { ...ctx, callId: "c2" });
      expect(calledTools).toEqual([
        { name: "get-user", args: { id: "1" } },
        { name: "get_user", args: { id: "2" } },
      ]);
    } finally {
      await loaded.close();
    }
  });

  it("deduplicates identical repeated bindings deterministically and keeps distinct prefixed connections independent", async () => {
    const service = createMcpConnectionService(db, config);
    listHandler = () => ({ tools: [basicTool("ping")] });
    const c1 = await api("POST", "/v1/mcp/connections", { name: "Server One", serverUrl: mcpUrl, authType: "none" });
    const c2 = await api("POST", "/v1/mcp/connections", { name: "Server Two", serverUrl: mcpUrl, authType: "none" });
    const t1 = await db.one<{ id: string }>(`select id from tools where connection_id = $1`, [c1.body.connection.id]);
    const t2 = await db.one<{ id: string }>(`select id from tools where connection_id = $1`, [c2.body.connection.id]);

    // Repeat the same tool binding twice + a distinct prefixed connection.
    const loaded = await loadTools(
      db,
      "tenant-a",
      {
        instructions: "test",
        model: { model: "scripted" },
        toolIds: [t1!.id, t2!.id],
        tools: [
          {
            name: "mcp_server_one",
            description: "Server One",
            kind: "mcp",
            inputSchema: { type: "object", properties: {} },
            mcp: { connectionId: c1.body.connection.id, prefix: "mcp_server_one__" },
          },
        ],
      },
      undefined,
      service,
    );
    try {
      expect(loaded.always.map((t) => t.name).sort()).toEqual(["mcp_server_one__ping", "mcp_server_two__ping"]);
    } finally {
      await loaded.close();
    }
  });

  it("rejects collisions with always-loaded tools, enabled built-ins, and search_tools", async () => {
    const service = createMcpConnectionService(db, config);
    // Custom always-loaded tool vs enabled built-in calculate.
    await expect(
      loadTools(db, "tenant-a", {
        instructions: "test",
        model: { model: "scripted" },
        builtinTools: ["calculate"],
        tools: [{ name: "calculate", description: "shadow", kind: "echo", inputSchema: { type: "object", properties: {} } }],
      }),
    ).rejects.toMatchObject({ code: "MCP_TOOL_NAME_CONFLICT" });

    // Custom always-loaded tool vs enabled built-in kasitek_service_health (system_health).
    await expect(
      loadTools(db, "tenant-a", {
        instructions: "test",
        model: { model: "scripted" },
        builtinTools: ["system_health"],
        tools: [
          { name: "kasitek_service_health", description: "shadow", kind: "echo", inputSchema: { type: "object", properties: {} } },
        ],
      }),
    ).rejects.toMatchObject({ code: "MCP_TOOL_NAME_CONFLICT" });

    // MCP tool colliding with always-loaded custom tool (no prefix).
    listHandler = () => ({ tools: [basicTool("lookup")] });
    const created = await api("POST", "/v1/mcp/connections", { name: "NoPrefix", serverUrl: mcpUrl, authType: "none" });
    await expect(
      loadTools(
        db,
        "tenant-a",
        {
          instructions: "test",
          model: { model: "scripted" },
          tools: [
            { name: "lookup", description: "custom", kind: "echo", inputSchema: { type: "object", properties: {} } },
            {
              name: "mcp_noprefix",
              description: "NoPrefix",
              kind: "mcp",
              inputSchema: { type: "object", properties: {} },
              mcp: { connectionId: created.body.connection.id },
            },
          ],
        },
        undefined,
        service,
      ),
    ).rejects.toMatchObject({ code: "MCP_TOOL_NAME_CONFLICT" });

    // MCP tool colliding with search_tools when catalog mode is active.
    listHandler = () => ({ tools: [basicTool("search_tools")] });
    const createdSearch = await api("POST", "/v1/mcp/connections", { name: "SearchClash", serverUrl: mcpUrl, authType: "none" });
    await expect(
      loadTools(
        db,
        "tenant-a",
        {
          instructions: "test",
          model: { model: "scripted" },
          toolMode: "search",
          tools: [
            {
              name: "mcp_searchclash",
              description: "SearchClash",
              kind: "mcp",
              inputSchema: { type: "object", properties: {} },
              mcp: { connectionId: createdSearch.body.connection.id },
            },
          ],
        },
        undefined,
        service,
      ),
    ).rejects.toMatchObject({ code: "MCP_TOOL_NAME_CONFLICT" });
  });

  it("normalizes undefined and empty requiredGrants when deduplicating mirrored inline tools", async () => {
    const base = {
      name: "charge",
      kind: "echo",
      inputSchema: { type: "object", properties: { amount: { type: "number" } } },
    };
    expect(areIdenticalToolBindings(base, { ...base, requiredGrants: [] })).toBe(true);
    expect(areIdenticalToolBindings({ ...base, requiredGrants: [] }, base)).toBe(true);
    expect(
      areIdenticalToolBindings(base, { ...base, requiredGrants: ["tools:write"] }),
    ).toBe(false);

    const created = await api("POST", "/v1/agents", {
      name: "mirrored-inline-tool-agent",
      config: {
        instructions: "Use echo.",
        model: { model: "scripted" },
        tools: [
          {
            name: "charge",
            description: "Echo charge",
            kind: "echo",
            inputSchema: { type: "object", properties: { amount: { type: "number" } } },
          },
        ],
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const versionId = created.body.versionId as string;
    const agentVersion = await db.one<{ config: AgentVersionConfig }>(
      `select config from agent_versions where id = $1`,
      [versionId],
    );
    expect(agentVersion).toBeTruthy();

    const loaded = await loadTools(db, "tenant-a", agentVersion!.config, versionId);
    try {
      expect(loaded.always.map((tool) => tool.name)).toEqual(["charge"]);
      expect(loaded.always[0]?.requiredGrants).toBeUndefined();
    } finally {
      await loaded.close();
    }

    const deployed = await api("POST", `/v1/agents/${created.body.id}/deploy`, {});
    expect(deployed.status).toBe(200);
    const session = await api("POST", "/v1/sessions", { deploymentId: deployed.body.id });
    expect(session.status).toBe(200);

    await app.close();
    app = buildApp({
      db,
      config,
      modelFactory: () =>
        createScriptedModelAdapter([
          { toolCalls: [{ callId: "c1", name: "charge", arguments: { amount: 5 } }] },
          { content: "charged ok" },
        ]),
    });
    await app.ready();

    const message = await api("POST", `/v1/sessions/${session.body.id}/messages`, {
      content: "charge 5",
    });
    expect(message.status, JSON.stringify(message.body)).toBe(200);
    expect(message.body.status).toBe("completed");
  });
});
