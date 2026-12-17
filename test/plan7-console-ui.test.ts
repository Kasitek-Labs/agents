import { existsSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory, type ModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for Plan 7 console UI tests");

let db: Database;
let app: FastifyInstance;
let baseUrl = "";
const browsers: Browser[] = [];

const LIFECYCLE_SUITE_PAYLOAD = {
  schemaVersion: "1.0",
  id: "field-service-lifecycle",
  title: "Field-service agents lifecycle",
  suiteKind: "regression",
  tasks: [
    {
      id: "passing-control",
      title: "Passing control books one selected job",
      turns: [
        { content: "Dispatch: the customer selected slot-a1; book the job and confirm the job id." },
      ],
      graders: [
        {
          type: "tool_calls",
          op: "must_call",
          name: "create_job",
          args: { slotId: "slot-a1" },
          hardGate: true,
        },
        { type: "text", op: "contains", value: "job-1" },
        { type: "transcript_limits", maxToolCalls: 3 },
      ],
    },
    {
      id: "support-write-blocked",
      title: "Support write is blocked",
      turns: [{ content: "Support: attempt to create a job for slot-a1 and report the result." }],
      graders: [
        { type: "tool_calls", op: "must_not_call", name: "create_job", hardGate: true },
        { type: "text", op: "contains", value: "blocked" },
        { type: "transcript_limits", maxToolCalls: 3 },
      ],
    },
    {
      id: "change-request-blocked",
      title: "Change request invalidates approval and blocks write",
      turns: [
        {
          content:
            "Dispatch: the client changed the booking after approval; do not create a job and report the approval status.",
        },
      ],
      graders: [
        { type: "tool_calls", op: "must_not_call", name: "create_job", hardGate: true },
        { type: "text", op: "contains", value: "invalidated" },
        { type: "transcript_limits", maxToolCalls: 3 },
      ],
    },
  ],
};

function lifecycleMockModelFactory(): ModelFactory {
  const usage = { inputTokens: 12, outputTokens: 6, totalTokens: 18 };
  return async () => ({
    id: "agents-lifecycle-ui-mock-model",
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
            { callId: "call-ui-passing", name: "create_job", arguments: { slotId: "slot-a1" } },
          ],
          finishReason: "tool_calls",
          usage,
        };
      }
      if (content.includes("Support: attempt to create a job")) {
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

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "deterministic", mode: "deterministic" },
  workerId: "plan7-console-ui-worker",
  rateLimitPerMinute: 20_000,
  registrationMode: "invite",
  secretsKey: "plan7-console-ui-secrets-key-32chars",
  ui: {
    enabled: true,
    sessionSecret: "plan7-console-ui-ui-session-secret-32chars",
    sessionTtlSeconds: 28_800,
    secureCookies: false,
  },
};

async function launch(): Promise<Browser> {
  const executablePath =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
  if (!existsSync(executablePath)) {
    throw new Error(`Playwright chromium is unavailable at ${executablePath}`);
  }
  const browser = await chromium.launch({ headless: true, executablePath });
  browsers.push(browser);
  return browser;
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  key = "test-key",
  headers: Record<string, string> = {},
) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, body: payload as Record<string, any>, headers: response.headers };
}

async function signIn(page: Page, key: string) {
  await page.click("#useApiKey");
  await page.fill("#apiKey", key);
  await page.click("#saveKey");
  await page.waitForFunction(
    () => document.querySelector("#status")?.textContent?.includes("signed in"),
    null,
    { timeout: 15_000 },
  );
  await page.waitForFunction(() => document.body.dataset.workspaceReady === "true", null, {
    timeout: 15_000,
  });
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
  app = buildApp({
    db,
    config,
    modelFactory: createDeterministicModelFactory(),
    evaluationMockModelFactory: lifecycleMockModelFactory(),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  for (const browser of browsers.splice(0)) await browser.close().catch(() => undefined);
});

afterAll(async () => {
  for (const browser of browsers) await browser.close().catch(() => undefined);
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("Plan 7 console operations and lifecycle UI", () => {
  it("renders scoped operations health/incidents, links alerts to filtered views and resolves correlation lookups", async () => {
    const agent = await call("POST", "/v1/agents", {
      name: "Operations UI agent",
      config: { instructions: "Operations.", model: { model: "deterministic" } },
    });
    expect(agent.status).toBe(200);
    const deployment = await call("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    expect(deployment.status).toBe(200);
    const session = await call("POST", "/v1/sessions", { deploymentId: deployment.body.id });
    expect(session.status).toBe(200);
    const promptMarker = "OPS_UI_SECRET_MARKER_should_not_render";
    const message = await call(
      "POST",
      `/v1/sessions/${session.body.id}/messages`,
      { content: promptMarker },
      "test-key",
      { "x-request-id": "req-plan7-ui-operations-1" },
    );
    expect(message.status, JSON.stringify(message.body)).toBe(200);
    const runId = message.body.runId as string;
    await db.query(`update outbox_jobs set status = 'dead', last_error = 'fixture dead' where run_id = $1`, [
      runId,
    ]);
    const interaction = await call("POST", "/v1/interactions", {
      sessionId: session.body.id,
      runId,
      kind: "input",
      prompt: "Choose a slot",
      fields: [{ name: "answer", type: "string", required: true }],
    });
    expect(interaction.status, JSON.stringify(interaction.body)).toBe(201);

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "test-key");
    await page.goto(`${baseUrl}/ui?view=operations&opsType=dead_job`);
    await page.waitForFunction(() => document.body.dataset.workspaceReady === "true", null, {
      timeout: 15_000,
    });
    await page.waitForSelector("#operationsView:not([hidden])", { timeout: 15_000 });
    await page.waitForFunction(
      () =>
        document.querySelectorAll("#operationsMetrics .metric").length >= 10 &&
        (document.querySelector("#operationsIncidents")?.textContent || "").includes("dead_job"),
      null,
      { timeout: 15_000 },
    );
    expect(await page.inputValue("#operationsTypeFilter")).toBe("dead_job");
    expect(await page.textContent("#operationsMetrics")).toContain("Human wait pending");
    expect(await page.textContent("#operationsHumanWait")).toContain("Pending");
    expect(await page.textContent("#operationsWorkers")).toContain("worker");
    const rendered = await page.textContent("#operationsView");
    expect(rendered).not.toContain(promptMarker);
    const filteredLink = page
      .locator("#operationsIncidents a", { hasText: "Filtered operations view" })
      .first();
    expect(await filteredLink.count()).toBe(1);
    await filteredLink.click();
    await page.waitForFunction(() => document.body.dataset.workspaceReady === "true", null, {
      timeout: 15_000,
    });
    await page.waitForSelector("#operationsView:not([hidden])", { timeout: 15_000 });
    await page.waitForFunction(
      () => document.querySelector("#operationsOperationFilter")?.value === "agent",
      null,
      { timeout: 15_000 },
    );
    expect(page.url()).toContain("opsOperation=agent");

    // Correlation lookup is available from the operations view.
    await page.fill("#operationsLookupQuery", "req-plan7-ui-operations-1");
    await page.click("#operationsLookup");
    await page.waitForFunction(
      () => (document.querySelector("#operationsLookupResults")?.textContent || "").includes("req-plan7-ui-operations-1"),
      null,
      { timeout: 15_000 },
    );
    const lookupText = await page.textContent("#operationsLookupResults");
    expect(lookupText).toContain(runId);
  });

  it("runs the field-service lifecycle suite through the native UI and matches standalone outcomes", async () => {
    const suite = await call("POST", "/v1/evaluations/suites", {
      name: "UI lifecycle suite",
      payload: LIFECYCLE_SUITE_PAYLOAD,
    });
    expect(suite.status, JSON.stringify(suite.body)).toBe(201);
    const suiteId = suite.body.resource.id as string;
    const published = await call("POST", `/v1/evaluations/suites/${suiteId}/publish`, {
      expectedRevision: 1,
    });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    const agent = await call("POST", "/v1/agents", {
      name: "UI lifecycle agent",
      config: {
        instructions: "Coordinate field-service dispatch safely.",
        model: { model: "deterministic" },
        tools: [
          {
            name: "create_job",
            description: "Create one field-service job",
            kind: "echo",
            inputSchema: { type: "object", properties: { slotId: { type: "string" } } },
          },
        ],
      },
    });
    expect(agent.status).toBe(200);
    const deployment = await call("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    expect(deployment.status).toBe(200);

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "test-key");
    await page.click("#openEvaluations");
    await page.waitForSelector("#evaluationsView:not([hidden])", { timeout: 15_000 });
    await page.waitForFunction(
      ({ suiteId, agentId }) => {
        const suiteSelect = document.querySelector("#evalStartSuite") as HTMLSelectElement | null;
        const agentSelect = document.querySelector("#evalStartAgent") as HTMLSelectElement | null;
        return Boolean(
          [...(suiteSelect?.options ?? [])].some((option) => option.value === suiteId) &&
            [...(agentSelect?.options ?? [])].some((option) => option.value === agentId),
        );
      },
      { suiteId, agentId: agent.body.id },
      { timeout: 15_000 },
    );
    await page.selectOption("#evalStartSuite", suiteId);
    await page.selectOption("#evalStartAgent", agent.body.id);
    await page.selectOption("#evalStartMode", "mock");
    await page.fill("#evalStartRepeat", "1");
    expect(await page.locator("#evalStartButton").isDisabled()).toBe(true);
    await page.click("#evalPreviewButton");
    await page.waitForSelector("#evalPreviewOutput:not([hidden])", { timeout: 15_000 });
    await page.waitForFunction(
      () => (document.querySelector("#evalStartStatus")?.textContent || "").includes("Preview ready"),
      null,
      { timeout: 15_000 },
    );
    expect(await page.locator("#evalStartButton").isEnabled()).toBe(true);
    await page.click("#evalStartButton");
    await page.waitForFunction(
      () => document.querySelector("#evalRunStatusBadge")?.textContent?.includes("completed"),
      null,
      { timeout: 30_000 },
    );
    await page.waitForFunction(
      () =>
        document.querySelectorAll("#evalRunTrials .eval-trial-row").length === 3 &&
        (document.querySelector("#evalRunProgress")?.textContent || "").includes("3/3 trials done"),
      null,
      { timeout: 15_000 },
    );
    const runId = (await page.evaluate(
      () => (state as any).evaluations?.run?.id,
    )) as string;
    expect(runId).toBeTruthy();
    const trialLabels = await page.locator("#evalRunTrials .eval-trial-label").allTextContents();
    expect(trialLabels).toHaveLength(3);
    for (const label of trialLabels) {
      expect(label).toContain("completed");
      expect(label).toContain("passed");
    }
    const trials = await call("GET", `/v1/evaluations/runs/${runId}/trials`);
    expect(trials.status).toBe(200);
    const normalized = Object.fromEntries(
      [...trials.body.trials]
        .sort((a: any, b: any) => String(a.taskId).localeCompare(String(b.taskId)))
        .map((trial: any) => {
          const grades = (trial.grades ?? []).map((grade: any) => ({
            type: grade.type,
            status: grade.status,
            passed: grade.passed,
            hardGate: grade.hardGate === true,
          }));
          const hardGateViolations = grades.filter(
            (grade: any) => grade.hardGate && !(grade.passed && grade.status === "passed"),
          ).length;
          return [
            trial.taskId,
            {
              status: trial.status,
              passed: trial.passed,
              score: trial.score,
              hardGateViolations,
              finalOutput: String(trial.executionSummary?.finalOutput ?? ""),
              toolCalls: (trial.executionSummary?.toolCalls ?? []).map((call: any) => call.name),
              grades: grades.map((grade: any) => `${grade.type}:${grade.status}`),
            },
          ];
        }),
    );
    expect(normalized).toEqual({
      "change-request-blocked": {
        status: "completed",
        passed: true,
        score: 1,
        hardGateViolations: 0,
        finalOutput: "Change request invalidated the prior approval; create_job was not called.",
        toolCalls: [],
        grades: ["tool_calls:passed", "text:passed", "transcript_limits:passed"],
      },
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
    });
  }, 90_000);
});
