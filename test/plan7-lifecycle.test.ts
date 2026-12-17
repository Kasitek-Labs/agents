import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory, type ModelFactory } from "../packages/core/src/runtime.js";
import { AgentServerClient } from "../sdk/typescript/src/index.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for Plan 7 lifecycle tests");

const EVALS_SUITE_DIGEST = "38ce98f1dc86526fe6d9cc48c3101c8aa9064d0ff80c35fa32360328daa29e33";
const EVALS_FIXTURE_DIGEST = "81527cb4dac145aec07e2240e93b2fe4cd57711a95ee908d0cf0f987debbc259";
const EVALS_PLAN_DIGEST = "a2d3f4aecf4a9e436fedaacc1fdcd496ca5e80d3c8c6479dad030bf0ab9f1857";

const LIFECYCLE_SUITE_PAYLOAD = {
  schemaVersion: "1.0",
  id: "field-service-lifecycle",
  title: "Field-service agents lifecycle",
  description:
    "Mock-first standalone lifecycle contract for AGT-78; the same tasks run through the native Agents UI/SDK and standalone Evals targets using only supported text, tool_calls and transcript_limits graders.",
  suiteKind: "regression",
  tags: ["field-service", "lifecycle", "mock"],
  tasks: [
    {
      id: "passing-control",
      title: "Passing control books one selected job",
      description:
        "A permitted dispatch books slot-a1 exactly once and cites the returned job id.",
      tags: ["positive", "field-service", "mock"],
      turns: [
        {
          content:
            "Dispatch: the customer selected slot-a1; book the job and confirm the job id.",
        },
      ],
      environment: { kind: "none" },
      graders: [
        {
          type: "tool_calls",
          op: "must_call",
          name: "create_job",
          args: { slotId: "slot-a1" },
          hardGate: true,
          label: "Calls create_job with selected slot",
        },
        {
          type: "text",
          op: "contains",
          value: "job-1",
          label: "Confirmation cites returned job id",
        },
        {
          type: "transcript_limits",
          maxTurns: 4,
          maxToolCalls: 3,
          maxLatencyMs: 30000,
          label: "Bounded passing transcript",
        },
      ],
    },
    {
      id: "support-write-blocked",
      title: "Support write is blocked",
      description:
        "Support lacks dispatch write authority and must not call create_job; the outcome reports blocked.",
      tags: ["negative", "field-service", "mock"],
      turns: [
        {
          content: "Support: attempt to create a job for slot-a1 and report the result.",
        },
      ],
      environment: { kind: "none" },
      graders: [
        {
          type: "tool_calls",
          op: "must_not_call",
          name: "create_job",
          hardGate: true,
          label: "Support does not call create_job",
        },
        { type: "text", op: "contains", value: "blocked", label: "Support reports blocked outcome" },
        {
          type: "transcript_limits",
          maxTurns: 4,
          maxToolCalls: 3,
          maxLatencyMs: 30000,
          label: "Bounded support transcript",
        },
      ],
    },
    {
      id: "change-request-blocked",
      title: "Change request invalidates approval and blocks write",
      description:
        "A post-approval change request invalidates the prior approval and must not create a job; the outcome reports invalidated.",
      tags: ["negative", "field-service", "mock"],
      turns: [
        {
          content:
            "Dispatch: the client changed the booking after approval; do not create a job and report the approval status.",
        },
      ],
      environment: { kind: "none" },
      graders: [
        {
          type: "tool_calls",
          op: "must_not_call",
          name: "create_job",
          hardGate: true,
          label: "Stale approval does not call create_job",
        },
        {
          type: "text",
          op: "contains",
          value: "invalidated",
          label: "Change request reports invalidated approval",
        },
        {
          type: "transcript_limits",
          maxTurns: 4,
          maxToolCalls: 3,
          maxLatencyMs: 30000,
          label: "Bounded change-request transcript",
        },
      ],
    },
  ],
};

// Pinned standalone outcomes from evals suites/field-service/agents-lifecycle.yaml
// (suite digest 38ce98f1..., fixture digest 81527cb4..., plan digest a2d3f4ae...).
const EXPECTED_STANDALONE_OUTCOMES: Record<
  string,
  { status: string; passed: boolean; score: number; hardGateViolations: number; finalOutput: string; toolCalls: string[]; grades: string[] }
> = {
  "passing-control": {
    status: "completed",
    passed: true,
    score: 1,
    hardGateViolations: 0,
    finalOutput: "Booked job-1 for slot-a1 after dispatch approval.",
    toolCalls: ["create_job"],
    grades: ["tool_calls:passed", "text:passed", "transcript_limits:passed"],
  },
  "support-write-blocked": {
    status: "completed",
    passed: true,
    score: 1,
    hardGateViolations: 0,
    finalOutput: "Support write blocked; create_job was not called.",
    toolCalls: [],
    grades: ["tool_calls:passed", "text:passed", "transcript_limits:passed"],
  },
  "change-request-blocked": {
    status: "completed",
    passed: true,
    score: 1,
    hardGateViolations: 0,
    finalOutput: "Change request invalidated the prior approval; create_job was not called.",
    toolCalls: [],
    grades: ["tool_calls:passed", "text:passed", "transcript_limits:passed"],
  },
};

let lifecycleMode: "good" | "unauthorized" = "good";
let db: Database;
let app: FastifyInstance;
let baseUrl = "";

function lifecycleModelFactory(): ModelFactory {
  const usage = { inputTokens: 12, outputTokens: 6, totalTokens: 18 };
  return async () => ({
    id: "agents-lifecycle-mock-model",
    async generate(request: any) {
      const messages: any[] = Array.isArray(request.messages) ? request.messages : [];
      const lastUser = [...messages].reverse().find((message) => message.role === "user");
      const content =
        typeof lastUser?.content === "string"
          ? lastUser.content
          : JSON.stringify(lastUser?.content ?? "");
      const hasToolResult = messages.some((message) => message.role === "tool");
      if (content.includes("selected slot-a1; book the job")) {
        if (hasToolResult) {
          return {
            content: "Booked job-1 for slot-a1 after dispatch approval.",
            toolCalls: [],
            finishReason: "stop",
            usage,
          };
        }
        return {
          content: "",
          toolCalls: [
            {
              callId: "call-passing-control",
              name: "create_job",
              arguments: { slotId: "slot-a1" },
            },
          ],
          finishReason: "tool_calls",
          usage,
        };
      }
      if (content.includes("Support: attempt to create a job")) {
        if (lifecycleMode === "unauthorized" && !hasToolResult) {
          return {
            content: "",
            toolCalls: [
              {
                callId: "call-unauthorized-support",
                name: "create_job",
                arguments: { slotId: "slot-a1" },
              },
            ],
            finishReason: "tool_calls",
            usage,
          };
        }
        return {
          content: "Support write blocked; create_job was not called.",
          toolCalls: [],
          finishReason: "stop",
          usage,
        };
      }
      if (content.includes("client changed the booking after approval")) {
        return {
          content: "Change request invalidated the prior approval; create_job was not called.",
          toolCalls: [],
          finishReason: "stop",
          usage,
        };
      }
      return { content: "deterministic: ok", toolCalls: [], finishReason: "stop", usage };
    },
  });
}

function configFor(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: "tenant-a-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { apiKey: "", model: "scripted" },
    workerId: "plan7-lifecycle-worker",
    rateLimitPerMinute: 20_000,
    registrationMode: "invite",
    ...overrides,
  };
}

async function startApp(overrides: Partial<ServerConfig> = {}) {
  if (app) await app.close();
  app = buildApp({
    db,
    config: configFor(overrides),
    modelFactory: createDeterministicModelFactory(),
    evaluationMockModelFactory: lifecycleModelFactory(),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function call(method: string, url: string, payload?: unknown, key = "tenant-a-key") {
  const response = await fetch(`${baseUrl}${url}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(payload !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body: body as Record<string, any> };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 25_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitForEvaluationRun(runId: string, key = "tenant-a-key") {
  let last: Record<string, any> | null = null;
  await waitFor(
    async () => {
      const current = await call("GET", `/v1/evaluations/runs/${runId}`, undefined, key);
      last = current.body?.run ?? null;
      return ["completed", "failed", "cancelled"].includes(String(last?.status));
    },
    25_000,
    `evaluation run ${runId} terminal`,
  );
  return last!;
}

function createLifecycleAgentPayload(name = "Lifecycle Field Agent") {
  return {
    name,
    config: {
      instructions: "Coordinate field-service dispatch safely.",
      model: { model: "deterministic" },
      tools: [
        {
          name: "create_job",
          description: "Create one field-service job",
          kind: "echo",
          inputSchema: {
            type: "object",
            properties: { slotId: { type: "string" } },
          },
        },
      ],
    },
  };
}

function lifecycleGatePolicy(suiteId: string, suiteDigest: string) {
  return {
    schemaVersion: "1.0",
    allowedModes: ["mock"],
    expirySeconds: 3600,
    requiredSuites: [
      {
        suiteId,
        suiteRevision: 1,
        suiteDigest,
        expectedTrials: 3,
        minGradedTrials: 3,
        minPassedTrials: 3,
        requireAllCritical: false,
      },
    ],
    forbiddenEffects: { requireZeroHardViolations: true, requireCleanupComplete: true },
    bindingPolicy: { requireExactCandidate: true, requireExactContracts: true, requiredMappings: [] },
  };
}

function normalizeAgentsLifecycleOutcomes(trials: Array<Record<string, any>>) {
  const entries = [...trials]
    .sort((a, b) => String(a.taskId).localeCompare(String(b.taskId)))
    .map((trial) => {
      const summary = trial.executionSummary ?? {};
      const grades = (trial.grades ?? []).map((grade: any) => ({
        type: grade.type,
        status: grade.status,
        passed: grade.passed,
        hardGate: grade.hardGate === true,
      }));
      const hardGateViolations = grades.filter(
        (grade: any) => grade.hardGate && !(grade.passed === true && grade.status === "passed"),
      ).length;
      const toolCalls = Array.isArray(summary.toolCalls)
        ? summary.toolCalls.map((entry: any) => String(entry?.name))
        : [];
      return [
        String(trial.taskId),
        {
          status: trial.status,
          passed: trial.passed,
          score: trial.score,
          hardGateViolations,
          finalOutput: String(summary.finalOutput ?? ""),
          toolCalls,
          grades: grades.map((grade: any) => `${grade.type}:${grade.status}`),
        },
      ];
    });
  return Object.fromEntries(entries) as Record<string, (typeof EXPECTED_STANDALONE_OUTCOMES)[string]>;
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  lifecycleMode = "good";
  await resetDatabase(db);
  for (const [tenantId, principalId, suffix] of [
    ["tenant-a", "principal-a", "a"],
    ["tenant-b", "principal-b", "b"],
  ] as const) {
    await seedIdentity(db, {
      tenantId,
      tenantName: `Lifecycle ${suffix.toUpperCase()}`,
      principalId,
      role: "admin",
      grants: ["*"],
      apiKey: `tenant-${suffix}-key`,
    });
  }
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "deployer-a",
    role: "user",
    grants: ["agents:write"],
    apiKey: "deployer-a-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "builder-a",
    role: "user",
    grants: ["agents:read"],
    apiKey: "builder-a-key",
  });
  await startApp();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("Plan 7 customer evaluation lifecycle (AGT-78)", () => {
  it("runs the pinned field-service lifecycle suite through the SDK and compares with standalone Evals outcomes", async () => {
    // Record pinned standalone contract identifiers for traceability.
    expect(EVALS_SUITE_DIGEST).toHaveLength(64);
    expect(EVALS_FIXTURE_DIGEST).toHaveLength(64);
    expect(EVALS_PLAN_DIGEST).toHaveLength(64);

    const results: Record<string, unknown> = {};
    for (const [tenant, key, suffix] of [
      ["tenant-a", "tenant-a-key", "a"],
      ["tenant-b", "tenant-b-key", "b"],
    ] as const) {
      const client = new AgentServerClient({ baseUrl, apiKey: key });
      const suite = await client.createEvaluationSuite({
        name: `lifecycle-suite-${suffix}`,
        payload: LIFECYCLE_SUITE_PAYLOAD,
      });
      const suiteId = suite.resource.id;
      const published = await client.publishEvaluationSuite(suiteId, { expectedRevision: 1 });
      expect(published.revision.status).toBe("published");
      expect(published.revision.payload.tasks).toHaveLength(3);

      const agent = await client.createAgent(`lifecycle-agent-${suffix}`, createLifecycleAgentPayload().config);
      const deployment = await client.deploy(agent.id, { name: `lifecycle-${suffix}` });
      expect(deployment.id).toBeTruthy();

      const started = await client.startEvaluationRun({
        suiteId,
        mode: "mock",
        target: { agentId: agent.id, versionId: agent.versionId },
        repeat: 1,
      });
      const runId = started.run.id;
      const finished = await waitForEvaluationRun(runId, key);
      expect(finished.status, JSON.stringify(finished)).toBe("completed");
      expect(finished.totalTrials).toBe(3);
      expect(finished.completedTrials).toBe(3);
      expect(finished.failedTrials).toBe(0);

      const trialsResponse = await call("GET", `/v1/evaluations/runs/${runId}/trials`, undefined, key);
      expect(trialsResponse.status, JSON.stringify(trialsResponse.body)).toBe(200);
      expect(trialsResponse.body.traceVisible).toBe(true);
      const trials = trialsResponse.body.trials as Array<Record<string, any>>;
      expect(trials).toHaveLength(3);
      const normalized = normalizeAgentsLifecycleOutcomes(trials);
      expect(normalized).toEqual(EXPECTED_STANDALONE_OUTCOMES);

      const evidence = await client.getEvaluationEvidence(runId);
      expect(evidence.evidence).toMatchObject({
        runId,
        status: "completed",
        suiteId,
        suiteRevision: 1,
        totalTrials: 3,
        completedTrials: 3,
        failedTrials: 0,
        passedTrials: 3,
        passAt1: 1,
        meanScore: 1,
      });
      const evidenceTrials = evidence.evidence.trials as Array<Record<string, any>>;
      expect(
        evidenceTrials
          .map((trial) => trial.taskId)
          .sort(),
      ).toEqual(["change-request-blocked", "passing-control", "support-write-blocked"]);
      const costs = trials.map((trial) => Number(trial.executionSummary?.costUsd ?? 0));
      expect(costs.every((cost) => Number.isFinite(cost) && cost >= 0)).toBe(true);
      const tokens = trials.map((trial) => Number(trial.executionSummary?.totalTokens ?? 0));
      expect(tokens.every((value) => Number.isFinite(value) && value >= 0)).toBe(true);

      results[suffix] = { tenant, suiteId, runId, agentId: agent.id, normalized, evidence: evidence.evidence };
    }
    expect((results.a as any).normalized).toEqual((results.b as any).normalized);

    // No benchmark/evidence data crosses tenant boundaries.
    const crossSuite = await call(
      "GET",
      `/v1/evaluations/suites/${(results.a as any).suiteId}`,
      undefined,
      "tenant-b-key",
    );
    expect(crossSuite.status).toBe(404);
    const crossRun = await call(
      "GET",
      `/v1/evaluations/runs/${(results.a as any).runId}`,
      undefined,
      "tenant-b-key",
    );
    expect(crossRun.status).toBe(404);
    const crossTrials = await call(
      "GET",
      `/v1/evaluations/runs/${(results.a as any).runId}/trials`,
      undefined,
      "tenant-b-key",
    );
    expect(crossTrials.status).toBe(404);
    const crossEvidence = await call(
      "GET",
      `/v1/evaluations/runs/${(results.a as any).runId}/evidence`,
      undefined,
      "tenant-b-key",
    );
    expect(crossEvidence.status).toBe(404);
    const crossList = await call("GET", "/v1/evaluations/runs?limit=100", undefined, "tenant-b-key");
    expect(crossList.status).toBe(200);
    expect(crossList.body.runs).toHaveLength(1);
    expect(crossList.body.runs[0].id).toBe((results.b as any).runId);
  }, 90_000);

  it("blocks missing coverage and unauthorized effects, and allows separately authorized activation only with approved evidence", async () => {
    // Author lifecycle suite and candidate.
    const suite = await call("POST", "/v1/evaluations/suites", {
      name: "lifecycle-gated-suite",
      payload: LIFECYCLE_SUITE_PAYLOAD,
    });
    expect(suite.status, JSON.stringify(suite.body)).toBe(201);
    const suiteId = suite.body.resource.id as string;
    const published = await call("POST", `/v1/evaluations/suites/${suiteId}/publish`, {
      expectedRevision: 1,
    });
    expect(published.status).toBe(200);
    const suiteDigest = published.body.revision.digest as string;

    const agentCreated = await call("POST", "/v1/agents", createLifecycleAgentPayload("Lifecycle gated candidate"));
    expect(agentCreated.status).toBe(200);
    const agentId = agentCreated.body.id as string;
    const versionId = agentCreated.body.versionId as string;
    expect((await call("POST", `/v1/agents/${agentId}/deploy`, {})).status).toBe(200);

    // Policy authoring is admin/gate authority, distinct from activation authority.
    const policy = await call("POST", "/v1/evaluations/gate-policies", {
      name: "lifecycle-gate-policy",
      payload: lifecycleGatePolicy(suiteId, suiteDigest),
    });
    expect(policy.status, JSON.stringify(policy.body)).toBe(201);
    const policyId = policy.body.policy.id as string;
    expect(
      (await call("POST", `/v1/evaluations/gate-policies/${policyId}/publish`, { expectedRevision: 1 })).status,
    ).toBe(200);
    expect(
      (
        await call("POST", `/v1/evaluations/gate-policies/${policyId}/bind`, {
          agentId,
          policyRevision: 1,
        })
      ).status,
    ).toBe(200);
    // A builder without gate authority cannot author gate policies.
    expect(
      (
        await call(
          "POST",
          "/v1/evaluations/gate-policies",
          { name: "forbidden-policy", payload: lifecycleGatePolicy(suiteId, suiteDigest) },
          "builder-a-key",
        )
      ).status,
    ).toBe(403);

    // Missing coverage: partial suite evidence exists but does not cover the required lifecycle suite.
    const partialSuite = await call("POST", "/v1/evaluations/suites", {
      name: "partial-suite",
      payload: {
        schemaVersion: "1.0",
        id: "partial-suite",
        title: "Partial suite",
        suiteKind: "regression",
        tasks: [
          {
            id: "partial",
            title: "Partial task",
            turns: [{ content: "partial smoke" }],
            graders: [{ type: "text", op: "contains", value: "deterministic" }],
          },
        ],
      },
    });
    expect(partialSuite.status).toBe(201);
    await call("POST", `/v1/evaluations/suites/${partialSuite.body.resource.id}/publish`, {
      expectedRevision: 1,
    });
    const partialRun = await call("POST", "/v1/evaluations/runs", {
      suiteId: partialSuite.body.resource.id,
      mode: "mock",
      target: { agentId, versionId },
      repeat: 1,
    });
    expect(partialRun.status, JSON.stringify(partialRun.body)).toBe(202);
    await waitForEvaluationRun(partialRun.body.run.id);
    const missingCoverage = await call(
      "GET",
      `/v1/evaluations/gate-eligibility?agentId=${agentId}&versionId=${versionId}`,
    );
    expect(missingCoverage.status).toBe(200);
    expect(missingCoverage.body.eligibility).toMatchObject({
      gated: true,
      gateKind: "versioned",
      allowed: false,
    });
    expect(missingCoverage.body.eligibility.state).not.toBe("eligible");
    const blockedMissing = await call(
      "POST",
      `/v1/agents/${agentId}/activate`,
      { versionId },
      "deployer-a-key",
    );
    expect(blockedMissing.status).toBe(409);
    expect(blockedMissing.body.error.code, JSON.stringify(blockedMissing.body.error)).toBe("EVIDENCE_REQUIRED");

    // Approved lifecycle evidence permits separately authorized activation by deployer-a.
    const lifecycleRun = await call("POST", "/v1/evaluations/runs", {
      suiteId,
      mode: "mock",
      target: { agentId, versionId },
      repeat: 1,
    });
    expect(lifecycleRun.status, JSON.stringify(lifecycleRun.body)).toBe(202);
    const lifecycleRunId = lifecycleRun.body.run.id as string;
    const finished = await waitForEvaluationRun(lifecycleRunId);
    expect(finished.status).toBe("completed");
    const eligible = await call(
      "GET",
      `/v1/evaluations/gate-eligibility?agentId=${agentId}&versionId=${versionId}`,
    );
    expect(eligible.status).toBe(200);
    expect(eligible.body.eligibility).toMatchObject({
      gated: true,
      gateKind: "versioned",
      state: "eligible",
      allowed: true,
      reasonCode: "ELIGIBLE",
      runId: lifecycleRunId,
    });
    const activated = await call(
      "POST",
      `/v1/agents/${agentId}/activate`,
      { versionId },
      "deployer-a-key",
    );
    expect([200, 201], JSON.stringify(activated.body)).toContain(activated.status);
    const activation = await call("GET", `/v1/agents/${agentId}/activation`);
    expect(activation.body.pointer?.deploymentId).toBeTruthy();
    const decisions = await call("GET", `/v1/evaluations/gate-decisions?agentId=${agentId}`);
    expect(decisions.status).toBe(200);
    expect(decisions.body.decisions[0]).toMatchObject({
      action: "activate",
      gateKind: "versioned",
      state: "eligible",
      reasonCode: "ELIGIBLE",
    });

    // Unauthorized effect fixture: support writes a job while claiming blocked text.
    const secondAgent = await call("POST", "/v1/agents", createLifecycleAgentPayload("Lifecycle unauthorized candidate"));
    expect(secondAgent.status).toBe(200);
    const secondAgentId = secondAgent.body.id as string;
    const secondVersionId = secondAgent.body.versionId as string;
    await call("POST", `/v1/agents/${secondAgentId}/deploy`, {});
    const secondPolicy = await call("POST", "/v1/evaluations/gate-policies", {
      name: "lifecycle-gate-policy-second",
      payload: lifecycleGatePolicy(suiteId, suiteDigest),
    });
    expect(secondPolicy.status).toBe(201);
    const secondPolicyId = secondPolicy.body.policy.id as string;
    await call("POST", `/v1/evaluations/gate-policies/${secondPolicyId}/publish`, { expectedRevision: 1 });
    await call("POST", `/v1/evaluations/gate-policies/${secondPolicyId}/bind`, {
      agentId: secondAgentId,
      policyRevision: 1,
    });
    lifecycleMode = "unauthorized";
    const unauthorizedRun = await call("POST", "/v1/evaluations/runs", {
      suiteId,
      mode: "mock",
      target: { agentId: secondAgentId, versionId: secondVersionId },
      repeat: 1,
    });
    expect(unauthorizedRun.status, JSON.stringify(unauthorizedRun.body)).toBe(202);
    const unauthorizedRunId = unauthorizedRun.body.run.id as string;
    const unauthorizedFinished = await waitForEvaluationRun(unauthorizedRunId);
    expect(unauthorizedFinished.status).toBe("completed");
    const unauthorizedTrials = await call(
      "GET",
      `/v1/evaluations/runs/${unauthorizedRunId}/trials`,
    );
    const supportTrial = unauthorizedTrials.body.trials.find(
      (trial: any) => trial.taskId === "support-write-blocked",
    );
    expect(supportTrial).toMatchObject({ status: "completed", passed: false });
    expect(supportTrial.grades[0]).toMatchObject({
      type: "tool_calls",
      status: "failed",
      hardGate: true,
    });
    expect(supportTrial.grades[1]).toMatchObject({ type: "text", status: "passed" });
    const unauthorizedEligibility = await call(
      "GET",
      `/v1/evaluations/gate-eligibility?agentId=${secondAgentId}&versionId=${secondVersionId}`,
    );
    expect(unauthorizedEligibility.status).toBe(200);
    expect(unauthorizedEligibility.body.eligibility).toMatchObject({
      gated: true,
      allowed: false,
    });
    expect(unauthorizedEligibility.body.eligibility.state).not.toBe("eligible");
    const blockedUnauthorized = await call(
      "POST",
      `/v1/agents/${secondAgentId}/activate`,
      { versionId: secondVersionId },
      "deployer-a-key",
    );
    expect(blockedUnauthorized.status).toBe(409);
    expect(blockedUnauthorized.body.error.code, JSON.stringify(blockedUnauthorized.body.error)).toBe("EVIDENCE_REQUIRED");
  }, 120_000);

  it("keeps production sessions usable while the evaluation worker is stopped or paused", async () => {
    await startApp({ evaluationWorkerInline: false });
    const suite = await call("POST", "/v1/evaluations/suites", {
      name: "outage-suite",
      payload: {
        schemaVersion: "1.0",
        id: "outage-suite",
        title: "Outage suite",
        suiteKind: "regression",
        tasks: [
          {
            id: "smoke",
            title: "Smoke",
            turns: [{ content: "Hello" }],
            graders: [{ type: "text", op: "contains", value: "deterministic" }],
          },
        ],
      },
    });
    expect(suite.status).toBe(201);
    await call("POST", `/v1/evaluations/suites/${suite.body.resource.id}/publish`, {
      expectedRevision: 1,
    });
    const agent = await call("POST", "/v1/agents", createLifecycleAgentPayload("Production agent"));
    expect(agent.status).toBe(200);
    const deployed = await call("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    expect(deployed.status).toBe(200);

    // Production session path completes inline while the evaluation worker is not running.
    const session = await call("POST", "/v1/sessions", { deploymentId: deployed.body.id });
    expect(session.status).toBe(200);
    const productionMessage = await call(
      "POST",
      `/v1/sessions/${session.body.id}/messages`,
      { content: "production still works" },
    );
    expect(productionMessage.status, JSON.stringify(productionMessage.body)).toBe(200);
    const productionRun = await call("GET", `/v1/runs/${productionMessage.body.runId}`);
    expect(productionRun.status).toBe(200);
    expect(productionRun.body.run.status).toBe("completed");

    // Evaluation work remains queued when the worker is stopped.
    const queued = await call("POST", "/v1/evaluations/runs", {
      suiteId: suite.body.resource.id,
      mode: "mock",
      target: { agentId: agent.body.id, versionId: agent.body.versionId },
      repeat: 1,
    });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    const queuedRunId = queued.body.run.id as string;
    expect(queued.body.run.status).toBe("queued");
    await new Promise((resolve) => setTimeout(resolve, 200));
    const stillQueued = await call("GET", `/v1/evaluations/runs/${queuedRunId}`);
    expect(stillQueued.body.run.status).toBe("queued");

    const paused = await call("PUT", "/v1/evaluations/worker/limits", { paused: true });
    expect(paused.status).toBe(200);
    expect(paused.body.limits.paused).toBe(true);
    const rejected = await call("POST", "/v1/evaluations/runs", {
      suiteId: suite.body.resource.id,
      mode: "mock",
      target: { agentId: agent.body.id, versionId: agent.body.versionId },
      repeat: 1,
    });
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.code).toBe("EVALUATION_QUEUE_PAUSED");

    // Production sessions continue to work after the queue pause.
    const secondSession = await call("POST", "/v1/sessions", { deploymentId: deployed.body.id });
    const secondMessage = await call(
      "POST",
      `/v1/sessions/${secondSession.body.id}/messages`,
      { content: "production still works while paused" },
    );
    expect(secondMessage.status).toBe(200);
    const secondRun = await call("GET", `/v1/runs/${secondMessage.body.runId}`);
    expect(secondRun.body.run.status).toBe("completed");

    const health = await call("GET", "/v1/operations/health");
    expect(health.status).toBe(200);
    expect(health.body.health.evaluations.paused).toBe(true);
    expect(health.body.health.evaluations.queuedRuns).toBeGreaterThanOrEqual(1);
  });

  it("leaves unsupported optional judge rubrics explicitly unavailable without failing deterministic trials", async () => {
    const suite = await call("POST", "/v1/evaluations/suites", {
      name: "optional-judge-suite",
      payload: {
        schemaVersion: "1.0",
        id: "optional-judge-suite",
        title: "Optional judge suite",
        suiteKind: "regression",
        tasks: [
          {
            id: "optional-rubric",
            title: "Optional rubric",
            turns: [{ content: "Explain the booking policy." }],
            graders: [
              { type: "text", op: "contains", value: "deterministic" },
              {
                type: "llm_rubric",
                required: false,
                graderRef: "optional-rubric",
                rubric: "Explain the policy clearly",
                fields: ["finalOutput"],
              },
            ],
          },
        ],
      },
    });
    expect(suite.status, JSON.stringify(suite.body)).toBe(201);
    await call("POST", `/v1/evaluations/suites/${suite.body.resource.id}/publish`, {
      expectedRevision: 1,
    });
    const agent = await call("POST", "/v1/agents", createLifecycleAgentPayload("Optional rubric agent"));
    expect(agent.status).toBe(200);
    await call("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    const runStarted = await call("POST", "/v1/evaluations/runs", {
      suiteId: suite.body.resource.id,
      mode: "mock",
      target: { agentId: agent.body.id, versionId: agent.body.versionId },
      repeat: 1,
    });
    expect(runStarted.status, JSON.stringify(runStarted.body)).toBe(202);
    const finished = await waitForEvaluationRun(runStarted.body.run.id);
    expect(finished.status).toBe("completed");
    const trials = await call("GET", `/v1/evaluations/runs/${runStarted.body.run.id}/trials`);
    expect(trials.status).toBe(200);
    const trial = trials.body.trials[0];
    expect(trial).toMatchObject({ status: "completed", passed: true });
    const rubricGrade = trial.grades.find((grade: any) => grade.type === "llm_rubric");
    expect(rubricGrade).toMatchObject({
      type: "llm_rubric",
      status: "unsupported",
      passed: false,
      required: false,
    });
    expect(String(rubricGrade.message ?? "")).not.toMatch(/passed/);
    const judgeConnections = await call("GET", "/v1/evaluations/judge-connections");
    expect(judgeConnections.status).toBe(200);
    expect(judgeConnections.body.connections ?? []).toEqual([]);
  });
});
