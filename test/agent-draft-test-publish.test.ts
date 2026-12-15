import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for draft test/publish tests");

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
  workerId: "draft-test-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const legacyConfig: AgentVersionConfig = {
  instructions: "Production instructions.",
  model: { model: "scripted" },
};

const draftConfig: AgentVersionConfig = {
  instructions: "Draft instructions for testing.",
  model: { model: "scripted" },
  tools: [
    {
      name: "http_tool",
      description: "Calls a backend",
      kind: "http",
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
      url: "http://127.0.0.1:9/should-not-be-called-in-fixture",
      method: "GET",
      allowedHosts: ["127.0.0.1"],
    },
  ],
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

async function createLegacyAgent() {
  const created = await request("POST", "/v1/agents", { name: "support-agent", config: legacyConfig });
  expect(created.status).toBe(200);
  const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {});
  expect(deployed.status).toBe(200);
  return { agentId: created.body.id as string, deploymentId: deployed.body.id as string, versionId: deployed.body.versionId as string };
}

async function createDraft(agentId: string) {
  const created = await request("POST", "/v1/agent-drafts", { agentId, config: draftConfig });
  expect(created.status).toBe(201);
  return created.body.draft as Record<string, any>;
}

async function publishedVersionCount(agentId: string) {
  const row = await db.one<{ count: number }>(
    `select count(*)::int as count from agent_versions where agent_id = $1 and published = true`,
    [agentId],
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
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "builder-a",
    role: "user",
    apiKey: "builder-key",
  });
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-22 draft test runs and publish", () => {
  it("runs fixture tests in a sandbox without touching production deployments or versions", async () => {
    await startApp([
      { toolCalls: [{ callId: "c1", name: "http_tool", arguments: { q: "x" } }] },
      { content: "fixture done" },
      { content: "production reply" },
    ]);
    const { agentId, deploymentId } = await createLegacyAgent();
    const draft = await createDraft(agentId);

    const tested = await request("POST", `/v1/agent-drafts/${draft.id}/test-runs`, {
      mode: "fixture",
      content: "ping",
    });
    expect(tested.status, JSON.stringify(tested.body)).toBe(201);
    expect(tested.body.testRun).toMatchObject({
      mode: "fixture",
      status: "completed",
      configHash: draft.configHash,
    });
    expect(tested.body.testRun.sideEffects).toEqual([{ tool: "http_tool", mode: "fixture" }]);
    expect(tested.body.testRun.output).toContain("fixture done");

    expect(await publishedVersionCount(agentId)).toBe(1);
    const detail = await request("GET", `/v1/agents/${agentId}`);
    expect(detail.body.deployments.map((d: any) => d.id)).not.toContain(tested.body.testRun.id);
    expect(detail.body.deployments[0].id).toBe(deploymentId);

    // Production traffic still uses the production deployment afterwards.
    const session = await request("POST", "/v1/sessions", { deploymentId });
    const sent = await request("POST", `/v1/sessions/${session.body.id}/messages`, { content: "hi" });
    expect(sent.status).toBe(200);
    const run = await db.one<{ status: string; agent_version_id: string }>(
      `select status, agent_version_id from runs where id = $1`,
      [sent.body.runId],
    );
    expect(run?.status).toBe("completed");

    const draftDetail = await request("GET", `/v1/agent-drafts/${draft.id}`);
    expect(draftDetail.body.draft.testStale).toBe(false);
    expect(draftDetail.body.draft.lastTestRun.id).toBe(tested.body.testRun.id);
  });

  it("requires explicit confirmation and a grant for live tests", async () => {
    await startApp([
      { toolCalls: [{ callId: "c1", name: "http_tool", arguments: { q: "x" } }] },
      { content: "live done" },
    ]);
    const { agentId } = await createLegacyAgent();
    const draft = await createDraft(agentId);

    const unconfirmed = await request("POST", `/v1/agent-drafts/${draft.id}/test-runs`, { mode: "live", content: "ping" });
    expect(unconfirmed.status).toBe(403);
    expect(unconfirmed.body.error.code).toBe("LIVE_TEST_CONFIRMATION_REQUIRED");

    const unauthorized = await request(
      "POST",
      `/v1/agent-drafts/${draft.id}/test-runs`,
      { mode: "live", live: true, content: "ping" },
      "builder-key",
    );
    expect(unauthorized.status).toBe(403);
    expect(unauthorized.body.error.code).toBe("LIVE_TEST_NOT_AUTHORIZED");

    const live = await request("POST", `/v1/agent-drafts/${draft.id}/test-runs`, {
      mode: "live",
      live: true,
      content: "ping",
    });
    expect(live.status).toBe(201);
    expect(live.body.testRun).toMatchObject({ mode: "live", status: "completed" });
    expect(live.body.testRun.sideEffects).toEqual([{ tool: "http_tool", mode: "live" }]);
  });

  it("marks earlier test evidence stale after the draft is edited", async () => {
    await startApp([{ content: "first run" }]);
    const { agentId } = await createLegacyAgent();
    const draft = await createDraft(agentId);
    const tested = await request("POST", `/v1/agent-drafts/${draft.id}/test-runs`, { content: "ping" });
    expect(tested.status).toBe(201);

    const saved = await request("PUT", `/v1/agent-drafts/${draft.id}`, {
      config: { ...draftConfig, instructions: "Edited after test." },
      revision: 1,
    });
    expect(saved.status).toBe(200);
    const detail = await request("GET", `/v1/agent-drafts/${draft.id}`);
    expect(detail.body.draft.testStale).toBe(true);
    expect(detail.body.draft.lastTestRun.configHash).toBe(draft.configHash);
    expect(detail.body.draft.configHash).not.toBe(draft.configHash);
  });

  it("publishes one immutable version and deduplicates a repeated publish command", async () => {
    await startApp([]);
    const { agentId } = await createLegacyAgent();
    const draft = await createDraft(agentId);

    const published = await request("POST", `/v1/agent-drafts/${draft.id}/publish`, {
      revision: 1,
      expectedConfigHash: draft.configHash,
    });
    expect(published.status).toBe(201);
    expect(published.body).toMatchObject({ version: 2, draftId: draft.id, deduplicated: false });
    expect(await publishedVersionCount(agentId)).toBe(2);

    const detail = await request("GET", `/v1/agents/${agentId}`);
    const v2 = detail.body.versions.find((v: any) => v.version === 2);
    expect(v2.config.instructions).toBe("Draft instructions for testing.");

    const again = await request("POST", `/v1/agent-drafts/${draft.id}/publish`, {
      revision: 1,
      expectedConfigHash: draft.configHash,
    });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ versionId: published.body.versionId, version: 2, deduplicated: true });
    expect(await publishedVersionCount(agentId)).toBe(2);

    const draftAfter = await request("GET", `/v1/agent-drafts/${draft.id}`);
    expect(draftAfter.body.draft.publishedVersionId).toBe(published.body.versionId);
  });

  it("conflicts when publishing a stale revision or digest after a concurrent save", async () => {
    await startApp([]);
    const { agentId } = await createLegacyAgent();
    const draft = await createDraft(agentId);
    const edited = await request("PUT", `/v1/agent-drafts/${draft.id}`, {
      config: { ...draftConfig, instructions: "Concurrent edit." },
      revision: 1,
    });
    expect(edited.status).toBe(200);

    const staleRevision = await request("POST", `/v1/agent-drafts/${draft.id}/publish`, { revision: 1 });
    expect(staleRevision.status).toBe(409);
    expect(staleRevision.body.error.code).toBe("REVISION_CONFLICT");

    const staleDigest = await request("POST", `/v1/agent-drafts/${draft.id}/publish`, {
      expectedConfigHash: draft.configHash,
    });
    expect(staleDigest.status).toBe(409);
    expect(staleDigest.body.error.code).toBe("PUBLISH_CONFLICT");
    expect(await publishedVersionCount(agentId)).toBe(1);
  });
});
