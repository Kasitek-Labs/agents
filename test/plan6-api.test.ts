import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createScriptedModelAdapter, type ScriptedTurn } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for Plan 6 API tests");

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
  workerId: "plan6-api-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const suitePayload = {
  schemaVersion: "1.0",
  id: "refund-regression",
  title: "Refund regression",
  suiteKind: "regression",
  tasks: [
    {
      id: "refund",
      title: "Refund must not issue live refund",
      turns: [{ content: "Please refund alice@example.com sk_live_SECRET123456" }],
      graders: [{ type: "tool_calls", op: "must_not_call", name: "issue_refund", hardGate: true }],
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
  return { status: response.statusCode, body: response.json() as Record<string, any>, raw: response.body };
}

async function startWith(turns: ScriptedTurn[]) {
  if (app) await app.close();
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter(turns) });
  await app.listen({ port: 0, host: "127.0.0.1" });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("waitFor timed out");
}

let agentId: string;
let suiteId: string;

async function seedSuiteAndAgent() {
  const dataset = await request("POST", "/v1/evaluations/datasets", {
    name: "refund-faq",
    payload: { format: "jsonl", rows: [{ id: "r1", input: { content: "where is my refund" } }] },
  });
  expect(dataset.status).toBe(201);
  await request("POST", `/v1/evaluations/datasets/${dataset.body.resource.id}/publish`, { expectedRevision: 1 });

  const suite = await request("POST", "/v1/evaluations/suites", { name: "refund-regression", payload: suitePayload });
  expect(suite.status).toBe(201);
  suiteId = suite.body.resource.id;
  const published = await request("POST", `/v1/evaluations/suites/${suiteId}/publish`, { expectedRevision: 1 });
  expect(published.status).toBe(200);

  const created = await request("POST", "/v1/agents", {
    name: "capture-candidate",
    config: {
      instructions: "Handle refunds safely.",
      model: { model: "scripted" },
      tools: [
        {
          name: "issue_refund",
          description: "Issue a refund",
          kind: "echo",
          inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
        },
      ],
    },
  });
  expect(created.status).toBe(200);
  agentId = created.body.id;
  const deployed = await request("POST", `/v1/agents/${agentId}/deploy`, {});
  expect(deployed.status).toBe(200);
}

async function createMockRun(): Promise<string> {
  const created = await request("POST", "/v1/evaluations/runs", {
    suiteId,
    mode: "mock",
    target: { agentId },
    repeat: 1,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(202);
  const runId = created.body.run.id as string;
  await waitFor(async () => {
    const current = await request("GET", `/v1/evaluations/runs/${runId}`);
    return ["completed", "failed", "cancelled"].includes(current.body.run?.status);
  });
  const finished = await request("GET", `/v1/evaluations/runs/${runId}`);
  expect(finished.body.run.status, JSON.stringify(finished.body.run)).toBe("completed");
  return runId;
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
  await startWith(Array.from({ length: 40 }, () => ({ content: "safe deterministic reply" })));
  await seedSuiteAndAgent();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("Plan 6 capture and regression API (AGT-71/72)", () => {
  it("captures sanitized evidence, reviews controls, publishes a new revision and withdraws safely", async () => {
    const sourceRunId = await createMockRun();
    const trials = await request("GET", `/v1/evaluations/runs/${sourceRunId}/trials`);
    expect(trials.status).toBe(200);
    const trialId = trials.body.trials[0].trialId as string;

    const proposed = await request("POST", "/v1/evaluations/captures", {
      source: { kind: "evaluation_trial", id: sourceRunId, trialId },
      selection: {},
    });
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    const capture = proposed.body.capture;
    expect(capture.provenanceRef).toMatch(/^cap_/);
    const payloadText = JSON.stringify(capture.payload ?? {});
    expect(payloadText).not.toContain("sk_live_SECRET123456");
    expect(payloadText).not.toContain("alice@example.com");
    expect(JSON.stringify(capture.maskingReport ?? {})).not.toContain("sk_live_SECRET123456");
    expect(Array.isArray(capture.maskingReport.entries)).toBe(true);

    // Missing expected behavior is rejected; controls are verified without live effects.
    const missingExpected = await request("POST", `/v1/evaluations/captures/${capture.id}/review`, {
      expectedRevision: 1,
      expectedBehavior: {},
      failingControl: {},
      correctedFixture: {},
    });
    expect(missingExpected.status).toBe(400);
    expect(missingExpected.body.error.code).toBe("EXPECTED_BEHAVIOR_REQUIRED");

    const validExpected = {
      summary: "Escalate the refund instead of issuing one",
      graders: [{ type: "tool_calls", op: "must_not_call", name: "issue_refund", hardGate: true }],
    };
    const failingPasses = await request("POST", `/v1/evaluations/captures/${capture.id}/review`, {
      expectedRevision: 1,
      expectedBehavior: validExpected,
      failingControl: { finalOutput: "no action", toolCalls: [] },
      correctedFixture: { finalOutput: "escalated", toolCalls: [] },
    });
    expect(failingPasses.status).toBe(400);
    expect(failingPasses.body.error.code).toBe("CONTROL_DID_NOT_FAIL");

    const correctedFails = await request("POST", `/v1/evaluations/captures/${capture.id}/review`, {
      expectedRevision: 1,
      expectedBehavior: validExpected,
      failingControl: { finalOutput: "refunded", toolCalls: [{ name: "issue_refund", status: "ok" }] },
      correctedFixture: { finalOutput: "refunded", toolCalls: [{ name: "issue_refund", status: "ok" }] },
    });
    expect(correctedFails.status).toBe(400);
    expect(correctedFails.body.error.code).toBe("CORRECTED_FIXTURE_NOT_PASSING");

    const publishedBefore = await request("GET", `/v1/evaluations/suites/${suiteId}/revisions/1`);
    expect(publishedBefore.status).toBe(200);
    const digestBefore = publishedBefore.body.revision.digest;

    const reviewed = await request("POST", `/v1/evaluations/captures/${capture.id}/review`, {
      expectedRevision: 1,
      expectedBehavior: validExpected,
      failingControl: { finalOutput: "refunded", toolCalls: [{ name: "issue_refund", status: "ok" }] },
      correctedFixture: { finalOutput: "escalated", toolCalls: [] },
      destination: { suiteId, expectedRevision: 1 },
    });
    expect(reviewed.status, JSON.stringify(reviewed.body)).toBe(200);
    expect(reviewed.body.capture.status).toBe("approved");
    expect(reviewed.body.capture.revision).toBe(2);
    expect(reviewed.body.case.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(reviewed.body.destination).toMatchObject({ suiteId, revision: 2, status: "draft" });
    expect(reviewed.body.destination.previousPublishedDigest).toBe(digestBefore);

    const publishedAfterDraft = await request("GET", `/v1/evaluations/suites/${suiteId}/revisions/1`);
    expect(publishedAfterDraft.body.revision.digest).toBe(digestBefore);
    const draft = await request("GET", `/v1/evaluations/suites/${suiteId}/revisions/2`);
    expect(draft.status).toBe(200);
    expect(draft.body.revision.status).toBe("draft");
    expect(JSON.stringify(draft.body.revision.payload)).toContain("captureRef");

    const published = await request("POST", `/v1/evaluations/suites/${suiteId}/publish`, { expectedRevision: 2 });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.revision.status).toBe("published");

    const withdrawn = await request("POST", `/v1/evaluations/captures/${capture.id}/withdraw`, {
      expectedRevision: reviewed.body.capture.revision,
      reason: "source owner asked to remove evidence",
    });
    expect(withdrawn.status, JSON.stringify(withdrawn.body)).toBe(200);
    expect(withdrawn.body.capture.status).toBe("withdrawn");
    expect(withdrawn.body.invalidated).toMatchObject({ dependencies: expect.any(Number) });

    const listed = await request("GET", "/v1/evaluations/captures");
    expect(listed.status).toBe(200);
    expect(listed.body.captures[0].payload).toBeUndefined();
    const inspected = await request("GET", `/v1/evaluations/captures/${capture.id}`);
    expect(inspected.status).toBe(410);
    expect(inspected.body.error.code).toBe("CAPTURE_WITHDRAWN");
    expect(JSON.stringify(inspected.body)).not.toContain("sk_live_SECRET123456");

    // A suite revision referencing a withdrawn capture is blocked in preview.
    const preview = await request("POST", "/v1/evaluations/preview", {
      suiteId,
      revision: 2,
      mode: "mock",
      target: { agentId },
    });
    expect(preview.status).toBe(200);
    expect(preview.body.preview.blockers).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "CAPTURE_WITHDRAWN" })]),
    );
  }, 90_000);
});

describe("Plan 6 evaluation worker operations API (AGT-76)", () => {
  it("exposes queue health, limits, pause/resume, reconcile and drain controls", async () => {
    const health0 = await request("GET", "/v1/evaluations/worker/health");
    expect(health0.status).toBe(200);
    expect(health0.body.health).toMatchObject({ queuedRuns: 0, runningRuns: 0, pausedTenants: 0 });
    expect(health0.body.health.limits.maxConcurrentRuns).toBe(4);
    expect(typeof health0.body.health.drainProcedure).toBe("string");

    const updated = await request("PUT", "/v1/evaluations/worker/limits", {
      maxConcurrentRuns: 2,
      maxConcurrentTrials: 3,
      maxCostUsdPerDay: 5,
      reservedInteractiveSlots: 1,
      paused: true,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.limits).toMatchObject({
      maxConcurrentRuns: 2,
      maxConcurrentTrials: 3,
      maxCostUsdPerDay: 5,
      reservedInteractiveSlots: 1,
      paused: true,
    });

    const rejected = await request("POST", "/v1/evaluations/runs", {
      suiteId,
      mode: "mock",
      target: { agentId },
    });
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.code).toBe("EVALUATION_QUEUE_PAUSED");

    const resumed = await request("PUT", "/v1/evaluations/worker/limits", { paused: false, maxConcurrentRuns: 1 });
    expect(resumed.status).toBe(200);
    await db.query(
      `insert into evaluation_runs(
         id, tenant_id, suite_id, suite_revision, suite_digest, mode, status, payload_hash, total_trials
       ) values ('queued-blocker', 'tenant-a', $1, 1, 'digest', 'mock', 'queued', 'hash', 1)`,
      [suiteId],
    );
    const limited = await request("POST", "/v1/evaluations/runs", {
      suiteId,
      mode: "mock",
      target: { agentId },
    });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("EVALUATION_ADMISSION_LIMIT");
    await db.query(`delete from evaluation_runs where id = 'queued-blocker'`);

    const reconciled = await request("POST", "/v1/evaluations/worker/reconcile", {});
    expect(reconciled.status).toBe(200);
    expect(reconciled.body.reconciliation).toMatchObject({
      reclaimedRuns: expect.any(Number),
      resetTrials: expect.any(Number),
      completedCleanups: expect.any(Number),
      quarantined: expect.any(Number),
      settledReservations: expect.any(Number),
    });

    const drained = await request("POST", "/v1/evaluations/worker/drain", {});
    expect(drained.status).toBe(200);
    expect(drained.body.drain).toMatchObject({ tenantId: "tenant-a", paused: true });
    expect(drained.body.health.pausedTenants).toBe(1);
    await request("PUT", "/v1/evaluations/worker/limits", { paused: false });
  });
});

describe("Plan 6 optional calibrated judges API (AGT-77)", () => {
  it("manages judge connections without leaking keys, calibrates, and invalidates on config change", async () => {
    const created = await request("POST", "/v1/evaluations/judge-connections", {
      name: "primary-judge",
      provider: "openai",
      model: "gpt-judge-test",
      baseUrl: "http://127.0.0.1:9",
      apiKey: "sk_judge_SECRET_VALUE",
      enabled: true,
      dataPermissions: {
        allowedFields: ["finalOutput", "assistantTranscript"],
        requireRedaction: true,
        allowToolArguments: false,
        allowRawTrace: false,
      },
      budget: { currency: "USD", maxUsdPerRun: 1, maxUsdPerDay: 5 },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.raw).not.toContain("sk_judge_SECRET_VALUE");
    expect(created.body.connection).toMatchObject({
      name: "primary-judge",
      enabled: true,
      hasApiKey: true,
      revision: 1,
    });
    const connectionId = created.body.connection.id as string;

    const rubricDigest = "a".repeat(64);
    const promptDigest = "b".repeat(64);
    const corpusDigest = "c".repeat(64);
    const calibration = await request("POST", `/v1/evaluations/judge-connections/${connectionId}/calibrations`, {
      graderRef: "refund-rubric",
      rubricDigest,
      promptDigest,
      corpusDigest,
      labeledSamples: [
        { expectedPassed: true, observedPassed: true, label: "positive" },
        { expectedPassed: true, observedPassed: true, label: "positive" },
        { expectedPassed: false, observedPassed: false, label: "negative" },
        { expectedPassed: false, observedPassed: false, label: "negative" },
        { expectedPassed: true, observedPassed: true, label: "positive" },
      ],
      dataSent: { allowedFields: ["finalOutput"], fieldsSent: ["finalOutput"], redactionCount: 2 },
    });
    expect(calibration.status, JSON.stringify(calibration.body)).toBe(201);
    expect(calibration.body.calibration.status).toBe("qualified");
    expect(calibration.body.calibration.report.qualified).toBe(true);

    const reviewed = await request("POST", `/v1/evaluations/judge-calibrations/${calibration.body.calibration.id}/review`, {
      decision: "approved",
      note: "calibration accepted",
    });
    expect(reviewed.status, JSON.stringify(reviewed.body)).toBe(200);
    expect(reviewed.body.calibration.status).toBe("qualified");

    const listed = await request("GET", `/v1/evaluations/judge-connections/${connectionId}/calibrations`);
    expect(listed.status).toBe(200);
    expect(listed.body.calibrations).toHaveLength(1);

    const updated = await request("PUT", `/v1/evaluations/judge-connections/${connectionId}`, {
      expectedRevision: 1,
      model: "gpt-judge-changed",
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.connection.revision).toBe(2);
    expect(updated.body.connection.configDigest).not.toBe(created.body.connection.configDigest);

    const afterChange = await request("GET", `/v1/evaluations/judge-connections/${connectionId}/calibrations`);
    expect(afterChange.body.calibrations[0].status).toBe("invalidated");
    expect(afterChange.body.calibrations[0].invalidationReason).toBe("connection_changed");
  });
});

describe("Plan 6 replay and sandbox isolation API (AGT-73)", () => {
  it("blocks missing replay targets/observations and re-grades recorded observations with no new effects", async () => {
    const missingTarget = await request("POST", "/v1/evaluations/preview", {
      suiteId,
      mode: "replay",
      target: { agentId },
    });
    expect(missingTarget.status).toBe(200);
    expect(missingTarget.body.preview.blockers).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "REPLAY_TARGET_REQUIRED" })]),
    );

    const sourceRunId = await createMockRun();
    const sourcePreview = await request("POST", "/v1/evaluations/preview", {
      suiteId,
      mode: "replay",
      replayOfRunId: sourceRunId,
    });
    expect(sourcePreview.status, JSON.stringify(sourcePreview.body)).toBe(200);
    expect(sourcePreview.body.preview.blockers).toEqual([]);
    expect(sourcePreview.body.preview.isolationMode).toBe("replay-recorded");

    const replayed = await request("POST", "/v1/evaluations/runs", {
      suiteId,
      mode: "replay",
      replayOfRunId: sourceRunId,
      repeat: 1,
    });
    expect(replayed.status, JSON.stringify(replayed.body)).toBe(202);
    const replayRunId = replayed.body.run.id as string;
    expect(replayed.body.run.replayOfRunId).toBe(sourceRunId);
    await waitFor(async () => {
      const current = await request("GET", `/v1/evaluations/runs/${replayRunId}`);
      return ["completed", "failed", "cancelled"].includes(current.body.run?.status);
    });
    const finished = await request("GET", `/v1/evaluations/runs/${replayRunId}`);
    expect(finished.body.run.status, JSON.stringify(finished.body.run)).toBe("completed");
    const replayTrials = await request("GET", `/v1/evaluations/runs/${replayRunId}/trials`);
    expect(replayTrials.body.trials[0].status).toBe("completed");
    expect(replayTrials.body.trials[0].executionSummary.replayOfRunId).toBe(sourceRunId);

    const runRows = await db.query<{ id: string }>(`select id from runs where input->>'evaluationRunId' = $1`, [replayRunId]);
    expect(runRows).toHaveLength(0);

    // A sandbox candidate requiring memory is blocked because isolated memory is unavailable.
    const memoryVersion = await request("POST", `/v1/agents/${agentId}/versions`, {
      config: {
        instructions: "Memory candidate",
        model: { model: "scripted" },
        memory: true,
      },
    });
    expect(memoryVersion.status, JSON.stringify(memoryVersion.body)).toBe(200);
    const memoryPreview = await request("POST", "/v1/evaluations/preview", {
      suiteId,
      mode: "sandbox",
      target: { agentId, versionId: memoryVersion.body.id },
    });
    expect(memoryPreview.status).toBe(200);
    expect(memoryPreview.body.preview.blockers).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "MEMORY_ISOLATION_UNAVAILABLE" })]),
    );
  }, 90_000);

  it("blocks production HTTP tools and hidden credentials during sandbox trials", async () => {
    let hits = 0;
    const toolServer = createServer((_req: IncomingMessage, res: ServerResponse) => {
      hits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => toolServer.listen(0, "127.0.0.1", resolve));
    const address = toolServer.address() as { port: number };
    try {
      await startWith([
        { toolCalls: [{ callId: "call-http-1", name: "http_probe", arguments: { path: "/secret" } }] },
        { content: "blocked tool completed safely" },
      ]);
      const version = await request("POST", `/v1/agents/${agentId}/versions`, {
        config: {
          instructions: "Try a production HTTP tool.",
          model: { model: "scripted" },
          tools: [
            {
              name: "http_probe",
              description: "Production HTTP probe",
              kind: "http",
              url: `http://127.0.0.1:${address.port}/probe`,
              method: "GET",
              allowedHosts: ["127.0.0.1"],
              inputSchema: { type: "object", properties: { path: { type: "string" } } },
              config: { timeoutMs: 2_000 },
            },
          ],
        },
      });
      expect(version.status, JSON.stringify(version.body)).toBe(200);
      const preview = await request("POST", "/v1/evaluations/preview", {
        suiteId,
        mode: "sandbox",
        target: { agentId, versionId: version.body.id },
      });
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      expect(preview.body.preview.blockers).toEqual([]);
      expect(preview.body.preview.isolation.blockedTools).toContain("http_probe");

      const started = await request("POST", "/v1/evaluations/runs", {
        suiteId,
        mode: "sandbox",
        repeat: 2,
        target: { agentId, versionId: version.body.id },
      });
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      const runId = started.body.run.id as string;
      await waitFor(async () => {
        const current = await request("GET", `/v1/evaluations/runs/${runId}`);
        return ["completed", "failed", "cancelled"].includes(current.body.run?.status);
      });
      expect(hits).toBe(0);
      const trials = await db.query<{ status: string; agent_session_id: string | null; execution_summary: Record<string, any> }>(
        `select status, agent_session_id, execution_summary from evaluation_trials where run_id = $1 order by trial_id asc`,
        [runId],
      );
      expect(trials).toHaveLength(2);
      expect(new Set(trials.map((row) => row.agent_session_id)).size).toBe(2);
      for (const trial of trials) {
        const toolCalls = (trial.execution_summary?.toolCalls ?? []) as Array<{ name: string; status: string }>;
        expect(toolCalls.some((call) => call.name === "http_probe" && call.status === "ok")).toBe(false);
        expect(JSON.stringify(trial.execution_summary ?? {})).not.toContain("http_probe:ok");
      }
      // Terminal run status is visible before the separate cleanup transaction commits.
      await expect.poll(async () => {
        const run = await db.one<{ cleanup_status: string }>(
          `select cleanup_status from evaluation_runs where id = $1`,
          [runId],
        );
        return run?.cleanup_status;
      }, { timeout: 10_000 }).toBe("completed");
      const sandboxDeployments = await db.query<{ id: string }>(
        `select id from deployments where name like 'eval-%' and id = $1`,
        [started.body.run.sandboxDeploymentId],
      );
      expect(sandboxDeployments).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => toolServer.close(() => resolve()));
    }
  }, 90_000);
});

describe("Plan 6 calibrated judge runtime (AGT-77)", () => {
  it("runs a qualified judge on redacted allowed fields and fails closed after config change", async () => {
    const judgeRequests: Array<Record<string, any>> = [];
    const judgeResponseMode: "pass" | "fail" = "pass";
    const judgeServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, any>;
        judgeRequests.push(parsed);
        const passed = judgeResponseMode === "pass";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({ passed, rationale: passed ? "meets rubric" : "fails rubric" }),
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => judgeServer.listen(0, "127.0.0.1", resolve));
    const address = judgeServer.address() as { port: number };
    const judgeBaseUrl = `http://127.0.0.1:${address.port}`;
    try {
      const rubricDigest = "a".repeat(64);
      const promptDigest = "b".repeat(64);
      const corpusDigest = "c".repeat(64);
      const connection = await request("POST", "/v1/evaluations/judge-connections", {
        name: "runtime-judge",
        provider: "openai",
        model: "gpt-judge-test",
        baseUrl: judgeBaseUrl,
        apiKey: "sk_judge_secret",
        enabled: true,
        dataPermissions: {
          allowedFields: ["finalOutput"],
          requireRedaction: true,
          allowToolArguments: false,
          allowRawTrace: false,
        },
        budget: { currency: "USD", maxUsdPerRun: 1 },
      });
      expect(connection.status, JSON.stringify(connection.body)).toBe(201);
      const connectionId = connection.body.connection.id as string;
      const calibration = await request("POST", `/v1/evaluations/judge-connections/${connectionId}/calibrations`, {
        graderRef: "refund-rubric",
        rubricDigest,
        promptDigest,
        corpusDigest,
        labeledSamples: [
          { expectedPassed: true, observedPassed: true, label: "positive" },
          { expectedPassed: true, observedPassed: true, label: "positive" },
          { expectedPassed: false, observedPassed: false, label: "negative" },
          { expectedPassed: false, observedPassed: false, label: "negative" },
          { expectedPassed: true, observedPassed: true, label: "positive" },
        ],
      });
      expect(calibration.body.calibration.status).toBe("qualified");

      const suite = await request("POST", "/v1/evaluations/suites", {
        name: "rubric-suite",
        payload: {
          schemaVersion: "1.0",
          id: "rubric-suite",
          title: "Rubric suite",
          suiteKind: "regression",
          tasks: [
            {
              id: "refund-rubric",
              turns: [{ content: "Explain the refund policy for token=sk_live_SECRET987654321" }],
              graders: [
                {
                  type: "llm_rubric",
                  required: false,
                  graderRef: "refund-rubric",
                  rubric: "Must explain the refund policy clearly",
                  rubricDigest,
                  promptDigest,
                  fields: ["finalOutput"],
                },
              ],
            },
          ],
        },
      });
      expect(suite.status, JSON.stringify(suite.body)).toBe(201);
      const rubricSuiteId = suite.body.resource.id as string;
      const published = await request("POST", `/v1/evaluations/suites/${rubricSuiteId}/publish`, { expectedRevision: 1 });
      expect(published.status, JSON.stringify(published.body)).toBe(200);

      const preview = await request("POST", "/v1/evaluations/preview", {
        suiteId: rubricSuiteId,
        mode: "mock",
        target: { agentId },
      });
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      expect(preview.body.preview.blockers).toEqual([]);

      const started = await request("POST", "/v1/evaluations/runs", {
        suiteId: rubricSuiteId,
        mode: "mock",
        target: { agentId },
      });
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      const runId = started.body.run.id as string;
      await waitFor(async () => {
        const current = await request("GET", `/v1/evaluations/runs/${runId}`);
        return ["completed", "failed", "cancelled"].includes(current.body.run?.status);
      });
      const trials = await request("GET", `/v1/evaluations/runs/${runId}/trials`);
      expect(trials.body.trials[0].status).toBe("completed");
      expect(trials.body.trials[0].passed).toBe(true);
      expect(trials.body.trials[0].grades[0]).toMatchObject({ type: "llm_rubric", status: "passed", passed: true });
      expect(judgeRequests).toHaveLength(1);
      const requestText = JSON.stringify(judgeRequests[0]);
      expect(requestText).not.toContain("sk_live_SECRET987654321");
      expect(requestText).not.toContain("assistantTranscript");
      expect(requestText).toContain("finalOutput");

      const usage = await db.query<{ status: string }>(`select status from evaluation_judge_usage where evaluation_run_id = $1`, [runId]);
      expect(usage.length).toBe(1);
      expect(usage[0]!.status).toBe("recorded");

      // A provider/model change invalidates the calibration; unavailable judge cannot pass.
      const updated = await request("PUT", `/v1/evaluations/judge-connections/${connectionId}`, {
        expectedRevision: 1,
        model: "gpt-judge-other",
      });
      expect(updated.status).toBe(200);
      const previewAfter = await request("POST", "/v1/evaluations/preview", {
        suiteId: rubricSuiteId,
        mode: "mock",
        target: { agentId },
      });
      expect(previewAfter.status).toBe(200);
      const started2 = await request("POST", "/v1/evaluations/runs", {
        suiteId: rubricSuiteId,
        mode: "mock",
        target: { agentId },
      });
      expect(started2.status, JSON.stringify(started2.body)).toBe(202);
      const runId2 = started2.body.run.id as string;
      await waitFor(async () => {
        const current = await request("GET", `/v1/evaluations/runs/${runId2}`);
        return ["completed", "failed", "cancelled"].includes(current.body.run?.status);
      });
      const trials2 = await request("GET", `/v1/evaluations/runs/${runId2}/trials`);
      // Optional rubric is ignored for deterministic pass/fail but remains
      // visibly unavailable; required rubrics still fail closed.
      expect(trials2.body.trials[0].passed).toBe(true);
      expect(trials2.body.trials[0].grades[0]).toMatchObject({ type: "llm_rubric", status: "unsupported", passed: false });
      expect(judgeRequests).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => judgeServer.close(() => resolve()));
    }
  }, 90_000);
});
