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

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for AGT-43 console UI tests");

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
  workerId: "draft-console-ui-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: "draft-console-ui-secrets-key-32ch",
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

async function seedAgent() {
  const created = await request("POST", "/v1/agents", {
    name: "draft-agent",
    config: {
      instructions: "Version one instructions.",
      model: { model: "deterministic" },
      limits: { maxTurns: 7 },
      contextPolicy: { keepRecentTokens: 2048 },
    },
  });
  expect(created.status).toBe(200);
  const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {});
  expect(deployed.status).toBe(200);
  return created.body.id as string;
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

function definitionDigestFor(agentName: string, versionConfig: Record<string, unknown>): string {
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
  app = buildApp({ db, config, modelFactory: createDeterministicModelFactory() });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  for (const browser of browsers) await browser.close().catch(() => undefined);
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-43 draft, playground and publish console flow", () => {
  it("edits and tests a draft without touching production, round-trips advanced settings, handles stale-tab conflicts and publishes with a matching digest", async () => {
    const agentId = await seedAgent();
    const browser = await launch();
    const page = await browser.newPage();
    page.on("dialog", (dialog) => void dialog.accept());
    try {
      await page.goto(`${baseUrl}/ui?agent=${agentId}`);
      await signIn(page, "test-key");
      await page.waitForSelector("#agentHome:not([hidden])", { timeout: 15_000 });
      await page.click("#configureAgent");
      await page.waitForSelector("#agentDialog[open]");
      await page.click('[data-agent-tab="draft"]');
      await page.waitForFunction(
        () => document.querySelector("#agentDraftMeta")?.textContent?.includes("No draft yet"),
        null,
        { timeout: 15_000 },
      );

      // Edit instructions + fallbacks, save draft: production must not move.
      await page.click('[data-agent-tab="basics"]');
      await page.fill("#instructions", "Version two instructions.");
      await page.fill("#agentFallbackModels", "fallback-a, fallback-b");
      await page.click('[data-agent-tab="draft"]');
      await page.click("#saveAgentDraft");
      await page.waitForFunction(
        () => document.querySelector("#agentDraftStatus")?.textContent?.includes("Draft saved"),
        null,
        { timeout: 15_000 },
      );

      const agentAfterSave = await request("GET", `/v1/agents/${agentId}`);
      expect(agentAfterSave.body.versions[0].config.instructions).toBe("Version one instructions.");
      expect(agentAfterSave.body.versions).toHaveLength(1);

      const drafts = await request("GET", `/v1/agent-drafts?agentId=${agentId}`);
      expect(drafts.body.drafts).toHaveLength(1);
      const draft = drafts.body.drafts[0];
      expect(draft.config.instructions).toBe("Version two instructions.");
      expect(draft.config.limits).toMatchObject({ maxTurns: 7 });
      expect(draft.config.contextPolicy).toMatchObject({ keepRecentTokens: 2048 });
      expect(draft.config.model.fallbacks).toEqual([{ model: "fallback-a" }, { model: "fallback-b" }]);

      // Playground fixture run: sandbox output, no production change.
      await page.fill("#draftTestPrompt", "Say hello from the playground");
      await page.click("#runDraftTest");
      await page.waitForFunction(
        () =>
          document.querySelector("#draftTestResult")?.textContent?.includes("deterministic:") &&
          document.querySelector("#draftTestStatus")?.textContent?.includes("completed"),
        null,
        { timeout: 20_000 },
      );
      const agentAfterTest = await request("GET", `/v1/agents/${agentId}`);
      expect(agentAfterTest.body.versions).toHaveLength(1);

      // Malformed YAML surfaces issues and leaves the form intact.
      await page.fill("#agentYaml", "kind: [broken");
      await page.click("#loadAgentYaml");
      await page.waitForFunction(
        () => (document.querySelector("#agentYamlStatus")?.textContent || "").length > 0,
        null,
        { timeout: 15_000 },
      );
      const yamlError = await page.textContent("#agentYamlStatus");
      expect(yamlError).not.toContain("Loaded into form");

      // YAML round-trip: show, edit instructions in YAML, load back, save.
      await page.click("#showAgentYaml");
      await page.waitForFunction(
        () => document.querySelector("#agentYaml")?.value?.includes("Version two instructions"),
        null,
        { timeout: 15_000 },
      );
      const shownYaml = await page.inputValue("#agentYaml");
      await page.fill("#agentYaml", shownYaml.replace("Version two instructions.", "Version three instructions."));
      await page.click("#loadAgentYaml");
      await page.waitForFunction(
        () => document.querySelector("#agentYamlStatus")?.textContent?.includes("Loaded into form"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.inputValue("#instructions")).toBe("Version three instructions.");
      await page.click("#saveAgentDraft");
      await page.waitForFunction(
        () => document.querySelector("#agentDraftStatus")?.textContent?.includes("Draft saved"),
        null,
        { timeout: 15_000 },
      );

      // Destination preflight surfaces a denied delegate as a blocker.
      const currentDraft = (await request("GET", `/v1/agent-drafts?agentId=${agentId}`)).body.drafts[0];
      const ghosted = {
        ...currentDraft.config,
        delegates: [{ agentId: "ghost-agent" }],
      };
      await page.fill("#agentYaml", JSON.stringify(ghosted, null, 2));
      await page.click("#loadAgentYaml");
      await page.waitForFunction(
        () => document.querySelector("#agentYamlStatus")?.textContent?.includes("Loaded into form"),
        null,
        { timeout: 15_000 },
      );
      await page.click("#runDraftPreflight");
      await page.waitForFunction(
        () => document.querySelector("#draftPreflightResult")?.textContent?.includes("DELEGATE_NOT_FOUND"),
        null,
        { timeout: 15_000 },
      );

      // Restore the real instructions (drops the ghost delegate on save),
      // then simulate a concurrent tab bumping the draft revision.
      await page.click('[data-agent-tab="basics"]');
      await page.fill("#instructions", "Local stale-tab edit.");
      await page.click('[data-agent-tab="draft"]');
      const raceBase = (await request("GET", `/v1/agent-drafts?agentId=${agentId}`)).body.drafts[0];
      const bumped = await request("PUT", `/v1/agent-drafts/${raceBase.id}`, {
        config: { ...raceBase.config, instructions: "Other tab edit." },
        revision: raceBase.revision,
      });
      expect(bumped.status).toBe(200);

      await page.click("#saveAgentDraft");
      await page.waitForSelector("#agentDraftConflict:not([hidden])", { timeout: 15_000 });
      expect(await page.textContent("#agentDraftConflictLocal")).toContain("Local stale-tab edit.");
      expect(await page.textContent("#agentDraftConflictServer")).toContain("Other tab edit.");

      // Keep local work as a new draft instead of losing it.
      await page.click("#saveAsNewDraft");
      await page.waitForFunction(
        () => document.querySelector("#agentDraftStatus")?.textContent?.includes("Saved as new draft"),
        null,
        { timeout: 15_000 },
      );

      // Capture the form digest, then publish; SDK-side digest must match.
      await page.click("#showAgentYaml");
      await page.waitForFunction(
        () => document.querySelector("#agentYamlStatus")?.textContent?.includes("digest"),
        null,
        { timeout: 15_000 },
      );
      const formDigestPrefix = (await page.textContent("#agentYamlStatus"))!.match(/digest ([0-9a-f]+)/)![1];

      await page.click("#publishAgentDraftBtn");
      await page.waitForFunction(
        () => document.querySelector("#agentDraftStatus")?.textContent?.includes("Published version"),
        null,
        { timeout: 20_000 },
      );

      const published = await request("GET", `/v1/agents/${agentId}`);
      expect(published.body.versions).toHaveLength(2);
      expect(published.body.versions[0].config.instructions).toBe("Local stale-tab edit.");
      expect(published.body.versions[0].config.limits).toMatchObject({ maxTurns: 7 });
      const sdkDigest = definitionDigestFor("draft-agent", published.body.versions[0].config);
      expect(sdkDigest.startsWith(formDigestPrefix)).toBe(true);
    } finally {
      await page.close().catch(() => undefined);
    }
  }, 180_000);
});
