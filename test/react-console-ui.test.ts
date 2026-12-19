import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for React console UI tests");

let db: Database;
let browser: Browser;
let app: FastifyInstance;
let baseUrl = "";

const uiConfig = {
  enabled: true,
  sessionSecret: "react-console-ui-session-secret-32chars",
  sessionTtlSeconds: 28_800,
  secureCookies: false,
};

function makeConfig(): ServerConfig {
  return {
    port: 0,
    databaseUrl: databaseUrl!,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    role: "admin",
    executionMode: "inline",
    model: { mode: "deterministic", apiKey: "", model: "deterministic" },
    workerId: "react-console-ui",
    rateLimitPerMinute: 20_000,
    registrationMode: "open",
    secretsKey: "react-console-ui-secrets-key-32chars",
    ui: uiConfig,
  };
}

async function launch(): Promise<Browser> {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
  if (!existsSync(executablePath)) throw new Error(`Playwright chromium is unavailable at ${executablePath}`);
  return chromium.launch({ headless: true, executablePath });
}

async function api(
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
  const text = await response.text();
  let payload: any;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = text;
  }
  return { status: response.status, body: payload as any, headers: response.headers };
}

function deterministicConfig(instructions: string) {
  return { instructions, model: { model: "deterministic" }, tools: [] };
}

async function createSdkAgent(key: string, name: string, instructions: string, projectId?: string) {
  const created = await api(
    "POST",
    "/v1/workspace/agents",
    {
      name,
      config: deterministicConfig(instructions),
      ...(projectId ? { projectId } : {}),
    },
    key,
  );
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return {
    id: created.body.id as string,
    draftId: created.body.draftId as string,
    versionId: created.body.versionId as string,
  };
}

async function detail(id: string, key = "test-key") {
  const response = await api("GET", `/v1/workspace/agents/${id}`, undefined, key);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body as {
    agent: Record<string, any>;
    draft: Record<string, any>;
    live: Record<string, any> | null;
    versions: Array<Record<string, any>>;
    history: Array<Record<string, any>>;
  };
}

async function newAccountContext(context: BrowserContext, email: string, password = "operator-password-123") {
  const response = await context.request.post(`${baseUrl}/ui/register`, {
    data: { email, password, name: "Owner Operator" },
  });
  expect(response.status()).toBe(200);
  return (await response.json()) as {
    principalId: string;
    tenantId: string;
    csrfToken: string;
    role: string;
  };
}

async function waitFor<T>(check: () => Promise<T | null | undefined | false>, timeoutMs = 15_000, label = "condition"): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${label}${lastError instanceof Error ? `: ${lastError.message}` : ""}`);
}

async function pageWithSession(context: BrowserContext, path: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${baseUrl}${path}`, { waitUntil: "domcontentloaded" });
  return page;
}

async function openDialog(page: Page) {
  const dialog = page.locator("dialog[open]");
  await dialog.waitFor({ timeout: 10_000 });
  return dialog;
}

beforeAll(async () => {
  db = createDatabase(databaseUrl!);
  await migrate(db);
  browser = await launch();
});

afterAll(async () => {
  await browser?.close();
  await db?.pool.end();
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
    config: makeConfig(),
    modelFactory: createDeterministicModelFactory(),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
});

describe("React console live acceptance journeys", () => {
  it("registers a first operator, connects a provider, creates/tests/deploys an agent and changes password", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("response", (response) => {
      if (response.status() >= 400 && response.url() !== `${baseUrl}/ui/session`) {
        errors.push(`HTTP ${response.status()} ${new URL(response.url()).pathname}`);
      }
    });
    page.on("console", (msg) => {
      if (msg.type() === "error" && !msg.text().includes("401") && !msg.text().includes("Failed to load resource")) errors.push(msg.text());
    });
    try {
      await page.goto(`${baseUrl}/ui`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Sign in" }).waitFor();
      await page.getByRole("button", { name: /Create account/ }).first().click();
      await page.locator('input[autocomplete="name"]').fill("Operator One");
      await page.locator('input[type="email"]').fill("owner@example.com");
      await page.locator("#auth-password").fill("owner-password-123");
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await page.getByRole("heading", { level: 1, name: "Overview" }).waitFor({ timeout: 15_000 });
      await page.getByRole("button", { name: "Agents", exact: true }).first().click();
      await page.getByRole("heading", { level: 1, name: "Agents" }).waitFor();
      await page.getByRole("heading", { name: "Get your first agent live" }).waitFor();
      await page.screenshot({ path: "/tmp/opencode/console-live-first-run.png", fullPage: true });

      // Connect a provider through the real endpoint (key never returned to the browser).
      await page.getByRole("button", { name: "Open providers" }).click();
      await page.getByRole("heading", { level: 1, name: "Settings" }).waitFor();
      const openRouter = page.locator(".muted-box", { hasText: "OpenRouter" });
      await openRouter.getByRole("button", { name: "Connect provider" }).click();
      const dialog = await openDialog(page);
      await dialog.locator("#provider-api-key").fill("sk-or-secret-key-123456");
      await dialog.getByRole("button", { name: "Save provider" }).click();
      await page.locator(".toast", { hasText: "OpenRouter saved." }).waitFor({ timeout: 10_000 });
      await openRouter.getByText("Connected", { exact: true }).waitFor();
      expect(await page.locator("body").innerText()).not.toContain("sk-or-secret-key-123456");
      const provider = await api("GET", "/v1/providers");
      expect(provider.body.provider.provider).toBe("openrouter");

      // Create an ungrouped draft-only agent.
      await page.getByRole("button", { name: "Agents", exact: true }).first().click();
      await page.getByRole("heading", { level: 1, name: "Agents" }).waitFor();
      await page.getByRole("button", { name: "New agent" }).first().click();
      const createDialog = await openDialog(page);
      await createDialog.locator('input[placeholder="e.g. Renewal Specialist"]').fill("Onboarding Agent");
      await createDialog
        .locator("textarea")
        .fill("Plan onboarding tasks. Never take external actions without approval.");
      await createDialog.locator('input[placeholder="openai/gpt-4.1-mini"]').fill("deterministic");
      await createDialog.getByRole("button", { name: "Create draft" }).click();
      await page.getByRole("heading", { level: 1, name: "Onboarding Agent" }).waitFor({ timeout: 10_000 });
      await page.getByText("Draft only").first().waitFor();
      const agentId = await page.evaluate(() => {
        const match = window.location.pathname.match(/\/ui\/agents\/([^/]+)\/playground/);
        return match?.[1] ?? "";
      });
      expect(agentId).toBeTruthy();

      // Legacy /overview deep links resolve to the default Playground tab.
      await page.goto(`${baseUrl}/ui/agents/${agentId}/overview`, { waitUntil: "domcontentloaded" });
      await page.getByRole("tab", { name: "Playground", selected: true }).waitFor();

      // Test safely in Playground (server fixture sandbox) before deploying.
      await page.getByRole("tab", { name: "Playground" }).click();
      await page.getByRole("textbox", { name: "Test message" }).fill("hello operator");
      await page.getByRole("button", { name: "Send" }).click();
      await page.getByText("deterministic:hello operator").waitFor({ timeout: 10_000 });
      let agentDetail = await detail(agentId);
      expect(agentDetail.live).toBeNull();
      expect(agentDetail.agent.changeStatus).toBe("draft_only");

      // Deploy explicitly; Live only appears after server confirmation.
      await page.getByRole("button", { name: /Deploy changes/ }).click();
      const deployDialog = await openDialog(page);
      await deployDialog.getByRole("button", { name: "Publish Live v1" }).click();
      await page.locator(".toast", { hasText: "Live is now v" }).waitFor({ timeout: 10_000 });
      agentDetail = await detail(agentId);
      expect(agentDetail.live?.version).toBe(1);
      await page.getByText("Live v1").first().waitFor();

      // Live Playground streams a real session pinned to Live v1.
      await page.getByRole("tab", { name: "Playground" }).click();
      await page.getByRole("button", { name: "Live v1", exact: true }).click();
      await page.getByRole("textbox", { name: "Test message" }).fill("hello live-playground");
      await page.getByRole("button", { name: "Send" }).click();
      await page.getByText("deterministic:hello live-playground").waitFor({ timeout: 20_000 });
      await page.screenshot({ path: "/tmp/opencode/console-live-playground-live.png", fullPage: true });

      // Change password with real /ui/account/password route.
      await page.getByRole("button", { name: "Settings", exact: true }).first().click();
      await page.getByRole("heading", { level: 1, name: "Settings" }).waitFor();
      await page.locator("#account-current-password").fill("owner-password-123");
      await page.locator("#account-new-password").fill("owner-password-456");
      await page.locator("#account-confirm-password").fill("owner-password-456");
      await page.getByRole("button", { name: "Change password" }).click();
      await page.getByText("Password updated.").waitFor({ timeout: 10_000 });
      await page.getByText(/login key/).first().waitFor();
      await page.screenshot({ path: "/tmp/opencode/console-live-password-changed.png", fullPage: true });

      // Sign out returns to Agents home after signing back in with the new password.
      await page.getByRole("button", { name: "Sign out" }).click();
      await page.getByRole("heading", { name: "Sign in" }).waitFor();
      await page.locator('input[type="email"]').fill("owner@example.com");
      await page.locator("#auth-password").fill("owner-password-456");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.getByRole("heading", { level: 1, name: "Overview" }).waitFor({ timeout: 10_000 });
      await page.getByText("Onboarding Agent").first().waitFor();
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 90_000);

  it("finds Growth-created agents, recovers a draft conflict, handles blocked deploy and independent rollback with pinned sessions", async () => {
    const project = await api("POST", "/v1/projects", { name: "Growth", description: "Growth agents" });
    expect(project.status).toBe(201);
    const growthId = project.body.project.id as string;
    const keyRes = await api("POST", "/v1/api-keys", {
      label: "Growth backend",
      projectId: growthId,
      grants: ["agents:read", "agents:author", "agents:test", "agents:deploy", "agents:invoke", "runs:read"],
    });
    expect([200, 201]).toContain(keyRes.status);
    const growthKey = keyRes.body.key as string;
    const campaign = await createSdkAgent(growthKey, "Campaign Strategist", "Plan Growth campaigns v1.");
    const writer = await createSdkAgent(growthKey, "Content Writer", "Write Growth content.");
    const ungrouped = await createSdkAgent("test-key", "Ungrouped Assistant", "Ungrouped live.");

    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      await newAccountContext(context, "lifecycle@example.com");
      const page1 = await pageWithSession(context, `/ui/agents/${campaign.id}/configure`);
      await page1.getByRole("heading", { level: 1, name: "Campaign Strategist" }).waitFor({ timeout: 10_000 });
      await page1.getByLabel("Instructions").waitFor();

      // Directory grouping and discovery.
      await page1.getByRole("button", { name: "Agents", exact: true }).first().click();
      await page1.getByRole("heading", { level: 1, name: "Agents" }).waitFor();
      await page1.getByText("Campaign Strategist").waitFor();
      await page1.getByText("Content Writer").waitFor();
      await page1.getByText("Ungrouped Assistant").waitFor();
      await page1.getByRole("button", { name: /^Growth/ }).click();
      await page1.getByText("Ungrouped Assistant").waitFor({ state: "detached" });
      await page1.getByRole("button", { name: /^All agents/ }).click();
      await page1.locator("tbody tr", { hasText: "Campaign Strategist" }).click();
      await page1.getByRole("heading", { level: 1, name: "Campaign Strategist" }).waitFor();
      await page1.getByRole("tab", { name: "Playground" }).click();
      await page1.getByRole("textbox", { name: "Test message" }).fill("draft check");
      await page1.getByRole("button", { name: "Send" }).click();
      await page1.getByText("deterministic:draft check").waitFor({ timeout: 10_000 });

      // Concurrent edit conflict between two tabs.
      await page1.getByRole("tab", { name: "Configure" }).click();
      const edit1 = page1.getByLabel("Instructions");
      await edit1.waitFor();
      const page2 = await pageWithSession(context, `/ui/agents/${campaign.id}/configure`);
      const edit2 = page2.getByLabel("Instructions");
      await edit2.waitFor();
      await edit1.fill("Edited by operator A.");
      await page1.getByText("Saved to draft").waitFor({ timeout: 8_000 });
      await waitFor(async () => {
        const current = await detail(campaign.id);
        return current.draft.config.instructions === "Edited by operator A.";
      });
      await edit2.fill("Edited by operator B.");
      await page2.getByText("Draft conflict").waitFor({ timeout: 8_000 });
      await page2.getByRole("button", { name: "Reload latest draft" }).click();
      await page2.waitForFunction(
        () => (document.querySelector('textarea[aria-label="Instructions"]') as HTMLTextAreaElement | null)?.value === "Edited by operator A.",
      );
      await page2.close();

      // Release policy blocks deploy without changing Live (scoped to the Growth project group).
      const envs = await api("GET", `/v1/environments?projectId=${growthId}`, undefined, "test-key");
      expect(envs.status, JSON.stringify(envs.body)).toBe(200);
      const growthEnvId = envs.body.environments?.[0]?.id as string | undefined;
      expect(growthEnvId).toBeTruthy();
      const scopeHeaders = { "x-project-id": growthId, "x-environment-id": growthEnvId! };
      const policyOn = await api("PUT", "/v1/release-policies", { requireEvidence: true, maxAgeSeconds: null }, "test-key", scopeHeaders);
      expect(policyOn.status, JSON.stringify(policyOn.body)).toBe(200);
      await page1.getByRole("button", { name: /Deploy changes/ }).click();
      let deployDialog = await openDialog(page1);
      await deployDialog.getByRole("button", { name: /^(Publish Live v1|Deploy v\d+)$/ }).click();
      await deployDialog.getByText("Deploy rejected. Live is unchanged.").waitFor({ timeout: 10_000 });
      await deployDialog.getByText(/EVIDENCE_REQUIRED/).waitFor();
      await deployDialog.getByRole("button", { name: "Cancel" }).click();
      expect((await detail(campaign.id)).live).toBeNull();

      // Turning the policy off allows deploy; Live v1 activates.
      const policyOff = await api("PUT", "/v1/release-policies", { requireEvidence: false, maxAgeSeconds: null }, "test-key", scopeHeaders);
      expect(policyOff.status).toBe(200);
      await page1.getByRole("button", { name: /Deploy changes/ }).click();
      deployDialog = await openDialog(page1);
      await deployDialog.getByRole("button", { name: /^(Publish Live v1|Deploy v\d+)$/ }).click();
      await page1.locator(".toast", { hasText: "Live is now v" }).waitFor({ timeout: 10_000 });
      const afterV1 = await detail(campaign.id);
      const liveV1 = afterV1.live!.version as number;
      expect(liveV1).toBeGreaterThan(0);
      const firstDeploymentId = afterV1.live!.deploymentId as string;

      // Existing conversation pins to v1 deployment.
      const session1 = await api("POST", "/v1/sessions", { agentId: campaign.id, title: "Pinned to first Live" });
      expect([200, 201]).toContain(session1.status);
      const session1Id = (session1.body.sessionId ?? session1.body.id ?? session1.body.session?.sessionId) as string;
      const pinnedRow = await db.one<{ deployment_id: string }>(
        `select deployment_id from sessions where session_id = $1`,
        [session1Id],
      );
      expect(pinnedRow?.deployment_id).toBe(firstDeploymentId);

      // Edit and deploy second version.
      await edit1.fill("Edited for version two.");
      await waitFor(async () => {
        const current = await detail(campaign.id);
        return current.draft.config.instructions === "Edited for version two.";
      });
      await page1.getByRole("button", { name: /Deploy changes/ }).click();
      deployDialog = await openDialog(page1);
      await deployDialog.getByRole("button", { name: /^(Publish Live v1|Deploy v\d+)$/ }).click();
      const afterV2 = await waitFor(async () => {
        const current = await detail(campaign.id);
        return current.live && current.live.deploymentId !== firstDeploymentId ? current : null;
      }, 15_000, "second Live deployment");
      await page1.locator(".toast", { hasText: "Live is now v" }).first().waitFor({ timeout: 10_000 });
      const liveV2 = afterV2.live!.version as number;
      expect(liveV2).not.toBe(liveV1);
      const secondDeploymentId = afterV2.live!.deploymentId as string;
      expect(secondDeploymentId).not.toBe(firstDeploymentId);
      const pinnedAfter = await db.one<{ deployment_id: string }>(
        `select deployment_id from sessions where session_id = $1`,
        [session1Id],
      );
      expect(pinnedAfter?.deployment_id).toBe(firstDeploymentId);

      // Pause and resume the deployed Live version without changing data.
      await page1.getByRole("button", { name: "Pause Live" }).click();
      await page1.locator(".toast", { hasText: "Live paused" }).waitFor({ timeout: 10_000 });
      await waitFor(async () => (await detail(campaign.id)).agent.paused === true, 10_000, "agent paused");
      await page1.getByRole("button", { name: "Resume Live" }).click();
      await page1.locator(".toast", { hasText: "Live resumed" }).waitFor({ timeout: 10_000 });
      await waitFor(async () => (await detail(campaign.id)).agent.paused === false, 10_000, "agent resumed");

      // Roll back only Campaign Strategist to first Live version.
      await page1.getByRole("tab", { name: "Versions" }).click();
      const rollbackRow = page1.locator("tbody tr").filter({
        has: page1.locator(`td:first-child .mono:text-is("v${liveV1}")`),
      });
      await rollbackRow.getByRole("button", { name: "Roll back" }).click();
      const rollbackDialog = await openDialog(page1);
      await rollbackDialog.getByRole("button", { name: "Roll back Live" }).click();
      const afterRollback = await waitFor(async () => {
        const current = await detail(campaign.id);
        return current.live?.deploymentId === firstDeploymentId ? current : null;
      }, 15_000, "rollback to first Live deployment");
      await page1.locator(".toast", { hasText: `Live is now v${liveV1}` }).last().waitFor({ timeout: 10_000 });
      expect(afterRollback.live!.deploymentId).toBe(firstDeploymentId);
      // Other agents are untouched and draft-only.
      expect((await detail(writer.id)).live).toBeNull();
      expect((await detail(ungrouped.id)).live).toBeNull();
      // New session after rollback resolves to v1 while old session stays pinned.
      const sessionAfter = await api("POST", "/v1/sessions", { agentId: campaign.id, title: "After rollback" });
      expect([200, 201]).toContain(sessionAfter.status);
      const sessionAfterId = (sessionAfter.body.sessionId ?? sessionAfter.body.id ?? sessionAfter.body.session?.sessionId) as string;
      const afterRow = await db.one<{ deployment_id: string }>(
        `select deployment_id from sessions where session_id = $1`,
        [sessionAfterId],
      );
      expect(afterRow?.deployment_id).toBe(firstDeploymentId);
      const pinnedStill = await db.one<{ deployment_id: string }>(
        `select deployment_id from sessions where session_id = $1`,
        [session1Id],
      );
      expect(pinnedStill?.deployment_id).toBe(firstDeploymentId);
      await page1.screenshot({ path: "/tmp/opencode/console-live-rollback.png", fullPage: true });
    } finally {
      await context.close();
    }
  }, 120_000);

  it("restricts directory discovery for scoped keys, clears stale data on user switch and signs out revoked sessions", async () => {
    const growth = await api("POST", "/v1/projects", { name: "Growth", description: "Growth" });
    const support = await api("POST", "/v1/projects", { name: "Support", description: "Support" });
    const growthId = growth.body.project.id as string;
    const supportId = support.body.project.id as string;
    await createSdkAgent("test-key", "Campaign Strategist", "Plan campaigns.", growthId);
    await createSdkAgent("test-key", "Content Writer", "Write content.", growthId);
    const secretAgent = await createSdkAgent("test-key", "Ungrouped Secret Assistant", "Never expose across scopes.");
    const growthKey = await api("POST", "/v1/api-keys", {
      label: "Growth read only",
      projectId: growthId,
      grants: ["agents:read"],
    });
    const supportKey = await api("POST", "/v1/api-keys", {
      label: "Support read only",
      projectId: supportId,
      grants: ["agents:read"],
    });
    expect([200, 201]).toContain(growthKey.status);
    expect([200, 201]).toContain(supportKey.status);

    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      const page = await context.newPage();
      await page.goto(`${baseUrl}/ui`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Sign in" }).waitFor();
      await page.getByRole("button", { name: /Use an API key/ }).click();
      await page.locator("#auth-api-key").fill(growthKey.body.key);
      await page.getByRole("button", { name: /Sign in with key/ }).click();
      await page.getByRole("heading", { level: 1, name: "Overview" }).waitFor({ timeout: 10_000 });
      await page.getByRole("button", { name: "Agents", exact: true }).first().click();
      await page.getByRole("heading", { level: 1, name: "Agents" }).waitFor({ timeout: 10_000 });
      await page.getByText("Campaign Strategist").waitFor();
      await page.getByText("Content Writer").waitFor();
      expect(await page.locator("body").innerText()).not.toContain("Ungrouped Secret Assistant");

      await page.getByRole("textbox", { name: "Search agents" }).fill("Secret");
      await page.getByRole("heading", { name: "No agents match this view" }).waitFor();
      await page.getByRole("button", { name: "Clear filters" }).click();
      await page.getByRole("textbox", { name: "Search agents" }).fill("");

      // Direct deep link to out-of-scope agent must not reveal it.
      await page.goto(`${baseUrl}/ui/agents/${secretAgent.id}/overview`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: /Agent unavailable|Agent not found/ }).waitFor({ timeout: 10_000 });
      expect(await page.locator("body").innerText()).not.toContain("Never expose across scopes");
      const directApi = await page.evaluate(async (id) => {
        const response = await fetch(`/ui/api/v1/workspace/agents/${id}`, { headers: { accept: "application/json" } });
        return { status: response.status, contentType: response.headers.get("content-type"), text: await response.text() };
      }, secretAgent.id);
      expect([403, 404]).toContain(directApi.status);
      expect(directApi.contentType).toContain("application/json");
      expect(directApi.text).not.toContain("Ungrouped Secret Assistant");

      // Switching user clears previous inventory from the client.
      await page.goto(`${baseUrl}/ui/agents`, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "Sign out" }).click();
      await page.getByRole("heading", { name: "Sign in" }).waitFor();
      await page.getByRole("button", { name: /Use an API key/ }).click();
      await page.locator("#auth-api-key").fill(supportKey.body.key);
      await page.getByRole("button", { name: /Sign in with key/ }).click();
      await page.getByRole("heading", { level: 1, name: "Overview" }).waitFor({ timeout: 10_000 });
      const supportBody = await page.locator("body").innerText();
      expect(supportBody).not.toContain("Campaign Strategist");
      expect(supportBody).not.toContain("Content Writer");
      await page.getByRole("button", { name: "Agents", exact: true }).first().click();
      await page.getByRole("heading", { name: "Get your first agent live" }).waitFor({ timeout: 10_000 });
      await page.getByRole("button", { name: "Overview", exact: true }).first().click();
      await page.getByRole("heading", { level: 1, name: "Overview" }).waitFor();

      // Revoking the login key ends the session on the next authorized call.
      const revoke = await api("DELETE", `/v1/api-keys/${supportKey.body.hash}`);
      expect([200, 204]).toContain(revoke.status);
      await page.getByRole("button", { name: "Refresh overview" }).click();
      await page.getByRole("heading", { name: "Sign in" }).waitFor({ timeout: 10_000 });
      await page.getByText(/session expired or was revoked/i).waitFor();
      await page.screenshot({ path: "/tmp/opencode/console-live-revoked.png", fullPage: true });
    } finally {
      await context.close();
    }
  }, 90_000);

  it("handles pending inputs, duplicate approval decisions and failed run investigation without losing filters", async () => {
    await app.close();
    app = buildApp({
      db,
      config: {
        ...makeConfig(),
        executionMode: "engine",
        engine: { baseUrl: "http://127.0.0.1:9", token: "engine-token", tenantId: "tenant-a" },
      },
      modelFactory: createDeterministicModelFactory(),
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${address.port}`;
    const workflow = await api("POST", "/v1/workflows", {
      name: "approval-ui-test",
      definition: {
        schemaVersion: "1.0",
        id: "approval-ui-test",
        title: "Approval UI test",
        entry: "approve",
        inputSchema: {
          type: "object",
          required: ["caseId"],
          properties: { caseId: { type: "string" } },
        },
        steps: [
          {
            id: "approve",
            kind: "approval",
            operation: "book_job",
            approvers: ["supervisor"],
            separationOfDuty: true,
            actionFields: ["slot", "price"],
            timeoutMs: 600_000,
          },
          { id: "done", kind: "complete", result: { approved: true } },
          { id: "denied", kind: "complete", result: { denied: true } },
          { id: "expired", kind: "complete", result: { expired: true } },
        ],
        edges: [
          { from: "approve", to: "done", on: "approved" },
          { from: "approve", to: "denied", on: "denied" },
          { from: "approve", to: "expired", on: "expired" },
        ],
      },
    });
    expect(workflow.status, JSON.stringify(workflow.body)).toBe(201);
    const workflowId = workflow.body.workflow.id as string;
    const published = await api("POST", `/v1/workflows/${workflowId}/publish`, { expectedRevision: 1 });
    expect(published.status).toBe(200);
    const started = await api("POST", "/v1/workflow-runs", {
      workflowId,
      input: { caseId: "case-ui-1" },
      facts: { slot: "2026-01-05T10:00", price: 120 },
    });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const runId = started.body.run.id as string;
    const approval = await waitFor(async () => {
      const list = await api("GET", `/v1/workflow-approvals?runId=${runId}`);
      const pending = (list.body.approvals ?? []).find((entry: any) => entry.status === "pending");
      return pending ?? null;
    }, 15_000, "pending approval");

    // Seed a failed run into the activity stream for inspector coverage.
    const recoveryAgent = await createSdkAgent("test-key", "Recovery Agent", "Investigate failed runs.");
    const deploy = await api("POST", `/v1/workspace/agents/${recoveryAgent.id}/deploy`, { revision: 1 });
    expect(deploy.status).toBe(201);
    await db.query(
      `insert into activity_events (tenant_id, run_id, agent_id, kind, type, summary, visibility, data, created_at)
       values
         ($1, 'run_ui_failed', $2, 'run', 'run.started', 'Run started', 'user', '{}'::jsonb, now() - interval '4 minutes'),
         ($1, 'run_ui_failed', $2, 'tool', 'tool.failed', 'Draft report email', 'user', '{"tool":"google_workspace.draft_email"}'::jsonb, now() - interval '3 minutes'),
         ($1, 'run_ui_failed', $2, 'run', 'run.failed', 'Draft report email failed', 'user', '{}'::jsonb, now() - interval '2 minutes')`,
      ["tenant-a", recoveryAgent.id],
    );

    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      const session = await newAccountContext(context, "approvals@example.com");
      const interaction = await api("POST", "/v1/interactions", {
        kind: "input",
        prompt: "Pick follow-up channel",
        fields: [{ name: "channel", type: "select", required: true, options: ["email", "sms"] }],
        responderPrincipalId: session.principalId,
      });
      expect(interaction.status, JSON.stringify(interaction.body)).toBe(201);

      const page1 = await pageWithSession(context, "/ui/approvals");
      await page1.getByRole("heading", { level: 1, name: "Approvals" }).waitFor({ timeout: 10_000 });
      const inputCard = page1.locator("article.card", { hasText: "Pick follow-up channel" });
      await inputCard.waitFor();
      await inputCard.getByRole("button", { name: "Respond" }).click();
      const modal = await openDialog(page1);
      await modal.locator("select.select-input").selectOption("sms");
      await modal.getByRole("button", { name: "Submit response" }).click();
      await page1.locator(".toast", { hasText: "Response committed" }).waitFor({ timeout: 10_000 });
      await inputCard.waitFor({ state: "detached" });
      const pendingInteractions = await api("GET", "/v1/interactions/pending");
      expect(pendingInteractions.body.interactions).toHaveLength(0);

      // Two tabs both open the approval confirmation; the second confirm is handled as already decided.
      const page2 = await pageWithSession(context, "/ui/approvals");
      await page1.getByRole("heading", { level: 1, name: "Approvals" }).waitFor();
      const approvalCard1 = page1.locator("article.card", { hasText: "Approve book_job" });
      const approvalCard2 = page2.locator("article.card", { hasText: "Approve book_job" });
      await approvalCard1.waitFor();
      await approvalCard2.waitFor();
      await approvalCard1.getByRole("button", { name: "Approve", exact: true }).click();
      await approvalCard2.getByRole("button", { name: "Approve", exact: true }).click();
      const modal1 = await openDialog(page1);
      await page2.locator("dialog[open]").waitFor();
      await modal1.getByRole("button", { name: "Approve request" }).click();
      await page1.locator(".toast", { hasText: "approved." }).waitFor({ timeout: 10_000 });
      const modal2 = page2.locator("dialog[open]");
      await modal2.getByRole("button", { name: "Approve request" }).click();
      await page2.locator(".toast-danger").waitFor({ timeout: 10_000 });
      await approvalCard2.waitFor({ state: "detached" });
      const decided = await api("GET", `/v1/workflow-approvals/${approval.id}`);
      expect(decided.body.approval.status).toBe("approved");
      await page2.close();

      // Failed run inspection keeps the filtered Activity context on back.
      await page1.getByRole("button", { name: "Activity", exact: true }).first().click();
      await page1.getByRole("heading", { level: 1, name: "Activity" }).waitFor();
      await page1.getByRole("button", { name: /Failed/ }).click();
      await page1.locator("tbody tr", { hasText: "run_ui_failed" }).waitFor();
      await page1.locator("tbody tr", { hasText: "run_ui_failed" }).click();
      await page1.getByRole("heading", { name: "Recovery Agent run" }).waitFor({ timeout: 10_000 });
      await page1.getByText("Draft report email failed").waitFor();
      const codeBlock = page1.locator('pre[aria-label="Redacted tool call payload"]');
      await codeBlock.waitFor();
      expect(await codeBlock.textContent()).toContain("[redacted]");
      await page1.getByText("Live v1").first().waitFor();
      await page1.getByRole("button", { name: /Back to Activity/ }).click();
      await page1.getByRole("heading", { level: 1, name: "Activity" }).waitFor();
      await page1.locator("tbody tr", { hasText: "run_ui_failed" }).waitFor();
      await page1.screenshot({ path: "/tmp/opencode/console-live-activity.png", fullPage: true });
    } finally {
      await context.close();
    }
  }, 120_000);

  it("creates and revokes API keys, registers a webhook, inspects a failed delivery and replays it", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      await newAccountContext(context, "developers@example.com");
      const page = await pageWithSession(context, "/ui/developers/api-keys");
      await page.getByRole("heading", { level: 1, name: "Developers" }).waitFor({ timeout: 10_000 });
      await page.getByRole("button", { name: "Create API key" }).first().click();
      let dialog = await openDialog(page);
      await dialog.locator('input[placeholder="e.g. Growth backend"]').fill("Saved integration key");
      await dialog.getByRole("button", { name: "Create key" }).click();
      const reveal = page.locator(".secret-reveal");
      await reveal.waitFor({ timeout: 10_000 });
      const secret = (await reveal.locator("code").textContent()) ?? "";
      expect(secret.startsWith("sk_")).toBe(true);
      await reveal.getByRole("button", { name: "I've stored this key" }).click();
      await reveal.waitFor({ state: "detached" });
      expect(await page.locator("body").innerText()).not.toContain(secret);
      const keyRow = page.locator("tbody tr", { hasText: "Saved integration key" });
      await keyRow.getByRole("button", { name: "Revoke" }).click();
      dialog = await openDialog(page);
      await dialog.getByRole("button", { name: "Revoke key" }).click();
      await page.locator(".toast", { hasText: "revoked." }).waitFor({ timeout: 10_000 });
      await keyRow.waitFor({ state: "detached" });

      await page.getByRole("tab", { name: "Webhooks" }).click();
      await page.getByRole("button", { name: "Add endpoint" }).first().click();
      dialog = await openDialog(page);
      await dialog.locator('input[placeholder="https://hooks.example.com/agents"]').fill("https://example.com/hooks");
      await dialog.getByRole("button", { name: "Add endpoint" }).click();
      const webhookReveal = page.locator(".secret-reveal");
      await webhookReveal.waitFor({ timeout: 10_000 });
      const signingSecret = (await webhookReveal.locator("code").textContent()) ?? "";
      expect(signingSecret.startsWith("whsec_")).toBe(true);
      await webhookReveal.getByRole("button", { name: "I've stored the signing secret" }).click();
      await webhookReveal.waitFor({ state: "detached" });
      expect(await page.locator("body").innerText()).not.toContain(signingSecret);
      const endpointCard = page.locator(".muted-box", { hasText: "example.com" }).first();
      await endpointCard.waitFor();
      await endpointCard.locator("summary").click();
      await endpointCard.getByRole("button", { name: "Send test event" }).click();
      await page.locator(".toast", { hasText: /Test delivery/ }).waitFor({ timeout: 10_000 });
      await page.getByRole("tab", { name: /Delivery logs/ }).click();
      const deliveryRow = page.locator("tbody tr").first();
      await deliveryRow.waitFor({ timeout: 10_000 });
      await deliveryRow.click();
      const drawer = page.locator(".drawer");
      await drawer.waitFor();
      await drawer.getByText("Delivery detail").waitFor();
      await drawer.getByRole("button", { name: "Replay delivery" }).click();
      dialog = await openDialog(page);
      await dialog.getByRole("button", { name: "Replay delivery" }).click();
      await page.locator(".toast", { hasText: "queued for replay" }).waitFor({ timeout: 10_000 });
      await drawer.getByText("Replayed", { exact: true }).first().waitFor({ timeout: 10_000 });
      const deliveriesResponse = await context.request.get(`${baseUrl}/ui/api/v1/webhook-deliveries?limit=10`);
      const deliveriesPayload = (await deliveriesResponse.json()) as { deliveries: Array<{ replayCount: number }> };
      expect(deliveriesPayload.deliveries.some((delivery) => delivery.replayCount >= 1)).toBe(true);

      // Controlled-clock manual dispatch diagnostics are available from the same Webhooks screen.
      await drawer.getByRole("button", { name: "Close panel" }).click();
      const clockInput = page.getByLabel("Controlled clock (ISO 8601)");
      await clockInput.fill("2026-12-18T00:00:00Z");
      await page.getByRole("button", { name: "Dispatch due deliveries" }).click();
      await page.locator(".toast", { hasText: /Dispatched \d+ due delivery/ }).waitFor({ timeout: 10_000 });
      await page.screenshot({ path: "/tmp/opencode/console-live-webhooks.png", fullPage: true });
    } finally {
      await context.close();
    }
  }, 90_000);

  it("authors, publishes and starts a mock evaluation run against a deployed agent", async () => {
    const agent = await createSdkAgent("test-key", "Eval Target", "Answer deterministic greetings.");
    const deploy = await api("POST", `/v1/workspace/agents/${agent.id}/deploy`, { revision: 1 });
    expect(deploy.status, JSON.stringify(deploy.body)).toBe(201);
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      await newAccountContext(context, "evaluations@example.com");
      const page = await pageWithSession(context, "/ui/evaluations");
      await page.getByRole("heading", { level: 1, name: "Evaluations" }).waitFor({ timeout: 10_000 });
      await page.getByRole("button", { name: "New evaluation resource" }).first().click();
      const dialog = await openDialog(page);
      await dialog.locator('input[placeholder="e.g. Starter smoke"]').fill("Console smoke suite");
      await dialog.getByRole("button", { name: "Create draft" }).click();
      await page.locator(".toast", { hasText: "created as a draft" }).waitFor({ timeout: 10_000 });
      const suiteRow = page.locator("tbody tr", { hasText: "Console smoke suite" });
      await suiteRow.waitFor();
      await suiteRow.getByRole("button", { name: "Publish" }).click();
      await page.locator(".toast", { hasText: "published." }).waitFor({ timeout: 10_000 });
      await suiteRow.getByRole("button", { name: "Run mock" }).click();
      await page.getByText(/Mock evaluation run .* started against Eval Target/).waitFor({ timeout: 15_000 });
      const runs = await waitFor(async () => {
        const response = await context.request.get(`${baseUrl}/ui/api/v1/evaluations/runs?limit=5`);
        const payload = (await response.json()) as { runs?: Array<Record<string, unknown>> };
        return payload.runs && payload.runs.length > 0 ? payload.runs : null;
      }, 15_000, "evaluation run record");
      expect(runs[0]?.mode).toBe("mock");
    } finally {
      await context.close();
    }
  }, 60_000);

  it("rotates and revokes a live connection credential and saves an organization approval policy", async () => {
    const mockServer = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/models" || url.pathname === "/health") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(url.pathname === "/models" ? { data: [{ id: "mock-model" }] } : { ok: true }));
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const mockPort = (mockServer.address() as { port: number }).port;
    const mockBaseUrl = `http://127.0.0.1:${mockPort}`;
    const provider = await api("PUT", "/v1/providers", {
      provider: "openai",
      baseUrl: mockBaseUrl,
      model: "mock-model",
      apiKey: "sk_initial_provider_key",
    });
    expect(provider.status, JSON.stringify(provider.body)).toBe(200);

    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      await newAccountContext(context, "connections@example.com");
      const page = await pageWithSession(context, "/ui/applications/provider%3Adefault");
      await page.getByRole("heading", { level: 1 }).waitFor({ timeout: 10_000 });
      await page.getByRole("button", { name: "Test connection" }).waitFor();
      await page.getByRole("button", { name: "Test connection" }).click();
      await page.locator(".toast", { hasText: "Test succeeded" }).waitFor({ timeout: 10_000 });

      await page.getByRole("button", { name: "Rotate credential" }).click();
      let dialog = await openDialog(page);
      await dialog.locator("#connection-api-key").fill("sk_rotated_provider_key_1");
      await dialog.getByRole("button", { name: "Rotate credential" }).click();
      await page.locator(".toast", { hasText: "credential rotated to version 1" }).waitFor({ timeout: 10_000 });
      const rotated = await api("GET", "/v1/connections/provider%3Adefault");
      expect(rotated.body.connection.credentialVersion).toBe(1);
      expect(await page.locator("body").innerText()).not.toContain("sk_rotated_provider_key_1");
      const history = await api("GET", "/v1/connections/provider%3Adefault/rotations");
      expect(history.body.rotations.some((entry: any) => entry.status === "succeeded")).toBe(true);

      await page.getByRole("button", { name: "Revoke credential" }).click();
      dialog = await openDialog(page);
      await dialog.locator('input[placeholder="e.g. suspected key exposure"]').fill("ui rotation test");
      await dialog.getByRole("button", { name: "Revoke credential" }).click();
      await page.locator(".toast", { hasText: "credential revoked" }).waitFor({ timeout: 10_000 });
      const afterRevoke = await api("GET", "/v1/connections/provider%3Adefault");
      expect(afterRevoke.status).toBe(404);
      const connectionsAfter = await api("GET", "/v1/connections?limit=50");
      expect((connectionsAfter.body.connections ?? []).some((entry: any) => entry.id === "provider:default")).toBe(false);

      // Approval policy editor writes the organization policy through the admin API.
      await page.goto(`${baseUrl}/ui/approvals`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { level: 1, name: "Approvals" }).waitFor({ timeout: 10_000 });
      await page.getByRole("button", { name: "Edit org policy" }).click();
      await page.locator("select.select-input").first().selectOption("custom");
      await page.locator("textarea.textarea-input").first().fill(
        JSON.stringify([{ id: "deny-destructive", match: { risk: "destructive" }, action: "deny" }], null, 2),
      );
      await page.getByLabel("Prevent agent/session policies from weakening this organization policy").check();
      await page.getByRole("button", { name: "Save organization policy" }).click();
      await page.locator(".toast", { hasText: "Organization approval policy saved (custom)" }).waitFor({ timeout: 10_000 });
      const policies = await api("GET", "/v1/approval-policies");
      const orgPolicy = policies.body.policies.find((entry: any) => entry.scope_type === "org");
      expect(orgPolicy).toMatchObject({ mode: "custom", locked: true, scope_id: "tenant-a" });
      expect(orgPolicy.rules).toHaveLength(1);
    } finally {
      await context.close();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  }, 90_000);

  it("edits and deletes a managed HTTP connection with optimistic revisions", async () => {
    const created = await api("POST", "/v1/http-connections", {
      name: "Billing API",
      baseUrl: "http://127.0.0.1:9",
      healthPath: "/health",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const connectionId = created.body.connection.id as string;
    expect(connectionId).toBeTruthy();
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      await newAccountContext(context, "http-connections@example.com");
      const page = await pageWithSession(context, `/ui/applications/${encodeURIComponent(`http:${connectionId}`)}`);
      await page.getByRole("heading", { level: 1, name: "Billing API" }).waitFor({ timeout: 10_000 });
      await page.getByRole("heading", { name: "Managed HTTP connection settings" }).waitFor();
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      let dialog = await openDialog(page);
      const nameInput = dialog.getByLabel("Name");
      await nameInput.fill("Billing API v2");
      await dialog.getByRole("button", { name: "Save changes" }).click();
      await page.locator(".toast", { hasText: "updated." }).waitFor({ timeout: 10_000 });
      const updated = await api("GET", `/v1/http-connections/${connectionId}`);
      expect(updated.status).toBe(200);
      expect(updated.body.connection).toMatchObject({ name: "Billing API v2", revision: 2 });

      await page.getByRole("button", { name: "Delete", exact: true }).click();
      dialog = await openDialog(page);
      await dialog.getByRole("button", { name: "Delete connection" }).click();
      await page.locator(".toast", { hasText: "deleted." }).waitFor({ timeout: 10_000 });
      const after = await api("GET", `/v1/http-connections/${connectionId}`);
      expect(after.status).toBe(404);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("edits, validates and simulates a workflow with temporary fixtures", async () => {
    const definition = {
      schemaVersion: "1.0",
      id: "ui-wf",
      title: "UI Workflow",
      entry: "done",
      steps: [{ id: "done", kind: "complete", result: { ok: true } }],
      edges: [],
      fixtures: [{ name: "happy", input: {}, expect: { terminalStep: "done" } }],
    };
    const created = await api("POST", "/v1/workflows", { name: "UI Workflow", definition });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const workflowId = created.body.workflow.id as string;
    const published = await api("POST", `/v1/workflows/${workflowId}/publish`, { expectedRevision: 1 });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      await newAccountContext(context, "workflows@example.com");
      const page = await pageWithSession(context, "/ui/workflows");
      await page.getByRole("heading", { level: 1, name: "Workflows" }).waitFor({ timeout: 10_000 });
      const row = page.locator("tbody tr", { hasText: "UI Workflow" });
      await row.waitFor();
      await row.getByRole("button", { name: "Edit" }).click();
      let dialog = await openDialog(page);
      await page.waitForFunction(
        () => (document.querySelector("dialog[open] textarea") as HTMLTextAreaElement | null)?.value.includes('"ui-wf"'),
      );
      await dialog.getByRole("button", { name: "Validate" }).click();
      await dialog.getByText("Validation result").waitFor({ timeout: 10_000 });
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.waitFor({ state: "detached" });

      await row.getByRole("button", { name: "Simulate" }).click();
      dialog = await openDialog(page);
      await dialog.locator("textarea.textarea-input").fill(JSON.stringify([
        { name: "temp", input: {}, expect: { terminalStep: "done" } },
      ]));
      await dialog.getByRole("button", { name: "Run simulation" }).click();
      await page.getByRole("heading", { name: "Simulation · UI Workflow" }).waitFor({ timeout: 10_000 });
      const resultDialog = page.locator("dialog[open]");
      expect(await resultDialog.locator("pre").innerText()).toContain('"simulated": true');
      await resultDialog.getByRole("button", { name: "Close" }).click();
    } finally {
      await context.close();
    }
  }, 60_000);

  it("explores memory records, surfaces stale-tab conflicts and keeps a forgotten record hidden while cleanup is pending", async () => {
    const store = await api("POST", "/v1/memory/stores", { name: "Explorer store", kind: "in-memory" });
    expect(store.status, JSON.stringify(store.body)).toBe(201);
    const storeId = store.body.store.id as string;
    const category = await api("POST", "/v1/memory/categories", {
      categoryId: "appointment-preferences",
      version: 1,
      schema: {
        id: "slot-v1",
        type: "object",
        fields: {
          weekday: { type: "enum", values: ["monday", "tuesday", "wednesday", "thursday", "friday"] },
          period: { type: "enum", values: ["morning", "afternoon", "evening"] },
          timeZone: { type: "timeZone" },
        },
      },
      subjects: ["customer"],
      keys: { "preferred-slot": { schema: "slot-v1", cardinality: "single" } },
      retentionDays: 90,
      recall: { maxEntries: 4, maxTokens: 300 },
      searchableFields: { "preferred-slot": ["weekday", "period", "timeZone"] },
    });
    expect(category.status, JSON.stringify(category.body)).toBe(201);
    const remembered = await api(
      "POST",
      "/v1/memory/records",
      {
        storeId,
        subject: { type: "customer", id: "c42" },
        categoryId: "appointment-preferences",
        key: "preferred-slot",
        value: { weekday: "friday", period: "morning", timeZone: "Africa/Johannesburg" },
        source: { type: "conversation-event", id: "explorer-seed" },
      },
      "test-key",
      { "Idempotency-Key": "explorer-seed-1" },
    );
    expect(remembered.status, JSON.stringify(remembered.body)).toBe(201);
    const recordId = remembered.body.receipt.id as string;

    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      await newAccountContext(context, "memory-explorer@example.com");
      const page1 = await pageWithSession(context, "/ui/memory/records");
      await page1.getByRole("heading", { level: 1, name: "Memory" }).waitFor({ timeout: 10_000 });
      await page1.getByRole("button", { name: "Explorer", exact: true }).waitFor();
      const storeSelect = page1.getByLabel("Explorer memory store");
      await storeSelect.locator("option", { hasText: "Explorer store" }).waitFor({ state: "attached", timeout: 10_000 });
      await storeSelect.selectOption({ label: "Explorer store · in-memory" });
      await page1.getByLabel("Explorer subject ID").fill("c42");
      await page1.getByRole("button", { name: "Inspect permitted records" }).click();
      const card1 = page1.locator("article.card", { hasText: "preferred-slot" });
      await card1.getByText("friday", { exact: false }).waitFor({ timeout: 10_000 });

      const page2 = await pageWithSession(context, "/ui/memory/records");
      await page2.getByLabel("Explorer memory store").locator("option", { hasText: "Explorer store" }).waitFor({ state: "attached", timeout: 10_000 });
      await page2.getByLabel("Explorer memory store").selectOption({ label: "Explorer store · in-memory" });
      await page2.getByLabel("Explorer subject ID").fill("c42");
      await page2.getByRole("button", { name: "Inspect permitted records" }).click();
      const staleCard = page2.locator("article.card", { hasText: "preferred-slot" });
      await staleCard.getByText("friday", { exact: false }).waitFor({ timeout: 10_000 });

      // Recall probe goes through the public recall route.
      await page1.getByLabel("Explorer recall text").fill("morning");
      await page1.getByRole("button", { name: "Recall", exact: true }).click();
      await page1.getByRole("heading", { name: "Recall result" }).waitFor({ timeout: 10_000 });

      // First tab corrects the record.
      await card1.getByRole("button", { name: "Correct" }).click();
      let dialog = await openDialog(page1);
      await dialog.getByLabel("Corrected memory value").fill(
        JSON.stringify({ weekday: "tuesday", period: "morning", timeZone: "Africa/Johannesburg" }, null, 2),
      );
      await dialog.getByRole("button", { name: "Save correction" }).click();
      await page1.locator(".toast", { hasText: "Memory record corrected" }).waitFor({ timeout: 10_000 });
      await card1.getByText("tuesday", { exact: false }).waitFor({ timeout: 10_000 });

      // Stale tab cannot overwrite silently; it must reload the latest revision.
      await staleCard.getByRole("button", { name: "Correct" }).click();
      dialog = await openDialog(page2);
      await dialog.getByLabel("Corrected memory value").fill(
        JSON.stringify({ weekday: "wednesday", period: "morning", timeZone: "Africa/Johannesburg" }, null, 2),
      );
      await dialog.getByRole("button", { name: "Save correction" }).click();
      await dialog.getByText(/changed since you opened it/).waitFor({ timeout: 10_000 });
      expect(await dialog.getByRole("button", { name: "Save correction" }).isDisabled()).toBe(true);
      await dialog.getByRole("button", { name: "Reload latest" }).click();
      await dialog.waitFor({ state: "detached" });
      await staleCard.getByText("tuesday", { exact: false }).waitFor({ timeout: 10_000 });
      const afterConflict = await api("GET", `/v1/memory/records/${recordId}`);
      expect(afterConflict.body.record.value.weekday).toBe("tuesday");

      // Forget immediately hides the record while deletion status remains pending.
      await card1.getByRole("button", { name: "Forget" }).click();
      dialog = await openDialog(page1);
      await dialog.getByRole("button", { name: "Forget record" }).click();
      await page1.getByText(/is hidden\./).waitFor({ timeout: 10_000 });
      await page1.getByText(/Cleanup status:/).waitFor();
      await card1.waitFor({ state: "detached" });
      const deleted = await api("GET", `/v1/memory/records/${recordId}`);
      expect(deleted.status).toBe(404);
      const status = await api("GET", `/v1/memory/deletions/${recordId}`);
      expect(status.status).toBe(200);
      await page1.getByText("pending", { exact: false }).first().waitFor();
    } finally {
      await context.close();
    }
  }, 90_000);

  it("lets a non-admin with memory:read inspect its permitted subject facts without configuration access", async () => {
    const store = await api("POST", "/v1/memory/stores", { name: "Read-only explorer store", kind: "in-memory" });
    const storeId = store.body.store.id as string;
    const category = await api("POST", "/v1/memory/categories", {
      categoryId: "appointment-preferences",
      version: 1,
      schema: {
        id: "slot-v1",
        type: "object",
        fields: {
          weekday: { type: "enum", values: ["monday", "tuesday", "wednesday", "thursday", "friday"] },
          period: { type: "enum", values: ["morning", "afternoon", "evening"] },
          timeZone: { type: "timeZone" },
        },
      },
      subjects: ["customer"],
      keys: { "preferred-slot": { schema: "slot-v1", cardinality: "single" } },
      retentionDays: 90,
      recall: { maxEntries: 4, maxTokens: 300 },
      searchableFields: { "preferred-slot": ["weekday", "period", "timeZone"] },
    });
    expect(category.status).toBe(201);
    const remembered = await api(
      "POST",
      "/v1/memory/records",
      {
        storeId,
        subject: { type: "customer", id: "c42" },
        categoryId: "appointment-preferences",
        key: "preferred-slot",
        value: { weekday: "monday", period: "morning", timeZone: "Africa/Johannesburg" },
        source: { type: "conversation-event", id: "readonly-seed" },
      },
      "test-key",
      { "Idempotency-Key": "readonly-seed-1" },
    );
    expect(remembered.status).toBe(201);

    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      const account = await newAccountContext(context, "memory-reader@example.com");
      await db.query(
        `update principals set role = 'user', grants = $1::jsonb where id = $2`,
        [JSON.stringify(["memory:read"]), account.principalId],
      );
      await db.query(`update ui_sessions set role = 'user' where principal_id = $1`, [account.principalId]);
      const page = await pageWithSession(context, "/ui/memory/records");
      await page.getByRole("heading", { level: 1, name: "Memory" }).waitFor({ timeout: 10_000 });
      const storeInput = page.getByLabel("Explorer memory store");
      await storeInput.fill(storeId);
      await page.getByLabel("Explorer subject ID").fill("c42");
      await page.getByRole("button", { name: "Inspect permitted records" }).click();
      await page.locator("article.card", { hasText: "preferred-slot" }).getByText("monday", { exact: false }).waitFor({ timeout: 10_000 });
      expect(await page.getByRole("button", { name: "Correct" }).count()).toBe(0);
      expect(await page.getByRole("button", { name: "Forget" }).count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("registers a memory store, publishes an immutable category, previews bindings and assigns one to an agent", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      await newAccountContext(context, "memory-owner@example.com");
      const page = await pageWithSession(context, "/ui/memory/stores");
      await page.getByRole("heading", { level: 1, name: "Memory" }).waitFor({ timeout: 10_000 });
      await page.getByRole("button", { name: "Register store" }).first().click();
      let dialog = await openDialog(page);
      await dialog.getByLabel("Store name").fill("Field in-memory");
      await dialog.getByRole("button", { name: "Register store" }).click();
      await page.locator(".toast", { hasText: "Field in-memory" }).waitFor({ timeout: 10_000 });
      const storeCard = page.locator(".card", { hasText: "Field in-memory" });
      await storeCard.getByRole("button", { name: "Test health" }).click();
      await storeCard.getByText("Health: ready").waitFor({ timeout: 10_000 });

      await page.getByRole("button", { name: "Categories", exact: true }).click();
      await page.getByRole("button", { name: "Publish category" }).first().click();
      dialog = await openDialog(page);
      await dialog.getByLabel("Category ID").fill("appointment-preferences");
      await dialog.getByRole("button", { name: "Publish immutable version" }).click();
      await page.locator(".toast", { hasText: "appointment-preferences" }).waitFor({ timeout: 10_000 });
      const categoryCard = page.locator(".card", { hasText: "appointment-preferences" });
      await categoryCard.getByText("Immutable", { exact: false }).waitFor();
      await categoryCard.getByRole("button", { name: "Versions" }).click();
      await categoryCard.getByText("Published versions (read-only)").waitFor();

      await page.getByRole("button", { name: "Bindings", exact: true }).click();
      await page.getByRole("button", { name: "New binding" }).first().click();
      dialog = await openDialog(page);
      await dialog.getByLabel("Binding name").fill("Field memory");
      await dialog.getByLabel("Memory store").selectOption({ label: "Field in-memory · in-memory" });
      await dialog.getByRole("checkbox", { name: /appointment-preferences/ }).check();
      await dialog.getByRole("button", { name: "Preview binding" }).click();
      await dialog.getByText("Ready to publish").waitFor({ timeout: 10_000 });
      await dialog.getByRole("button", { name: "Publish binding" }).click();
      await page.locator(".toast", { hasText: "Field memory" }).waitFor({ timeout: 10_000 });
      await page.locator(".card", { hasText: "Field memory" }).first().waitFor();

      // Invalid binding: local validation blocks publish and shows a remedy.
      await page.getByRole("button", { name: "New binding" }).first().click();
      dialog = await openDialog(page);
      await dialog.getByLabel("Binding name").fill("Blocked binding");
      await dialog.getByLabel("Memory store").selectOption({ label: "Field in-memory · in-memory" });
      await dialog.getByRole("button", { name: "Preview binding" }).click();
      await dialog.getByText("Blocked", { exact: true }).waitFor({ timeout: 10_000 });
      await dialog.getByText(/Remedy:/).waitFor();
      expect(await dialog.getByRole("button", { name: "Publish binding" }).isDisabled()).toBe(true);
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.waitFor({ state: "detached" });

      const bindingsResponse = await api("GET", "/v1/memory/bindings");
      expect(bindingsResponse.status).toBe(200);
      const bindingId = bindingsResponse.body.bindings[0].id as string;
      const agent = await createSdkAgent("test-key", "Memory Agent", "Remember approved preferences.");
      const agentPage = await pageWithSession(context, `/ui/agents/${agent.id}/configure`);
      await agentPage.getByRole("heading", { level: 1, name: "Memory Agent" }).waitFor({ timeout: 10_000 });
      const bindingSelect = agentPage.getByLabel("Memory binding");
      await bindingSelect.waitFor();
      await bindingSelect.selectOption({ label: "Field memory" });
      await agentPage.getByText("Saved to draft").waitFor({ timeout: 10_000 });
      const saved = await detail(agent.id);
      expect(saved.draft.config.memoryBindingId).toBe(bindingId);
      await bindingSelect.selectOption("");
      await agentPage.getByText("Saved to draft").waitFor({ timeout: 10_000 });
      const cleared = await detail(agent.id);
      expect(cleared.draft.config.memoryBindingId).toBeUndefined();
    } finally {
      await context.close();
    }
  }, 90_000);

  it("shows memory configuration without record access to a manager granted only memory:manage", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      const account = await newAccountContext(context, "memory-manager@example.com");
      await db.query(
        `update principals set grants = $1::jsonb, role = 'user' where id = $2`,
        [JSON.stringify(["memory:manage"]), account.principalId],
      );
      await db.query(`update ui_sessions set role = 'user' where principal_id = $1`, [account.principalId]);
      const store = await api("POST", "/v1/memory/stores", { name: "Manager visible store", kind: "in-memory" });
      expect(store.status, JSON.stringify(store.body)).toBe(201);
      const page = await pageWithSession(context, "/ui/memory/stores");
      await page.getByRole("heading", { level: 1, name: "Memory" }).waitFor({ timeout: 10_000 });
      await page.getByText("Configuration only.").waitFor({ timeout: 10_000 });
      await page.getByText("Manager visible store").waitFor();
      await page.getByRole("button", { name: "Register store" }).first().waitFor();
      expect(await page.locator("body").innerText()).not.toContain("Remembered records");
    } finally {
      await context.close();
    }
  }, 60_000);

  it("creates and inspects an evaluation target mapping and loads worker limits and judges", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      await newAccountContext(context, "eval-governance@example.com");
      const page = await pageWithSession(context, "/ui/evaluations");
      await page.getByRole("heading", { level: 1, name: "Evaluations" }).waitFor({ timeout: 10_000 });
      await page.getByRole("tab", { name: "Gates & mappings" }).click();
      await page.getByRole("heading", { name: "Target mappings", exact: true }).waitFor({ timeout: 10_000 });
      await page.getByRole("button", { name: "New target mapping" }).first().click();
      let dialog = await openDialog(page);
      await dialog.getByLabel("Name").fill("sandbox-to-prod");
      await dialog.getByRole("button", { name: "Create mapping" }).click();
      await page.locator(".toast", { hasText: "Target mapping" }).waitFor({ timeout: 10_000 });
      const row = page.locator("tbody tr", { hasText: "sandbox-to-prod" });
      await row.waitFor();
      await row.getByRole("button", { name: "Inspect" }).click();
      dialog = await openDialog(page);
      await dialog.getByText("New revision payload").waitFor();
      expect(await dialog.locator("pre").innerText()).toContain("sandbox-to-prod");
      await dialog.getByRole("button", { name: "Close", exact: true }).click();

      await page.getByRole("tab", { name: "Worker health" }).click();
      await page.getByRole("heading", { name: "Evaluation worker health & limits" }).waitFor({ timeout: 10_000 });
      await page.getByText("Tenant admission limits").waitFor();
      await page.getByRole("heading", { name: "Calibrated judge connections" }).waitFor();
    } finally {
      await context.close();
    }
  }, 60_000);
});
