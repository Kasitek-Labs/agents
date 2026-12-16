import { existsSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for workflows console UI tests");

let db: Database;
let app: FastifyInstance;
let baseUrl = "";
const browsers: Browser[] = [];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { mode: "deterministic", apiKey: "", model: "deterministic" },
  workerId: "workflows-ui-worker",
  rateLimitPerMinute: 20_000,
  registrationMode: "invite",
  secretsKey: "workflows-ui-secrets-key-32chars",
};

async function launch(): Promise<Browser> {
  const executablePath =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
  if (!existsSync(executablePath)) throw new Error(`Playwright chromium is unavailable at ${executablePath}`);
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

async function openWorkflows(page: Page, tab = "author") {
  await page.click("#openWorkflows");
  await page.waitForFunction(() => {
    const view = document.querySelector("#workflowsView") as HTMLElement | null;
    return Boolean(view && !view.hidden);
  });
  if (tab !== "author") {
    await page.click(`[data-workflow-tab="${tab}"]`);
    await page.waitForSelector(`[data-workflow-panel="${tab}"]:not([hidden])`);
  }
}

function invalidDefinition() {
  return {
    schemaVersion: "1.0",
    id: "field-service-cycle",
    title: "Invalid cyclic workflow",
    entry: "select",
    inputSchema: {
      type: "object",
      required: ["caseId"],
      properties: { caseId: { type: "string" } },
    },
    steps: [
      { id: "select", kind: "wait", waitFor: "input", prompt: "Pick a slot", timeoutMs: 600_000 },
      { id: "left", kind: "tool", tool: "record_tool" },
      { id: "right", kind: "tool", tool: "record_tool" },
      { id: "done", kind: "complete", result: { done: true } },
      { id: "expired", kind: "complete", result: { expired: true } },
    ],
    edges: [
      { from: "select", to: "left", on: "success" },
      { from: "left", to: "right", on: "success" },
      { from: "right", to: "left", on: "success" },
    ],
  };
}

function validDefinition(title = "Field service UI workflow") {
  return {
    schemaVersion: "1.0",
    id: "field-service-ui",
    title,
    entry: "select",
    inputSchema: {
      type: "object",
      required: ["caseId"],
      properties: { caseId: { type: "string" } },
    },
    steps: [
      { id: "select", kind: "wait", waitFor: "input", prompt: "Pick a slot", timeoutMs: 600_000 },
      { id: "route", kind: "branch" },
      { id: "record", kind: "tool", tool: "record_tool" },
      { id: "done", kind: "complete", result: { done: true } },
      { id: "overtime", kind: "complete", result: { overtime: true } },
      { id: "expired", kind: "complete", result: { expired: true } },
    ],
    edges: [
      { from: "select", to: "route", on: "success" },
      { from: "select", to: "expired", on: "timeout" },
      { from: "route", to: "overtime", when: { field: "facts.overtime", op: "eq", value: true }, label: "overtime" },
      { from: "route", to: "record", when: { field: "facts.overtime", op: "eq", value: false }, label: "regular" },
      { from: "record", to: "done", on: "success" },
    ],
    fixtures: [
      {
        name: "regular",
        input: { caseId: "case-1" },
        facts: { overtime: false },
        outputs: { record: { slot: "2026-01-05T10:00" } },
        expect: { terminalStep: "done", path: ["select", "route", "record", "done"] },
      },
      {
        name: "overtime",
        input: { caseId: "case-2" },
        facts: { overtime: true },
        expect: { terminalStep: "overtime", path: ["select", "route", "overtime"] },
      },
    ],
  };
}

function simpleWorkflowDefinition() {
  return {
    schemaVersion: "1.0",
    id: "simple-record",
    title: "Simple record workflow",
    entry: "record",
    steps: [
      { id: "record", kind: "tool", tool: "record_tool" },
      { id: "done", kind: "complete", result: { done: true } },
    ],
    edges: [{ from: "record", to: "done", on: "success" }],
  };
}

async function createTool(name = "record_tool") {
  const created = await call("POST", "/v1/tools", {
    name,
    kind: "echo",
    inputSchema: { type: "object", properties: {} },
    config: { description: `${name} echo` },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
}

async function createPublishedWorkflow(name: string, definition: Record<string, unknown>) {
  const created = await call("POST", "/v1/workflows", { name, definition });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = created.body.workflow.id as string;
  const published = await call("POST", `/v1/workflows/${id}/publish`, { expectedRevision: 1 });
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  return { id, digest: published.body.revision.digest as string };
}

async function createActiveDeployment(name: string) {
  const agent = await call("POST", "/v1/agents", {
    name,
    config: { instructions: "Triggered workflow agent.", model: { model: "deterministic" } },
  });
  expect(agent.status, JSON.stringify(agent.body)).toBe(200);
  const activated = await call("POST", `/v1/agents/${agent.body.id}/activate`, {
    versionId: agent.body.versionId,
  });
  expect(activated.status, JSON.stringify(activated.body)).toBe(201);
  return activated.body.pointer.deploymentId as string;
}

async function runCount(): Promise<number> {
  const row = await db.one<{ count: number }>(`select count(*)::int as count from workflow_runs`);
  return Number(row?.count ?? 0);
}

async function effectCount(): Promise<number> {
  const row = await db.one<{ count: number }>(`select count(*)::int as count from tool_effects`);
  return Number(row?.count ?? 0);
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
    principalId: "service-scheduler",
    role: "user",
    grants: ["agents:read", "agents:write", "workflows:run", "jobs:write"],
    apiKey: "service-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "denied-service",
    role: "user",
    grants: ["agents:read"],
    apiKey: "denied-service-key",
  });
  app = buildApp({ db, config });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
  await createTool();
});

afterAll(async () => {
  for (const browser of browsers) await browser.close().catch(() => undefined);
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-46 workflows console authoring, simulation and triggers", () => {
  it("validates graphs with API-matching diagnostics and failing-step highlighting, simulates fixtures with zero effects, and pins published revisions", async () => {
    const invalid = invalidDefinition();
    const apiValidation = await call("POST", "/v1/workflows/validate", { definition: invalid });
    expect(apiValidation.status).toBe(200);
    const apiCodes = (apiValidation.body.validation.diagnostics as Array<{ code: string }>)
      .map((entry) => entry.code)
      .sort();
    expect(apiCodes).toEqual(expect.arrayContaining(["CYCLE", "MISSING_TIMEOUT_BRANCH"]));

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "test-key");
    await openWorkflows(page);
    await waitForText(page, "#workflowsModeInfo", "Execution mode: inline");
    expect(await page.textContent("#workflowsModeInfo")).toContain("workflow-steps");

    // New draft, enter invalid cyclic graph missing a timeout branch, validate locally via API.
    await page.click("#wfNew");
    await page.fill("#wfName", "field-service-ui");
    await page.fill("#wfDefinition", JSON.stringify(invalid, null, 2));
    await page.fill("#wfFixtures", "[]");
    await page.click("#wfValidate");
    await waitForText(page, "#wfStatus", "Invalid graph");
    const uiDiagnostics = await page.evaluate(() =>
      [...document.querySelectorAll("#wfDiagnostics .wf-diagnostic")].map((node) => ({
        code: (node as HTMLElement).dataset.code || "",
        path: (node as HTMLElement).dataset.path || "",
        stepId: (node as HTMLElement).dataset.stepId || "",
      })),
    );
    expect(uiDiagnostics.map((entry) => entry.code).sort()).toEqual(apiCodes);
    expect(uiDiagnostics).toContainEqual(expect.objectContaining({ code: "CYCLE", stepId: "left" }));
    expect(uiDiagnostics).toContainEqual(
      expect.objectContaining({ code: "MISSING_TIMEOUT_BRANCH", stepId: "select" }),
    );
    // Local edits are preserved after invalid validation.
    expect(await page.inputValue("#wfDefinition")).toContain("field-service-cycle");
    // Failing graph steps are highlighted in the read-only graph.
    const failingStepIds = await page.evaluate(() =>
      [...document.querySelectorAll("#wfGraph .wf-graph-step.step-error")].map(
        (node) => (node as HTMLElement).dataset.stepId || "",
      ),
    );
    expect(failingStepIds).toEqual(expect.arrayContaining(["left", "right", "select"]));

    // Simulate the valid definition before saving; no runs/tool effects are written.
    const valid = validDefinition();
    const apiSimulation = await call("POST", "/v1/workflows/simulate", {
      definition: valid,
      fixtures: valid.fixtures,
    });
    expect(apiSimulation.status, JSON.stringify(apiSimulation.body)).toBe(200);
    expect(apiSimulation.body.simulation.passed).toBe(true);
    const runsBefore = await runCount();
    const effectsBefore = await effectCount();
    await page.fill("#wfDefinition", JSON.stringify(valid, null, 2));
    await page.fill("#wfFixtures", JSON.stringify(valid.fixtures, null, 2));
    await page.click("#wfValidate");
    await waitForText(page, "#wfStatus", "Valid · digest");
    const order = await page.evaluate(() =>
      [...document.querySelectorAll("#wfGraph .wf-graph-step")].map(
        (node) => (node as HTMLElement).dataset.stepId || "",
      ),
    );
    expect(order).toEqual(apiSimulation.body.validation.topologicalOrder);
    expect(await page.locator("#wfDiagnostics .wf-diagnostic").count()).toBe(0);
    await page.click("#wfSimulate");
    await waitForText(page, "#wfStatus", "Simulation passed all fixtures");
    const uiSimulation = await page.textContent("#wfOutput");
    for (const fixture of apiSimulation.body.simulation.fixtures as Array<Record<string, any>>) {
      expect(uiSimulation).toContain(`${fixture.fixture}: passed · terminal ${fixture.terminalStep}`);
      expect(uiSimulation).toContain(fixture.path.join(" → "));
    }
    expect(uiSimulation).toContain("no live effects");
    expect(await runCount()).toBe(runsBefore);
    expect(await effectCount()).toBe(effectsBefore);

    // Save draft, publish revision 1, compare revision info and digest with the API.
    await page.click("#wfSave");
    await waitForText(page, "#wfStatus", "Draft saved · revision 1 (draft)");
    const workflowId = (await page.evaluate(() => state.workflows?.selectedId)) as string;
    expect(workflowId).toBeTruthy();
    await page.click("#wfPublish");
    await waitForText(page, "#wfStatus", "Published revision 1");
    const publishedApi = await call("GET", `/v1/workflows/${workflowId}`);
    expect(publishedApi.status).toBe(200);
    const publishedRevision = publishedApi.body.revisions.find((entry: any) => entry.revision === 1);
    expect(publishedRevision.status).toBe("published");
    await waitForText(page, "#wfRevisionInfo", String(publishedRevision.digest));

    // Edit into revision 2 and publish; pinned revision 1 remains viewable with its original definition.
    const revised = validDefinition("Field service UI workflow v2");
    await page.fill("#wfDefinition", JSON.stringify(revised, null, 2));
    await page.click("#wfSave");
    await waitForText(page, "#wfStatus", "Draft saved · revision 2 (draft)");
    await page.click("#wfPublish");
    await waitForText(page, "#wfStatus", "Published revision 2");
    await page.waitForFunction(
      () => document.querySelectorAll("#wfHistory [data-revision]").length === 2,
      null,
      { timeout: 10_000 },
    );
    const historyText = await page.textContent("#wfHistory");
    expect(historyText).toContain("r1 · published");
    expect(historyText).toContain("r2 · published");
    const pinned = await call("GET", `/v1/workflows/${workflowId}/revisions/1`);
    expect(pinned.status).toBe(200);
    await page.locator('#wfHistory [data-revision="1"] button').click();
    await waitForText(page, "#wfStatus", "Viewing pinned revision r1 (published)");
    expect(await page.textContent("#wfRevisionInfo")).toContain("Pinned revision r1");
    expect(await page.textContent("#wfRevisionInfo")).toContain(pinned.body.revision.digest);
    const viewed = JSON.parse(await page.inputValue("#wfDefinition"));
    expect(viewed).toEqual(pinned.body.revision.definition);
    expect(viewed.title).toBe("Field service UI workflow");
    expect(viewed.title).not.toBe("Field service UI workflow v2");

    // Deep link restores the workflows view and selected workflow.
    await page.goto(`${baseUrl}/ui?view=workflows&workflowId=${workflowId}`);
    await page.waitForFunction(
      () => {
        const view = document.querySelector("#workflowsView") as HTMLElement | null;
        const select = document.querySelector("#wfSelect") as HTMLSelectElement | null;
        return Boolean(view && !view.hidden && select?.value === state.workflows?.selectedId);
      },
      null,
      { timeout: 15_000 },
    );
    expect(await page.textContent("#wfRevisionInfo")).toContain(workflowId);
    expect(page.url()).toContain("view=workflows");
  }, 90_000);

  it("creates and activates triggers with service principal and target shown, blocks mode-incompatible and denied activations, and ticks paused schedules as skipped_paused with no run", async () => {
    const deploymentId = await createActiveDeployment("workflows-trigger-agent");
    const simple = await createPublishedWorkflow("simple-record", simpleWorkflowDefinition());
    const waitWorkflow = await createPublishedWorkflow("field-service-ui", validDefinition());

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "test-key");
    await openWorkflows(page, "triggers");
    await page.waitForFunction(
      () => {
        const select = document.querySelector("#wtWorkflow") as HTMLSelectElement | null;
        return Boolean(select && select.options.length === 2);
      },
      null,
      { timeout: 15_000 },
    );
    expect(await page.textContent("#workflowsModeInfo")).toContain("Execution mode: inline");

    // Create a schedule trigger bound to the simple workflow and active deployment.
    await page.fill("#wtName", "ui-daily");
    await page.fill("#wtDeploymentId", deploymentId);
    await page.selectOption("#wtWorkflow", simple.id);
    await page.selectOption("#wtKind", "schedule");
    await page.fill("#wtServicePrincipal", "service-scheduler");
    await page.fill(
      "#wtConfig",
      JSON.stringify({ timezone: "UTC", at: "09:00", graceMs: 60_000, missedRunBehavior: "skip" }),
    );
    await page.click("#wtCreate");
    await waitForText(page, "#wtStatus", "Trigger draft created: ui-daily (v1, draft)");
    const triggerId = (await page.evaluate(() => state.workflows?.selectedTriggerId)) as string;
    expect(triggerId).toBeTruthy();
    expect(await page.textContent("#wtDetail")).toContain(`target deployment ${deploymentId}`);
    expect(await page.textContent("#wtList")).toContain("service-scheduler");

    // Activate version 1; UI reports the same service principal and target as the API.
    await page.click("#wtActivate");
    await waitForText(page, "#wtStatus", "Activated version v1 · service principal service-scheduler");
    expect(await page.textContent("#wtStatus")).toContain(`target deployment ${deploymentId}`);
    expect(await page.textContent("#wtStatus")).toContain(`workflow ${simple.id} r1`);
    const detailAfterActivate = await call("GET", `/v1/workflow-triggers/${triggerId}`);
    expect(detailAfterActivate.status).toBe(200);
    expect(detailAfterActivate.body.trigger).toMatchObject({
      status: "active",
      currentVersion: 1,
      deploymentId,
      workflowId: simple.id,
      workflowRevision: 1,
      servicePrincipalId: "service-scheduler",
    });
    const nextRunAt = detailAfterActivate.body.trigger.nextRunAt as string;
    expect(nextRunAt).toBeTruthy();
    const detailText = await page.textContent("#wtDetail");
    expect(detailText).toContain("status active");
    expect(detailText).toContain("service principal service-scheduler");
    expect(detailText).toContain(`target deployment ${deploymentId}`);
    expect(detailText).toContain("active version v1");
    expect(detailText).toContain(`next run ${nextRunAt}`);
    expect(await page.textContent("#wtVersions")).toContain("v1 · active");

    // Mode-incompatible activation: wait workflow in inline mode is blocked before activation.
    await page.click("#wtCreate");
    await page.fill("#wtName", "ui-wait");
    await page.fill("#wtDeploymentId", deploymentId);
    await page.selectOption("#wtWorkflow", waitWorkflow.id);
    await page.selectOption("#wtKind", "schedule");
    await page.fill("#wtServicePrincipal", "service-scheduler");
    await page.fill("#wtConfig", JSON.stringify({ timezone: "UTC", at: "10:00" }));
    await page.click("#wtCreate");
    await waitForText(page, "#wtStatus", "Trigger draft created: ui-wait (v1, draft)");
    const waitTriggerId = (await page.evaluate(() => state.workflows?.selectedTriggerId)) as string;
    await page.click("#wtActivate");
    await waitForText(page, "#wtStatus", "Activation blocked: WORKFLOW_DURABILITY_REQUIRED");
    expect(await page.textContent("#wtStatus")).toContain("durable-waits");
    const waitDetail = await call("GET", `/v1/workflow-triggers/${waitTriggerId}`);
    expect(waitDetail.body.trigger.status).toBe("draft");
    expect(waitDetail.body.trigger.currentVersion).toBeNull();
    expect(await page.textContent("#wtDetail")).toBe("");

    // Denied service principal: activation is blocked with SERVICE_IDENTITY_NOT_APPROVED.
    await page.fill("#wtName", "ui-denied");
    await page.fill("#wtDeploymentId", deploymentId);
    await page.selectOption("#wtWorkflow", simple.id);
    await page.selectOption("#wtKind", "schedule");
    await page.fill("#wtServicePrincipal", "denied-service");
    await page.fill("#wtConfig", JSON.stringify({ timezone: "UTC", at: "11:00" }));
    await page.click("#wtCreate");
    await waitForText(page, "#wtStatus", "Trigger draft created: ui-denied (v1, draft)");
    const deniedTriggerId = (await page.evaluate(() => state.workflows?.selectedTriggerId)) as string;
    await page.click("#wtActivate");
    await waitForText(page, "#wtStatus", "Activation blocked: SERVICE_IDENTITY_NOT_APPROVED");
    const deniedDetail = await call("GET", `/v1/workflow-triggers/${deniedTriggerId}`);
    expect(deniedDetail.body.trigger.status).toBe("draft");
    expect(deniedDetail.body.trigger.currentVersion).toBeNull();

    // Pause the deployment; scheduler tick reports skipped_paused and creates no run.
    const paused = await call("POST", `/v1/deployments/${deploymentId}/pause`, { reason: "ui maintenance" });
    expect(paused.status, JSON.stringify(paused.body)).toBe(200);
    await page.selectOption("#wtSelect", triggerId);
    await page.click("#wtLoad");
    await waitForText(page, "#wtDetail", "status active");
    await page.fill("#wtTickNow", nextRunAt);
    await page.click("#wtTick");
    await waitForText(page, "#wtStatus", "Scheduler tick processed 1 invocation(s).");
    const tickOutput = await page.textContent("#wtTickOutput");
    expect(tickOutput).toContain("skipped_paused");
    expect(tickOutput).toContain("DEPLOYMENT_PAUSED");
    expect(tickOutput).toContain(triggerId);
    expect(await runCount()).toBe(0);
    const invocationsApi = await call("GET", `/v1/workflow-triggers/${triggerId}`);
    const skipped = invocationsApi.body.invocations.find((entry: any) => entry.status === "skipped_paused");
    expect(skipped).toBeTruthy();
    expect(skipped.runId).toBeNull();
    expect(skipped.detail.reason).toBe("DEPLOYMENT_PAUSED");
    const outboxRuns = await db.query(`select id from workflow_runs`);
    expect(outboxRuns).toHaveLength(0);
  }, 120_000);
});
