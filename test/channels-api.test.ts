import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import { websiteWidgetPreviewScript } from "../packages/core/src/channels/website/widget.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for channel API tests");

const PUBLIC_BASE_URL = "https://agents.example.test";

let db: Database;
let app: FastifyInstance;

const baseConfig: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "deterministic", mode: "deterministic" },
  workerId: "channels-api-worker",
  rateLimitPerMinute: 20_000,
  registrationMode: "invite",
  secretsKey: "channels-api-test-secrets-key-32chars",
  publicBaseUrl: PUBLIC_BASE_URL,
};

const scopeA = { "x-project-id": "project-a", "x-environment-id": "env-a" };
const scopeAOther = { "x-project-id": "project-other", "x-environment-id": "env-other" };
const scopeB = { "x-project-id": "project-b", "x-environment-id": "env-b" };

async function startApp(overrides: Partial<ServerConfig> = {}) {
  if (app) await app.close();
  app = buildApp({
    db,
    config: { ...baseConfig, ...overrides },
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
  const body =
    contentType.includes("json") && response.body
      ? (JSON.parse(response.body) as Record<string, any>)
      : null;
  return {
    status: response.statusCode,
    headers: response.headers,
    body,
    raw: response.body,
  };
}

async function seedWorkspaces() {
  await db.query(
    `insert into projects(id, tenant_id, name) values
       ('project-a', 'tenant-a', 'Project A'),
       ('project-other', 'tenant-a', 'Other Project'),
       ('project-b', 'tenant-b', 'Tenant B Project')`,
  );
  await db.query(
    `insert into environments(id, tenant_id, project_id, name) values
       ('env-a', 'tenant-a', 'project-a', 'Live'),
       ('env-other', 'tenant-a', 'project-other', 'Live'),
       ('env-b', 'tenant-b', 'project-b', 'Live')`,
  );
  await db.query(
    `insert into agents(id, tenant_id, name, project_id, environment_id) values
       ('agent-a', 'tenant-a', 'Support agent', 'project-a', 'env-a'),
       ('agent-other', 'tenant-a', 'Other agent', 'project-other', 'env-other'),
       ('agent-b', 'tenant-b', 'Tenant B agent', 'project-b', 'env-b')`,
  );
}

async function deployAgentA() {
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash, published)
     values ('version-a', 'agent-a', 1, '{"instructions":"help"}', 'hash-a', true)`,
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
     values ('deployment-a', 'tenant-a', 'agent-a', 'version-a', 'Live', 'project-a', 'env-a')`,
  );
  await db.query(
    `insert into environment_pointers(
       id, tenant_id, project_id, environment_id, agent_id, deployment_id, revision
     ) values ('pointer-a', 'tenant-a', 'project-a', 'env-a', 'agent-a', 'deployment-a', 1)`,
  );
}

async function createWebsiteChannel(
  body: Record<string, unknown> = {
    kind: "website",
    name: "Support site",
    allowedOrigins: ["https://example.com"],
  },
  options: { key?: string; headers?: Record<string, string>; agentId?: string } = {},
) {
  const response = await request(
    "POST",
    `/v1/agents/${options.agentId ?? "agent-a"}/channels`,
    body,
    { key: options.key ?? "test-key", headers: options.headers ?? scopeA },
  );
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response;
}

beforeAll(() => {
  db = createDatabase(databaseUrl, 4);
});

beforeEach(async () => {
  if (app) await app.close();
  await migrate(db);
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-reader",
    role: "user",
    grants: ["agents:read"],
    apiKey: "reader-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Beta",
    principalId: "principal-b",
    role: "admin",
    grants: ["*"],
    apiKey: "tenant-b-key",
  });
  await seedWorkspaces();
  await startApp();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("channel management API (Phase 1A)", () => {
  it("serves an authenticated, scoped catalogue of implemented channels only", async () => {
    const unauthenticated = await request("GET", "/v1/channels/catalogue", undefined, { key: null });
    expect(unauthenticated.status).toBe(401);

    const catalogue = await request("GET", "/v1/channels/catalogue", undefined, {
      headers: scopeA,
    });
    expect(catalogue.status).toBe(200);
    expect(catalogue.body!.kinds).toHaveLength(5);
    expect(catalogue.body!.kinds[0]).toMatchObject({
      kind: "website",
      implemented: true,
      requiresCredentials: false,
      requiresOrigins: true,
      supportsAppearance: true,
    });
    expect(catalogue.body!.kinds.map((entry: any) => entry.kind)).toEqual([
      "website",
      "whatsapp",
      "facebook",
      "instagram",
      "telegram",
    ]);
    expect(catalogue.body!.defaultWebsiteAppearance).toMatchObject({
      accent: "#3730a3",
      title: "Assistant",
      launcherSize: 56,
    });
    expect(catalogue.body!.defaultLimits).toMatchObject({ maxMessageChars: 4000 });
    expect(catalogue.body!.limits.bounds.maxMessageChars).toEqual({
      min: 1,
      max: 32768,
      default: 4000,
    });

    const reader = await request("GET", "/v1/channels/catalogue", undefined, {
      key: "reader-key",
      headers: scopeA,
    });
    expect(reader.status).toBe(200);
  });

  it("serves the management-only website widget preview asset to authorized readers", async () => {
    const unauthenticated = await request("GET", "/v1/channels/preview/widget.js", undefined, {
      key: null,
      headers: scopeA,
    });
    expect(unauthenticated.status).toBe(401);

    const reader = await request("GET", "/v1/channels/preview/widget.js", undefined, {
      key: "reader-key",
      headers: scopeA,
    });
    expect(reader.status).toBe(200);
    expect(String(reader.headers["content-type"])).toContain("application/javascript");
    expect(reader.headers["cache-control"]).toBe("private, no-store");
    expect(reader.headers["x-content-type-options"]).toBe("nosniff");
    expect(reader.raw).toBe(websiteWidgetPreviewScript());
  });

  it("creates, lists, reads, patches with optimistic revision and deletes website channels", async () => {
    const created = await createWebsiteChannel({
      kind: "website",
      name: "  Support site  ",
      appearance: {
        accent: "#065f46",
        title: "Support",
        quickReplies: ["Track my order"],
      },
      allowedOrigins: ["https://Example.com/", "http://localhost:3000", "https://example.com"],
      limits: { maxMessageChars: 2000 },
    });
    expect(created.headers.etag).toBe('"1"');
    expect(created.body!.channel).toMatchObject({
      tenantId: "tenant-a",
      projectId: "project-a",
      environmentId: "env-a",
      agentId: "agent-a",
      kind: "website",
      name: "Support site",
      status: "active",
      revision: 1,
      credentialsConfigured: false,
      readiness: {
        ready: false,
        reason: "AGENT_NOT_DEPLOYED",
        credentialsConfigured: false,
        lastEventAt: null,
      },
    });
    const channel = created.body!.channel;
    expect(channel.publicKey).toMatch(/^wk_/);
    expect(channel.scriptUrl).toBe(
      `${PUBLIC_BASE_URL}/v1/public/widgets/${channel.publicKey}/widget.js`,
    );
    expect(channel.embedSnippet).toBe(
      `<script async src="${channel.scriptUrl}"></script>`,
    );
    expect(channel.webhookUrl).toBeUndefined();
    expect(channel.config.allowedOrigins).toEqual([
      "https://example.com",
      "http://localhost:3000",
    ]);
    expect(channel.config.appearance).toMatchObject({
      title: "Support",
      accent: "#065f46",
      launcherLabel: "Chat",
    });
    expect(channel.config.limits).toMatchObject({
      maxMessageChars: 2000,
      requestsPerMinutePerIp: 60,
    });

    const listed = await request("GET", "/v1/agents/agent-a/channels", undefined, {
      headers: scopeA,
    });
    expect(listed.status).toBe(200);
    expect(listed.body!.channels).toHaveLength(1);
    expect(listed.body!.channels[0]).toMatchObject({
      id: channel.id,
      name: "Support site",
      revision: 1,
    });

    await deployAgentA();
    const ready = await request("GET", `/v1/channels/${channel.id}`, undefined, {
      headers: scopeA,
    });
    expect(ready.status).toBe(200);
    expect(ready.headers.etag).toBe('"1"');
    expect(ready.body!.channel.readiness).toEqual({
      ready: true,
      reason: null,
      credentialsConfigured: false,
      lastEventAt: null,
    });

    const missingRevision = await request(
      "PATCH",
      `/v1/channels/${channel.id}`,
      { status: "paused" },
      { headers: scopeA },
    );
    expect(missingRevision.status).toBe(400);
    expect(missingRevision.body!.error).toMatchObject({
      code: "REVISION_REQUIRED",
      fieldPath: "revision",
    });

    const paused = await request(
      "PATCH",
      `/v1/channels/${channel.id}`,
      { status: "paused", appearance: { title: "Support updated" } },
      { headers: { ...scopeA, "if-match": '"1"' } },
    );
    expect(paused.status, JSON.stringify(paused.body)).toBe(200);
    expect(paused.headers.etag).toBe('"2"');
    expect(paused.body!.channel).toMatchObject({
      revision: 2,
      status: "paused",
      name: "Support site",
      readiness: { ready: false, reason: "CHANNEL_PAUSED" },
    });
    expect(paused.body!.channel.config.appearance.title).toBe("Support updated");
    expect(paused.body!.channel.config.allowedOrigins).toEqual([
      "https://example.com",
      "http://localhost:3000",
    ]);

    const stale = await request(
      "PATCH",
      `/v1/channels/${channel.id}`,
      { revision: 1, name: "Stale name" },
      { headers: scopeA },
    );
    expect(stale.status).toBe(409);
    expect(stale.body!.error).toMatchObject({
      code: "REVISION_CONFLICT",
      details: { currentRevision: 2 },
    });

    const mismatched = await request(
      "PATCH",
      `/v1/channels/${channel.id}`,
      { revision: 2, name: "Mismatch" },
      { headers: { ...scopeA, "if-match": '"1"' } },
    );
    expect(mismatched.status).toBe(400);
    expect(mismatched.body!.error).toMatchObject({
      code: "INVALID_REVISION",
      fieldPath: "If-Match",
    });

    const secret = "channel-write-only-secret-123";
    const resumed = await request(
      "PATCH",
      `/v1/channels/${channel.id}`,
      { revision: 2, status: "active", credentials: { accessToken: secret } },
      { headers: scopeA },
    );
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    expect(resumed.headers.etag).toBe('"3"');
    expect(resumed.body!.channel).toMatchObject({
      revision: 3,
      status: "active",
      credentialsConfigured: true,
      readiness: { ready: true, reason: null, credentialsConfigured: true },
    });
    expect(resumed.raw).not.toContain(secret);
    expect(resumed.body!.channel).not.toHaveProperty("credentials");

    const fetched = await request("GET", `/v1/channels/${channel.id}`, undefined, {
      headers: scopeA,
    });
    expect(fetched.status).toBe(200);
    expect(fetched.raw).not.toContain(secret);
    expect(fetched.body!.channel.credentialsConfigured).toBe(true);

    const deleted = await request("DELETE", `/v1/channels/${channel.id}`, undefined, {
      headers: scopeA,
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ id: channel.id, deleted: true });

    const missing = await request("GET", `/v1/channels/${channel.id}`, undefined, {
      headers: scopeA,
    });
    expect(missing.status).toBe(404);
    const emptyList = await request("GET", "/v1/agents/agent-a/channels", undefined, {
      headers: scopeA,
    });
    expect(emptyList.body!.channels).toEqual([]);
  });

  it("returns structured field errors, enforces permissions and never echoes credentials", async () => {
    const unauthList = await request("GET", "/v1/agents/agent-a/channels", undefined, {
      key: null,
      headers: scopeA,
    });
    expect(unauthList.status).toBe(401);

    const unsupportedKind = await request(
      "POST",
      "/v1/agents/agent-a/channels",
      { kind: "sms" },
      { headers: scopeA },
    );
    expect(unsupportedKind.status).toBe(400);
    expect(unsupportedKind.body!.error).toMatchObject({
      code: "INVALID_CHANNEL_KIND",
      fieldPath: "kind",
      retryable: false,
    });
    const missingRouting = await request(
      "POST",
      "/v1/agents/agent-a/channels",
      { kind: "telegram" },
      { headers: scopeA },
    );
    expect(missingRouting.status).toBe(400);
    expect(missingRouting.body!.error).toMatchObject({
      code: "INVALID_CHANNEL_CONFIG",
      fieldPath: "routing",
      retryable: false,
    });

    const invalidAppearance = await request(
      "POST",
      "/v1/agents/agent-a/channels",
      {
        kind: "website",
        appearance: { accent: "red", launcherSize: 10, quickReplies: ["1", "2", "3", "4", "5", "6"] },
      },
      { headers: scopeA },
    );
    expect(invalidAppearance.status).toBe(400);
    expect(invalidAppearance.body!.error).toMatchObject({
      code: "INVALID_CHANNEL_APPEARANCE",
      fieldPath: "appearance.accent",
      retryable: false,
    });
    expect(
      invalidAppearance.body!.error.details.fieldErrors.map((entry: any) => entry.fieldPath),
    ).toEqual(
      expect.arrayContaining([
        "appearance.accent",
        "appearance.launcherSize",
        "appearance.quickReplies",
      ]),
    );

    const originSecret = "super-secret-password";
    const invalidOrigins = await request(
      "POST",
      "/v1/agents/agent-a/channels",
      {
        kind: "website",
        allowedOrigins: [
          `https://user:${originSecret}@example.com`,
          "http://example.com",
          "https://example.com/path",
          "*",
        ],
      },
      { headers: scopeA },
    );
    expect(invalidOrigins.status).toBe(400);
    expect(invalidOrigins.body!.error).toMatchObject({
      code: "INVALID_CHANNEL_ORIGINS",
      fieldPath: "allowedOrigins[0]",
      retryable: false,
    });
    expect(invalidOrigins.raw).not.toContain(originSecret);
    expect(
      invalidOrigins.body!.error.details.fieldErrors.map((entry: any) => entry.fieldPath),
    ).toEqual([
      "allowedOrigins[0]",
      "allowedOrigins[1]",
      "allowedOrigins[2]",
      "allowedOrigins[3]",
    ]);

    const invalidCredentials = await request(
      "POST",
      "/v1/agents/agent-a/channels",
      { kind: "website", credentials: { accessToken: "" } },
      { headers: scopeA },
    );
    expect(invalidCredentials.status).toBe(400);
    expect(invalidCredentials.body!.error).toMatchObject({
      code: "INVALID_CHANNEL_CREDENTIALS",
      fieldPath: "credentials.accessToken",
      retryable: false,
    });

    const unknownField = await request(
      "POST",
      "/v1/agents/agent-a/channels",
      { kind: "website", config: { appearance: { title: "ok" }, mystery: true } },
      { headers: scopeA },
    );
    expect(unknownField.status).toBe(400);
    expect(unknownField.body!.error).toMatchObject({
      code: "INVALID_CHANNEL_CONFIG",
      fieldPath: "config.mystery",
    });

    const readerCreate = await request(
      "POST",
      "/v1/agents/agent-a/channels",
      { kind: "website" },
      { key: "reader-key", headers: scopeA },
    );
    expect(readerCreate.status).toBe(403);
    expect(readerCreate.body!.error.code).toBe("FORBIDDEN");

    const channelResponse = await createWebsiteChannel();
    const channelId = channelResponse.body!.channel.id as string;
    const readerList = await request("GET", "/v1/agents/agent-a/channels", undefined, {
      key: "reader-key",
      headers: scopeA,
    });
    expect(readerList.status).toBe(200);
    const readerGet = await request("GET", `/v1/channels/${channelId}`, undefined, {
      key: "reader-key",
      headers: scopeA,
    });
    expect(readerGet.status).toBe(200);
    const readerPatch = await request(
      "PATCH",
      `/v1/channels/${channelId}`,
      { revision: 1, name: "Reader edit" },
      { key: "reader-key", headers: scopeA },
    );
    expect(readerPatch.status).toBe(403);
    expect(readerPatch.body!.error.code).toBe("FORBIDDEN");
    const readerDelete = await request("DELETE", `/v1/channels/${channelId}`, undefined, {
      key: "reader-key",
      headers: scopeA,
    });
    expect(readerDelete.status).toBe(403);
    expect(readerDelete.body!.error.code).toBe("FORBIDDEN");
  });

  it("enforces tenant, project, environment and agent scope on channel routes", async () => {
    const created = await createWebsiteChannel();
    const channelId = created.body!.channel.id as string;

    const tenantBGet = await request("GET", `/v1/channels/${channelId}`, undefined, {
      key: "tenant-b-key",
      headers: scopeB,
    });
    expect(tenantBGet.status).toBe(404);
    const tenantBPatch = await request(
      "PATCH",
      `/v1/channels/${channelId}`,
      { revision: 1, name: "Cross tenant" },
      { key: "tenant-b-key", headers: scopeB },
    );
    expect(tenantBPatch.status).toBe(404);
    const tenantBDelete = await request("DELETE", `/v1/channels/${channelId}`, undefined, {
      key: "tenant-b-key",
      headers: scopeB,
    });
    expect(tenantBDelete.status).toBe(404);
    const tenantBList = await request("GET", "/v1/agents/agent-a/channels", undefined, {
      key: "tenant-b-key",
      headers: scopeB,
    });
    expect(tenantBList.status).toBe(404);

    const wrongProjectGet = await request("GET", `/v1/channels/${channelId}`, undefined, {
      headers: scopeAOther,
    });
    expect(wrongProjectGet.status).toBe(404);
    const wrongProjectList = await request("GET", "/v1/agents/agent-a/channels", undefined, {
      headers: scopeAOther,
    });
    expect(wrongProjectList.status).toBe(404);
    const wrongProjectCreate = await request(
      "POST",
      "/v1/agents/agent-a/channels",
      { kind: "website" },
      { headers: scopeAOther },
    );
    expect(wrongProjectCreate.status).toBe(404);

    const otherAgentChannel = await request(
      "POST",
      "/v1/agents/agent-other/channels",
      { kind: "website", allowedOrigins: ["https://other.example"] },
      { headers: scopeAOther },
    );
    expect(otherAgentChannel.status).toBe(201);
    const crossAgentList = await request("GET", "/v1/agents/agent-a/channels", undefined, {
      headers: scopeA,
    });
    expect(crossAgentList.status).toBe(200);
    expect(crossAgentList.body!.channels.map((entry: any) => entry.id)).toEqual([channelId]);

    const owner = await request("GET", `/v1/channels/${channelId}`, undefined, {
      headers: scopeA,
    });
    expect(owner.status).toBe(200);
  });

  it("reports missing origins and an unconfigured public base URL without emitting unsafe snippets", async () => {
    const created = await createWebsiteChannel({
      kind: "website",
      name: "No origins yet",
      allowedOrigins: [],
    });
    const channelId = created.body!.channel.id as string;
    await deployAgentA();

    const missingOrigins = await request("GET", `/v1/channels/${channelId}`, undefined, {
      headers: scopeA,
    });
    expect(missingOrigins.status).toBe(200);
    expect(missingOrigins.body!.channel.readiness).toMatchObject({
      ready: false,
      reason: "MISSING_ORIGINS",
    });

    const configured = await request(
      "PATCH",
      `/v1/channels/${channelId}`,
      { revision: 1, allowedOrigins: ["https://example.com"] },
      { headers: scopeA },
    );
    expect(configured.status, JSON.stringify(configured.body)).toBe(200);
    expect(configured.body!.channel.readiness).toEqual({
      ready: true,
      reason: null,
      credentialsConfigured: false,
      lastEventAt: null,
    });

    await startApp({ publicBaseUrl: undefined });
    const unsetUrl = await request("GET", `/v1/channels/${channelId}`, undefined, {
      headers: scopeA,
    });
    expect(unsetUrl.status).toBe(200);
    expect(unsetUrl.body!.channel.scriptUrl).toBeUndefined();
    expect(unsetUrl.body!.channel.embedSnippet).toBeUndefined();
    expect(unsetUrl.body!.channel.webhookUrl).toBeUndefined();
    expect(unsetUrl.body!.channel.readiness).toMatchObject({
      ready: false,
      reason: "PUBLIC_URL_UNSET",
    });
  });
});
