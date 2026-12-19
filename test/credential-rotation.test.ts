import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { ServerConfig } from "../packages/core/src/config.js";
import { getProviderCredential } from "../packages/core/src/providers.js";
import { resolveStoredSecret } from "../packages/core/src/secrets.js";
import { AgentServerClient } from "../sdk/typescript/src/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for credential rotation tests");

const SECRETS_KEY = "rotation-test-secrets-key-32chars-long";
const OLD_KEY = "sk_old_provider_111";
const seenProviderAuth: string[] = [];
const seenMcpAuth: string[] = [];
const seenSecureAuth: string[] = [];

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
  workerId: "rotation-test-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: SECRETS_KEY,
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
      const authorization = String(request.headers.authorization ?? "");
      seenProviderAuth.push(authorization);
      if (authorization.toLowerCase().includes("bad")) {
        mockJson(response, { error: "invalid key" }, 401);
        return;
      }
      mockJson(response, { data: [{ id: "mock-model" }] });
      return;
    }
    if (url.pathname === "/secure") {
      const authorization = String(request.headers.authorization ?? "");
      seenSecureAuth.push(authorization);
      if (authorization === "Bearer alpha-secret" || authorization === "Bearer beta-secret") {
        mockJson(response, { ok: true });
      } else {
        mockJson(response, { error: "unauthorized" }, 401);
      }
      return;
    }
    if (url.pathname === "/mcp" && request.method === "POST") {
      seenMcpAuth.push(String(request.headers.authorization ?? ""));
      const raw = await readBody(request);
      let message: { id?: string | number; method?: string; params?: { protocolVersion?: string } };
      try {
        message = JSON.parse(raw) as typeof message;
      } catch {
        mockJson(response, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        return;
      }
      if (message.method === "initialize") {
        response.setHeader("mcp-session-id", "rotation-session");
        mockJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
            capabilities: { tools: {} },
            serverInfo: { name: "mock-mcp-rotation", version: "1.0.0" },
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

async function seedProvider() {
  const provider = await request("PUT", "/v1/providers", {
    provider: "openai",
    baseUrl: mockBaseUrl,
    model: "mock-model",
    apiKey: OLD_KEY,
  });
  expect(provider.status, JSON.stringify(provider.body)).toBe(200);
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  process.env.CONN_HTTP_A = "alpha-secret";
  process.env.CONN_HTTP_B = "beta-secret";
  process.env.CONN_REF_A = "ref-value-a";
  process.env.CONN_REF_B = "ref-value-b";
  await startMockServer();
});

afterAll(async () => {
  for (const key of ["CONN_HTTP_A", "CONN_HTTP_B", "CONN_REF_A", "CONN_REF_B"]) delete process.env[key];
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
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "builder-a",
    role: "user",
    apiKey: "builder-key",
  });
  seenProviderAuth.length = 0;
  seenMcpAuth.length = 0;
  seenSecureAuth.length = 0;
  app = buildApp({
    db,
    config,
    modelFactory: () => createScriptedModelAdapter([]),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
});

describe("AGT-15 credential rotation and revocation", () => {
  it("switches provider credentials atomically after a staged test without changing the agent hash", async () => {
    await seedProvider();
    const agent = await request("POST", "/v1/agents", {
      name: "rotation-agent",
      config: { instructions: "Help.", model: { model: "mock-model" } },
    });
    expect(agent.status).toBe(200);
    const hashBefore = await db.one<{ config_hash: string }>(
      `select config_hash from agent_versions where agent_id = $1 order by version desc limit 1`,
      [agent.body.id],
    );

    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const before = await client.getConnection("provider:default");
    expect(before.connection.credentialVersion).toBe(0);

    const rotated = await client.rotateConnection("provider:default", {
      expectedVersion: 0,
      apiKey: "sk_rotated_provider_1",
    });
    expect(rotated.credentialVersion).toBe(1);
    expect(seenProviderAuth).toContain("Bearer sk_rotated_provider_1");

    seenProviderAuth.length = 0;
    const tested = await client.testConnection("provider:default");
    expect(tested.result.ok).toBe(true);
    expect(seenProviderAuth).toEqual(["Bearer sk_rotated_provider_1"]);

    const credential = await getProviderCredential(db, "tenant-a", SECRETS_KEY);
    expect(credential?.apiKey).toBe("sk_rotated_provider_1");

    const hashAfter = await db.one<{ config_hash: string; count: number }>(
      `select config_hash, (select count(*)::int from agent_versions where agent_id = $1) as count
       from agent_versions where agent_id = $1 order by version desc limit 1`,
      [agent.body.id],
    );
    expect(hashAfter?.config_hash).toBe(hashBefore?.config_hash);
    expect(hashAfter?.count).toBe(1);

    expect(JSON.stringify(rotated)).not.toContain("sk_rotated_provider_1");
    expect(JSON.stringify(rotated)).not.toContain(OLD_KEY);
  });

  it("leaves the usable old credential in place when staged testing fails", async () => {
    await seedProvider();
    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    await client.rotateConnection("provider:default", { expectedVersion: 0, apiKey: "sk_good_rotation" });

    const failed = await client
      .rotateConnection("provider:default", { expectedVersion: 1, apiKey: "bad-key" })
      .catch((error) => error as { status: number; code?: string });
    expect(failed.status).toBe(400);
    expect(failed.code).toBe("ROTATION_TEST_FAILED");

    const credential = await getProviderCredential(db, "tenant-a", SECRETS_KEY);
    expect(credential?.apiKey).toBe("sk_good_rotation");

    const history = await client.listConnectionRotations("provider:default");
    expect(history.rotations.map((entry) => entry.status)).toEqual(
      expect.arrayContaining(["failed", "succeeded"]),
    );
    expect(JSON.stringify(history)).not.toContain("bad-key");
    expect(JSON.stringify(history)).not.toContain("sk_good_rotation");
    const staged = await db.one<{ staged_encrypted: string | null }>(
      `select staged_encrypted from credential_rotations where tenant_id = 'tenant-a' order by created_at desc limit 1`,
    );
    expect(staged?.staged_encrypted).toBeNull();
  });

  it("allows exactly one of two concurrent rotations at the same version to win", async () => {
    await seedProvider();
    const [a, b] = await Promise.all([
      request("POST", "/v1/connections/provider%3Adefault/rotate", {
        expectedVersion: 0,
        apiKey: "sk_rotation_a",
      }),
      request("POST", "/v1/connections/provider%3Adefault/rotate", {
        expectedVersion: 0,
        apiKey: "sk_rotation_b",
      }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.body.error.code).toBe("ROTATION_SUPERSEDED");

    const credential = await getProviderCredential(db, "tenant-a", SECRETS_KEY);
    expect(["sk_rotation_a", "sk_rotation_b"]).toContain(credential?.apiKey);
    const detail = await request("GET", "/v1/connections/provider%3Adefault");
    expect(detail.body.connection.credentialVersion).toBe(1);
  });

  it("rotates HTTP secret references and keeps revocation after redeploy", async () => {
    const refA = await request("POST", "/v1/secret-refs", {
      name: "http-a",
      provider: "env",
      reference: "CONN_HTTP_A",
    });
    const refB = await request("POST", "/v1/secret-refs", {
      name: "http-b",
      provider: "env",
      reference: "CONN_HTTP_B",
    });
    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const created = await client.createHttpConnection({
      name: "Field API",
      baseUrl: mockBaseUrl,
      healthPath: "/secure",
      secretRefId: refA.body.id,
    });
    const composite = `http:${created.connection.id}`;
    expect((await client.testConnection(composite)).result.ok).toBe(true);
    expect(seenSecureAuth).toContain("Bearer alpha-secret");

    const rotated = await client.rotateConnection(composite, {
      expectedVersion: 0,
      secretRefId: refB.body.id,
    });
    expect(rotated.credentialVersion).toBe(1);
    seenSecureAuth.length = 0;
    expect((await client.testConnection(composite)).result.ok).toBe(true);
    expect(seenSecureAuth).toEqual(["Bearer beta-secret"]);

    const agent = await request("POST", "/v1/agents", {
      name: "rollback-agent",
      config: { instructions: "Help.", model: { model: "mock-model" } },
    });
    const revoked = await client.revokeConnection(composite, { reason: "compromised" });
    expect(revoked.revoked).toBe(true);
    const afterRevoke = await client.getConnection(composite);
    expect(afterRevoke.connection.status).toBe("disabled");
    expect(afterRevoke.connection.detail.hasAuth).toBe(false);

    const deployed = await request("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    expect(deployed.status).toBe(200);
    const afterDeploy = await client.getConnection(composite);
    expect(afterDeploy.connection.status).toBe("disabled");
  });

  it("rotates MCP bearer tokens, refuses OAuth token replacement and rotates secret references", async () => {
    await seedProvider();
    const mcp = await request("POST", "/v1/mcp/connections", {
      name: "Field MCP",
      serverUrl: `${mockBaseUrl}/mcp`,
      authType: "bearer",
      token: "mcp_old_token",
    });
    expect(mcp.status).toBe(201);
    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const rotated = await client.rotateConnection(`mcp:${mcp.body.connection.id}`, {
      expectedVersion: 0,
      token: "mcp_new_token",
    });
    expect(rotated.credentialVersion).toBe(1);
    expect(seenMcpAuth).toContain("Bearer mcp_new_token");

    seenMcpAuth.length = 0;
    await request("POST", `/v1/mcp/connections/${mcp.body.connection.id}/discover`, {});
    expect(seenMcpAuth.at(-1)).toBe("Bearer mcp_new_token");

    const oauth = await request("POST", "/v1/mcp/connections", {
      name: "OAuth MCP",
      serverUrl: `${mockBaseUrl}/mcp`,
      authType: "oauth",
    });
    expect(oauth.status).toBe(201);
    const oauthRotate = await client
      .rotateConnection(`mcp:${oauth.body.connection.id}`, { expectedVersion: 0, token: "whatever" })
      .catch((error) => error as { status: number; code?: string });
    expect(oauthRotate.status).toBe(400);
    expect(oauthRotate.code).toBe("OAUTH_REAUTHORIZATION_REQUIRED");

    const ref = await request("POST", "/v1/secret-refs", {
      name: "rotating-ref",
      provider: "env",
      reference: "CONN_REF_A",
    });
    const refRotated = await client.rotateConnection(`secret-ref:${ref.body.id}`, {
      expectedVersion: 0,
      reference: "CONN_REF_B",
    });
    expect(refRotated.credentialVersion).toBe(1);
    expect(await resolveStoredSecret(db, "tenant-a", ref.body.id)).toBe("ref-value-b");
  });

  it("revokes provider credentials permanently across redeploys", async () => {
    await seedProvider();
    const agent = await request("POST", "/v1/agents", {
      name: "revoke-agent",
      config: { instructions: "Help.", model: { model: "mock-model" } },
    });
    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const revoked = await client.revokeConnection("provider:default", { reason: "leaked" });
    expect(revoked.revoked).toBe(true);
    expect(await getProviderCredential(db, "tenant-a", SECRETS_KEY)).toBeUndefined();
    expect((await client.listConnections()).connections.find((entry) => entry.kind === "provider")).toBeUndefined();

    const deployed = await request("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    expect(deployed.status).toBe(200);
    expect(await getProviderCredential(db, "tenant-a", SECRETS_KEY)).toBeUndefined();
    const tombstones = await db.query(
      `select connection_kind from connection_revocations where tenant_id = 'tenant-a'`,
    );
    expect(tombstones.map((row: { connection_kind: string }) => row.connection_kind)).toContain("provider");
  });
});
