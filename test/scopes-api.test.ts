import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { AgentServerClient } from "../sdk/typescript/src/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for scoped API tests");

let db: Database;
let app: FastifyInstance;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "owner-admin-key",
  tenantId: "tenant-a",
  principalId: "owner-admin",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "scopes-api-worker",
  rateLimitPerMinute: 10_000,
};

const ownerAdmin = { authorization: "Bearer owner-admin-key" };
const ownerUser = { authorization: "Bearer owner-user-key" };
const tenantB = { authorization: "Bearer tenant-b-key" };
const tenantC = { authorization: "Bearer tenant-c-key" };
const operatorAdmin = { authorization: "Bearer operator-admin-key" };
const operatorRestricted = { authorization: "Bearer operator-restricted-key" };

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "owner-admin",
    role: "admin",
    apiKey: "owner-admin-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "owner-user",
    role: "user",
    apiKey: "owner-user-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Bravo",
    principalId: "tenant-b-admin",
    role: "admin",
    apiKey: "tenant-b-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-c",
    tenantName: "Charlie",
    principalId: "tenant-c-admin",
    role: "admin",
    apiKey: "tenant-c-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-operator",
    tenantName: "Operator Co",
    principalId: "operator-admin",
    role: "admin",
    apiKey: "operator-admin-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-operator",
    principalId: "operator-user",
    role: "user",
    apiKey: "operator-restricted-key",
  });
  app = buildApp({
    db,
    config,
    modelFactory: () => {
      throw new Error("not used");
    },
  });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

async function call(
  method: string,
  url: string,
  headers: Record<string, string>,
  payload?: unknown,
) {
  const response = await app.inject({
    method: method as never,
    url,
    headers,
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
  return {
    status: response.statusCode,
    body: (response.headers["content-type"]?.includes("application/json")
      ? response.json()
      : response.body) as Record<string, any>,
    headers: response.headers,
  };
}

async function createAgent(
  headers: Record<string, string>,
  name: string,
  scope?: { projectId: string; environmentId: string },
  extraConfig: Record<string, unknown> = {},
) {
  const response = await call(
    "POST",
    "/v1/agents",
    {
      ...headers,
      ...(scope
        ? { "x-project-id": scope.projectId, "x-environment-id": scope.environmentId }
        : {}),
    },
    {
      name,
      config: { instructions: "Be helpful.", model: { model: "scripted" }, ...extraConfig },
    },
  );
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body as {
    id: string;
    versionId: string;
    projectId: string;
    environmentId: string;
  };
}

describe("AGT-07 scoped workspace API", () => {
  it("lands legacy requests in the documented default and isolates explicit environments", async () => {
    const me = await call("GET", "/v1/auth/me", ownerAdmin);
    expect(me.status).toBe(200);
    expect(me.body.defaultScope.projectId).toBeTruthy();
    expect(me.body.defaultScope.environmentId).toBeTruthy();

    const defaultProjectId = me.body.defaultScope.projectId as string;
    const defaultEnvironmentId = me.body.defaultScope.environmentId as string;
    const defaultAgent = await createAgent(ownerAdmin, "default-agent");
    expect(defaultAgent.projectId).toBe(defaultProjectId);
    expect(defaultAgent.environmentId).toBe(defaultEnvironmentId);

    // Create a second project/environment and an agent inside it.
    const project = await call("POST", "/v1/projects", ownerAdmin, {
      name: "Project Two",
      description: "Second project",
    });
    expect(project.status).toBe(201);
    const projectId = project.body.project.id as string;
    expect(project.body.project.revision).toBe(1);
    expect(project.headers.etag).toBe('"1"');

    const env = await call("POST", "/v1/environments", ownerAdmin, {
      projectId,
      name: "production",
      isProduction: true,
    });
    expect(env.status, JSON.stringify(env.body)).toBe(201);
    const envId = env.body.environment.id as string;
    expect(env.body.environment).toMatchObject({
      projectId,
      tenantId: "tenant-a",
      name: "production",
      isProduction: true,
      isDefault: false,
      revision: 1,
    });

    const secondAgent = await createAgent(ownerAdmin, "prod-agent", {
      projectId,
      environmentId: envId,
    });
    expect(secondAgent.projectId).toBe(projectId);
    expect(secondAgent.environmentId).toBe(envId);

    // Legacy readers only see the default environment, never non-default rows.
    const legacyList = await call("GET", "/v1/agents", ownerAdmin);
    expect(legacyList.status).toBe(200);
    expect(legacyList.body.agents.map((a: { id: string }) => a.id)).toEqual([defaultAgent.id]);

    const explicitList = await call(
      "GET",
      `/v1/agents?environmentId=${encodeURIComponent(envId)}&projectId=${encodeURIComponent(projectId)}`,
      ownerAdmin,
    );
    expect(explicitList.status).toBe(200);
    expect(explicitList.body.agents.map((a: { id: string }) => a.id)).toEqual([secondAgent.id]);

    expect((await call("GET", `/v1/agents/${secondAgent.id}`, ownerAdmin)).status).toBe(404);
    expect(
      (
        await call("GET", `/v1/agents/${secondAgent.id}?environmentId=${encodeURIComponent(envId)}`, ownerAdmin)
      ).status,
    ).toBe(200);

    // Neighbor tenant with an identically named environment cannot see tenant-a.
    const tenantCMe = await call("GET", "/v1/auth/me", tenantC);
    const tenantCEnv = await call("POST", "/v1/environments", tenantC, { name: "production" });
    expect(tenantCEnv.status).toBe(201);
    expect(tenantCEnv.body.environment.name).toBe("production");
    expect(tenantCEnv.body.environment.id).not.toBe(envId);
    expect(
      (
        await call(
          "GET",
          `/v1/agents/${secondAgent.id}?environmentId=${encodeURIComponent(envId)}`,
          tenantC,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          "GET",
          `/v1/environments/${envId}`,
          tenantC,
        )
      ).status,
    ).toBe(404);
    const tenantCEnvs = await call("GET", "/v1/environments", tenantC);
    expect(tenantCEnvs.body.environments.every((e: { tenantId: string }) => e.tenantId === "tenant-c")).toBe(
      true,
    );
    expect(tenantCEnvs.body.environments.some((e: { id: string }) => e.id === envId)).toBe(false);
    expect(tenantCMe.body.defaultScope.projectId).not.toBe(defaultProjectId);

    // Cursor tampering: another environment, filter or identity is invalid.
    await createAgent(ownerAdmin, "prod-agent-2", { projectId, environmentId: envId });
    const pageOne = await call(
      "GET",
      `/v1/agents?environmentId=${encodeURIComponent(envId)}&limit=1`,
      ownerAdmin,
    );
    expect(pageOne.status).toBe(200);
    expect(pageOne.body.agents).toHaveLength(1);
    const cursor = pageOne.body.nextCursor as string;
    expect(cursor).toBeTruthy();

    const cursorDefaultEnv = await call(
      "GET",
      `/v1/agents?limit=1&cursor=${encodeURIComponent(cursor)}`,
      ownerAdmin,
    );
    expect(cursorDefaultEnv.status).toBe(400);
    expect(cursorDefaultEnv.body.error.code).toBe("INVALID_CURSOR");

    const cursorOtherIdentity = await call(
      "GET",
      `/v1/agents?environmentId=${encodeURIComponent(envId)}&limit=1&cursor=${encodeURIComponent(cursor)}`,
      ownerUser,
    );
    expect(cursorOtherIdentity.status).toBe(400);
    expect(cursorOtherIdentity.body.error.code).toBe("INVALID_CURSOR");

    const pageTwo = await call(
      "GET",
      `/v1/agents?environmentId=${encodeURIComponent(envId)}&limit=1&cursor=${encodeURIComponent(cursor)}`,
      ownerAdmin,
    );
    expect(pageTwo.status).toBe(200);
    expect(pageTwo.body.agents).toHaveLength(1);
    expect(pageTwo.body.agents[0].id).not.toBe(pageOne.body.agents[0].id);

    const envList = await call("GET", "/v1/environments?limit=1", ownerAdmin);
    expect(envList.body.nextCursor).toBeTruthy();
    const cursorDifferentFilter = await call(
      "GET",
      `/v1/environments?limit=1&projectId=${encodeURIComponent(projectId)}&cursor=${encodeURIComponent(envList.body.nextCursor)}`,
      ownerAdmin,
    );
    expect(cursorDifferentFilter.status).toBe(400);
    expect(cursorDifferentFilter.body.error.code).toBe("INVALID_CURSOR");
  });

  it("enforces revisions, scoped idempotency and one audit entry under concurrent retries", async () => {
    const idempotencyHeaders = { ...ownerAdmin, "idempotency-key": "project-idem-1" };
    const payload = { name: "Idempotent Project", description: "one only" };
    const [first, second] = await Promise.all([
      call("POST", "/v1/projects", idempotencyHeaders, payload),
      call("POST", "/v1/projects", idempotencyHeaders, payload),
    ]);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.body).toEqual(second.body);
    expect([first.headers["idempotency-replayed"], second.headers["idempotency-replayed"]].sort()).toEqual([
      "true",
      undefined,
    ]);
    const projectId = first.body.project.id as string;
    const auditRows = await db.query<{ count: number }>(
      `select count(*)::int as count from audit_log
       where tenant_id = 'tenant-a' and action = 'project.create' and resource_id = $1`,
      [projectId],
    );
    expect(auditRows[0]?.count).toBe(1);
    const projectRows = await db.query<{ count: number }>(
      `select count(*)::int as count from projects where tenant_id = 'tenant-a' and name = 'Idempotent Project'`,
    );
    expect(projectRows[0]?.count).toBe(1);

    const conflict = await call("POST", "/v1/projects", idempotencyHeaders, {
      name: "Changed Payload",
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(conflict.body.error.retryable).toBe(false);

    const missingRevision = await call("PATCH", `/v1/projects/${projectId}`, ownerAdmin, {
      name: "Renamed",
    });
    expect(missingRevision.status).toBe(400);
    expect(missingRevision.body.error.code).toBe("REVISION_REQUIRED");

    const updated = await call("PATCH", `/v1/projects/${projectId}`, ownerAdmin, {
      name: "Renamed",
      revision: 1,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.project).toMatchObject({ name: "Renamed", revision: 2 });
    expect(updated.headers.etag).toBe('"2"');

    const stale = await call("PATCH", `/v1/projects/${projectId}`, ownerAdmin, {
      name: "Stale overwrite",
      revision: 1,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("REVISION_CONFLICT");
    expect(stale.body.error.details).toEqual({ currentRevision: 2 });
    const current = await call("GET", `/v1/projects/${projectId}`, ownerAdmin);
    expect(current.body.project.name).toBe("Renamed");

    // Environment duplicate names and revisions.
    const envA = await call("POST", "/v1/environments", ownerAdmin, { name: "Shared Name" });
    expect(envA.status).toBe(201);
    const duplicate = await call("POST", "/v1/environments", ownerAdmin, { name: "shared name" });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe("ENVIRONMENT_EXISTS");
    const envId = envA.body.environment.id as string;
    const envPatch = await call("PATCH", `/v1/environments/${envId}`, ownerAdmin, {
      description: "Updated environment",
      revision: 1,
    });
    expect(envPatch.status).toBe(200);
    expect(envPatch.body.environment).toMatchObject({
      description: "Updated environment",
      revision: 2,
    });
    const staleEnv = await call("PATCH", `/v1/environments/${envId}`, ownerAdmin, {
      isProduction: true,
      revision: 1,
    });
    expect(staleEnv.status).toBe(409);
    expect(staleEnv.body.error.code).toBe("REVISION_CONFLICT");
  });

  it("allows delegated operator access within grants and blocks it immediately after revocation", async () => {
    const ownerMe = await call("GET", "/v1/auth/me", ownerAdmin);
    const defaultProjectId = ownerMe.body.defaultScope.projectId as string;
    const defaultEnvId = ownerMe.body.defaultScope.environmentId as string;
    const project = await call("POST", "/v1/projects", ownerAdmin, { name: "Client Project" });
    const projectId = project.body.project.id as string;
    const env = await call("POST", "/v1/environments", ownerAdmin, {
      projectId,
      name: "production",
      isProduction: true,
    });
    const envId = env.body.environment.id as string;
    const clientAgent = await createAgent(ownerAdmin, "client-agent", {
      projectId,
      environmentId: envId,
    });
    const defaultAgent = await createAgent(ownerAdmin, "default-agent");

    // Grant limited to project scope and read permissions.
    const grant = await call("POST", "/v1/operator-grants", ownerAdmin, {
      operatorTenantId: "tenant-operator",
      projectId,
      grants: ["agents:read", "projects:read"],
      reason: "Support engagement",
    });
    expect(grant.status, JSON.stringify(grant.body)).toBe(201);
    const grantId = grant.body.grant.id as string;
    expect(grant.body.grant).toMatchObject({
      workspaceTenantId: "tenant-a",
      operatorTenantId: "tenant-operator",
      projectId,
      environmentId: null,
      revision: 1,
      active: true,
    });

    // Restricted operator key sees only the delegated project/environment and agent.
    const projects = await call("GET", "/v1/projects", operatorRestricted);
    expect(projects.status).toBe(200);
    const visibleProjectIds = projects.body.projects.map((p: { id: string }) => p.id);
    expect(visibleProjectIds).toContain(projectId);
    expect(visibleProjectIds).not.toContain(defaultProjectId);
    expect(
      projects.body.projects.find((p: { id: string }) => p.id === projectId).access,
    ).toBe("delegated");

    const envs = await call(
      "GET",
      `/v1/environments?workspaceTenantId=tenant-a`,
      operatorRestricted,
    );
    expect(envs.status).toBe(200);
    expect(envs.body.environments.map((e: { id: string }) => e.id)).toEqual([envId]);

    const agents = await call(
      "GET",
      `/v1/agents?environmentId=${encodeURIComponent(envId)}`,
      operatorRestricted,
    );
    expect(agents.status).toBe(200);
    expect(agents.body.agents.map((a: { id: string }) => a.id)).toContain(clientAgent.id);
    expect(agents.body.agents.map((a: { id: string }) => a.id)).not.toContain(defaultAgent.id);

    const explicitAgent = await call(
      "GET",
      `/v1/agents/${clientAgent.id}?environmentId=${encodeURIComponent(envId)}`,
      operatorRestricted,
    );
    expect(explicitAgent.status).toBe(200);

    // Without an explicit target the operator stays in its own default scope.
    const defaultOperatorAgents = await call("GET", "/v1/agents", operatorRestricted);
    expect(defaultOperatorAgents.status).toBe(200);
    expect(defaultOperatorAgents.body.agents).toEqual([]);

    // A non-covered environment remains invisible even with an active grant.
    const defaultEnvAttempt = await call(
      "GET",
      `/v1/agents?environmentId=${encodeURIComponent(defaultEnvId)}`,
      operatorRestricted,
    );
    expect(defaultEnvAttempt.status).toBe(404);

    // Read-only grant cannot mutate client workspace agents.
    const writeAttempt = await call(
      "POST",
      "/v1/agents",
      {
        ...operatorRestricted,
        "x-project-id": projectId,
        "x-environment-id": envId,
      },
      { name: "forbidden-agent", config: { instructions: "nope", model: { model: "scripted" } } },
    );
    expect(writeAttempt.status).toBe(403);
    expect(writeAttempt.body.error.code).toBe("FORBIDDEN");

    // Operator's own admin cannot revoke a workspace grant.
    const wrongRevoke = await call(
      "POST",
      `/v1/operator-grants/${grantId}/revoke`,
      operatorAdmin,
      { revision: 1 },
    );
    expect(wrongRevoke.status).toBe(404);

    const revoked = await call("POST", `/v1/operator-grants/${grantId}/revoke`, ownerAdmin, {
      revision: 1,
    });
    expect(revoked.status).toBe(200);
    expect(revoked.body.grant).toMatchObject({ id: grantId, active: false, revision: 2 });
    expect(revoked.body.grant.revokedAt).toBeTruthy();

    // Revocation removes access immediately without deleting workspace records.
    const afterRevokeAgents = await call(
      "GET",
      `/v1/agents?environmentId=${encodeURIComponent(envId)}`,
      operatorRestricted,
    );
    expect(afterRevokeAgents.status).toBe(404);
    expect(afterRevokeAgents.body.error.code).toBe("NOT_FOUND");
    const afterRevokeProjects = await call("GET", "/v1/projects", operatorRestricted);
    expect(afterRevokeProjects.status).toBe(200);
    expect(
      afterRevokeProjects.body.projects.every(
        (p: { tenantId: string; access: string }) => p.tenantId === "tenant-operator" && p.access === "owner",
      ),
    ).toBe(true);
    expect(
      afterRevokeProjects.body.projects.some((p: { tenantId: string }) => p.tenantId === "tenant-a"),
    ).toBe(false);
    const operatorGrantList = await call("GET", "/v1/operator-grants", operatorRestricted);
    expect(operatorGrantList.body.operatorGrants).toEqual([]);
    const ownerProject = await call("GET", `/v1/projects/${projectId}`, ownerAdmin);
    expect(ownerProject.status).toBe(200);
    const ownerAgent = await call(
      "GET",
      `/v1/agents/${clientAgent.id}?environmentId=${encodeURIComponent(envId)}`,
      ownerAdmin,
    );
    expect(ownerAgent.status).toBe(200);
    const grantAudits = await db.query<{ count: number }>(
      `select count(*)::int as count from audit_log where action = 'operator_grant.revoke' and resource_id = $1`,
      [grantId],
    );
    expect(grantAudits[0]?.count).toBe(1);

    // A grant without the needed permission is forbidden, not silently allowed.
    const limited = await call("POST", "/v1/operator-grants", ownerAdmin, {
      operatorTenantId: "tenant-operator",
      environmentId: envId,
      grants: ["runs:read"],
    });
    expect(limited.status).toBe(201);
    const denied = await call(
      "GET",
      `/v1/agents?environmentId=${encodeURIComponent(envId)}`,
      operatorRestricted,
    );
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("FORBIDDEN");
  });

  it("shares read-only cross-org template references without neighbor credentials", async () => {
    const agent = await createAgent(ownerAdmin, "template-agent", undefined, {
      tools: [
        {
          name: "secret_tool",
          description: "Uses a secret reference",
          kind: "echo",
          inputSchema: { type: "object" },
          secretRef: "NEIGHBOR_SECRET_REF",
        },
      ],
      metadata: { apiKey: "sk_neighbor_secret_123456" },
    });
    const created = await call("POST", "/v1/template-references", ownerAdmin, {
      sourceAgentId: agent.id,
      targetTenantId: "tenant-b",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const refId = created.body.templateReference.id as string;
    expect(created.body.templateReference).toMatchObject({
      sourceTenantId: "tenant-a",
      targetTenantId: "tenant-b",
      readOnly: true,
      revision: 1,
    });

    const listed = await call("GET", "/v1/template-references", tenantB);
    expect(listed.body.templateReferences.map((r: { id: string }) => r.id)).toContain(refId);

    const detail = await call("GET", `/v1/template-references/${refId}`, tenantB);
    expect(detail.status).toBe(200);
    expect(detail.body.template.readOnly).toBe(true);
    expect(detail.body.template.definition.instructions).toBe("Be helpful.");
    const serialized = JSON.stringify(detail.body);
    expect(serialized).not.toContain("NEIGHBOR_SECRET_REF");
    expect(serialized).not.toContain("sk_neighbor_secret_123456");
    expect(serialized).not.toContain("secretRef");

    // Target tenant cannot read the source tenant's agent directly.
    expect((await call("GET", `/v1/agents/${agent.id}`, tenantB)).status).toBe(404);
    // Unrelated tenant cannot read the reference.
    expect((await call("GET", `/v1/template-references/${refId}`, tenantC)).status).toBe(404);

    const revoked = await call("POST", `/v1/template-references/${refId}/revoke`, ownerAdmin, {
      revision: 1,
    });
    expect(revoked.status).toBe(200);
    expect(revoked.body.templateReference.revokedAt).toBeTruthy();
    expect((await call("GET", `/v1/template-references/${refId}`, tenantB)).status).toBe(404);
    expect((await call("GET", "/v1/template-references", tenantB)).body.templateReferences).toEqual([]);
  });

  it("reports execution modes, resource kinds and role-specific capabilities", async () => {
    const admin = await call("GET", "/v1/capabilities", ownerAdmin);
    expect(admin.status).toBe(200);
    expect(admin.body.execution.mode).toBe("inline");
    expect(admin.body.execution.enabledModes).toEqual(["inline"]);
    expect(admin.body.resourceKinds).toEqual(
      expect.arrayContaining([
        "project",
        "environment",
        "agent",
        "deployment",
        "tool",
        "knowledge_base",
        "mcp_connection",
        "session",
        "run",
        "operator_grant",
        "template_reference",
      ]),
    );
    expect(admin.body.operations.projects.write).toBe(true);
    expect(admin.body.defaultScope.projectId).toBeTruthy();

    const user = await call("GET", "/v1/capabilities", ownerUser);
    expect(user.status).toBe(200);
    expect(user.body.operations.projects.write).toBe(false);
    expect(user.body.operations.environments.write).toBe(false);
  });

  it("exposes the scoped workspace operations through the TypeScript SDK", async () => {
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const client = new AgentServerClient({ baseUrl: address, apiKey: "owner-admin-key" });
      const caps = await client.getCapabilities();
      expect(caps.execution.mode).toBe("inline");
      const createdProject = await client.createProject(
        { name: "SDK Project" },
        { idempotencyKey: "sdk-project-1" },
      );
      expect(createdProject.project.name).toBe("SDK Project");
      const listedProjects = await client.listProjects();
      expect(listedProjects.projects.map((p) => p.id)).toContain(createdProject.project.id);
      const env = await client.createEnvironment({
        name: "staging",
        projectId: createdProject.project.id,
      });
      expect(env.environment.name).toBe("staging");
      const envs = await client.listEnvironments({ projectId: createdProject.project.id });
      expect(envs.environments.map((e) => e.id)).toContain(env.environment.id);
      const updated = await client.updateEnvironment(
        env.environment.id,
        { isProduction: true },
        { ifMatch: 1 },
      );
      expect(updated.environment.isProduction).toBe(true);
      expect(updated.environment.revision).toBe(2);

      const agent = await client.createAgent(
        "sdk-scoped-agent",
        { instructions: "Be helpful.", model: { model: "scripted" } },
        { projectId: createdProject.project.id, environmentId: env.environment.id },
      );
      expect(agent.projectId).toBe(createdProject.project.id);
      const scopedAgents = await client.listAgents({
        projectId: createdProject.project.id,
        environmentId: env.environment.id,
      });
      expect(scopedAgents.agents.map((a) => a.id)).toContain(agent.id);

      const grant = await client.createOperatorGrant({
        operatorTenantId: "tenant-operator",
        projectId: createdProject.project.id,
        grants: ["agents:read", "projects:read"],
      });
      expect(grant.grant.active).toBe(true);
      const grants = await client.listOperatorGrants({ includeRevoked: true });
      expect(grants.operatorGrants.map((g) => g.id)).toContain(grant.grant.id);
      const revoked = await client.revokeOperatorGrant(grant.grant.id, { revision: 1 });
      expect(revoked.grant.active).toBe(false);

      const ref = await client.createTemplateReference({
        sourceAgentId: agent.id,
        targetTenantId: "tenant-b",
      });
      expect(ref.templateReference.readOnly).toBe(true);
      const fetchedRef = await client.getTemplateReference(ref.templateReference.id);
      expect(fetchedRef.template?.readOnly).toBe(true);
      const refs = await client.listTemplateReferences();
      expect(refs.templateReferences.map((r) => r.id)).toContain(ref.templateReference.id);
      const revokedRef = await client.revokeTemplateReference(ref.templateReference.id, {
        revision: 1,
      });
      expect(revokedRef.templateReference.revokedAt).toBeTruthy();
    } finally {
      await app.close();
    }
  });
});
