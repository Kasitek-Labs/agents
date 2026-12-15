import { existsSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for scoped shell UI tests");

let db: Database;
const browsers: Browser[] = [];

function baseConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { mode: "deterministic", apiKey: "", model: "deterministic" },
    workerId: "scoped-shell-ui",
    rateLimitPerMinute: 10_000,
    registrationMode: "invite",
    ui: {
      enabled: true,
      sessionSecret: "scoped-shell-ui-session-secret-32chars",
      sessionTtlSeconds: 28_800,
      secureCookies: false,
    },
    ...overrides,
  };
}

async function startApp(overrides: Partial<ServerConfig> = {}) {
  const config = baseConfig(overrides);
  const app: FastifyInstance = buildApp({
    db,
    config,
    modelFactory: createDeterministicModelFactory(),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  return { app, config, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function api(
  app: FastifyInstance,
  method: string,
  url: string,
  payload?: unknown,
  options: { key?: string; headers?: Record<string, string> } = {},
) {
  const response = await app.inject({
    method: method as never,
    url,
    headers: {
      authorization: `Bearer ${options.key ?? "test-key"}`,
      ...(options.headers ?? {}),
    },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
  return {
    status: response.statusCode,
    body: (response.headers["content-type"]?.includes("application/json")
      ? response.json()
      : response.body) as Record<string, any>,
  };
}

async function seedBase() {
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "builder-a",
    role: "user",
    apiKey: "builder-key",
  });
}

async function launch(): Promise<Browser> {
  const executablePath =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
  if (!existsSync(executablePath)) throw new Error(`Playwright chromium is unavailable at ${executablePath}`);
  const browser = await chromium.launch({ headless: true, executablePath });
  browsers.push(browser);
  return browser;
}

async function signInWithKey(page: Page, key: string) {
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

async function createAgent(
  app: FastifyInstance,
  name: string,
  options: { key?: string; projectId?: string; environmentId?: string; deploy?: boolean } = {},
) {
  const headers = {
    ...(options.projectId ? { "x-project-id": options.projectId } : {}),
    ...(options.environmentId ? { "x-environment-id": options.environmentId } : {}),
  };
  const created = await api(
    app,
    "POST",
    "/v1/agents",
    {
      name,
      config: {
        instructions: "You are a scoped shell test agent.",
        model: { model: "deterministic" },
        tools: [],
      },
    },
    { key: options.key, headers },
  );
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  if (options.deploy === false) return created.body as { id: string; versionId: string };
  const deployed = await api(
    app,
    "POST",
    `/v1/agents/${created.body.id}/deploy`,
    {},
    { key: options.key, headers },
  );
  expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
  return { ...created.body, deploymentId: deployed.body.id as string };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

afterAll(async () => {
  for (const browser of browsers) await browser.close().catch(() => undefined);
  if (db) await db.pool.end();
});

beforeEach(async () => {
  await resetDatabase(db);
});

describe("AGT-40 scoped shell and setup home", () => {
  it("lets an admin complete setup and a builder reach the authorized agent list", async () => {
    await seedBase();
    const { app, baseUrl } = await startApp();
    const browser = await launch();
    try {
      const page = await browser.newPage();
      await page.goto(baseUrl + "/ui");
      await signInWithKey(page, "test-key");
      await page.waitForSelector("#homeView:not([hidden])");
      expect(await page.isVisible("#productionLabel")).toBe(false);
      await page.waitForSelector("#homeContent:not([hidden])");
      const initialChecklist = await page.textContent("#setupChecklist");
      expect(initialChecklist).toContain("Create a first agent");
      expect(initialChecklist).toContain("To do");
      expect(await page.isVisible("#homeNoAgents")).toBe(true);

      // Keyboard path: focus the setup action and activate it with Enter.
      await page.focus("#homeCreateAgent");
      await page.keyboard.press("Enter");
      await page.waitForSelector("#agentDialog[open]");
      await page.fill("#agentName", "setup-agent");
      await page.fill("#instructions", "Be helpful.");
      await page.waitForFunction(
        () => {
          const input = document.querySelector("#model");
          return Boolean(input && !input.hidden);
        },
        null,
        { timeout: 10_000 },
      );
      await page.fill("#model", "deterministic");
      await page.click("#createAgent");
      await page.waitForFunction(
        () => !document.querySelector("#agentDialog")?.hasAttribute("open"),
        null,
        { timeout: 15_000 },
      );
      await page.waitForSelector("#message", { state: "visible", timeout: 15_000 });
      await page.click("#openHome");
      await page.waitForSelector("#homeView:not([hidden])");
      await page.waitForFunction(
        () => document.querySelectorAll("#setupChecklist .setup-item.done").length === 5,
        null,
        { timeout: 15_000 },
      );
      expect(await page.textContent("#setupChecklist")).toContain("Done");
      expect(await page.textContent("#homeAgentList")).toContain("setup-agent");
      expect(await page.textContent("#agentsList")).toContain("setup-agent");

      // Builder reaches the authorized agent list in the same scope.
      const builderContext: BrowserContext = await browser.newContext();
      const builderPage = await builderContext.newPage();
      await builderPage.goto(baseUrl + "/ui");
      await signInWithKey(builderPage, "builder-key");
      await builderPage.waitForFunction(() => document.body.dataset.scopeReady === "true", null, {
        timeout: 15_000,
      });
      await builderPage.waitForSelector(".agent-item", { timeout: 15_000 });
      expect(await builderPage.textContent("#agentsList")).toContain("setup-agent");
      await builderPage.waitForSelector("#homeContent:not([hidden])", { timeout: 15_000 });
      expect(await builderPage.textContent("#homeAgentList")).toContain("setup-agent");
      expect(await builderPage.isVisible("#homeCreateAgent")).toBe(false);
      await builderPage.click(".agent-item");
      await builderPage.waitForSelector("#agentHome:not([hidden])", { timeout: 15_000 });
      await builderContext.close();
    } finally {
      await app.close();
    }
  }, 60_000);

  it("switches environments cleanly, shows production persistently and guards unsaved edits", async () => {
    await seedBase();
    const { app, baseUrl } = await startApp({ executionMode: "queue" });
    try {
      const me = await api(app, "GET", "/v1/auth/me");
      const defaultProjectId = me.body.defaultScope.projectId as string;
      const defaultEnvId = me.body.defaultScope.environmentId as string;
      const project = await api(app, "POST", "/v1/projects", { name: "Production Project" });
      const projectBId = project.body.project.id as string;
      const env = await api(app, "POST", "/v1/environments", {
        projectId: projectBId,
        name: "production",
        isProduction: true,
      });
      const envBId = env.body.environment.id as string;
      const defaultAgent = await createAgent(app, "default-agent");
      const prodAgent = await createAgent(app, "prod-agent", {
        projectId: projectBId,
        environmentId: envBId,
      });

      const browser = await launch();
      const page = await browser.newPage();
      await page.goto(baseUrl + "/ui");
      await signInWithKey(page, "test-key");
      await page.waitForFunction(
        (envId) => state.scope?.environmentId === envId,
        defaultEnvId,
        { timeout: 15_000 },
      );
      expect(await page.isVisible("#productionLabel")).toBe(false);
      expect(await page.textContent("#agentsList")).toContain("default-agent");
      expect(await page.textContent("#agentsList")).not.toContain("prod-agent");

      // Open the editor, dirty it, then request a scope switch.
      await page.click(".agent-item");
      await page.waitForSelector("#configureAgent:not([disabled])");
      await page.click("#configureAgent");
      await page.waitForSelector("#agentDialog[open]");
      await page.fill("#agentName", "Edited name");
      await page.evaluate(
        ({ projectBId, envBId }) => {
          void switchScope(projectBId, envBId);
        },
        { projectBId, envBId },
      );
      await page.waitForSelector("#unsavedDialog[open]");
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("unsavedKeep");
      const unsavedText = await page.textContent("#unsavedDialog");
      expect(unsavedText).toContain("unsaved agent edits");
      // Keep editing with the keyboard keeps the scope and the edit.
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => !document.querySelector("#unsavedDialog")?.hasAttribute("open"),
      );
      expect(await page.evaluate(() => state.scope.environmentId)).toBe(defaultEnvId);
      expect(await page.isVisible("#agentDialog[open]")).toBe(true);
      expect(await page.inputValue("#agentName")).toBe("Edited name");

      await page.evaluate(
        ({ projectBId, envBId }) => {
          void switchScope(projectBId, envBId);
        },
        { projectBId, envBId },
      );
      await page.waitForSelector("#unsavedDialog[open]");
      await page.click("#unsavedDiscard");
      await page.waitForFunction(
        (envId) => state.scope?.environmentId === envId && document.body.dataset.workspaceReady === "true",
        envBId,
        { timeout: 15_000 },
      );
      await page.waitForFunction(
        () => document.querySelector("#homeView") && !document.querySelector("#homeView").hidden,
      );
      expect(await page.isVisible("#productionLabel")).toBe(true);
      expect(await page.textContent("#productionLabel")).toBe("Production");
      expect(await page.isVisible("#headerProductionLabel")).toBe(true);
      expect(await page.textContent("#headerScope")).toContain("Production Project");
      expect(await page.textContent("#agentsList")).toContain("prod-agent");
      expect(await page.textContent("#agentsList")).not.toContain("default-agent");
      expect(await page.isVisible("#agentDialog[open]")).toBe(false);
      expect(
        await page.evaluate(
          (ids) => state.agents.every((agent) => agent.id === ids.prodAgentId),
          { prodAgentId: prodAgent.id, defaultAgentId: defaultAgent.id },
        ),
      ).toBe(true);

      // Switch back, start a queued run with an active stream, then switch scope.
      await page.selectOption("#projectSelect", defaultProjectId);
      await page.waitForFunction(
        (envId) => state.scope?.environmentId === envId && state.agents.length === 1,
        defaultEnvId,
        { timeout: 15_000 },
      );
      expect(await page.isVisible("#productionLabel")).toBe(false);
      await page.click(".agent-item");
      await page.waitForSelector("#agentHome:not([hidden])");
      await page.click("#newConversation");
      await page.waitForSelector("#message", { state: "visible", timeout: 15_000 });
      await page.fill("#message", "queued work");
      await page.click("#send");
      await page.waitForFunction(
        () => Boolean(state.runId && state.pollTimer && state.activity?.source),
        null,
        { timeout: 15_000 },
      );
      await page.evaluate(() => {
        window.__staleSource = state.activity.source;
        window.__staleRunId = state.runId;
      });

      await page.selectOption("#projectSelect", projectBId);
      await page.waitForFunction(
        (envId) => state.scope?.environmentId === envId && state.agents.length === 1,
        envBId,
        { timeout: 15_000 },
      );
      const cleared = await page.evaluate(() => ({
        sourceReadyState: window.__staleSource?.readyState,
        activity: state.activity,
        pollTimer: state.pollTimer,
        runId: state.runId,
        runStream: state.runStream,
        conversations: state.conversations.length,
        messages: state.messages.length,
        staleRunId: window.__staleRunId,
        agentNames: state.agents.map((agent) => agent.name),
      }));
      expect(cleared.sourceReadyState).toBe(2);
      expect(cleared.activity).toBeNull();
      expect(cleared.pollTimer).toBeNull();
      expect(cleared.runId).toBeNull();
      expect(cleared.runStream).toBeNull();
      expect(cleared.conversations).toBe(0);
      expect(cleared.messages).toBe(0);
      expect(cleared.agentNames).toEqual(["prod-agent"]);
      expect(await page.isVisible("#productionLabel")).toBe(true);
    } finally {
      await app.close();
    }
  }, 90_000);

  it("hides unauthorized deep-link metadata, handles an offline backend and preserves legacy bookmarks", async () => {
    await seedBase();
    await seedIdentity(db, {
      tenantId: "tenant-b",
      tenantName: "Bravo Secret Org",
      principalId: "principal-b",
      role: "admin",
      apiKey: "tenant-b-key",
    });
    const { app, baseUrl } = await startApp();
    try {
      const neighborProject = await api(
        app,
        "POST",
        "/v1/projects",
        { name: "Neighbor Secret Project" },
        { key: "tenant-b-key" },
      );
      const neighborProjectId = neighborProject.body.project.id as string;
      const neighborEnv = await api(
        app,
        "POST",
        "/v1/environments",
        {
          projectId: neighborProjectId,
          name: "Neighbor Secret Env",
          isProduction: true,
        },
        { key: "tenant-b-key" },
      );
      const neighborEnvId = neighborEnv.body.environment.id as string;

      const agent = await createAgent(app, "bookmark-agent");
      const sessionCreated = await api(app, "POST", "/v1/sessions", {
        deploymentId: agent.deploymentId,
        title: "Bookmarked chat",
      });
      const sessionId = sessionCreated.body.id as string;
      const sent = await api(app, "POST", `/v1/sessions/${sessionId}/messages`, {
        content: "bookmark check",
      });
      expect(sent.status).toBe(200);

      const browser = await launch();
      const page = await browser.newPage();
      await page.goto(
        `${baseUrl}/ui?env=${encodeURIComponent(neighborEnvId)}&project=${encodeURIComponent(neighborProjectId)}`,
      );
      await signInWithKey(page, "test-key");
      await page.waitForFunction(() => document.body.dataset.workspaceReady === "true");
      await page.waitForSelector("#homeView:not([hidden])");
      const bodyText = await page.textContent("body");
      expect(bodyText).not.toContain("Neighbor Secret");
      expect(bodyText).not.toContain("Bravo Secret Org");
      expect(await page.textContent("#scopeError")).toContain("not available");
      const scopeIds = await page.evaluate(() => ({
        projectId: state.scope.projectId,
        environmentId: state.scope.environmentId,
        projects: state.scope.projects.map((entry) => entry.id),
        environments: state.scope.environments.map((entry) => entry.id),
      }));
      expect(scopeIds.projects).not.toContain(neighborProjectId);
      expect(scopeIds.environments).not.toContain(neighborEnvId);
      expect(scopeIds.projectId).toBeTruthy();
      expect(page.url()).not.toContain(neighborEnvId);

      // Offline readiness is distinct from an empty workspace and can retry.
      await page.route("**/ui/api/v1/readiness*", (route) => route.abort());
      await page.reload();
      await page.waitForFunction(() => document.body.dataset.workspaceReady === "true", null, {
        timeout: 15_000,
      });
      await page.waitForSelector("#homeUnavailable:not([hidden])", { timeout: 15_000 });
      expect(await page.textContent("#homeUnavailable")).toContain("Backend unavailable");
      expect(await page.isVisible("#homeContent")).toBe(false);
      expect(await page.isVisible("#homeNoAgents")).toBe(false);
      await page.unroute("**/ui/api/v1/readiness*");
      await page.click("#homeRetryInline");
      await page.waitForSelector("#homeContent:not([hidden])", { timeout: 15_000 });
      expect(await page.textContent("#homeAgentList")).toContain("bookmark-agent");

      // Bookmarked legacy chat links keep working.
      await page.goto(`${baseUrl}/ui?agent=${encodeURIComponent(agent.id)}`);
      await page.waitForFunction(() => document.body.dataset.workspaceReady === "true", null, {
        timeout: 15_000,
      });
      await page.waitForFunction((id) => state.agent?.id === id, agent.id, { timeout: 15_000 });
      expect(await page.textContent("#agentTitle")).toContain("bookmark-agent");
      expect(await page.isVisible("#homeView")).toBe(false);

      await page.goto(`${baseUrl}/ui?session=${encodeURIComponent(sessionId)}`);
      await page.waitForFunction(() => document.body.dataset.workspaceReady === "true", null, {
        timeout: 15_000,
      });
      await page.waitForFunction((id) => state.conversation?.id === id, sessionId, {
        timeout: 15_000,
      });
      await page.waitForSelector("#message", { state: "visible", timeout: 15_000 });
      expect(await page.textContent("#transcript")).toContain("deterministic:bookmark check");

      await page.goto(`${baseUrl}/ui?view=settings&tab=advanced`);
      await page.waitForFunction(() => document.body.dataset.workspaceReady === "true", null, {
        timeout: 15_000,
      });
      await page.waitForSelector("#systemDialog[open]", { timeout: 15_000 });
      expect(await page.isVisible("#advancedSection")).toBe(true);
      await page.click("#systemClose");
      await page.click("#openHome");
      await page.waitForSelector("#homeView:not([hidden])");
    } finally {
      await app.close();
    }
  }, 90_000);
});
