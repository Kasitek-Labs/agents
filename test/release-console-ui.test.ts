import { existsSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  derivedPermissions,
  portableDefinitionDigest,
  type PortableAgentDefinition,
} from "../packages/core/src/agent-definition.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for AGT-45 release UI tests");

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
  workerId: "release-console-ui-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: "release-console-ui-secrets-key-32",
};

const v1Config: AgentVersionConfig = {
  instructions: "Release one.",
  model: { model: "deterministic" },
};
const v2Config: AgentVersionConfig = {
  instructions: "Release two.",
  model: { model: "deterministic" },
};

async function request(method: string, url: string, payload?: unknown, key = "test-key") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

function definitionDigestFor(agentName: string, versionConfig: AgentVersionConfig): string {
  const slug =
    agentName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
  const definition = {
    schemaVersion: "1.0",
    kind: "AgentDefinition",
    name: slug,
    declaredPermissions: derivedPermissions(versionConfig as never),
    config: versionConfig,
  } as PortableAgentDefinition;
  return portableDefinitionDigest(definition);
}

async function launch(): Promise<Browser> {
  const executablePath =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
  if (!existsSync(executablePath)) throw new Error(`Playwright chromium is unavailable at ${executablePath}`);
  const browser = await chromium.launch({ headless: true, executablePath });
  browsers.push(browser);
  return browser;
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

async function activeDeploymentId(): Promise<string> {
  const row = await db.one<{ deployment_id: string }>(
    `select deployment_id from environment_pointers where agent_id = $1 order by created_at desc limit 1`,
    [seededAgentId],
  );
  return row!.deployment_id;
}

let seededAgentId: string;
let v1DeploymentId: string;
let v1VersionId: string;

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
    principalId: "releaser-a",
    role: "user",
    grants: ["agents:read", "agents:write"],
    apiKey: "test-key-rel",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "builder-b",
    role: "user",
    grants: ["agents:read"],
    apiKey: "test-key-b2",
  });
  app = buildApp({ db, config, modelFactory: createDeterministicModelFactory() });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;

  const created = await request("POST", "/v1/agents", { name: "release-agent", config: v1Config });
  expect(created.status).toBe(200);
  seededAgentId = created.body.id;
  v1VersionId = created.body.versionId;
  const deployed = await request("POST", `/v1/agents/${seededAgentId}/deploy`, {});
  expect(deployed.status).toBe(200);
  v1DeploymentId = deployed.body.id;
  const v2 = await request("POST", `/v1/agents/${seededAgentId}/versions`, { config: v2Config });
  expect(v2.status).toBe(200);

  const activated = await request("POST", `/v1/agents/${seededAgentId}/activate`, { versionId: v1VersionId });
  expect(activated.status).toBe(201);

  const evidence = await request("POST", "/v1/release-evidence", {
    agentId: seededAgentId,
    definitionDigest: definitionDigestFor("release-agent", v2Config),
    suiteId: "smoke",
    testedAt: new Date().toISOString(),
    verdict: "passed",
    commitDigest: "a".repeat(64),
  });
  expect(evidence.status).toBe(201);
});

afterAll(async () => {
  for (const browser of browsers) await browser.close().catch(() => undefined);
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-45 deployment review and rollback console", () => {
  it("reviews, activates, rejects after a grant change, rolls back, pauses, and keeps builders read-only", async () => {
    const browser = await launch();
    try {
      const page = await browser.newPage();
      page.on("dialog", (dialog) => void dialog.accept());
      await page.goto(`${baseUrl}/ui?agent=${seededAgentId}`);
      await signIn(page, "test-key-rel");
      await page.waitForFunction(
        (shortId: string) =>
          document.querySelector("#releasePointer")?.textContent?.includes("Active deployment") &&
          document.querySelector("#releasePointer")?.textContent?.includes(shortId),
        v1DeploymentId.slice(0, 8),
        { timeout: 15_000 },
      );

      // Review v2: digests, bindings diff, evidence freshness, no blockers.
      await page.selectOption("#releaseVersionSelect", { label: "Version 2" });
      await page.click("#reviewRelease");
      await page.waitForFunction(
        () => document.querySelector("#releaseReviewMeta")?.textContent?.includes("Version 2"),
        null,
        { timeout: 15_000 },
      );
      await page.waitForFunction(
        () => document.querySelector("#releaseEvidence")?.textContent?.includes("passed"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.textContent("#releaseIssues")).toContain("No warnings or blockers");
      expect(await page.isEnabled("#activateRelease")).toBe(true);

      await page.click("#activateRelease");
      await page.waitForFunction(
        () => document.querySelector("#releaseStatus")?.textContent?.includes("Activated version 2"),
        null,
        { timeout: 15_000 },
      );
      const v2DeploymentId = await activeDeploymentId();
      expect(v2DeploymentId).not.toBe(v1DeploymentId);
      await page.waitForFunction(
        (deploymentId: string) =>
          document.querySelector("#releaseInvocation")?.hidden === false &&
          document.querySelector("#releaseInvocationCode")?.textContent?.includes(deploymentId),
        v2DeploymentId,
        { timeout: 15_000 },
      );

      // Grant change while the review is open: activation must be rejected
      // and the pointer must not move (headless comparison via DB pointer).
      await page.selectOption("#releaseVersionSelect", { label: "Version 1" });
      await page.click("#reviewRelease");
      await page.waitForFunction(
        () => document.querySelector("#releaseReviewMeta")?.textContent?.includes("Version 1"),
        null,
        { timeout: 15_000 },
      );
      await db.query(`update principals set grants = '[]'::jsonb where id = 'releaser-a'`);
      await page.click("#activateRelease");
      await page.waitForFunction(
        () => (document.querySelector("#releaseStatus")?.textContent || "").length > 0 &&
          !document.querySelector("#releaseStatus")?.textContent?.includes("Activating"),
        null,
        { timeout: 15_000 },
      );
      const rejectedStatus = await page.textContent("#releaseStatus");
      expect(rejectedStatus).not.toContain("Activated version");
      expect(await activeDeploymentId()).toBe(v2DeploymentId);
      await db.query(`update principals set grants = '["agents:read","agents:write"]'::jsonb where id = 'releaser-a'`);

      // Roll back to the v1 deployment from history (no definition editing).
      await page.click("#refreshRelease");
      await page.waitForFunction(
        () => document.querySelector("#releaseHistory")?.textContent?.includes("promoted"),
        null,
        { timeout: 15_000 },
      );
      const v1Row = page.locator("#releaseHistory .knowledge-document", {
        hasText: `deployment ${v1DeploymentId.slice(0, 8)}`,
      });
      await v1Row.getByRole("button", { name: "Roll back" }).click();
      await page.waitForFunction(
        () => document.querySelector("#releaseStatus")?.textContent?.includes("Rolled back"),
        null,
        { timeout: 15_000 },
      );
      expect(await activeDeploymentId()).toBe(v1DeploymentId);
      await page.waitForFunction(
        () => document.querySelector("#releaseHistory")?.textContent?.includes("rolled_back"),
        null,
        { timeout: 15_000 },
      );

      // Pause/resume halts and restores dispatch on the active deployment.
      await page.click("#pauseRelease");
      await page.waitForFunction(
        () => document.querySelector("#releasePointer")?.textContent?.includes("paused"),
        null,
        { timeout: 15_000 },
      );
      await page.click("#resumeRelease");
      await page.waitForFunction(
        () => document.querySelector("#releasePointer")?.textContent?.includes("running"),
        null,
        { timeout: 15_000 },
      );
      await page.close();

      // Builder with agents:read can review but activation is denied.
      const builderPage = await browser.newPage();
      builderPage.on("dialog", (dialog) => void dialog.accept());
      await builderPage.goto(`${baseUrl}/ui?agent=${seededAgentId}`);
      await signIn(builderPage, "test-key-b2");
      await builderPage.waitForFunction(
        () => document.querySelector("#releasePointer")?.textContent?.includes("Active deployment"),
        null,
        { timeout: 15_000 },
      );
      await builderPage.selectOption("#releaseVersionSelect", { label: "Version 2" });
      await builderPage.click("#reviewRelease");
      await builderPage.waitForFunction(
        () => document.querySelector("#releaseReviewMeta")?.textContent?.includes("Version 2"),
        null,
        { timeout: 15_000 },
      );
      await builderPage.click("#activateRelease");
      await builderPage.waitForFunction(
        () => (document.querySelector("#releaseStatus")?.textContent || "").length > 0 &&
          !document.querySelector("#releaseStatus")?.textContent?.includes("Activating"),
        null,
        { timeout: 15_000 },
      );
      const builderStatus = await builderPage.textContent("#releaseStatus");
      expect(builderStatus).not.toContain("Activated version");
      expect(await activeDeploymentId()).toBe(v1DeploymentId);
      await builderPage.close();
    } finally {
      await browser.close().catch(() => undefined);
    }
  }, 180_000);
});
