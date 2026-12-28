import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { testHttpConnection } from "../packages/core/src/http-connections.js";
import { executeHttpTool } from "../packages/core/src/http-tools.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for HTTP connection auth tests");

const BEARER_INLINE_SECRET = "bearer_inline_marker_987654";
const BEARER_ENV_SECRET = "bearer_env_marker_987654";
const BEARER_CUSTOM_SECRET = "bearer_custom_marker_987654";
const API_KEY_HEADER_SECRET = "api_key_hdr_marker_987654";
const API_KEY_QUERY_SECRET = "api_key_qp_marker_987654";
const BASIC_PASSWORD_SECRET = "basic_pw_marker_987654";
const CUSTOM_HDR_INLINE_SECRET = "custom_hdr_inline_marker_987654";
const CUSTOM_HDR_ENV_SECRET = "custom_hdr_env_marker_987654";
const SIGNING_ENV_SECRET = "hmac_signing_marker_987654";
const ROTATE_OLD_SECRET = "rotate_old_marker_987654";
const ROTATE_NEW_SECRET = "rotate_new_marker_987654";
const ACCOUNT_A_SECRET = "account_a_marker_987654";
const ACCOUNT_B_SECRET = "account_b_marker_987654";

const ALL_SECRETS = [
  BEARER_INLINE_SECRET,
  BEARER_ENV_SECRET,
  BEARER_CUSTOM_SECRET,
  API_KEY_HEADER_SECRET,
  API_KEY_QUERY_SECRET,
  BASIC_PASSWORD_SECRET,
  CUSTOM_HDR_INLINE_SECRET,
  CUSTOM_HDR_ENV_SECRET,
  SIGNING_ENV_SECRET,
  ROTATE_OLD_SECRET,
  ROTATE_NEW_SECRET,
  ACCOUNT_A_SECRET,
  ACCOUNT_B_SECRET,
];

interface SeenRequest {
  method: string;
  path: string;
  search: string;
  query: Record<string, string>;
  headers: IncomingMessage["headers"];
  body: string;
}

let db: Database;
let app: FastifyInstance;
let mockServer: ReturnType<typeof createServer>;
let mockBaseUrl = "";
const seen: SeenRequest[] = [];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "admin-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "http-conn-auth-worker",
  rateLimitPerMinute: 10_000,
  rateLimitStore: "memory",
  maxConcurrentRequests: 100,
  maxRequestsPerSocket: 100,
  requestTimeoutMs: 30_000,
  dbPoolMax: 10,
  corsAllowedOrigins: [],
  registrationMode: "invite",
  secretsKey: "http-conn-auth-secrets-key-32chars",
};

function mockJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function readIncomingBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function startMockServer(): Promise<void> {
  mockServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const body = await readIncomingBody(req);
    const query: Record<string, string> = {};
    url.searchParams.forEach((value, key) => {
      query[key] = value;
    });
    seen.push({
      method: req.method ?? "GET",
      path: url.pathname,
      search: url.search,
      query,
      headers: req.headers,
      body,
    });

    if (url.pathname === "/ping") {
      mockJson(res, { ok: true });
      return;
    }
    if (url.pathname === "/secure") {
      if (req.headers.authorization === `Bearer ${BEARER_INLINE_SECRET}`) {
        mockJson(res, { ok: true });
      } else {
        mockJson(res, { error: "unauthorized" }, 401);
      }
      return;
    }
    if (url.pathname === "/secure-rotated") {
      if (req.headers.authorization === `Bearer ${ROTATE_NEW_SECRET}`) {
        mockJson(res, { ok: true });
      } else {
        mockJson(res, { error: "unauthorized" }, 401);
      }
      return;
    }
    if (url.pathname === "/unauthorized") {
      mockJson(res, { error: "unauthorized" }, 401);
      return;
    }
    if (url.pathname === "/echo") {
      mockJson(res, { ok: true, method: req.method, path: url.pathname });
      return;
    }
    if (url.pathname === "/items") {
      mockJson(res, { items: [1], method: req.method });
      return;
    }
    if (url.pathname === "/items-b") {
      mockJson(res, { items: [2], method: req.method });
      return;
    }
    res.writeHead(404);
    res.end();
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
  return scripted;
}

async function request(
  method: string,
  url: string,
  payload?: unknown,
  key = "admin-key",
  extraHeaders: Record<string, string> = {},
) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}`, ...extraHeaders },
  });
  return {
    status: response.statusCode,
    headers: response.headers,
    body: response.json() as Record<string, any>,
  };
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
  return {
    agentId: created.body.id as string,
    versionId: created.body.versionId as string,
    deploymentId: deployed.body.id as string,
    run,
  };
}

function assertNoSecrets(value: unknown): void {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of ALL_SECRETS) {
    expect(text).not.toContain(secret);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) expect(text).not.toContain(encoded);
  }
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  process.env.HTTP_AUTH_BEARER_SECRET = BEARER_ENV_SECRET;
  process.env.HTTP_AUTH_CUSTOM_HEADER_SECRET = CUSTOM_HDR_ENV_SECRET;
  process.env.HTTP_AUTH_SIGNING_SECRET = SIGNING_ENV_SECRET;
  await startMockServer();
});

afterAll(async () => {
  delete process.env.HTTP_AUTH_BEARER_SECRET;
  delete process.env.HTTP_AUTH_CUSTOM_HEADER_SECRET;
  delete process.env.HTTP_AUTH_SIGNING_SECRET;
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
    apiKey: "admin-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "viewer-a",
    role: "user",
    apiKey: "viewer-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Bravo",
    principalId: "principal-b",
    role: "admin",
    apiKey: "tenant-b-key",
  });
  seen.length = 0;
});

describe("Track 2 HTTP connections and authentication", () => {
  it("supports all 5 auth types, HMAC signing, protected-header rejection, and full secret redaction", async () => {
    await startApp([
      { toolCalls: [{ callId: "c-none", name: "t_none", arguments: {} }] },
      { content: "done none" },
      { toolCalls: [{ callId: "c-b-in", name: "t_bearer_inline", arguments: {} }] },
      { content: "done bearer inline" },
      { toolCalls: [{ callId: "c-b-ref", name: "t_bearer_ref", arguments: {} }] },
      { content: "done bearer ref" },
      { toolCalls: [{ callId: "c-b-cust", name: "t_bearer_custom", arguments: {} }] },
      { content: "done bearer custom" },
      { toolCalls: [{ callId: "c-ak-hdr", name: "t_header_auth", arguments: {} }] },
      { content: "done api key hdr" },
      { toolCalls: [{ callId: "c-ak-qp", name: "t_query_auth", arguments: {} }] },
      { content: "done api key qp" },
      { toolCalls: [{ callId: "c-basic", name: "t_basic", arguments: {} }] },
      { content: "done basic" },
      { toolCalls: [{ callId: "c-ch", name: "t_custom_headers", arguments: {} }] },
      { content: "done custom headers" },
      { toolCalls: [{ callId: "c-hmac", name: "t_hmac", arguments: { hello: "world" } }] },
      { content: "done hmac" },
    ]);

    const bearerRef = await request("POST", "/v1/secret-refs", {
      name: "bearer-ref",
      provider: "env",
      reference: "HTTP_AUTH_BEARER_SECRET",
    });
    const customHdrRef = await request("POST", "/v1/secret-refs", {
      name: "custom-hdr-ref",
      provider: "env",
      reference: "HTTP_AUTH_CUSTOM_HEADER_SECRET",
    });
    const signingRef = await request("POST", "/v1/secret-refs", {
      name: "signing-ref",
      provider: "env",
      reference: "HTTP_AUTH_SIGNING_SECRET",
    });
    expect(bearerRef.status).toBe(200);
    expect(customHdrRef.status).toBe(200);
    expect(signingRef.status).toBe(200);

    // Protected headers are rejected on custom_headers with 400 and fieldPath.
    for (const protectedName of ["Authorization", "Host", "Cookie"]) {
      const rejected = await request("POST", "/v1/http-connections", {
        name: `Bad ${protectedName}`,
        baseUrl: mockBaseUrl,
        authType: "custom_headers",
        headers: { [protectedName]: "should-fail" },
      });
      expect(rejected.status, JSON.stringify(rejected.body)).toBe(400);
      expect(rejected.body.error.code).toBe("PROTECTED_HEADER");
      expect(rejected.body.error.fieldPath).toBe(`auth.headers.${protectedName}`);
    }

    const createConn = async (payload: Record<string, unknown>) => {
      const res = await request("POST", "/v1/http-connections", payload);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      assertNoSecrets(res.body);
      return res.body.connection as { id: string };
    };

    const noneConn = await createConn({ name: "Auth None", baseUrl: mockBaseUrl, authType: "none" });
    const bearerInlineConn = await createConn({
      name: "Auth Bearer Inline",
      baseUrl: mockBaseUrl,
      authType: "bearer",
      secret: BEARER_INLINE_SECRET,
    });
    const bearerRefConn = await createConn({
      name: "Auth Bearer Ref",
      baseUrl: mockBaseUrl,
      authType: "bearer",
      secretRefId: bearerRef.body.id,
    });
    const bearerCustomConn = await createConn({
      name: "Auth Bearer Custom",
      baseUrl: mockBaseUrl,
      authType: "bearer",
      secret: BEARER_CUSTOM_SECRET,
      headerName: "X-Custom-Auth",
      prefix: "Token",
    });
    const apiKeyHdrConn = await createConn({
      name: "Auth API Key Header",
      baseUrl: mockBaseUrl,
      authType: "api_key",
      location: "header",
      headerName: "X-API-Key",
      secret: API_KEY_HEADER_SECRET,
    });
    const apiKeyQueryConn = await createConn({
      name: "Auth API Key Query",
      baseUrl: mockBaseUrl,
      authType: "api_key",
      location: "query",
      paramName: "api_key",
      secret: API_KEY_QUERY_SECRET,
    });
    const basicConn = await createConn({
      name: "Auth Basic",
      baseUrl: mockBaseUrl,
      authType: "basic",
      username: "alice",
      password: BASIC_PASSWORD_SECRET,
    });
    const customHdrConn = await createConn({
      name: "Auth Custom Headers",
      baseUrl: mockBaseUrl,
      authType: "custom_headers",
      headers: { "X-Tenant-Key": CUSTOM_HDR_INLINE_SECRET },
      headerSecretRefs: { "X-Ref-Key": customHdrRef.body.id },
    });

    const createReadTool = async (name: string, connectionId: string, extraConfig: Record<string, unknown> = {}) => {
      const res = await request("POST", "/v1/tools", {
        name,
        kind: "http",
        inputSchema: { type: "object", properties: {} },
        config: { url: "/echo", method: "GET", risk: "read", ...extraConfig },
        connectionId,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.id as string;
    };

    const tNone = await createReadTool("t_none", noneConn.id);
    const tBearerInline = await createReadTool("t_bearer_inline", bearerInlineConn.id);
    const tBearerRef = await createReadTool("t_bearer_ref", bearerRefConn.id);
    const tBearerCustom = await createReadTool("t_bearer_custom", bearerCustomConn.id);
    const tApiKeyHdr = await createReadTool("t_header_auth", apiKeyHdrConn.id);
    const tApiKeyQp = await createReadTool("t_query_auth", apiKeyQueryConn.id);
    const tBasic = await createReadTool("t_basic", basicConn.id);
    const tCustomHdr = await createReadTool("t_custom_headers", customHdrConn.id);
    const tHmacRes = await request("POST", "/v1/tools", {
      name: "t_hmac",
      kind: "http",
      inputSchema: { type: "object", properties: { hello: { type: "string" } } },
      config: { url: "/items", method: "POST", risk: "write", signingSecretRef: signingRef.body.id },
      retry: { mode: "deduplicated", maxAttempts: 1 },
      idempotencyHeader: "idempotency-key",
      connectionId: noneConn.id,
    });
    expect(tHmacRes.status, JSON.stringify(tHmacRes.body)).toBe(200);

    const runOne = async (agentName: string, toolId: string) => {
      seen.length = 0;
      const result = await runAgent(
        agentName,
        { instructions: "Call tool.", model: { model: "scripted" }, toolIds: [toolId] },
        "go",
      );
      expect(result.run.status).toBe("completed");
      expect(seen).toHaveLength(1);
      return seen[0]!;
    };

    expect((await runOne("a-none", tNone)).headers.authorization).toBeUndefined();
    expect((await runOne("a-b-in", tBearerInline)).headers.authorization).toBe(`Bearer ${BEARER_INLINE_SECRET}`);
    expect((await runOne("a-b-ref", tBearerRef)).headers.authorization).toBe(`Bearer ${BEARER_ENV_SECRET}`);
    expect((await runOne("a-b-cust", tBearerCustom)).headers["x-custom-auth"]).toBe(`Token ${BEARER_CUSTOM_SECRET}`);
    expect((await runOne("a-ak-hdr", tApiKeyHdr)).headers["x-api-key"]).toBe(API_KEY_HEADER_SECRET);
    expect((await runOne("a-ak-qp", tApiKeyQp)).query.api_key).toBe(API_KEY_QUERY_SECRET);

    const basicReq = await runOne("a-basic", tBasic);
    expect(basicReq.headers.authorization).toBe(
      `Basic ${Buffer.from(`alice:${BASIC_PASSWORD_SECRET}`, "utf8").toString("base64")}`,
    );

    const chReq = await runOne("a-ch", tCustomHdr);
    expect(chReq.headers["x-tenant-key"]).toBe(CUSTOM_HDR_INLINE_SECRET);
    expect(chReq.headers["x-ref-key"]).toBe(CUSTOM_HDR_ENV_SECRET);

    const hmacReq = await runOne("a-hmac", tHmacRes.body.id as string);
    const expectedSig = createHmac("sha256", SIGNING_ENV_SECRET)
      .update(`${String(hmacReq.headers["x-timestamp"])}\nPOST\n${mockBaseUrl}/items\n${hmacReq.body}`)
      .digest("hex");
    expect(hmacReq.headers["x-signature"]).toBe(expectedSig);

    // No write-only secret ever appears in list/detail APIs or audit logs.
    const listedConns = await request("GET", "/v1/http-connections");
    expect(listedConns.status).toBe(200);
    assertNoSecrets(listedConns.body);

    for (const id of [
      noneConn.id,
      bearerInlineConn.id,
      bearerRefConn.id,
      bearerCustomConn.id,
      apiKeyHdrConn.id,
      apiKeyQueryConn.id,
      basicConn.id,
      customHdrConn.id,
    ]) {
      const detail = await request("GET", `/v1/http-connections/${id}`);
      expect(detail.status).toBe(200);
      assertNoSecrets(detail.body);
    }

    const listedTools = await request("GET", "/v1/tools");
    expect(listedTools.status).toBe(200);
    assertNoSecrets(listedTools.body);

    for (const id of [tBearerInline, tApiKeyHdr, tApiKeyQp, tBasic, tCustomHdr, tHmacRes.body.id as string]) {
      const toolDetail = await request("GET", `/v1/tools/${id}`);
      expect(toolDetail.status).toBe(200);
      assertNoSecrets(toolDetail.body);
    }

    const audits = await db.query<{ action: string; metadata: unknown }>(
      `select action, metadata from audit_log where tenant_id = 'tenant-a'`,
    );
    assertNoSecrets(audits);

    // Error messages redact query-param API keys and Basic passwords.
    const qpTestResult = await testHttpConnection(db, config, "tenant-a", apiKeyQueryConn.id, {
      path: "/ping",
      fetchImpl: async () => {
        throw new Error(`request failed for ${mockBaseUrl}/ping?api_key=${API_KEY_QUERY_SECRET}`);
      },
    });
    expect(qpTestResult?.ok).toBe(false);
    assertNoSecrets(qpTestResult?.message ?? "");

    await expect(
      executeHttpTool(
        {
          name: "basic_err",
          description: "basic err",
          inputSchema: { type: "object", properties: {} },
          kind: "http",
          url: `${mockBaseUrl}/ping`,
          method: "GET",
          allowedHosts: ["127.0.0.1"],
          httpAuth: { type: "basic", username: "alice", password: BASIC_PASSWORD_SECRET },
        },
        {},
        {
          runId: "r-redact",
          turn: 1,
          callId: "c-redact",
          identity: { tenantId: "tenant-a", principalId: "principal-a", grants: [] },
          signal: new AbortController().signal,
        },
        async () => {
          throw new Error(`upstream rejected Basic ${BASIC_PASSWORD_SECRET}`);
        },
      ),
    ).rejects.toSatisfy((error: unknown) => {
      if (!(error instanceof Error)) return false;
      expect(error.message).not.toContain(BASIC_PASSWORD_SECRET);
      return true;
    });
  });

  it("supports atomic inline connection creation, blocks unauthorized callers, and flags multi-account ambiguity", async () => {
    await startApp([]);

    // Non-tools:write user receives 403.
    const forbidden = await request(
      "POST",
      "/v1/tools",
      {
        name: "inline_forbidden",
        kind: "http",
        inputSchema: { type: "object", properties: {} },
        config: { url: "/items", method: "GET", risk: "read" },
        connection: {
          name: "Forbidden Conn",
          baseUrl: mockBaseUrl,
          authType: "bearer",
          secret: BEARER_INLINE_SECRET,
        },
      },
      "viewer-key",
    );
    expect(forbidden.status).toBe(403);
    expect(
      await db.one(`select id from http_connections where name = 'Forbidden Conn'`),
    ).toBeUndefined();

    // Admin creates connection + tool atomically.
    const atomic = await request("POST", "/v1/tools", {
      name: "inline_atomic_tool",
      kind: "http",
      inputSchema: { type: "object", properties: {} },
      config: { url: "/items", method: "GET", risk: "read" },
      connection: {
        name: "Inline Atomic Account",
        baseUrl: mockBaseUrl,
        authType: "bearer",
        secret: BEARER_INLINE_SECRET,
      },
    });
    expect(atomic.status, JSON.stringify(atomic.body)).toBe(200);
    expect(atomic.body.connection?.name).toBe("Inline Atomic Account");
    expect(atomic.body.httpConnectionId).toBe(atomic.body.connection.id);
    assertNoSecrets(atomic.body);

    const fetchedConn = await request("GET", `/v1/http-connections/${atomic.body.connection.id}`);
    expect(fetchedConn.status).toBe(200);
    assertNoSecrets(fetchedConn.body);

    // Passing both connectionId and connection returns 400.
    const both = await request("POST", "/v1/tools", {
      name: "both_conn_fields",
      kind: "http",
      inputSchema: { type: "object", properties: {} },
      config: { url: "/items", method: "GET", risk: "read" },
      connectionId: atomic.body.connection.id,
      connection: {
        name: "Should Not Create",
        baseUrl: mockBaseUrl,
        authType: "none",
      },
    });
    expect(both.status).toBe(400);
    expect(both.body.error.fieldPath).toBe("connection");

    // Two named accounts on the same origin trigger 409 AMBIGUOUS_HTTP_CONNECTION.
    const accountB = await request("POST", "/v1/http-connections", {
      name: "Second Same-Origin Account",
      baseUrl: mockBaseUrl,
      authType: "bearer",
      secret: ACCOUNT_B_SECRET,
    });
    expect(accountB.status).toBe(201);

    const ambiguous = await request("POST", "/v1/tools", {
      name: "ambiguous_tool",
      kind: "http",
      inputSchema: { type: "object", properties: {} },
      config: { url: `${mockBaseUrl}/items`, method: "GET", risk: "read", allowedHosts: ["127.0.0.1"] },
    });
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.body.error.code).toBe("AMBIGUOUS_HTTP_CONNECTION");
    const matches = ambiguous.body.error.details.matchingConnections as Array<{ id: string }>;
    expect(matches.map((entry) => entry.id)).toEqual(
      expect.arrayContaining([atomic.body.connection.id, accountB.body.connection.id]),
    );

    // Explicit connectionId resolves the ambiguity.
    const explicit = await request("POST", "/v1/tools", {
      name: "explicit_tool",
      kind: "http",
      inputSchema: { type: "object", properties: {} },
      config: { url: `${mockBaseUrl}/items`, method: "GET", risk: "read" },
      connectionId: accountB.body.connection.id,
    });
    expect(explicit.status, JSON.stringify(explicit.body)).toBe(200);
    expect(explicit.body.httpConnectionId).toBe(accountB.body.connection.id);

    // Cross-tenant connectionId is rejected with 400.
    const tenantBConn = await request(
      "POST",
      "/v1/http-connections",
      { name: "Tenant B API", baseUrl: mockBaseUrl, authType: "none" },
      "tenant-b-key",
    );
    expect(tenantBConn.status).toBe(201);
    const crossTenant = await request("POST", "/v1/tools", {
      name: "cross_tenant_tool",
      kind: "http",
      inputSchema: { type: "object", properties: {} },
      config: { url: "/items", method: "GET", risk: "read" },
      connectionId: tenantBConn.body.connection.id,
    });
    expect(crossTenant.status).toBe(400);
    expect(crossTenant.body.error.fieldPath).toBe("connectionId");
  });

  it("supports optional safe connection testing without /health and classifies proof states accurately", async () => {
    await startApp([]);

    const noneConnRes = await request("POST", "/v1/http-connections", {
      name: "No Health None",
      baseUrl: mockBaseUrl,
      authType: "none",
    });
    expect(noneConnRes.status).toBe(201);
    expect(noneConnRes.body.connection).toMatchObject({
      healthPath: null,
      verificationState: "saved",
      testProof: "none",
    });
    const noneId = noneConnRes.body.connection.id as string;

    // Testing without path leaves connection saved with proof: "none".
    const savedTest = await request("POST", `/v1/http-connections/${noneId}/test`, {});
    expect(savedTest.status).toBe(200);
    expect(savedTest.body.result).toMatchObject({
      ok: true,
      verificationState: "saved",
      proof: "none",
    });

    // authType: "none" against /ping proves reachability only.
    const reachTest = await request("POST", `/v1/http-connections/${noneId}/test`, { path: "/ping" });
    expect(reachTest.status).toBe(200);
    expect(reachTest.body.result).toMatchObject({
      ok: true,
      verificationState: "verified",
      proof: "reachability",
    });

    // authType: "bearer" against /secure proves authentication.
    const bearerConnRes = await request("POST", "/v1/http-connections", {
      name: "No Health Bearer",
      baseUrl: mockBaseUrl,
      authType: "bearer",
      secret: BEARER_INLINE_SECRET,
    });
    expect(bearerConnRes.status).toBe(201);
    const bearerId = bearerConnRes.body.connection.id as string;

    const authTest = await request("POST", `/v1/http-connections/${bearerId}/test`, { path: "/secure" });
    expect(authTest.status).toBe(200);
    expect(authTest.body.result).toMatchObject({
      ok: true,
      verificationState: "verified",
      proof: "authenticated",
    });

    // 401 reports authentication_required.
    const unauthTest = await request("POST", `/v1/http-connections/${bearerId}/test`, {
      path: "/unauthorized",
    });
    expect(unauthTest.status).toBe(200);
    expect(unauthTest.body.result).toMatchObject({
      ok: false,
      verificationState: "authentication_required",
      proof: "none",
    });

    // Invalid method POST is rejected with 400.
    const badMethod = await request("POST", `/v1/http-connections/${bearerId}/test`, {
      path: "/secure",
      method: "POST",
    });
    expect(badMethod.status).toBe(400);
    expect(badMethod.body.error.fieldPath).toBe("method");

    // Cross-origin test path is refused without contacting the foreign host.
    const crossOriginTest = await request("POST", `/v1/http-connections/${bearerId}/test`, {
      path: "https://example.com/evil",
    });
    expect(crossOriginTest.status).toBe(200);
    expect(crossOriginTest.body.result).toMatchObject({
      ok: false,
      status: "error",
      verificationState: "unverified",
      proof: "none",
    });

    // Disabled connection test returns disabled state.
    await db.query(`update http_connections set status = 'disabled' where id = $1`, [bearerId]);
    const disabledTest = await request("POST", `/v1/http-connections/${bearerId}/test`, {
      path: "/secure",
    });
    expect(disabledTest.status).toBe(200);
    expect(disabledTest.body.result).toMatchObject({
      ok: false,
      verificationState: "disabled",
      proof: "none",
    });
  });

  it("reports dependencies, rotates credentials once for all bound tools, blocks silent fallback, updates revisions, and preserves legacy inline POST", async () => {
    await startApp([
      { toolCalls: [{ callId: "c1", name: "acct_a_one", arguments: {} }] },
      { content: "one" },
      { toolCalls: [{ callId: "c2", name: "acct_a_two", arguments: {} }] },
      { content: "two" },
      { toolCalls: [{ callId: "c3", name: "acct_a_one", arguments: {} }] },
      { content: "three" },
      { toolCalls: [{ callId: "c5", name: "acct_b_read", arguments: {} }] },
      { content: "b ok" },
      { toolCalls: [{ callId: "c7", name: "acct_b_read", arguments: {} }] },
      { content: "b still ok" },
      { toolCalls: [{ callId: "c8", name: "legacy_post", arguments: { note: "hi" } }] },
      { content: "legacy posted" },
    ]);

    const accountA = await request("POST", "/v1/http-connections", {
      name: "Account A",
      baseUrl: mockBaseUrl,
      healthPath: "/ping",
      authType: "bearer",
      secret: ROTATE_OLD_SECRET,
    });
    expect(accountA.status).toBe(201);
    const accountAId = accountA.body.connection.id as string;

    const accountB = await request("POST", "/v1/http-connections", {
      name: "Account B",
      baseUrl: mockBaseUrl,
      authType: "bearer",
      secret: ACCOUNT_B_SECRET,
    });
    expect(accountB.status).toBe(201);
    const accountBId = accountB.body.connection.id as string;

    const toolA1 = await request("POST", "/v1/tools", {
      name: "acct_a_one",
      kind: "http",
      inputSchema: { type: "object", properties: {} },
      config: { url: "/items", method: "GET", risk: "read" },
      connectionId: accountAId,
    });
    const toolA2 = await request("POST", "/v1/tools", {
      name: "acct_a_two",
      kind: "http",
      inputSchema: { type: "object", properties: {} },
      config: { url: "/echo", method: "GET", risk: "read" },
      connectionId: accountAId,
    });
    const toolB = await request("POST", "/v1/tools", {
      name: "acct_b_read",
      kind: "http",
      inputSchema: { type: "object", properties: {} },
      config: { url: "/items-b", method: "GET", risk: "read" },
      connectionId: accountBId,
    });
    expect(toolA1.status).toBe(200);
    expect(toolA2.status).toBe(200);
    expect(toolB.status).toBe(200);

    const agentA = await request("POST", "/v1/agents", {
      name: "deps-agent-a",
      config: {
        instructions: "Use account A tools.",
        model: { model: "scripted" },
        toolIds: [toolA1.body.id as string, toolA2.body.id as string],
      },
    });
    expect(agentA.status).toBe(200);
    const depA = await request("POST", `/v1/agents/${agentA.body.id}/deploy`, {});
    expect(depA.status).toBe(200);

    // Dependencies list bound tools, agents, and deployments.
    const deps = await request("GET", `/v1/http-connections/${accountAId}/dependencies`);
    expect(deps.status).toBe(200);
    expect(deps.body.dependencies.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      "acct_a_one",
      "acct_a_two",
    ]);
    expect(deps.body.dependencies.agents.map((a: { id: string }) => a.id)).toContain(agentA.body.id);
    expect(deps.body.dependencies.deployments.map((d: { id: string }) => d.id)).toContain(depA.body.id);

    // PATCH clears healthPath and updates auth fields with If-Match revision control.
    const missingRev = await request("PATCH", `/v1/http-connections/${accountAId}`, {
      healthPath: null,
    });
    expect(missingRev.status).toBe(400);
    expect(missingRev.body.error.code).toBe("REVISION_REQUIRED");

    const staleRev = await request(
      "PATCH",
      `/v1/http-connections/${accountAId}`,
      { healthPath: null },
      "admin-key",
      { "if-match": '"99"' },
    );
    expect(staleRev.status).toBe(409);
    expect(staleRev.body.error.code).toBe("REVISION_CONFLICT");

    const patched = await request(
      "PATCH",
      `/v1/http-connections/${accountAId}`,
      {
        healthPath: null,
        authType: "bearer",
        secret: ACCOUNT_A_SECRET,
      },
      "admin-key",
      { "if-match": '"1"' },
    );
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.connection).toMatchObject({
      healthPath: null,
      authType: "bearer",
      revision: 2,
    });
    assertNoSecrets(patched.body);

    // Failed rotation probe leaves the previous credential active.
    const failedRotate = await request(
      "POST",
      `/v1/http-connections/${accountAId}/rotate`,
      { authType: "bearer", secret: "wrong_candidate_secret", testPath: "/secure-rotated" },
      "admin-key",
      { "if-match": '"2"' },
    );
    expect(failedRotate.status).toBe(400);
    expect(failedRotate.body.error.code).toBe("ROTATION_TEST_FAILED");
    assertNoSecrets(failedRotate.body);

    // Single successful rotation updates credential once for both bound tools.
    const rotated = await request(
      "POST",
      `/v1/http-connections/${accountAId}/rotate`,
      { authType: "bearer", secret: ROTATE_NEW_SECRET, testPath: "/secure-rotated" },
      "admin-key",
      { "if-match": '"2"' },
    );
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
    expect(rotated.body).toMatchObject({
      credentialVersion: 1,
      probed: true,
      proof: "authenticated",
    });
    expect(typeof rotated.body.rotationId).toBe("string");
    assertNoSecrets(rotated.body);

    // Both existing tools immediately use ROTATE_NEW_SECRET without editing either tool.
    const callA = async (agentName: string, toolId: string) => {
      seen.length = 0;
      const run = await runAgent(
        agentName,
        { instructions: "Call.", model: { model: "scripted" }, toolIds: [toolId] },
        "run",
      );
      expect(run.run.status).toBe("completed");
      expect(seen).toHaveLength(1);
      return seen[0]!;
    };
    expect((await callA("rot-a1", toolA1.body.id as string)).headers.authorization).toBe(
      `Bearer ${ROTATE_NEW_SECRET}`,
    );
    expect((await callA("rot-a2", toolA2.body.id as string)).headers.authorization).toBe(
      `Bearer ${ROTATE_NEW_SECRET}`,
    );

    // Confirm failed rotation probe does not overwrite ROTATE_NEW_SECRET.
    const secondFailed = await request("POST", `/v1/http-connections/${accountAId}/rotate`, {
      authType: "bearer",
      secret: "still_wrong_secret",
      testPath: "/secure-rotated",
    });
    expect(secondFailed.status).toBe(400);
    expect(secondFailed.body.error.code).toBe("ROTATION_TEST_FAILED");
    expect((await callA("rot-a1-after-fail", toolA1.body.id as string)).headers.authorization).toBe(
      `Bearer ${ROTATE_NEW_SECRET}`,
    );

    // Disabling Account A blocks Tool A without falling back to Account B.
    const disabled = await request("DELETE", `/v1/http-connections/${accountAId}`);
    expect(disabled.status).toBe(200);
    expect(disabled.body).toEqual({ deleted: false, disabled: true, references: 2 });

    seen.length = 0;
    const disabledRunA = await runAgent(
      "disabled-a",
      { instructions: "Call A.", model: { model: "scripted" }, toolIds: [toolA1.body.id as string] },
      "try a",
    );
    expect(disabledRunA.run.status).toBe("failed");
    expect(seen).toHaveLength(0);

    seen.length = 0;
    const activeRunB = await runAgent(
      "active-b-after-disable",
      { instructions: "Call B.", model: { model: "scripted" }, toolIds: [toolB.body.id as string] },
      "try b",
    );
    expect(activeRunB.run.status).toBe("completed");
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${ACCOUNT_B_SECRET}`);

    // Revoking Account A likewise blocks Tool A with no fallback while Account B keeps working.
    const revoked = await request("POST", `/v1/connections/http:${accountAId}/revoke`, {
      reason: "rotation test cleanup",
    });
    expect(revoked.status).toBe(200);
    expect(revoked.body).toEqual({ revoked: true });

    seen.length = 0;
    const revokedRunA = await runAgent(
      "revoked-a",
      { instructions: "Call A.", model: { model: "scripted" }, toolIds: [toolA1.body.id as string] },
      "try a revoked",
    );
    expect(revokedRunA.run.status).toBe("failed");
    expect(seen).toHaveLength(0);

    seen.length = 0;
    const activeRunBAfterRevoke = await runAgent(
      "active-b-after-revoke",
      { instructions: "Call B.", model: { model: "scripted" }, toolIds: [toolB.body.id as string] },
      "try b again",
    );
    expect(activeRunBAfterRevoke.run.status).toBe("completed");
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${ACCOUNT_B_SECRET}`);

    // Legacy inline HTTP POST with JSON body continues working unchanged.
    seen.length = 0;
    const legacy = await runAgent(
      "legacy-post-agent",
      {
        instructions: "Post legacy.",
        model: { model: "scripted" },
        tools: [
          {
            name: "legacy_post",
            description: "Legacy inline POST",
            kind: "http",
            inputSchema: { type: "object", properties: { note: { type: "string" } } },
            url: `${mockBaseUrl}/items`,
            method: "POST",
            allowedHosts: ["127.0.0.1"],
          },
        ],
      },
      "post legacy",
    );
    expect(legacy.run.status).toBe("completed");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("POST");
    expect(JSON.parse(seen[0]!.body)).toEqual({ note: "hi" });
  });
});
