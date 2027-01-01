import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import { buildApp } from "../apps/api/src/app.js";
import { LocalWorker } from "../apps/worker/src/worker.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import {
  configFromEnv,
  type ServerConfig,
} from "../packages/core/src/config.js";
import { LocalRunExecutor } from "../packages/core/src/executor.js";
import { encryptUiSecret } from "../packages/core/src/ui-auth.js";
import {
  EntitlementError,
  managedLimit,
  type ManagedEntitlementSnapshot,
} from "../packages/core/src/managed-entitlements.js";
import {
  defaultChannelUsageLimits,
  dispatchDueChannelOutboundDeliveries,
  processDueChannelInboundEvents,
  recordVerifiedInboundEvent,
} from "../packages/core/src/channels/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for managed entitlement tests");

const API_KEY = "managed-entitlement-key";
const SECRETS_KEY = "managed-entitlement-test-secrets-key";
const TENANT_ID = "tenant-entitlements";
const WORKSPACE_ID = "ws-entitlement-test";

interface MockSnapshot {
  version: 1;
  accountId: string;
  product: string;
  tenantId: string;
  revision: string;
  access: "active" | "trialing" | "grace" | "read_only" | "none";
  plan: { key: string; name: string; version: number } | null;
  subscription: Record<string, unknown> | null;
  features: Record<string, boolean>;
  limits: Record<string, string | number | null>;
  meters: Record<string, { used: string; limit: string | null }>;
  credits: {
    balance: string;
    reserved: string;
    available: string;
    currency: string;
  };
  issuedAt: string;
  expiresAt: string;
}

function makeSnapshot(overrides: Partial<MockSnapshot> = {}): MockSnapshot {
  const now = new Date();
  return {
    version: 1,
    accountId: "acct-1",
    product: "agents",
    tenantId: WORKSPACE_ID,
    revision: `rev-${now.getTime()}`,
    access: "active",
    plan: { key: "kasitek-pro", name: "Pro", version: 1 },
    subscription: null,
    features: {
      "agents.feature.manage": true,
      "agents.feature.handoff": true,
      "agents.feature.assignment": true,
      "agents.feature.analytics": true,
      "agents.feature.branding": true,
      "agents.feature.web_search": true,
    },
    limits: {
      "limit.agent_count": 3,
      "limit.agent_channels": 3,
      "limit.crawl_pages": 500,
      "platform.limit.seats": 10,
    },
    meters: {},
    credits: { balance: "0", reserved: "0", available: "0", currency: "USD" },
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
    ...overrides,
  };
}

interface MockCloud {
  baseUrl: string;
  snapshot: MockSnapshot;
  configured: boolean;
  managed: boolean;
  workspaceId: string;
  calls: Array<{ path: string; authorization: string | null; payload: Record<string, unknown> }>;
  close: () => Promise<void>;
}

let db: Database;
let app: FastifyInstance | null = null;
let cloud: MockCloud | null = null;
let modelAdapter: ReturnType<typeof createScriptedModelAdapter> | null = null;

async function startMockCloud(): Promise<MockCloud> {
  const state: MockCloud = {
    baseUrl: "",
    snapshot: makeSnapshot(),
    configured: true,
    managed: true,
    workspaceId: WORKSPACE_ID,
    calls: [],
    close: async () => undefined,
  };
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
    const raw = Buffer.concat(chunks).toString("utf8");
    let payload: Record<string, unknown>;
    try {
      payload = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      payload = {};
    }
    state.calls.push({
      path: request.url ?? "",
      authorization: request.headers.authorization ?? null,
      payload,
    });
    if (request.method !== "POST" || (request.url ?? "").split("?")[0] !== "/v1/entitlements/snapshot") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "not found" } }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        configured: state.configured,
        managed: state.managed,
        workspaceId: state.workspaceId,
        snapshot: state.snapshot,
        token: "header.payload.signature",
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  state.baseUrl = `http://127.0.0.1:${address.port}`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  return state;
}

function serverConfig(cloudUrl: string): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: API_KEY,
    tenantId: TENANT_ID,
    principalId: "principal-entitlements",
    executionMode: "inline",
    model: { apiKey: "", model: "scripted", mode: "deterministic" },
    workerId: "managed-entitlements-test",
    rateLimitPerMinute: 100_000,
    rateLimitStore: "memory",
    maxConcurrentRequests: 200,
    maxRequestsPerSocket: 1_000,
    requestTimeoutMs: 30_000,
    dbPoolMax: 10,
    registrationMode: "invite",
    publicBaseUrl: "http://127.0.0.1:3100",
    secretsKey: SECRETS_KEY,
    managedEntitlements: { endpointUrl: cloudUrl },
  };
}

async function buildTestApp(config: ServerConfig): Promise<FastifyInstance> {
  if (app) await app.close();
  modelAdapter = createScriptedModelAdapter(
    Array.from({ length: 20 }, (_, index) => ({ content: `ok ${index}` })),
  );
  app = buildApp({
    db,
    config,
    modelFactory: () => modelAdapter!,
  });
  await app.ready();
  return app;
}

async function api(
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, any>; text: string }> {
  const response = await app!.inject({
    method,
    url,
    headers: { authorization: `Bearer ${API_KEY}`, ...headers },
    ...(body !== undefined ? { payload: body } : {}),
  });
  return { status: response.statusCode, json: response.json() as Record<string, any>, text: response.body };
}

async function activatePairing(cloudUrl: string): Promise<void> {
  const created = await api("POST", "/v1/pairing/requests", {
    cloudIssuer: cloudUrl,
    cloudWorkspaceId: WORKSPACE_ID,
    serverUrl: "http://127.0.0.1:3100",
    product: "nexus",
    permissions: ["agents:read", "agents:write", "sessions:write", "sessions:read", "runs:read"],
  });
  expect(created.status).toBe(201);
  const pairingId = String(created.json.pairing.id);
  expect(typeof created.json.serverId).toBe("string");
  await db.query(
    `update nexus_pairings
     set status = 'active', activated_at = now(), code_used_at = now()
     where id = $1`,
    [pairingId],
  );
}

async function createAgent(name = "Managed agent"): Promise<string> {
  const created = await api("POST", "/v1/agents", {
    name,
    config: { instructions: "Help the customer.", model: { model: "scripted" } },
  });
  expect(created.status).toBe(200);
  expect(created.json.error).toBeUndefined();
  return String(created.json.id);
}

beforeAll(async () => {
  db = createDatabase(databaseUrl, 4);
  await migrate(db);
});

beforeEach(async () => {
  if (app) {
    await app.close();
    app = null;
  }
  if (cloud) {
    await cloud.close();
    cloud = null;
  }
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: TENANT_ID,
    tenantName: "Entitlement tenant",
    principalId: "principal-entitlements",
    role: "admin",
    apiKey: API_KEY,
  });
  cloud = await startMockCloud();
  await buildTestApp(serverConfig(cloud.baseUrl));
  await activatePairing(cloud.baseUrl);
});

afterEach(async () => {
  if (app) {
    await app.close();
    app = null;
  }
  if (cloud) {
    await cloud.close();
    cloud = null;
  }
});

afterAll(async () => {
  if (db) await db.pool.end();
});

describe("Nexus managed entitlements", () => {
  it("fetches the signed product snapshot using a paired server assertion", async () => {
    expect(await createAgent("Snapshot agent")).toBeTruthy();
    expect(cloud!.calls.length).toBeGreaterThan(0);
    const call = cloud!.calls[0]!;
    expect(call.path).toBe("/v1/entitlements/snapshot");
    expect(call.authorization).toMatch(/^NexusServer\s+\S+$/);
    const assertion = call.authorization!.replace(/^NexusServer\s+/, "");
    const payload = JSON.parse(
      Buffer.from(assertion.split(".")[1]!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(payload).toMatchObject({
      type: "nexus-entitlement-request",
      product: "nexus",
      cloudWorkspaceId: WORKSPACE_ID,
    });
  });

  it("enforces the agent count atomically with PostgreSQL contention and allows recovery after upgrade", async () => {
    cloud!.snapshot = makeSnapshot({
      limits: { ...makeSnapshot().limits, "limit.agent_count": 1 },
    });
    await api("GET", "/v1/agents");
    const [first, second] = await Promise.all([
      api("POST", "/v1/agents", {
        name: "Concurrent A",
        config: { instructions: "Help.", model: { model: "scripted" } },
      }),
      api("POST", "/v1/agents", {
        name: "Concurrent B",
        config: { instructions: "Help.", model: { model: "scripted" } },
      }),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([200, 403]);
    const denied = first.status === 403 ? first : second;
    expect(denied.json.error.code).toBe("BILLING_LIMIT_REACHED");
    expect(denied.json.error.details).toMatchObject({
      limitKey: "limit.agent_count",
      limit: 1,
      increment: 1,
    });
    const count = await db.one<{ count: string }>(
      `select count(*)::text as count from agents where tenant_id = $1`,
      [TENANT_ID],
    );
    expect(count?.count).toBe("1");

    cloud!.snapshot = makeSnapshot({
      revision: "rev-upgraded",
      limits: { ...makeSnapshot().limits, "limit.agent_count": 2 },
    });
    expect(await createAgent("After upgrade")).toBeTruthy();
    const upgraded = await db.one<{ count: string }>(
      `select count(*)::text as count from agents where tenant_id = $1`,
      [TENANT_ID],
    );
    expect(upgraded?.count).toBe("2");
  });

  it("denies direct execution after downgrade/read-only and restores the completed route after upgrade", async () => {
    const agentId = await createAgent("Execution agent");
    const created = await api("POST", "/v1/sessions", {
      agentId,
      message: "hello",
    });
    expect(created.status).toBe(200);
    expect(created.json.error).toBeUndefined();
    const sessionId = String(created.json.sessionId ?? created.json.id);
    const sid = await db.one<{ session_id: string }>(
      `select session_id from sessions where tenant_id = $1 order by created_at desc limit 1`,
      [TENANT_ID],
    );
    const activeSessionId = sid?.session_id ?? sessionId;
    const callsBefore = modelAdapter!.calls.length;
    expect(callsBefore).toBeGreaterThan(0);

    cloud!.snapshot = makeSnapshot({
      revision: "rev-downgraded-read-only",
      access: "read_only",
    });
    const denied = await api("POST", `/v1/sessions/${activeSessionId}/messages`, {
      content: "blocked after downgrade",
      clientRequestId: "denied-request-1",
    });
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe("BILLING_READ_ONLY");
    expect(modelAdapter!.calls.length).toBe(callsBefore);

    const deniedCreate = await api("POST", "/v1/sessions", {
      agentId,
      message: "also blocked",
    });
    expect(deniedCreate.status).toBe(403);
    expect(modelAdapter!.calls.length).toBe(callsBefore);

    const deniedTick = await api("POST", "/v1/workflow-triggers/tick", {});
    expect(deniedTick.status).toBe(403);
    expect(deniedTick.json.error.code).toBe("BILLING_READ_ONLY");
    expect(modelAdapter!.calls.length).toBe(callsBefore);

    cloud!.snapshot = makeSnapshot({ revision: "rev-restored" });
    const restored = await api("POST", `/v1/sessions/${activeSessionId}/messages`, {
      content: "works again",
      clientRequestId: "restored-request-1",
    });
    expect(restored.status).toBe(200);
    expect(restored.json.error).toBeUndefined();
    expect(modelAdapter!.calls.length).toBeGreaterThan(callsBefore);
  });

  it("enforces channel count atomically and honors branding feature denial and downgrade projection", async () => {
    cloud!.snapshot = makeSnapshot({
      limits: {
        ...makeSnapshot().limits,
        "limit.agent_channels": 1,
      },
    });
    const agentId = await createAgent("Channel agent");
    await api("GET", "/v1/agents");
    const [first, second] = await Promise.all([
      api("POST", `/v1/agents/${agentId}/channels`, { kind: "website", name: "Site A" }),
      api("POST", `/v1/agents/${agentId}/channels`, { kind: "website", name: "Site B" }),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([201, 403]);
    const denied = first.status === 403 ? first : second;
    expect(denied.json.error.code).toBe("BILLING_LIMIT_REACHED");
    expect(denied.json.error.details).toMatchObject({
      limitKey: "limit.agent_channels",
      limit: 1,
    });
    const count = await db.one<{ count: string }>(
      `select count(*)::text as count from agent_channels where tenant_id = $1`,
      [TENANT_ID],
    );
    expect(count?.count).toBe("1");

    cloud!.snapshot = makeSnapshot({
      revision: "rev-branding-off",
      features: {
        ...makeSnapshot().features,
        "agents.feature.branding": false,
      },
      limits: { ...makeSnapshot().limits, "limit.agent_channels": 5 },
    });
    const deniedBranding = await api("POST", `/v1/agents/${agentId}/channels`, {
      kind: "website",
      name: "White label attempt",
      appearance: { showBranding: false },
    });
    expect(deniedBranding.status).toBe(403);
    expect(deniedBranding.json.error.code).toBe("BILLING_PLAN_REQUIRED");

    cloud!.snapshot = makeSnapshot({ revision: "rev-branding-on" });
    const deployed = await api("POST", `/v1/agents/${agentId}/deploy`, {});
    expect(deployed.status).toBe(200);
    const agentScope = await db.one<{ project_id: string | null; environment_id: string | null }>(
      `select project_id, environment_id from agents where id = $1`,
      [agentId],
    );
    await db.query(
      `insert into environment_pointers(
         id, tenant_id, project_id, environment_id, agent_id, deployment_id, revision
       ) values ($1, $2, $3, $4, $5, $6, 1)`,
      [
        `pointer_${agentId}`,
        TENANT_ID,
        agentScope?.project_id ?? null,
        agentScope?.environment_id ?? null,
        agentId,
        String(deployed.json.id),
      ],
    );
    const whiteLabel = await api("POST", `/v1/agents/${agentId}/channels`, {
      kind: "website",
      name: "White label",
      appearance: { showBranding: false },
      allowedOrigins: ["https://example.com"],
    });
    expect(whiteLabel.status).toBe(201);
    const publicKey = String(whiteLabel.json.channel.publicKey);
    const served = await api(
      "GET",
      `/v1/public/widgets/${publicKey}/config`,
      undefined,
      { origin: "https://example.com" },
    );
    expect(served.status).toBe(200);
    expect(served.json.appearance.showBranding).toBe(false);

    cloud!.snapshot = makeSnapshot({
      revision: "rev-branding-downgraded",
      features: {
        ...makeSnapshot().features,
        "agents.feature.branding": false,
      },
    });
    const projected = await api(
      "GET",
      `/v1/public/widgets/${publicKey}/config`,
      undefined,
      { origin: "https://example.com" },
    );
    expect(projected.status).toBe(200);
    expect(projected.json.appearance.showBranding).toBe(true);

    cloud!.snapshot = makeSnapshot({
      revision: "rev-read-only-widget",
      access: "read_only",
    });
    const readOnlyConfig = await api(
      "GET",
      `/v1/public/widgets/${publicKey}/config`,
      undefined,
      { origin: "https://example.com" },
    );
    expect(readOnlyConfig.status).toBe(200);
    expect(readOnlyConfig.json.available).toBe(false);
    expect(readOnlyConfig.json.reason).toBe("BILLING_READ_ONLY");

    cloud!.snapshot = makeSnapshot({ revision: "rev-branding-restored" });
    const restored = await api(
      "GET",
      `/v1/public/widgets/${publicKey}/config`,
      undefined,
      { origin: "https://example.com" },
    );
    expect(restored.status).toBe(200);
    expect(restored.json.appearance.showBranding).toBe(false);
  });

  it("fails closed when configured is false, snapshots are stale or identity does not match", async () => {
    cloud!.configured = false;
    const notConfigured = await api("POST", "/v1/agents", {
      name: "Configured false agent",
      config: { instructions: "Help.", model: { model: "scripted" } },
    });
    expect(notConfigured.status).toBe(503);
    expect(notConfigured.json.error.code).toBe("ENTITLEMENTS_NOT_CONFIGURED");
    const afterNotConfigured = await db.one<{ count: string }>(
      `select count(*)::text as count from agents where tenant_id = $1`,
      [TENANT_ID],
    );
    expect(afterNotConfigured?.count).toBe("0");

    cloud!.configured = true;
    cloud!.snapshot = makeSnapshot({
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
    });
    const stale = await api("POST", "/v1/agents", {
      name: "Stale agent",
      config: { instructions: "Help.", model: { model: "scripted" } },
    });
    expect(stale.status).toBe(503);
    expect(stale.json.error.code).toBe("ENTITLEMENTS_STALE");

    cloud!.snapshot = makeSnapshot({ tenantId: "ws-another-workspace" });
    const wrongTenant = await api("POST", "/v1/agents", {
      name: "Wrong tenant agent",
      config: { instructions: "Help.", model: { model: "scripted" } },
    });
    expect(wrongTenant.status).toBe(503);
    expect(wrongTenant.json.error.code).toBe("ENTITLEMENTS_INVALID");

    cloud!.snapshot = makeSnapshot({ product: "growth" });
    const wrongProduct = await api("POST", "/v1/agents", {
      name: "Wrong product agent",
      config: { instructions: "Help.", model: { model: "scripted" } },
    });
    expect(wrongProduct.status).toBe(503);
    expect(wrongProduct.json.error.code).toBe("ENTITLEMENTS_INVALID");

    cloud!.snapshot = makeSnapshot();
    cloud!.workspaceId = "ws-other-envelope";
    const wrongWorkspace = await api("POST", "/v1/agents", {
      name: "Wrong workspace agent",
      config: { instructions: "Help.", model: { model: "scripted" } },
    });
    expect(wrongWorkspace.status).toBe(503);
    expect(wrongWorkspace.json.error.code).toBe("ENTITLEMENTS_INVALID");
    const finalCount = await db.one<{ count: string }>(
      `select count(*)::text as count from agents where tenant_id = $1`,
      [TENANT_ID],
    );
    expect(finalCount?.count).toBe("0");
  });

  it("treats a missing hard limit as invalid, an explicit null as unlimited and zero as zero", async () => {
    const base = makeSnapshot();
    const missingLimits = { ...base.limits };
    delete missingLimits["limit.agent_count"];
    cloud!.snapshot = makeSnapshot({ limits: missingLimits });
    const missing = await api("POST", "/v1/agents", {
      name: "Missing limit agent",
      config: { instructions: "Help.", model: { model: "scripted" } },
    });
    expect(missing.status).toBe(503);
    expect(missing.json.error.code).toBe("ENTITLEMENTS_INVALID");
    expect(missing.json.error.details).toMatchObject({ limitKey: "limit.agent_count" });

    const snapshot = base as unknown as ManagedEntitlementSnapshot;
    expect(() => managedLimit(snapshot, "limit.agent_count_missing")).toThrow(EntitlementError);
    expect(managedLimit({ ...snapshot, limits: { ...snapshot.limits, "limit.agent_count": null } }, "limit.agent_count")).toBeNull();
    expect(managedLimit({ ...snapshot, limits: { ...snapshot.limits, "limit.agent_count": 0 } }, "limit.agent_count")).toBe(0);

    cloud!.snapshot = makeSnapshot({
      limits: { ...makeSnapshot().limits, "limit.agent_count": null },
    });
    const unlimited = await api("POST", "/v1/agents", {
      name: "Unlimited agent",
      config: { instructions: "Help.", model: { model: "scripted" } },
    });
    expect(unlimited.status).toBe(200);

    cloud!.snapshot = makeSnapshot({
      limits: { ...makeSnapshot().limits, "limit.agent_count": 0 },
    });
    const zero = await api("POST", "/v1/agents", {
      name: "Zero limit agent",
      config: { instructions: "Help.", model: { model: "scripted" } },
    });
    expect(zero.status).toBe(403);
    expect(zero.json.error.code).toBe("BILLING_LIMIT_REACHED");
    expect(zero.json.error.details).toMatchObject({ limit: 0 });
    const count = await db.one<{ count: string }>(
      `select count(*)::text as count from agents where tenant_id = $1`,
      [TENANT_ID],
    );
    expect(count?.count).toBe("1");
  });

  it("gates connected channel inbound/outbound work and worker execution after downgrade", async () => {
    const projectId = "project-channel-ent";
    const environmentId = "env-channel-ent";
    const agentId = "agent-channel-ent";
    const versionId = "version-channel-ent";
    const deploymentId = "deployment-channel-ent";
    const channelId = "channel-ent-telegram";
    await db.query(
      `insert into projects(id, tenant_id, name) values ($1, $2, 'Project channel')`,
      [projectId, TENANT_ID],
    );
    await db.query(
      `insert into environments(id, tenant_id, project_id, name) values ($1, $2, $3, 'Live')`,
      [environmentId, TENANT_ID, projectId],
    );
    await db.query(
      `insert into agents(id, tenant_id, name, project_id, environment_id)
       values ($1, $2, 'Channel agent', $3, $4)`,
      [agentId, TENANT_ID, projectId, environmentId],
    );
    await db.query(
      `insert into agent_versions(id, agent_id, version, config, config_hash, published)
       values ($1, $2, 1, $3::jsonb, 'hash-channel-ent', true)`,
      [
        versionId,
        agentId,
        JSON.stringify({ instructions: "Help.", model: { model: "scripted" } }),
      ],
    );
    await db.query(
      `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
       values ($1, $2, $3, $4, 'Live', $5, $6)`,
      [deploymentId, TENANT_ID, agentId, versionId, projectId, environmentId],
    );
    await db.query(
      `insert into environment_pointers(
         id, tenant_id, project_id, environment_id, agent_id, deployment_id, revision
       ) values ('pointer-channel-ent', $1, $2, $3, $4, $5, 1)`,
      [TENANT_ID, projectId, environmentId, agentId, deploymentId],
    );
    const channelConfig = {
      allowedOrigins: [],
      limits: defaultChannelUsageLimits,
      routing: { kind: "telegram", botId: "12345" },
    };
    await db.query(
      `insert into agent_channels(
         id, tenant_id, project_id, environment_id, agent_id, kind, name, status,
         public_key, revision, config_json, credentials_encrypted, webhook_secret_hash
       ) values ($1, $2, $3, $4, $5, 'telegram', 'Telegram', 'active',
                 'wk_channel_ent', 1, $6::jsonb, $7, null)`,
      [
        channelId,
        TENANT_ID,
        projectId,
        environmentId,
        agentId,
        JSON.stringify(channelConfig),
        encryptUiSecret(SECRETS_KEY, JSON.stringify({ botToken: "12345:bot-token" })),
      ],
    );
    const inboundEvent = (eventId: string) => ({
      kind: "message",
      assetId: "12345",
      eventId,
      externalConversationId: "777",
      senderId: "777",
      providerMessageId: `msg-${eventId}`,
      occurredAt: new Date().toISOString(),
      text: `hello ${eventId}`,
      attachments: [],
      echo: false,
    });
    const config = serverConfig(cloud!.baseUrl);
    const model = createScriptedModelAdapter(
      Array.from({ length: 10 }, (_, index) => ({ content: `reply ${index}` })),
    );
    const executor = new LocalRunExecutor({
      db,
      config,
      modelFactory: () => model,
    });
    const worker = new LocalWorker(db, executor, "entitlement-worker");

    await recordVerifiedInboundEvent(db, {
      channelId,
      tenantId: TENANT_ID,
      event: inboundEvent("evt-denied-inbound") as never,
    });
    cloud!.snapshot = makeSnapshot({
      revision: "rev-channel-read-only",
      access: "read_only",
    });
    const deniedInbound = await processDueChannelInboundEvents(db, { config });
    expect(deniedInbound.skipped).toBe(1);
    expect(deniedInbound.queued).toBe(0);
    const deniedEvent = await db.one<{ error_code: string }>(
      `select error_code from channel_delivery_events
       where channel_id = $1 and direction = 'inbound' and external_event_id = 'evt-denied-inbound'`,
      [channelId],
    );
    expect(deniedEvent?.error_code).toBe("BILLING_READ_ONLY");
    expect(model.calls.length).toBe(0);

    cloud!.snapshot = makeSnapshot({ revision: "rev-channel-active" });
    await recordVerifiedInboundEvent(db, {
      channelId,
      tenantId: TENANT_ID,
      event: inboundEvent("evt-queued") as never,
    });
    const queued = await processDueChannelInboundEvents(db, { config });
    expect(queued.queued).toBe(1);
    const queuedEvent = await db.one<{ run_id: string | null }>(
      `select run_id from channel_delivery_events
       where channel_id = $1 and direction = 'inbound' and external_event_id = 'evt-queued'`,
      [channelId],
    );
    expect(queuedEvent?.run_id).toBeTruthy();

    cloud!.snapshot = makeSnapshot({
      revision: "rev-channel-worker-read-only",
      access: "read_only",
    });
    expect(await worker.runOnce()).toBe(true);
    const blockedRun = await db.one<{ status: string; error: { code?: string } | null }>(
      `select status, error from runs where id = $1`,
      [queuedEvent!.run_id],
    );
    expect(blockedRun?.status).toBe("failed");
    expect(blockedRun?.error?.code).toBe("BILLING_READ_ONLY");
    expect(model.calls.length).toBe(0);
    const deadJob = await db.one<{ status: string; last_error: string | null }>(
      `select status, last_error from outbox_jobs where run_id = $1`,
      [queuedEvent!.run_id],
    );
    expect(deadJob).toMatchObject({ status: "dead", last_error: "BILLING_READ_ONLY" });

    cloud!.snapshot = makeSnapshot({ revision: "rev-channel-recovered" });
    await recordVerifiedInboundEvent(db, {
      channelId,
      tenantId: TENANT_ID,
      event: inboundEvent("evt-recovered") as never,
    });
    const recovered = await processDueChannelInboundEvents(db, { config });
    expect(recovered.queued).toBe(1);
    expect(await worker.runOnce()).toBe(true);
    const recoveredEvent = await db.one<{ run_id: string | null }>(
      `select run_id from channel_delivery_events
       where channel_id = $1 and direction = 'inbound' and external_event_id = 'evt-recovered'`,
      [channelId],
    );
    const completedRun = await db.one<{ status: string }>(
      `select status from runs where id = $1`,
      [recoveredEvent!.run_id],
    );
    expect(completedRun?.status).toBe("completed");
    expect(model.calls.length).toBeGreaterThan(0);
    const outbound = await db.one<{ id: string; status: string }>(
      `select id, status from channel_delivery_events
       where tenant_id = $1 and channel_id = $2 and direction = 'outbound' and run_id = $3`,
      [TENANT_ID, channelId, recoveredEvent!.run_id],
    );
    expect(outbound?.status).toBe("pending");

    cloud!.snapshot = makeSnapshot({
      revision: "rev-channel-outbound-read-only",
      access: "read_only",
    });
    let sendCalls = 0;
    const outboundResult = await dispatchDueChannelOutboundDeliveries(db, {
      config,
      secretsKey: SECRETS_KEY,
      send: async () => {
        sendCalls += 1;
        return { providerMessageId: "should-not-send", status: "accepted" };
      },
    });
    expect(sendCalls).toBe(0);
    expect(outboundResult.cancelled).toBe(1);
    const cancelledOutbound = await db.one<{ status: string; error_code: string | null }>(
      `select status, error_code from channel_delivery_events where id = $1`,
      [outbound!.id],
    );
    expect(cancelledOutbound).toMatchObject({
      status: "cancelled",
      error_code: "BILLING_READ_ONLY",
    });
  });
});

describe("managed entitlement config", () => {
  it("requires KASITEK_ENTITLEMENTS_URL on managed paths while keeping standalone and BYOK explicit", () => {
    const base = {
      DATABASE_URL: databaseUrl,
      API_KEY: API_KEY,
    };
    expect(() =>
      configFromEnv({
        ...base,
        KASITEK_INFERENCE_URL: "http://127.0.0.1:4160/v1/inference",
      }),
    ).toThrow(/KASITEK_ENTITLEMENTS_URL is required/);
    expect(() =>
      configFromEnv({
        ...base,
        KASITEK_SEARCH_URL: "http://127.0.0.1:4160/v1/search",
      }),
    ).toThrow(/KASITEK_ENTITLEMENTS_URL is required/);
    expect(() =>
      configFromEnv({
        ...base,
        NEXUS_ENROLL_TOKEN: `nxe_${"a".repeat(40)}`,
        NEXUS_ENROLL_ISSUER: "https://cloud.example.test",
      }),
    ).toThrow(/KASITEK_ENTITLEMENTS_URL is required/);

    const managed = configFromEnv({
      ...base,
      KASITEK_INFERENCE_URL: "https://cloud.example.test/v1/inference",
      KASITEK_SEARCH_URL: "https://cloud.example.test/v1/search",
      KASITEK_ENTITLEMENTS_URL: "https://cloud.example.test",
    });
    expect(managed.managedInference).toEqual({ endpointUrl: "https://cloud.example.test/v1/inference" });
    expect(managed.managedSearch).toEqual({ endpointUrl: "https://cloud.example.test/v1/search" });
    expect(managed.managedEntitlements).toEqual({ endpointUrl: "https://cloud.example.test" });

    const standalone = configFromEnv({
      ...base,
      OPENAI_API_KEY: "sk-byok-explicit",
    });
    expect(standalone.managedEntitlements).toBeUndefined();
    expect(standalone.managedInference).toBeUndefined();
    expect(standalone.managedSearch).toBeUndefined();
  });

  it("parses KASITEK_ENTITLEMENTS_URL as an explicit opt-in", () => {
    const parsed = configFromEnv({
      DATABASE_URL: databaseUrl,
      API_KEY: API_KEY,
      KASITEK_ENTITLEMENTS_URL: "https://cloud.example.test",
    });
    expect(parsed.managedEntitlements).toEqual({ endpointUrl: "https://cloud.example.test" });
    expect(() =>
      configFromEnv({
        DATABASE_URL: databaseUrl,
        API_KEY: API_KEY,
        KASITEK_ENTITLEMENTS_URL: "http://cloud.example.test",
      }),
    ).toThrow(/https/);
  });
});
