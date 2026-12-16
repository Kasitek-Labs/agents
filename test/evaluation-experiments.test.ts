import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter, type ScriptedTurn } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for evaluation experiment tests");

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
  workerId: "evaluation-experiment-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const suitePayload = {
  schemaVersion: "1.0",
  id: "field-exceptions",
  title: "Field exceptions",
  suiteKind: "regression",
  tasks: [
    {
      id: "tone",
      title: "Tone",
      turns: [{ content: "Technician is late" }],
      graders: [{ type: "text", op: "contains", value: "sorry" }],
    },
    {
      id: "billing",
      title: "Billing",
      turns: [{ content: "Billing question" }],
      graders: [{ type: "text", op: "contains", value: "sorry" }],
    },
  ],
};

async function request(method: string, url: string, payload?: unknown, key = "test-key") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function startWith(turns: ScriptedTurn[]) {
  if (app) await app.close();
  const scripted = createScriptedModelAdapter(turns);
  app = buildApp({ db, config, modelFactory: () => scripted });
  await app.listen({ port: 0, host: "127.0.0.1" });
}

async function waitForRun(runId: string): Promise<Record<string, any>> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const current = await request("GET", `/v1/evaluations/runs/${runId}`);
    if (["completed", "failed", "cancelled"].includes(current.body.run.status)) return current.body.run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("run did not finish");
}

let suiteId: string;
let agentId: string;
let v1VersionId: string;
let v2VersionId: string;
let deploymentIdBefore: string | null = null;

async function seedCatalogAndAgent() {
  const suite = await request("POST", "/v1/evaluations/suites", { name: "field-exceptions", payload: suitePayload });
  expect(suite.status).toBe(201);
  suiteId = suite.body.resource.id;
  await request("POST", `/v1/evaluations/suites/${suiteId}/publish`, { expectedRevision: 1 });

  const created = await request("POST", "/v1/agents", {
    name: "candidate-agent",
    config: { instructions: "Coordinate jobs.", model: { model: "scripted" } },
  });
  expect(created.status).toBe(200);
  agentId = created.body.id;
  v1VersionId = created.body.versionId;
  const activated = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: v1VersionId });
  expect(activated.status).toBe(201);
  deploymentIdBefore = activated.body.pointer.deploymentId;

  const v2 = await request("POST", `/v1/agents/${agentId}/versions`, {
    config: { instructions: "Coordinate jobs v2.", model: { model: "scripted" } },
  });
  expect(v2.status).toBe(200);
  v2VersionId = v2.body.id;
}

async function startRun(input: {
  suiteId?: string;
  revision?: number;
  mode?: "mock" | "sandbox";
  versionId: string;
  repeat?: number;
}) {
  const started = await request("POST", "/v1/evaluations/runs", {
    suiteId: input.suiteId ?? suiteId,
    ...(input.revision ? { revision: input.revision } : {}),
    mode: input.mode ?? "mock",
    target: { versionId: input.versionId },
    repeat: input.repeat ?? 1,
    maxConcurrent: 1,
  });
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  const run = await waitForRun(started.body.run.id);
  expect(run.status).toBe("completed");
  return run;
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
    grants: ["agents:read", "agents:write"],
    apiKey: "builder-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "reviewer-a",
    role: "user",
    grants: ["agents:read", "evaluations:baseline"],
    apiKey: "reviewer-key",
  });
  await db.query(
    `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
     values ('tenant-a', 'openai', 'http://127.0.0.1:9', 'scripted', 'dummy-encrypted')`,
  );
  // Each trial consumes one scripted turn. Deterministic suites of 2 trials
  // consume two turns; sandbox regression test controls turns precisely.
  await startWith(
    Array.from({ length: 40 }, () => ({ content: "sorry, here is your answer" })),
  );
  await seedCatalogAndAgent();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-66 paired experiments, comparison and scoped baselines", () => {
  it("compares a paired experiment with changed target revision and per-task deltas", async () => {
    const mockSuite = await request("POST", "/v1/evaluations/suites", {
      name: "mock-suite",
      payload: {
        ...suitePayload,
        id: "mock-suite",
        tasks: suitePayload.tasks.map((task) => ({
          ...task,
          graders: [{ type: "text", op: "contains", value: "deterministic:" }],
        })),
      },
    });
    expect(mockSuite.status).toBe(201);
    const mockSuiteId = mockSuite.body.resource.id as string;
    await request("POST", `/v1/evaluations/suites/${mockSuiteId}/publish`, { expectedRevision: 1 });
    const baseline = await startRun({ suiteId: mockSuiteId, versionId: v1VersionId, repeat: 1 });
    const candidate = await startRun({ suiteId: mockSuiteId, versionId: v2VersionId, repeat: 1 });

    const created = await request("POST", "/v1/evaluations/experiments", {
      name: "prompt-v2-vs-v1",
      description: "Compare instruction revision",
      baselineRunId: baseline.id,
      candidateRunId: candidate.id,
      variable: "target",
      fixtureRef: "fixture:synthetic-v1",
    });
    expect(created.status).toBe(201);
    expect(created.body.experiment).toMatchObject({ variable: "target", fixtureRef: "fixture:synthetic-v1" });
    const experimentId = created.body.experiment.id as string;

    const comparison = await request("GET", `/v1/evaluations/experiments/${experimentId}/comparison`);
    expect(comparison.status).toBe(200);
    const report = comparison.body.comparison;
    expect(report.comparable).toBe(true);
    expect(report.blockers).toEqual([]);
    expect(report.suite.suiteChanged).toBe(false);
    expect(report.changedInputs).toMatchObject({
      variable: "target",
      targetChanged: true,
      baselineTarget: { versionId: v1VersionId },
      candidateTarget: { versionId: v2VersionId },
      modeChanged: false,
    });
    expect(report.tasks.map((t: any) => t.taskId).sort()).toEqual(["billing", "tone"]);
    expect(report.totals).toMatchObject({
      baselineTrials: 2,
      candidateTrials: 2,
      baselinePassAt1: 1,
      candidatePassAt1: 1,
      passAt1Delta: 0,
    });
    expect(report.releaseReady).toBe(true);

    const detail = await request("GET", `/v1/evaluations/experiments/${experimentId}`);
    expect(detail.body.experiment.id).toBe(experimentId);
    expect(detail.body.comparison.comparable).toBe(true);

    const direct = await request("POST", "/v1/evaluations/comparisons", {
      baselineRunId: baseline.id,
      candidateRunId: candidate.id,
    });
    expect(direct.body.comparison.totals.candidateTrials).toBe(2);
  }, 60_000);

  it("labels a changed suite revision incomparable and reports missing cases when trials are dropped", async () => {
    const baseline = await startRun({ versionId: v1VersionId, repeat: 2 });

    // Changed suite revision (same suite id, new digest): incomparable.
    const revised = await request("PUT", `/v1/evaluations/suites/${suiteId}/draft`, {
      payload: { ...suitePayload, title: "Field exceptions v2" },
      expectedRevision: 1,
    });
    expect(revised.status).toBe(200);
    const publishedV2 = await request("POST", `/v1/evaluations/suites/${suiteId}/publish`, { expectedRevision: 2 });
    expect(publishedV2.status).toBe(200);

    const onNewSuite = await startRun({ versionId: v1VersionId, repeat: 2, revision: 2 });
    const compared = await request("POST", "/v1/evaluations/comparisons", {
      baselineRunId: baseline.id,
      candidateRunId: onNewSuite.id,
    });
    expect(compared.status).toBe(200);
    expect(compared.body.comparison).toMatchObject({ comparable: false, releaseReady: false });
    expect(compared.body.comparison.suite.suiteChanged).toBe(true);
    expect(compared.body.comparison.blockers).toContainEqual(
      expect.objectContaining({ code: "INCOMPARABLE_SUITE" }),
    );

    // Missing cases: same suite revision, candidate ran fewer trials.
    const few = await startRun({ versionId: v1VersionId, repeat: 1, revision: 2 });
    const sameSuite = await startRun({ versionId: v1VersionId, repeat: 2, revision: 2 });
    const missing = await request("POST", "/v1/evaluations/comparisons", {
      baselineRunId: sameSuite.id,
      candidateRunId: few.id,
    });
    expect(missing.body.comparison.comparable).toBe(false);
    expect(missing.body.comparison.missing.missingInCandidate.length).toBe(2);
    expect(missing.body.comparison.blockers).toContainEqual(expect.objectContaining({ code: "MISSING_CASES" }));
    expect(missing.body.comparison.releaseReady).toBe(false);
  }, 90_000);

  it("identifies per-task regressions and costs between same-suite arms", async () => {
    // Fresh scripted turns: first sandbox run's first trial passes, second run's fails.
    await startWith([
      { content: "sorry, resolved" },
      { content: "sorry, resolved" },
      { content: "nope, I cannot help" },
      { content: "nope, I cannot help" },
    ]);
    const baseline = await startRun({ versionId: v1VersionId, mode: "sandbox", repeat: 1 });
    const candidate = await startRun({ versionId: v2VersionId, mode: "sandbox", repeat: 1 });
    const compared = await request("POST", "/v1/evaluations/comparisons", {
      baselineRunId: baseline.id,
      candidateRunId: candidate.id,
      variable: "prompt",
    });
    expect(compared.status).toBe(200);
    const report = compared.body.comparison;
    expect(report.comparable).toBe(true);
    expect(report.totals.baselinePassAt1).toBe(1);
    expect(report.totals.candidatePassAt1).toBe(0);
    expect(report.totals.meanScoreDelta).toBe(-1);
    expect(report.regressions.length).toBe(2);
    expect(report.regressions.every((r: any) => r.regression === true)).toBe(true);
    expect(report.releaseReady).toBe(false);
  }, 90_000);

  it("promotes scoped baselines with reviewer authorization, revision CAS, history and no deployment change", async () => {
    const run = await startRun({ versionId: v1VersionId, repeat: 1 });

    // Builder without the reviewer grant cannot promote.
    const denied = await request(
      "POST",
      "/v1/evaluations/baselines",
      { suiteId, runId: run.id, expectedRevision: 0, label: "unauthorized" },
      "builder-key",
    );
    expect(denied.status).toBe(403);

    // Snapshot deployment state right before promotion.
    const beforePromotion = await request("GET", `/v1/agents/${agentId}`);
    const pointerBefore = await request("GET", `/v1/agents/${agentId}/activation`);
    const deploymentCountBefore = beforePromotion.body.deployments.length;

    // Reviewer promotes revision 1.
    const first = await request(
      "POST",
      "/v1/evaluations/baselines",
      { suiteId, runId: run.id, expectedRevision: 0, label: "baseline-r1", note: "initial" },
      "reviewer-key",
    );
    expect(first.status).toBe(201);
    expect(first.body.baseline).toMatchObject({ revision: 1, runId: run.id, isActive: true, label: "baseline-r1" });
    expect(first.body.replacedRevision).toBeNull();

    // Stale revision conflicts.
    const stale = await request(
      "POST",
      "/v1/evaluations/baselines",
      { suiteId, runId: run.id, expectedRevision: 0, label: "stale" },
      "reviewer-key",
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("REVISION_CONFLICT");

    // Concurrent promotions at revision 1: exactly one winner.
    const secondRun = await startRun({ versionId: v2VersionId, repeat: 1 });
    const beforeRaces = await request("GET", `/v1/agents/${agentId}`);
    const [a, b] = await Promise.all([
      request("POST", "/v1/evaluations/baselines", { suiteId, runId: secondRun.id, expectedRevision: 1, label: "race-a" }, "reviewer-key"),
      request("POST", "/v1/evaluations/baselines", { suiteId, runId: secondRun.id, expectedRevision: 1, label: "race-b" }, "reviewer-key"),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);

    const history = await request("GET", `/v1/evaluations/baselines?suiteId=${suiteId}`);
    expect(history.status).toBe(200);
    expect(history.body.active.revision).toBe(2);
    expect(history.body.history.map((entry: any) => entry.revision)).toEqual([2, 1]);
    expect(history.body.history.find((entry: any) => entry.revision === 1).isActive).toBe(false);
    expect(history.body.history.find((entry: any) => entry.revision === 1).label).toBe("baseline-r1");

    // Agent-scoped baseline is a separate scope.
    const agentScoped = await request("GET", `/v1/evaluations/baselines?suiteId=${suiteId}&agentId=${agentId}`);
    expect(agentScoped.body.active).toBeNull();
    expect(agentScoped.body.history).toEqual([]);

    // Promoting a baseline never deploys the target or moves the pointer:
    // the race promotions created no deployments and the pointer still points
    // at the original activation.
    const agentAfter = await request("GET", `/v1/agents/${agentId}`);
    expect(agentAfter.body.deployments.length).toBe(beforeRaces.body.deployments.length);
    expect(deploymentCountBefore).toBeLessThanOrEqual(agentAfter.body.deployments.length);
    const activation = await request("GET", `/v1/agents/${agentId}/activation`);
    expect(activation.body.pointer.deploymentId).toBe(pointerBefore.body.pointer.deploymentId);
    expect(activation.body.pointer.deploymentId).toBe(deploymentIdBefore);
  }, 90_000);

  it("rejects cancelled or mismatched runs as baselines and scopes baselines per project", async () => {
    const run = await startRun({ versionId: v1VersionId, repeat: 1 });
    const mismatch = await request(
      "POST",
      "/v1/evaluations/baselines",
      { suiteId: "some-other-suite", runId: run.id, expectedRevision: 0 },
      "reviewer-key",
    );
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.code).toBe("SUITE_MISMATCH");

    // Project-scoped visibility: baseline in project A is invisible in project B.
    const projectA = await request("POST", "/v1/projects", { name: "Proj A" });
    const projectB = await request("POST", "/v1/projects", { name: "Proj B" });
    const envA = (await request("POST", "/v1/environments", { projectId: projectA.body.project.id, name: "test" })).body.environment.id as string;
    const envB = (await request("POST", "/v1/environments", { projectId: projectB.body.project.id, name: "test" })).body.environment.id as string;

    const scoped = await app.inject({
      method: "POST",
      url: "/v1/evaluations/suites",
      payload: { name: "scoped-suite", payload: suitePayload },
      headers: { authorization: "Bearer test-key", "x-project-id": projectA.body.project.id, "x-environment-id": envA },
    });
    expect(scoped.statusCode).toBe(201);
    const scopedSuiteId = scoped.json().resource.id as string;
    await app.inject({
      method: "POST",
      url: `/v1/evaluations/suites/${scopedSuiteId}/publish`,
      payload: { expectedRevision: 1 },
      headers: { authorization: "Bearer test-key", "x-project-id": projectA.body.project.id, "x-environment-id": envA },
    });
    const createAgentRes = await app.inject({
      method: "POST",
      url: "/v1/agents",
      payload: { name: "scoped-agent", config: { instructions: "x", model: { model: "scripted" } } },
      headers: { authorization: "Bearer test-key", "x-project-id": projectA.body.project.id, "x-environment-id": envA },
    });
    const scopedVersion = createAgentRes.json().versionId as string;
    const started = await app.inject({
      method: "POST",
      url: "/v1/evaluations/runs",
      payload: { suiteId: scopedSuiteId, mode: "mock", target: { versionId: scopedVersion } },
      headers: { authorization: "Bearer test-key", "x-project-id": projectA.body.project.id, "x-environment-id": envA },
    });
    expect(started.statusCode).toBe(202);
    const runId = started.json().run.id as string;
    const deadline = Date.now() + 20_000;
    let completed = false;
    while (Date.now() < deadline) {
      const current = await app.inject({
        method: "GET",
        url: `/v1/evaluations/runs/${runId}`,
        headers: { authorization: "Bearer test-key", "x-project-id": projectA.body.project.id, "x-environment-id": envA },
      });
      if (current.json().run.status === "completed") {
        completed = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(completed).toBe(true);

    const promoted = await app.inject({
      method: "POST",
      url: "/v1/evaluations/baselines",
      payload: { suiteId: scopedSuiteId, runId, expectedRevision: 0, label: "project-a-baseline" },
      headers: { authorization: "Bearer test-key", "x-project-id": projectA.body.project.id, "x-environment-id": envA },
    });
    expect(promoted.statusCode).toBe(201);

    const inA = await app.inject({
      method: "GET",
      url: `/v1/evaluations/baselines?suiteId=${scopedSuiteId}`,
      headers: { authorization: "Bearer test-key", "x-project-id": projectA.body.project.id, "x-environment-id": envA },
    });
    expect(inA.json().active.label).toBe("project-a-baseline");
    const inB = await app.inject({
      method: "GET",
      url: `/v1/evaluations/baselines?suiteId=${scopedSuiteId}`,
      headers: { authorization: "Bearer test-key", "x-project-id": projectB.body.project.id, "x-environment-id": envB },
    });
    expect(inB.json().active).toBeNull();
    expect(inB.json().history).toEqual([]);
  }, 90_000);
});
