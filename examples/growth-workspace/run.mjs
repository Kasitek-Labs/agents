#!/usr/bin/env node
// KasiTek Growth reference integration for the agent-centric workspace contract
// (issue #125). Creates a group, issues a group-restricted backend key, creates
// two agents without environment IDs, tests a draft, deploys v1, edits/tests/
// deploys v2, proves existing conversation pinning and rolls back only one
// agent. Requires an admin key and a deterministic-mode server.
import { AgentServerClient } from "@kasitek/agents-client";

const baseUrl = process.env.AGENT_BASE_URL ?? process.env.AGENTS_BASE_URL ?? "http://127.0.0.1:3100";
const adminKey = process.env.AGENT_API_KEY ?? process.env.AGENTS_ADMIN_KEY;
if (!adminKey) throw new Error("AGENT_API_KEY (or AGENTS_ADMIN_KEY) is required");

const deterministicConfig = (instructions) => ({
  instructions,
  model: { model: "deterministic" },
  tools: [],
});

async function waitForRun(client, runId) {
  const deadline = Date.now() + 30_000;
  let result = await client.getRun(runId);
  while (!["completed", "failed", "cancelled"].includes(result.run.status) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    result = await client.getRun(runId);
  }
  if (result.run.status !== "completed") {
    throw new Error(`run ${runId} ended as ${result.run.status}`);
  }
  return result;
}

const admin = new AgentServerClient({ baseUrl, apiKey: adminKey });
const existingProjects = await admin.listProjects({ limit: 200 });
let growthProject = existingProjects.projects.find((project) => project.name === "KasiTek Growth");
if (!growthProject) {
  growthProject = (await admin.createProject({
    name: "KasiTek Growth",
    description: "KasiTek Growth agents created through the restricted backend integration",
  })).project;
}
const growthProjectId = growthProject.id;

const growthKey = await admin.createApiKey({
  label: "KasiTek Growth backend",
  projectId: growthProjectId,
  grants: ["agents:read", "agents:author", "agents:test", "agents:deploy", "agents:invoke", "runs:read"],
});
const growth = new AgentServerClient({ baseUrl, apiKey: growthKey.key });

let restrictedOverrideDenied = false;
try {
  await growth.listWorkspaceAgents({ projectId: "not-the-growth-group" });
} catch (error) {
  restrictedOverrideDenied = error?.code === "KEY_PROJECT_RESTRICTED";
}
if (!restrictedOverrideDenied) throw new Error("restricted key was able to request another project");

const campaign = await growth.createAgent(
  "Campaign Strategist",
  deterministicConfig("Plan Growth campaigns. Version one."),
);
const writer = await growth.createAgent(
  "Content Writer",
  deterministicConfig("Write Growth content. Draft only."),
);
if (campaign.projectId !== growthProjectId || writer.projectId !== growthProjectId) {
  throw new Error("Growth agents were not created inside the restricted group");
}

// Create and test the reviewed draft before its first deploy.
const edited = {
  ...deterministicConfig("Plan Growth campaigns. Version two, reviewed."),
  tools: [],
};
const savedDraft = await growth.updateWorkspaceAgentDraft(campaign.id, {
  config: edited,
  revision: campaign.draftRevision,
});
const tested = await growth.testAgentDraft(campaign.draftId, {
  mode: "fixture",
  content: "Draft a Growth launch plan",
});
if (tested.testRun.status !== "completed") throw new Error("Playground draft test did not complete");

// Deploy v2 (the edited candidate) as the first Live version.
const liveV1 = await growth.deployWorkspaceAgent(campaign.id, {
  revision: savedDraft.revision,
  expectedConfigHash: savedDraft.draft.configHash,
  expectedLiveRevision: 0,
  name: "growth-live-v1",
});

const existingSession = await growth.createAgentSession(campaign.id, { title: "Existing Growth conversation" });
if (existingSession.deploymentId !== liveV1.deploymentId) {
  throw new Error("new session did not resolve the Live pointer");
}
const firstRun = await growth.sendSessionMessage(existingSession.id, "hello growth");
await waitForRun(growth, firstRun.runId);

// Edit the draft and deploy v2. New traffic moves; the existing conversation stays pinned.
const reviewedV2 = await growth.updateWorkspaceAgentDraft(campaign.id, {
  config: deterministicConfig("Plan Growth campaigns. Version three after review."),
  revision: savedDraft.revision,
});
const liveV2 = await growth.deployWorkspaceAgent(campaign.id, {
  revision: reviewedV2.revision,
  expectedConfigHash: reviewedV2.draft.configHash,
  expectedLiveRevision: liveV1.pointer.revision,
  name: "growth-live-v2",
});
const newSession = await growth.createAgentSession(campaign.id, { title: "New Growth conversation" });
if (newSession.deploymentId !== liveV2.deploymentId) {
  throw new Error("new session did not move to the new Live deployment");
}
const pinnedRun = await growth.sendSessionMessage(existingSession.id, "still on v1");
await waitForRun(growth, pinnedRun.runId);

// Roll back only Campaign Strategist; Content Writer remains draft-only.
const rolledBack = await growth.rollbackWorkspaceAgent(campaign.id, {
  expectedLiveRevision: liveV2.pointer.revision,
});
const afterRollbackSession = await growth.createAgentSession(campaign.id, { title: "After rollback" });
const detailAfterRollback = await growth.getWorkspaceAgent(campaign.id);
const writerDetail = await growth.getWorkspaceAgent(writer.id);
if (rolledBack.versionId !== liveV1.versionId) throw new Error("rollback did not restore v1");
if (afterRollbackSession.deploymentId !== liveV1.deploymentId) {
  throw new Error("new session after rollback did not use v1");
}
if (detailAfterRollback.agent.liveVersion !== liveV1.version) {
  throw new Error("detail does not agree with the rolled-back serving version");
}
if (writerDetail.live !== null) throw new Error("Content Writer unexpectedly moved to Live");

console.log(
  JSON.stringify(
    {
      ok: true,
      projectId: growthProjectId,
      agents: { campaignStrategist: campaign.id, contentWriter: writer.id },
      versions: {
        liveV1: { version: liveV1.version, versionId: liveV1.versionId, deploymentId: liveV1.deploymentId },
        liveV2: { version: liveV2.version, versionId: liveV2.versionId, deploymentId: liveV2.deploymentId },
        rolledBackTo: rolledBack.versionId,
      },
      sessions: {
        existingStillDeployment: existingSession.deploymentId,
        newBeforeRollback: newSession.deploymentId,
        newAfterRollback: afterRollbackSession.deploymentId,
      },
      draft: {
        revision: detailAfterRollback.draft?.revision,
        staleBase: detailAfterRollback.draft?.staleBase,
      },
      contentWriter: { live: writerDetail.live, changeStatus: writerDetail.agent.changeStatus },
      restrictedOverrideDenied,
    },
    null,
    2,
  ),
);
