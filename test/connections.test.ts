import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { ServerConfig } from "../packages/core/src/config.js";
import { AgentServerClient } from "../sdk/typescript/src/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for connection tests");

const PROVIDER_MARKER = "sk_marker_provider_123456";
const SEARCH_MARKER = "tvly_marker_search_123456";
const MCP_MARKER = "mcp_marker_token_123456";
const ENV_SECRET = "env-marker-secret-value";

let db: Database;
let app: FastifyInstance;
let baseUrl: string;
let mockServer: ReturnType<typeof createServer>;
let mockBaseUrl = "";

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "connections-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: "connections-test-secrets-key-32chars-long",
  providers: { allowLocalEndpoints: true },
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

function mockJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function startMockServer(): Promise<void> {
  mockServer = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/models") {
      mockJson(response, { data: [{ id: "mock-model" }] });
      return;
    }
    if (url.pathname === "/health") {
      mockJson(response, { ok: true });
      return;
    }
    if (url.pathname === "/secure") {
      if (request.headers.authorization === `Bearer ${ENV_SECRET}`) {
        mockJson(response, { ok: true });
      } else {
        mockJson(response, { error: "unauthorized" }, 401);
      }
      return;
    }
    if (url.pathname === "/mcp" && request.method === "POST") {
      const raw = await readBody(request);
      let message: { id?: string | number; method?: string; params?: { protocolVersion?: string } };
      try {
        message = JSON.parse(raw) as typeof message;
      } catch {
        mockJson(response, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        return;
      }
      if (message.method === "initialize") {
        response.setHeader("mcp-session-id", "connections-session");
        mockJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
            capabilities: { tools: {} },
            serverInfo: { name: "mock-mcp-connections", version: "1.0.0" },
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
        mockJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            tools: [
              {
                name: "list_jobs",
                title: "list_jobs",
                description: "List jobs",
                inputSchema: { type: "object", properties: {} },
                annotations: { readOnlyHint: true },
              },
            ],
          },
        });
        return;
      }
      mockJson(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: "ok" }], isError: false },
      });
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

async function request(method: string, url: string, payload?: unknown, key = "test-key") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function seedAll() {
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
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Bravo",
    principalId: "principal-b",
    role: "admin",
    apiKey: "test-key-b",
  });

  const provider = await request("PUT", "/v1/providers", {
    provider: "openai",
    baseUrl: mockBaseUrl,
    model: "mock-model",
    apiKey: PROVIDER_MARKER,
  });
  expect(provider.status, JSON.stringify(provider.body)).toBe(200);

  const search = await request("PUT", "/v1/web-search", {
    provider: "tavily",
    enabled: true,
    apiKey: SEARCH_MARKER,
  });
  expect(search.status, JSON.stringify(search.body)).toBe(200);

  const secretRef = await request("POST", "/v1/secret-refs", {
    name: "field-api-token",
    provider: "env",
    reference: "CONNECTION_TEST_SECRET",
  });
  expect(secretRef.status).toBe(200);

  const mcp = await request("POST", "/v1/mcp/connections", {
    name: "Field MCP",
    serverUrl: `${mockBaseUrl}/mcp`,
    authType: "bearer",
    token: MCP_MARKER,
  });
  expect(mcp.status, JSON.stringify(mcp.body)).toBe(201);

  return { secretRefId: secretRef.body.id as string, mcpConnectionId: mcp.body.connection.id as string };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  process.env.CONNECTION_TEST_SECRET = ENV_SECRET;
  await startMockServer();
});

afterAll(async () => {
  delete process.env.CONNECTION_TEST_SECRET;
  if (app) await app.close();
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  if (db) await db.pool.end();
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  app = buildApp({
    db,
    config,
    modelFactory: () => createScriptedModelAdapter([]),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
});

describe("AGT-14 unified connection lifecycle", () => {
  it("lists scoped connection metadata for a builder without any secret material", async () => {
    await seedAll();
    const client = new AgentServerClient({ baseUrl, apiKey: "builder-key" });
    const listed = await client.listConnections({ limit: 50 });
    const kinds = listed.connections.map((entry) => entry.kind).sort();
    expect(kinds).toEqual(expect.arrayContaining(["mcp", "provider", "secret-ref", "web-search"]));

    const serialized = JSON.stringify(listed);
    for (const marker of [PROVIDER_MARKER, SEARCH_MARKER, MCP_MARKER, ENV_SECRET, "CONNECTION_TEST_SECRET"]) {
      expect(serialized).not.toContain(marker);
    }
    const provider = listed.connections.find((entry) => entry.kind === "provider");
    expect(provider?.status).toBe("available");
    const mcp = listed.connections.find((entry) => entry.kind === "mcp");
    expect(mcp?.status).toBe("available");

    const detail = await client.getConnection(provider!.id);
    expect(detail.connection.detail.hasApiKey).toBe(true);
    expect(JSON.stringify(detail)).not.toContain(PROVIDER_MARKER);

    const otherTenant = new AgentServerClient({ baseUrl, apiKey: "test-key-b" });
    const otherList = await otherTenant.listConnections();
    expect(otherList.connections).toEqual([]);
    await expect(otherTenant.getConnection(provider!.id)).rejects.toMatchObject({ status: 404 });
  });

  it("registers managed HTTP connections, tests them without leaking secrets and tracks dependencies", async () => {
    const { secretRefId } = await seedAll();
    const admin = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const builder = new AgentServerClient({ baseUrl, apiKey: "builder-key" });

    await expect(
      builder.createHttpConnection({ name: "Field API", baseUrl: mockBaseUrl }),
    ).rejects.toMatchObject({ status: 403 });

    const created = await admin.createHttpConnection({
      name: "Field API",
      baseUrl: mockBaseUrl,
      healthPath: "/secure",
      secretRefId,
    });
    expect(created.connection).toMatchObject({
      name: "Field API",
      status: "unavailable",
      hasAuth: true,
      healthPath: "/secure",
    });
    expect(JSON.stringify(created)).not.toContain(ENV_SECRET);

    const tested = await admin.testConnection(`http:${created.connection.id}`);
    expect(tested.result).toMatchObject({ ok: true, status: "available" });
    expect(tested.result.message).not.toContain(ENV_SECRET);
    const afterTest = await admin.getHttpConnection(created.connection.id);
    expect(afterTest.connection.status).toBe("available");

    // Without the env secret the same endpoint reports needs_auth generically.
    delete process.env.CONNECTION_TEST_SECRET;
    try {
      const denied = await admin.testConnection(`http:${created.connection.id}`);
      expect(denied.result).toMatchObject({ ok: false, status: "needs_auth" });
    } finally {
      process.env.CONNECTION_TEST_SECRET = ENV_SECRET;
    }

    // A tool referencing the connection makes it a dependency for admins.
    await db.query(
      `insert into tools(id, tenant_id, name, kind, schema, config, http_connection_id)
       values (gen_random_uuid()::text, 'tenant-a', 'field-read', 'http', '{}'::jsonb, '{}'::jsonb, $1)`,
      [created.connection.id],
    );
    const deps = await admin.getConnectionDependencies(`http:${created.connection.id}`);
    expect(deps.dependencies.tools.map((tool) => tool.name)).toContain("field-read");

    const removed = await admin.deleteHttpConnection(created.connection.id);
    expect(removed).toEqual({ deleted: false, disabled: true, references: 1 });
    const afterDelete = await admin.getHttpConnection(created.connection.id);
    expect(afterDelete.connection.status).toBe("disabled");

    // Audit metadata contains no marker secrets.
    const audits = await db.query<{ metadata: Record<string, unknown> }>(
      `select metadata from audit_log where tenant_id = 'tenant-a' and action like 'connection.%'`,
    );
    expect(JSON.stringify(audits)).not.toContain(ENV_SECRET);
    expect(JSON.stringify(audits)).not.toContain(PROVIDER_MARKER);
    expect(JSON.stringify(audits)).not.toContain(MCP_MARKER);
  });

  it("distinguishes unavailable and needs-auth states and updates HTTP connections by revision", async () => {
    const { mcpConnectionId } = await seedAll();
    const admin = new AgentServerClient({ baseUrl, apiKey: "test-key" });

    const providerTest = await admin.testConnection("provider:default");
    expect(providerTest.result).toMatchObject({ ok: true, status: "available" });

    const mcpTest = await admin.testConnection(`mcp:${mcpConnectionId}`);
    expect(mcpTest.result).toMatchObject({ ok: true, status: "available" });
    await db.query(`update mcp_connections set status = 'needs_auth' where id = $1`, [mcpConnectionId]);
    const needsAuth = await admin.testConnection(`mcp:${mcpConnectionId}`);
    expect(needsAuth.result).toMatchObject({ ok: false, status: "needs_auth" });
    const unified = await admin.getConnection(`mcp:${mcpConnectionId}`);
    expect(unified.connection.status).toBe("needs_auth");

    const created = await admin.createHttpConnection({ name: "Reports API", baseUrl: `${mockBaseUrl}/` });
    expect(created.connection.baseUrl).toBe(mockBaseUrl);
    const stale = await admin
      .updateHttpConnection(created.connection.id, { healthPath: "/health" }, { ifMatch: 99 })
      .catch((error) => error as { status: number; code?: string });
    expect(stale.status).toBe(409);
    expect(stale.code).toBe("REVISION_CONFLICT");
    const updated = await admin.updateHttpConnection(
      created.connection.id,
      { baseUrl: `${mockBaseUrl}/v1` },
      { ifMatch: 1 },
    );
    expect(updated.connection).toMatchObject({ baseUrl: `${mockBaseUrl}/v1`, revision: 2 });

    const deleted = await admin.deleteHttpConnection(created.connection.id);
    expect(deleted).toEqual({ deleted: true, disabled: false, references: 0 });
    await expect(admin.getHttpConnection(created.connection.id)).rejects.toMatchObject({ status: 404 });
  });

  it("rejects credential-embedded and non-https HTTP connection destinations", async () => {
    await seedAll();
    const admin = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    await expect(
      admin.createHttpConnection({ name: "Bad", baseUrl: "https://user:pass@example.com" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      admin.createHttpConnection({ name: "Bad2", baseUrl: "http://example.com" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      admin.createHttpConnection({ name: "Bad3", baseUrl: "http://192.168.1.10" }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
