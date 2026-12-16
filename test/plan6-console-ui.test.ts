import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for Plan 6 console UI tests");

let db: Database;
let app: FastifyInstance;
let baseUrl = "";
const browsers: Browser[] = [];
let mockServer: ReturnType<typeof createServer>;
let mockUrl = "";
let jobHits = 0;
let jobCount = 0;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { mode: "deterministic", apiKey: "", model: "deterministic" },
  workerId: "plan6-console-ui-worker",
  rateLimitPerMinute: 20_000,
  registrationMode: "invite",
  secretsKey: "plan6-console-ui-secrets-key-32chars",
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

async function call(method: string, path: string, body?: unknown, key = "test-key") {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, body: payload as Record<string, any> };
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
  label = "condition",
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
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

async function waitForText(page: Page, selector: string, text: string, timeout = 15_000) {
  await page.waitForFunction(
    ({ selector: sel, text: expected }) => {
      const node = document.querySelector(sel);
      return Boolean(node && (node.textContent || "").includes(expected));
    },
    { selector, text },
    { timeout },
  );
}

async function openGovernanceTab(page: Page) {
  await page.click("#openEvaluations");
  await page.waitForFunction(() => {
    const view = document.querySelector("#evaluationsView") as HTMLElement | null;
    return Boolean(view && !view.hidden);
  });
  await page.click('[data-eval-tab="governance"]');
  await page.waitForSelector('[data-eval-panel="governance"]:not([hidden])');
  await page.waitForFunction(
    () =>
      state.governance !== null &&
      document.querySelectorAll("#evalJudgeConnectionList > *").length > 0 &&
      document.querySelectorAll("#evalWorkerHealth .metric").length > 0,
    null,
    { timeout: 20_000 },
  );
}

function suitePayload(
  id: string,
  options: { graders?: Array<Record<string, unknown>>; turns?: Array<{ content: string }> } = {},
) {
  return {
    schemaVersion: "1.0",
    id,
    title: id,
    suiteKind: "regression",
    tasks: [
      {
        id: "tone",
        title: "Tone",
        turns: options.turns ?? [{ content: "Hello" }],
        graders:
          options.graders ?? [{ type: "text", op: "contains", value: "deterministic:" }],
      },
    ],
  };
}

async function createPublishedSuite(
  name: string,
  payload: Record<string, unknown>,
  key = "test-key",
) {
  const created = await call("POST", "/v1/evaluations/suites", { name, payload }, key);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const suiteId = created.body.resource.id as string;
  const published = await call(
    "POST",
    `/v1/evaluations/suites/${suiteId}/publish`,
    { expectedRevision: 1 },
    key,
  );
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  return {
    suiteId,
    digest: published.body.revision.digest as string,
    revision: Number(published.body.revision.revision),
  };
}

async function createAgent(name: string, key = "test-key") {
  const created = await call(
    "POST",
    "/v1/agents",
    {
      name,
      config: {
        instructions: "Coordinate field jobs carefully.",
        model: { model: "deterministic" },
      },
    },
    key,
  );
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return { id: created.body.id as string, versionId: created.body.versionId as string };
}

async function createPublishedWorkflowDefinition(
  definition: Record<string, unknown>,
  name = "unsafe-booking",
) {
  const created = await call("POST", "/v1/workflows", { name, definition });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const workflowId = created.body.workflow.id as string;
  const published = await call("POST", `/v1/workflows/${workflowId}/publish`, {
    expectedRevision: 1,
  });
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  return workflowId;
}

async function createCrashAfterWriteWorkflowRun(secretNote: string) {
  const tool = await call("POST", "/v1/tools", {
    name: "unsafe_job",
    kind: "http",
    inputSchema: { type: "object", properties: { caseId: { type: "string" } } },
    url: `${mockUrl}/unsafe_job`,
    method: "POST",
    risk: "write",
    allowedHosts: ["127.0.0.1"],
    retry: { mode: "manual" },
    config: { timeoutMs: 120 },
  });
  expect(tool.status, JSON.stringify(tool.body)).toBe(200);
  const workflowId = await createPublishedWorkflowDefinition({
    schemaVersion: "1.0",
    id: "unsafe-booking",
    title: "Unsafe booking",
    entry: "record",
    steps: [
      { id: "record", kind: "tool", tool: "unsafe_job", operation: "book_job" },
      { id: "done", kind: "complete", result: { done: true } },
    ],
    edges: [{ from: "record", to: "done", on: "success" }],
  });
  const started = await call("POST", "/v1/workflow-runs", {
    workflowId,
    input: { caseId: "case-crash-1", note: secretNote },
    facts: { requestId: "host-request-1" },
  });
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  const runId = started.body.run.id as string;
  await waitFor(
    async () => {
      const current = await call("GET", `/v1/workflow-runs/${runId}`);
      return ["failed", "completed", "cancelled"].includes(String(current.body.run?.status));
    },
    15_000,
    "workflow run terminal",
  );
  const failed = await call("GET", `/v1/workflow-runs/${runId}`);
  expect(failed.body.run.status).toBe("failed");
  return runId;
}

async function startEvaluationRunAndWait(
  suiteId: string,
  agent: { id: string; versionId: string },
  key = "test-key",
) {
  const started = await call(
    "POST",
    "/v1/evaluations/runs",
    {
      suiteId,
      mode: "mock",
      target: { agentId: agent.id, versionId: agent.versionId },
      repeat: 1,
      maxConcurrent: 1,
    },
    key,
  );
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  const runId = started.body.run.id as string;
  let last: Record<string, any> | null = null;
  await waitFor(
    async () => {
      const current = await call("GET", `/v1/evaluations/runs/${runId}`, undefined, key);
      last = current.body.run;
      return ["completed", "failed", "cancelled"].includes(String(last?.status));
    },
    25_000,
    `evaluation run ${runId} terminal`,
  );
  expect(last?.status, JSON.stringify(last)).toBe("completed");
  return last!;
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  mockServer = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      if (request.url === "/unsafe_job") {
        jobHits += 1;
        jobCount += 1;
        const jobId = `job-${jobCount}`;
        void body;
        setTimeout(() => {
          try {
            if (!response.writableEnded && !response.destroyed) {
              response.writeHead(200, { "content-type": "application/json" });
              response.end(JSON.stringify({ jobId, providerReceipt: "receipt-1" }));
            }
          } catch {
            // client already disconnected
          }
        }, 350);
        return;
      }
      response.writeHead(404);
      response.end();
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const address = mockServer.address() as { port: number };
  mockUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  jobHits = 0;
  jobCount = 0;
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
    tenantName: "Alpha",
    principalId: "builder-a",
    role: "user",
    grants: ["agents:read", "agents:write"],
    apiKey: "builder-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "viewer-a",
    role: "user",
    grants: ["agents:read"],
    apiKey: "viewer-key",
  });
  app = buildApp({ db, config, modelFactory: createDeterministicModelFactory() });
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
  if (mockServer) await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  if (db) await db.pool.end();
});

describe("Plan 6 console governance surfaces", () => {
  it("captures an inspector failure through a sanitized wizard, creates a draft destination, publishes explicitly and hides rejected/withdrawn content", async () => {
    const secret = "sk-capture-secret-1234567890";
    const workflowRunId = await createCrashAfterWriteWorkflowRun(`api_key=${secret}`);
    expect(jobHits).toBe(1);

    const suite = await createPublishedSuite(
      "Capture destination suite",
      suitePayload("capture-dest", {
        graders: [{ type: "text", op: "contains", value: "done" }],
      }),
    );
    const oldDigest = suite.digest;
    const agent = await createAgent("Capture Candidate");
    const deploymentsBefore = await call("GET", `/v1/agents/${agent.id}`);
    const activationBefore = await call("GET", `/v1/agents/${agent.id}/activation`);

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "test-key");
    await page.goto(
      `${baseUrl}/ui?view=workflows&workflowTab=inspector&runId=${encodeURIComponent(workflowRunId)}`,
    );
    await waitForText(page, "#inspectorStatus", "Loaded workflow timeline");
    const createRegression = page.locator("#inspectorCreateRegression");
    await createRegression.waitFor({ state: "visible", timeout: 15_000 });
    expect(await createRegression.isEnabled()).toBe(true);

    const hitsBeforeWizard = jobHits;
    await createRegression.click();
    await page.waitForSelector("#captureWizardDialog[open]");
    await page.waitForSelector("#captureWizardPreviewSection:not([hidden])", { timeout: 20_000 });
    await page.waitForSelector("#captureWizardReviewSection:not([hidden])", { timeout: 20_000 });
    await page.waitForFunction(
      () => {
        const select = document.querySelector("#captureDestinationSuite") as HTMLSelectElement | null;
        return Boolean(select && select.options.length >= 2);
      },
      null,
      { timeout: 15_000 },
    );

    const previewText = await page.textContent("#captureWizardPreview");
    expect(previewText).toBeTruthy();
    expect(previewText).not.toContain(secret);
    expect(await page.textContent("#captureWizardMaskingReport")).toMatch(/redacted|replaced/i);
    expect(await page.locator("[data-testid='capture-masking-entry']").count()).toBeGreaterThan(0);
    expect(await page.inputValue("#captureExpectedSummary")).toBe("");
    expect(await page.locator("#captureGradersList .capture-grader-row").count()).toBe(0);
    expect((await page.inputValue("#captureFailingControl")).length).toBeGreaterThan(0);
    expect((await page.inputValue("#captureCorrectedFixture")).length).toBeGreaterThan(0);
    const destinationOptionText = await page
      .locator(`#captureDestinationSuite option[value="${suite.suiteId}"]`)
      .textContent();
    expect(destinationOptionText).toContain("r1 published");
    expect(destinationOptionText).toContain(oldDigest.slice(0, 12));

    await page.fill("#captureExpectedSummary", "Reply with done after staging the job.");
    await page.click("#captureAddGrader");
    await page.locator("#captureGradersList .capture-grader-op").first().selectOption("contains");
    await page
      .locator("#captureGradersList .capture-grader-value")
      .first()
      .fill("done");
    await page.fill(
      "#captureFailingControl",
      JSON.stringify({
        finalOutput: "blocked",
        assistantTranscript: "",
        toolCalls: [],
        outcomeState: {},
      }),
    );
    await page.fill(
      "#captureCorrectedFixture",
      JSON.stringify({
        finalOutput: "done",
        assistantTranscript: "",
        toolCalls: [],
        outcomeState: {},
      }),
    );
    await page.selectOption("#captureDestinationSuite", suite.suiteId);
    expect(await page.textContent("#captureDestinationMeta")).toContain("expectedRevision 1");

    await page.click("#captureReviewSubmit");
    await page.waitForSelector("#captureWizardResult:not([hidden])", { timeout: 20_000 });
    const resultText = await page.textContent("#captureWizardResultBody");
    expect(resultText).toContain(oldDigest);
    expect(resultText).toContain("draft revision 2");
    expect(resultText).toMatch(/Case digest [a-f0-9]{64}/);
    expect(await page.locator("#capturePublishSuite").isVisible()).toBe(true);
    expect(await page.locator("#capturePublishSuite").isEnabled()).toBe(true);

    const draftSuite = await call("GET", `/v1/evaluations/suites/${suite.suiteId}`);
    expect(draftSuite.status).toBe(200);
    const draftRevisions = draftSuite.body.revisions as Array<Record<string, any>>;
    expect(draftRevisions).toHaveLength(2);
    expect(draftRevisions[0].digest).toBe(oldDigest);
    expect(draftRevisions[1]).toMatchObject({ revision: 2, status: "draft" });
    expect(jobHits).toBe(hitsBeforeWizard);
    expect((await call("GET", `/v1/agents/${agent.id}`)).body.deployments).toEqual(
      deploymentsBefore.body.deployments,
    );
    expect((await call("GET", `/v1/agents/${agent.id}/activation`)).body.pointer ?? null).toBe(
      activationBefore.body.pointer ?? null,
    );

    await page.click("#capturePublishSuite");
    await page.waitForSelector('[data-testid="capture-published-result"]', { timeout: 15_000 });
    const publishedText = await page.textContent('[data-testid="capture-published-result"]');
    expect(publishedText).toContain("Published suite revision 2");
    expect(publishedText).toContain(oldDigest);
    expect(jobHits).toBe(hitsBeforeWizard);
    const publishedSuite = await call("GET", `/v1/evaluations/suites/${suite.suiteId}`);
    const publishedRevisions = publishedSuite.body.revisions as Array<Record<string, any>>;
    expect(publishedRevisions[0].digest).toBe(oldDigest);
    expect(publishedRevisions[1]).toMatchObject({ revision: 2, status: "published" });
    expect((await call("GET", `/v1/agents/${agent.id}`)).body.deployments).toEqual(
      deploymentsBefore.body.deployments,
    );

    await page.click("#captureWizardCloseFoot");
    await page.waitForFunction(
      () => !(document.querySelector("#captureWizardDialog") as HTMLDialogElement | null)?.open,
    );
    expect(await page.evaluate(() => document.body.innerText)).not.toContain(secret);

    // Reject a fresh capture: content is hidden, no case is created/published.
    await page.click("#inspectorCreateRegression");
    await page.waitForSelector("#captureWizardPreviewSection:not([hidden])", { timeout: 20_000 });
    const rejectCaptureId = (await page.evaluate(
      () => (state.governance as any)?.wizard?.capture?.id,
    )) as string;
    expect(rejectCaptureId).toBeTruthy();
    await page.fill("#captureDecisionReason", "not reproducible");
    await page.click("#captureRejectSubmit");
    await waitForText(page, "#captureWizardStatus", "Capture rejected");
    expect(await page.locator("#captureWizardPreviewSection").isHidden()).toBe(true);
    expect(await page.textContent("#captureWizardPreview")).toBe("");
    expect(await page.textContent("#captureWizardMaskingReport")).toBe("");
    const rejected = await call("GET", `/v1/evaluations/captures/${rejectCaptureId}`);
    expect(rejected.status).toBe(410);
    expect(rejected.body.error.code).toBe("CAPTURE_REJECTED");
    await page.click("#captureWizardCloseFoot");
    await page.waitForFunction(
      () => !(document.querySelector("#captureWizardDialog") as HTMLDialogElement | null)?.open,
    );

    // Withdraw a fresh capture: content is hidden and invalidation counts are visible.
    await page.click("#inspectorCreateRegression");
    await page.waitForSelector("#captureWizardPreviewSection:not([hidden])", { timeout: 20_000 });
    const withdrawCaptureId = (await page.evaluate(
      () => (state.governance as any)?.wizard?.capture?.id,
    )) as string;
    await page.click("#captureWithdrawSubmit");
    await waitForText(page, "#captureWizardStatus", "Capture withdrawn");
    expect(await page.textContent("#captureWizardStatus")).toMatch(/dependencies \d+, runs \d+, release evidence \d+/);
    expect(await page.locator("#captureWizardPreviewSection").isHidden()).toBe(true);
    expect(await page.textContent("#captureWizardPreview")).toBe("");
    expect(await page.textContent("#captureWizardMaskingReport")).toBe("");
    const withdrawn = await call("GET", `/v1/evaluations/captures/${withdrawCaptureId}`);
    expect(withdrawn.status).toBe(410);
    expect(withdrawn.body.error.code).toBe("CAPTURE_WITHDRAWN");
    await page.click("#captureWizardCloseFoot");
    await page.waitForFunction(
      () => !(document.querySelector("#captureWizardDialog") as HTMLDialogElement | null)?.open,
    );
    expect(await page.evaluate(() => document.body.innerText)).not.toContain(secret);
  }, 120_000);

  it("creates, publishes and binds gate policies, shows ungated/incomplete/eligible/stale eligibility, and manages target mappings", async () => {
    const suite = await createPublishedSuite(
      "Gate UI suite",
      suitePayload("gate-ui-suite", {
        graders: [{ type: "text", op: "contains", value: "deterministic:" }],
      }),
    );
    const agent = await createAgent("Gate UI Agent");

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "test-key");
    await openGovernanceTab(page);

    await page.selectOption("#evalEligibilityAgent", agent.id);
    await page.waitForFunction(
      () => {
        const select = document.querySelector("#evalEligibilityVersion") as HTMLSelectElement | null;
        return Boolean(select && select.value);
      },
      null,
      { timeout: 15_000 },
    );
    await page.click("#evalEligibilityCheck");
    await page.waitForSelector("[data-testid='eval-eligibility-ungated']", { timeout: 15_000 });
    const ungatedText = await page.textContent("#evalEligibilityResult");
    expect(ungatedText).toContain("No gate policy configured (not evaluated)");
    expect(ungatedText).not.toContain("Gate eligible");
    expect(await page.getAttribute("#evalEligibilityResult", "data-gated")).toBe("false");
    expect(await page.getAttribute("#evalEligibilityResult", "data-allowed")).toBe("false");

    // Builder without evaluations:gate sees a read-only gate editor.
    const builderPage = await browser.newPage();
    await builderPage.goto(`${baseUrl}/ui`);
    await signIn(builderPage, "builder-key");
    await builderPage.click("#openEvaluations");
    await builderPage.click('[data-eval-tab="governance"]');
    await builderPage.waitForSelector('[data-eval-panel="governance"]:not([hidden])');
    await builderPage.waitForSelector("#evalGatePolicyReadOnly:not([hidden])");
    expect(await builderPage.locator("#evalGatePolicyEditor").isHidden()).toBe(true);
    expect(await builderPage.locator("#evalTargetMappingCreateBlock").isHidden()).toBe(true);
    await builderPage.close();

    await page.fill("#evalGatePolicyName", "prod-gate-ui");
    await page.fill("#evalGateAllowedModes", "mock");
    await page.fill("#evalGateExpirySeconds", "3600");
    await page.fill(
      "#evalGateRequiredSuites",
      JSON.stringify([
        {
          suiteId: suite.suiteId,
          suiteRevision: 1,
          suiteDigest: suite.digest,
          expectedTrials: 1,
          minGradedTrials: 1,
          minPassedTrials: 1,
          requireAllCritical: true,
        },
      ]),
    );
    await page.fill("#evalGateMappingRefs", "[]");
    await page.click("#evalGatePolicySave");
    await page.waitForFunction(
      () => {
        const status = document.querySelector("#evalGatePolicyStatus")?.textContent || "";
        return status.includes("created") || status.includes("saved");
      },
      null,
      { timeout: 15_000 },
    );
    const policyId = (await page.evaluate(
      () => (state.governance as any)?.editingPolicyId,
    )) as string;
    expect(policyId).toBeTruthy();
    await page.waitForSelector("#evalGatePolicyPublish:not([disabled])", { timeout: 15_000 });
    await page.click("#evalGatePolicyPublish");
    await waitForText(page, "#evalGatePolicyStatus", "published");
    expect(await page.locator("[data-testid='gate-policy-revision'][data-revision-status='published']").count()).toBe(1);

    await page.selectOption("#evalGateBindAgent", agent.id);
    await page.waitForFunction(
      () => {
        const select = document.querySelector("#evalGateBindRevision") as HTMLSelectElement | null;
        return Boolean(select && select.value);
      },
      null,
      { timeout: 15_000 },
    );
    await page.click("#evalGatePolicyBind");
    await waitForText(page, "#evalGateBindStatus", "bound");

    await page.click("#evalEligibilityCheck");
    await page.waitForFunction(
      () => document.querySelector("#evalEligibilityResult")?.getAttribute("data-state") === "incomplete",
      null,
      { timeout: 15_000 },
    );
    const incompleteText = await page.textContent("#evalEligibilityResult");
    expect(incompleteText).toContain("MISSING_EVIDENCE");
    expect(incompleteText).toContain("blocked");
    expect(incompleteText).toContain("remedy:");
    expect(incompleteText).toContain("fresh evaluation run");

    await startEvaluationRunAndWait(suite.suiteId, agent);
    await waitFor(
      async () => {
        const row = await db.one<{ count: number }>(
          `select count(*)::int as count from release_evidence where tenant_id = 'tenant-a'`,
        );
        return Number(row?.count ?? 0) > 0;
      },
      15_000,
      "release evidence",
    );

    await page.click("#evalEligibilityCheck");
    await page.waitForFunction(
      () => document.querySelector("#evalEligibilityResult")?.getAttribute("data-state") === "eligible",
      null,
      { timeout: 15_000 },
    );
    expect(await page.getAttribute("#evalEligibilityResult", "data-allowed")).toBe("true");
    const eligibleText = await page.textContent("#evalEligibilityResult");
    expect(eligibleText).toContain("Gate eligible");
    expect(eligibleText).toContain("ELIGIBLE");
    expect(eligibleText).toContain("allowed");
    expect(await page.locator("#evalEligibilityOpenRun").count()).toBe(1);

    // Publish a new policy revision and rebind it; old evidence becomes stale.
    await page.locator("#evalGatePolicyList [data-testid='gate-policy-open']").first().click();
    await page.waitForFunction(
      () => {
        const meta = document.querySelector("#evalGatePolicyMeta")?.textContent || "";
        return meta.includes("latest revision 1");
      },
      null,
      { timeout: 15_000 },
    );
    await page.fill("#evalGateExpirySeconds", "7200");
    await page.click("#evalGatePolicySave");
    await waitForText(page, "#evalGatePolicyStatus", "saved");
    await page.waitForFunction(
      () => {
        const meta = document.querySelector("#evalGatePolicyMeta")?.textContent || "";
        return meta.includes("latest revision 2");
      },
      null,
      { timeout: 15_000 },
    );
    await page.click("#evalGatePolicyPublish");
    await waitForText(page, "#evalGatePolicyStatus", "published");
    await page.selectOption("#evalGateBindAgent", agent.id);
    const bindOption = await page.evaluate(() => {
      const select = document.querySelector("#evalGateBindRevision") as HTMLSelectElement;
      return select.options[select.selectedIndex]?.textContent || "";
    });
    expect(bindOption).toContain("r2");
    await page.click("#evalGatePolicyBind");
    await waitForText(page, "#evalGateBindStatus", "bound");
    await page.click("#evalEligibilityCheck");
    await page.waitForFunction(
      () => document.querySelector("#evalEligibilityResult")?.getAttribute("data-state") === "stale",
      null,
      { timeout: 15_000 },
    );
    const staleText = await page.textContent("#evalEligibilityResult");
    expect(staleText).toContain("POLICY_CHANGED");
    expect(staleText).toContain("blocked");
    expect(staleText).toContain("Re-run the suite against the current policy revision");
    expect(await page.getAttribute("#evalEligibilityResult", "data-allowed")).toBe("false");

    // Target mappings: create revision, show fingerprints/digests/status, approve then revoke.
    const mappingPayload = {
      sourceBinding: { mode: "sandbox", agentId: agent.id },
      targetBinding: { mode: "production", agentId: agent.id },
      contractFingerprints: [
        {
          logicalRef: "tool:refund",
          sourceContractDigest: "a".repeat(64),
          targetContractDigest: "b".repeat(64),
        },
      ],
      allowedDifferences: ["tool:refund"],
    };
    await page.fill("#evalTargetMappingName", "sandbox-to-prod-ui");
    await page.fill("#evalTargetMappingPayload", JSON.stringify(mappingPayload, null, 2));
    await page.click("#evalTargetMappingCreate");
    await waitForText(page, "#evalTargetMappingsStatus", "Target mapping created");
    await page.waitForSelector("[data-testid='target-mapping-card']", { timeout: 15_000 });
    const mappingId = await page.evaluate(
      () => (document.querySelector("[data-testid='target-mapping-card']") as HTMLElement).dataset.mappingId || "",
    );
    expect(mappingId).toBeTruthy();
    const mappingCardText = await page.textContent("[data-testid='target-mapping-card']");
    expect(mappingCardText).toContain("sourceBinding");
    expect(mappingCardText).toContain("contractFingerprints");
    expect(mappingCardText).toContain("tool:refund");
    expect(mappingCardText).toMatch(/digest [a-f0-9]{16}/);

    await page.selectOption("#evalTargetMappingRevisionTarget", mappingId);
    await page.fill(
      "#evalTargetMappingRevisionPayload",
      JSON.stringify({ ...mappingPayload, allowedDifferences: ["tool:refund", "field:display"] }, null, 2),
    );
    await page.click("#evalTargetMappingSaveRevision");
    await waitForText(page, "#evalTargetMappingsStatus", "Mapping revision saved");
    await page.waitForFunction(
      () => document.querySelectorAll("[data-testid='target-mapping-revision']").length >= 2,
      null,
      { timeout: 15_000 },
    );
    const approveButton = page.locator(
      "[data-testid='target-mapping-revision'][data-revision='2'] [data-testid='target-mapping-approve']",
    );
    await approveButton.click();
    await waitForText(page, "#evalTargetMappingsStatus", "Mapping revision r2 approved");
    await page.waitForFunction(
      () =>
        document
          .querySelector("[data-testid='target-mapping-revision'][data-revision='2']")
          ?.getAttribute("data-status") === "approved",
      null,
      { timeout: 15_000 },
    );
    const revokeButton = page.locator(
      "[data-testid='target-mapping-revision'][data-revision='2'] [data-testid='target-mapping-revoke']",
    );
    await revokeButton.click();
    await waitForText(page, "#evalTargetMappingsStatus", "Mapping revision r2 revoked");
    await page.waitForFunction(
      () =>
        document
          .querySelector("[data-testid='target-mapping-revision'][data-revision='2']")
          ?.getAttribute("data-status") === "revoked",
      null,
      { timeout: 15_000 },
    );
  }, 120_000);

  it("manages judge connections and calibrations without exposing API keys and keeps disabled connections visible", async () => {
    const secret = "sk-judge-super-secret-1234567890";
    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "test-key");
    await openGovernanceTab(page);

    await page.fill("#evalJudgeName", "judge-ui");
    await page.fill("#evalJudgeProvider", "openai");
    await page.fill("#evalJudgeModel", "gpt-judge");
    await page.fill("#evalJudgeBaseUrl", "https://judge.example.test/v1");
    await page.fill("#evalJudgeApiKey", secret);
    await page.check("#evalJudgeEnabled");
    await page.fill("#evalJudgeMaxUsdPerRun", "0.25");
    await page.fill("#evalJudgeMaxUsdPerDay", "2.5");
    await page.click("#evalJudgeSave");
    await waitForText(page, "#evalJudgeStatus", "Judge connection created");
    await page.waitForFunction(
      () => document.querySelectorAll("[data-testid='judge-connection-card']").length === 1,
      null,
      { timeout: 15_000 },
    );
    const firstCard = page.locator("[data-testid='judge-connection-card']").first();
    expect(await firstCard.getAttribute("data-enabled")).toBe("true");
    const firstText = await firstCard.textContent();
    expect(firstText).toContain("judge-ui");
    expect(firstText).toContain("Enabled");
    expect(firstText).toContain("finalOutput");
    expect(firstText).toContain("assistantTranscript");
    expect(firstText).toContain("requireRedaction=yes");
    expect(firstText).toContain("$0.25");
    expect(firstText).toContain("$2.5");
    expect(firstText).toContain("Config digest");
    expect(firstText).toContain("stored (write-only)");
    expect(await page.inputValue("#evalJudgeApiKey")).toBe("");
    expect(await page.evaluate(() => document.body.innerText)).not.toContain(secret);
    expect(await page.content()).not.toContain(secret);
    const connections = await call("GET", "/v1/evaluations/judge-connections");
    expect(connections.status).toBe(200);
    expect(connections.body.connections).toHaveLength(1);
    expect(JSON.stringify(connections.body)).not.toContain(secret);
    const connectionId = connections.body.connections[0].id as string;
    expect(connections.body.connections[0]).toMatchObject({
      name: "judge-ui",
      enabled: true,
      hasApiKey: true,
    });

    // Disabled connection remains supported and explicitly shown as disabled.
    await page.fill("#evalJudgeName", "judge-disabled");
    await page.fill("#evalJudgeProvider", "openai");
    await page.fill("#evalJudgeModel", "gpt-judge-mini");
    await page.uncheck("#evalJudgeEnabled");
    await page.click("#evalJudgeSave");
    await page.waitForFunction(
      () => document.querySelectorAll("[data-testid='judge-connection-card']").length === 2,
      null,
      { timeout: 15_000 },
    );
    const disabledCard = page.locator("[data-testid='judge-connection-card'][data-enabled='false']");
    expect(await disabledCard.count()).toBe(1);
    expect(await disabledCard.textContent()).toContain("Disabled");

    // Create a qualified calibration with labeled samples and review it.
    await page.selectOption("#evalJudgeCalConnection", connectionId);
    await page.fill("#evalJudgeCalGraderRef", "grader-1");
    await page.fill("#evalJudgeCalRubricDigest", "a".repeat(64));
    await page.fill("#evalJudgeCalPromptDigest", "b".repeat(64));
    await page.fill("#evalJudgeCalCorpusDigest", "c".repeat(64));
    const sampleRow = page.locator("#evalJudgeSamples .eval-judge-sample-row").first();
    await sampleRow.locator(".eval-judge-sample-expected").selectOption("true");
    await sampleRow.locator(".eval-judge-sample-observed").selectOption("true");
    await sampleRow.locator(".eval-judge-sample-label").fill("positive");
    await page.click("#evalJudgeCalCreate");
    await page.waitForFunction(
      () => {
        const status = document.querySelector("#evalJudgeCalStatus")?.textContent || "";
        return status.includes("Calibration created") && status.includes("qualified");
      },
      null,
      { timeout: 15_000 },
    );
    await page.waitForSelector("[data-testid='judge-calibration-card']", { timeout: 15_000 });
    const calText = await page.textContent("[data-testid='judge-calibration-card']");
    expect(calText).toContain("qualified");
    expect(calText).toContain("Report qualified");
    expect(calText).toContain("Data sent summary");
    expect(calText).toContain("finalOutput");
    expect(calText).toContain("redactions=0");

    const firstCal = page.locator("[data-testid='judge-calibration-card']").first();
    await firstCal.locator(".eval-judge-review-note").fill("calibration reviewed in UI");
    await firstCal.locator("[data-testid='eval-judge-calibration-approve']").click();
    await page.waitForFunction(
      () => {
        const status = document.querySelector("#evalJudgeCalStatus")?.textContent || "";
        return status.includes("approved") && status.includes("calibration reviewed in UI");
      },
      null,
      { timeout: 15_000 },
    );
    await page.waitForFunction(
      () => {
        const notes = [...document.querySelectorAll("[data-testid='judge-calibration-card']")].map(
          (node) => node.textContent || "",
        );
        return notes.some((text) => text.includes("calibration reviewed in UI"));
      },
      null,
      { timeout: 15_000 },
    );
    const calibrations = await call(
      "GET",
      `/v1/evaluations/judge-connections/${connectionId}/calibrations`,
    );
    expect(calibrations.status).toBe(200);
    expect(calibrations.body.calibrations[0]).toMatchObject({ status: "qualified" });
    expect(calibrations.body.calibrations[0].reviewNote).toBe("calibration reviewed in UI");
    expect(calibrations.body.calibrations[0].reviewedAt).toBeTruthy();
    expect(await page.evaluate(() => document.body.innerText)).not.toContain(secret);
    expect(await page.content()).not.toContain(secret);
  }, 120_000);

  it("shows evaluation worker health, saves limits, pauses, reconciles and drains with procedure display", async () => {
    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "test-key");
    await openGovernanceTab(page);

    await page.waitForFunction(
      () => document.querySelectorAll("#evalWorkerHealth .metric").length >= 10,
      null,
      { timeout: 15_000 },
    );
    expect(await page.textContent("#evalWorkerHealth")).toContain("Queued runs");
    expect(await page.textContent("#evalWorkerHealth")).toContain("Active leases");
    expect(await page.textContent("#evalWorkerHealth")).toContain("Paused tenants");
    expect(await page.textContent("#evalWorkerPausedState")).toContain("Active");
    expect(await page.getAttribute("#evalWorkerPausedState", "data-paused")).toBe("false");
    const procedureText = await page.textContent("#evalWorkerDrainProcedureText");
    expect(procedureText).toContain("disable-and-drain");
    expect(await page.locator("#evalWorkerDrainProcedure").getAttribute("open")).toBeNull();

    await page.fill("#evalWorkerMaxConcurrentRuns", "3");
    await page.fill("#evalWorkerMaxConcurrentTrials", "5");
    await page.fill("#evalWorkerMaxCostUsdPerDay", "12.5");
    await page.fill("#evalWorkerReservedInteractiveSlots", "1");
    await page.check("#evalWorkerPaused");
    await page.click("#evalWorkerSaveLimits");
    await waitForText(page, "#evalWorkerStatus", "Worker limits saved");
    const limitsResponse = await call("GET", "/v1/evaluations/worker/limits");
    expect(limitsResponse.status).toBe(200);
    expect(limitsResponse.body.limits).toMatchObject({
      maxConcurrentRuns: 3,
      maxConcurrentTrials: 5,
      maxCostUsdPerDay: 12.5,
      reservedInteractiveSlots: 1,
      paused: true,
    });
    await page.waitForFunction(
      () =>
        document.querySelector("#evalWorkerPausedState")?.getAttribute("data-paused") === "true" &&
        (document.querySelector("#evalWorkerPausedState")?.textContent || "").includes("Paused"),
      null,
      { timeout: 15_000 },
    );
    expect(await page.textContent("#evalWorkerPausedState")).toContain("Existing runs, evidence");

    await page.click("#evalWorkerReconcile");
    await waitForText(page, "#evalWorkerStatus", "Reconciliation complete");
    await page.click("#evalWorkerDrain");
    await waitForText(page, "#evalWorkerStatus", "Tenant drain complete");
    expect(await page.textContent("#evalWorkerStatus")).toContain("paused=yes");
    expect(await page.getAttribute("#evalWorkerPausedState", "data-paused")).toBe("true");
    expect(await page.textContent("#evalWorkerDrainProcedureText")).toContain("disable-and-drain");
    const health = await call("GET", "/v1/evaluations/worker/health");
    expect(health.status).toBe(200);
    expect(health.body.health.pausedTenants).toBeGreaterThanOrEqual(1);
    expect(health.body.health.limits?.paused).toBe(true);
  }, 90_000);
});
