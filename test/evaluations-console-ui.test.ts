import { existsSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import type { FastifyInstance } from "fastify";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { AgentServerClient } from "../sdk/typescript/src/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for evaluations console UI tests");

let db: Database;
let app: FastifyInstance;
let baseUrl: string;
const browsers: Browser[] = [];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { mode: "deterministic", apiKey: "", model: "deterministic" },
  workerId: "evaluations-ui-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: "evaluations-ui-secrets-key-32chars",
};

type AppModelFactory = NonNullable<Parameters<typeof buildApp>[0]["modelFactory"]>;

async function launch(): Promise<Browser> {
  const executablePath =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
  if (!existsSync(executablePath)) throw new Error(`Playwright chromium is unavailable at ${executablePath}`);
  const browser = await chromium.launch({ headless: true, executablePath });
  browsers.push(browser);
  return browser;
}

async function startServer(modelFactory?: AppModelFactory) {
  if (app) await app.close();
  app = buildApp({ db, config, ...(modelFactory ? { modelFactory } : {}) });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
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
  return { status: response.status, body: payload as Record<string, any> };
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 20_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 60));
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

async function openEvaluations(page: Page) {
  await page.click("#openEvaluations");
  await page.waitForFunction(() => {
    const view = document.querySelector("#evaluationsView");
    return Boolean(view && !(view as HTMLElement).hidden);
  });
}

function suitePayload(
  id: string,
  options: {
    title?: string;
    turns?: Array<{ content: string }>;
    graders?: Array<Record<string, unknown>>;
  } = {},
) {
  return {
    schemaVersion: "1.0",
    id,
    title: options.title ?? id,
    suiteKind: "regression",
    tasks: [
      {
        id: "tone",
        title: "Tone",
        turns: options.turns ?? [{ content: "Hello" }],
        graders: options.graders ?? [{ type: "text", op: "contains", value: "deterministic:" }],
      },
    ],
  };
}

async function createPublishedSuite(
  name: string,
  payload: Record<string, unknown>,
  key = "test-key",
  headers: Record<string, string> = {},
) {
  const created = await call("POST", "/v1/evaluations/suites", { name, payload }, key, headers);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = created.body.resource.id as string;
  const published = await call(
    "POST",
    `/v1/evaluations/suites/${id}/publish`,
    { expectedRevision: 1 },
    key,
    headers,
  );
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  return id;
}

async function createAgent(
  name: string,
  key = "test-key",
  headers: Record<string, string> = {},
  configOverride: Record<string, unknown> = {},
) {
  const created = await call(
    "POST",
    "/v1/agents",
    {
      name,
      config: {
        instructions: "Coordinate field jobs.",
        model: { model: "scripted" },
        ...configOverride,
      },
    },
    key,
    headers,
  );
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return { id: created.body.id as string, versionId: created.body.versionId as string };
}

async function waitForRunTerminal(
  runId: string,
  key = "test-key",
  headers: Record<string, string> = {},
) {
  let last: Record<string, any> | null = null;
  await waitFor(
    async () => {
      const current = await call("GET", `/v1/evaluations/runs/${runId}`, undefined, key, headers);
      last = current.body?.run;
      return ["completed", "failed", "cancelled"].includes(String(last?.status));
    },
    25_000,
    `run ${runId} terminal`,
  );
  return last!;
}

async function startRunAndWait(
  body: Record<string, unknown>,
  key = "test-key",
  headers: Record<string, string> = {},
) {
  const started = await call("POST", "/v1/evaluations/runs", body, key, headers);
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  const run = await waitForRunTerminal(started.body.run.id as string, key, headers);
  expect(run.status).toBe("completed");
  return run;
}

async function seedCommonIdentities() {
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
    principalId: "operator-a",
    role: "user",
    grants: ["agents:read", "agents:write", "evaluations:trace"],
    apiKey: "operator-key",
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
    grants: ["agents:read", "evaluations:baseline", "evaluations:trace"],
    apiKey: "reviewer-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "viewer-a",
    role: "user",
    grants: ["agents:read"],
    apiKey: "viewer-key",
  });
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  await seedCommonIdentities();
});

afterAll(async () => {
  for (const browser of browsers) await browser.close().catch(() => undefined);
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-67 Evaluations navigation and per-agent results", () => {
  it("distinguishes never tested, stale, incomplete, failed and passed, and filters by agent", async () => {
    await startServer();
    const agentA = await createAgent("Agent A");
    await createAgent("Agent B");

    await createPublishedSuite("Never tested suite", suitePayload("never-suite"));
    const suitePassed = await createPublishedSuite(
      "Passed suite",
      suitePayload("passed-suite", { graders: [{ type: "text", op: "contains", value: "deterministic:" }] }),
    );
    await startRunAndWait({
      suiteId: suitePassed,
      mode: "mock",
      target: { agentId: agentA.id, versionId: agentA.versionId },
      repeat: 1,
      maxConcurrent: 1,
    });
    const suiteFailed = await createPublishedSuite(
      "Failed suite",
      suitePayload("failed-suite", { graders: [{ type: "text", op: "contains", value: "never-present-token" }] }),
    );
    const failedRun = await startRunAndWait({
      suiteId: suiteFailed,
      mode: "mock",
      target: { agentId: agentA.id, versionId: agentA.versionId },
      repeat: 1,
      maxConcurrent: 1,
    });
    expect(failedRun.completedTrials).toBe(1);
    expect(failedRun.passedTrials).toBe(0);

    const suiteStale = await createPublishedSuite("Stale suite", suitePayload("stale-suite"));
    await startRunAndWait({
      suiteId: suiteStale,
      mode: "mock",
      target: { agentId: agentA.id, versionId: agentA.versionId },
      repeat: 1,
      maxConcurrent: 1,
    });
    const staleUpdated = await call("PUT", `/v1/evaluations/suites/${suiteStale}/draft`, {
      payload: suitePayload("stale-suite", { title: "Stale suite revision 2" }),
      expectedRevision: 1,
    });
    expect(staleUpdated.status).toBe(200);
    const stalePublished = await call("POST", `/v1/evaluations/suites/${suiteStale}/publish`, {
      expectedRevision: 2,
    });
    expect(stalePublished.status).toBe(200);

    const suiteIncomplete = await createPublishedSuite("Incomplete suite", suitePayload("incomplete-suite"));
    const me = await call("GET", "/v1/auth/me");
    const defaultScope = me.body.defaultScope as { projectId: string; environmentId: string };
    const incompleteRunId = "11111111-2222-4333-8444-555555555555";
    await db.query(
      `insert into evaluation_runs(
         id, tenant_id, project_id, environment_id, suite_id, suite_revision, suite_digest,
         candidate, mode, status, payload_hash, repeat_count, max_concurrent, budget, total_trials, created_by_principal_id
       ) values ($1, 'tenant-a', $2, $3, $4, 1, 'digest', $5::jsonb, 'mock', 'running', 'hash', 1, 1, '{}'::jsonb, 1, 'principal-a')`,
      [
        incompleteRunId,
        defaultScope.projectId,
        defaultScope.environmentId,
        suiteIncomplete,
        JSON.stringify({
          agentId: agentA.id,
          agentName: "Agent A",
          versionId: agentA.versionId,
          version: 1,
        }),
      ],
    );

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "test-key");
    await openEvaluations(page);
    await page.waitForFunction(
      () => document.querySelectorAll("#evalOverviewList .eval-overview-row").length >= 5,
      null,
      { timeout: 15_000 },
    );
    await page.waitForFunction(
      () => document.querySelectorAll("#evalOverviewList .eval-status").length === 5,
      null,
      { timeout: 15_000 },
    );

    const readSuiteStatuses = () =>
      page.evaluate(() => {
        const rows = [...document.querySelectorAll("#evalOverviewList .eval-overview-row")];
        return Object.fromEntries(
          rows
            .filter((row) => row.querySelector(".eval-status"))
            .map((row) => {
              const badge = row.querySelector(".eval-status") as HTMLElement;
              return [
                row.querySelector(".eval-trial-label")?.textContent?.split(" · ")[0] ?? "",
                {
                  status: badge.dataset.status,
                  title: badge.getAttribute("title"),
                  aria: badge.getAttribute("aria-label"),
                },
              ];
            }),
        );
      });

    const allStatuses = await readSuiteStatuses();
    expect(allStatuses["Never tested suite"]?.status).toBe("never_tested");
    expect(allStatuses["Passed suite"]?.status).toBe("passed");
    expect(allStatuses["Failed suite"]?.status).toBe("failed");
    expect(allStatuses["Stale suite"]?.status).toBe("stale");
    expect(allStatuses["Incomplete suite"]?.status).toBe("incomplete");
    for (const entry of Object.values(allStatuses)) {
      expect(entry.title).toBeTruthy();
      expect(entry.aria).toContain(entry.status!.replaceAll("_", " "));
    }

    // Filtering by an agent without runs shows never-tested rows and guidance.
    const agentBTab = page.locator("#evalAgentTabs button", { hasText: "Agent B" });
    await agentBTab.click();
    await page.waitForFunction(
      () => {
        const badges = [...document.querySelectorAll("#evalOverviewList .eval-status")] as HTMLElement[];
        return badges.length === 5 && badges.every((badge) => badge.dataset.status === "never_tested");
      },
      null,
      { timeout: 15_000 },
    );
    await page.waitForFunction(
      () => {
        const note = document.querySelector("#evalOverviewEmptyForAgent") as HTMLElement | null;
        return Boolean(note && !note.hidden && note.textContent?.includes("No evaluation runs for this agent"));
      },
      null,
      { timeout: 15_000 },
    );
    // Nothing from Agent A's runs appears in the filtered run list.
    const agentBListText = await page.textContent("#evalOverviewList");
    expect(agentBListText).not.toContain("failed-suite");
    expect(agentBListText).not.toContain("passed-suite");

    // Filtering back to Agent A restores statuses and run rows.
    await page.locator("#evalAgentTabs button", { hasText: "Agent A" }).click();
    await page.waitForFunction(
      () => {
        const badge = [...document.querySelectorAll("#evalOverviewList .eval-status")].find(
          (node) => node.parentElement?.textContent?.includes("Passed suite"),
        ) as HTMLElement | undefined;
        return badge?.dataset.status === "passed";
      },
      null,
      { timeout: 15_000 },
    );
    const agentAListText = await page.textContent("#evalOverviewList");
    expect(agentAListText).toContain("Passed suite");
    expect(agentAListText).toContain("Incomplete suite");
  }, 90_000);

  it("offers an empty-state mock quickstart, deep links into runs, and hides restricted deep-link names", async () => {
    await startServer();
    const agent = await createAgent("Quickstart Agent");

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "test-key");
    await openEvaluations(page);
    await page.waitForSelector("#evalEmptyState:not([hidden])");
    expect(await page.textContent("#evalEmptyState")).toContain("Start mock quickstart");

    await page.click("#evalQuickstart");
    await page.waitForFunction(
      () => document.querySelector("#evalRunStatusBadge")?.textContent?.includes("completed"),
      null,
      { timeout: 25_000 },
    );
    await page.waitForFunction(
      () => {
        const badge = [...document.querySelectorAll("#evalOverviewList .eval-status")][0] as HTMLElement | undefined;
        return badge?.dataset.status === "passed";
      },
      null,
      { timeout: 15_000 },
    );
    const overviewText = await page.textContent("#evalOverviewList");
    expect(overviewText).toContain("Starter smoke");
    expect(await page.locator("#evalRunTrials .eval-trial-row").count()).toBeGreaterThanOrEqual(1);
    const quickstartRunId = await page.evaluate(() => state.evaluations?.selectedRunId);
    expect(quickstartRunId).toBeTruthy();
    expect(page.url()).toContain("view=evaluations");
    expect(page.url()).toContain(`evalRun=${quickstartRunId}`);

    // Deep link into the exact run (fresh page load keeps the session cookie).
    await page.goto(`${baseUrl}/ui?view=evaluations&evalRun=${quickstartRunId}`);
    await page.waitForFunction(
      () => {
        const view = document.querySelector("#evaluationsView") as HTMLElement | null;
        return Boolean(view && !view.hidden);
      },
      null,
      { timeout: 15_000 },
    );
    await waitForText(page, "#evalRunSummary", String(quickstartRunId));
    await page.waitForFunction(
      () => document.querySelector("#evalRunStatusBadge")?.textContent?.includes("completed"),
      null,
      { timeout: 15_000 },
    );

    // Tenant B has a suite/agent/run with restricted names.
    await seedIdentity(db, {
      tenantId: "tenant-b",
      tenantName: "Beta",
      principalId: "principal-b",
      role: "admin",
      grants: ["*"],
      apiKey: "tenant-b-key",
    });
    const restrictedSuite = await createPublishedSuite(
      "Secret Tenant B Suite",
      suitePayload("secret-suite"),
      "tenant-b-key",
    );
    const restrictedAgent = await createAgent("Tenant B Agent", "tenant-b-key");
    const restrictedRun = await startRunAndWait(
      {
        suiteId: restrictedSuite,
        mode: "mock",
        target: { agentId: restrictedAgent.id, versionId: restrictedAgent.versionId },
        repeat: 1,
        maxConcurrent: 1,
      },
      "tenant-b-key",
    );

    await page.goto(
      `${baseUrl}/ui?view=evaluations&evalRun=${restrictedRun.id}&evalSuite=${restrictedSuite}&evalAgent=${restrictedAgent.id}`,
    );
    await page.waitForFunction(
      () => {
        const summary = document.querySelector("#evalRunSummary");
        return Boolean(summary && summary.textContent?.includes("Evaluation run not found in this workspace."));
      },
      null,
      { timeout: 15_000 },
    );
    await page.waitForFunction(
      () => state.evaluations?.selectedRunId === null,
      null,
      { timeout: 15_000 },
    );
    const bodyText = await page.evaluate(() => document.body.innerText);
    expect(bodyText).not.toContain("Secret Tenant B Suite");
    expect(bodyText).not.toContain("Tenant B Agent");
    expect(await page.locator("#evalRunSummary").textContent()).not.toContain("Secret");
    void agent;
  }, 90_000);

  it("clears cached rows and live subscriptions when the scope changes and keeps projects isolated", async () => {
    await startServer();
    const projectA = await call("POST", "/v1/projects", { name: "Project A" });
    const projectB = await call("POST", "/v1/projects", { name: "Project B" });
    const projectAId = projectA.body.project.id as string;
    const projectBId = projectB.body.project.id as string;
    const projectBEnv = await call("POST", "/v1/environments", { projectId: projectBId, name: "eval-env" });
    expect(projectBEnv.status).toBe(201);
    const projectAEnv = await call("POST", "/v1/environments", { projectId: projectAId, name: "eval-env" });
    const environmentAId = projectAEnv.body.environment.id as string;
    const headersA = { "x-project-id": projectAId, "x-environment-id": environmentAId };
    const agent = await createAgent("Scoped Agent", "test-key", headersA);
    const suite = await createPublishedSuite("Alpha-only suite", suitePayload("alpha-suite"), "test-key", headersA);
    const run = await startRunAndWait(
      {
        suiteId: suite,
        mode: "mock",
        target: { agentId: agent.id, versionId: agent.versionId },
        repeat: 1,
        maxConcurrent: 1,
      },
      "test-key",
      headersA,
    );

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui?view=evaluations&project=${projectAId}&env=${environmentAId}`);
    await signIn(page, "test-key");
    await page.waitForFunction(
      () => {
        const view = document.querySelector("#evaluationsView") as HTMLElement | null;
        return Boolean(view && !view.hidden);
      },
      null,
      { timeout: 15_000 },
    );
    await page.waitForFunction(
      () => {
        const rows = document.querySelectorAll("#evalOverviewList .eval-overview-row");
        return rows.length >= 2 && document.body.innerText.includes("Alpha-only suite");
      },
      null,
      { timeout: 15_000 },
    );
    await page.locator("#evalOverviewList .eval-overview-row", { hasText: String(run.id).slice(0, 8) }).getByRole("button", { name: "Open", exact: true }).click();
    await waitForText(page, "#evalRunSummary", String(run.id));
    expect(page.url()).toContain(`evalRun=${run.id}`);

    await page.selectOption("#projectSelect", projectBId);
    await page.waitForFunction(
      () => {
        const home = document.querySelector("#homeView") as HTMLElement | null;
        return Boolean(home && !home.hidden);
      },
      null,
      { timeout: 15_000 },
    );
    await page.waitForFunction(() => state.evaluations === null, null, { timeout: 15_000 });
    expect(await page.evaluate(() => state.scope.projectId)).toBe(projectBId);
    expect(page.url()).not.toContain(`evalRun=${run.id}`);

    await openEvaluations(page);
    await page.waitForSelector("#evalEmptyState:not([hidden])", { timeout: 15_000 });
    expect(await page.textContent("#evalOverviewList")).not.toContain("Alpha-only suite");
    expect(await page.textContent("#evalRunSummary")).toContain("No run selected");
    expect(await page.evaluate(() => state.evaluations?.streamController ?? null)).toBeNull();
    // Project A's exact run stays scoped to A and is not found from B.
    await page.evaluate((runId) => selectEvaluationRun(runId), run.id).catch(() => undefined);
    await page.waitForFunction(
      () => {
        const summary = document.querySelector("#evalRunSummary");
        return Boolean(summary && summary.textContent?.includes("Evaluation run not found in this workspace."));
      },
      null,
      { timeout: 15_000 },
    );
    const scopedText = await page.evaluate(() => document.body.innerText);
    expect(scopedText).not.toContain("Alpha-only suite");
  }, 90_000);

  it("lets a non-admin builder start a mock fixture run without changing deployments", async () => {
    await startServer();
    const agent = await createAgent("Fixture Agent");
    const suite = await createPublishedSuite("Fixture suite", suitePayload("fixture-suite"));
    const before = await call("GET", `/v1/agents/${agent.id}`);
    const activationBefore = await call("GET", `/v1/agents/${agent.id}/activation`);

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "builder-key");
    await openEvaluations(page);
    await page.waitForFunction(
      () => {
        const suiteSelect = document.querySelector("#evalStartSuite") as HTMLSelectElement | null;
        const agentSelect = document.querySelector("#evalStartAgent") as HTMLSelectElement | null;
        return Boolean(suiteSelect?.options.length === 1 && agentSelect?.options.length === 1);
      },
      null,
      { timeout: 15_000 },
    );
    await page.selectOption("#evalStartSuite", suite);
    await page.selectOption("#evalStartAgent", agent.id);
    await page.selectOption("#evalStartMode", "mock");
    await page.fill("#evalStartRepeat", "1");
    expect(await page.locator("#evalStartButton").isDisabled()).toBe(true);

    await page.click("#evalPreviewButton");
    await page.waitForSelector("#evalPreviewOutput:not([hidden])", { timeout: 15_000 });
    await waitForText(page, "#evalStartStatus", "Preview ready");
    expect(await page.locator("#evalStartButton").isEnabled()).toBe(true);

    await page.click("#evalStartButton");
    await page.waitForFunction(
      () => document.querySelector("#evalRunStatusBadge")?.textContent?.includes("completed"),
      null,
      { timeout: 25_000 },
    );
    const startedRun = await page.evaluate(() => state.evaluations?.run);
    expect(startedRun?.status).toBe("completed");
    expect(startedRun?.mode).toBe("mock");
    expect(startedRun?.sandboxDeploymentId).toBeNull();
    expect(startedRun?.failedTrials).toBe(0);

    const after = await call("GET", `/v1/agents/${agent.id}`);
    const activationAfter = await call("GET", `/v1/agents/${agent.id}/activation`);
    expect(after.body.deployments.map((d: any) => d.id)).toEqual(before.body.deployments.map((d: any) => d.id));
    expect(activationAfter.body.pointer?.deploymentId ?? null).toBe(
      activationBefore.body.pointer?.deploymentId ?? null,
    );
  }, 90_000);
});

describe("AGT-68 suite, dataset and grader editors", () => {
  it("authors a two-turn negative case with dataset, publishes the SDK digest, blocks invalid suites, preserves stale-tab edits and shows revision history", async () => {
    await startServer();
    const agent = await createAgent("Authoring Agent");

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "test-key");
    await openEvaluations(page);
    await page.click('[data-eval-tab="author"]');
    await page.waitForSelector('[data-eval-panel="author"]:not([hidden])');

    // Dataset editor with row validation.
    await page.selectOption("#evalAuthorKind", "dataset");
    await page.click("#evalAuthorNew");
    await page.fill("#evalAuthorName", "faq");
    await page.fill("#evalAuthorForm .eval-row-id", "q1");
    await page.fill("#evalAuthorForm .eval-row-content", "Where is my invoice?");
    await page.click("#evalAuthorValidate");
    await waitForText(page, "#evalAuthorStatus", "Validation passed");
    expect(await page.textContent("#evalAuthorOutput")).toContain("valid: yes");
    await page.click("#evalAuthorSave");
    await waitForText(page, "#evalAuthorStatus", "Draft created");
    await page.click("#evalAuthorPublish");
    await waitForText(page, "#evalAuthorStatus", "Published revision 1");
    const datasetPayload = JSON.parse(await page.inputValue("#evalAuthorPayload"));
    expect(datasetPayload.rows[0]).toMatchObject({ id: "q1", input: { content: "Where is my invoice?" } });

    // Grader editor: unsupported rubric type is visibly disabled.
    await page.selectOption("#evalAuthorKind", "grader");
    await page.click("#evalAuthorNew");
    await page.fill("#evalAuthorName", "tone-check");
    expect(await page.locator('#evalAuthorForm .eval-grader-type option[value="llm_rubric"]').isDisabled()).toBe(true);
    await page.selectOption("#evalAuthorForm .eval-grader-op", "contains");
    await page.fill("#evalAuthorForm .eval-grader-value", "deterministic:");
    await page.click("#evalAuthorSave");
    await waitForText(page, "#evalAuthorStatus", "Draft created");
    await page.click("#evalAuthorPublish");
    await waitForText(page, "#evalAuthorStatus", "Published revision 1");

    // Suite editor: form edits sync with YAML, add dataset and two-turn negative case.
    await page.selectOption("#evalAuthorKind", "suite");
    await page.click("#evalAuthorNew");
    await page.fill("#evalAuthorName", "ui-suite");
    await page.fill("#evalAuthorSuiteTitle", "UI authored suite");
    const task1 = page.locator("#evalAuthorTaskList > *").nth(0);
    await task1.locator(".eval-task-dataset").selectOption("faq");
    await task1.locator(".eval-task-graders").fill('[{"type":"text","op":"contains","value":"deterministic:"}]');
    await page.click("#evalAuthorAddNegative");
    const task2 = page.locator("#evalAuthorTaskList > *").nth(1);
    expect(await task2.locator(".eval-task-turn-input, .eval-task-turns").first().inputValue()).toContain("First turn\nSecond turn");
    expect(await task2.locator(".eval-task-graders").inputValue()).toContain("not_contains");
    expect(await task2.locator(".eval-task-id").inputValue()).toBeTruthy();
    await task2.locator(".eval-task-turns").fill("Hello again\nSecond turn");

    const syncedPayload = JSON.parse(await page.inputValue("#evalAuthorPayload"));
    expect(syncedPayload.tasks).toHaveLength(2);
    expect(syncedPayload.tasks[0].datasetRef).toEqual({ name: "faq" });
    expect(syncedPayload.tasks[1].turns).toEqual([{ content: "Hello again" }, { content: "Second turn" }]);
    await page.click("#evalAuthorValidate");
    await waitForText(page, "#evalAuthorStatus", "Validation passed");
    await page.click("#evalAuthorSave");
    await waitForText(page, "#evalAuthorStatus", "Draft created");
    await page.click("#evalAuthorPublish");
    await waitForText(page, "#evalAuthorStatus", "Published revision 1");
    const publishOutput = await page.textContent("#evalAuthorOutput");
    const digestMatch = publishOutput?.match(/digest ([a-f0-9]{64})/);
    expect(digestMatch).toBeTruthy();
    const uiDigest = digestMatch![1]!;
    const suiteId = (await page.evaluate(() => state.evaluations?.author?.resourceId)) as string;

    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const sdkSuite = await client.getEvaluationSuite(suiteId);
    const sdkLatest = sdkSuite.revisions[sdkSuite.revisions.length - 1]!;
    expect(sdkLatest.digest).toBe(uiDigest);

    // YAML editing syncs into the form.
    const editable = JSON.parse(await page.inputValue("#evalAuthorPayload"));
    editable.title = "Title from YAML";
    await page.fill("#evalAuthorPayload", JSON.stringify(editable, null, 2));
    await page.click("#evalAuthorSync");
    await waitForText(page, "#evalAuthorStatus", "YAML synced into the form");
    expect(await page.inputValue("#evalAuthorSuiteTitle")).toBe("Title from YAML");

    // Missing refs and an unqualified required rubric block publication.
    const broken = JSON.parse(await page.inputValue("#evalAuthorPayload"));
    broken.tasks[0].datasetRef = { name: "missing-dataset" };
    broken.tasks[0].graderRefs = [{ id: "missing-grader", required: true }];
    broken.tasks[0].graders.push({ type: "llm_rubric", required: true, prompt: "grade it" });
    await page.fill("#evalAuthorPayload", JSON.stringify(broken, null, 2));
    await page.click("#evalAuthorSync");
    await waitForText(page, "#evalAuthorStatus", "YAML synced into the form");
    await page.click("#evalAuthorSave");
    await waitForText(page, "#evalAuthorStatus", "Draft saved (revision 2");
    await page.click("#evalAuthorPublish");
    await waitForText(page, "#evalAuthorStatus", "suite references or graders must be resolved before publishing");
    const blockedOutput = await page.textContent("#evalAuthorOutput");
    expect(blockedOutput).toContain("DANGLING_DATASET_REF");
    expect(blockedOutput).toContain("DANGLING_GRADER_REF");
    expect(blockedOutput).toContain("UNQUALIFIED_GRADER");

    const suiteRevisions = await call("GET", `/v1/evaluations/suites/${suiteId}`);
    const revisions = suiteRevisions.body.revisions as Array<Record<string, any>>;
    expect(revisions.find((entry) => entry.revision === 1)?.status).toBe("published");
    expect(revisions.find((entry) => entry.revision === 2)?.status).toBe("draft");

    // The old published revision still runs.
    const oldRevisionRun = await startRunAndWait({
      suiteId,
      revision: 1,
      mode: "mock",
      target: { agentId: agent.id, versionId: agent.versionId },
      repeat: 1,
      maxConcurrent: 1,
    });
    expect(oldRevisionRun.status).toBe("completed");
    expect(oldRevisionRun.totalTrials).toBe(2);
    expect(oldRevisionRun.failedTrials).toBe(0);

    // Revision history lets the builder view the older published payload.
    await page.selectOption("#evalAuthorKind", "suite");
    await page.selectOption("#evalAuthorSelect", suiteId);
    await page.click("#evalAuthorLoad");
    await waitForText(page, "#evalAuthorStatus", "latest revision 2 (draft)");
    expect(await page.locator("#evalAuthorHistory .eval-revision-row").count()).toBe(2);
    await page
      .locator("#evalAuthorHistory .eval-revision-row", { hasText: "r1 · published" })
      .getByRole("button", { name: "View" })
      .click();
    await waitForText(page, "#evalAuthorStatus", "Viewing revision 1 (published)");
    expect(await page.textContent("#evalAuthorMeta")).toContain("viewing r1");
    const r1Payload = await page.inputValue("#evalAuthorPayload");
    expect(r1Payload).not.toContain("missing-dataset");
    expect(r1Payload).toContain('"faq"');

    // Stale tab: concurrent draft edit wins; the UI keeps local edits for review.
    await page.selectOption("#evalAuthorKind", "dataset");
    const datasetId = await page.evaluate(() => {
      const select = document.querySelector("#evalAuthorSelect") as HTMLSelectElement;
      return [...select.options].find((option) => option.textContent?.startsWith("faq "))?.value;
    });
    expect(datasetId).toBeTruthy();
    await page.selectOption("#evalAuthorSelect", datasetId!);
    await page.click("#evalAuthorLoad");
    await waitForText(page, "#evalAuthorStatus", "latest revision 1 (published)");
    const concurrent = await call("PUT", `/v1/evaluations/datasets/${datasetId}/draft`, {
      payload: {
        format: "jsonl",
        rows: [{ id: "q2", input: { content: "Concurrent edit" } }],
      },
      expectedRevision: 1,
    });
    expect(concurrent.status).toBe(200);
    const localEdit = JSON.parse(await page.inputValue("#evalAuthorPayload"));
    localEdit.rows[0].input.content = "UI unsaved edit";
    await page.fill("#evalAuthorPayload", JSON.stringify(localEdit, null, 2));
    await page.click("#evalAuthorSave");
    await waitForText(page, "#evalAuthorStatus", "Draft changed in another tab. Your edits are kept");
    expect(await page.inputValue("#evalAuthorPayload")).toContain("UI unsaved edit");
    const latestDataset = await call("GET", `/v1/evaluations/datasets/${datasetId}`);
    const latestDatasetRevision = latestDataset.body.revisions[latestDataset.body.revisions.length - 1];
    expect(latestDatasetRevision.revision).toBe(2);
    expect(JSON.stringify(latestDatasetRevision.payload)).toContain("Concurrent edit");
  }, 120_000);
});

describe("AGT-69 run setup, monitoring and trial inspection", () => {
  it("previews with cost and mode warnings, enforces fresh preview/expiry, and gates trial diagnostics", async () => {
    await startServer();
    const agent = await createAgent("Failing Agent");
    const suite = await createPublishedSuite(
      "Failing UI suite",
      suitePayload("failing-ui-suite", { graders: [{ type: "text", op: "contains", value: "never-here" }] }),
    );

    // Server-side expired preview is rejected before any run is created.
    const previewResponse = await call(
      "POST",
      "/v1/evaluations/preview",
      { suiteId: suite, mode: "mock", target: { agentId: agent.id, versionId: agent.versionId }, repeat: 1, maxConcurrent: 1 },
      "operator-key",
    );
    expect(previewResponse.status).toBe(200);
    const expiredAdmission = await call(
      "POST",
      "/v1/evaluations/runs",
      {
        suiteId: suite,
        revision: previewResponse.body.preview.suite.revision,
        mode: "mock",
        target: { agentId: agent.id, versionId: agent.versionId },
        repeat: 1,
        maxConcurrent: 1,
        previewDigest: previewResponse.body.preview.previewDigest,
        previewExpiresAt: "2000-01-01T00:00:00.000Z",
        idempotencyKey: "expired-preview-admission",
      },
      "operator-key",
    );
    expect(expiredAdmission.status).toBe(409);
    expect(expiredAdmission.body.error.code).toBe("PREVIEW_EXPIRED");
    const runsAfterExpiry = await call("GET", "/v1/evaluations/runs", undefined, "operator-key");
    expect(runsAfterExpiry.body.runs).toHaveLength(0);

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "operator-key");
    await openEvaluations(page);
    await page.waitForFunction(
      () => {
        const suiteSelect = document.querySelector("#evalStartSuite") as HTMLSelectElement | null;
        return Boolean(suiteSelect?.options.length === 1);
      },
      null,
      { timeout: 15_000 },
    );
    await page.selectOption("#evalStartSuite", suite);
    await page.selectOption("#evalStartAgent", agent.id);
    await page.selectOption("#evalStartMode", "mock");
    await page.fill("#evalStartRepeat", "1");
    await page.click("#evalPreviewButton");
    await page.waitForSelector("#evalPreviewOutput:not([hidden])", { timeout: 15_000 });
    await waitForText(page, "#evalStartStatus", "Preview ready");
    const mockPreview = await page.textContent("#evalPreviewOutput");
    expect(mockPreview).toContain("mode: mock");
    expect(mockPreview).toContain("budget:");
    expect(mockPreview).toContain("expires:");
    expect(await page.locator("#evalStartButton").isEnabled()).toBe(true);

    // Changing inputs invalidates the preview until it is reviewed again.
    await page.fill("#evalStartRepeat", "2");
    await waitForText(page, "#evalStartStatus", "Inputs changed");
    expect(await page.locator("#evalStartButton").isDisabled()).toBe(true);

    // Sandbox preview surfaces an uncovered-pricing warning without blocking.
    await page.selectOption("#evalStartMode", "sandbox");
    await page.click("#evalPreviewButton");
    await page.waitForFunction(
      () => {
        const output = document.querySelector("#evalPreviewOutput") as HTMLElement | null;
        return Boolean(output && !output.hidden && output.textContent?.includes("mode: sandbox"));
      },
      null,
      { timeout: 15_000 },
    );
    const sandboxPreview = await page.textContent("#evalPreviewOutput");
    expect(sandboxPreview).toContain("warning /budget [PRICING_UNCOVERED]");
    expect(sandboxPreview).toContain("pricing not covered");
    expect(await page.locator("#evalStartButton").isEnabled()).toBe(true);

    // Back to mock repeat 1; expire the preview client-side, then re-preview.
    await page.selectOption("#evalStartMode", "mock");
    await page.fill("#evalStartRepeat", "1");
    await page.click("#evalPreviewButton");
    await waitForText(page, "#evalStartStatus", "Preview ready");
    await page.evaluate(() => {
      state.evaluations.preview.expiresAt = new Date(Date.now() - 5_000).toISOString();
    });
    await page.click("#evalStartButton");
    await waitForText(page, "#evalStartStatus", "Preview expired");
    expect(await page.locator("#evalStartButton").isDisabled()).toBe(true);

    await page.click("#evalPreviewButton");
    await waitForText(page, "#evalStartStatus", "Preview ready");
    await page.click("#evalStartButton");
    await page.waitForFunction(
      () => document.querySelector("#evalRunStatusBadge")?.textContent?.includes("completed"),
      null,
      { timeout: 25_000 },
    );
    const runId = (await page.evaluate(() => state.evaluations?.run?.id)) as string;
    expect(runId).toBeTruthy();
    const statsText = await page.textContent("#evalRunSummaryStats");
    expect(statsText).toContain("Spend");
    expect(statsText).toContain("Cleanup incomplete");
    expect(statsText).toContain("Failed");
    expect(await page.locator("#evalRunTrials .eval-trial-row").count()).toBe(1);
    await waitForText(page, "#evalTraceGate", "Full trial diagnostics are visible");

    await page.locator("#evalRunTrials .eval-trial-row button").first().click();
    await page.waitForSelector("#evalTrialDetail:not([hidden])", { timeout: 15_000 });
    await page.waitForFunction(
      () => {
        const detail = document.querySelector("#evalTrialDetail");
        return Boolean(detail && detail.textContent?.includes("text contains failed"));
      },
      null,
      { timeout: 15_000 },
    );
    const detailText = await page.textContent("#evalTrialDetail");
    expect(detailText).toContain("expected:");
    expect(detailText).toContain("observed:");
    expect(detailText).toContain("deterministic:Hello");
    expect(detailText).toContain('["never-here"]');
    // Totals shown by the console agree with the SDK run record.
    const sdkClient = new AgentServerClient({ baseUrl, apiKey: "operator-key" });
    const sdkRun = (await sdkClient.getEvaluationRun(runId)).run;
    expect(sdkRun.status).toBe("completed");
    expect(sdkRun.totalTrials).toBe(1);
    expect(sdkRun.completedTrials).toBe(1);
    expect(sdkRun.passedTrials).toBe(0);
    const uiStats = await page.evaluate(() =>
      Object.fromEntries(
        [...document.querySelectorAll("#evalRunSummaryStats .metric")].map((cell) => [
          cell.querySelector(".metric-label")?.textContent || "",
          cell.querySelector(".metric-value")?.textContent || "",
        ]),
      ),
    );
    expect(uiStats["Total trials"]).toBe(String(sdkRun.totalTrials));
    expect(uiStats.Passed).toBe(String(sdkRun.passedTrials ?? 0));
    expect(uiStats.Failed).toBe("1");

    // A viewer without evaluations:trace sees only safe results.
    const viewerPage = await browser.newPage();
    await viewerPage.goto(`${baseUrl}/ui?view=evaluations&evalRun=${runId}`);
    await signIn(viewerPage, "viewer-key");
    await viewerPage.waitForFunction(
      () => {
        const view = document.querySelector("#evaluationsView") as HTMLElement | null;
        return Boolean(view && !view.hidden);
      },
      null,
      { timeout: 15_000 },
    );
    await waitForText(viewerPage, "#evalRunSummary", runId);
    await waitForText(viewerPage, "#evalTraceGate", "evaluations:trace");
    await viewerPage.waitForFunction(
      () => state.evaluations?.traceVisible === false,
      null,
      { timeout: 15_000 },
    );
    await viewerPage.locator("#evalRunTrials .eval-trial-row button").first().click();
    await viewerPage.waitForSelector("#evalTrialDetail:not([hidden])", { timeout: 15_000 });
    await waitForText(viewerPage, "#evalTrialDetail", "Details hidden for this viewer.");
    const viewerDetail = await viewerPage.textContent("#evalTrialDetail");
    expect(viewerDetail).not.toContain("expected:");
    expect(viewerDetail).not.toContain("observed:");
    expect(viewerDetail).not.toContain("deterministic:Hello");
    const viewerBody = await viewerPage.evaluate(() => document.body.innerText);
    expect(viewerBody).not.toContain("deterministic:Hello");
  }, 120_000);

  it("streams live progress, cancels without overwriting evidence, and repeats with linked evidence", async () => {
    const scripted = createScriptedModelAdapter(
      Array.from({ length: 14 }, () => ({ content: "sorry, resolved", delayMs: 900 })),
    );
    await startServer(async () => scripted);
    const agent = await createAgent("Slow Agent");
    const suite = await createPublishedSuite(
      "Slow UI suite",
      suitePayload("slow-ui-suite", { graders: [{ type: "text", op: "contains", value: "sorry" }] }),
    );

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "operator-key");
    await openEvaluations(page);
    await page.waitForFunction(
      () => {
        const suiteSelect = document.querySelector("#evalStartSuite") as HTMLSelectElement | null;
        return Boolean(suiteSelect?.options.length === 1);
      },
      null,
      { timeout: 15_000 },
    );
    await page.selectOption("#evalStartSuite", suite);
    await page.selectOption("#evalStartAgent", agent.id);
    await page.selectOption("#evalStartMode", "sandbox");
    await page.fill("#evalStartRepeat", "2");
    await page.click("#evalPreviewButton");
    await waitForText(page, "#evalStartStatus", "Preview ready");
    await page.evaluate(() => {
      const history: string[] = [];
      (window as unknown as { __evalProgressHistory: string[] }).__evalProgressHistory = history;
      const node = document.querySelector("#evalRunProgress")!;
      new MutationObserver(() => {
        const text = node.textContent || "";
        if (text && !history.includes(text)) history.push(text);
      }).observe(node, { childList: true, subtree: true, characterData: true });
    });
    await page.click("#evalStartButton");
    await page.waitForFunction(
      () => document.querySelector("#evalRunStatusBadge")?.textContent?.includes("completed"),
      null,
      { timeout: 30_000 },
    );
    const progressHistory = await page.evaluate(
      () => (window as unknown as { __evalProgressHistory: string[] }).__evalProgressHistory,
    );
    expect(progressHistory.some((entry) => entry.includes("1/2 trials done"))).toBe(true);
    expect(progressHistory[progressHistory.length - 1]).toContain("2/2 trials done");
    expect(await page.locator("#evalRunTrials .eval-trial-row").count()).toBe(2);
    expect(await page.textContent("#evalRunSummaryStats")).toContain("Spend");

    // Start another slow run, cancel while the first trial is in flight.
    await page.click("#evalPreviewButton");
    await waitForText(page, "#evalStartStatus", "Preview ready");
    await page.click("#evalStartButton");
    await page.waitForSelector("#evalRunCancel:not([hidden])", { timeout: 15_000 });
    await page.waitForFunction(
      () => document.querySelectorAll("#evalRunTrials .eval-trial-row").length >= 1,
      null,
      { timeout: 15_000 },
    );
    const cancelledRunId = (await page.evaluate(() => state.evaluations?.run?.id)) as string;
    await page.click("#evalRunCancel");
    await page.waitForFunction(
      () => document.querySelector("#evalRunStatusBadge")?.textContent?.includes("cancelled"),
      null,
      { timeout: 20_000 },
    );
    await page.waitForSelector("#evalRunRepeat:not([hidden])", { timeout: 15_000 });
    expect(await page.locator("#evalRunCancel").isVisible()).toBe(false);
    const cancelledEvidence = await call("GET", `/v1/evaluations/runs/${cancelledRunId}/evidence`, undefined, "operator-key");
    expect(cancelledEvidence.body.evidence.status).toBe("cancelled");
    const cancelledTrialsBefore = await call(
      "GET",
      `/v1/evaluations/runs/${cancelledRunId}/trials`,
      undefined,
      "operator-key",
    );

    await page.click("#evalRunRepeat");
    await page.waitForFunction(
      (oldId) =>
        Boolean(
          state.evaluations?.run &&
            state.evaluations.run.id !== oldId &&
            document.querySelector("#evalRunStatusBadge")?.textContent?.includes("completed"),
        ),
      cancelledRunId,
      { timeout: 30_000 },
    );
    const repeatedRun = await page.evaluate(() => state.evaluations?.run);
    expect(repeatedRun?.id).not.toBe(cancelledRunId);
    expect(repeatedRun?.repeatOfRunId).toBe(cancelledRunId);
    await waitForText(page, "#evalRunSummary", `repeat of ${cancelledRunId.slice(0, 8)}`);
    const repeatedTrials = await call("GET", `/v1/evaluations/runs/${repeatedRun.id}/trials`, undefined, "operator-key");
    expect(repeatedTrials.body.trials.length).toBe(2);
    expect(repeatedTrials.body.trials.every((trial: any) => trial.status === "completed")).toBe(true);
    expect(repeatedTrials.body.trials.map((trial: any) => trial.id)).not.toEqual(
      cancelledTrialsBefore.body.trials.map((trial: any) => trial.id),
    );

    // The cancelled run's evidence was not overwritten by the repeat.
    const cancelledAfter = await call("GET", `/v1/evaluations/runs/${cancelledRunId}/evidence`, undefined, "operator-key");
    expect(cancelledAfter.body.evidence.status).toBe("cancelled");
    expect(cancelledAfter.body.evidence.runId).toBe(cancelledRunId);
    expect(cancelledAfter.body.evidence.totalTrials).toBe(2);
  }, 150_000);

  it("stops a trial when the tenant run quota is exhausted and surfaces the failure", async () => {
    await startServer();
    const agent = await createAgent("Quota Agent");
    const suite = await createPublishedSuite("Quota suite", {
      schemaVersion: "1.0",
      id: "quota-suite",
      title: "Quota suite",
      suiteKind: "regression",
      tasks: [
        {
          id: "tone",
          title: "Tone",
          turns: [{ content: "First turn" }, { content: "Second turn" }],
          graders: [{ type: "text", op: "contains", value: "deterministic:" }],
        },
      ],
    });
    const quota = await call("PUT", "/v1/quotas", { maxRuns: 1 });
    expect(quota.status).toBe(200);

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "operator-key");
    await openEvaluations(page);
    await page.waitForFunction(
      () => {
        const suiteSelect = document.querySelector("#evalStartSuite") as HTMLSelectElement | null;
        return Boolean(suiteSelect?.options.length === 1);
      },
      null,
      { timeout: 15_000 },
    );
    await page.selectOption("#evalStartSuite", suite);
    await page.selectOption("#evalStartAgent", agent.id);
    await page.selectOption("#evalStartMode", "mock");
    await page.fill("#evalStartRepeat", "1");
    await page.click("#evalPreviewButton");
    await waitForText(page, "#evalStartStatus", "Preview ready");
    await page.click("#evalStartButton");
    await page.waitForFunction(
      () => document.querySelector("#evalRunStatusBadge")?.textContent?.includes("failed"),
      null,
      { timeout: 25_000 },
    );
    const run = await page.evaluate(() => state.evaluations?.run);
    expect(run?.status).toBe("failed");
    expect(run?.failedTrials).toBe(1);
    const quotaStats = await page.evaluate(() =>
      Object.fromEntries(
        [...document.querySelectorAll("#evalRunSummaryStats .metric")].map((cell) => [
          cell.querySelector(".metric-label")?.textContent || "",
          cell.querySelector(".metric-value")?.textContent || "",
        ]),
      ),
    );
    expect(quotaStats.Failed).toBe("1");
    await page.locator("#evalRunTrials .eval-trial-row button").first().click();
    await page.waitForSelector("#evalTrialDetail:not([hidden])", { timeout: 15_000 });
    await waitForText(page, "#evalTrialDetail", "QUOTA_EXCEEDED: tenant quota runs exceeded (limit 1)");

    const rejectedAdmission = await call(
      "POST",
      "/v1/evaluations/runs",
      {
        suiteId: suite,
        mode: "mock",
        target: { agentId: agent.id, versionId: agent.versionId },
        repeat: 1,
        maxConcurrent: 1,
      },
      "operator-key",
    );
    expect(rejectedAdmission.status).toBe(429);
    expect(rejectedAdmission.body.error.code).toBe("QUOTA_EXCEEDED");
    expect(rejectedAdmission.body.error.resource).toBe("runs");
  }, 90_000);
});

describe("AGT-70 experiment comparison and baseline review", () => {
  it("compares matched cases, explains regressions and blockers, invalidates stale comparisons and drills into mismatches", async () => {
    const scripted = createScriptedModelAdapter([
      { content: "sorry, resolved", delayMs: 10 },
      { content: "cannot help", delayMs: 10 },
      { content: "sorry, fixed it", delayMs: 10 },
      { content: "sorry, fixed it", delayMs: 10 },
      { content: "sorry, revision two", delayMs: 10 },
      { content: "sorry, revision two", delayMs: 10 },
    ]);
    await startServer(async () => scripted);
    const agent = await createAgent("Compare Agent");
    const v2 = await call("POST", `/v1/agents/${agent.id}/versions`, {
      config: { instructions: "Coordinate field jobs v2.", model: { model: "scripted" } },
    });
    expect(v2.status).toBe(200);
    const v2VersionId = v2.body.id as string;
    const suite = await createPublishedSuite(
      "Compare suite",
      suitePayload("compare-suite", { graders: [{ type: "text", op: "contains", value: "sorry" }] }),
    );

    const baselineRun = await startRunAndWait({
      suiteId: suite,
      mode: "sandbox",
      target: { agentId: agent.id, versionId: agent.versionId },
      repeat: 1,
      maxConcurrent: 1,
    });
    const candidateRun = await startRunAndWait({
      suiteId: suite,
      mode: "sandbox",
      target: { agentId: agent.id, versionId: v2VersionId },
      repeat: 1,
      maxConcurrent: 1,
    });
    const missingArmRun = await startRunAndWait({
      suiteId: suite,
      mode: "sandbox",
      target: { agentId: agent.id, versionId: v2VersionId },
      repeat: 2,
      maxConcurrent: 1,
    });

    // Publish a changed suite revision and run it for an uncontrolled schema change.
    const revised = await call("PUT", `/v1/evaluations/suites/${suite}/draft`, {
      payload: suitePayload("compare-suite", {
        title: "Compare suite r2",
        graders: [{ type: "text", op: "contains", value: "sorry" }],
      }),
      expectedRevision: 1,
    });
    expect(revised.status).toBe(200);
    expect((await call("POST", `/v1/evaluations/suites/${suite}/publish`, { expectedRevision: 2 })).status).toBe(200);
    const changedSuiteRun = await startRunAndWait({
      suiteId: suite,
      revision: 2,
      mode: "sandbox",
      target: { agentId: agent.id, versionId: agent.versionId },
      repeat: 1,
      maxConcurrent: 1,
    });

    // The underlying SDK report agrees with the labels the console will show.
    const client = new AgentServerClient({ baseUrl, apiKey: "reviewer-key" });
    const sdkComparison = await client.compareEvaluationRuns({
      baselineRunId: baselineRun.id,
      candidateRunId: candidateRun.id,
      variable: "prompt",
    });
    expect(sdkComparison.comparison.comparable).toBe(true);
    expect(sdkComparison.comparison.releaseReady).toBe(false);
    expect(sdkComparison.comparison.regressions.map((entry) => entry.taskId)).toEqual(["tone"]);
    expect(sdkComparison.comparison.totals.baselineCoverage).toBe(1);
    expect(sdkComparison.comparison.totals.candidateCoverage).toBe(1);

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "reviewer-key");
    await openEvaluations(page);
    await page.click('[data-eval-tab="compare"]');
    await page.waitForSelector('[data-eval-panel="compare"]:not([hidden])');
    await page.waitForFunction(
      () => {
        const baseline = document.querySelector("#evalCompareBaseline") as HTMLSelectElement | null;
        const candidate = document.querySelector("#evalCompareCandidate") as HTMLSelectElement | null;
        return Boolean(baseline && baseline.options.length >= 4 && candidate && candidate.options.length >= 4);
      },
      null,
      { timeout: 15_000 },
    );

    await page.selectOption("#evalCompareBaseline", baselineRun.id);
    await page.selectOption("#evalCompareCandidate", candidateRun.id);
    await page.selectOption("#evalCompareVariable", "prompt");
    await page.click("#evalCompareButton");
    await waitForText(page, "#evalCompareStatus", "Comparison complete");
    const metrics = await page.evaluate(() =>
      Object.fromEntries(
        [...document.querySelectorAll("#evalCompareSummary .metric")].map((cell) => [
          cell.querySelector(".metric-label")?.textContent || "",
          cell.querySelector(".metric-value")?.textContent || "",
        ]),
      ),
    );
    expect(metrics.Comparable).toBe("yes");
    expect(metrics["Release ready"]).toBe("no");
    const badgesText = await page.textContent("#evalCompareBadges");
    expect(badgesText).toContain("REGRESSION: task tone passed 1/1 in baseline vs 0/1 in candidate.");
    const tableText = await page.textContent("#evalCompareTable");
    expect(tableText).toContain("tone");
    expect(tableText).toContain("1/1");
    expect(tableText).toContain("0/1");
    expect(tableText).toContain("regression");
    const configText = await page.textContent("#evalCompareConfig");
    expect(configText).toContain("intended variable: prompt");
    expect(configText).toContain("target changed: true");
    expect(configText).toContain("coverage (graded/all trials): 100% → 100%");
    expect(configText).toContain("avg duration:");

    // Drill from the aggregate delta to the mismatched observations.
    await page.locator("#evalCompareTable").getByRole("button", { name: "Inspect mismatch" }).click();
    await page.waitForSelector("#evalCompareMismatch:not([hidden])", { timeout: 15_000 });
    await waitForText(page, "#evalCompareMismatch", "Mismatch · task tone");
    const mismatchText = await page.textContent("#evalCompareMismatch");
    expect(mismatchText).toContain("text contains failed");
    expect(mismatchText).toContain("expected:");
    expect(mismatchText).toContain("observed:");
    expect(mismatchText).toContain("cannot help");

    // Changing the selection clears the stale comparison result.
    await page.selectOption("#evalCompareCandidate", missingArmRun.id);
    await waitForText(page, "#evalCompareStatus", "Selection changed");
    expect((await page.textContent("#evalCompareSummary"))?.trim()).toBe("");
    expect(await page.locator("#evalCompareMismatch").isHidden()).toBe(true);

    // Missing arm cannot appear release-ready.
    await page.click("#evalCompareButton");
    await waitForText(page, "#evalCompareStatus", "Comparison complete");
    const missingMetrics = await page.evaluate(() =>
      Object.fromEntries(
        [...document.querySelectorAll("#evalCompareSummary .metric")].map((cell) => [
          cell.querySelector(".metric-label")?.textContent || "",
          cell.querySelector(".metric-value")?.textContent || "",
        ]),
      ),
    );
    expect(missingMetrics.Comparable).toBe("no");
    expect(missingMetrics["Release ready"]).toBe("no");
    expect(await page.textContent("#evalCompareBadges")).toContain("MISSING_CASES");

    // Changed suite revision is labeled incomparable.
    await page.selectOption("#evalCompareCandidate", changedSuiteRun.id);
    await page.click("#evalCompareButton");
    await waitForText(page, "#evalCompareStatus", "Comparison complete");
    const changedBadges = await page.textContent("#evalCompareBadges");
    expect(changedBadges).toContain("INCOMPARABLE_SUITE");
    expect(await page.textContent("#evalCompareConfig")).toContain("suite changed: true");
    const changedMetrics = await page.evaluate(() =>
      Object.fromEntries(
        [...document.querySelectorAll("#evalCompareSummary .metric")].map((cell) => [
          cell.querySelector(".metric-label")?.textContent || "",
          cell.querySelector(".metric-value")?.textContent || "",
        ]),
      ),
    );
    expect(changedMetrics.Comparable).toBe("no");
    expect(changedMetrics["Release ready"]).toBe("no");
  }, 150_000);

  it("gives baseline promotion its own reviewer confirmation, preserves history and never changes deployments", async () => {
    const scripted = createScriptedModelAdapter([
      { content: "sorry, baseline", delayMs: 10 },
      { content: "sorry, second", delayMs: 10 },
    ]);
    await startServer(async () => scripted);
    const agent = await createAgent("Baseline Agent");
    const suite = await createPublishedSuite(
      "Baseline suite",
      suitePayload("baseline-suite", { graders: [{ type: "text", op: "contains", value: "sorry" }] }),
    );
    const firstRun = await startRunAndWait({
      suiteId: suite,
      mode: "sandbox",
      target: { agentId: agent.id, versionId: agent.versionId },
      repeat: 1,
      maxConcurrent: 1,
    });
    const secondRun = await startRunAndWait({
      suiteId: suite,
      mode: "sandbox",
      target: { agentId: agent.id, versionId: agent.versionId },
      repeat: 1,
      maxConcurrent: 1,
    });
    const deploymentsBefore = await call("GET", `/v1/agents/${agent.id}`);
    const activationBefore = await call("GET", `/v1/agents/${agent.id}/activation`);

    const browser = await launch();
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "reviewer-key");
    await openEvaluations(page);
    await page.click('[data-eval-tab="compare"]');
    await page.waitForFunction(
      () => {
        const suiteSelect = document.querySelector("#evalBaselineSuite") as HTMLSelectElement | null;
        const runSelect = document.querySelector("#evalBaselineRun") as HTMLSelectElement | null;
        return Boolean(suiteSelect?.options.length === 1 && runSelect && runSelect.options.length === 2);
      },
      null,
      { timeout: 15_000 },
    );
    const runOptions = await page.evaluate(() =>
      [...document.querySelectorAll("#evalBaselineRun option")].map((option) => option.textContent || ""),
    );
    for (const option of runOptions) {
      expect(option).toMatch(/v1/);
      expect(option).toMatch(/\d{4}-\d{2}-\d{2}/);
    }
    const promoteButton = page.locator("#evalBaselinePromote");
    expect(await promoteButton.isEnabled()).toBe(true);
    expect(await promoteButton.textContent()).toBe("Promote baseline");

    await page.selectOption("#evalBaselineRun", firstRun.id);
    await page.fill("#evalBaselineLabel", "baseline-r1");
    page.once("dialog", (dialog) => void dialog.accept());
    await promoteButton.click();
    await waitForText(page, "#evalBaselineStatus", "Baseline promoted: revision 1");
    await waitForText(page, "#evalBaselineInfo", "Active baseline r1");
    expect(await page.textContent("#evalBaselineInfo")).toContain("baseline-r1");
    let historyText = await page.textContent("#evalBaselineHistory");
    expect(historyText).toContain("r1 · active");
    expect(historyText).toContain("baseline-r1");

    // Concurrent/stale promotion via SDK is rejected after revision moved.
    await page.selectOption("#evalBaselineRun", secondRun.id);
    await page.fill("#evalBaselineLabel", "baseline-r2");
    page.once("dialog", (dialog) => void dialog.accept());
    await promoteButton.click();
    await waitForText(page, "#evalBaselineStatus", "Baseline promoted: revision 2");
    await waitForText(page, "#evalBaselineInfo", "Active baseline r2");
    expect(await page.textContent("#evalBaselineInfo")).toContain("baseline-r2");
    historyText = await page.textContent("#evalBaselineHistory");
    expect(historyText).toContain("r2 · active");
    expect(historyText).toContain("r1 · superseded");
    expect(historyText).toContain("baseline-r1");
    expect(historyText).toContain("baseline-r2");

    const deploymentsAfter = await call("GET", `/v1/agents/${agent.id}`);
    const activationAfter = await call("GET", `/v1/agents/${agent.id}/activation`);
    expect(deploymentsAfter.body.deployments.map((d: any) => d.id)).toEqual(
      deploymentsBefore.body.deployments.map((d: any) => d.id),
    );
    expect(activationAfter.body.pointer?.deploymentId ?? null).toBe(
      activationBefore.body.pointer?.deploymentId ?? null,
    );
    // Stale expectedRevision cannot overwrite the newer decision.
    const stalePromotion = await call(
      "POST",
      "/v1/evaluations/baselines",
      { suiteId: suite, runId: firstRun.id, expectedRevision: 1, label: "stale" },
      "reviewer-key",
    );
    expect(stalePromotion.status).toBe(409);
    expect(stalePromotion.body.error.code).toBe("REVISION_CONFLICT");

    // A builder without the reviewer grant sees a disabled promotion control.
    const builderPage = await browser.newPage();
    await builderPage.goto(`${baseUrl}/ui`);
    await signIn(builderPage, "builder-key");
    await openEvaluations(builderPage);
    await builderPage.click('[data-eval-tab="compare"]');
    await builderPage.waitForFunction(
      () => {
        const suiteSelect = document.querySelector("#evalBaselineSuite") as HTMLSelectElement | null;
        const button = document.querySelector("#evalBaselinePromote") as HTMLButtonElement | null;
        return Boolean(suiteSelect?.options.length === 1 && button);
      },
      null,
      { timeout: 15_000 },
    );
    await builderPage.waitForFunction(
      () => (document.querySelector("#evalBaselinePromote") as HTMLButtonElement | null)?.disabled === true,
      null,
      { timeout: 15_000 },
    );
    expect(await builderPage.textContent("#evalBaselinePromote")).toContain("reviewer only");
    expect(await builderPage.getAttribute("#evalBaselinePromote", "title")).toContain("evaluations:baseline");
    const builderDenied = await call(
      "POST",
      "/v1/evaluations/baselines",
      { suiteId: suite, runId: firstRun.id, expectedRevision: 2, label: "builder-attempt" },
      "builder-key",
    );
    expect(builderDenied.status).toBe(403);
  }, 150_000);
});
