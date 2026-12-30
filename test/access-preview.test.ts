import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { LocalRunExecutor } from "../packages/core/src/executor.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";
import {
  evaluateEffectiveAccess,
  intersectAccessGrants,
} from "../packages/core/src/access.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for access tests");

let db: Database;
let app: FastifyInstance;

function testConfig(mode: "inline" | "queue" = "inline"): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: mode,
    model: { apiKey: "", model: "scripted" },
    workerId: "access-preview-worker",
    rateLimitPerMinute: 10_000,
    registrationMode: "invite",
  };
}

async function startApp(
  turns: Parameters<typeof createScriptedModelAdapter>[0],
  mode: "inline" | "queue" = "inline",
) {
  const scripted = createScriptedModelAdapter(turns);
  app = buildApp({
    db,
    config: testConfig(mode),
    modelFactory: () => scripted,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  return { baseUrl: `http://127.0.0.1:${address.port}`, scripted };
}

async function request(
  method: string,
  url: string,
  payload?: unknown,
  key = "test-key",
) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function seedTenants() {
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    grants: ["tools:echo"],
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "builder-a",
    role: "user",
    grants: [],
    apiKey: "builder-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Bravo",
    principalId: "principal-b",
    role: "admin",
    apiKey: "test-key-b",
  });
}

async function createAgent(name: string, agentConfig: AgentVersionConfig, key = "test-key") {
  const created = await request("POST", "/v1/agents", { name, config: agentConfig }, key);
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {}, key);
  expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
  return { agentId: created.body.id as string, deploymentId: deployed.body.id as string };
}

async function createConversation(deploymentId: string, key = "test-key") {
  const created = await request("POST", "/v1/sessions", { deploymentId }, key);
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return created.body.id as string;
}

async function pollUntil(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("condition was not met");
}

async function toolEffectCount(): Promise<number> {
  const row = await db.one<{ count: number }>(
    `select count(*)::int as count from tool_effects where tenant_id = 'tenant-a'`,
  );
  return row?.count ?? 0;
}

async function setAccessControls(values: Record<string, unknown>) {
  const entries = Object.entries(values);
  const columns = entries.map(([key]) => key).join(", ");
  const placeholders = entries.map((_, index) => `$${index + 2}`).join(", ");
  const updates = entries.map(([key], index) => `${key} = $${index + 2}`).join(", ");
  await db.query(
    `insert into access_controls(tenant_id, ${columns}) values ($1, ${placeholders})
     on conflict (tenant_id) do update set ${updates}`,
    ["tenant-a", ...entries.map(([, value]) => value)],
  );
}

const readTool = {
  name: "list_items",
  description: "List items",
  kind: "echo" as const,
  inputSchema: { type: "object", properties: {} },
  risk: "read" as const,
  requiredGrants: ["tools:echo"],
};

const writeTool = {
  name: "create_item",
  description: "Create an item",
  kind: "echo" as const,
  inputSchema: { type: "object", properties: { name: { type: "string" } } },
  risk: "write" as const,
  requiredGrants: ["tools:echo"],
};

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

beforeEach(async () => {
  if (app) {
    await app.close();
    app = undefined as never;
  }
  await resetDatabase(db);
  await seedTenants();
});

describe("AGT-08 effective access decisions", () => {
  const tool = { name: "create_item", risk: "write" as const, requiredGrants: ["tools:echo"] };

  it("applies the role/grant table and hard denies before policy or approval", () => {
    const now = new Date("2026-12-15T12:00:00.000Z");
    const base = { tenantId: "tenant-a", principalId: "principal-a", now, tool };

    expect(evaluateEffectiveAccess({ ...base, principalId: "  " }).reasonCode).toBe("MISSING_IDENTITY");
    expect(evaluateEffectiveAccess({ ...base, workspacePaused: true }).reasonCode).toBe("WORKSPACE_PAUSED");
    expect(evaluateEffectiveAccess({ ...base, deploymentPaused: true }).reasonCode).toBe("DEPLOYMENT_PAUSED");
    expect(evaluateEffectiveAccess({ ...base, accessible: false }).reasonCode).toBe("RESOURCE_NOT_ACCESSIBLE");
    expect(
      evaluateEffectiveAccess({ ...base, grants: [], policy: { mode: "full", rules: [] } }).reasonCode,
    ).toBe("MISSING_GRANT");
    expect(
      evaluateEffectiveAccess({
        ...base,
        grants: ["tools:echo"],
        delegation: { mode: "autonomous", expiresAt: "2026-12-15T11:00:00.000Z" },
        policy: { mode: "full", rules: [] },
      }).reasonCode,
    ).toBe("DELEGATION_EXPIRED");
    expect(
      evaluateEffectiveAccess({
        ...base,
        grants: ["tools:echo"],
        delegation: { mode: "autonomous", maxSpendUsd: 1 },
        usage: { actionsUsed: 0, spendUsd: 1 },
      }).reasonCode,
    ).toBe("SPEND_CAP_EXHAUSTED");
    expect(
      evaluateEffectiveAccess({
        ...base,
        grants: ["tools:echo"],
        delegation: { mode: "autonomous", maxActions: 2 },
        usage: { actionsUsed: 2, spendUsd: 0 },
      }).reasonCode,
    ).toBe("ACTION_CAP_EXHAUSTED");
    expect(
      evaluateEffectiveAccess({
        ...base,
        grants: ["tools:echo"],
        delegation: { mode: "autonomous", stopConditions: ["freeze"] },
        activeStopConditions: ["freeze"],
      }).reasonCode,
    ).toBe("STOP_CONDITION_ACTIVE");

    const lockedDeny = evaluateEffectiveAccess({
      ...base,
      grants: ["tools:echo"],
      policy: {
        mode: "custom",
        locked: true,
        rules: [{ id: "deny-create", match: { tool: "create_item" }, action: "deny" }],
      },
      delegation: { mode: "autonomous" },
    });
    expect(lockedDeny.decision).toBe("deny");
    expect(lockedDeny.reasonCode).toBe("POLICY_DENY");

    expect(
      evaluateEffectiveAccess({
        ...base,
        grants: ["tools:echo"],
        delegation: { mode: "assistant" },
        policy: { mode: "full", rules: [] },
      }).reasonCode,
    ).toBe("DELEGATION_DRAFT_ONLY");
    const supervised = evaluateEffectiveAccess({
      ...base,
      grants: ["tools:echo"],
      delegation: { mode: "supervised" },
      policy: { mode: "full", rules: [] },
    });
    expect(supervised.decision).toBe("ask");
    expect(supervised.forcedAsk).toBe(true);

    const autonomous = evaluateEffectiveAccess({
      ...base,
      grants: ["tools:echo"],
      delegation: { mode: "autonomous", maxSpendUsd: 10, maxActions: 10 },
      usage: { actionsUsed: 1, spendUsd: 0.5 },
      policy: { mode: "full", rules: [] },
      tool: { ...tool, name: "list_items", risk: "read" as const },
    });
    expect(autonomous.decision).toBe("allow");

    expect(intersectAccessGrants(["a", "b", "c"], ["b"])).toEqual(["b"]);
    expect(intersectAccessGrants(["a"], [])).toEqual([]);
  });

  it("previews locked policy, pauses, caps and inaccessible resources without disclosure", async () => {
    await startApp([]);
    const agent = await createAgent("access-agent", {
      instructions: "Access test.",
      model: { model: "scripted" },
      tools: [readTool, writeTool],
    });
    await request("POST", "/v1/tools", {
      name: "list_items",
      kind: "echo",
      inputSchema: { type: "object", properties: {} },
      config: { risk: "read", requiredGrants: ["tools:echo"] },
    });
    await request("POST", "/v1/tools", {
      name: "create_item",
      kind: "echo",
      inputSchema: { type: "object", properties: { name: { type: "string" } } },
      config: { risk: "write", requiredGrants: ["tools:echo"] },
    });
    await request(
      "POST",
      "/v1/tools",
      {
        name: "secret_neighbor_tool",
        kind: "echo",
        inputSchema: { type: "object", properties: {} },
        config: { risk: "read" },
      },
      "test-key-b",
    );

    const allowed = await request("POST", "/v1/access/preview", { toolName: "list_items" });
    expect(allowed.status).toBe(200);
    expect(allowed.body).toMatchObject({ decision: "allow", hardDeny: false });

    const missingGrant = await request(
      "POST",
      "/v1/access/preview",
      { toolName: "list_items" },
      "builder-key",
    );
    expect(missingGrant.body).toMatchObject({ decision: "deny", reasonCode: "MISSING_GRANT" });

    const expired = await request("POST", "/v1/access/preview", {
      toolName: "create_item",
      delegation: { mode: "autonomous", expiresAt: "2026-12-15T00:00:00.000Z" },
    });
    expect(expired.body).toMatchObject({ decision: "deny", reasonCode: "DELEGATION_EXPIRED" });

    const assistant = await request("POST", "/v1/access/preview", {
      toolName: "create_item",
      delegation: { mode: "assistant" },
    });
    expect(assistant.body).toMatchObject({ decision: "deny", reasonCode: "DELEGATION_DRAFT_ONLY" });

    const supervised = await request("POST", "/v1/access/preview", {
      toolName: "create_item",
      delegation: { mode: "supervised" },
    });
    expect(supervised.body).toMatchObject({
      decision: "ask",
      reasonCode: "SUPERVISED_APPROVAL_REQUIRED",
    });

    const inaccessible = await request("POST", "/v1/access/preview", {
      toolName: "secret_neighbor_tool",
    });
    expect(inaccessible.body).toMatchObject({
      decision: "deny",
      reasonCode: "RESOURCE_NOT_ACCESSIBLE",
    });
    expect(JSON.stringify(inaccessible.body)).not.toContain("secret_neighbor_tool");

    await db.query(`update deployments set paused = true where id = $1`, [agent.deploymentId]);
    const paused = await request("POST", "/v1/access/preview", {
      toolName: "list_items",
      deploymentId: agent.deploymentId,
    });
    expect(paused.body).toMatchObject({ decision: "deny", reasonCode: "DEPLOYMENT_PAUSED" });
    await db.query(`update deployments set paused = false where id = $1`, [agent.deploymentId]);

    await setAccessControls({
      delegation_mode: "autonomous",
      delegation_max_spend_usd: 0,
      delegation_started_at: new Date().toISOString(),
    });
    const capped = await request("POST", "/v1/access/preview", { toolName: "list_items" });
    expect(capped.body).toMatchObject({ decision: "deny", reasonCode: "SPEND_CAP_EXHAUSTED" });
    await db.query(`delete from access_controls where tenant_id = 'tenant-a'`);

    const agentPolicy = await request("PUT", "/v1/approval-policies", {
      scopeType: "agent",
      scopeId: agent.agentId,
      mode: "full",
      rules: [],
    });
    expect(agentPolicy.status).toBe(200);
    const orgPolicy = await request("PUT", "/v1/approval-policies", {
      scopeType: "org",
      scopeId: "tenant-a",
      mode: "custom",
      locked: true,
      rules: [{ id: "deny-create", match: { tool: "create_item" }, action: "deny" }],
    });
    expect(orgPolicy.status).toBe(200);
    const locked = await request("POST", "/v1/access/preview", {
      toolName: "create_item",
      agentId: agent.agentId,
      delegation: { mode: "autonomous" },
    });
    expect(locked.body.decision).toBe("deny");
    expect(["POLICY_DENY", "HARD_DENY"]).toContain(locked.body.reasonCode);
  });
});

describe("AGT-09 reauthorization at dispatch and resume", () => {
  it("blocks a queued run at pickup after delegation expires, matching preview", async () => {
    const { scripted } = await startApp(
      [
        { toolCalls: [{ callId: "c1", name: "list_items", arguments: {} }] },
        { content: "done" },
      ],
      "queue",
    );
    const agent = await createAgent("queued-agent", {
      instructions: "List items.",
      model: { model: "scripted" },
      tools: [readTool],
    });
    const conversationId = await createConversation(agent.deploymentId);
    const sent = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "list them",
    });
    expect(sent.status).toBe(200);
    const runId = sent.body.runId as string;

    await setAccessControls({
      delegation_mode: "autonomous",
      delegation_expires_at: "2026-12-15T00:00:00.000Z",
      delegation_started_at: "2026-12-14T00:00:00.000Z",
    });
    const preview = await request("POST", "/v1/access/preview", { toolName: "list_items" });
    expect(preview.body).toMatchObject({ decision: "deny", reasonCode: "DELEGATION_EXPIRED" });

    const executor = new LocalRunExecutor({
      db,
      config: testConfig("queue"),
      modelFactory: () => scripted,
    });
    await executor.executeRun(runId);

    expect(await toolEffectCount()).toBe(0);
    const deniedEvents = await db.query<{ data: Record<string, unknown> }>(
      `select data from run_events where run_id = $1 and type = 'access.denied'`,
      [runId],
    );
    expect(deniedEvents[0]?.data.reasonCode).toBe("DELEGATION_EXPIRED");
  });

  it("blocks a queued run at pickup after grants are revoked", async () => {
    const { scripted } = await startApp(
      [
        { toolCalls: [{ callId: "c1", name: "list_items", arguments: {} }] },
        { content: "done" },
      ],
      "queue",
    );
    const agent = await createAgent("revoked-agent", {
      instructions: "List items.",
      model: { model: "scripted" },
      tools: [readTool],
    });
    const conversationId = await createConversation(agent.deploymentId);
    const sent = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "list them",
    });
    const runId = sent.body.runId as string;
    await db.query(`update principals set grants = '[]'::jsonb where id = 'principal-a'`);

    const executor = new LocalRunExecutor({
      db,
      config: testConfig("queue"),
      modelFactory: () => scripted,
    });
    await executor.executeRun(runId);
    expect(await toolEffectCount()).toBe(0);
  });

  it("prevents the next operation when access is revoked while waiting for approval", async () => {
    await startApp([
      { toolCalls: [{ callId: "c1", name: "create_item", arguments: { name: "x" } }] },
      { content: "created" },
    ]);
    const agent = await createAgent("approval-agent", {
      instructions: "Create the item.",
      model: { model: "scripted" },
      tools: [{ ...writeTool, requiresApproval: true }],
    });
    const conversationId = await createConversation(agent.deploymentId);
    const sent = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "create it",
    });
    expect(sent.status).toBe(200);
    const runId = sent.body.runId as string;
    const waiting = await db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
    expect(waiting?.status).toBe("waiting");

    await setAccessControls({
      delegation_mode: "autonomous",
      delegation_expires_at: "2026-12-15T00:00:00.000Z",
      delegation_started_at: "2026-12-14T00:00:00.000Z",
    });
    const approved = await request("POST", `/v1/runs/${runId}/approve`, { approved: true });
    expect(approved.status).toBe(200);
    await pollUntil(async () => {
      const row = await db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
      return row?.status === "completed" || row?.status === "failed";
    });

    expect(await toolEffectCount()).toBe(0);
    const deniedEvents = await db.query<{ data: Record<string, unknown> }>(
      `select data from run_events where run_id = $1 and type = 'access.denied'`,
      [runId],
    );
    expect(deniedEvents.length).toBeGreaterThan(0);
    expect(deniedEvents[0]?.data.reasonCode).toBe("DELEGATION_EXPIRED");
  });

  it("fails closed without a service fallback when the run identity is missing", async () => {
    const { scripted } = await startApp(
      [
        { toolCalls: [{ callId: "c1", name: "list_items", arguments: {} }] },
        { content: "done" },
      ],
      "queue",
    );
    const agent = await createAgent("identity-agent", {
      instructions: "List items.",
      model: { model: "scripted" },
      tools: [readTool],
    });
    const conversationId = await createConversation(agent.deploymentId);
    const sent = await request("POST", `/v1/sessions/${conversationId}/messages`, {
      content: "list them",
    });
    const runId = sent.body.runId as string;
    await db.query(`update runs set principal_id = '' where id = $1`, [runId]);

    const executor = new LocalRunExecutor({
      db,
      config: testConfig("queue"),
      modelFactory: () => scripted,
    });
    await executor.executeRun(runId);

    expect(await toolEffectCount()).toBe(0);
    const row = await db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
    expect(row?.status).toBe("failed");
    const deniedEvents = await db.query<{ data: Record<string, unknown> }>(
      `select data from run_events where run_id = $1 and type = 'access.denied'`,
      [runId],
    );
    expect(deniedEvents[0]?.data.reasonCode).toBe("MISSING_IDENTITY");
  });

  it("spawns a child session whose tools still require the caller's intersecting grants", async () => {
    await startApp([
      { toolCalls: [{ callId: "c1", name: "list_items", arguments: {} }] },
      { content: "child done" },
    ]);
    const parent = await createAgent("parent-agent", {
      instructions: "Parent.",
      model: { model: "scripted" },
      tools: [],
    });
    const specialist = await createAgent("specialist-agent", {
      instructions: "Specialist.",
      model: { model: "scripted" },
      tools: [readTool],
    });
    const parentSession = await createConversation(parent.deploymentId);
    const child = await request("POST", `/v1/sessions/${parentSession}/sessions`, {
      agentId: specialist.agentId,
      message: "list for me",
    });
    expect(child.status, JSON.stringify(child.body)).toBe(200);
    await pollUntil(async () => (await toolEffectCount()) >= 1);
    expect(await toolEffectCount()).toBeGreaterThanOrEqual(1);
    // Wait for the asynchronous child session run and handleOutcome message
    // persistence to settle before teardown closes the database pool.
    await pollUntil(async () => {
      const row = await db.one<{ status: string | null }>(
        `select descriptor->>'status' as status from sessions where session_id = $1`,
        [child.body.sessionId],
      );
      if (!["completed", "failed", "cancelled", "closed"].includes(row?.status ?? "")) {
        return false;
      }
      const message = await db.one<{ ok: number }>(
        `select 1 as ok from session_messages
         where session_id = $1 and payload->>'type' in ('result', 'error')
         limit 1`,
        [child.body.sessionId],
      );
      return Boolean(message?.ok);
    });
  });
});
