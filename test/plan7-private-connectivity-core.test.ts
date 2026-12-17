import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDatabase, migrate, type Database } from "../packages/db/src/db.js";
import {
  ENROLLMENT_PREFIX,
  PILOT_CONNECTOR_CAPABILITIES,
  PRIVATE_CONNECTOR_PREFIX,
  PrivateConnectorError,
  authenticateConnectorSession,
  claimConnectorInvocations,
  cleanupExpiredConnectorInvocations,
  completeConnectorInvocation,
  connectorInvoke,
  createPrivateConnector,
  exchangeConnectorEnrollment,
  generateEnrollmentToken,
  generateSessionToken,
  getPrivateConnector,
  hashConnectorSecret,
  heartbeatConnector,
  heartbeatConnectorInvocation,
  listPrivateConnectors,
  renewConnectorSession,
  rotateConnectorEnrollment,
  setPrivateConnectorStatus,
  updatePrivateConnector,
  validateConnectorToolBinding,
  type PrivateConnectorScope,
} from "../packages/core/src/private-connectivity.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for plan 7 private connectivity core tests");

let db: Database;
const runPrefix = `pc7_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
let tenantCounter = 0;
let connectorCounter = 0;
const createdTenants: string[] = [];

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

afterAll(async () => {
  if (db) {
    if (createdTenants.length > 0) {
      await db.query(`delete from tenants where id = any($1::text[])`, [createdTenants]).catch(() => undefined);
    }
    await db.pool.end();
  }
});

async function newTenant(label: string): Promise<string> {
  const tenantId = `${runPrefix}_${label}_${++tenantCounter}`;
  await db.query(`insert into tenants(id, name) values ($1, $2)`, [tenantId, `Tenant ${tenantId}`]);
  createdTenants.push(tenantId);
  return tenantId;
}

function makeScope(
  tenantId: string,
  projectId: string | null = "project-a",
  environmentId: string | null = "env-a",
  legacyDefault = false,
): PrivateConnectorScope {
  return { tenantId, projectId, environmentId, legacyDefault };
}

async function createConnector(
  tenantId: string,
  options: {
    name?: string;
    hostLabel?: string | null;
    allowedServices?: string[];
    capabilities?: Array<{ service?: string; capability: string; effect?: string } | string>;
    projectId?: string | null;
    environmentId?: string | null;
    principalId?: string;
    scope?: PrivateConnectorScope;
  } = {},
) {
  return createPrivateConnector(db, {
    scope:
      options.scope ??
      makeScope(tenantId, options.projectId === undefined ? "project-a" : options.projectId, options.environmentId === undefined ? "env-a" : options.environmentId),
    principalId: options.principalId ?? "principal-admin",
    name: options.name ?? `connector-${++connectorCounter}`,
    hostLabel: options.hostLabel === undefined ? "field-host-01" : options.hostLabel,
    ...(options.allowedServices !== undefined ? { allowedServices: options.allowedServices } : {}),
    ...(options.capabilities !== undefined ? { capabilities: options.capabilities } : {}),
  });
}

async function enroll(connectorId: string, enrollmentToken: string, ttlSeconds?: number) {
  return exchangeConnectorEnrollment(db, {
    connectorId,
    enrollmentToken,
    ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
  });
}

async function waitForInvocation(
  tenantId: string,
  connectorId: string,
  idempotencyKey: string,
  predicate?: (row: Record<string, any>) => boolean,
): Promise<Record<string, any>> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const row = await db.one<Record<string, any>>(
      `select * from private_connector_invocations
       where tenant_id = $1 and connector_id = $2 and idempotency_key = $3`,
      [tenantId, connectorId, idempotencyKey],
    );
    if (row && (!predicate || predicate(row))) return row;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`invocation ${idempotencyKey} did not reach expected state`);
}

function guarded<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => undefined);
  return promise;
}

describe("plan 7 private connectivity core (AGT-52)", () => {
  it("exposes the fixed pilot allowlist and secure token primitives", () => {
    expect(PILOT_CONNECTOR_CAPABILITIES).toEqual([
      { service: "field-manager", capability: "availability", effect: "read" },
      { service: "field-manager", capability: "create_job", effect: "write" },
    ]);
    expect(PRIVATE_CONNECTOR_PREFIX).toBe("pcs_");
    expect(ENROLLMENT_PREFIX).toBe("pce_");

    const enrollmentA = generateEnrollmentToken();
    const enrollmentB = generateEnrollmentToken();
    const sessionA = generateSessionToken();
    const sessionB = generateSessionToken();
    expect(enrollmentA.startsWith("pce_")).toBe(true);
    expect(enrollmentB.startsWith("pce_")).toBe(true);
    expect(enrollmentA).not.toBe(enrollmentB);
    expect(enrollmentA.length).toBeGreaterThan(40);
    expect(sessionA.startsWith("pcs_")).toBe(true);
    expect(sessionB.startsWith("pcs_")).toBe(true);
    expect(sessionA).not.toBe(sessionB);
    expect(sessionA.length).toBeGreaterThan(40);

    const hash = hashConnectorSecret(sessionA);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(hash).toBe(hashConnectorSecret(sessionA));
    expect(hash).not.toBe(sessionA);
    expect(hash).not.toContain(sessionA);

    const error = new PrivateConnectorError(403, "CONNECTOR_DISABLED", "disabled", { connectorId: "c1" });
    expect(error.statusCode).toBe(403);
    expect(error.code).toBe("CONNECTOR_DISABLED");
    expect(error.message).toBe("disabled");
    expect(error.details).toEqual({ connectorId: "c1" });
  });

  it("creates scoped connectors with one-time enrollment tokens and rejects non-allowlisted destinations", async () => {
    const tenantId = await newTenant("create");
    const scope = makeScope(tenantId);
    const created = await createConnector(tenantId, {
      name: "field-primary",
      hostLabel: "edge-host-7",
    });
    expect(created.enrollmentToken.startsWith("pce_")).toBe(true);
    expect(created.enrollmentExpiresAt).toBeTruthy();
    expect(new Date(created.enrollmentExpiresAt).getTime()).toBeGreaterThan(Date.now() + 60_000);
    expect(created.connector).toMatchObject({
      tenantId,
      projectId: "project-a",
      environmentId: "env-a",
      name: "field-primary",
      hostLabel: "edge-host-7",
      allowedServices: ["field-manager"],
      status: "active",
      revision: 1,
      createdByPrincipalId: "principal-admin",
    });
    expect(created.connector.capabilities).toEqual([
      { service: "field-manager", capability: "availability", effect: "read" },
      { service: "field-manager", capability: "create_job", effect: "write" },
    ]);
    expect(JSON.stringify(created.connector)).not.toContain(created.enrollmentToken);
    expect(JSON.stringify(created.connector)).not.toContain("enrollment_token_hash");
    expect(JSON.stringify(created.connector)).not.toContain("tokenHash");

    const row = await db.one<Record<string, any>>(
      `select * from private_connectors where id = $1 and tenant_id = $2`,
      [created.connector.id, tenantId],
    );
    expect(row?.enrollment_token_hash).toBe(hashConnectorSecret(created.enrollmentToken));
    expect(row?.enrollment_token_hash).not.toBe(created.enrollmentToken);
    expect(row?.project_id).toBe("project-a");
    expect(row?.environment_id).toBe("env-a");
    const capabilities = await db.query<Record<string, any>>(
      `select service, capability, effect from private_connector_capabilities
       where connector_id = $1 order by capability asc`,
      [created.connector.id],
    );
    expect(capabilities).toEqual([
      { service: "field-manager", capability: "availability", effect: "read" },
      { service: "field-manager", capability: "create_job", effect: "write" },
    ]);

    const listed = await listPrivateConnectors(db, scope);
    expect(listed.map((entry) => entry.id)).toEqual([created.connector.id]);
    expect(listed[0]?.capabilities).toHaveLength(2);
    const fetched = await getPrivateConnector(db, scope, created.connector.id);
    expect(fetched).toEqual(created.connector);
    expect(await listPrivateConnectors(db, makeScope(tenantId, "project-b", "env-b"))).toEqual([]);
    await expect(
      getPrivateConnector(db, makeScope(tenantId, "project-b", "env-b"), created.connector.id),
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
    const otherTenant = await newTenant("create-other");
    await expect(getPrivateConnector(db, makeScope(otherTenant), created.connector.id)).rejects.toMatchObject({
      code: "CONNECTOR_TENANT_MISMATCH",
      statusCode: 403,
    });

    const readOnly = await createConnector(tenantId, {
      name: "field-readonly",
      capabilities: ["availability"],
    });
    expect(readOnly.connector.capabilities).toEqual([
      { service: "field-manager", capability: "availability", effect: "read" },
    ]);
    expect(readOnly.connector.allowedServices).toEqual(["field-manager"]);

    await expect(
      createConnector(tenantId, { name: "empty-capabilities", capabilities: [] }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CAPABILITY_NOT_ALLOWED" });
    await expect(
      createConnector(tenantId, {
        name: "unknown-capability",
        capabilities: [{ service: "field-manager", capability: "delete_job", effect: "write" }],
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CAPABILITY_NOT_ALLOWED" });
    await expect(
      createConnector(tenantId, {
        name: "wrong-effect",
        capabilities: [{ service: "field-manager", capability: "availability", effect: "write" }],
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CAPABILITY_NOT_ALLOWED" });
    await expect(
      createConnector(tenantId, { name: "unknown-service", allowedServices: ["evil-service"] }),
    ).rejects.toMatchObject({ code: "CONNECTOR_DESTINATION_UNREGISTERED" });
    await expect(
      createConnector(tenantId, {
        name: "unknown-cap-service",
        capabilities: [{ service: "other-service", capability: "availability" }],
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_DESTINATION_UNREGISTERED" });
    await expect(
      createPrivateConnector(db, {
        scope,
        principalId: "principal-admin",
        name: "url-field",
        capabilities: ["availability"],
        url: "https://private.example.test",
      } as never),
    ).rejects.toMatchObject({ code: "INVALID_CONNECTOR_INPUT" });
    await expect(
      createPrivateConnector(db, {
        scope,
        principalId: "principal-admin",
        name: "endpoint-field",
        capabilities: ["availability"],
        endpoint: "https://private.example.test/hook",
      } as never),
    ).rejects.toMatchObject({ code: "INVALID_CONNECTOR_INPUT" });
    await expect(createConnector(tenantId, { name: "field-primary" })).rejects.toMatchObject({
      code: "CONNECTOR_NAME_CONFLICT",
      statusCode: 409,
    });
  });

  it("updates connectors with revision CAS and replaces capabilities transactionally", async () => {
    const tenantId = await newTenant("update");
    const scope = makeScope(tenantId);
    const { connector } = await createConnector(tenantId, { name: "cas-connector" });

    const updated = await updatePrivateConnector(db, {
      scope,
      id: connector.id,
      expectedRevision: connector.revision,
      name: "cas-connector-renamed",
      hostLabel: "new-host-label",
      capabilities: ["availability"],
      principalId: "principal-admin",
    });
    expect(updated).toMatchObject({
      id: connector.id,
      name: "cas-connector-renamed",
      hostLabel: "new-host-label",
      revision: 2,
    });
    expect(updated.capabilities).toEqual([
      { service: "field-manager", capability: "availability", effect: "read" },
    ]);

    await expect(
      updatePrivateConnector(db, {
        scope,
        id: connector.id,
        expectedRevision: connector.revision,
        name: "stale-write",
        principalId: "principal-admin",
      }),
    ).rejects.toMatchObject({
      code: "CONNECTOR_REVISION_CONFLICT",
      statusCode: 409,
      details: { currentRevision: 2 },
    });

    const cleared = await updatePrivateConnector(db, {
      scope,
      id: connector.id,
      expectedRevision: 2,
      hostLabel: null,
      principalId: "principal-admin",
    });
    expect(cleared.hostLabel).toBeNull();
    expect(cleared.revision).toBe(3);
    expect(cleared.capabilities).toEqual(updated.capabilities);

    await expect(
      updatePrivateConnector(db, {
        scope,
        id: connector.id,
        expectedRevision: 3,
        capabilities: [],
        principalId: "principal-admin",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CAPABILITY_NOT_ALLOWED" });
    await expect(
      updatePrivateConnector(db, {
        scope,
        id: connector.id,
        expectedRevision: 3,
        capabilities: ["create_job_unknown"],
        principalId: "principal-admin",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CAPABILITY_NOT_ALLOWED" });
    await expect(
      updatePrivateConnector(db, {
        scope,
        id: connector.id,
        expectedRevision: 3,
        name: "cas-connector-renamed",
        endpoint: "https://private.example.test",
        principalId: "principal-admin",
      } as never),
    ).rejects.toMatchObject({ code: "INVALID_CONNECTOR_INPUT" });

    const other = await createConnector(tenantId, { name: "other-connector" });
    await expect(
      updatePrivateConnector(db, {
        scope,
        id: other.connector.id,
        expectedRevision: other.connector.revision,
        name: "cas-connector-renamed",
        principalId: "principal-admin",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_NAME_CONFLICT" });
  });

  it("exchanges enrollment for clamped sessions, authenticates, heartbeats, renews and expires", async () => {
    const tenantId = await newTenant("sessions");
    const created = await createConnector(tenantId, { name: "session-connector" });

    await expect(enroll(created.connector.id, "pce_wrong-token")).rejects.toMatchObject({
      code: "CONNECTOR_INVALID_TOKEN",
      statusCode: 401,
    });

    const exchanged = await enroll(created.connector.id, created.enrollmentToken, 5);
    expect(exchanged.sessionToken.startsWith("pcs_")).toBe(true);
    expect(exchanged.session).toMatchObject({
      connectorId: created.connector.id,
      tenantId,
      revokedAt: null,
    });
    expect(exchanged.session.id).toBeTruthy();
    const firstExpiry = new Date(exchanged.session.expiresAt!).getTime();
    expect(firstExpiry).toBeGreaterThan(Date.now() + 45_000);
    expect(firstExpiry).toBeLessThan(Date.now() + 75_000);
    expect(JSON.stringify(exchanged.connector)).not.toContain(exchanged.sessionToken);
    expect(JSON.stringify(exchanged.session)).not.toContain("token_hash");

    const sessionRow = await db.one<Record<string, any>>(
      `select * from private_connector_sessions where id = $1`,
      [exchanged.session.id],
    );
    expect(sessionRow?.token_hash).toBe(hashConnectorSecret(exchanged.sessionToken));
    expect(sessionRow?.token_hash).not.toBe(exchanged.sessionToken);

    const authenticated = await authenticateConnectorSession(db, exchanged.sessionToken);
    expect(authenticated.session.id).toBe(exchanged.session.id);
    expect(authenticated.connector.id).toBe(created.connector.id);
    expect(authenticated.connector.capabilities).toHaveLength(2);
    await expect(authenticateConnectorSession(db, `${exchanged.sessionToken}x`)).rejects.toMatchObject({
      code: "CONNECTOR_INVALID_TOKEN",
      statusCode: 401,
    });

    const heartbeat = await heartbeatConnector(db, { sessionToken: exchanged.sessionToken });
    expect(heartbeat).toMatchObject({
      sessionId: exchanged.session.id,
      connectorId: created.connector.id,
      expiresAt: exchanged.session.expiresAt,
    });
    expect(heartbeat.capabilities).toEqual([
      { service: "field-manager", capability: "availability", effect: "read" },
      { service: "field-manager", capability: "create_job", effect: "write" },
    ]);
    const heartbeatRows = await db.one<Record<string, any>>(
      `select c.last_heartbeat_at as connector_heartbeat, c.last_seen_at,
              s.last_heartbeat_at as session_heartbeat
       from private_connectors c
       join private_connector_sessions s on s.connector_id = c.id
       where c.id = $1 and s.id = $2`,
      [created.connector.id, exchanged.session.id],
    );
    expect(heartbeatRows?.connector_heartbeat).toBeTruthy();
    expect(heartbeatRows?.last_seen_at).toBeTruthy();
    expect(heartbeatRows?.session_heartbeat).toBeTruthy();

    const renewed = await renewConnectorSession(db, {
      sessionToken: exchanged.sessionToken,
      ttlSeconds: 10,
    });
    expect(renewed.sessionToken.startsWith("pcs_")).toBe(true);
    expect(renewed.sessionToken).not.toBe(exchanged.sessionToken);
    expect(renewed.session.id).toBe(exchanged.session.id);
    const renewedExpiry = new Date(renewed.session.expiresAt!).getTime();
    expect(renewedExpiry).toBeGreaterThan(Date.now() + 45_000);
    expect(renewedExpiry).toBeLessThan(Date.now() + 75_000);
    await expect(authenticateConnectorSession(db, exchanged.sessionToken)).rejects.toMatchObject({
      code: "CONNECTOR_INVALID_TOKEN",
    });
    expect((await authenticateConnectorSession(db, renewed.sessionToken)).session.id).toBe(exchanged.session.id);
    const renewedRow = await db.one<Record<string, any>>(
      `select token_hash from private_connector_sessions where id = $1`,
      [exchanged.session.id],
    );
    expect(renewedRow?.token_hash).toBe(hashConnectorSecret(renewed.sessionToken));

    const maxRenewed = await renewConnectorSession(db, {
      sessionToken: renewed.sessionToken,
      ttlSeconds: 99_999,
    });
    const maxExpiry = new Date(maxRenewed.session.expiresAt!).getTime();
    expect(maxExpiry).toBeLessThan(Date.now() + 3_605_000);
    expect(maxExpiry).toBeGreaterThan(Date.now() + 3_500_000);

    await db.query(
      `update private_connector_sessions set expires_at = now() - interval '1 second' where id = $1`,
      [exchanged.session.id],
    );
    await expect(authenticateConnectorSession(db, maxRenewed.sessionToken)).rejects.toMatchObject({
      code: "CONNECTOR_SESSION_EXPIRED",
      statusCode: 401,
    });
    await expect(
      renewConnectorSession(db, { sessionToken: maxRenewed.sessionToken }),
    ).rejects.toMatchObject({ code: "CONNECTOR_SESSION_EXPIRED" });

    const expiredEnrollment = await createConnector(tenantId, { name: "expired-enrollment" });
    await db.query(
      `update private_connectors set enrollment_expires_at = now() - interval '1 second' where id = $1`,
      [expiredEnrollment.connector.id],
    );
    await expect(
      enroll(expiredEnrollment.connector.id, expiredEnrollment.enrollmentToken),
    ).rejects.toMatchObject({ code: "CONNECTOR_ENROLLMENT_EXPIRED", statusCode: 401 });
  });

  it("rotates enrollment and invalidates both the old enrollment token and existing sessions", async () => {
    const tenantId = await newTenant("rotate");
    const scope = makeScope(tenantId);
    const created = await createConnector(tenantId, { name: "rotate-connector" });
    const firstSession = await enroll(created.connector.id, created.enrollmentToken);

    const rotated = await rotateConnectorEnrollment(db, {
      scope,
      id: created.connector.id,
      principalId: "principal-admin",
    });
    expect(rotated.enrollmentToken.startsWith("pce_")).toBe(true);
    expect(rotated.enrollmentToken).not.toBe(created.enrollmentToken);
    expect(rotated.connector.revision).toBe(created.connector.revision + 1);
    expect(JSON.stringify(rotated.connector)).not.toContain(rotated.enrollmentToken);
    const row = await db.one<Record<string, any>>(
      `select enrollment_token_hash from private_connectors where id = $1`,
      [created.connector.id],
    );
    expect(row?.enrollment_token_hash).toBe(hashConnectorSecret(rotated.enrollmentToken));

    await expect(enroll(created.connector.id, created.enrollmentToken)).rejects.toMatchObject({
      code: "CONNECTOR_INVALID_TOKEN",
    });
    await expect(authenticateConnectorSession(db, firstSession.sessionToken)).rejects.toMatchObject({
      code: "CONNECTOR_INVALID_TOKEN",
    });
    const oldSessionRow = await db.one<Record<string, any>>(
      `select revoked_at from private_connector_sessions where id = $1`,
      [firstSession.session.id],
    );
    expect(oldSessionRow?.revoked_at).toBeTruthy();

    const secondSession = await enroll(created.connector.id, rotated.enrollmentToken);
    expect(secondSession.session.id).not.toBe(firstSession.session.id);
    expect((await authenticateConnectorSession(db, secondSession.sessionToken)).session.id).toBe(
      secondSession.session.id,
    );
  });

  it("disconnects, enables, and revokes with fail-closed lifecycle and revocation tombstone", async () => {
    const tenantId = await newTenant("lifecycle");
    const scope = makeScope(tenantId);
    const created = await createConnector(tenantId, { name: "lifecycle-connector" });
    const enrolled = await enroll(created.connector.id, created.enrollmentToken);

    const disabled = await setPrivateConnectorStatus(db, {
      scope,
      id: created.connector.id,
      principalId: "principal-admin",
      action: "disconnect",
    });
    expect(disabled.status).toBe("disabled");
    expect(disabled.disabledAt).toBeTruthy();
    expect(disabled.revision).toBe(created.connector.revision + 1);

    await expect(enroll(created.connector.id, created.enrollmentToken)).rejects.toMatchObject({
      code: "CONNECTOR_DISABLED",
      statusCode: 403,
    });
    await expect(authenticateConnectorSession(db, enrolled.sessionToken)).rejects.toMatchObject({
      code: "CONNECTOR_DISABLED",
    });
    await expect(
      connectorInvoke(db, {
        scope,
        connectorId: created.connector.id,
        capability: "availability",
        arguments: {},
        timeoutMs: 100,
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_DISABLED" });
    await expect(
      validateConnectorToolBinding(db, scope, {
        connectorId: created.connector.id,
        capability: "availability",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_DISABLED" });

    const enabled = await setPrivateConnectorStatus(db, {
      scope,
      id: created.connector.id,
      principalId: "principal-admin",
      action: "enable",
    });
    expect(enabled.status).toBe("active");
    expect(enabled.disabledAt).toBeNull();
    await expect(
      setPrivateConnectorStatus(db, {
        scope,
        id: created.connector.id,
        principalId: "principal-admin",
        action: "enable",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_INVALID_STATE", statusCode: 409 });

    await db.query(
      `insert into private_connector_invocations(
         id, tenant_id, connector_id, capability, idempotency_key, arguments, status,
         attempts, request_expires_at, lease_expires_at, claimed_by_session_id
       ) values
         ($1, $2, $3, 'availability', 'revoke-pending', '{}'::jsonb, 'pending', 0,
          now() + interval '5 minutes', null, null),
         ($4, $2, $3, 'create_job', 'revoke-claimed', '{}'::jsonb, 'claimed', 1,
          now() + interval '5 minutes', now() + interval '5 minutes', $5)`,
      [randomUUID(), tenantId, created.connector.id, randomUUID(), enrolled.session.id],
    );

    const revoked = await setPrivateConnectorStatus(db, {
      scope,
      id: created.connector.id,
      principalId: "principal-admin",
      action: "revoke",
      reason: "  host compromised  ",
    });
    expect(revoked.status).toBe("revoked");
    expect(revoked.revokedAt).toBeTruthy();
    expect(revoked.revokeReason).toBe("host compromised");

    const sessionRow = await db.one<Record<string, any>>(
      `select revoked_at from private_connector_sessions where id = $1`,
      [enrolled.session.id],
    );
    expect(sessionRow?.revoked_at).toBeTruthy();
    const invocations = await db.query<Record<string, any>>(
      `select idempotency_key, status, error from private_connector_invocations
       where connector_id = $1 order by idempotency_key asc`,
      [created.connector.id],
    );
    expect(invocations).toHaveLength(2);
    const pendingInvocation = invocations.find((row) => row.idempotency_key === "revoke-pending");
    const claimedInvocation = invocations.find((row) => row.idempotency_key === "revoke-claimed");
    expect(pendingInvocation?.status).toBe("expired");
    expect(pendingInvocation?.error).toMatchObject({
      code: "CONNECTOR_REVOKED",
      outcomeUnknown: false,
    });
    expect(claimedInvocation?.status).toBe("expired");
    expect(claimedInvocation?.error).toMatchObject({
      code: "CONNECTOR_REVOKED",
      outcomeUnknown: true,
    });

    const tombstone = await db.one<Record<string, any>>(
      `select connection_kind, native_id, reason, revoked_by
       from connection_revocations
       where tenant_id = $1 and connection_kind = 'connector' and native_id = $2`,
      [tenantId, created.connector.id],
    );
    expect(tombstone).toEqual({
      connection_kind: "connector",
      native_id: created.connector.id,
      reason: "host compromised",
      revoked_by: "principal-admin",
    });

    await expect(
      setPrivateConnectorStatus(db, {
        scope,
        id: created.connector.id,
        principalId: "principal-admin",
        action: "enable",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_REVOKED" });
    await expect(
      setPrivateConnectorStatus(db, {
        scope,
        id: created.connector.id,
        principalId: "principal-admin",
        action: "disconnect",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_REVOKED" });
    await expect(
      updatePrivateConnector(db, {
        scope,
        id: created.connector.id,
        expectedRevision: revoked.revision,
        name: "cannot-update",
        principalId: "principal-admin",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_REVOKED" });
    await expect(
      rotateConnectorEnrollment(db, {
        scope,
        id: created.connector.id,
        principalId: "principal-admin",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_REVOKED" });
    await expect(enroll(created.connector.id, created.enrollmentToken)).rejects.toMatchObject({
      code: "CONNECTOR_REVOKED",
    });
    await expect(authenticateConnectorSession(db, enrolled.sessionToken)).rejects.toMatchObject({
      code: "CONNECTOR_REVOKED",
    });
    await expect(
      connectorInvoke(db, {
        scope,
        connectorId: created.connector.id,
        capability: "availability",
        arguments: {},
        timeoutMs: 100,
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_REVOKED" });
    await expect(
      validateConnectorToolBinding(db, scope, {
        connectorId: created.connector.id,
        capability: "availability",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_REVOKED" });

    const revokeAgain = await setPrivateConnectorStatus(db, {
      scope,
      id: created.connector.id,
      principalId: "principal-admin",
      action: "revoke",
    });
    expect(revokeAgain.status).toBe("revoked");
    const tombstones = await db.query(
      `select id from connection_revocations
       where tenant_id = $1 and connection_kind = 'connector' and native_id = $2`,
      [tenantId, created.connector.id],
    );
    expect(tombstones).toHaveLength(1);
  });

  it("claims with leases, heartbeats, completes idempotently and rejects conflicting results", async () => {
    const tenantId = await newTenant("claim");
    const scope = makeScope(tenantId);
    const created = await createConnector(tenantId, { name: "claim-connector" });
    const enrolled = await enroll(created.connector.id, created.enrollmentToken);
    const sessionToken = enrolled.sessionToken;

    const pending = guarded(
      connectorInvoke(db, {
        scope,
        connectorId: created.connector.id,
        capability: "availability",
        arguments: { date: "2026-12-20" },
        idempotencyKey: "claim-key-1",
        timeoutMs: 3_000,
        pollIntervalMs: 5,
      }),
    );
    const row = await waitForInvocation(tenantId, created.connector.id, "claim-key-1");
    expect(row.status).toBe("pending");

    const claimed = await claimConnectorInvocations(db, {
      sessionToken,
      limit: 5,
      leaseSeconds: 5,
    });
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({
      id: row.id,
      tenantId,
      connectorId: created.connector.id,
      capability: "availability",
      service: "field-manager",
      effect: "read",
      status: "claimed",
      attempts: 1,
      claimedBySessionId: enrolled.session.id,
      idempotencyKey: "claim-key-1",
      arguments: { date: "2026-12-20" },
    });
    expect(claimed[0]?.leaseExpiresAt).toBeTruthy();
    const pollRow = await db.one<Record<string, any>>(
      `select s.last_poll_at, c.last_seen_at
       from private_connector_sessions s
       join private_connectors c on c.id = s.connector_id
       where s.id = $1`,
      [enrolled.session.id],
    );
    expect(pollRow?.last_poll_at).toBeTruthy();
    expect(pollRow?.last_seen_at).toBeTruthy();

    expect(await claimConnectorInvocations(db, { sessionToken })).toHaveLength(0);

    const heartbeat = await heartbeatConnectorInvocation(db, {
      sessionToken,
      invocationId: row.id,
      leaseSeconds: 120,
    });
    expect(heartbeat.invocationId).toBe(row.id);
    expect(heartbeat.leaseExpiresAt).toBeTruthy();
    const afterHeartbeat = await db.one<Record<string, any>>(
      `select lease_expires_at from private_connector_invocations where id = $1`,
      [row.id],
    );
    expect(new Date(afterHeartbeat!.lease_expires_at).getTime()).toBeGreaterThan(Date.now() + 100_000);

    const receipt = await completeConnectorInvocation(db, {
      sessionToken,
      invocationId: row.id,
      result: { slots: ["09:00", "13:00"], available: true },
    });
    expect(receipt).toMatchObject({
      invocationId: row.id,
      status: "completed",
      result: { slots: ["09:00", "13:00"], available: true },
      error: null,
    });
    expect(receipt.resultReceivedAt).toBeTruthy();
    await expect(pending).resolves.toEqual({ slots: ["09:00", "13:00"], available: true });

    const replay = await completeConnectorInvocation(db, {
      sessionToken,
      invocationId: row.id,
      result: { available: true, slots: ["09:00", "13:00"] },
    });
    expect(replay).toEqual(receipt);
    await expect(
      completeConnectorInvocation(db, {
        sessionToken,
        invocationId: row.id,
        result: { slots: ["10:00"], available: true },
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_RESULT_CONFLICT", statusCode: 409 });
    await expect(
      completeConnectorInvocation(db, {
        sessionToken,
        invocationId: row.id,
        error: "late failure",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_RESULT_CONFLICT" });
    const storedCompleted = await db.one<Record<string, any>>(
      `select result, error, status, result_received_at from private_connector_invocations where id = $1`,
      [row.id],
    );
    expect(storedCompleted?.status).toBe("completed");
    expect(storedCompleted?.result).toEqual({ slots: ["09:00", "13:00"], available: true });
    expect(storedCompleted?.error).toBeNull();
    expect(storedCompleted?.result_received_at).toBeTruthy();

    const failedPending = guarded(
      connectorInvoke(db, {
        scope,
        connectorId: created.connector.id,
        capability: "create_job",
        arguments: { jobId: "job-9" },
        idempotencyKey: "claim-key-fail",
        timeoutMs: 3_000,
        pollIntervalMs: 5,
      }),
    );
    const failedRow = await waitForInvocation(tenantId, created.connector.id, "claim-key-fail");
    const failedClaim = await claimConnectorInvocations(db, { sessionToken });
    expect(failedClaim.map((entry) => entry.id)).toContain(failedRow.id);
    const failedReceipt = await completeConnectorInvocation(db, {
      sessionToken,
      invocationId: failedRow.id,
      error: "field-manager rejected job",
    });
    expect(failedReceipt.status).toBe("failed");
    expect(failedReceipt.error).toMatchObject({
      code: "CONNECTOR_INVOCATION_FAILED",
      message: "field-manager rejected job",
      outcomeUnknown: true,
    });
    await expect(failedPending).rejects.toMatchObject({
      code: "CONNECTOR_INVOCATION_FAILED",
      details: { outcomeUnknown: true, invocationId: failedRow.id },
    });
    expect(
      await completeConnectorInvocation(db, {
        sessionToken,
        invocationId: failedRow.id,
        error: "field-manager rejected job",
      }),
    ).toEqual(failedReceipt);
    await expect(
      completeConnectorInvocation(db, {
        sessionToken,
        invocationId: failedRow.id,
        error: "different failure",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_RESULT_CONFLICT" });

    const hugePending = guarded(
      connectorInvoke(db, {
        scope,
        connectorId: created.connector.id,
        capability: "availability",
        arguments: {},
        idempotencyKey: "claim-key-huge",
        timeoutMs: 3_000,
        pollIntervalMs: 5,
      }),
    );
    const hugeRow = await waitForInvocation(tenantId, created.connector.id, "claim-key-huge");
    await claimConnectorInvocations(db, { sessionToken });
    await expect(
      completeConnectorInvocation(db, {
        sessionToken,
        invocationId: hugeRow.id,
        result: { payload: "x".repeat(300_000) },
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_RESULT_TOO_LARGE", statusCode: 413 });
    const stillClaimed = await db.one<Record<string, any>>(
      `select status from private_connector_invocations where id = $1`,
      [hugeRow.id],
    );
    expect(stillClaimed?.status).toBe("claimed");
    await completeConnectorInvocation(db, {
      sessionToken,
      invocationId: hugeRow.id,
      result: { ok: true },
    });
    await expect(hugePending).resolves.toEqual({ ok: true });
  });

  it("expires timed-out and lease-lost invocations without redelivery or network fallback", async () => {
    const tenantId = await newTenant("expiry");
    const scope = makeScope(tenantId);
    const created = await createConnector(tenantId, { name: "expiry-connector" });
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      await expect(
        connectorInvoke(db, {
          scope,
          connectorId: created.connector.id,
          capability: "availability",
          arguments: { date: "2026-12-21" },
          idempotencyKey: "timeout-key",
          timeoutMs: 100,
          pollIntervalMs: 5,
        }),
      ).rejects.toMatchObject({
        code: "CONNECTOR_INVOCATION_TIMEOUT",
        statusCode: 504,
        details: { outcomeUnknown: false },
      });
      const timeoutRow = await waitForInvocation(tenantId, created.connector.id, "timeout-key");
      expect(timeoutRow.status).toBe("expired");
      expect(timeoutRow.error).toMatchObject({
        code: "CONNECTOR_INVOCATION_TIMEOUT",
        outcomeUnknown: false,
      });
      expect(timeoutRow.result_received_at).toBeNull();

      await expect(
        connectorInvoke(db, {
          scope,
          connectorId: created.connector.id,
          capability: "availability",
          arguments: { date: "2026-12-21" },
          idempotencyKey: "timeout-key",
          timeoutMs: 100,
          pollIntervalMs: 5,
        }),
      ).rejects.toMatchObject({ code: "CONNECTOR_INVOCATION_TIMEOUT" });
      const timeoutCount = await db.one<Record<string, any>>(
        `select count(*)::int as count from private_connector_invocations
         where tenant_id = $1 and connector_id = $2 and idempotency_key = 'timeout-key'`,
        [tenantId, created.connector.id],
      );
      expect(timeoutCount?.count).toBe(1);

      const enrolled = await enroll(created.connector.id, created.enrollmentToken);
      const sessionToken = enrolled.sessionToken;
      const leasePending = guarded(
        connectorInvoke(db, {
          scope,
          connectorId: created.connector.id,
          capability: "create_job",
          arguments: { customerId: "cust-1" },
          idempotencyKey: "lease-key",
          timeoutMs: 3_000,
          pollIntervalMs: 5,
        }),
      );
      const leaseRow = await waitForInvocation(tenantId, created.connector.id, "lease-key");
      const claimed = await claimConnectorInvocations(db, { sessionToken, leaseSeconds: 10 });
      expect(claimed.map((entry) => entry.id)).toContain(leaseRow.id);
      await db.query(
        `update private_connector_invocations set lease_expires_at = now() - interval '1 second' where id = $1`,
        [leaseRow.id],
      );
      await expect(leasePending).rejects.toMatchObject({
        code: "CONNECTOR_INVOCATION_TIMEOUT",
        statusCode: 504,
        details: { outcomeUnknown: true, invocationId: leaseRow.id },
      });
      const expiredLease = await db.one<Record<string, any>>(
        `select status, error from private_connector_invocations where id = $1`,
        [leaseRow.id],
      );
      expect(expiredLease?.status).toBe("expired");
      expect(expiredLease?.error).toMatchObject({
        code: "CONNECTOR_INVOCATION_TIMEOUT",
        outcomeUnknown: true,
      });
      expect(await claimConnectorInvocations(db, { sessionToken })).toHaveLength(0);
      await expect(
        connectorInvoke(db, {
          scope,
          connectorId: created.connector.id,
          capability: "create_job",
          arguments: { customerId: "cust-1" },
          idempotencyKey: "lease-key",
          timeoutMs: 3_000,
          pollIntervalMs: 5,
        }),
      ).rejects.toMatchObject({
        code: "CONNECTOR_INVOCATION_TIMEOUT",
        details: { outcomeUnknown: true },
      });
      const leaseCount = await db.one<Record<string, any>>(
        `select count(*)::int as count from private_connector_invocations
         where tenant_id = $1 and connector_id = $2 and idempotency_key = 'lease-key'`,
        [tenantId, created.connector.id],
      );
      expect(leaseCount?.count).toBe(1);

      const expiredPendingId = randomUUID();
      const expiredClaimedId = randomUUID();
      const futurePendingId = randomUUID();
      const secondSession = await enroll(created.connector.id, created.enrollmentToken);
      await db.query(
        `insert into private_connector_invocations(
           id, tenant_id, connector_id, capability, idempotency_key, arguments, status,
           attempts, claimed_by_session_id, lease_expires_at, request_expires_at
         ) values
           ($1, $4, $5, 'availability', 'cleanup-pending', '{}'::jsonb, 'pending', 0, null, null,
            now() - interval '1 second'),
           ($2, $4, $5, 'create_job', 'cleanup-claimed', '{}'::jsonb, 'claimed', 1, $6,
            now() - interval '1 second', now() + interval '5 minutes'),
           ($3, $4, $5, 'availability', 'cleanup-future', '{}'::jsonb, 'pending', 0, null, null,
            now() + interval '5 minutes')`,
        [expiredPendingId, expiredClaimedId, futurePendingId, tenantId, created.connector.id, secondSession.session.id],
      );
      const cleaned = await cleanupExpiredConnectorInvocations(db, {
        tenantId,
        connectorId: created.connector.id,
      });
      expect(cleaned).toBe(2);
      const cleanupRows = await db.query<Record<string, any>>(
        `select id, status, error from private_connector_invocations
         where id = any($1::text[]) order by id asc`,
        [[expiredPendingId, expiredClaimedId, futurePendingId]],
      );
      const byId = new Map(cleanupRows.map((entry) => [entry.id, entry]));
      expect(byId.get(expiredPendingId)?.status).toBe("expired");
      expect(byId.get(expiredPendingId)?.error).toMatchObject({ outcomeUnknown: false });
      expect(byId.get(expiredClaimedId)?.status).toBe("expired");
      expect(byId.get(expiredClaimedId)?.error).toMatchObject({ outcomeUnknown: true });
      expect(byId.get(futurePendingId)?.status).toBe("pending");
      expect(await cleanupExpiredConnectorInvocations(db, { tenantId })).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("enforces connector, tenant, scope and unregistered capability isolation", async () => {
    const tenantA = await newTenant("isolation-a");
    const tenantB = await newTenant("isolation-b");
    const scopeA = makeScope(tenantA, "project-a", "env-a");
    const scopeB = makeScope(tenantB, "project-a", "env-a");
    const createdA = await createConnector(tenantA, { name: "isolation-a" });
    const createdB = await createConnector(tenantA, {
      name: "isolation-b",
      capabilities: ["availability"],
    });
    const sessionA = await enroll(createdA.connector.id, createdA.enrollmentToken);
    const sessionB = await enroll(createdB.connector.id, createdB.enrollmentToken);
    const otherTenantCreated = await createConnector(tenantB, { name: "isolation-other" });
    const sessionOtherTenant = await enroll(
      otherTenantCreated.connector.id,
      otherTenantCreated.enrollmentToken,
    );

    expect(
      await validateConnectorToolBinding(db, scopeA, {
        connectorId: createdB.connector.id,
        capability: "availability",
        service: "field-manager",
      }),
    ).toEqual({ service: "field-manager", capability: "availability", effect: "read" });
    await expect(
      validateConnectorToolBinding(db, scopeA, {
        connectorId: createdB.connector.id,
        capability: "create_job",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CAPABILITY_NOT_ALLOWED" });
    await expect(
      validateConnectorToolBinding(db, scopeA, {
        connectorId: createdB.connector.id,
        capability: "unknown_capability",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CAPABILITY_NOT_ALLOWED" });
    await expect(
      validateConnectorToolBinding(db, scopeA, {
        connectorId: createdB.connector.id,
        capability: "availability",
        service: "evil-service",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_DESTINATION_UNREGISTERED" });
    await expect(
      validateConnectorToolBinding(db, scopeB, {
        connectorId: createdB.connector.id,
        capability: "availability",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_TENANT_MISMATCH" });
    await expect(
      validateConnectorToolBinding(db, makeScope(tenantA, "project-b", "env-b"), {
        connectorId: createdB.connector.id,
        capability: "availability",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      connectorInvoke(db, {
        scope: scopeA,
        connectorId: createdB.connector.id,
        capability: "create_job",
        arguments: {},
        timeoutMs: 100,
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CAPABILITY_NOT_ALLOWED" });
    await expect(
      connectorInvoke(db, {
        scope: scopeA,
        connectorId: createdB.connector.id,
        capability: "unknown_capability",
        arguments: {},
        timeoutMs: 100,
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CAPABILITY_NOT_ALLOWED" });
    await expect(
      connectorInvoke(db, {
        scope: scopeB,
        connectorId: createdB.connector.id,
        capability: "availability",
        arguments: {},
        timeoutMs: 100,
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_TENANT_MISMATCH" });
    await expect(
      connectorInvoke(db, {
        scope: makeScope(tenantA, "project-b", "env-b"),
        connectorId: createdB.connector.id,
        capability: "availability",
        arguments: {},
        timeoutMs: 100,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const rejectedCount = await db.one<Record<string, any>>(
      `select count(*)::int as count from private_connector_invocations where connector_id = $1`,
      [createdB.connector.id],
    );
    expect(rejectedCount?.count).toBe(0);
    expect(await claimConnectorInvocations(db, { sessionToken: sessionB.sessionToken })).toHaveLength(0);

    await db.query(
      `delete from private_connector_capabilities where connector_id = $1 and capability = 'availability'`,
      [createdB.connector.id],
    );
    await expect(
      validateConnectorToolBinding(db, scopeA, {
        connectorId: createdB.connector.id,
        capability: "availability",
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CAPABILITY_NOT_ALLOWED" });
    await expect(
      connectorInvoke(db, {
        scope: scopeA,
        connectorId: createdB.connector.id,
        capability: "availability",
        arguments: {},
        timeoutMs: 100,
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CAPABILITY_NOT_ALLOWED" });

    const pending = guarded(
      connectorInvoke(db, {
        scope: scopeA,
        connectorId: createdA.connector.id,
        capability: "availability",
        arguments: { query: "today" },
        idempotencyKey: "isolation-key",
        timeoutMs: 3_000,
        pollIntervalMs: 5,
      }),
    );
    const pendingRow = await waitForInvocation(tenantA, createdA.connector.id, "isolation-key");
    const claimed = await claimConnectorInvocations(db, { sessionToken: sessionA.sessionToken });
    expect(claimed.map((entry) => entry.id)).toContain(pendingRow.id);
    await expect(
      completeConnectorInvocation(db, {
        sessionToken: sessionB.sessionToken,
        invocationId: pendingRow.id,
        result: { ok: true },
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_LEASE_LOST" });
    await expect(
      heartbeatConnectorInvocation(db, {
        sessionToken: sessionB.sessionToken,
        invocationId: pendingRow.id,
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_LEASE_LOST" });
    await expect(
      completeConnectorInvocation(db, {
        sessionToken: sessionOtherTenant.sessionToken,
        invocationId: pendingRow.id,
        result: { ok: true },
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_TENANT_MISMATCH" });
    const stillClaimed = await db.one<Record<string, any>>(
      `select status, claimed_by_session_id from private_connector_invocations where id = $1`,
      [pendingRow.id],
    );
    expect(stillClaimed).toMatchObject({
      status: "claimed",
      claimed_by_session_id: sessionA.session.id,
    });
    const completed = await completeConnectorInvocation(db, {
      sessionToken: sessionA.sessionToken,
      invocationId: pendingRow.id,
      result: { ok: true },
    });
    expect(completed.status).toBe("completed");
    await expect(pending).resolves.toEqual({ ok: true });

    const runInvoke = guarded(
      connectorInvoke(db, {
        scope: scopeA,
        connectorId: createdA.connector.id,
        capability: "availability",
        runId: "run-stable-1",
        arguments: { query: "tomorrow" },
        timeoutMs: 3_000,
        pollIntervalMs: 5,
      }),
    );
    const runRow = await waitForInvocation(tenantA, createdA.connector.id, "run-stable-1:availability");
    await claimConnectorInvocations(db, { sessionToken: sessionA.sessionToken });
    await completeConnectorInvocation(db, {
      sessionToken: sessionA.sessionToken,
      invocationId: runRow.id,
      result: { slots: ["tomorrow"] },
    });
    await expect(runInvoke).resolves.toEqual({ slots: ["tomorrow"] });
    await expect(
      connectorInvoke(db, {
        scope: scopeA,
        connectorId: createdA.connector.id,
        capability: "availability",
        runId: "run-stable-1",
        arguments: { query: "tomorrow" },
        timeoutMs: 3_000,
        pollIntervalMs: 5,
      }),
    ).resolves.toEqual({ slots: ["tomorrow"] });
    const runCount = await db.one<Record<string, any>>(
      `select count(*)::int as count from private_connector_invocations
       where connector_id = $1 and idempotency_key = 'run-stable-1:availability'`,
      [createdA.connector.id],
    );
    expect(runCount?.count).toBe(1);
  });
});
