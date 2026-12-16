import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for Plan 7 private connectivity API tests");

let db: Database;
let app: FastifyInstance;

function configFor(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { apiKey: "", model: "deterministic", mode: "deterministic" },
    workerId: "plan7-connector-api-worker",
    rateLimitPerMinute: 20_000,
    registrationMode: "invite",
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Connector Alpha",
    principalId: "principal-a",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "user-a",
    role: "user",
    grants: [],
    apiKey: "test-key-user",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Connector Beta",
    principalId: "principal-b",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key-b",
  });
  await startApp({ privateConnectivity: { enabled: true } });
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("Plan 7 private connectivity API (AGT-52)", () => {
  it("fails closed when the private connectivity pilot is disabled", async () => {
    await startApp({ privateConnectivity: { enabled: false } });
    const capabilities = await request("GET", "/v1/capabilities");
    expect(capabilities.status).toBe(200);
    expect(capabilities.body!.privateConnectivity).toEqual({ enabled: false, outboundOnly: true });
    const list = await request("GET", "/v1/private-connectors");
    expect(list.status).toBe(403);
    expect(list.body!.error.code).toBe("PRIVATE_CONNECTIVITY_DISABLED");
    const exchange = await request(
      "POST",
      "/v1/connector/exchange",
      { connectorId: "missing", enrollmentToken: "pce_x" },
      { key: null },
    );
    expect(exchange.status).toBe(403);
    expect(exchange.body!.error.code).toBe("PRIVATE_CONNECTIVITY_DISABLED");
  });

  it("enrolls a host outbound-only, bridges only registered capabilities, and fails closed on disconnect/revoke", async () => {
    const created = await request("POST", "/v1/private-connectors", {
      name: "Field Manager connector",
      hostLabel: "field-host-1",
      capabilities: ["availability", "create_job"],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const connector = created.body!.connector;
    const enrollmentToken = created.body!.enrollmentToken as string;
    expect(enrollmentToken.startsWith("pce_")).toBe(true);
    expect(connector).toMatchObject({
      name: "Field Manager connector",
      hostLabel: "field-host-1",
      status: "active",
      revision: 1,
      allowedServices: ["field-manager"],
    });
    expect(connector.capabilities.map((entry: any) => entry.capability).sort()).toEqual([
      "availability",
      "create_job",
    ]);
    expect(JSON.stringify(created.body)).not.toContain("enrollment_token_hash");

    const nonAdmin = await request("GET", "/v1/private-connectors", undefined, { key: "test-key-user" });
    expect(nonAdmin.status).toBe(403);
    const tenantBList = await request("GET", "/v1/private-connectors", undefined, { key: "test-key-b" });
    expect(tenantBList.status).toBe(200);
    expect(tenantBList.body!.connectors).toEqual([]);
    const tenantBGet = await request("GET", `/v1/private-connectors/${connector.id}`, undefined, { key: "test-key-b" });
    expect(tenantBGet.status).toBeGreaterThanOrEqual(400);

    // The host protocol bypasses principal API-key auth and only accepts pcs_ sessions.
    const exchange = await request(
      "POST",
      "/v1/connector/exchange",
      { connectorId: connector.id, enrollmentToken, ttlSeconds: 120 },
      { key: null },
    );
    expect(exchange.status, JSON.stringify(exchange.body)).toBe(200);
    const sessionToken = exchange.body!.sessionToken as string;
    expect(sessionToken.startsWith("pcs_")).toBe(true);
    expect(exchange.body!.session).toMatchObject({ connectorId: connector.id });

    const principalAsConnector = await request("GET", "/v1/connector/session", undefined, {
      key: "test-key",
    });
    expect(principalAsConnector.status).toBeGreaterThanOrEqual(401);
    const noToken = await request("POST", "/v1/connector/heartbeat", {}, { key: null });
    expect(noToken.status).toBe(401);

    const authenticated = await request("GET", "/v1/connector/session", undefined, {
      key: sessionToken,
    });
    expect(authenticated.status, JSON.stringify(authenticated.body)).toBe(200);
    expect(authenticated.body!.connector.id).toBe(connector.id);
    const heartbeat = await request("POST", "/v1/connector/heartbeat", {}, { key: sessionToken });
    expect(heartbeat.status).toBe(200);
    expect(heartbeat.body!.capabilities.map((entry: any) => entry.capability).sort()).toEqual([
      "availability",
      "create_job",
    ]);

    // Invoke bridge: request stays pending in Postgres until the outbound host claims and completes it.
    const invokePromise = request("POST", `/v1/private-connectors/${connector.id}/invoke`, {
      capability: "availability",
      toolName: "availability",
      arguments: { customerId: "customer-a" },
      idempotencyKey: "availability-invocation-1",
      timeoutMs: 5_000,
      pollIntervalMs: 20,
    });
    let claimed: any;
    const claimDeadline = Date.now() + 2_000;
    while (!claimed && Date.now() < claimDeadline) {
      const claim = await request(
        "POST",
        "/v1/connector/invocations/claim",
        { limit: 5, leaseSeconds: 10 },
        { key: sessionToken },
      );
      expect(claim.status, JSON.stringify(claim.body)).toBe(200);
      claimed = claim.body!.invocations[0];
      if (!claimed) await sleep(25);
    }
    expect(claimed, "host should claim the pending invocation").toMatchObject({
      connectorId: connector.id,
      capability: "availability",
      service: "field-manager",
      effect: "read",
      arguments: { customerId: "customer-a" },
      status: "claimed",
    });

    const lease = await request(
      "POST",
      `/v1/connector/invocations/${claimed.id}/heartbeat`,
      { leaseSeconds: 15 },
      { key: sessionToken },
    );
    expect(lease.status).toBe(200);
    expect(lease.body!.invocationId).toBe(claimed.id);

    const resultPayload = { slots: [{ id: "slot-a1", technician: "Ada" }] };
    const completed = await request(
      "POST",
      `/v1/connector/invocations/${claimed.id}/complete`,
      { result: resultPayload },
      { key: sessionToken },
    );
    expect(completed.status, JSON.stringify(completed.body)).toBe(200);
    expect(completed.body).toMatchObject({ status: "completed", result: resultPayload });

    const invoked = await invokePromise;
    expect(invoked.status, JSON.stringify(invoked.body)).toBe(200);
    expect(invoked.body!.output).toEqual(resultPayload);

    // Identical completion is idempotent; conflicting completion fails closed.
    const duplicate = await request(
      "POST",
      `/v1/connector/invocations/${claimed.id}/complete`,
      { result: resultPayload },
      { key: sessionToken },
    );
    expect(duplicate.status).toBe(200);
    expect(duplicate.body!.result).toEqual(resultPayload);
    const conflicting = await request(
      "POST",
      `/v1/connector/invocations/${claimed.id}/complete`,
      { result: { slots: [] } },
      { key: sessionToken },
    );
    expect(conflicting.status).toBe(409);
    expect(conflicting.body!.error.code).toBe("CONNECTOR_RESULT_CONFLICT");

    // Only registered capabilities can be invoked; unknown or ungranted capabilities fail before insert.
    const unknownCapability = await request("POST", `/v1/private-connectors/${connector.id}/invoke`, {
      capability: "delete_job",
      arguments: {},
      timeoutMs: 100,
    });
    expect(unknownCapability.status).toBe(403);
    expect(unknownCapability.body!.error.code).toBe("CONNECTOR_CAPABILITY_NOT_ALLOWED");

    const limited = await request("POST", "/v1/private-connectors", {
      name: "Read-only connector",
      capabilities: ["availability"],
    });
    expect(limited.status).toBe(201);
    const ungranted = await request(
      "POST",
      `/v1/private-connectors/${limited.body!.connector.id}/invoke`,
      { capability: "create_job", arguments: {}, timeoutMs: 100 },
    );
    expect(ungranted.status).toBe(403);
    expect(ungranted.body!.error.code).toBe("CONNECTOR_CAPABILITY_NOT_ALLOWED");
    const unknownDestination = await request("POST", "/v1/private-connectors", {
      name: "Unknown destination",
      capabilities: [{ service: "other-service", capability: "availability" }],
    });
    expect(unknownDestination.status).toBe(400);

    // Disconnect fails closed, enable restores active hosting, and rotation invalidates old sessions.
    const disconnected = await request("POST", `/v1/private-connectors/${connector.id}/disconnect`, {
      reason: "maintenance",
    });
    expect(disconnected.status).toBe(200);
    expect(disconnected.body!.connector.status).toBe("disabled");
    const disabledInvoke = await request("POST", `/v1/private-connectors/${connector.id}/invoke`, {
      capability: "availability",
      arguments: {},
      timeoutMs: 100,
    });
    expect(disabledInvoke.status).toBe(403);
    expect(disabledInvoke.body!.error.code).toBe("CONNECTOR_DISABLED");
    const enabled = await request("POST", `/v1/private-connectors/${connector.id}/enable`, {});
    expect(enabled.status).toBe(200);
    expect(enabled.body!.connector.status).toBe("active");

    const rotated = await request("POST", `/v1/private-connectors/${connector.id}/rotate-enrollment`, {});
    expect(rotated.status).toBe(200);
    expect(rotated.body!.enrollmentToken).not.toBe(enrollmentToken);
    const oldSession = await request("GET", "/v1/connector/session", undefined, { key: sessionToken });
    expect(oldSession.status).toBeGreaterThanOrEqual(401);
    const oldEnrollment = await request(
      "POST",
      "/v1/connector/exchange",
      { connectorId: connector.id, enrollmentToken },
      { key: null },
    );
    expect(oldEnrollment.status).toBe(401);
    const exchangedAgain = await request(
      "POST",
      "/v1/connector/exchange",
      { connectorId: connector.id, enrollmentToken: rotated.body!.enrollmentToken },
      { key: null },
    );
    expect(exchangedAgain.status).toBe(200);
    const freshSession = exchangedAgain.body!.sessionToken as string;

    const revoked = await request("POST", `/v1/private-connectors/${connector.id}/revoke`, {
      reason: "tenant offboarding",
    });
    expect(revoked.status).toBe(200);
    expect(revoked.body!.connector.status).toBe("revoked");
    const revokedInvoke = await request("POST", `/v1/private-connectors/${connector.id}/invoke`, {
      capability: "availability",
      arguments: {},
      timeoutMs: 100,
    });
    expect(revokedInvoke.status).toBe(403);
    expect(revokedInvoke.body!.error.code).toBe("CONNECTOR_REVOKED");
    const revokedHost = await request("POST", "/v1/connector/invocations/claim", {}, { key: freshSession });
    expect(revokedHost.status).toBe(403);
    expect(revokedHost.body!.error.code).toBe("CONNECTOR_REVOKED");

    const tombstone = await db.one(`select id from connection_revocations where connection_kind = 'connector' and native_id = $1`, [connector.id]);
    expect(tombstone).toBeTruthy();
  });
});
