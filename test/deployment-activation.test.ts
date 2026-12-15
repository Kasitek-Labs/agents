import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for activation tests");

let db: Database;
let app: FastifyInstance;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "activation-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const echoTool = {
  name: "echo",
  description: "Echo text",
  kind: "echo" as const,
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
  requiredGrants: ["tools:echo"],
};

const v1Config: AgentVersionConfig = {
  instructions: "Version one.",
  model: { model: "scripted" },
  tools: [echoTool],
};

async function startApp(turns: Parameters<typeof createScriptedModelAdapter>[0]) {
  const scripted = createScriptedModelAdapter(turns);
  app = buildApp({ db, config, modelFactory: () => scripted });
  await app.listen({ port: 0, host: "127.0.0.1" });
  return scripted;
}

async function request(method: string, url: string, payload?: unknown, key = "test-key") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}


async function createVersion(agentId: string, instructions: string, extra: Partial<AgentVersionConfig> = {}) {
  const created = await request("POST", `/v1/agents/${agentId}/versions`, {
    config: { ...v1Config, instructions, ...extra },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return created.body.id as string;
}

async function sendMessage(sessionId: string, content: string) {
  const sent = await request("POST", `/v1/sessions/${sessionId}/messages`, { content });
  expect(sent.status).toBe(200);
  const run = await db.one<{ status: string; agent_version_id: string }>(
    `select status, agent_version_id from runs where id = $1`,
    [sent.body.runId],
  );
  return { runId: sent.body.runId as string, ...run! };
}

async function createSessionFor(deploymentId?: string, agentId?: string) {
  const created = await request("POST", "/v1/sessions", deploymentId ? { deploymentId } : { agentId });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return created.body.id as string;
}

async function toolEffectCount() {
  const row = await db.one<{ count: number }>(
    `select count(*)::int as count from tool_effects where tenant_id = 'tenant-a'`,
  );
  return row?.count ?? 0;
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
  await db.query(
    `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
     values ('tenant-a', 'openai', 'http://127.0.0.1:9', 'scripted', 'dummy-encrypted')`,
  );
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-23 atomic activation and rollback", () => {
  it("promotes a tested version by pointer and pins active sessions to their starting deployment", async () => {
    await startApp([
      { content: "on v1" },
      { content: "still v1" },
      { content: "on v2" },
    ]);
    const { agentId, deploymentId: d1, versionId: v1 } = await createLegacyForTest();
    const activated = await request("POST", `/v1/agents/${agentId}/activate`, {
      versionId: v1,
      expectedPointerRevision: 0,
    });
    expect(activated.status, JSON.stringify(activated.body)).toBe(201);
    expect(activated.body.pointer).toMatchObject({ deploymentId: d1, revision: 1 });

    const sessionA = await createSessionFor(d1);
    const first = await sendMessage(sessionA, "hello");
    expect(first.agent_version_id).toBe(v1);

    const v2 = await createVersion(agentId, "Version two.");
    const promoted = await request("POST", `/v1/agents/${agentId}/activate`, {
      versionId: v2,
      expectedPointerRevision: 1,
    });
    expect(promoted.status).toBe(201);
    expect(promoted.body.pointer.revision).toBe(2);
    expect(promoted.body.previousDeploymentId).toBe(d1);
    const d2 = promoted.body.pointer.deploymentId as string;
    expect(d2).not.toBe(d1);

    const pinned = await sendMessage(sessionA, "again");
    expect(pinned.agent_version_id).toBe(v1);

    const sessionB = await createSessionFor(undefined, agentId);
    const second = await sendMessage(sessionB, "new session");
    expect(second.agent_version_id).toBe(v2);

    const activation = await request("GET", `/v1/agents/${agentId}/activation`);
    expect(activation.body.pointer).toMatchObject({ deploymentId: d2, revision: 2 });
    expect(activation.body.history.map((h: any) => h.action)).toEqual(["promoted", "activated"]);
  });

  it("yields one winner on concurrent pointer conflicts and rejects mismatched agent/version pairs", async () => {
    await startApp([]);
    const { agentId, versionId: v1 } = await createLegacyForTest();
    const other = await createLegacyForTest("other-agent");
    await request("POST", `/v1/agents/${agentId}/activate`, { versionId: v1, expectedPointerRevision: 0 });
    const v2 = await createVersion(agentId, "Version two.");

    const stale = await request("POST", `/v1/agents/${agentId}/activate`, {
      versionId: v2,
      expectedPointerRevision: 0,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("REVISION_CONFLICT");

    const mismatch = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: other.versionId });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.code).toBe("AGENT_VERSION_MISMATCH");

    const activation = await request("GET", `/v1/agents/${agentId}/activation`);
    expect(activation.body.pointer.revision).toBe(1);
  });

  it("blocks activation when a dependency is disabled between review and commit, and rejects stale plans", async () => {
    await startApp([]);
    const { agentId, versionId: v1 } = await createLegacyForTest();
    const conn = await request("POST", "/v1/http-connections", {
      name: "Backend",
      baseUrl: "http://127.0.0.1:9",
      healthPath: "/health",
    });
    expect(conn.status).toBe(201);
    const v2 = await createVersion(agentId, "Http version.", {
      tools: [
        {
          name: "fetch_item",
          description: "Fetch",
          kind: "http",
          inputSchema: { type: "object", properties: {} },
          url: "http://127.0.0.1:9/items",
          method: "GET",
          connectionId: conn.body.connection.id,
          allowedHosts: ["127.0.0.1"],
        } as never,
      ],
    });
    await db.query(`update http_connections set status = 'available' where id = $1`, [conn.body.connection.id]);
    const activated = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: v2 });
    expect(activated.status, JSON.stringify(activated.body)).toBe(201);
    const reviewedPlanDigest = activated.body.planDigest as string;

    const rolled = await request("POST", `/v1/agents/${agentId}/rollback`, { toVersionId: v1 });
    expect(rolled.status).toBe(200);

    await db.query(`update http_connections set status = 'error' where id = $1`, [conn.body.connection.id]);
    const stalePlan = await request("POST", `/v1/agents/${agentId}/activate`, {
      versionId: v2,
      planDigest: reviewedPlanDigest,
    });
    expect(stalePlan.status).toBe(409);
    expect(stalePlan.body.error.code).toBe("STALE_PLAN");

    await db.query(`update http_connections set status = 'disabled' where id = $1`, [conn.body.connection.id]);
    const blocked = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: v2 });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("ACTIVATION_BLOCKED");

    const activation = await request("GET", `/v1/agents/${agentId}/activation`);
    expect(activation.body.pointer.deploymentId).toBe(rolled.body.pointer.deploymentId);
  });

  it("pauses deployments immediately and rolls back without restoring revoked grants", async () => {
    await startApp([
      { toolCalls: [{ callId: "c1", name: "echo", arguments: { text: "one" } }] },
      { content: "ran one" },
      { toolCalls: [{ callId: "c2", name: "echo", arguments: { text: "two" } }] },
      { content: "paused reply" },
      { toolCalls: [{ callId: "c3", name: "echo", arguments: { text: "three" } }] },
      { content: "ran three" },
      { toolCalls: [{ callId: "c4", name: "echo", arguments: { text: "four" } }] },
      { content: "denied reply" },
    ]);
    const { agentId, versionId: v1 } = await createLegacyForTest();
    const v2 = await createVersion(agentId, "Version two.");
    const a1 = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: v1 });
    const d1 = a1.body.pointer.deploymentId as string;
    await request("POST", `/v1/agents/${agentId}/activate`, { versionId: v2 });
    const session = await createSessionFor(undefined, agentId);

    await sendMessage(session, "run one");
    expect(await toolEffectCount()).toBeGreaterThanOrEqual(1);
    const effectsAfterFirst = await toolEffectCount();

    const activationNow = await request("GET", `/v1/agents/${agentId}/activation`);
    const activeDeployment = activationNow.body.pointer.deploymentId as string;
    const paused = await request("POST", `/v1/deployments/${activeDeployment}/pause`, { reason: "maintenance" });
    expect(paused.status).toBe(200);
    await sendMessage(session, "run two");
    expect(await toolEffectCount()).toBe(effectsAfterFirst);
    const denied = await db.query<{ data: Record<string, unknown> }>(
      `select data from run_events where type = 'access.denied' order by id desc limit 1`,
    );
    expect(denied[0]?.data.reasonCode).toBe("DEPLOYMENT_PAUSED");

    await request("POST", `/v1/deployments/${activeDeployment}/resume`, {});
    await sendMessage(session, "run three");
    expect(await toolEffectCount()).toBeGreaterThan(effectsAfterFirst);

    const rolled = await request("POST", `/v1/agents/${agentId}/rollback`, { toVersionId: v1 });
    expect(rolled.status).toBe(200);
    expect(rolled.body.pointer.deploymentId).toBe(d1);
    await db.query(`update principals set grants = '[]'::jsonb where id = 'principal-a'`);
    const effectsBeforeDenied = await toolEffectCount();
    // A fresh session lands on the rolled-back v1 deployment; the pinned
    // session above correctly stayed on the paused v2 deployment.
    const freshSession = await createSessionFor(undefined, agentId);
    const fourth = await sendMessage(freshSession, "run four");
    expect(await toolEffectCount()).toBe(effectsBeforeDenied);
    const grantDenied = await db.query<{ data: Record<string, unknown> }>(
      `select data from run_events where type = 'access.denied' and run_id = $1`,
      [fourth.runId],
    );
    // Either the runtime grant check (tool.denied) or the access gate
    // (access.denied MISSING_GRANT) may deny first; both prove the revoked
    // grant was not restored by rollback. Zero new effects asserted above.
    const runEvents = await db.query<{ type: string }>(
      `select type from run_events where run_id = $1`,
      [fourth.runId],
    );
    expect(
      grantDenied[0]?.data.reasonCode === "MISSING_GRANT" ||
        runEvents.some((event) => event.type === "tool.denied"),
    ).toBe(true);

    const activation = await request("GET", `/v1/agents/${agentId}/activation`);
    expect(activation.body.history.map((h: any) => h.action)).toContain("rolled_back");
    expect(activation.body.history.map((h: any) => h.action)).toContain("paused");
  });
});

async function createLegacyForTest(name = "support-agent") {
  const created = await request("POST", "/v1/agents", { name, config: v1Config });
  expect(created.status).toBe(200);
  const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {});
  expect(deployed.status).toBe(200);
  return {
    agentId: created.body.id as string,
    deploymentId: deployed.body.id as string,
    versionId: deployed.body.versionId as string,
  };
}
