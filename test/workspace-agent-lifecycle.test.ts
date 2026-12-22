import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { lifecycleInventory } from "../packages/core/src/workspace-agents.js";
import { AgentServerClient, type AgentServerError } from "../sdk/typescript/src/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for workspace lifecycle tests");

let db: Database;
let app: FastifyInstance;
let baseUrl: string;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "owner-key",
  tenantId: "tenant-a",
  principalId: "owner",
  executionMode: "inline",
  model: { mode: "deterministic", apiKey: "", model: "deterministic" },
  workerId: "workspace-lifecycle-test",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: "workspace-lifecycle-secrets-key-32chars",
};

const agentConfig = (instructions: string) => ({
  instructions,
  model: { model: "deterministic" },
  tools: [],
});

async function call(
  method: string,
  path: string,
  key: string,
  payload?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await app.inject({
    method: method as never,
    url: path,
    headers: { authorization: `Bearer ${key}`, ...headers },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
  return {
    status: response.statusCode,
    body: response.json() as Record<string, any>,
    headers: response.headers,
  };
}

async function waitForRun(client: AgentServerClient, runId: string) {
  const deadline = Date.now() + 15_000;
  let result = await client.getRun(runId);
  while (!["completed", "failed", "cancelled"].includes(result.run.status) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 40));
    result = await client.getRun(runId);
  }
  return result;
}

async function sendAndVersion(client: AgentServerClient, sessionId: string, content: string): Promise<string> {
  const sent = await client.sendSessionMessage(sessionId, content);
  const run = await waitForRun(client, sent.runId);
  expect(run.run.status, JSON.stringify(run)).toBe("completed");
  const row = await db.one<{ agent_version_id: string }>(
    `select agent_version_id from runs where id = $1`,
    [sent.runId],
  );
  return row!.agent_version_id;
}

async function tableCount(table: string): Promise<number> {
  const row = await db.one<{ count: number }>(`select count(*)::int as count from ${table}`);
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
    principalId: "owner",
    role: "admin",
    apiKey: "owner-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Bravo",
    principalId: "owner-b",
    role: "admin",
    apiKey: "bravo-key",
  });
  app = buildApp({ db, config, modelFactory: createDeterministicModelFactory() });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("agent-centric workspace lifecycle (issue #125)", () => {
  it("creates ungrouped draft-only agents, tests them before deploy and refuses ordinary invocation with AGENT_NOT_DEPLOYED and zero side effects", async () => {
    const admin = new AgentServerClient({ baseUrl, apiKey: "owner-key" });
    const created = await admin.createAgent("Ungrouped Strategist", agentConfig("Draft instructions v1."));
    expect(created.id).toBeTruthy();
    expect(created.projectId).toBeNull();
    expect(created.versionId).toBeTruthy();
    expect(created.draftId).toBeTruthy();
    expect(created.draftRevision).toBe(1);
    expect(created.lifecycleMode).toBe(true);
    expect(created.changeStatus).toBe("draft_only");

    const inventory = await admin.listWorkspaceAgents();
    expect(inventory.agents.map((agent) => agent.id)).toEqual([created.id]);
    expect(inventory.agents[0]).toMatchObject({
      id: created.id,
      projectId: null,
      project: null,
      live: null,
      liveVersion: null,
      changeStatus: "draft_only",
      draftRevision: 1,
    });
    expect(inventory.counts).toMatchObject({
      all: 1,
      ungrouped: 1,
      draftOnly: 1,
      live: 0,
      filtered: 1,
    });

    const blocked = await call("POST", "/v1/sessions", "owner-key", { agentId: created.id });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("AGENT_NOT_DEPLOYED");
    expect(await tableCount("sessions")).toBe(0);
    expect(await tableCount("deployments")).toBe(0);
    expect(await tableCount("runs")).toBe(0);
    expect(await tableCount("outbox_jobs")).toBe(0);
    expect(await tableCount("environment_pointers")).toBe(0);

    // Playground/draft test executes the candidate without creating Live.
    const tested = await admin.testAgentDraft(created.draftId!, { mode: "fixture", content: "playground check" });
    expect(tested.testRun.mode).toBe("fixture");
    expect(tested.testRun.status).toBe("completed");
    expect(tested.testRun.output).toContain("deterministic:playground check");
    const afterTest = await admin.getWorkspaceAgent(created.id);
    expect(afterTest.live).toBeNull();
    expect(afterTest.agent.changeStatus).toBe("draft_only");
    expect(afterTest.draft!.testStale).toBe(false);
    expect((afterTest.draft as any).lastTestRun.id).toBe(tested.testRun.id);

    const editedConfig = agentConfig("Draft instructions v2 with newer edits.");
    const saved = await admin.updateWorkspaceAgentDraft(created.id, {
      config: editedConfig,
      revision: 1,
      expectedConfigHash: afterTest.draft!.configHash,
    });
    expect(saved.revision).toBe(2);
    const detail = await admin.getWorkspaceAgent(created.id);
    expect(detail.draft).toMatchObject({ revision: 2, staleBase: false, testStale: true });
    expect((detail.draft!.config as any).instructions).toBe("Draft instructions v2 with newer edits.");
    expect(detail.live).toBeNull();

    const stale = (await admin
      .updateWorkspaceAgentDraft(created.id, { config: agentConfig("Stale overwrite."), revision: 1 })
      .catch((error) => error)) as AgentServerError;
    expect(stale.status).toBe(409);
    expect(stale.code).toBe("REVISION_CONFLICT");
    expect((stale.body as any).error.details.currentRevision).toBe(2);
    const recovered = await admin.updateWorkspaceAgentDraft(created.id, {
      config: agentConfig("Recovered edit."),
      revision: 2,
    });
    expect(recovered.revision).toBe(3);

    // Discard before first deploy restores the initial version and bumps revision.
    const discarded = await admin.discardWorkspaceAgentDraft(created.id, { revision: 3 });
    expect(discarded.revision).toBe(4);
    expect((discarded.draft.config as any).instructions).toBe("Draft instructions v1.");
    const afterDiscard = await admin.getWorkspaceAgent(created.id);
    expect(afterDiscard.agent.changeStatus).toBe("draft_only");
    expect(afterDiscard.versions[0]).toMatchObject({ version: 1, currentlyLive: false, activated: false });

    const deleted = await admin.deleteWorkspaceAgent(created.id);
    expect(deleted.deleted).toBe(true);
    expect((await call("GET", `/v1/workspace/agents/${created.id}`, "owner-key")).status).toBe(404);
  }, 60_000);

  it("reproduces the Ripple reference journey with restricted keys, draft isolation, pinned sessions, deploy, rollback and tenant isolation", async () => {
    const admin = new AgentServerClient({ baseUrl, apiKey: "owner-key" });
    const growthProject = await admin.createProject({ name: "Ripple", description: "Ripple agents" });
    const engineeringProject = await admin.createProject({ name: "Engineering", description: "Engineering agents" });
    const growthProjectId = growthProject.project.id;
    const engineeringProjectId = engineeringProject.project.id;

    const growthKey = await admin.createApiKey({
      label: "Ripple backend",
      projectId: growthProjectId,
      grants: ["agents:read", "agents:author", "agents:test", "agents:deploy", "agents:invoke", "runs:read"],
    });
    expect(growthKey.projectId).toBe(growthProjectId);
    expect(growthKey.grants).toEqual(["agents:read", "agents:author", "agents:test", "agents:deploy", "agents:invoke", "runs:read"]);
    const growth = new AgentServerClient({ baseUrl, apiKey: growthKey.key });

    // Admin creates unrelated ungrouped and Engineering agents.
    const ungrouped = await admin.createAgent("Ungrouped Assistant", agentConfig("Ungrouped live."));
    const engineering = await admin.createAgent(
      "Engineering Assistant",
      agentConfig("Engineering live."),
      { projectId: engineeringProjectId },
    );
    expect(ungrouped.projectId).toBeNull();
    expect(engineering.projectId).toBe(engineeringProjectId);
    await admin.deployWorkspaceAgent(ungrouped.id, { revision: 1 });
    await admin.deployWorkspaceAgent(engineering.id, { revision: 1 });

    // Restricted key cannot override its group via query, body, headers or ids.
    const wrongProjectQuery = await call("GET", `/v1/workspace/agents?projectId=${engineeringProjectId}`, growthKey.key);
    expect(wrongProjectQuery.status).toBe(403);
    expect(wrongProjectQuery.body.error.code).toBe("KEY_PROJECT_RESTRICTED");
    const wrongProjectBody = await call(
      "POST",
      "/v1/workspace/agents",
      growthKey.key,
      { name: "Escape", config: agentConfig("Nope."), projectId: engineeringProjectId },
    );
    expect(wrongProjectBody.status).toBe(403);
    expect(wrongProjectBody.body.error.code).toBe("KEY_PROJECT_RESTRICTED");
    const wrongProjectHeader = await call(
      "POST",
      "/v1/workspace/agents",
      growthKey.key,
      { name: "Escape", config: agentConfig("Nope.") },
      { "x-project-id": engineeringProjectId },
    );
    expect(wrongProjectHeader.status).toBe(403);
    expect(wrongProjectHeader.body.error.code).toBe("KEY_PROJECT_RESTRICTED");
    const scopedList = await growth.listWorkspaceAgents();
    expect(scopedList.agents).toEqual([]);
    expect(scopedList.counts.all).toBe(0);

    // Growth creates both agents through the SDK without environment IDs.
    const campaign = await growth.createAgent("Campaign Strategist", agentConfig("Campaign instructions v1."));
    const writer = await growth.createAgent("Content Writer", agentConfig("Writer instructions v1."));
    expect(campaign.projectId).toBe(growthProjectId);
    expect(writer.projectId).toBe(growthProjectId);

    const growthInventory = await growth.listWorkspaceAgents({ projectId: growthProjectId });
    expect(growthInventory.agents.map((agent) => agent.id).sort()).toEqual([campaign.id, writer.id].sort());
    expect(growthInventory.agents.every((agent) => agent.project?.id === growthProjectId)).toBe(true);
    expect(growthInventory.agents.find((agent) => agent.id === campaign.id)).toMatchObject({
      projectId: growthProjectId,
      live: null,
      changeStatus: "draft_only",
    });
    expect(growthInventory.counts).toMatchObject({ all: 2, filtered: 2, draftOnly: 2, live: 0, ungrouped: 0 });
    expect(growthInventory.counts.byProject[growthProjectId]).toBe(2);
    expect(growthInventory.agents[0]!.createdBy.integration).toBe("Ripple backend");

    const adminInventory = await admin.listWorkspaceAgents();
    expect(adminInventory.agents.map((agent) => agent.id).sort()).toEqual(
      [ungrouped.id, engineering.id, campaign.id, writer.id].sort(),
    );
    expect(adminInventory.counts).toMatchObject({ all: 4, ungrouped: 1, live: 2, draftOnly: 2 });
    const growthFilter = await admin.listWorkspaceAgents({ projectId: growthProjectId });
    expect(growthFilter.agents.map((agent) => agent.id).sort()).toEqual([campaign.id, writer.id].sort());
    const ungroupedFilter = await admin.listWorkspaceAgents({ ungrouped: true });
    expect(ungroupedFilter.agents.map((agent) => agent.id)).toEqual([ungrouped.id]);
    const search = await admin.listWorkspaceAgents({ q: "campaign" });
    expect(search.agents.map((agent) => agent.id)).toEqual([campaign.id]);
    expect(search.counts.all).toBe(1);
    expect(search.counts.ungrouped).toBe(0);

    // Second tenant cannot see Growth or Alpha agents, projects or counts.
    const bravo = new AgentServerClient({ baseUrl, apiKey: "bravo-key" });
    expect((await bravo.listWorkspaceAgents()).agents).toEqual([]);
    expect((await call("GET", `/v1/workspace/agents/${campaign.id}`, "bravo-key")).status).toBe(404);
    expect((await call("GET", `/v1/workspace/agents/${growthProjectId}`, "bravo-key")).status).toBe(404);

    // Campaign Writer remains draft-only; deploy Campaign Strategist v1.
    expect((await growth.getWorkspaceAgent(writer.id)).live).toBeNull();
    const deployedV1 = await growth.deployWorkspaceAgent(campaign.id, {
      revision: 1,
      expectedLiveRevision: 0,
      name: "growth-live",
    });
    expect(deployedV1).toMatchObject({ agentId: campaign.id, version: 1, deduplicated: false, previousDeploymentId: null });
    expect(deployedV1.pointer).toMatchObject({ deploymentId: deployedV1.deploymentId, revision: 1 });
    const liveV1Detail = await growth.getWorkspaceAgent(campaign.id);
    expect(liveV1Detail.agent).toMatchObject({
      changeStatus: "no_changes",
      liveVersion: 1,
      pointerRevision: 1,
      paused: false,
    });
    expect(liveV1Detail.live).toMatchObject({ deploymentId: deployedV1.deploymentId, versionId: deployedV1.versionId, version: 1 });
    expect(liveV1Detail.versions).toEqual([
      expect.objectContaining({ id: deployedV1.versionId, version: 1, activated: true, currentlyLive: true }),
    ]);
    expect(liveV1Detail.history.map((entry) => entry.action)).toEqual(["activated"]);

    const firstSession = await growth.createAgentSession(campaign.id, { title: "Campaign live chat", pinned: true });
    expect(firstSession.deploymentId).toBe(deployedV1.deploymentId);
    const firstRunVersion = await sendAndVersion(growth, firstSession.id, "hello campaign");
    expect(firstRunVersion).toBe(deployedV1.versionId);

    // Register an echo tool in the Growth scope, then edit instructions/tools in Draft.
    const campaignScope = await db.one<{ project_id: string; environment_id: string }>(
      `select project_id, environment_id from agents where id = $1`,
      [campaign.id],
    );
    const toolCreated = await call(
      "POST",
      "/v1/tools",
      "owner-key",
      {
        name: "echo",
        kind: "echo",
        inputSchema: { type: "object", properties: { text: { type: "string" } } },
        config: { description: "Echo text" },
      },
      {
        "x-project-id": campaignScope!.project_id,
        "x-environment-id": campaignScope!.environment_id,
      },
    );
    expect(toolCreated.status).toBe(200);
    const editedConfig = {
      ...agentConfig("Campaign instructions v2 reviewed."),
      tools: [
        {
          name: "echo",
          description: "Echo text",
          kind: "echo",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
        },
      ],
    };
    const savedDraft = await growth.updateWorkspaceAgentDraft(campaign.id, {
      config: editedConfig,
      revision: 1,
      expectedConfigHash: liveV1Detail.draft!.configHash,
    });
    expect(savedDraft.revision).toBe(2);
    const pendingDetail = await growth.getWorkspaceAgent(campaign.id);
    expect(pendingDetail.agent.changeStatus).toBe("pending_changes");
    expect(pendingDetail.live).toMatchObject({ deploymentId: deployedV1.deploymentId, versionId: deployedV1.versionId });
    expect((pendingDetail.draft!.config as any).instructions).toBe("Campaign instructions v2 reviewed.");
    expect(pendingDetail.draft!.configHash).toBe(savedDraft.draft.configHash);

    const playground = await growth.testAgentDraft(pendingDetail.draft!.id, {
      mode: "fixture",
      content: "playground v2",
    });
    expect(playground.testRun).toMatchObject({
      mode: "fixture",
      status: "completed",
      configHash: pendingDetail.draft!.configHash,
    });
    expect(playground.testRun.output).toContain("deterministic:playground v2");
    expect(playground.testRun.sideEffects).toEqual([{ tool: "echo", mode: "fixture" }]);

    const secondSession = await growth.createAgentSession(campaign.id, { title: "Still v1" });
    expect(secondSession.deploymentId).toBe(deployedV1.deploymentId);
    expect(await sendAndVersion(growth, secondSession.id, "still v1")).toBe(deployedV1.versionId);
    expect((await growth.getWorkspaceAgent(writer.id)).live).toBeNull();

    // Stale deploy guards reject without moving Live.
    const staleDeploy = (await growth
      .deployWorkspaceAgent(campaign.id, {
        revision: 1,
        expectedConfigHash: liveV1Detail.draft!.configHash,
        expectedLiveRevision: 1,
      })
      .catch((error) => error)) as AgentServerError;
    expect(staleDeploy.status).toBe(409);
    expect(staleDeploy.code).toBe("REVISION_CONFLICT");
    const staleLive = (await growth
      .deployWorkspaceAgent(campaign.id, {
        revision: 2,
        expectedConfigHash: savedDraft.draft.configHash,
        expectedLiveRevision: 0,
      })
      .catch((error) => error)) as AgentServerError;
    expect(staleLive.status).toBe(409);
    expect(staleLive.code).toBe("REVISION_CONFLICT");
    expect((await growth.getWorkspaceAgent(campaign.id)).live!.versionId).toBe(deployedV1.versionId);

    const deployedV2 = await growth.deployWorkspaceAgent(campaign.id, {
      revision: 2,
      expectedConfigHash: savedDraft.draft.configHash,
      expectedLiveRevision: 1,
      name: "growth-live-v2",
    });
    expect(deployedV2).toMatchObject({ agentId: campaign.id, version: 2, previousDeploymentId: deployedV1.deploymentId });
    expect(deployedV2.pointer).toMatchObject({ deploymentId: deployedV2.deploymentId, revision: 2 });
    expect(deployedV2.versionId).not.toBe(deployedV1.versionId);
    const liveV2Detail = await growth.getWorkspaceAgent(campaign.id);
    expect(liveV2Detail.agent).toMatchObject({ changeStatus: "no_changes", liveVersion: 2, pointerRevision: 2 });
    expect(liveV2Detail.versions.map((version) => ({ version: version.version, currentlyLive: version.currentlyLive, activated: version.activated }))).toEqual([
      { version: 2, currentlyLive: true, activated: true },
      { version: 1, currentlyLive: false, activated: true },
    ]);
    expect(liveV2Detail.history.map((entry) => entry.action)).toEqual(["promoted", "activated"]);

    // Explicitly pinned conversations stay pinned to v1; new ones use v2.
    expect(await sendAndVersion(growth, firstSession.id, "pinned to v1")).toBe(deployedV1.versionId);
    const thirdSession = await growth.createAgentSession(campaign.id, { title: "v2 chat", pinned: true });
    expect(thirdSession.deploymentId).toBe(deployedV2.deploymentId);
    expect(await sendAndVersion(growth, thirdSession.id, "now v2")).toBe(deployedV2.versionId);

    // Roll back only this agent; Content Writer and unrelated agents never change.
    const writerBefore = await growth.getWorkspaceAgent(writer.id);
    const engineeringBefore = await admin.getWorkspaceAgent(engineering.id);
    const ungroupedBefore = await admin.getWorkspaceAgent(ungrouped.id);
    const rolledBack = await growth.rollbackWorkspaceAgent(campaign.id, { expectedLiveRevision: 2 });
    expect(rolledBack).toMatchObject({
      agentId: campaign.id,
      deploymentId: deployedV1.deploymentId,
      versionId: deployedV1.versionId,
      version: 1,
      previousDeploymentId: deployedV2.deploymentId,
      draftPreserved: true,
    });
    expect(rolledBack.pointer).toMatchObject({ deploymentId: deployedV1.deploymentId, revision: 3 });
    const afterRollback = await growth.getWorkspaceAgent(campaign.id);
    expect(afterRollback.live).toMatchObject({ deploymentId: deployedV1.deploymentId, versionId: deployedV1.versionId });
    expect(afterRollback.draft).toMatchObject({ revision: 2, configHash: savedDraft.draft.configHash, staleBase: true });
    expect(afterRollback.history.map((entry) => entry.action)).toEqual(["rolled_back", "promoted", "activated"]);
    expect((await growth.getWorkspaceAgent(writer.id)).live).toBe(writerBefore.live);
    expect((await growth.getWorkspaceAgent(writer.id)).draft!.revision).toBe(writerBefore.draft!.revision);
    expect((await admin.getWorkspaceAgent(engineering.id)).live!.versionId).toBe(engineeringBefore.live!.versionId);
    expect((await admin.getWorkspaceAgent(ungrouped.id)).live!.versionId).toBe(ungroupedBefore.live!.versionId);

    // Pinned sessions keep their starting deployment; new session uses rolled-back v1.
    expect(await sendAndVersion(growth, thirdSession.id, "still v2 pinned")).toBe(deployedV2.versionId);
    const pinnedRow = await db.one<{ deployment_id: string }>(`select deployment_id from sessions where session_id = $1`, [thirdSession.id]);
    expect(pinnedRow?.deployment_id).toBe(deployedV2.deploymentId);
    const fourthSession = await growth.createAgentSession(campaign.id, { title: "after rollback" });
    expect(fourthSession.deploymentId).toBe(deployedV1.deploymentId);
    expect(await sendAndVersion(growth, fourthSession.id, "back to v1")).toBe(deployedV1.versionId);

    // Pause cannot fall through to Draft or another deployment.
    const paused = await growth.pauseWorkspaceAgent(campaign.id, { reason: "maintenance" });
    expect(paused).toMatchObject({ deploymentId: deployedV1.deploymentId, paused: true });
    const pausedDetail = await growth.getWorkspaceAgent(campaign.id);
    expect(pausedDetail.agent).toMatchObject({ paused: true, state: "paused", changeStatus: "pending_changes" });
    const pausedSession = await growth.createAgentSession(campaign.id, { title: "paused session" });
    expect(pausedSession.deploymentId).toBe(deployedV1.deploymentId);
    const resumed = await growth.resumeWorkspaceAgent(campaign.id);
    expect(resumed.paused).toBe(false);
    expect((await growth.getWorkspaceAgent(campaign.id)).agent.paused).toBe(false);

    // Deleting an agent with deployment history is refused.
    const deleteLive = await call("DELETE", `/v1/workspace/agents/${campaign.id}`, growthKey.key);
    expect(deleteLive.status).toBe(409);
    expect(deleteLive.body.error.code).toBe("AGENT_HAS_DEPLOYMENT_HISTORY");
  }, 120_000);

  it("enforces separate author, test, deploy and invoke grants, key restriction rotation and safe attribution", async () => {
    const admin = new AgentServerClient({ baseUrl, apiKey: "owner-key" });
    const project = await admin.createProject({ name: "Scoped Team" });
    const projectId = project.project.id;
    const authorKey = await admin.createApiKey({
      label: "author-key",
      projectId,
      grants: ["agents:read", "agents:author"],
    });
    const testKey = await admin.createApiKey({
      label: "test-key",
      projectId,
      grants: ["agents:read", "agents:test"],
    });
    const deployKey = await admin.createApiKey({
      label: "deploy-key",
      projectId,
      grants: ["agents:read", "agents:deploy"],
    });
    const invokeKey = await admin.createApiKey({
      label: "invoke-key",
      projectId,
      grants: ["agents:invoke", "runs:read"],
    });
    const author = new AgentServerClient({ baseUrl, apiKey: authorKey.key });
    const testClient = new AgentServerClient({ baseUrl, apiKey: testKey.key });
    const deployer = new AgentServerClient({ baseUrl, apiKey: deployKey.key });
    const invoker = new AgentServerClient({ baseUrl, apiKey: invokeKey.key });

    const created = await author.createAgent("Least Privilege Agent", agentConfig("Author v1."));
    expect(created.projectId).toBe(projectId);
    const draftId = created.draftId!;
    const detail = await testClient.getWorkspaceAgent(created.id);
    expect(detail.agent.can).toMatchObject({
      read: true,
      author: false,
      test: true,
      deploy: false,
      invoke: false,
    });

    // Author cannot test, deploy or invoke.
    const authorTest = (await author
      .testAgentDraft(draftId, { mode: "fixture", content: "nope" })
      .catch((error) => error)) as AgentServerError;
    expect(authorTest.status).toBe(403);
    const authorDeploy = (await author
      .deployWorkspaceAgent(created.id, { revision: 1 })
      .catch((error) => error)) as AgentServerError;
    expect(authorDeploy.status).toBe(403);
    const authorInvoke = await call("POST", "/v1/sessions", authorKey.key, { agentId: created.id });
    expect(authorInvoke.status).toBe(403);

    // Tester can test fixture drafts but cannot author, deploy or invoke.
    const tested = await testClient.testAgentDraft(draftId, { mode: "fixture", content: "allowed" });
    expect(tested.testRun.status).toBe("completed");
    const testerEdit = (await testClient
      .updateWorkspaceAgentDraft(created.id, { config: agentConfig("Tester edit."), revision: 1 })
      .catch((error) => error)) as AgentServerError;
    expect(testerEdit.status).toBe(403);
    const testerDeploy = (await testClient
      .deployWorkspaceAgent(created.id, { revision: 1 })
      .catch((error) => error)) as AgentServerError;
    expect(testerDeploy.status).toBe(403);

    // Deployer can deploy the reviewed draft but cannot author or edit.
    const deployerAuthor = await call(
      "POST",
      "/v1/workspace/agents",
      deployKey.key,
      { name: "Deployer Agent", config: agentConfig("Nope.") },
    );
    expect(deployerAuthor.status).toBe(403);
    const deployerEdit = (await deployer
      .updateWorkspaceAgentDraft(created.id, { config: agentConfig("Deployer edit."), revision: 1 })
      .catch((error) => error)) as AgentServerError;
    expect(deployerEdit.status).toBe(403);
    const deployed = await deployer.deployWorkspaceAgent(created.id, { revision: 1, expectedLiveRevision: 0 });
    expect(deployed.version).toBe(1);

    // Invoker can start a conversation by agent id but cannot author or deploy.
    const session = await invoker.createAgentSession(created.id, { title: "invoke-only" });
    expect(session.deploymentId).toBe(deployed.deploymentId);
    const invokerAuthor = await call(
      "POST",
      "/v1/workspace/agents",
      invokeKey.key,
      { name: "Invoker Agent", config: agentConfig("Nope.") },
    );
    expect(invokerAuthor.status).toBe(403);
    const invokerDeploy = (await invoker
      .deployWorkspaceAgent(created.id, { revision: 1 })
      .catch((error) => error)) as AgentServerError;
    expect(invokerDeploy.status).toBe(403);

    // Rotation preserves the server-bound group restriction and attribution.
    const rotated = await admin.rotateApiKey(authorKey.hash);
    expect(rotated.projectId).toBe(projectId);
    const oldKey = await call("GET", "/v1/workspace/agents", authorKey.key);
    expect(oldKey.status).toBe(401);
    const rotatedAuthor = new AgentServerClient({ baseUrl, apiKey: rotated.key });
    const afterRotation = await rotatedAuthor.createAgent("After Rotation", agentConfig("Rotated key."));
    expect(afterRotation.projectId).toBe(projectId);
    expect(afterRotation.agent.createdBy).toMatchObject({
      principalId: "owner",
      integration: "author-key",
    });
    expect(JSON.stringify(afterRotation)).not.toContain(rotated.key);
    expect(JSON.stringify(afterRotation)).not.toContain(authorKey.key);
    const keys = await call("GET", "/v1/api-keys", "owner-key");
    expect(keys.body.keys.find((key: any) => key.key_hash === rotated.hash).project_id).toBe(projectId);

    // A non-member builder with no workspace grants cannot read inventory.
    await seedIdentity(db, {
      tenantId: "tenant-a",
      principalId: "builder-empty",
      role: "user",
      apiKey: "builder-empty-key",
    });
    const builderInventory = await call("GET", "/v1/workspace/agents", "builder-empty-key");
    expect(builderInventory.status).toBe(403);
  }, 60_000);

  it("moves draft-only agents, blocks unsafe live moves and removes nonempty groups without cascade deletion", async () => {
    const admin = new AgentServerClient({ baseUrl, apiKey: "owner-key" });
    const alpha = await admin.createProject({ name: "Alpha Group" });
    const beta = await admin.createProject({ name: "Beta Group" });
    const temp = await admin.createProject({ name: "Temp Group" });
    const alphaId = alpha.project.id;
    const betaId = beta.project.id;
    const tempId = temp.project.id;

    const draftAgent = await admin.createAgent("Movable Draft", agentConfig("Draft."));
    await admin.updateWorkspaceAgent(draftAgent.id, { projectId: alphaId });
    expect((await admin.getWorkspaceAgent(draftAgent.id)).agent.projectId).toBe(alphaId);
    const moved = await admin.updateWorkspaceAgent(draftAgent.id, { projectId: betaId });
    expect(moved.agent.projectId).toBe(betaId);
    expect((await admin.listWorkspaceAgents({ projectId: alphaId })).agents).toEqual([]);
    expect((await admin.listWorkspaceAgents({ projectId: betaId })).agents.map((agent) => agent.id)).toEqual([draftAgent.id]);

    const liveAgent = await admin.createAgent("Live Agent", agentConfig("Live."));
    await admin.updateWorkspaceAgent(liveAgent.id, { projectId: alphaId });
    await admin.deployWorkspaceAgent(liveAgent.id, { revision: 1 });
    const blockedMove = await call("PATCH", `/v1/workspace/agents/${liveAgent.id}`, "owner-key", { projectId: betaId });
    expect(blockedMove.status).toBe(409);
    expect(blockedMove.body.error.code).toBe("AGENT_MOVE_BLOCKED");
    expect((await admin.getWorkspaceAgent(liveAgent.id)).agent.projectId).toBe(alphaId);

    // Move draft agent into Temp; removing nonempty Temp requires explicit handling.
    await admin.updateWorkspaceAgent(draftAgent.id, { projectId: tempId });
    const nonEmpty = await call("DELETE", `/v1/projects/${tempId}`, "owner-key");
    expect(nonEmpty.status).toBe(409);
    expect(nonEmpty.body.error.code).toBe("PROJECT_NOT_EMPTY");
    expect(nonEmpty.body.error.details.agentCount).toBe(1);
    expect((await admin.getWorkspaceAgent(draftAgent.id)).agent.projectId).toBe(tempId);

    const ungrouped = await call("DELETE", `/v1/projects/${tempId}`, "owner-key", { ungroup: true });
    expect(ungrouped.status).toBe(200);
    expect(ungrouped.body).toMatchObject({
      deleted: true,
      archived: true,
      reassignedAgents: 1,
      ungrouped: true,
    });
    const afterUngroup = await admin.getWorkspaceAgent(draftAgent.id);
    expect(afterUngroup.agent.projectId).toBeNull();
    expect(afterUngroup.agent.project).toBeNull();
    expect((await admin.listProjects()).projects.map((project) => project.id)).not.toContain(tempId);
    expect((await call("GET", `/v1/projects/${tempId}`, "owner-key")).status).toBe(404);
    const ungroupedList = await admin.listWorkspaceAgents({ ungrouped: true });
    expect(ungroupedList.agents.map((agent) => agent.id)).toContain(draftAgent.id);

    // Group with live history cannot be removed by reassigning/ungrouping; no cascade.
    const blockedArchive = await call("DELETE", `/v1/projects/${alphaId}`, "owner-key", { ungroup: true });
    expect(blockedArchive.status).toBe(409);
    expect(blockedArchive.body.error.code).toBe("AGENT_MOVE_BLOCKED");
    expect(blockedArchive.body.error.details.agentId).toBe(liveAgent.id);
    expect((await admin.getWorkspaceAgent(liveAgent.id)).agent.projectId).toBe(alphaId);
    expect((await admin.getWorkspaceAgent(liveAgent.id)).live).not.toBeNull();
    expect((await admin.listProjects()).projects.map((project) => project.id)).toContain(alphaId);

    // Reassign an empty group works and preserves agent ids.
    const empty = await admin.createProject({ name: "Empty Group" });
    const removedEmpty = await call("DELETE", `/v1/projects/${empty.project.id}`, "owner-key");
    expect(removedEmpty.status).toBe(200);
    expect(removedEmpty.body.reassignedAgents).toBe(0);
  }, 60_000);

  it("serializes racing saves/deploys, replays idempotent deploys and leaves Live intact when a release gate fails", async () => {
    const admin = new AgentServerClient({ baseUrl, apiKey: "owner-key" });
    const created = await admin.createAgent("Race Safe Agent", agentConfig("Initial."));

    const [saveA, saveB] = await Promise.all([
      call("PUT", `/v1/workspace/agents/${created.id}/draft`, "owner-key", {
        config: agentConfig("Editor A wins."),
        revision: 1,
      }),
      call("PUT", `/v1/workspace/agents/${created.id}/draft`, "owner-key", {
        config: agentConfig("Editor B wins."),
        revision: 1,
      }),
    ]);
    expect([saveA.status, saveB.status].sort()).toEqual([200, 409]);
    const conflict = saveA.status === 409 ? saveA : saveB;
    expect(conflict.body.error.code).toBe("REVISION_CONFLICT");
    expect(conflict.body.error.details.currentRevision).toBe(2);
    const saved = await admin.getWorkspaceAgent(created.id);
    expect(saved.draft!.revision).toBe(2);
    const winningInstructions = (saved.draft!.config as any).instructions as string;

    // Idempotent deploy retry returns the same receipt and never duplicates history/audit.
    const idempotentHeaders = { "idempotency-key": "deploy-race-1" };
    const deployPayload = {
      revision: 2,
      expectedConfigHash: saved.draft!.configHash,
      expectedLiveRevision: 0,
      name: "race-live",
    };
    const firstDeploy = await call(
      "POST",
      `/v1/workspace/agents/${created.id}/deploy`,
      "owner-key",
      deployPayload,
      idempotentHeaders,
    );
    expect(firstDeploy.status).toBe(201);
    const replayedDeploy = await call(
      "POST",
      `/v1/workspace/agents/${created.id}/deploy`,
      "owner-key",
      deployPayload,
      idempotentHeaders,
    );
    expect(replayedDeploy.status).toBe(201);
    expect(replayedDeploy.headers["idempotency-replayed"]).toBe("true");
    expect(replayedDeploy.body).toEqual(firstDeploy.body);
    const historyAfterReplay = await db.one<{ count: number }>(
      `select count(*)::int as count from deployment_history where agent_id = $1`,
      [created.id],
    );
    expect(historyAfterReplay?.count).toBe(1);
    const auditAfterReplay = await db.one<{ count: number }>(
      `select count(*)::int as count from audit_log
       where tenant_id = 'tenant-a' and action = 'agent.activate' and resource_id = $1`,
      [created.id],
    );
    expect(auditAfterReplay?.count).toBe(1);
    const conflictReplay = await call(
      "POST",
      `/v1/workspace/agents/${created.id}/deploy`,
      "owner-key",
      { ...deployPayload, name: "different-payload" },
      idempotentHeaders,
    );
    expect(conflictReplay.status).toBe(409);
    expect(conflictReplay.body.error.code).toBe("IDEMPOTENCY_CONFLICT");

    // Edit again then race two activations with the same expected live revision.
    const nextDraft = await admin.updateWorkspaceAgentDraft(created.id, {
      config: agentConfig(`${winningInstructions} Next.`),
      revision: 2,
    });
    const [deployA, deployB] = await Promise.all([
      call("POST", `/v1/workspace/agents/${created.id}/deploy`, "owner-key", {
        revision: 3,
        expectedConfigHash: nextDraft.draft.configHash,
        expectedLiveRevision: 1,
      }),
      call("POST", `/v1/workspace/agents/${created.id}/deploy`, "owner-key", {
        revision: 3,
        expectedConfigHash: nextDraft.draft.configHash,
        expectedLiveRevision: 1,
      }),
    ]);
    expect([deployA.status, deployB.status].sort()).toEqual([201, 409]);
    const loser = deployA.status === 409 ? deployA : deployB;
    expect(loser.body.error.code).toBe("REVISION_CONFLICT");
    const afterRace = await admin.getWorkspaceAgent(created.id);
    expect(afterRace.agent).toMatchObject({ liveVersion: 3, pointerRevision: 2, changeStatus: "no_changes" });
    const raceHistory = await db.one<{ count: number }>(
      `select count(*)::int as count from deployment_history where agent_id = $1`,
      [created.id],
    );
    expect(raceHistory?.count).toBe(2);

    // A failing release gate leaves the old Live pointer, version set and draft intact.
    const liveDeployment = await db.one<{ project_id: string; environment_id: string }>(
      `select project_id, environment_id from deployments where id = $1`,
      [afterRace.live!.deploymentId],
    );
    await db.query(
      `insert into release_policies(id, tenant_id, project_id, environment_id, require_evidence)
       values ('policy-race-gate', 'tenant-a', $1, $2, true)`,
      [liveDeployment!.project_id, liveDeployment!.environment_id],
    );
    const gatedDraft = await admin.updateWorkspaceAgentDraft(created.id, {
      config: agentConfig("Gated candidate requiring evidence."),
      revision: 3,
    });
    const blocked = await call("POST", `/v1/workspace/agents/${created.id}/deploy`, "owner-key", {
      revision: 4,
      expectedConfigHash: gatedDraft.draft.configHash,
      expectedLiveRevision: 2,
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("EVIDENCE_REQUIRED");
    const afterBlocked = await admin.getWorkspaceAgent(created.id);
    expect(afterBlocked.agent).toMatchObject({ liveVersion: 3, pointerRevision: 2, changeStatus: "pending_changes" });
    expect(afterBlocked.draft).toMatchObject({ revision: 4, configHash: gatedDraft.draft.configHash });
    const versionCount = await db.one<{ count: number }>(
      `select count(*)::int as count from agent_versions where agent_id = $1 and version > 0`,
      [created.id],
    );
    expect(versionCount?.count).toBe(3);

    // Removing the blocker allows the preserved draft to deploy without a re-edit.
    await db.query(`update release_policies set require_evidence = false where id = 'policy-race-gate'`);
    const retried = await admin.deployWorkspaceAgent(created.id, {
      revision: 4,
      expectedConfigHash: gatedDraft.draft.configHash,
      expectedLiveRevision: 2,
    });
    expect(retried).toMatchObject({ version: 4, previousDeploymentId: afterRace.live!.deploymentId });
    expect(retried.pointer.revision).toBe(3);
  }, 60_000);

  it("binds embedded browser sessions only to the Live pointer and keeps deployed sessions pinned", async () => {
    const admin = new AgentServerClient({ baseUrl, apiKey: "owner-key" });
    const created = await admin.createAgent("Embedded Lifecycle Agent", agentConfig("Embedded v1."));
    const beforeDeploy = await call("POST", "/v1/embedded-sessions", "owner-key", {
      audience: "growth-app",
      allowedOrigins: ["https://app.example"],
      principalId: "owner",
      agentId: created.id,
    });
    expect(beforeDeploy.status).toBe(409);
    expect(beforeDeploy.body.error.code).toBe("AGENT_NOT_DEPLOYED");
    expect(await tableCount("browser_sessions")).toBe(0);

    const liveV1 = await admin.deployWorkspaceAgent(created.id, { revision: 1 });
    const minted = await call("POST", "/v1/embedded-sessions", "owner-key", {
      audience: "growth-app",
      allowedOrigins: ["https://app.example"],
      principalId: "owner",
      agentId: created.id,
    });
    expect(minted.status, JSON.stringify(minted.body)).toBe(201);
    expect(minted.body.session).toMatchObject({
      agentId: created.id,
      deploymentId: liveV1.deploymentId,
    });
    const token = minted.body.session.token as string;
    const embeddedSession = await call("POST", "/v1/sessions", token, {}, { origin: "https://app.example" });
    expect(embeddedSession.status, JSON.stringify(embeddedSession.body)).toBe(200);
    expect(embeddedSession.body.deploymentId).toBe(liveV1.deploymentId);
    const nextDraft = await admin.updateWorkspaceAgentDraft(created.id, {
      config: agentConfig("Embedded v2."),
      revision: 1,
    });
    const liveV2 = await admin.deployWorkspaceAgent(created.id, {
      revision: 2,
      expectedConfigHash: nextDraft.draft.configHash,
      expectedLiveRevision: 1,
    });
    expect(liveV2.version).toBe(2);
    // The pinned session remains readable and runnable on its starting deployment.
    const pinned = await call("GET", `/v1/sessions/${embeddedSession.body.id}`, token, undefined, {
      origin: "https://app.example",
    });
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
    expect(pinned.body.session.deployment_id).toBe(liveV1.deploymentId);
  }, 60_000);

  it("reports a read-only upgrade inventory with counts and affected ids but no secrets", async () => {
    const admin = new AgentServerClient({ baseUrl, apiKey: "owner-key" });
    const project = await admin.createProject({ name: "Legacy Co" });
    const agent = await admin.createAgent("Inventory Agent", agentConfig("v1."));
    await admin.updateWorkspaceAgent(agent.id, { projectId: project.project.id });
    const ungroupedInventoryAgent = await admin.createAgent("Inventory Ungrouped", agentConfig("ungrouped."));
    // Create legacy-style data: multiple drafts, a legacy deployment without pointer, scoped pointer.
    const legacy = await call("POST", "/v1/agents", "owner-key", {
      name: "Legacy Agent",
      config: agentConfig("legacy."),
    });
    expect(legacy.status).toBe(200);
    const legacyDeploy = await call("POST", `/v1/agents/${legacy.body.id}/deploy`, "owner-key", {});
    expect(legacyDeploy.status).toBe(200);
    const legacyDeployUnpointed = await call("POST", `/v1/agents/${legacy.body.id}/deploy`, "owner-key", {});
    expect(legacyDeployUnpointed.status).toBe(200);
    // A second active draft for the same workspace agent is valid legacy data that migration must report.
    const agentScope = await db.one<{ project_id: string | null; environment_id: string | null }>(
      `select project_id, environment_id from agents where id = $1`,
      [agent.id],
    );
    const extraConfig = agentConfig("extra draft.");
    await db.query(
      `insert into agent_drafts(
         id, tenant_id, agent_id, project_id, environment_id, name, config, config_hash, base_version, created_by_principal_id
       ) values ($1, 'tenant-a', $2, $3, $4, 'Inventory Agent', $5::jsonb, $6, 1, 'owner')`,
      [
        "draft-inventory-extra",
        agent.id,
        agentScope!.project_id,
        agentScope!.environment_id,
        JSON.stringify(extraConfig),
        "a".repeat(64),
      ],
    );
    // A legacy pointer in a scoped environment is reported for operator review.
    await db.query(
      `insert into environment_pointers(id, tenant_id, project_id, environment_id, agent_id, deployment_id, revision)
       select $1, d.tenant_id, d.project_id, d.environment_id, d.agent_id, d.id, 1
       from deployments d where d.id = $2`,
      ["pointer-inventory", legacyDeploy.body.id],
    );

    const report = await lifecycleInventory(db);
    expect(report.generatedAt).toBeTruthy();
    expect(report.counts.agents).toBe(3);
    expect(report.counts.lifecycleAgents).toBe(2);
    expect(report.counts.legacyAgents).toBe(1);
    expect(report.counts.defaults).toBeGreaterThanOrEqual(2);
    expect(report.counts.legacyDeploymentsWithoutPointer).toBeGreaterThanOrEqual(1);
    expect(report.affectedIds.legacyDeploymentIdsWithoutPointer).toContain(legacyDeployUnpointed.body.id);
    expect(report.affectedIds.legacyDeploymentIdsWithoutPointer).not.toContain(legacyDeploy.body.id);
    expect(report.counts.scopedPointers).toBeGreaterThanOrEqual(1);
    expect(report.affectedIds.scopedPointerIds).toContain("pointer-inventory");
    expect(report.affectedIds.agentsWithMultipleActiveDrafts).toContain(agent.id);
    expect(report.affectedIds.nullScopeAgentIds).toContain(ungroupedInventoryAgent.id);
    expect(report.affectedIds.nullScopeAgentIds).not.toContain(legacy.body.id);
    expect(report.affectedIds.defaultProjectIds.length).toBeGreaterThan(0);
    expect(JSON.stringify(report)).not.toContain("owner-key");
    expect(JSON.stringify(report)).not.toContain("sk_");
  }, 60_000);
});
