import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { authenticate, hashApiKey, seedIdentity } from "../packages/core/src/auth.js";
import {
  computeFederatedAuthority,
  createIdentityGroupMapping,
  createIdentityProvider,
  deleteIdentityGroupMapping,
  exchangeFederatedLogin,
  getIdentityProvider,
  listIdentityGroupMappings,
  listIdentityProviderRevisions,
  listIdentityProviders,
  reconcileFederatedPrincipal,
  recomputeFederatedPrincipals,
  resolveFederatedSession,
  rollbackIdentityProvider,
  setIdentityProviderStatus,
  updateIdentityGroupMapping,
  updateIdentityProvider,
} from "../packages/core/src/enterprise.js";
import { decryptUiSecret } from "../packages/core/src/ui-auth.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for plan7 enterprise core tests");

const SECRETS_KEY = "plan7-enterprise-core-test-secrets-key";

let db: Database;
let mockServer: ReturnType<typeof createServer>;
let mockBaseUrl = "";

const CLIENT_ID = "enterprise-client";
const CLIENT_SECRET = "enterprise-client-secret";

interface MockUser {
  subject: string;
  email?: string;
  name?: string;
  groups: string[];
}

type MockBehavior = "ok" | "error" | "delay";

const idpState = {
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  codes: new Map<string, string>(),
  tokens: new Map<string, MockUser>(),
  tokenBehavior: "ok" as MockBehavior,
  userinfoBehavior: "ok" as MockBehavior,
  lastTokenForm: undefined as URLSearchParams | undefined,
  tokenRequests: 0,
  userinfoRequests: 0,
};

function resetIdpState(): void {
  idpState.clientId = CLIENT_ID;
  idpState.clientSecret = CLIENT_SECRET;
  idpState.codes.clear();
  idpState.tokens.clear();
  idpState.tokenBehavior = "ok";
  idpState.userinfoBehavior = "ok";
  idpState.lastTokenForm = undefined;
  idpState.tokenRequests = 0;
  idpState.userinfoRequests = 0;
}

function registerLogin(code: string, token: string, user: MockUser): void {
  idpState.codes.set(code, token);
  idpState.tokens.set(token, user);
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

function startMockIdp(): Promise<void> {
  mockServer = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    try {
      if (url.pathname === "/token" && request.method === "POST") {
        idpState.tokenRequests += 1;
        const raw = await readBody(request);
        const form = new URLSearchParams(raw);
        idpState.lastTokenForm = form;
        const contentType = request.headers["content-type"] ?? "";
        if (!contentType.includes("application/x-www-form-urlencoded")) {
          mockJson(response, { error: "invalid_request" }, 400);
          return;
        }
        if (idpState.tokenBehavior === "delay") {
          await delay(250);
        }
        if (idpState.tokenBehavior === "error") {
          mockJson(response, { error: "temporarily_unavailable" }, 503);
          return;
        }
        if (form.get("grant_type") !== "authorization_code") {
          mockJson(response, { error: "unsupported_grant_type" }, 400);
          return;
        }
        if (form.get("client_id") !== idpState.clientId || form.get("client_secret") !== idpState.clientSecret) {
          mockJson(response, { error: "invalid_client" }, 401);
          return;
        }
        const token = idpState.codes.get(form.get("code") ?? "");
        if (!token) {
          mockJson(response, { error: "invalid_grant" }, 400);
          return;
        }
        mockJson(response, { access_token: token, token_type: "Bearer", expires_in: 3600 });
        return;
      }
      if (url.pathname === "/userinfo" && request.method === "GET") {
        idpState.userinfoRequests += 1;
        if (idpState.userinfoBehavior === "delay") {
          await delay(250);
        }
        if (idpState.userinfoBehavior === "error") {
          mockJson(response, { error: "server_error" }, 503);
          return;
        }
        const authorization = request.headers.authorization ?? "";
        const token = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
        const user = idpState.tokens.get(token);
        if (!user) {
          mockJson(response, { error: "invalid_token" }, 401);
          return;
        }
        mockJson(response, {
          sub: user.subject,
          email: user.email,
          name: user.name,
          groups: user.groups,
          roles: user.groups,
        });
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
  await startMockIdp();
});

afterAll(async () => {
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  if (db) await db.pool.end();
});

beforeEach(async () => {
  resetIdpState();
  await resetDatabase(db);
});

async function seedTenantA(): Promise<void> {
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "admin-a",
    role: "admin",
    apiKey: "local-admin-key-a",
  });
}

async function seedTenantB(): Promise<void> {
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Beta",
    principalId: "admin-b",
    role: "admin",
    apiKey: "local-admin-key-b",
  });
}

async function createProvider(overrides: Record<string, unknown> = {}) {
  return createIdentityProvider(db, {
    tenantId: "tenant-a",
    principalId: "admin-a",
    name: "corp-idp",
    tokenEndpoint: `${mockBaseUrl}/token`,
    userinfoEndpoint: `${mockBaseUrl}/userinfo`,
    clientId: idpState.clientId,
    clientSecret: idpState.clientSecret,
    secretsKey: SECRETS_KEY,
    ...overrides,
  } as Parameters<typeof createIdentityProvider>[1]);
}

describe("plan7 enterprise identity provider admin", () => {
  it("creates, sanitizes, lists, updates and tenants-scopes identity providers", async () => {
    await seedTenantA();
    await seedTenantB();
    const created = await createProvider();
    expect(created.hasClientSecret).toBe(true);
    expect(created.protocol).toBe("oidc");
    expect(created.status).toBe("active");
    expect(created.revision).toBe(1);
    expect(created.scopes).toEqual(["openid", "profile", "email"]);
    expect(created.groupClaim).toBe("groups");
    expect("clientSecret" in (created as unknown as Record<string, unknown>)).toBe(false);
    expect(JSON.stringify(created)).not.toContain(CLIENT_SECRET);

    const stored = await db.one<{ client_secret_encrypted: string }>(
      `select client_secret_encrypted from identity_providers where id = $1`,
      [created.id],
    );
    expect(stored?.client_secret_encrypted).toBeTruthy();
    expect(stored?.client_secret_encrypted).not.toContain(CLIENT_SECRET);
    expect(decryptUiSecret(SECRETS_KEY, stored!.client_secret_encrypted)).toBe(CLIENT_SECRET);

    expect(await listIdentityProviders(db, "tenant-a")).toHaveLength(1);
    expect(await listIdentityProviders(db, "tenant-b")).toEqual([]);
    expect(await getIdentityProvider(db, "tenant-a", created.id)).toEqual(created);
    expect(await getIdentityProvider(db, "tenant-b", created.id)).toBeUndefined();

    const updated = await updateIdentityProvider(db, {
      tenantId: "tenant-a",
      id: created.id,
      expectedRevision: 1,
      principalId: "admin-a",
      secretsKey: SECRETS_KEY,
      patch: {
        name: "corp-idp-v2",
        groupClaim: "roles",
        scopes: ["openid", "email"],
        issuer: "https://issuer.example.test",
        clientSecret: "rotated-secret",
      },
    });
    expect(updated.revision).toBe(2);
    expect(updated.name).toBe("corp-idp-v2");
    expect(updated.groupClaim).toBe("roles");
    expect(updated.scopes).toEqual(["openid", "email"]);
    expect(updated.hasClientSecret).toBe(true);
    expect(JSON.stringify(updated)).not.toContain("rotated-secret");

    const rotatedStored = await db.one<{ client_secret_encrypted: string }>(
      `select client_secret_encrypted from identity_providers where id = $1`,
      [created.id],
    );
    expect(decryptUiSecret(SECRETS_KEY, rotatedStored!.client_secret_encrypted)).toBe("rotated-secret");

    await expect(
      updateIdentityProvider(db, {
        tenantId: "tenant-a",
        id: created.id,
        expectedRevision: 1,
        principalId: "admin-a",
        patch: { name: "stale" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "IDENTITY_PROVIDER_REVISION_CONFLICT" });

    const revisions = await listIdentityProviderRevisions(db, "tenant-a", created.id);
    expect(revisions.map((entry) => entry.revision)).toEqual([1, 2]);
    expect(revisions.every((entry) => entry.digest.length === 64)).toBe(true);
    expect(JSON.stringify(revisions)).not.toContain(CLIENT_SECRET);
    expect(JSON.stringify(revisions)).not.toContain("rotated-secret");
    expect(await listIdentityProviderRevisions(db, "tenant-b", created.id)).toEqual([]);

    await expect(
      createProvider({ name: "bad-url", tokenEndpoint: "ftp://example.test/token" }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_IDENTITY_PROVIDER" });
  });

  it("requires explicit group mappings with non-wildcard grants", async () => {
    await seedTenantA();
    const provider = await createProvider();
    const mapping = await createIdentityGroupMapping(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      principalId: "admin-a",
      groupValue: "engineering",
      role: "user",
      grants: ["tools:read", "docs:write"],
    });
    expect(mapping.groupValue).toBe("engineering");
    expect(mapping.grants).toEqual(["docs:write", "tools:read"]);
    expect(mapping.enabled).toBe(true);

    await expect(
      createIdentityGroupMapping(db, {
        tenantId: "tenant-a",
        providerId: provider.id,
        groupValue: "engineering",
        role: "user",
        grants: ["tools:read"],
      }),
    ).rejects.toMatchObject({ status: 409, code: "IDENTITY_GROUP_MAPPING_CONFLICT" });

    await expect(
      createIdentityGroupMapping(db, {
        tenantId: "tenant-a",
        providerId: provider.id,
        groupValue: "wildcards",
        role: "admin",
        grants: ["*"],
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_IDENTITY_GROUP_MAPPING" });
    await expect(
      createIdentityGroupMapping(db, {
        tenantId: "tenant-a",
        providerId: provider.id,
        groupValue: "wildcards",
        role: "admin",
        grants: ["tools:*"],
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_IDENTITY_GROUP_MAPPING" });
    await expect(
      createIdentityGroupMapping(db, {
        tenantId: "tenant-a",
        providerId: provider.id,
        groupValue: "   ",
        role: "user",
        grants: [],
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_IDENTITY_GROUP_MAPPING" });
    await expect(
      createIdentityGroupMapping(db, {
        tenantId: "tenant-b",
        providerId: provider.id,
        groupValue: "engineering",
        role: "user",
        grants: [],
      }),
    ).rejects.toMatchObject({ status: 404, code: "IDENTITY_PROVIDER_NOT_FOUND" });
  });

  it("computes explicit authority and logs in mapped users without fallback", async () => {
    await seedTenantA();
    await seedTenantB();
    const provider = await createProvider();
    await createIdentityGroupMapping(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      groupValue: "engineering",
      role: "user",
      grants: ["tools:read", "docs:write"],
    });
    await createIdentityGroupMapping(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      groupValue: "ops-admins",
      role: "admin",
      grants: ["admin:manage", "tools:read"],
    });

    expect(await computeFederatedAuthority(db, provider.id, ["engineering"])).toEqual({
      mapped: true,
      role: "user",
      grants: ["docs:write", "tools:read"],
      matchedGroups: ["engineering"],
    });
    expect(await computeFederatedAuthority(db, provider.id, ["engineering", "ops-admins"])).toEqual({
      mapped: true,
      role: "admin",
      grants: ["admin:manage", "docs:write", "tools:read"],
      matchedGroups: ["engineering", "ops-admins"],
    });
    expect(await computeFederatedAuthority(db, provider.id, ["engineering-other"])).toEqual({
      mapped: false,
      role: "user",
      grants: [],
      matchedGroups: [],
    });

    registerLogin("code-alice", "token-alice", {
      subject: "alice-sub",
      email: "alice@example.test",
      name: "Alice",
      groups: ["engineering"],
    });
    const login = await exchangeFederatedLogin(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      code: "code-alice",
      redirectUri: "https://app.example.test/callback",
      secretsKey: SECRETS_KEY,
    });
    expect(login.principal.id.startsWith("fed-")).toBe(true);
    expect(login.principal.tenantId).toBe("tenant-a");
    expect(login.principal.name).toBe("Alice");
    expect(login.principal.role).toBe("user");
    expect(login.principal.grants).toEqual(["docs:write", "tools:read"]);
    expect(login.token.startsWith("fed_")).toBe(true);
    expect(login.role).toBe("user");
    expect(login.grants).toEqual(["docs:write", "tools:read"]);
    expect(login.subject).toBe("alice-sub");
    expect(login.groups).toEqual(["engineering"]);
    expect(login.providerId).toBe(provider.id);
    expect(Date.parse(login.expiresAt)).toBeGreaterThan(Date.now());
    expect(JSON.stringify(login)).not.toContain(CLIENT_SECRET);

    expect(idpState.lastTokenForm?.get("grant_type")).toBe("authorization_code");
    expect(idpState.lastTokenForm?.get("code")).toBe("code-alice");
    expect(idpState.lastTokenForm?.get("client_id")).toBe(CLIENT_ID);
    expect(idpState.lastTokenForm?.get("client_secret")).toBe(CLIENT_SECRET);
    expect(idpState.lastTokenForm?.get("redirect_uri")).toBe("https://app.example.test/callback");

    const auth = await authenticate(db, `Bearer ${login.token}`);
    expect(auth).toMatchObject({
      tenantId: "tenant-a",
      principalId: login.principal.id,
      role: "user",
      grants: ["docs:write", "tools:read"],
    });
    const federatedRow = await db.one<{
      subject: string;
      principal_id: string;
      email: string;
      display_name: string;
      groups: string[];
      mapping_revision: number;
    }>(
      `select subject, principal_id, email, display_name, groups, mapping_revision
       from identity_principals where provider_id = $1 and subject = $2`,
      [provider.id, "alice-sub"],
    );
    expect(federatedRow).toMatchObject({
      subject: "alice-sub",
      principal_id: login.principal.id,
      email: "alice@example.test",
      display_name: "Alice",
      groups: ["engineering"],
      mapping_revision: 1,
    });
    const session = await resolveFederatedSession(db, hashApiKey(login.token));
    expect(session).toMatchObject({
      providerId: provider.id,
      principalId: login.principal.id,
      subject: "alice-sub",
      active: true,
    });

    registerLogin("code-bob", "token-bob", {
      subject: "bob-sub",
      email: "bob@example.test",
      name: "Bob",
      groups: ["contractors"],
    });
    await expect(
      exchangeFederatedLogin(db, {
        tenantId: "tenant-a",
        providerId: provider.id,
        code: "code-bob",
        secretsKey: SECRETS_KEY,
      }),
    ).rejects.toMatchObject({ status: 403, code: "IDENTITY_NOT_MAPPED" });
    expect(
      await db.one(`select id from identity_principals where provider_id = $1 and subject = $2`, [
        provider.id,
        "bob-sub",
      ]),
    ).toBeUndefined();
    const fedKeys = await db.one<{ count: number }>(
      `select count(*)::int as count from api_keys where label = $1`,
      [`federated-${provider.id}`],
    );
    expect(fedKeys?.count).toBe(1);

    await expect(
      exchangeFederatedLogin(db, {
        tenantId: "tenant-b",
        providerId: provider.id,
        code: "code-alice",
        secretsKey: SECRETS_KEY,
      }),
    ).rejects.toMatchObject({ status: 404, code: "IDENTITY_PROVIDER_NOT_FOUND" });

    expect(await authenticate(db, "Bearer local-admin-key-a")).toMatchObject({
      tenantId: "tenant-a",
      principalId: "admin-a",
      role: "admin",
    });
  });

  it("recomputes authority and revokes sessions immediately when groups are removed", async () => {
    await seedTenantA();
    const provider = await createProvider();
    const engMapping = await createIdentityGroupMapping(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      groupValue: "engineering",
      role: "user",
      grants: ["tools:read"],
    });
    const opsMapping = await createIdentityGroupMapping(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      groupValue: "ops",
      role: "admin",
      grants: ["admin:manage", "tools:read"],
    });
    registerLogin("code-alice", "token-alice", {
      subject: "alice-sub",
      name: "Alice",
      groups: ["engineering", "ops"],
    });
    const login = await exchangeFederatedLogin(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      code: "code-alice",
      secretsKey: SECRETS_KEY,
    });
    expect(login.role).toBe("admin");
    expect((await authenticate(db, `Bearer ${login.token}`))?.role).toBe("admin");

    await updateIdentityGroupMapping(db, {
      tenantId: "tenant-a",
      id: opsMapping.id,
      principalId: "admin-a",
      expectedRevision: provider.revision,
      patch: { role: "user", grants: ["reports:read"] },
    });
    const changed = await authenticate(db, `Bearer ${login.token}`);
    expect(changed?.role).toBe("user");
    expect(changed?.grants).toEqual(["reports:read", "tools:read"]);

    const synced = await reconcileFederatedPrincipal(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      subject: "alice-sub",
      groups: ["engineering"],
    });
    expect(synced.mapped).toBe(true);
    expect(synced.grants).toEqual(["tools:read"]);
    expect((await authenticate(db, `Bearer ${login.token}`))?.grants).toEqual(["tools:read"]);

    const revoked = await reconcileFederatedPrincipal(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      subject: "alice-sub",
      groups: ["contractors"],
    });
    expect(revoked.mapped).toBe(false);
    expect(await authenticate(db, `Bearer ${login.token}`)).toBeUndefined();
    expect(await resolveFederatedSession(db, hashApiKey(login.token))).toMatchObject({
      active: false,
      reason: "revoked",
    });
    const sessionRow = await db.one<{ revoked_at: Date | null }>(
      `select revoked_at from federation_sessions where api_key_hash = $1`,
      [hashApiKey(login.token)],
    );
    expect(sessionRow?.revoked_at).toBeTruthy();
    const keyRow = await db.one<{ revoked_at: Date | null }>(
      `select revoked_at from api_keys where key_hash = $1`,
      [hashApiKey(login.token)],
    );
    expect(keyRow?.revoked_at).toBeTruthy();

    // Deleting a mapping also triggers immediate recomputation/revocation.
    registerLogin("code-carol", "token-carol", {
      subject: "carol-sub",
      name: "Carol",
      groups: ["engineering"],
    });
    const carol = await exchangeFederatedLogin(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      code: "code-carol",
      secretsKey: SECRETS_KEY,
    });
    expect(carol.role).toBe("user");
    expect((await authenticate(db, `Bearer ${carol.token}`))?.principalId).toBe(carol.principal.id);
    await deleteIdentityGroupMapping(db, {
      tenantId: "tenant-a",
      id: engMapping.id,
      principalId: "admin-a",
    });
    expect(await authenticate(db, `Bearer ${carol.token}`)).toBeUndefined();
    expect(await resolveFederatedSession(db, hashApiKey(carol.token))).toMatchObject({
      active: false,
      reason: "revoked",
    });
    expect(await listIdentityGroupMappings(db, "tenant-a", { providerId: provider.id })).toHaveLength(1);

    const recompute = await recomputeFederatedPrincipals(db, "tenant-a", provider.id);
    expect(recompute.updated).toBe(2);
  });

  it("fails closed on IdP outages, timeouts, disabled providers, and preserves local accounts", async () => {
    await seedTenantA();
    const provider = await createProvider();
    await createIdentityGroupMapping(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      groupValue: "engineering",
      role: "user",
      grants: ["tools:read"],
    });
    registerLogin("code-dave", "token-dave", {
      subject: "dave-sub",
      name: "Dave",
      groups: ["engineering"],
    });

    idpState.tokenBehavior = "error";
    await expect(
      exchangeFederatedLogin(db, {
        tenantId: "tenant-a",
        providerId: provider.id,
        code: "code-dave",
        secretsKey: SECRETS_KEY,
      }),
    ).rejects.toMatchObject({ status: 503, code: "IDENTITY_PROVIDER_UNAVAILABLE" });
    expect(
      await db.one(`select id from identity_principals where provider_id = $1 and subject = $2`, [
        provider.id,
        "dave-sub",
      ]),
    ).toBeUndefined();

    idpState.tokenBehavior = "ok";
    idpState.userinfoBehavior = "error";
    await expect(
      exchangeFederatedLogin(db, {
        tenantId: "tenant-a",
        providerId: provider.id,
        code: "code-dave",
        secretsKey: SECRETS_KEY,
      }),
    ).rejects.toMatchObject({ status: 503, code: "IDENTITY_PROVIDER_UNAVAILABLE" });
    expect(
      await db.one<{ count: number }>(
        `select count(*)::int as count from federation_sessions where provider_id = $1`,
        [provider.id],
      ),
    ).toEqual({ count: 0 });

    idpState.userinfoBehavior = "ok";
    idpState.tokenBehavior = "delay";
    await expect(
      exchangeFederatedLogin(db, {
        tenantId: "tenant-a",
        providerId: provider.id,
        code: "code-dave",
        timeoutMs: 30,
        secretsKey: SECRETS_KEY,
      }),
    ).rejects.toMatchObject({ status: 503, code: "IDENTITY_PROVIDER_UNAVAILABLE" });

    idpState.tokenBehavior = "ok";
    idpState.userinfoBehavior = "delay";
    await expect(
      exchangeFederatedLogin(db, {
        tenantId: "tenant-a",
        providerId: provider.id,
        code: "code-dave",
        timeoutMs: 30,
        secretsKey: SECRETS_KEY,
      }),
    ).rejects.toMatchObject({ status: 503, code: "IDENTITY_PROVIDER_UNAVAILABLE" });
    idpState.userinfoBehavior = "ok";

    // Local accounts are untouched by IdP failures.
    expect(await authenticate(db, "Bearer local-admin-key-a")).toMatchObject({
      tenantId: "tenant-a",
      principalId: "admin-a",
      role: "admin",
    });

    const login = await exchangeFederatedLogin(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      code: "code-dave",
      secretsKey: SECRETS_KEY,
    });
    expect((await authenticate(db, `Bearer ${login.token}`))?.principalId).toBe(login.principal.id);

    const disabled = await setIdentityProviderStatus(db, {
      tenantId: "tenant-a",
      id: provider.id,
      status: "disabled",
      principalId: "admin-a",
    });
    expect(disabled.status).toBe("disabled");
    expect(await resolveFederatedSession(db, hashApiKey(login.token))).toMatchObject({
      active: false,
      reason: "provider_disabled",
    });
    expect(await authenticate(db, `Bearer ${login.token}`)).toBeUndefined();
    await expect(
      exchangeFederatedLogin(db, {
        tenantId: "tenant-a",
        providerId: provider.id,
        code: "code-dave",
        secretsKey: SECRETS_KEY,
      }),
    ).rejects.toMatchObject({ status: 403, code: "ENTERPRISE_PROVIDER_DISABLED" });

    const enabled = await setIdentityProviderStatus(db, {
      tenantId: "tenant-a",
      id: provider.id,
      status: "active",
      principalId: "admin-a",
    });
    expect(enabled.status).toBe("active");
    expect(await authenticate(db, `Bearer ${login.token}`)).toBeUndefined();
    const relogin = await exchangeFederatedLogin(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      code: "code-dave",
      secretsKey: SECRETS_KEY,
    });
    expect((await authenticate(db, `Bearer ${relogin.token}`))?.principalId).toBe(login.principal.id);
  });

  it("versions provider snapshots and rolls back fields/mappings while preserving the secret", async () => {
    await seedTenantA();
    await seedTenantB();
    const provider = await createProvider({
      name: "IdP One",
      groupClaim: "groups",
      clientSecret: "secret-1",
    });
    const mapping = await createIdentityGroupMapping(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      groupValue: "engineering",
      role: "user",
      grants: ["tools:read"],
    });
    const rev2 = await updateIdentityProvider(db, {
      tenantId: "tenant-a",
      id: provider.id,
      expectedRevision: 1,
      principalId: "admin-a",
      secretsKey: SECRETS_KEY,
      patch: { name: "IdP Two", groupClaim: "roles" },
    });
    expect(rev2.revision).toBe(2);
    const rev3 = await updateIdentityProvider(db, {
      tenantId: "tenant-a",
      id: provider.id,
      expectedRevision: 2,
      principalId: "admin-a",
      secretsKey: SECRETS_KEY,
      patch: { clientSecret: "secret-2" },
    });
    expect(rev3.revision).toBe(3);

    await updateIdentityGroupMapping(db, {
      tenantId: "tenant-a",
      id: mapping.id,
      principalId: "admin-a",
      patch: { grants: ["tools:write"] },
    });
    const mappingsBeforeRollback = await listIdentityGroupMappings(db, "tenant-a", {
      providerId: provider.id,
    });
    expect(mappingsBeforeRollback[0]?.grants).toEqual(["tools:write"]);

    const rolledBack = await rollbackIdentityProvider(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      revision: 2,
      principalId: "admin-a",
    });
    expect(rolledBack.revision).toBe(4);
    expect(rolledBack.name).toBe("IdP Two");
    expect(rolledBack.groupClaim).toBe("roles");
    expect(rolledBack.hasClientSecret).toBe(true);
    const mappingsAfterRollback = await listIdentityGroupMappings(db, "tenant-a", {
      providerId: provider.id,
    });
    expect(mappingsAfterRollback).toHaveLength(1);
    expect(mappingsAfterRollback[0]?.grants).toEqual(["tools:read"]);

    const stored = await db.one<{ client_secret_encrypted: string }>(
      `select client_secret_encrypted from identity_providers where id = $1`,
      [provider.id],
    );
    expect(decryptUiSecret(SECRETS_KEY, stored!.client_secret_encrypted)).toBe("secret-2");

    const revisions = await listIdentityProviderRevisions(db, "tenant-a", provider.id);
    expect(revisions.map((entry) => entry.revision)).toEqual([1, 2, 3, 4]);
    expect(JSON.stringify(revisions)).not.toContain("secret-1");
    expect(JSON.stringify(revisions)).not.toContain("secret-2");
    expect(revisions[3]?.snapshot.provider.name).toBe("IdP Two");

    idpState.clientSecret = "secret-2";
    registerLogin("code-erin", "token-erin", {
      subject: "erin-sub",
      name: "Erin",
      groups: ["engineering"],
    });
    const login = await exchangeFederatedLogin(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      code: "code-erin",
      secretsKey: SECRETS_KEY,
    });
    expect(login.subject).toBe("erin-sub");
    expect(login.role).toBe("user");

    await expect(
      rollbackIdentityProvider(db, {
        tenantId: "tenant-a",
        providerId: provider.id,
        revision: 999,
        principalId: "admin-a",
      }),
    ).rejects.toMatchObject({ status: 404, code: "IDENTITY_PROVIDER_REVISION_NOT_FOUND" });
    await expect(
      rollbackIdentityProvider(db, {
        tenantId: "tenant-b",
        providerId: provider.id,
        revision: 2,
        principalId: "admin-b",
      }),
    ).rejects.toMatchObject({ status: 404, code: "IDENTITY_PROVIDER_NOT_FOUND" });

    await expect(
      createIdentityProvider(db, {
        tenantId: "tenant-a",
        principalId: "admin-a",
        name: "IdP Other",
        tokenEndpoint: `${mockBaseUrl}/token`,
        userinfoEndpoint: `${mockBaseUrl}/userinfo`,
        clientId: CLIENT_ID,
      }),
    ).resolves.toMatchObject({ revision: 1 });

    const rollbackToEmpty = await rollbackIdentityProvider(db, {
      tenantId: "tenant-a",
      providerId: provider.id,
      revision: 1,
      principalId: "admin-a",
    });
    expect(rollbackToEmpty.name).toBe("IdP One");
    expect(rollbackToEmpty.revision).toBe(5);
    expect(
      await listIdentityGroupMappings(db, "tenant-a", { providerId: provider.id }),
    ).toEqual([]);
    expect(await authenticate(db, `Bearer ${login.token}`)).toBeUndefined();
  });
});
