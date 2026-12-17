import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import { resolveStoredSecret, SecretResolverError } from "../packages/core/src/secrets.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for Plan 7 enterprise API tests");

let db: Database;
let app: FastifyInstance;
let idpServer: ReturnType<typeof createServer>;
let idpBaseUrl = "";
let idpMode: "ok" | "outage" = "ok";
let idpGroups: string[] = ["platform-admins"];
let secretServer: ReturnType<typeof createServer>;
let secretBaseUrl = "";
let secretMode: "ok" | "error" | "expired" = "ok";

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function configFor(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { apiKey: "", model: "deterministic", mode: "deterministic" },
    workerId: "plan7-enterprise-api-worker",
    rateLimitPerMinute: 20_000,
    registrationMode: "invite",
    secretsKey: "plan7-enterprise-api-secrets-key-32chars",
    ...overrides,
  };
}

async function startApp(overrides: Partial<ServerConfig> = {}) {
  if (app) await app.close();
  app = buildApp({
    db,
    config: configFor(overrides),
    modelFactory: createDeterministicModelFactory(),
  });
  await app.ready();
}

async function request(
  method: string,
  url: string,
  payload?: unknown,
  options: { key?: string | null; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.key !== null) headers.authorization = `Bearer ${options.key ?? "test-key"}`;
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers,
  });
  const contentType = String(response.headers["content-type"] ?? "");
  const body = contentType.includes("json") && response.body
    ? (JSON.parse(response.body) as Record<string, any>)
    : null;
  return { status: response.statusCode, body, raw: response.body };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);

  idpServer = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/token" && request.method === "POST") {
      if (idpMode === "outage") {
        send(response, 503, { error: "unavailable" });
        return;
      }
      const form = new URLSearchParams(await readBody(request));
      if (form.get("client_id") !== "client-1" || form.get("client_secret") !== "idp-client-secret") {
        send(response, 401, { error: "invalid_client" });
        return;
      }
      const code = form.get("code");
      if (code === "good-code") {
        send(response, 200, { access_token: "token-good", token_type: "Bearer" });
        return;
      }
      if (code === "unmapped-code") {
        send(response, 200, { access_token: "token-unmapped", token_type: "Bearer" });
        return;
      }
      send(response, 400, { error: "invalid_grant" });
      return;
    }
    if (url.pathname === "/userinfo" && request.method === "GET") {
      if (idpMode === "outage") {
        send(response, 503, { error: "unavailable" });
        return;
      }
      const authorization = String(request.headers.authorization ?? "");
      if (authorization === "Bearer token-good") {
        send(response, 200, {
          sub: "subject-1",
          email: "federated@example.test",
          name: "Federated User",
          groups: idpGroups,
        });
        return;
      }
      if (authorization === "Bearer token-unmapped") {
        send(response, 200, {
          sub: "subject-unmapped",
          email: "unmapped@example.test",
          name: "Unmapped User",
          groups: [],
        });
        return;
      }
      send(response, 401, { error: "invalid_token" });
      return;
    }
    send(response, 404, { error: "not found" });
  });

  secretServer = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method !== "GET") {
      send(response, 405, { error: "method not allowed" });
      return;
    }
    if (secretMode === "error") {
      send(response, 503, { error: "resolver outage" });
      return;
    }
    if (url.pathname === "/demo" || url.pathname === "/v2/demo") {
      const v2 = url.pathname.startsWith("/v2/");
      send(response, 200, {
        value: v2 ? "resolver-secret-v2" : "resolver-secret-v1",
        ...(secretMode === "expired" ? { expiresAt: "2020-01-01T00:00:00.000Z" } : {}),
      });
      return;
    }
    send(response, 404, { error: "not found" });
  });

  await Promise.all([
    new Promise<void>((resolve) => idpServer.listen(0, "127.0.0.1", () => resolve())),
    new Promise<void>((resolve) => secretServer.listen(0, "127.0.0.1", () => resolve())),
  ]);
  const idpAddress = idpServer.address() as { port: number };
  const secretAddress = secretServer.address() as { port: number };
  idpBaseUrl = `http://127.0.0.1:${idpAddress.port}`;
  secretBaseUrl = `http://127.0.0.1:${secretAddress.port}`;
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  idpMode = "ok";
  idpGroups = ["platform-admins"];
  secretMode = "ok";
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Enterprise Alpha",
    principalId: "principal-a",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Enterprise Beta",
    principalId: "principal-b",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key-b",
  });
  await startApp();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
  await Promise.all([
    new Promise<void>((resolve) => idpServer.close(() => resolve())),
    new Promise<void>((resolve) => secretServer.close(() => resolve())),
  ]);
});

async function createProvider() {
  const response = await request("POST", "/v1/enterprise/identity-providers", {
    name: "Enterprise OIDC",
    issuer: idpBaseUrl,
    authorizationEndpoint: `${idpBaseUrl}/authorize`,
    tokenEndpoint: `${idpBaseUrl}/token`,
    userinfoEndpoint: `${idpBaseUrl}/userinfo`,
    jwksUri: `${idpBaseUrl}/jwks`,
    clientId: "client-1",
    clientSecret: "idp-client-secret",
    scopes: ["openid", "profile", "email"],
    groupClaim: "groups",
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body!.provider as Record<string, any>;
}

async function addMapping(providerId: string, input: Record<string, unknown>) {
  const response = await request(
    "POST",
    `/v1/enterprise/identity-providers/${providerId}/group-mappings`,
    input,
  );
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body!.mapping;
}

describe("Plan 7 enterprise identity and secret resolver API (AGT-53)", () => {
  it("keeps the Community baseline independently runnable with both optional adapters disabled", async () => {
    const capabilities = await request("GET", "/v1/capabilities");
    expect(capabilities.status).toBe(200);
    expect(capabilities.body!.enterprise).toEqual({
      identityFederation: false,
      secretResolvers: false,
    });

    const me = await request("GET", "/v1/auth/me");
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ tenantId: "tenant-a", principalId: "principal-a", role: "admin" });

    const provider = await request("POST", "/v1/enterprise/identity-providers", {
      name: "Disabled provider",
      tokenEndpoint: `${idpBaseUrl}/token`,
      userinfoEndpoint: `${idpBaseUrl}/userinfo`,
      clientId: "client-1",
    });
    expect(provider.status).toBe(403);
    expect(provider.body!.error.code).toBe("ENTERPRISE_IDENTITY_DISABLED");

    const resolver = await request("POST", "/v1/secret-resolvers", {
      name: "Disabled resolver",
      provider: "http",
      baseUrl: secretBaseUrl,
    });
    expect(resolver.status).toBe(403);
    expect(resolver.body!.error.code).toBe("ENTERPRISE_SECRET_RESOLVERS_DISABLED");

    // Legacy env/file/vault secret references remain available without enterprise adapters.
    const legacy = await request("POST", "/v1/secret-refs", {
      name: "legacy-env-ref",
      provider: "env",
      reference: "PLAN7_LEGACY_ENV_TOKEN",
    });
    expect(legacy.status).toBe(200);
    expect(legacy.body).toMatchObject({
      name: "legacy-env-ref",
      provider: "env",
      reference: "PLAN7_LEGACY_ENV_TOKEN",
      resolverId: null,
    });
    const listed = await request("GET", "/v1/secret-refs");
    expect(listed.status).toBe(200);
    expect(listed.body!.secretRefs.map((entry: any) => entry.name)).toContain("legacy-env-ref");
  });

  it("federates explicit group mappings, removes roles without redeployment, and fails closed on outage", async () => {
    await startApp({
      enterprise: { identityEnabled: true, secretResolversEnabled: true },
    });
    const capabilities = await request("GET", "/v1/capabilities");
    expect(capabilities.body!.enterprise).toEqual({
      identityFederation: true,
      secretResolvers: true,
    });

    const provider = await createProvider();
    expect(provider).toMatchObject({
      name: "Enterprise OIDC",
      protocol: "oidc",
      clientId: "client-1",
      hasClientSecret: true,
      status: "active",
      revision: 1,
    });
    expect(JSON.stringify(provider)).not.toContain("idp-client-secret");
    expect(provider.clientSecret).toBeUndefined();

    const tenantBProviders = await request("GET", "/v1/enterprise/identity-providers", undefined, {
      key: "test-key-b",
    });
    expect(tenantBProviders.status).toBe(200);
    expect(tenantBProviders.body!.providers).toEqual([]);
    const tenantBGet = await request(
      "GET",
      `/v1/enterprise/identity-providers/${provider.id}`,
      undefined,
      { key: "test-key-b" },
    );
    expect(tenantBGet.status).toBe(404);

    const updated = await request("PATCH", `/v1/enterprise/identity-providers/${provider.id}`, {
      expectedRevision: 1,
      patch: { name: "Enterprise OIDC v2" },
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body!.provider).toMatchObject({ name: "Enterprise OIDC v2", revision: 2 });
    const revisions = await request(
      "GET",
      `/v1/enterprise/identity-providers/${provider.id}/revisions`,
    );
    expect(revisions.status).toBe(200);
    expect(revisions.body!.revisions).toHaveLength(2);
    const rolledBack = await request(
      "POST",
      `/v1/enterprise/identity-providers/${provider.id}/rollback`,
      { revision: 1 },
    );
    expect(rolledBack.status, JSON.stringify(rolledBack.body)).toBe(200);
    expect(rolledBack.body!.provider).toMatchObject({
      name: "Enterprise OIDC",
      hasClientSecret: true,
      revision: 3,
    });

    const adminMapping = await addMapping(provider.id, {
      groupValue: "platform-admins",
      role: "admin",
      grants: ["agents:read", "agents:write", "projects:read"],
    });
    const supportMapping = await addMapping(provider.id, {
      groupValue: "support",
      role: "user",
      grants: ["agents:read"],
    });
    expect(adminMapping).toMatchObject({ groupValue: "platform-admins", role: "admin", enabled: true });
    expect(supportMapping).toMatchObject({ groupValue: "support", role: "user", enabled: true });
    const mappings = await request(
      "GET",
      `/v1/enterprise/identity-providers/${provider.id}/group-mappings`,
    );
    expect(mappings.body!.mappings).toHaveLength(2);

    // Federated exchange works without any principal API key and maps explicit groups only.
    const login = await request(
      "POST",
      `/v1/enterprise/identity-providers/${provider.id}/exchange`,
      { code: "good-code", redirectUri: "http://localhost:3100/ui/callback" },
      { key: null },
    );
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    expect(login.body!.token.startsWith("fed_")).toBe(true);
    expect(login.body).toMatchObject({
      subject: "subject-1",
      groups: ["platform-admins"],
      role: "admin",
      principal: { tenantId: "tenant-a", role: "admin" },
    });
    expect(login.body!.grants).toEqual(["agents:read", "agents:write", "projects:read"]);
    const fedToken = login.body!.token as string;

    const me = await request("GET", "/v1/auth/me", undefined, { key: fedToken });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ role: "admin", grants: ["agents:read", "agents:write", "projects:read"] });

    const unmapped = await request(
      "POST",
      `/v1/enterprise/identity-providers/${provider.id}/exchange`,
      { code: "unmapped-code" },
      { key: null },
    );
    expect(unmapped.status).toBe(403);
    expect(unmapped.body!.error.code).toBe("IDENTITY_NOT_MAPPED");

    // Removing the admin group takes effect on the next request without redeploying anything.
    const narrowed = await request(
      "POST",
      `/v1/enterprise/identity-providers/${provider.id}/reconcile`,
      { subject: "subject-1", groups: ["support"] },
    );
    expect(narrowed.status, JSON.stringify(narrowed.body)).toBe(200);
    expect(narrowed.body).toMatchObject({
      mapped: true,
      role: "user",
      grants: ["agents:read"],
      matchedGroups: ["support"],
    });
    const meNarrowed = await request("GET", "/v1/auth/me", undefined, { key: fedToken });
    expect(meNarrowed.status).toBe(200);
    expect(meNarrowed.body).toMatchObject({ role: "user", grants: ["agents:read"] });

    const removed = await request(
      "POST",
      `/v1/enterprise/identity-providers/${provider.id}/reconcile`,
      { subject: "subject-1", groups: [] },
    );
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({ mapped: false, grants: [] });
    const revokedToken = await request("GET", "/v1/auth/me", undefined, { key: fedToken });
    expect(revokedToken.status).toBe(401);

    // Re-login with a mapped group, then verify provider disable and outage fail closed.
    idpGroups = ["platform-admins"];
    const secondLogin = await request(
      "POST",
      `/v1/enterprise/identity-providers/${provider.id}/exchange`,
      { code: "good-code" },
      { key: null },
      );
    expect(secondLogin.status, JSON.stringify(secondLogin.body)).toBe(200);
    const secondToken = secondLogin.body!.token as string;

    idpMode = "outage";
    const outage = await request(
      "POST",
      `/v1/enterprise/identity-providers/${provider.id}/exchange`,
      { code: "good-code" },
      { key: null },
    );
    expect(outage.status).toBe(503);
    expect(outage.body!.error.code).toBe("IDENTITY_PROVIDER_UNAVAILABLE");
    idpMode = "ok";

    const disabled = await request(
      "POST",
      `/v1/enterprise/identity-providers/${provider.id}/status`,
      { status: "disabled" },
    );
    expect(disabled.status).toBe(200);
    expect(disabled.body!.provider.status).toBe("disabled");
    const disabledToken = await request("GET", "/v1/auth/me", undefined, { key: secondToken });
    expect(disabledToken.status).toBe(401);
    const disabledExchange = await request(
      "POST",
      `/v1/enterprise/identity-providers/${provider.id}/exchange`,
      { code: "good-code" },
      { key: null },
    );
    expect(disabledExchange.status).toBe(403);
    expect(disabledExchange.body!.error.code).toBe("ENTERPRISE_PROVIDER_DISABLED");
    // Local accounts remain usable; no fallback local account is created for federated subjects.
    const localMe = await request("GET", "/v1/auth/me");
    expect(localMe.status).toBe(200);

    const deletedMapping = await request(
      "DELETE",
      `/v1/enterprise/group-mappings/${supportMapping.id}`,
    );
    expect(deletedMapping.status).toBe(200);
    expect(deletedMapping.body).toMatchObject({ deleted: true, providerId: provider.id });
  });

  it("manages external secret resolvers, rotates and rolls back without caching or leaking values", async () => {
    await startApp({
      enterprise: { identityEnabled: true, secretResolversEnabled: true },
    });

    const created = await request("POST", "/v1/secret-resolvers", {
      name: "Customer HTTP vault",
      provider: "http",
      baseUrl: secretBaseUrl,
      config: { testReference: "demo" },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const resolver = created.body!.resolver;
    expect(resolver).toMatchObject({
      name: "Customer HTTP vault",
      provider: "http",
      baseUrl: secretBaseUrl,
      status: "active",
      revision: 1,
    });
    expect(JSON.stringify(created.body)).not.toContain("resolver-secret");

    const tested = await request("POST", `/v1/secret-resolvers/${resolver.id}/test`, {});
    expect(tested.status, JSON.stringify(tested.body)).toBe(200);
    expect(tested.body).toMatchObject({ ok: true, status: "active" });
    expect(typeof tested.body!.latencyMs).toBe("number");
    expect(JSON.stringify(tested.body)).not.toContain("resolver-secret-v1");

    const secretRef = await request("POST", "/v1/secret-refs", {
      name: "external-demo-secret",
      provider: "http",
      reference: "demo",
      resolverId: resolver.id,
    });
    expect(secretRef.status, JSON.stringify(secretRef.body)).toBe(200);
    expect(secretRef.body).toMatchObject({
      provider: "http",
      reference: "demo",
      resolverId: resolver.id,
    });
    const listedRefs = await request("GET", "/v1/secret-refs");
    expect(
      listedRefs.body!.secretRefs.find((entry: any) => entry.id === secretRef.body.id),
    ).toMatchObject({ resolverId: resolver.id });
    expect(JSON.stringify(listedRefs.body)).not.toContain("resolver-secret");

    await expect(resolveStoredSecret(db, "tenant-a", secretRef.body.id)).resolves.toBe("resolver-secret-v1");

    const rotated = await request("POST", `/v1/secret-resolvers/${resolver.id}/rotate`, {
      expectedRevision: 1,
      patch: { baseUrl: `${secretBaseUrl}/v2` },
    });
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
    expect(rotated.body!.resolver).toMatchObject({
      baseUrl: `${secretBaseUrl}/v2`,
      revision: 2,
    });
    await expect(resolveStoredSecret(db, "tenant-a", secretRef.body.id)).resolves.toBe("resolver-secret-v2");

    const revisions = await request("GET", `/v1/secret-resolvers/${resolver.id}/revisions`);
    expect(revisions.status).toBe(200);
    expect(revisions.body!.revisions.map((entry: any) => entry.revision)).toEqual([1, 2]);
    const rolledBack = await request("POST", `/v1/secret-resolvers/${resolver.id}/rollback`, {
      revision: 1,
      expectedRevision: 2,
    });
    expect(rolledBack.status, JSON.stringify(rolledBack.body)).toBe(200);
    expect(rolledBack.body!.resolver).toMatchObject({
      baseUrl: secretBaseUrl,
      revision: 3,
    });
    await expect(resolveStoredSecret(db, "tenant-a", secretRef.body.id)).resolves.toBe("resolver-secret-v1");

    // Resolver outage and expiry fail closed with no fallback to legacy providers.
    secretMode = "error";
    const outageTest = await request("POST", `/v1/secret-resolvers/${resolver.id}/test`, {});
    expect(outageTest.status).toBe(200);
    expect(outageTest.body).toMatchObject({ ok: false, status: "unavailable" });
    await expect(resolveStoredSecret(db, "tenant-a", secretRef.body.id)).rejects.toMatchObject({
      code: "SECRET_RESOLVER_UNAVAILABLE",
    });
    secretMode = "ok";
    const reactivated = await request("POST", `/v1/secret-resolvers/${resolver.id}/status`, {
      status: "active",
    });
    expect(reactivated.status).toBe(200);
    secretMode = "expired";
    await expect(resolveStoredSecret(db, "tenant-a", secretRef.body.id)).rejects.toBeInstanceOf(
      SecretResolverError,
    );
    await expect(resolveStoredSecret(db, "tenant-a", secretRef.body.id)).rejects.toMatchObject({
      code: "SECRET_EXPIRED",
    });
    const expiredTest = await request("POST", `/v1/secret-resolvers/${resolver.id}/test`, {});
    expect(expiredTest.body).toMatchObject({ ok: false, status: "needs_test" });

    secretMode = "ok";
    const disabled = await request("POST", `/v1/secret-resolvers/${resolver.id}/status`, {
      status: "disabled",
    });
    expect(disabled.status).toBe(200);
    expect(disabled.body!.resolver.status).toBe("disabled");
    await expect(resolveStoredSecret(db, "tenant-a", secretRef.body.id)).rejects.toMatchObject({
      code: "SECRET_RESOLVER_DISABLED",
    });
    const revoked = await request("POST", `/v1/secret-resolvers/${resolver.id}/status`, {
      status: "revoked",
    });
    expect(revoked.status).toBe(200);
    const reactivate = await request("POST", `/v1/secret-resolvers/${resolver.id}/status`, {
      status: "active",
    });
    expect(reactivate.status).toBe(409);
    expect(reactivate.body!.error.code).toBe("SECRET_RESOLVER_REVOKED");

    const tenantBResolvers = await request("GET", "/v1/secret-resolvers", undefined, {
      key: "test-key-b",
    });
    expect(tenantBResolvers.status).toBe(200);
    expect(tenantBResolvers.body!.resolvers).toEqual([]);
  });
});
