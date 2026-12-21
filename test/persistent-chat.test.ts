import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for persistent chat tests");

let db: Database;
let app: FastifyInstance;
let baseUrl: string;

const baseConfig: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "persistent-chat-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const agentConfig: AgentVersionConfig = {
  instructions: "Answer questions.",
  model: { model: "scripted" },
};

async function start(
  turns: Parameters<typeof createScriptedModelAdapter>[0],
  configOverrides: Partial<ServerConfig> = {},
  extra: { generateSessionTitles?: boolean } = {},
) {
  if (app) await app.close();
  const model = createScriptedModelAdapter(turns);
  app = buildApp({
    db,
    config: { ...baseConfig, ...configOverrides },
    modelFactory: () => model,
    ...(extra.generateSessionTitles ? { generateSessionTitles: true } : {}),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
  return { model };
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

async function createAgent(name = "chat-agent", config: AgentVersionConfig = agentConfig, key = "test-key") {
  const created = await request("POST", "/v1/agents", { name, config }, key);
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {}, key);
  expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
  return { agentId: created.body.id as string, deploymentId: deployed.body.id as string };
}

async function createDraft(agentId: string, instructions = "Draft instructions.") {
  const draft = await request("POST", "/v1/agent-drafts", {
    agentId,
    config: { ...agentConfig, instructions },
  });
  expect(draft.status, JSON.stringify(draft.body)).toBe(201);
  return draft.body.draft as { id: string; revision: number; configHash: string };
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
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-b",
    role: "user",
    grants: ["agents:read", "sessions:read", "sessions:write", "runs:read", "runs:write", "agents:test", "agents:write"],
    apiKey: "user-b-key",
  });
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("persistent agent chat", () => {
  it("creates on first send, retries idempotently, lists, searches and paginates", async () => {
    await start([{ content: "first answer" }, { content: "second answer" }]);
    const { agentId } = await createAgent();
    const body = {
      agentId,
      message: "Plan the launch checklist",
      clientRequestId: "client-req-1",
    };
    const created = await request("POST", "/v1/sessions", body);
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.sessionId).toBeTruthy();
    expect(created.body.runId).toBeTruthy();
    expect(created.body.title).toBe("Plan the launch checklist");
    expect(created.body.mode).toBe("live");
    expect(created.body.status).toBe("completed");

    const replay = await request("POST", "/v1/sessions", body);
    expect(replay.status).toBe(200);
    expect(replay.body.sessionId).toBe(created.body.sessionId);
    expect(replay.body.runId).toBe(created.body.runId);
    expect(replay.body.idempotent).toBe(true);

    const conflict = await request("POST", "/v1/sessions", { ...body, message: "different" });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("IDEMPOTENCY_CONFLICT");

    const second = await request("POST", `/v1/sessions/${created.body.sessionId}/messages`, {
      content: "Follow up with owners",
      clientRequestId: "client-req-2",
    });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    const replaySecond = await request("POST", `/v1/sessions/${created.body.sessionId}/messages`, {
      content: "Follow up with owners",
      clientRequestId: "client-req-2",
    });
    expect(replaySecond.body.runId).toBe(second.body.runId);
    expect(replaySecond.body.idempotent).toBe(true);

    const detail = await request("GET", `/v1/sessions/${created.body.sessionId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(detail.body.latestRun.resolved_model).toBe("scripted");

    const page = await request("GET", `/v1/sessions/${created.body.sessionId}?limit=2`);
    expect(page.body.messages).toHaveLength(2);
    expect(page.body.hasMore).toBe(true);
    const older = await request(
      "GET",
      `/v1/sessions/${created.body.sessionId}?limit=2&before=${page.body.messages[0].sequence}`,
    );
    expect(older.body.messages.map((m: any) => m.content)).toEqual(["Plan the launch checklist", "first answer"]);

    const listed = await request("GET", "/v1/sessions?agentId=" + agentId);
    expect(listed.body.sessions.some((s: any) => s.id === created.body.sessionId)).toBe(true);
    expect(listed.body.sessions[0]).toMatchObject({
      mode: "live",
      titleManual: false,
      preview: "second answer",
      messageCount: 4,
    });

    const found = await request("GET", "/v1/sessions?q=launch%20checklist");
    expect(found.body.sessions.map((s: any) => s.id)).toContain(created.body.sessionId);
    const missed = await request("GET", "/v1/sessions?q=not-present-anywhere");
    expect(missed.body.sessions).toHaveLength(0);
  });

  it("isolates private chats across users sharing the agent on every route", async () => {
    await start([{ content: "private answer" }, { content: "intruder answer" }]);
    const { agentId } = await createAgent();
    const created = await request("POST", "/v1/sessions", {
      agentId,
      message: "secret project",
      clientRequestId: "secret-1",
    });
    const id = created.body.sessionId as string;
    const runId = created.body.runId as string;

    const other = (method: string, url: string, payload?: unknown) => request(method, url, payload, "user-b-key");
    expect((await other("GET", `/v1/sessions/${id}`)).status).toBe(404);
    expect((await other("GET", `/v1/sessions/${id}/transcript`)).status).toBe(404);
    expect((await other("GET", `/v1/sessions/${id}/tree`)).status).toBe(404);
    expect((await other("GET", `/v1/sessions/${id}/activity`)).status).toBe(404);
    expect((await other("GET", `/v1/sessions/${id}/events/stream`)).status).toBe(404);
    expect((await other("POST", `/v1/sessions/${id}/messages`, { content: "hi" })).status).toBe(404);
    expect((await other("POST", `/v1/sessions/${id}/retry`, {})).status).toBe(404);
    expect((await other("POST", `/v1/sessions/${id}/fork`, { atSequence: 1 })).status).toBe(404);
    expect((await other("PATCH", `/v1/sessions/${id}`, { title: "mine" })).status).toBe(404);
    expect((await other("DELETE", `/v1/sessions/${id}`)).status).toBe(404);
    expect((await other("GET", `/v1/runs/${runId}`)).status).toBe(404);
    expect((await other("GET", `/v1/runs/${runId}/events`)).status).toBe(404);
    expect((await other("GET", `/v1/runs/${runId}/events/stream`)).status).toBe(404);
    expect((await other("GET", `/v1/runs/${runId}/activity`)).status).toBe(404);
    expect((await other("GET", `/v1/runs/${runId}/approve`)).status).not.toBe(200);
    expect((await other("GET", `/v1/activity?sessionId=${id}`)).status).toBe(404);
    expect((await other("GET", `/v1/activity?runId=${runId}`)).status).toBe(404);

    const otherList = await other("GET", `/v1/sessions?agentId=${agentId}`);
    expect(otherList.body.sessions).toHaveLength(0);
    const otherSearch = await other("GET", "/v1/sessions?q=secret");
    expect(otherSearch.body.sessions).toHaveLength(0);
    const otherActivity = await other("GET", "/v1/activity");
    expect(JSON.stringify(otherActivity.body.events)).not.toContain("secret project");

    // The owner still sees the chat after attempted access.
    const owner = await request("GET", `/v1/sessions/${id}`);
    expect(owner.status).toBe(200);
    expect(owner.body.messages.map((m: any) => m.content)).toEqual(["secret project", "private answer"]);
  });

  it("renames, archives, restores, detects stale revisions and deletes immediately", async () => {
    await start([{ content: "done" }]);
    const { agentId } = await createAgent();
    const created = await request("POST", "/v1/sessions", {
      agentId,
      message: "initial title",
    });
    const id = created.body.sessionId as string;
    const revision = created.body.revision as number;

    const renamed = await request("PATCH", `/v1/sessions/${id}`, {
      title: "Manual rename",
      expectedRevision: revision,
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.session.title).toBe("Manual rename");
    expect(renamed.body.session.titleManual).toBe(true);
    expect(renamed.body.revision).toBe(revision + 1);

    const stale = await request("PATCH", `/v1/sessions/${id}`, {
      title: "Stale tab",
      expectedRevision: revision,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("REVISION_CONFLICT");
    expect(stale.body.error.details.currentRevision).toBe(revision + 1);

    const archived = await request("POST", `/v1/sessions/${id}/archive`);
    expect(archived.body.archived).toBe(true);
    expect((await request("GET", "/v1/sessions")).body.sessions).toHaveLength(0);
    expect((await request("GET", "/v1/sessions?archived=true")).body.sessions).toHaveLength(1);
    expect((await request("GET", "/v1/sessions?archived=all")).body.sessions).toHaveLength(1);

    const restored = await request("POST", `/v1/sessions/${id}/restore`);
    expect(restored.body.archived).toBe(false);
    expect((await request("GET", "/v1/sessions")).body.sessions).toHaveLength(1);

    const deleted = await request("DELETE", `/v1/sessions/${id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body.deleted).toBe(true);
    expect((await request("GET", "/v1/sessions")).body.sessions).toHaveLength(0);
    expect((await request("GET", `/v1/sessions/${id}`)).status).toBe(404);
    expect((await request("GET", "/v1/sessions?q=initial")).body.sessions).toHaveLength(0);
    expect((await request("POST", `/v1/sessions/${id}/messages`, { content: "late" })).status).toBe(404);
  });

  it("rejects a second simultaneous send in one chat but allows independent chats", async () => {
    await start([{ content: "queued answer" }], { executionMode: "queue" });
    const { agentId } = await createAgent();
    const one = await request("POST", "/v1/sessions", { agentId, message: "first chat" });
    const two = await request("POST", "/v1/sessions", { agentId, message: "second chat" });
    expect(one.status).toBe(200);
    expect(two.status).toBe(200);
    expect(one.body.status).toBe("accepted");
    expect(two.body.status).toBe("accepted");

    const busy = await request("POST", `/v1/sessions/${one.body.sessionId}/messages`, { content: "too soon" });
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe("CHAT_BUSY");
    expect(busy.body.error.retryable).toBe(true);
    expect(busy.body.error.details.activeRunId).toBeTruthy();
  });

  it("retries a failed turn as a distinct attempt without duplicating the user message", async () => {
    const { model } = await start([
      { error: new Error("model boom") },
      { content: "recovered reply" },
    ]);
    const { agentId } = await createAgent();
    const created = await request("POST", "/v1/sessions", {
      agentId,
      message: "try once",
      clientRequestId: "retry-turn",
    });
    const id = created.body.sessionId as string;
    expect(created.body.status).toBe("failed");

    const retried = await request("POST", `/v1/sessions/${id}/retry`, {
      clientRequestId: "retry-attempt-2",
    });
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    expect(retried.body.runId).not.toBe(created.body.runId);
    expect(retried.body.attempt).toBe(2);
    expect(retried.body.status).toBe("completed");

    const detail = await request("GET", `/v1/sessions/${id}`);
    const userMessages = detail.body.messages.filter((m: any) => m.role === "user");
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0].content).toBe("try once");
    expect(detail.body.messages.at(-1).content).toBe("recovered reply");
    expect(model.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("runs durable Draft chats across draft edits, deploy and restart without leaking into Live", { timeout: 20_000 }, async () => {
    const { model } = await start([{ content: "draft reply one" }, { content: "draft reply two" }, { content: "live reply" }]);
    const { agentId } = await createAgent();
    const draft = await createDraft(agentId);
    const created = await request("POST", "/v1/sessions", {
      agentId,
      draftId: draft.id,
      mode: "draft",
      message: "draft question",
      clientRequestId: "draft-turn-1",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.mode).toBe("draft");
    expect(created.body.deploymentId).toBeNull();
    expect(created.body.status).toBe("completed");
    const draftSessionId = created.body.sessionId as string;

    const afterTurn = await db.one<{ mode: string; draft_revision: number; draft_config_hash: string }>(
      `select mode, draft_revision, draft_config_hash from sessions where session_id = $1`,
      [draftSessionId],
    );
    expect(afterTurn).toMatchObject({ mode: "draft", draft_revision: 1, draft_config_hash: draft.configHash });

    // Sandbox deployment is cleaned up, but the chat session and transcript survive.
    const sandboxCount = await db.one<{ count: number }>(
      `select count(*)::int as count from deployments where tenant_id = 'tenant-a' and name like 'draft-chat-%'`,
    );
    expect(sandboxCount?.count).toBe(0);

    // Latest saved draft is captured on the next turn and server builds context.
    const saved = await request("PUT", `/v1/agent-drafts/${draft.id}`, {
      config: { ...agentConfig, instructions: "Edited draft instructions." },
      revision: 1,
    });
    expect(saved.status).toBe(200);
    const second = await request("POST", `/v1/sessions/${draftSessionId}/messages`, {
      content: "second draft question",
    });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.draftRevision).toBe(2);
    const secondCall = model.calls[1]!;
    expect(JSON.stringify(secondCall.messages)).toContain("draft reply one");
    expect(JSON.stringify(secondCall.messages)).toContain("second draft question");

    // Publishing and deploying leaves Draft history intact and creates no Live session.
    const published = await request("POST", `/v1/agent-drafts/${draft.id}/publish`, {
      revision: 2,
      expectedConfigHash: saved.body.draft.configHash,
    });
    expect(published.status, JSON.stringify(published.body)).toBe(201);
    const live = await request("POST", "/v1/sessions", {
      agentId,
      message: "live question",
    });
    expect(live.status, JSON.stringify(live.body)).toBe(200);
    expect(live.body.sessionId).not.toBe(draftSessionId);
    const draftDetail = await request("GET", `/v1/sessions/${draftSessionId}`);
    expect(draftDetail.status).toBe(200);
    expect(JSON.stringify(draftDetail.body.messages)).not.toContain("live question");
    const liveDetail = await request("GET", `/v1/sessions/${live.body.sessionId}`);
    expect(JSON.stringify(liveDetail.body.messages)).not.toContain("draft reply one");
    const draftChats = await request("GET", `/v1/sessions?mode=draft&agentId=${agentId}`);
    expect(draftChats.body.sessions.map((s: any) => s.id)).toContain(draftSessionId);
    const liveChats = await request("GET", `/v1/sessions?mode=live&agentId=${agentId}`);
    expect(liveChats.body.sessions.map((s: any) => s.id)).toContain(live.body.sessionId);
    expect(liveChats.body.sessions.map((s: any) => s.id)).not.toContain(draftSessionId);

    // Restart the server: history and context continue.
    await start([{ content: "after restart" }]);
    const resumed = await request("POST", `/v1/sessions/${draftSessionId}/messages`, {
      content: "after restart question",
    });
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    const after = await request("GET", `/v1/sessions/${draftSessionId}`);
    expect(after.body.messages.some((m: any) => m.content === "after restart")).toBe(true);
  });
});
