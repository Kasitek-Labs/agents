import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import {
  createSecretResolver,
  getSecretResolver,
  listSecretResolverRevisions,
  listSecretResolvers,
  resolveStoredSecret,
  rollbackSecretResolver,
  rotateSecretResolver,
  setSecretResolverStatus,
  testSecretResolver,
  updateSecretResolver,
} from "../packages/core/src/secrets.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for plan7 secret resolver tests");

const SHARED_TOKEN = "resolver-shared-token";

let db: Database;
let mockServer: ReturnType<typeof createServer>;
let mockBaseUrl = "";

const secretState = {
  httpAuthToken: SHARED_TOKEN,
  vaultAuthToken: SHARED_TOKEN,
  httpCounter: 0,
  lastHttpAuth: "",
  lastVaultPath: "",
  lastVaultToken: "",
};

function resetSecretState(): void {
  secretState.httpAuthToken = SHARED_TOKEN;
  secretState.vaultAuthToken = SHARED_TOKEN;
  secretState.httpCounter = 0;
  secretState.lastHttpAuth = "";
  secretState.lastVaultPath = "";
  secretState.lastVaultToken = "";
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function mockJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startMockSecretServer(): Promise<void> {
  mockServer = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    await readBody(request).catch(() => "");
    try {
      if (url.pathname.startsWith("/secret-http/")) {
        const name = decodeURIComponent(url.pathname.slice("/secret-http/".length));
        const auth = request.headers.authorization ?? "";
        secretState.lastHttpAuth = auth;
        if (auth !== `Bearer ${secretState.httpAuthToken}`) {
          mockJson(response, { error: "unauthorized" }, 401);
          return;
        }
        if (name === "outage") {
          mockJson(response, { error: "unavailable" }, 503);
          return;
        }
        if (name === "slow") {
          await delay(250);
        }
        if (name === "expired") {
          mockJson(response, { value: "expired-secret-value", expiresAt: "2000-01-01T00:00:00.000Z" });
          return;
        }
        if (name === "weird-expiry") {
          mockJson(response, { value: "weird-expiry-value", expiresAt: "not-a-date" });
          return;
        }
        if (name === "novalue") {
          mockJson(response, { ok: true });
          return;
        }
        if (name === "counter") {
          secretState.httpCounter += 1;
          mockJson(response, { value: `counter-${secretState.httpCounter}` });
          return;
        }
        mockJson(response, {
          value: `http-value-${name}`,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        });
        return;
      }
      if (url.pathname.startsWith("/v1/")) {
        const vaultToken = request.headers["x-vault-token"];
        secretState.lastVaultPath = url.pathname;
        secretState.lastVaultToken = typeof vaultToken === "string" ? vaultToken : "";
        if (vaultToken !== secretState.vaultAuthToken) {
          mockJson(response, { errors: ["permission denied"] }, 403);
          return;
        }
        const kv2Prefix = "/v1/secret/data/";
        if (url.pathname.startsWith(kv2Prefix)) {
          const reference = url.pathname.slice(kv2Prefix.length);
          if (reference === "apps/outage") {
            mockJson(response, { errors: ["unavailable"] }, 503);
            return;
          }
          if (reference === "apps/slow") {
            await delay(250);
          }
          if (reference === "apps/expired") {
            mockJson(response, {
              data: {
                data: { api_key: "vault-expired-value" },
                metadata: { expiresAt: "2000-01-01T00:00:00.000Z" },
              },
            });
            return;
          }
          if (reference === "apps/top-expired") {
            mockJson(response, {
              data: { data: { api_key: "vault-top-expired-value" } },
              expiresAt: "2000-01-01T00:00:00.000Z",
            });
            return;
          }
          if (reference === "apps/novalue") {
            mockJson(response, { data: { data: { other: "x" } } });
            return;
          }
          if (reference === "apps/stripe") {
            mockJson(response, {
              data: {
                data: { api_key: "vault-api-key-value" },
                metadata: { expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
              },
              metadata: { expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
            });
            return;
          }
          mockJson(response, { data: { data: { api_key: `vault-value-${reference}` } } });
          return;
        }
        if (url.pathname === "/v1/secret/apps/kv1") {
          mockJson(response, { data: { api_key: "vault-kv1-value" } });
          return;
        }
        mockJson(response, { errors: ["not found"] }, 404);
        return;
      }
      response.writeHead(404);
      response.end();
    } catch {
      response.writeHead(500);
      response.end();
    }
  });
  return new Promise((resolve) => {
    mockServer.listen(0, "127.0.0.1", () => {
      const address = mockServer.address() as { port: number };
      mockBaseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await startMockSecretServer();
});

afterAll(async () => {
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  if (db) await db.pool.end();
  delete process.env.PLAN7_SECRET_SHARED_TOKEN;
  delete process.env.PLAN7_SECRET_FALLBACK;
});

beforeEach(async () => {
  resetSecretState();
  await resetDatabase(db);
  await db.query(
    `insert into tenants(id, name) values ('tenant-a', 'Alpha'), ('tenant-b', 'Beta')`,
  );
  process.env.PLAN7_SECRET_SHARED_TOKEN = SHARED_TOKEN;
  process.env.PLAN7_SECRET_FALLBACK = "legacy-fallback-value";
});

async function insertLegacySecretRef(input: {
  id: string;
  tenantId?: string;
  name?: string;
  provider: string;
  reference: string;
  resolverId?: string | null;
  projectId?: string | null;
  environmentId?: string | null;
}): Promise<void> {
  await db.query(
    `insert into secret_refs(
       id, tenant_id, name, provider, reference, resolver_id, project_id, environment_id
     ) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      input.id,
      input.tenantId ?? "tenant-a",
      input.name ?? input.id,
      input.provider,
      input.reference,
      input.resolverId ?? null,
      input.projectId ?? null,
      input.environmentId ?? null,
    ],
  );
}

async function createAuthEnvRef(id = "auth-env-a", reference = "PLAN7_SECRET_SHARED_TOKEN"): Promise<string> {
  await insertLegacySecretRef({
    id,
    tenantId: "tenant-a",
    name: id,
    provider: "env",
    reference,
  });
  return id;
}

describe("plan7 secret resolvers core", () => {
  it("keeps legacy stored secret resolution behavior when resolver_id is null", async () => {
    await insertLegacySecretRef({
      id: "legacy-env",
      name: "legacy-env",
      provider: "env",
      reference: "PLAN7_SECRET_FALLBACK",
    });
    expect(
      await resolveStoredSecret(db, "tenant-a", "legacy-env", {
        env: { PLAN7_SECRET_FALLBACK: "legacy-value" },
      }),
    ).toBe("legacy-value");
    await expect(resolveStoredSecret(db, "tenant-b", "legacy-env")).rejects.toThrow(
      /Unknown secret ref legacy-env/,
    );
    await expect(resolveStoredSecret(db, "tenant-a", "missing-ref")).rejects.toThrow(
      /Unknown secret ref missing-ref/,
    );
  });

  it("supports resolver CRUD, revisions, testing, rollback, scoping and terminal revocation", async () => {
    const authRef = await createAuthEnvRef();
    const httpBase = `${mockBaseUrl}/secret-http`;
    const created = await createSecretResolver(db, {
      tenantId: "tenant-a",
      principalId: "admin-a",
      name: "http-resolver",
      provider: "http",
      baseUrl: httpBase,
      config: { testReference: "ok" },
      authSecretRefId: authRef,
      projectId: "proj-a",
      environmentId: "env-a",
    });
    expect(created.id).toMatch(/.+/);
    expect(created.revision).toBe(1);
    expect(created.status).toBe("active");
    expect(created.hasAuthSecretRef).toBe(true);
    expect(created.authSecretRefId).toBe(authRef);
    expect(created.projectId).toBe("proj-a");
    expect(created.environmentId).toBe("env-a");
    expect(JSON.stringify(created)).not.toContain("legacy-fallback-value");

    expect(await listSecretResolvers(db, "tenant-a")).toHaveLength(1);
    expect(await listSecretResolvers(db, "tenant-b")).toEqual([]);
    expect(await listSecretResolvers(db, "tenant-a", { status: "disabled" })).toEqual([]);
    expect(await getSecretResolver(db, "tenant-a", created.id)).toEqual(created);
    expect(await getSecretResolver(db, "tenant-b", created.id)).toBeUndefined();

    await expect(
      createSecretResolver(db, {
        tenantId: "tenant-a",
        principalId: "admin-a",
        name: "http-resolver",
        provider: "http",
        baseUrl: httpBase,
      }),
    ).rejects.toMatchObject({ status: 409, code: "SECRET_RESOLVER_NAME_CONFLICT" });
    await expect(
      createSecretResolver(db, {
        tenantId: "tenant-a",
        principalId: "admin-a",
        name: "bad-url",
        provider: "http",
        baseUrl: "ftp://example.test",
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_SECRET_RESOLVER" });
    await insertLegacySecretRef({
      id: "vault-auth-ref",
      tenantId: "tenant-a",
      provider: "vault",
      reference: "apps/stripe",
    });
    await expect(
      createSecretResolver(db, {
        tenantId: "tenant-a",
        principalId: "admin-a",
        name: "recursive-auth",
        provider: "http",
        baseUrl: httpBase,
        authSecretRefId: "vault-auth-ref",
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_SECRET_RESOLVER" });
    await expect(
      createSecretResolver(db, {
        tenantId: "tenant-b",
        principalId: "admin-b",
        name: "cross-tenant-auth",
        provider: "http",
        baseUrl: httpBase,
        authSecretRefId: authRef,
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_SECRET_RESOLVER" });

    const updated = await updateSecretResolver(db, {
      tenantId: "tenant-a",
      id: created.id,
      expectedRevision: 1,
      principalId: "admin-a",
      patch: { name: "http-resolver-v2", config: { testReference: "rotate" } },
    });
    expect(updated.revision).toBe(2);
    expect(updated.name).toBe("http-resolver-v2");
    expect(updated.config).toEqual({ testReference: "rotate" });
    await expect(
      updateSecretResolver(db, {
        tenantId: "tenant-a",
        id: created.id,
        expectedRevision: 1,
        principalId: "admin-a",
        patch: { name: "stale" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "SECRET_RESOLVER_REVISION_CONFLICT" });

    const vaultAuthRef = await createAuthEnvRef("auth-env-vault", "PLAN7_SECRET_SHARED_TOKEN");
    const rotated = await rotateSecretResolver(db, {
      tenantId: "tenant-a",
      id: created.id,
      expectedRevision: 2,
      principalId: "admin-a",
      patch: {
        provider: "vault",
        baseUrl: mockBaseUrl,
        config: { mount: "secret", kvVersion: "2", field: "api_key", testReference: "apps/stripe" },
        authSecretRefId: vaultAuthRef,
      },
    });
    expect(rotated.revision).toBe(3);
    expect(rotated.provider).toBe("vault");
    expect(rotated.baseUrl).toBe(mockBaseUrl);
    expect(rotated.authSecretRefId).toBe(vaultAuthRef);

    const revisions = await listSecretResolverRevisions(db, "tenant-a", created.id);
    expect(revisions.map((entry) => entry.revision)).toEqual([1, 2, 3]);
    expect(revisions.every((entry) => entry.digest.length === 64)).toBe(true);
    expect(revisions[0]?.provider).toBe("http");
    expect(revisions[0]?.baseUrl).toBe(httpBase);
    expect(await listSecretResolverRevisions(db, "tenant-b", created.id)).toEqual([]);

    const rolledBack = await rollbackSecretResolver(db, {
      tenantId: "tenant-a",
      resolverId: created.id,
      revision: 1,
      expectedRevision: 3,
      principalId: "admin-a",
    });
    expect(rolledBack.revision).toBe(4);
    expect(rolledBack.provider).toBe("http");
    expect(rolledBack.baseUrl).toBe(httpBase);
    expect(rolledBack.config).toEqual({ testReference: "ok" });
    await expect(
      rollbackSecretResolver(db, {
        tenantId: "tenant-a",
        resolverId: created.id,
        revision: 1,
        expectedRevision: 3,
        principalId: "admin-a",
      }),
    ).rejects.toMatchObject({ status: 409, code: "SECRET_RESOLVER_REVISION_CONFLICT" });

    await insertLegacySecretRef({
      id: "scoped-secret",
      tenantId: "tenant-a",
      name: "scoped-secret",
      provider: "env",
      reference: "ok",
      resolverId: created.id,
      projectId: "proj-a",
      environmentId: "env-a",
    });
    const value = await resolveStoredSecret(db, "tenant-a", "scoped-secret", {
      scope: { projectId: "proj-a", environmentId: "env-a" },
    });
    expect(value).toBe("http-value-ok");
    expect(secretState.lastHttpAuth).toBe(`Bearer ${SHARED_TOKEN}`);

    await expect(
      resolveStoredSecret(db, "tenant-a", "scoped-secret", {
        scope: { projectId: "proj-b", environmentId: "env-a" },
      }),
    ).rejects.toMatchObject({ code: "SECRET_SCOPE_DENIED" });
    await expect(
      resolveStoredSecret(db, "tenant-a", "scoped-secret", {
        scope: { projectId: "proj-a", environmentId: "env-b" },
      }),
    ).rejects.toMatchObject({ code: "SECRET_SCOPE_DENIED" });
    await expect(
      resolveStoredSecret(db, "tenant-a", "scoped-secret", {
        scope: { projectId: "proj-a" },
      }),
    ).rejects.toMatchObject({ code: "SECRET_SCOPE_DENIED" });
    await expect(resolveStoredSecret(db, "tenant-b", "scoped-secret")).rejects.toThrow(
      /Unknown secret ref scoped-secret/,
    );

    await insertLegacySecretRef({
      id: "mismatched-ref-scope",
      tenantId: "tenant-a",
      name: "mismatched-ref-scope",
      provider: "env",
      reference: "PLAN7_SECRET_FALLBACK",
      resolverId: created.id,
      projectId: "proj-b",
      environmentId: "env-a",
    });
    await expect(
      resolveStoredSecret(db, "tenant-a", "mismatched-ref-scope", {
        scope: { projectId: "proj-a", environmentId: "env-a" },
      }),
    ).rejects.toMatchObject({ code: "SECRET_SCOPE_DENIED" });

    const tested = await testSecretResolver(db, {
      tenantId: "tenant-a",
      id: created.id,
      principalId: "admin-a",
    });
    expect(tested).toMatchObject({ ok: true, status: "active" });
    expect(tested.latencyMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(tested)).not.toContain("http-value-ok");
    expect("value" in (tested as unknown as Record<string, unknown>)).toBe(false);
    const afterTest = await getSecretResolver(db, "tenant-a", created.id);
    expect(afterTest?.status).toBe("active");
    expect(afterTest?.lastErrorCode).toBeNull();
    expect(afterTest?.lastTestedAt).toBeTruthy();

    const failedTest = await testSecretResolver(db, {
      tenantId: "tenant-a",
      id: created.id,
      reference: "outage",
      principalId: "admin-a",
    });
    expect(failedTest).toMatchObject({ ok: false, status: "unavailable" });
    const afterFailure = await getSecretResolver(db, "tenant-a", created.id);
    expect(afterFailure?.status).toBe("unavailable");
    expect(afterFailure?.lastErrorCode).toBe("SECRET_RESOLVER_UNAVAILABLE");

    const recoveredTest = await testSecretResolver(db, {
      tenantId: "tenant-a",
      id: created.id,
      reference: "ok",
      principalId: "admin-a",
    });
    expect(recoveredTest).toMatchObject({ ok: true, status: "active" });

    const expiredTest = await testSecretResolver(db, {
      tenantId: "tenant-a",
      id: created.id,
      reference: "expired",
      principalId: "admin-a",
    });
    expect(expiredTest).toMatchObject({ ok: false, status: "needs_test" });
    const afterExpired = await getSecretResolver(db, "tenant-a", created.id);
    expect(afterExpired?.lastErrorCode).toBe("SECRET_EXPIRED");

    await testSecretResolver(db, {
      tenantId: "tenant-a",
      id: created.id,
      reference: "ok",
      principalId: "admin-a",
    });
    const disabled = await setSecretResolverStatus(db, {
      tenantId: "tenant-a",
      id: created.id,
      status: "disabled",
      principalId: "admin-a",
    });
    expect(disabled.status).toBe("disabled");
    await expect(
      resolveStoredSecret(db, "tenant-a", "scoped-secret", {
        scope: { projectId: "proj-a", environmentId: "env-a" },
      }),
    ).rejects.toMatchObject({ code: "SECRET_RESOLVER_DISABLED" });
    const active = await setSecretResolverStatus(db, {
      tenantId: "tenant-a",
      id: created.id,
      status: "active",
      principalId: "admin-a",
    });
    expect(active.status).toBe("active");

    const revoked = await setSecretResolverStatus(db, {
      tenantId: "tenant-a",
      id: created.id,
      status: "revoked",
      principalId: "admin-a",
    });
    expect(revoked.status).toBe("revoked");
    await expect(
      resolveStoredSecret(db, "tenant-a", "scoped-secret", {
        scope: { projectId: "proj-a", environmentId: "env-a" },
      }),
    ).rejects.toMatchObject({ code: "SECRET_RESOLVER_REVOKED" });
    await expect(
      updateSecretResolver(db, {
        tenantId: "tenant-a",
        id: created.id,
        expectedRevision: 4,
        principalId: "admin-a",
        patch: { config: { testReference: "ok" } },
      }),
    ).rejects.toMatchObject({ code: "SECRET_RESOLVER_REVOKED" });
    await expect(
      rotateSecretResolver(db, {
        tenantId: "tenant-a",
        id: created.id,
        expectedRevision: 4,
        principalId: "admin-a",
        patch: { baseUrl: httpBase },
      }),
    ).rejects.toMatchObject({ code: "SECRET_RESOLVER_REVOKED" });
    await expect(
      rollbackSecretResolver(db, {
        tenantId: "tenant-a",
        resolverId: created.id,
        revision: 1,
        principalId: "admin-a",
      }),
    ).rejects.toMatchObject({ code: "SECRET_RESOLVER_REVOKED" });
    await expect(
      setSecretResolverStatus(db, {
        tenantId: "tenant-a",
        id: created.id,
        status: "active",
        principalId: "admin-a",
      }),
    ).rejects.toMatchObject({ code: "SECRET_RESOLVER_REVOKED" });
    expect(
      await setSecretResolverStatus(db, {
        tenantId: "tenant-a",
        id: created.id,
        status: "revoked",
        principalId: "admin-a",
      }),
    ).toMatchObject({ status: "revoked" });
  });

  it("resolves external HTTP secrets per call with expiry, outage, timeout, and no fallback", async () => {
    const authRef = await createAuthEnvRef();
    const resolver = await createSecretResolver(db, {
      tenantId: "tenant-a",
      principalId: "admin-a",
      name: "http-external",
      provider: "http",
      baseUrl: `${mockBaseUrl}/secret-http`,
      config: { testReference: "ok" },
      authSecretRefId: authRef,
    });
    await insertLegacySecretRef({
      id: "external-counter",
      name: "external-counter",
      provider: "env",
      reference: "counter",
      resolverId: resolver.id,
    });
    expect(await resolveStoredSecret(db, "tenant-a", "external-counter")).toBe("counter-1");
    expect(await resolveStoredSecret(db, "tenant-a", "external-counter")).toBe("counter-2");
    expect(secretState.httpCounter).toBe(2);

    await insertLegacySecretRef({
      id: "external-expired",
      name: "external-expired",
      provider: "env",
      reference: "PLAN7_SECRET_FALLBACK",
      resolverId: resolver.id,
    });
    await db.query(`update secret_refs set reference = 'expired' where id = 'external-expired'`);
    await expect(resolveStoredSecret(db, "tenant-a", "external-expired")).rejects.toMatchObject({ code: "SECRET_EXPIRED" });

    await db.query(`update secret_refs set reference = 'weird-expiry' where id = 'external-expired'`);
    expect(await resolveStoredSecret(db, "tenant-a", "external-expired")).toBe("weird-expiry-value");

    await db.query(`update secret_refs set reference = 'outage' where id = 'external-expired'`);
    await expect(resolveStoredSecret(db, "tenant-a", "external-expired")).rejects.toMatchObject({ code: "SECRET_RESOLVER_UNAVAILABLE" });

    await db.query(`update secret_refs set reference = 'novalue' where id = 'external-expired'`);
    await expect(resolveStoredSecret(db, "tenant-a", "external-expired")).rejects.toMatchObject({ code: "SECRET_RESOLVER_UNAVAILABLE" });

    await db.query(`update secret_refs set reference = 'slow' where id = 'external-expired'`);
    await expect(
      resolveStoredSecret(db, "tenant-a", "external-expired", { timeoutMs: 30 }),
    ).rejects.toMatchObject({ code: "SECRET_RESOLVER_UNAVAILABLE" });

    // Auth refs cannot recurse into external/global vault providers; they fail closed.
    process.env.VAULT_ADDR = mockBaseUrl;
    process.env.VAULT_TOKEN = "global-vault-token";
    await db.query(`update secret_refs set provider = 'vault' where id = $1`, [authRef]);
    await db.query(`update secret_refs set reference = 'ok' where id = 'external-expired'`);
    await expect(resolveStoredSecret(db, "tenant-a", "external-expired")).rejects.toMatchObject({ code: "SECRET_RESOLVER_UNAVAILABLE" });
    delete process.env.VAULT_ADDR;
    delete process.env.VAULT_TOKEN;
    expect(process.env.PLAN7_SECRET_FALLBACK).toBe("legacy-fallback-value");
  });

  it("resolves Vault KV v2/v1 external secrets with metadata expiry and token isolation", async () => {
    const vaultAuthRef = await createAuthEnvRef();
    const resolver = await createSecretResolver(db, {
      tenantId: "tenant-a",
      principalId: "admin-a",
      name: "vault-external",
      provider: "vault",
      baseUrl: mockBaseUrl,
      config: { mount: "secret", kvVersion: "2", field: "api_key", testReference: "apps/stripe" },
      authSecretRefId: vaultAuthRef,
    });
    await insertLegacySecretRef({
      id: "vault-secret",
      name: "vault-secret",
      provider: "env",
      reference: "PLAN7_SECRET_FALLBACK",
      resolverId: resolver.id,
    });
    await db.query(`update secret_refs set reference = 'apps/stripe' where id = 'vault-secret'`);
    process.env.VAULT_ADDR = "http://127.0.0.1:1";
    process.env.VAULT_TOKEN = "decoy-global-token";
    process.env.VAULT_FIELD = "value";
    expect(await resolveStoredSecret(db, "tenant-a", "vault-secret")).toBe("vault-api-key-value");
    expect(secretState.lastVaultPath).toBe("/v1/secret/data/apps/stripe");
    expect(secretState.lastVaultToken).toBe(SHARED_TOKEN);

    const tested = await testSecretResolver(db, {
      tenantId: "tenant-a",
      id: resolver.id,
      principalId: "admin-a",
    });
    expect(tested).toMatchObject({ ok: true, status: "active" });
    expect(tested.expiresAt).toBeTruthy();
    expect(JSON.stringify(tested)).not.toContain("vault-api-key-value");

    await db.query(`update secret_refs set reference = 'apps/expired' where id = 'vault-secret'`);
    await expect(resolveStoredSecret(db, "tenant-a", "vault-secret")).rejects.toMatchObject({ code: "SECRET_EXPIRED" });
    await db.query(`update secret_refs set reference = 'apps/top-expired' where id = 'vault-secret'`);
    await expect(resolveStoredSecret(db, "tenant-a", "vault-secret")).rejects.toMatchObject({ code: "SECRET_EXPIRED" });
    await db.query(`update secret_refs set reference = 'apps/outage' where id = 'vault-secret'`);
    await expect(resolveStoredSecret(db, "tenant-a", "vault-secret")).rejects.toMatchObject({ code: "SECRET_RESOLVER_UNAVAILABLE" });
    await db.query(`update secret_refs set reference = 'apps/novalue' where id = 'vault-secret'`);
    await expect(resolveStoredSecret(db, "tenant-a", "vault-secret")).rejects.toMatchObject({ code: "SECRET_RESOLVER_UNAVAILABLE" });
    await db.query(`update secret_refs set reference = 'apps/slow' where id = 'vault-secret'`);
    await expect(
      resolveStoredSecret(db, "tenant-a", "vault-secret", { timeoutMs: 30 }),
    ).rejects.toMatchObject({ code: "SECRET_RESOLVER_UNAVAILABLE" });

    const kv1 = await updateSecretResolver(db, {
      tenantId: "tenant-a",
      id: resolver.id,
      expectedRevision: 1,
      principalId: "admin-a",
      patch: {
        config: { mount: "secret", kvVersion: "1", field: "api_key", testReference: "apps/kv1" },
      },
    });
    expect(kv1.revision).toBe(2);
    await db.query(`update secret_refs set reference = 'apps/kv1' where id = 'vault-secret'`);
    expect(await resolveStoredSecret(db, "tenant-a", "vault-secret")).toBe("vault-kv1-value");
    expect(secretState.lastVaultPath).toBe("/v1/secret/apps/kv1");
    delete process.env.VAULT_ADDR;
    delete process.env.VAULT_TOKEN;
    delete process.env.VAULT_FIELD;
  });
});
