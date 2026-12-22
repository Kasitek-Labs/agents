import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for live chat deployment tests");

let db: Database;
let app: FastifyInstance;

const baseConfig: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "live-chat-version-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const baseAgentConfig: AgentVersionConfig = {
  instructions: "Base instructions.",
  model: { model: "scripted" },
};

const webTool = {
  name: "web_search",
  description: "Search the web",
  kind: "echo" as const,
  inputSchema: { type: "object", properties: { query: { type: "string" } } },
};

const withWebTool: AgentVersionConfig = {
  ...baseAgentConfig,
  instructions: "Version with web tools.",
  tools: [webTool],
};

async function start(turns: Parameters<typeof createScriptedModelAdapter>[0], overrides: Partial<ServerConfig> = {}) {
  if (app) await app.close();
  const model = createScriptedModelAdapter(turns);
  app = buildApp({ db, config: { ...baseConfig, ...overrides }, modelFactory: () => model });
  await app.listen({ port: 0, host: "127.0.0.1" });
  return model;
}

async function request(method: string, url: string, payload?: unknown) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: "Bearer test-key" },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function createAgent() {
  const created = await request("POST", "/v1/agents", { name: "chat-version-agent", config: baseAgentConfig });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return { agentId: created.body.id as string, versionId: created.body.versionId as string };
}

async function createVersion(agentId: string, config: AgentVersionConfig) {
  const created = await request("POST", `/v1/agents/${agentId}/versions`, { config });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return created.body.id as string;
}

async function activate(agentId: string, versionId: string) {
  const activated = await request("POST", `/v1/agents/${agentId}/activate`, { versionId });
  expect([200, 201], JSON.stringify(activated.body)).toContain(activated.status);
  return activated.body.pointer.deploymentId as string;
}

async function rollback(agentId: string, toVersionId: string) {
  const rolled = await request("POST", `/v1/agents/${agentId}/rollback`, { toVersionId });
  expect(rolled.status, JSON.stringify(rolled.body)).toBe(200);
  return rolled.body.pointer.deploymentId as string;
}

async function createChat(agentId: string, extra: Record<string, unknown> = {}) {
  const created = await request("POST", "/v1/sessions", { agentId, ...extra });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return created.body as Record<string, any>;
}

async function send(sessionId: string, content: string, extra: Record<string, unknown> = {}) {
  const sent = await request("POST", `/v1/sessions/${sessionId}/messages`, { content, ...extra });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return sent.body as Record<string, any>;
}

async function runRow(runId: string) {
  return db.one<{
    agent_version_id: string;
    agent_version: number;
    deployment_id: string;
    version_source: string;
  }>(
    `select agent_version_id, agent_version, deployment_id, version_source from runs where id = $1`,
    [runId],
  );
}

async function toolEffectCount() {
  const row = await db.one<{ count: number }>(
    `select count(*)::int as count from tool_effects where tenant_id = 'tenant-a'`,
  );
  return row?.count ?? 0;
}

function toolNames(call: { tools?: ReadonlyArray<{ name?: string }> } | undefined): string[] {
  return (call?.tools ?? []).map((tool) => String(tool.name ?? ""));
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

describe("live chat deployment tracking", () => {
  it("follows deploy and rollback on the next message while preserving chat id, history and run provenance", async () => {
    const model = await start([
      { content: "v2 answer" },
      { toolCalls: [{ callId: "c1", name: "web_search", arguments: { query: "news" } }] },
      { content: "v3 answer" },
      { toolCalls: [{ callId: "c2", name: "web_search", arguments: { query: "blocked" } }] },
      { content: "paused answer" },
      { content: "v2 again" },
    ]);
    const { agentId } = await createAgent();
    const v2 = await createVersion(agentId, { ...baseAgentConfig, instructions: "Version two without web tools." });
    const deployment2 = await activate(agentId, v2);
    const chat = await createChat(agentId);
    const sessionId = chat.sessionId as string;
    expect(chat.deploymentId).toBe(deployment2);
    expect(chat.deploymentPinned).toBe(false);

    const first = await send(sessionId, "hello on v2");
    expect(first.version).toBe(2);
    expect(toolNames(model.calls[0])).toEqual([]);
    expect(await runRow(first.runId)).toMatchObject({
      agent_version_id: v2,
      agent_version: 2,
      deployment_id: deployment2,
      version_source: "active",
    });

    const v3 = await createVersion(agentId, withWebTool);
    const deployment3 = await activate(agentId, v3);
    const effectsBefore = await toolEffectCount();
    const second = await send(sessionId, "search on v3");
    expect(second.version).toBe(3);
    expect(toolNames(model.calls[1])).toContain("web_search");
    expect(await toolEffectCount()).toBeGreaterThan(effectsBefore);
    expect(await runRow(second.runId)).toMatchObject({
      agent_version_id: v3,
      agent_version: 3,
      deployment_id: deployment3,
      version_source: "active",
    });
    const afterV3 = await request("GET", `/v1/sessions/${sessionId}`);
    expect(afterV3.body.session.deploymentId).toBe(deployment3);
    expect(afterV3.body.session.effectiveVersion).toBe(3);
    expect(afterV3.body.session.deploymentPinned).toBe(false);

    // Paused active deployment: the turn still records v3 and the access gate
    // denies the tool effect.
    await request("POST", `/v1/deployments/${deployment3}/pause`, { reason: "maintenance" });
    const effectsBeforePause = await toolEffectCount();
    const paused = await send(sessionId, "search while paused");
    expect(paused.version).toBe(3);
    expect(await toolEffectCount()).toBe(effectsBeforePause);
    const denied = await db.one<{ data: Record<string, unknown> }>(
      `select data from run_events where run_id = $1 and type = 'access.denied' order by id desc limit 1`,
      [paused.runId],
    );
    expect(denied?.data.reasonCode).toBe("DEPLOYMENT_PAUSED");

    const rolled = await rollback(agentId, v2);
    expect(rolled).toBe(deployment2);
    const third = await send(sessionId, "back on v2");
    expect(third.version).toBe(2);
    expect(toolNames(model.calls[5])).toEqual([]);
    expect(await runRow(third.runId)).toMatchObject({
      agent_version_id: v2,
      agent_version: 2,
      deployment_id: deployment2,
    });

    const detail = await request("GET", `/v1/sessions/${sessionId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.session.id).toBe(sessionId);
    expect(detail.body.session.effectiveVersion).toBe(2);
    expect(detail.body.session.versionSource).toBe("active");
    expect(detail.body.messages.map((message: any) => message.content)).toEqual([
      "hello on v2",
      "v2 answer",
      "search on v3",
      "v3 answer",
      "search while paused",
      "paused answer",
      "back on v2",
      "v2 again",
    ]);
    expect(
      detail.body.messages
        .filter((message: any) => message.role === "assistant")
        .map((message: any) => message.version),
    ).toEqual([2, 3, 3, 2]);
  });

  it("keeps explicit pins fixed while unpinned chats move, and leaves Draft sessions unbound", async () => {
    const model = await start([
      { content: "pinned v1 answer" },
      { content: "unpinned v2 answer" },
      { content: "still pinned v1" },
      { content: "pinned at creation v2" },
    ]);
    const { agentId, versionId: v1 } = await createAgent();
    const deployment1 = await activate(agentId, v1);
    const v2 = await createVersion(agentId, withWebTool);
    const deployment2 = await activate(agentId, v2);

    const pinnedByDeployment = await createChat(agentId, { deploymentId: deployment1 });
    expect(pinnedByDeployment.deploymentPinned).toBe(true);
    const pinnedRow = await db.one<{ deployment_id: string; deployment_pinned: boolean }>(
      `select deployment_id, deployment_pinned from sessions where session_id = $1`,
      [pinnedByDeployment.sessionId],
    );
    expect(pinnedRow).toMatchObject({ deployment_id: deployment1, deployment_pinned: true });
    const pinnedFirst = await send(pinnedByDeployment.sessionId, "pinned hello");
    expect(pinnedFirst.version).toBe(1);
    expect(toolNames(model.calls[0])).not.toContain("web_search");

    const unpinned = await createChat(agentId);
    expect(unpinned.deploymentId).toBe(deployment2);
    const unpinnedTurn = await send(unpinned.sessionId, "unpinned hello");
    expect(unpinnedTurn.version).toBe(2);
    expect(toolNames(model.calls[1])).toContain("web_search");

    // The pinned chat keeps v1 even after the pointer moved to v2.
    const pinnedAgain = await send(pinnedByDeployment.sessionId, "pinned again");
    expect(pinnedAgain.version).toBe(1);
    expect(toolNames(model.calls[2])).not.toContain("web_search");
    const pinnedDetail = await request("GET", `/v1/sessions/${pinnedByDeployment.sessionId}`);
    expect(pinnedDetail.body.session.deploymentPinned).toBe(true);
    expect(pinnedDetail.body.session.deploymentVersion).toBe(1);
    expect(pinnedDetail.body.session.activeVersion).toBe(2);
    expect(pinnedDetail.body.session.effectiveVersion).toBe(1);

    // pinned: true binds to the deployment resolved at creation.
    const pinnedAtCreation = await createChat(agentId, { pinned: true });
    expect(pinnedAtCreation.deploymentPinned).toBe(true);
    expect(pinnedAtCreation.deploymentId).toBe(deployment2);
    const atCreationTurn = await send(pinnedAtCreation.sessionId, "pinned at creation");
    expect(atCreationTurn.version).toBe(2);

    const draft = await request("POST", "/v1/agent-drafts", {
      agentId,
      config: { ...baseAgentConfig, instructions: "Draft instructions." },
    });
    expect(draft.status).toBe(201);
    const draftChat = await request("POST", "/v1/sessions", {
      agentId,
      mode: "draft",
      draftId: draft.body.draft.id,
    });
    expect(draftChat.status).toBe(200);
    expect(draftChat.body.deploymentId).toBeNull();
    expect(draftChat.body.deploymentPinned).toBe(false);
  });

  it("carries compatible model overrides and clears overrides bound to another connection", async () => {
    const model = await start([
      { content: "compatible override answer" },
      { content: "new connection answer" },
    ]);
    const connectionA = "conn-a";
    const connectionB = "conn-b";
    for (const [id, name] of [[connectionA, "Connection A"], [connectionB, "Connection B"]] as const) {
      await db.query(
        `insert into provider_connections(
           id, tenant_id, name, preset_id, protocol, base_url, status, encrypted_api_key
         ) values ($1, 'tenant-a', $2, 'openai', 'openai', 'http://127.0.0.1:9', 'active', 'placeholder')`,
        [id, name],
      );
    }
    const { agentId } = await createAgent();
    const v1 = await createVersion(agentId, {
      instructions: "Version one uses connection A.",
      model: { model: "model-a", connectionId: connectionA },
    });
    await activate(agentId, v1);
    const chat = await createChat(agentId, {
      model: { connectionId: connectionA, model: "model-a-2" },
    });

    const compatible = await send(chat.sessionId, "use the same connection");
    expect(compatible.version).toBe(2);
    expect(model.calls[0]).toMatchObject({ model: "model-a-2" });
    const runOne = await db.one<{ input: Record<string, unknown> }>(
      `select input from runs where id = $1`,
      [compatible.runId],
    );
    expect(runOne?.input).toMatchObject({ model: "model-a-2", modelConnectionId: connectionA });

    const v2 = await createVersion(agentId, {
      instructions: "Version two uses connection B.",
      model: { model: "model-b", connectionId: connectionB },
    });
    await activate(agentId, v2);
    const incompatible = await send(chat.sessionId, "connection changed");
    expect(incompatible.version).toBe(3);
    expect(model.calls[1]).toMatchObject({ model: "model-b" });
    const runTwo = await db.one<{ input: Record<string, unknown> }>(
      `select input from runs where id = $1`,
      [incompatible.runId],
    );
    expect(runTwo?.input).toMatchObject({ model: "model-b", modelConnectionId: connectionB });
    const sessionRow = await db.one<{ model: string | null; model_connection_id: string | null }>(
      `select model, model_connection_id from sessions where session_id = $1`,
      [chat.sessionId],
    );
    expect(sessionRow).toMatchObject({ model: null, model_connection_id: null });
  });

  it("keeps in-flight runs and idempotent replays on the original version", async () => {
    const model = await start([
      { content: "in flight on v1", delayMs: 250 },
      { toolCalls: [{ callId: "c1", name: "web_search", arguments: { query: "after" } }] },
      { content: "v2 after deploy" },
      { content: "idempotent replay answer" },
    ]);
    const { agentId, versionId: v1 } = await createAgent();
    const deployment1 = await activate(agentId, v1);
    const chat = await createChat(agentId);
    const sessionId = chat.sessionId as string;

    const pending = send(sessionId, "slow turn", { clientRequestId: "inflight-replay" });
    let startedRun: { id: string } | undefined;
    for (let attempt = 0; attempt < 100 && !startedRun; attempt += 1) {
      startedRun = await db.one<{ id: string }>(
        `select id from runs where session_id = $1 and tenant_id = 'tenant-a' order by created_at asc limit 1`,
        [sessionId],
      );
      if (!startedRun) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(startedRun?.id).toBeTruthy();
    const v2 = await createVersion(agentId, withWebTool);
    const deployment2 = await activate(agentId, v2);
    const completed = await pending;
    expect(completed.version).toBe(1);
    expect(toolNames(model.calls[0])).not.toContain("web_search");
    expect(await runRow(completed.runId)).toMatchObject({
      agent_version: 1,
      deployment_id: deployment1,
    });

    const replay = await request("POST", `/v1/sessions/${sessionId}/messages`, {
      content: "slow turn",
      clientRequestId: "inflight-replay",
    });
    expect(replay.status).toBe(200);
    expect(replay.body.idempotent).toBe(true);
    expect(replay.body.runId).toBe(completed.runId);
    expect(replay.body.version).toBe(1);
    expect(await runRow(replay.body.runId)).toMatchObject({
      agent_version: 1,
      deployment_id: deployment1,
    });
    const runCount = await db.one<{ count: number }>(
      `select count(*)::int as count from runs where session_id = $1`,
      [sessionId],
    );
    expect(runCount?.count).toBe(1);

    const next = await send(sessionId, "next turn");
    expect(next.version).toBe(2);
    expect(toolNames(model.calls[1])).toContain("web_search");
    expect(await runRow(next.runId)).toMatchObject({
      agent_version: 2,
      deployment_id: deployment2,
    });
  });
});
