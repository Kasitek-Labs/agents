import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { buildApp } from "../apps/api/src/app.js";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import {
  MCP_CATALOGUE,
  createMcpConnectionService,
  decryptMcpCredentials,
  encryptMcpCredentials,
  scrubLegacyMcpOAuthClients,
  validateCatalogue,
} from "../packages/core/src/mcp/index.js";
import { secretsKeyFor } from "../packages/core/src/providers.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for MCP OAuth app tests");

let db: Database;
let server: ReturnType<typeof createServer>;
let baseUrl = "";
let mcpUrl = "";

let expectedClients = new Map<string, string>();
let authorizationCodes = new Map<string, { clientId: string }>();
let refreshTokens = new Map<string, { clientId: string }>();
let accessTokens = new Set<string>();
let tokenCounter = 0;
let registrationCalls = 0;
let tokenCalls = 0;
let refreshCalls = 0;

const BASE_MCP_CONFIG = {
  enabled: true,
  catalogueEnabled: true,
  allowPrivateUrls: true,
  requestTimeoutMs: 5_000,
  maxConnectionsPerTenant: 20,
  discoveryCacheTtlMs: 60_000,
};

function testConfig(
  overrides: Partial<ServerConfig> & {
    oauthApps?: Record<string, { clientId: string; clientSecret: string }>;
  } = {},
): ServerConfig {
  const { oauthApps, ...rest } = overrides;
  return {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { apiKey: "", model: "scripted" },
    workerId: "mcp-oauth-apps-test",
    registrationMode: "invite",
    publicBaseUrl: "http://localhost:3100",
    mcp: { ...BASE_MCP_CONFIG, ...(oauthApps ? { oauthApps } : {}) },
    ...rest,
  };
}

function mockIdToken(email: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ iss: baseUrl, sub: `user-${email}`, email, name: "Google User" }),
  ).toString("base64url");
  return `${header}.${payload}.`;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function json(res: ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location });
  res.end();
}

function mcpResult(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function handleMcp(request: IncomingMessage, response: ServerResponse, raw: string): void {
  const authorization = request.headers.authorization ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
  if (!accessTokens.has(token)) {
    response.writeHead(401, {
      "content-type": "application/json",
      "www-authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource", scope="mcp"`,
    });
    response.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  const message = JSON.parse(raw) as {
    id?: unknown;
    method?: string;
    params?: { protocolVersion?: string; name?: string };
  };
  if (message.method === "initialize") {
    response.setHeader("mcp-session-id", "pre-registered-session");
    json(
      response,
      mcpResult(message.id, {
        protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
        capabilities: { tools: {} },
        serverInfo: { name: "pre-registered-mcp", version: "1.0.0" },
      }),
    );
    return;
  }
  if (message.method === "notifications/initialized") {
    response.writeHead(202);
    response.end();
    return;
  }
  if (message.method === "tools/list") {
    json(
      response,
      mcpResult(message.id, {
        tools: [
          {
            name: "whoami",
            description: "Return the authorized account",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      }),
    );
    return;
  }
  if (message.method === "tools/call") {
    json(
      response,
      mcpResult(message.id, {
        content: [{ type: "text", text: `authorized:${token}` }],
        isError: false,
      }),
    );
    return;
  }
  json(response, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
}

async function handleOAuth(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  raw: string,
): Promise<boolean> {
  if (url.pathname === "/.well-known/oauth-protected-resource") {
    json(response, {
      resource: mcpUrl,
      authorization_servers: [baseUrl],
      scopes_supported: ["mcp"],
    });
    return true;
  }
  if (url.pathname === "/.well-known/oauth-authorization-server") {
    json(response, {
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/authorize`,
      token_endpoint: `${baseUrl}/token`,
      registration_endpoint: `${baseUrl}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["client_secret_post"],
      authorization_response_iss_parameter_supported: true,
    });
    return true;
  }
  if (url.pathname === "/register" && request.method === "POST") {
    registrationCalls += 1;
    json(response, { error: "registration_not_allowed" }, 400);
    return true;
  }
  if (url.pathname === "/authorize" && request.method === "GET") {
    const redirectUri = url.searchParams.get("redirect_uri");
    const state = url.searchParams.get("state");
    const clientId = url.searchParams.get("client_id");
    if (!redirectUri || !state || !clientId) {
      response.writeHead(400);
      response.end("missing parameters");
      return true;
    }
    const code = `code-${randomUUID()}`;
    authorizationCodes.set(code, { clientId });
    const target = new URL(redirectUri);
    target.searchParams.set("code", code);
    target.searchParams.set("state", state);
    target.searchParams.set("iss", baseUrl);
    redirect(response, target.toString());
    return true;
  }
  if (url.pathname === "/token" && request.method === "POST") {
    const params = new URLSearchParams(raw);
    const clientId = params.get("client_id") ?? "";
    const clientSecret = params.get("client_secret") ?? "";
    if (!clientId || expectedClients.get(clientId) !== clientSecret) {
      json(response, { error: "invalid_client" }, 401);
      return true;
    }
    if (params.get("grant_type") === "authorization_code") {
      tokenCalls += 1;
      const code = params.get("code") ?? "";
      const record = authorizationCodes.get(code);
      if (!record || record.clientId !== clientId || !params.get("code_verifier")) {
        json(response, { error: "invalid_grant" }, 400);
        return true;
      }
      authorizationCodes.delete(code);
      tokenCounter += 1;
      const access = `access-${clientId}-${tokenCounter}`;
      const refresh = `refresh-${clientId}-${tokenCounter}`;
      accessTokens.add(access);
      refreshTokens.set(refresh, { clientId });
      json(response, {
        access_token: access,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: refresh,
        scope: "mcp",
        id_token: mockIdToken("google@test.example"),
      });
      return true;
    }
    if (params.get("grant_type") === "refresh_token") {
      refreshCalls += 1;
      const refresh = params.get("refresh_token") ?? "";
      const record = refreshTokens.get(refresh);
      if (!record || record.clientId !== clientId) {
        json(response, { error: "invalid_grant" }, 400);
        return true;
      }
      refreshTokens.delete(refresh);
      tokenCounter += 1;
      const access = `access-${clientId}-${tokenCounter}`;
      const nextRefresh = `refresh-${clientId}-${tokenCounter}`;
      accessTokens.add(access);
      refreshTokens.set(nextRefresh, { clientId });
      json(response, {
        access_token: access,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: nextRefresh,
        scope: "mcp",
      });
      return true;
    }
    json(response, { error: "unsupported_grant_type" }, 400);
    return true;
  }
  return false;
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const raw = request.method === "POST" ? await readBody(request) : "";
    if (url.pathname === "/mcp" && request.method === "POST") {
      handleMcp(request, response, raw);
      return;
    }
    if (await handleOAuth(request, response, url, raw)) return;
    response.writeHead(404);
    response.end("not found");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("server did not bind");
      baseUrl = `http://127.0.0.1:${address.port}`;
      mcpUrl = `${baseUrl}/mcp`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.pool.end();
});

beforeEach(async () => {
  expectedClients = new Map();
  authorizationCodes = new Map();
  refreshTokens = new Map();
  accessTokens = new Set();
  tokenCounter = 0;
  registrationCalls = 0;
  tokenCalls = 0;
  refreshCalls = 0;
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-a",
    apiKey: "test-key",
    role: "admin",
  });
});

async function createPreRegisteredConnection(
  service: ReturnType<typeof createMcpConnectionService>,
  name: string,
) {
  return service.create("tenant-a", "principal-a", {
    name,
    catalogueId: "google-calendar",
    serverUrl: mcpUrl,
    authType: "oauth",
  });
}

async function beginAuthorizationUrl(
  service: ReturnType<typeof createMcpConnectionService>,
  connectionId: string,
) {
  const started = await service.startOAuth("tenant-a", "principal-a", connectionId);
  expect(started.authorizationUrl).toBeTruthy();
  const authorization = await fetch(started.authorizationUrl!, { redirect: "manual" });
  const callback = new URL(authorization.headers.get("location")!);
  return {
    started,
    state: callback.searchParams.get("state")!,
    code: callback.searchParams.get("code")!,
    iss: callback.searchParams.get("iss") ?? undefined,
    complete: () =>
      service.finishOAuth(
        callback.searchParams.get("state")!,
        callback.searchParams.get("code")!,
        callback.searchParams.get("iss") ?? undefined,
      ),
  };
}

async function readConnectionRow(connectionId: string, config: ServerConfig) {
  const row = await db.one<{
    encrypted_credentials: string | null;
    auth_config: Record<string, unknown>;
    status: string;
    last_error: string | null;
  }>(
    `select encrypted_credentials, auth_config, status, last_error
     from mcp_connections where id = $1 and tenant_id = $2`,
    [connectionId, "tenant-a"],
  );
  return {
    row,
    credentials: decryptMcpCredentials(secretsKeyFor(config), row?.encrypted_credentials),
  };
}

async function expireTokens(connectionId: string, config: ServerConfig): Promise<void> {
  const { credentials } = await readConnectionRow(connectionId, config);
  if (!credentials.tokens) throw new Error("connection has no tokens");
  credentials.tokens = {
    ...credentials.tokens,
    access_token: "expired",
    expires_at: Date.now() - 1_000,
  };
  await db.query(
    `update mcp_connections set encrypted_credentials = $3 where id = $1 and tenant_id = $2`,
    [connectionId, "tenant-a", encryptMcpCredentials(secretsKeyFor(config), credentials)],
  );
}

describe("pre-registered OAuth apps", () => {
  it("uses workspace app over deployment, rotates secrets, and requires reconnect after client ID changes", async () => {
    expectedClients.set("deploy-id", "deploy-secret");
    expectedClients.set("workspace-id", "workspace-secret-1");
    expectedClients.set("workspace-id-2", "workspace-secret-3");
    const config = testConfig({
      oauthApps: { google: { clientId: "deploy-id", clientSecret: "deploy-secret" } },
    });
    const service = createMcpConnectionService(db, config);
    const created = await service.upsertOAuthApp(
      "tenant-a",
      "google",
      { clientId: "workspace-id", clientSecret: "workspace-secret-1" },
      "principal-a",
    );
    expect(created.app).toMatchObject({
      family: "google",
      configured: true,
      source: "workspace",
      workspaceConfigured: true,
      deploymentConfigured: true,
      clientId: "workspace-id",
    });
    expect(JSON.stringify(created)).not.toContain("workspace-secret-1");

    const memberStatus = await service.listOAuthAppStatus("tenant-a");
    expect(JSON.stringify(memberStatus)).not.toContain("workspace-id");
    expect(JSON.stringify(memberStatus)).not.toContain("workspace-secret-1");
    expect(memberStatus.find((entry) => entry.family === "google")?.source).toBe("workspace");

    const connection = await createPreRegisteredConnection(service, "Workspace Google");
    const firstFlow = await beginAuthorizationUrl(service, connection.id);
    expect(firstFlow.started.authorizationUrl).toContain("client_id=workspace-id");
    await firstFlow.complete();
    expect((await service.get("tenant-a", connection.id))?.status).toBe("connected");
    const firstRow = await readConnectionRow(connection.id, config);
    expect(firstRow.credentials.tokens?.oauth_client_id).toBe("workspace-id");
    expect(firstRow.credentials.tokens?.oauth_client_source).toBe("workspace");
    expect(firstRow.credentials.client).toBeUndefined();
    expect(firstRow.row?.auth_config.clientId).toBeUndefined();
    expect(JSON.stringify(firstRow.credentials)).not.toContain("workspace-secret-1");

    // Secret-only rotation for the same client ID refreshes without reconnect.
    expectedClients.set("workspace-id", "workspace-secret-2");
    const rotated = await service.upsertOAuthApp(
      "tenant-a",
      "google",
      { clientId: "workspace-id", clientSecret: "workspace-secret-2" },
      "principal-a",
    );
    expect(rotated).toMatchObject({ clientIdChanged: false, secretChanged: true });
    await expireTokens(connection.id, config);
    const refreshed = await service.resolveToolTransport("tenant-a", connection.id);
    try {
      const result = await refreshed.transport.callTool("whoami", {});
      expect(result.content).toEqual([{ type: "text", text: "authorized:access-workspace-id-2" }]);
    } finally {
      await refreshed.close();
    }
    expect(refreshCalls).toBe(1);

    // Changing the client ID requires a new secret.
    await expect(
      service.upsertOAuthApp("tenant-a", "google", { clientId: "workspace-id-2" }, "principal-a"),
    ).rejects.toMatchObject({ code: "MCP_INVALID_OAUTH_APP" });
    const changed = await service.upsertOAuthApp(
      "tenant-a",
      "google",
      { clientId: "workspace-id-2", clientSecret: "workspace-secret-3" },
      "principal-a",
    );
    expect(changed).toMatchObject({ clientIdChanged: true, secretChanged: true });
    await expireTokens(connection.id, config);
    await expect(service.resolveToolTransport("tenant-a", connection.id)).rejects.toMatchObject({
      code: "MCP_AUTH_REQUIRED",
    });
    expect(refreshCalls).toBe(1);
    const afterMismatch = await readConnectionRow(connection.id, config);
    expect(afterMismatch.row?.status).toBe("needs_auth");
    expect(afterMismatch.credentials.tokens?.oauth_client_id).toBe("workspace-id");
    expect(afterMismatch.credentials.tokens?.refresh_token).toBeTruthy();

    // Interactive reconnect starts fresh authorization with the new app.
    const reconnect = await beginAuthorizationUrl(service, connection.id);
    expect(reconnect.started.authorizationUrl).toContain("client_id=workspace-id-2");
    await reconnect.complete();
    const reconnected = await readConnectionRow(connection.id, config);
    expect(reconnected.credentials.tokens?.oauth_client_id).toBe("workspace-id-2");
    expect(reconnected.credentials.tokens?.oauth_client_source).toBe("workspace");
    expect(reconnected.row?.status).toBe("connected");

    // Removing the workspace override restores deployment, but tokens from the old client need reconnect.
    const removed = await service.deleteOAuthApp("tenant-a", "google");
    expect(removed.app).toMatchObject({
      source: "deployment",
      workspaceConfigured: false,
      deploymentConfigured: true,
      clientId: "deploy-id",
    });
    await expireTokens(connection.id, config);
    await expect(service.resolveToolTransport("tenant-a", connection.id)).rejects.toMatchObject({
      code: "MCP_AUTH_REQUIRED",
    });
    const deployReconnect = await beginAuthorizationUrl(service, connection.id);
    expect(deployReconnect.started.authorizationUrl).toContain("client_id=deploy-id");
    await deployReconnect.complete();
    const deploymentTokens = await readConnectionRow(connection.id, config);
    expect(deploymentTokens.credentials.tokens?.oauth_client_id).toBe("deploy-id");
    expect(deploymentTokens.credentials.tokens?.oauth_client_source).toBe("deployment");
  });

  it("blocks missing apps, binds pending flows, and fails closed on callback or app changes", async () => {
    const unconfigured = createMcpConnectionService(db, testConfig());
    const blocked = await createPreRegisteredConnection(unconfigured, "Blocked Google");
    await expect(unconfigured.startOAuth("tenant-a", "principal-a", blocked.id)).rejects.toMatchObject({
      code: "MCP_CLIENT_REGISTRATION_REQUIRED",
    });
    expect(registrationCalls).toBe(0);

    expectedClients.set("pending-id", "pending-secret-1");
    const config = testConfig();
    const service = createMcpConnectionService(db, config);
    await service.upsertOAuthApp(
      "tenant-a",
      "google",
      { clientId: "pending-id", clientSecret: "pending-secret-1" },
      "principal-a",
    );
    const pending = await beginAuthorizationUrl(service, blocked.id);
    const snapshot = await db.one<{ oauth_client_id: string; oauth_client_source: string }>(
      `select oauth_client_id, oauth_client_source from mcp_oauth_states where state = $1`,
      [pending.state],
    );
    expect(snapshot).toEqual({ oauth_client_id: "pending-id", oauth_client_source: "workspace" });

    // Removing the app during consent must not switch the callback to another app or DCR.
    await service.deleteOAuthApp("tenant-a", "google");
    await expect(pending.complete()).rejects.toMatchObject({ code: "MCP_OAUTH_APP_CHANGED" });
    expect(tokenCalls).toBe(0);
    expect(
      await db.one(`select 1 from mcp_oauth_states where state = $1`, [pending.state]),
    ).toBeUndefined();

    // Secret rotation on the same app during consent is allowed.
    expectedClients.set("pending-id", "pending-secret-2");
    await service.upsertOAuthApp(
      "tenant-a",
      "google",
      { clientId: "pending-id", clientSecret: "pending-secret-2" },
      "principal-a",
    );
    const pendingRotation = await beginAuthorizationUrl(service, blocked.id);
    expectedClients.set("pending-id", "pending-secret-3");
    await service.upsertOAuthApp(
      "tenant-a",
      "google",
      { clientId: "pending-id", clientSecret: "pending-secret-3" },
      "principal-a",
    );
    await pendingRotation.complete();
    expect(tokenCalls).toBe(1);
    expect((await readConnectionRow(blocked.id, config)).credentials.tokens?.oauth_client_id).toBe("pending-id");

    // Callback URL drift is rejected before token exchange.
    const secondConnection = await createPreRegisteredConnection(service, "Callback Drift");
    const driftFlow = await beginAuthorizationUrl(service, secondConnection.id);
    const driftedService = createMcpConnectionService(
      db,
      testConfig({ publicBaseUrl: "http://localhost:3200" }),
    );
    const tokenCallsBeforeDrift = tokenCalls;
    await expect(
      driftedService.finishOAuth(driftFlow.state, driftFlow.code, driftFlow.iss),
    ).rejects.toMatchObject({ code: "MCP_OAUTH_REDIRECT_CHANGED" });
    expect(tokenCalls).toBe(tokenCallsBeforeDrift);

    // Legacy pending states without the initiating app snapshot fail closed.
    const legacyState = `legacy-${randomUUID()}`;
    await db.query(
      `insert into mcp_oauth_states(
         state, tenant_id, connection_id, principal_id, code_verifier, redirect_uri,
         expected_issuer, issuer_required, expires_at
       ) values ($1, 'tenant-a', $2, 'principal-a', 'verifier', $3, $4, false, now() + interval '10 minutes')`,
      [legacyState, secondConnection.id, "http://localhost:3100/v1/mcp/oauth/callback", baseUrl],
    );
    await expect(
      service.finishOAuth(legacyState, "legacy-code", baseUrl),
    ).rejects.toMatchObject({ code: "MCP_OAUTH_APP_CHANGED" });
  });
});

describe("OAuth app API and permissions", () => {
  it("separates admin OAuth app management from member-readable status and removes legacy routes", async () => {
    await seedIdentity(db, {
      tenantId: "tenant-a",
      principalId: "user-a",
      apiKey: "user-key",
      role: "user",
      grants: ["tools:write"],
    });
    await seedIdentity(db, {
      tenantId: "tenant-a",
      principalId: "manager-a",
      apiKey: "manager-key",
      role: "user",
      grants: ["providers:manage"],
    });
    await seedIdentity(db, {
      tenantId: "tenant-b",
      principalId: "tenant-b-admin",
      apiKey: "tenant-b-key",
      role: "admin",
    });
    const config = testConfig({
      oauthApps: { google: { clientId: "deploy-id", clientSecret: "deploy-secret" } },
    });
    const app = buildApp({
      db,
      config,
      modelFactory: () => createScriptedModelAdapter([]),
    });
    await app.ready();
    const headers = (key: string) => ({ authorization: `Bearer ${key}` });
    try {
      const denied = await app.inject({
        method: "GET",
        url: "/v1/mcp/oauth-apps",
        headers: headers("user-key"),
      });
      expect(denied.statusCode).toBe(403);

      const listed = await app.inject({
        method: "GET",
        url: "/v1/mcp/oauth-apps",
        headers: headers("manager-key"),
      });
      expect(listed.statusCode).toBe(200);
      const apps = listed.json().apps as Array<Record<string, unknown>>;
      expect(apps.map((entry) => entry.family).sort()).toEqual([
        "asana",
        "box",
        "github",
        "google",
        "meta",
        "paypal",
        "slack",
      ]);
      expect(apps.find((entry) => entry.family === "google")).toMatchObject({
        source: "deployment",
        configured: true,
        clientId: "deploy-id",
      });
      expect(JSON.stringify(listed.json())).not.toContain("deploy-secret");

      const created = await app.inject({
        method: "PUT",
        url: "/v1/mcp/oauth-apps/google",
        headers: headers("manager-key"),
        payload: { clientId: "api-id", clientSecret: "api-secret" },
      });
      expect(created.statusCode).toBe(200);
      expect(created.json()).toMatchObject({
        clientIdChanged: true,
        secretChanged: true,
        app: { source: "workspace", clientId: "api-id" },
      });
      expect(JSON.stringify(created.json())).not.toContain("api-secret");

      const aliasUpdate = await app.inject({
        method: "PUT",
        url: "/v1/mcp/oauth-apps/google-calendar",
        headers: headers("manager-key"),
        payload: { clientId: "api-id", clientSecret: "api-secret-2" },
      });
      expect(aliasUpdate.statusCode).toBe(200);
      expect(aliasUpdate.json()).toMatchObject({
        clientIdChanged: false,
        secretChanged: true,
        app: { family: "google", source: "workspace" },
      });

      const missingSecret = await app.inject({
        method: "PUT",
        url: "/v1/mcp/oauth-apps/google",
        headers: headers("manager-key"),
        payload: { clientId: "api-id-2" },
      });
      expect(missingSecret.statusCode).toBe(400);
      expect(missingSecret.json().error.code).toBe("MCP_INVALID_OAUTH_APP");

      const memberCatalogue = await app.inject({
        method: "GET",
        url: "/v1/mcp/catalogue",
        headers: headers("user-key"),
      });
      expect(memberCatalogue.statusCode).toBe(200);
      const googleEntry = (memberCatalogue.json().entries as Array<Record<string, any>>).find(
        (entry) => entry.id === "google-calendar",
      );
      expect(googleEntry?.oauthApp).toMatchObject({
        family: "google",
        configured: true,
        source: "workspace",
      });
      expect(googleEntry?.oauthApp?.clientId).toBeUndefined();
      expect(JSON.stringify(memberCatalogue.json())).not.toContain("api-id");
      expect(JSON.stringify(memberCatalogue.json())).not.toContain("api-secret");
      const linearEntry = (memberCatalogue.json().entries as Array<Record<string, any>>).find(
        (entry) => entry.id === "linear",
      );
      expect(linearEntry?.oauthApp).toBeUndefined();

      const otherTenant = await app.inject({
        method: "GET",
        url: "/v1/mcp/oauth-apps",
        headers: headers("tenant-b-key"),
      });
      expect(otherTenant.statusCode).toBe(200);
      expect(
        (otherTenant.json().apps as Array<Record<string, unknown>>).find(
          (entry) => entry.family === "google",
        ),
      ).toMatchObject({ workspaceConfigured: false, source: "deployment" });

      const legacyCreate = await app.inject({
        method: "POST",
        url: "/v1/mcp/connections",
        headers: headers("user-key"),
        payload: {
          name: "Legacy OAuth",
          serverUrl: mcpUrl,
          authType: "oauth",
          clientId: "old-id",
          clientSecret: "old-secret",
        },
      });
      expect(legacyCreate.statusCode).toBe(400);
      expect(legacyCreate.json().error.code).toBe("MCP_LEGACY_OAUTH_CLIENT_FIELDS");

      const legacyPatch = await app.inject({
        method: "PATCH",
        url: "/v1/mcp/connections/any/oauth/client",
        headers: headers("manager-key"),
        payload: { clientId: "old-id", clientSecret: "old-secret" },
      });
      expect(legacyPatch.statusCode).toBe(404);

      const removed = await app.inject({
        method: "DELETE",
        url: "/v1/mcp/oauth-apps/google",
        headers: headers("manager-key"),
      });
      expect(removed.statusCode).toBe(200);
      expect(removed.json()).toMatchObject({
        deleted: true,
        app: { source: "deployment", workspaceConfigured: false },
      });

      const audits = await db.query<{ action: string; metadata: Record<string, unknown> }>(
        `select action, metadata from audit_log
         where tenant_id = 'tenant-a' and action like 'mcp.oauth_app.%'
         order by created_at asc`,
      );
      expect(audits.map((entry) => entry.action)).toEqual([
        "mcp.oauth_app.update",
        "mcp.oauth_app.update",
        "mcp.oauth_app.delete",
      ]);
      expect(JSON.stringify(audits)).not.toContain("api-secret");
      expect(audits[0]?.metadata).toMatchObject({
        provider: "google",
        clientIdChanged: true,
        secretChanged: true,
      });
    } finally {
      await app.close();
    }
  });
});

describe("official OAuth families and cleanup", () => {
  it("validates that pre-registered catalogue entries map to official families", () => {
    expect(validateCatalogue(MCP_CATALOGUE)).toEqual([]);
    const unmapped = {
      ...MCP_CATALOGUE.find((entry) => entry.id === "linear")!,
      id: "unmapped-pre-registered",
      auth: "oauth" as const,
      registration: "pre_registered" as const,
      setupNote: "Manual setup",
    };
    expect(validateCatalogue([...MCP_CATALOGUE, unmapped])).toContain(
      "unmapped-pre-registered: pre-registered OAuth entries must map to an official OAuth app family",
    );
  });

  it("classifies and scrubs legacy credentials while preserving proven SDK registrations and tokens", async () => {
    const config = testConfig({
      publicBaseUrl: "https://mcp.example.com",
      oauthApps: { google: { clientId: "legacy-google-id", clientSecret: "deployment-secret" } },
    });
    const metadataUrl = "https://mcp.example.com/oauth/client-metadata.json";
    const seedConnection = async (input: {
      id: string;
      catalogueId: string | null;
      serverUrl?: string;
      credentials: Record<string, unknown>;
      authConfig: Record<string, unknown>;
      status?: string;
    }) => {
      await db.query(
        `insert into mcp_connections(
           id, tenant_id, catalogue_id, name, server_url, transport, auth_type,
           auth_config, encrypted_credentials, status
         ) values ($1, 'tenant-a', $2, $3, $4, 'streamable_http', 'oauth', $5::jsonb, $6, $7)`,
        [
          input.id,
          input.catalogueId,
          `cleanup-${input.id}`,
          input.serverUrl ?? mcpUrl,
          JSON.stringify(input.authConfig),
          encryptMcpCredentials(secretsKeyFor(config), input.credentials as any),
          input.status ?? "connected",
        ],
      );
    };
    await seedConnection({
      id: "google-match",
      catalogueId: "google-calendar",
      credentials: {
        client: { client_id: "legacy-google-id", client_secret: "old-google-secret" },
        tokens: {
          access_token: "google-access",
          refresh_token: "google-refresh",
          expires_at: Date.now() + 3_600_000,
        },
      },
      authConfig: { registration: "pre_registered", clientId: "legacy-google-id" },
    });
    await seedConnection({
      id: "slack-mismatch",
      catalogueId: "slack",
      credentials: {
        client: { client_id: "old-slack-id", client_secret: "old-slack-secret" },
        tokens: { access_token: "slack-access", refresh_token: "slack-refresh" },
      },
      authConfig: { registration: "pre_registered", clientId: "old-slack-id" },
    });
    await seedConnection({
      id: "linear-dcr",
      catalogueId: "linear",
      credentials: {
        client: {
          client_id: "dcr-client",
          client_id_issued_at: 123,
          redirect_uris: ["https://mcp.example.com/v1/mcp/oauth/callback"],
          grant_types: ["authorization_code", "refresh_token"],
          token_endpoint_auth_method: "none",
        },
        tokens: { access_token: "linear-access", refresh_token: "linear-refresh" },
      },
      authConfig: {
        registration: "auto",
        discovery: {
          authorizationServerMetadata: { registration_endpoint: "https://auth.example/register" },
        },
      },
    });
    await seedConnection({
      id: "linear-manual",
      catalogueId: "linear",
      credentials: {
        client: { client_id: "manual-auto", client_secret: "manual-auto-secret" },
        tokens: { access_token: "auto-access", refresh_token: "auto-refresh" },
      },
      authConfig: { registration: "auto", clientId: "manual-auto" },
    });
    await seedConnection({
      id: "custom-cimd",
      catalogueId: null,
      serverUrl: "https://custom.example/mcp",
      credentials: {
        client: { client_id: metadataUrl, issuer: "https://auth.example" },
        tokens: { access_token: "cimd-access", refresh_token: "cimd-refresh" },
      },
      authConfig: {},
    });
    await seedConnection({
      id: "custom-ambiguous",
      catalogueId: null,
      serverUrl: "https://custom-ambiguous.example/mcp",
      credentials: {
        client: { client_id: "weird-client", client_secret: "weird-secret" },
        tokens: { access_token: "weird-access", refresh_token: "weird-refresh" },
      },
      authConfig: { clientSource: "unexpected-source" },
    });

    const dryRun = await scrubLegacyMcpOAuthClients(db, config, { dryRun: true });
    expect(dryRun).toMatchObject({
      dryRun: true,
      connectionsScanned: 6,
      sdkRegistrationsPreserved: 2,
      manualLegacyScrubbed: 3,
      ambiguousScrubbed: 1,
      needsAuthMarked: 3,
      tokensPreserved: 6,
    });
    expect(JSON.stringify(dryRun)).not.toContain("old-google-secret");
    expect((await readConnectionRow("google-match", config)).credentials.client).toBeTruthy();

    const executed = await scrubLegacyMcpOAuthClients(db, config, { dryRun: false });
    expect(executed).toMatchObject({
      dryRun: false,
      connectionsScanned: 6,
      sdkRegistrationsPreserved: 2,
      manualLegacyScrubbed: 3,
      ambiguousScrubbed: 1,
      needsAuthMarked: 3,
      tokensPreserved: 6,
    });

    const googleMatch = await readConnectionRow("google-match", config);
    expect(googleMatch.credentials.client).toBeUndefined();
    expect(googleMatch.row?.auth_config.clientId).toBeUndefined();
    expect(googleMatch.credentials.tokens).toMatchObject({
      access_token: "google-access",
      refresh_token: "google-refresh",
      oauth_client_id: "legacy-google-id",
    });
    expect(googleMatch.row?.status).toBe("connected");

    const slackMismatch = await readConnectionRow("slack-mismatch", config);
    expect(slackMismatch.credentials.client).toBeUndefined();
    expect(slackMismatch.credentials.tokens).toMatchObject({
      access_token: "slack-access",
      refresh_token: "slack-refresh",
      oauth_client_id: "old-slack-id",
    });
    expect(slackMismatch.row?.status).toBe("needs_auth");
    expect(slackMismatch.row?.last_error).toContain("legacy OAuth client was removed");

    const linearDcr = await readConnectionRow("linear-dcr", config);
    expect(linearDcr.credentials.client).toMatchObject({ client_id: "dcr-client" });
    expect(linearDcr.row?.auth_config.clientSource).toBe("sdk_dcr");
    expect(linearDcr.row?.auth_config.clientId).toBeUndefined();
    expect(linearDcr.credentials.tokens).toMatchObject({
      access_token: "linear-access",
      refresh_token: "linear-refresh",
      oauth_client_id: "dcr-client",
    });
    expect(linearDcr.row?.status).toBe("connected");

    const linearManual = await readConnectionRow("linear-manual", config);
    expect(linearManual.credentials.client).toBeUndefined();
    expect(linearManual.credentials.tokens).toMatchObject({
      access_token: "auto-access",
      refresh_token: "auto-refresh",
      oauth_client_id: "manual-auto",
    });
    expect(linearManual.row?.status).toBe("needs_auth");

    const customCimd = await readConnectionRow("custom-cimd", config);
    expect(customCimd.credentials.client).toMatchObject({ client_id: metadataUrl });
    expect(customCimd.row?.auth_config.clientSource).toBe("sdk_cimd");
    expect(customCimd.credentials.tokens).toMatchObject({
      access_token: "cimd-access",
      refresh_token: "cimd-refresh",
      oauth_client_id: metadataUrl,
    });
    expect(customCimd.row?.status).toBe("connected");

    const customAmbiguous = await readConnectionRow("custom-ambiguous", config);
    expect(customAmbiguous.credentials.client).toBeUndefined();
    expect(customAmbiguous.credentials.tokens).toMatchObject({
      access_token: "weird-access",
      refresh_token: "weird-refresh",
      oauth_client_id: "weird-client",
    });
    expect(customAmbiguous.row?.status).toBe("needs_auth");

    const second = await scrubLegacyMcpOAuthClients(db, config, { dryRun: false });
    expect(second).toMatchObject({
      connectionsScanned: 6,
      sdkRegistrationsPreserved: 2,
      manualLegacyScrubbed: 0,
      ambiguousScrubbed: 0,
      needsAuthMarked: 0,
      unchanged: 4,
    });
    expect((await db.query(`select count(*)::int as count from mcp_connections`))[0]?.count).toBe(6);
  });

  it("supports Meta deployment defaults, workspace override config ID, and webhook secret rotation", async () => {
    await seedIdentity(db, {
      tenantId: "tenant-a",
      principalId: "manager-meta",
      apiKey: "meta-manager-key",
      role: "admin",
    });
    const app = buildApp({
      db,
      config: testConfig({
        oauthApps: {
          meta: {
            clientId: "meta-deploy-id",
            clientSecret: "meta-deploy-secret",
            embeddedSignupConfigId: "cfg-deploy",
            webhookVerifyToken: "verify-deploy",
          } as unknown as { clientId: string; clientSecret: string },
        },
      }),
      modelFactory: () => createScriptedModelAdapter([]),
    });
    await app.ready();
    const headers = { authorization: "Bearer meta-manager-key" };
    try {
      const listed = await app.inject({ method: "GET", url: "/v1/mcp/oauth-apps", headers });
      expect(listed.statusCode).toBe(200);
      const meta = (listed.json().apps as Array<Record<string, unknown>>).find(
        (entry) => entry.family === "meta",
      );
      expect(meta).toMatchObject({
        family: "meta",
        category: "channels",
        source: "deployment",
        configured: true,
        clientId: "meta-deploy-id",
        supportsEmbeddedSignup: true,
        supportsWebhook: true,
        embeddedSignupConfigId: "cfg-deploy",
        webhookSecretConfigured: true,
        webhookUrl: "http://localhost:3100/v1/webhooks/meta",
        workspaceWebhookUrl: "http://localhost:3100/v1/webhooks/meta/workspaces/tenant-a",
      });
      expect(JSON.stringify(listed.json())).not.toContain("meta-deploy-secret");
      expect(JSON.stringify(listed.json())).not.toContain("verify-deploy");

      const created = await app.inject({
        method: "PUT",
        url: "/v1/mcp/oauth-apps/meta",
        headers,
        payload: {
          clientId: "meta-ws-id",
          clientSecret: "meta-ws-secret",
          embeddedSignupConfigId: "cfg-ws",
        },
      });
      expect(created.statusCode).toBe(200);
      const createdJson = created.json() as {
        webhookVerifyToken: string;
        app: Record<string, unknown>;
      };
      expect(createdJson.webhookVerifyToken).toBeTruthy();
      expect(createdJson.app).toMatchObject({
        source: "workspace",
        clientId: "meta-ws-id",
        embeddedSignupConfigId: "cfg-ws",
        webhookSecretConfigured: true,
        webhookUrl: "http://localhost:3100/v1/webhooks/meta/workspaces/tenant-a",
      });
      expect(JSON.stringify(createdJson.app)).not.toContain("meta-ws-secret");
      expect(JSON.stringify(createdJson.app)).not.toContain(createdJson.webhookVerifyToken);

      // Updating embeddedSignupConfigId without changing clientId does not require clientSecret.
      const patched = await app.inject({
        method: "PUT",
        url: "/v1/mcp/oauth-apps/meta",
        headers,
        payload: { clientId: "meta-ws-id", embeddedSignupConfigId: "cfg-ws-2" },
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json().app).toMatchObject({ embeddedSignupConfigId: "cfg-ws-2" });

      const rotated = await app.inject({
        method: "POST",
        url: "/v1/mcp/oauth-apps/meta/rotate-webhook-secret",
        headers,
      });
      expect(rotated.statusCode).toBe(200);
      expect(rotated.json().webhookVerifyToken).toBeTruthy();
      expect(rotated.json().webhookVerifyToken).not.toBe(createdJson.webhookVerifyToken);

      // Non-meta families reject Meta-only fields.
      const rejected = await app.inject({
        method: "PUT",
        url: "/v1/mcp/oauth-apps/google",
        headers,
        payload: {
          clientId: "g-id",
          clientSecret: "g-secret",
          embeddedSignupConfigId: "cfg-nope",
        },
      });
      expect(rejected.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
