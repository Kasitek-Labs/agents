import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import { getProviderCredential } from "../packages/core/src/providers.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for applications console UI tests");

const SECRETS_KEY = "applications-ui-secrets-key-32chars";
let db: Database;
let app: FastifyInstance;
let baseUrl: string;
let mockServer: ReturnType<typeof createServer>;
let mockBaseUrl = "";
let failListTools = false;
const browsers: Browser[] = [];

let mockTools = [
  {
    name: "list_jobs",
    title: "list_jobs",
    description: "List jobs",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { mode: "deterministic", apiKey: "", model: "deterministic" },
  workerId: "applications-ui-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: SECRETS_KEY,
  mcp: {
    enabled: true,
    catalogueEnabled: true,
    allowPrivateUrls: true,
    requestTimeoutMs: 5_000,
    maxConnectionsPerTenant: 10,
    discoveryCacheTtlMs: 60_000,
  },
};

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function mockJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function startMockServer(): Promise<void> {
  mockServer = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/models") {
      mockJson(response, { data: [{ id: "mock-model" }] });
      return;
    }
    if (url.pathname === "/health") {
      mockJson(response, { ok: true });
      return;
    }
    if (url.pathname === "/mcp" && request.method === "POST") {
      const raw = await readBody(request);
      let message: { id?: string | number; method?: string; params?: { protocolVersion?: string } };
      try {
        message = JSON.parse(raw) as typeof message;
      } catch {
        mockJson(response, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        return;
      }
      if (message.method === "initialize") {
        response.setHeader("mcp-session-id", "applications-ui-session");
        mockJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
            capabilities: { tools: {} },
            serverInfo: { name: "mock-mcp-applications-ui", version: "1.0.0" },
          },
        });
        return;
      }
      if (message.method === "notifications/initialized") {
        response.writeHead(202);
        response.end();
        return;
      }
      if (message.method === "tools/list") {
        if (failListTools) {
          mockJson(response, {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32603, message: "mock discovery failure" },
          });
          return;
        }
        mockJson(response, { jsonrpc: "2.0", id: message.id, result: { tools: mockTools } });
        return;
      }
      mockJson(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: "ok" }], isError: false },
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  return new Promise((resolve) => {
    mockServer.listen(0, "127.0.0.1", () => {
      const address = mockServer.address() as { port: number };
      mockBaseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
}

async function request(method: string, url: string, payload?: unknown, key = "test-key") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function fixtureManifest(): Promise<Record<string, any>> {
  const path = join(new URL(".", import.meta.url).pathname, "../examples/field-manager/manifest.json");
  return JSON.parse(await readFile(path, "utf8")) as Record<string, any>;
}

async function seedWorkspace() {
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
  const provider = await request("PUT", "/v1/providers", {
    provider: "openai",
    baseUrl: mockBaseUrl,
    model: "mock-model",
    apiKey: "sk_ui_marker_provider_1",
  });
  expect(provider.status).toBe(200);
  const manifest = await fixtureManifest();
  const registered = await request("POST", "/v1/applications", { manifest });
  expect(registered.status).toBe(201);
  const mcp = await request("POST", "/v1/mcp/connections", {
    name: "Field MCP",
    serverUrl: `${mockBaseUrl}/mcp`,
    authType: "none",
  });
  expect(mcp.status).toBe(201);
  const materialized = await db.one<{ id: string }>(
    `select id from tools where connection_id = $1 and tenant_id = 'tenant-a'`,
    [mcp.body.connection.id],
  );
  const agent = await request("POST", "/v1/agents", {
    name: "field-agent",
    config: {
      instructions: "Use field tools.",
      model: { model: "deterministic" },
      toolIds: [materialized!.id],
    },
  });
  expect(agent.status).toBe(200);
  const deployed = await request("POST", `/v1/agents/${agent.body.id}/deploy`, {});
  expect(deployed.status).toBe(200);
  return { mcpConnectionId: mcp.body.connection.id as string, applicationId: registered.body.application.id as string };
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

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await startMockServer();
});

afterAll(async () => {
  for (const browser of browsers) await browser.close().catch(() => undefined);
  if (app) await app.close();
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  if (db) await db.pool.end();
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  failListTools = false;
  mockTools = [
    {
      name: "list_jobs",
      title: "list_jobs",
      description: "List jobs",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
    },
  ];
  app = buildApp({
    db,
    config,
    modelFactory: createDeterministicModelFactory(),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
});

describe("AGT-41 application detail and discovery review", () => {
  it("shows pinned manifest detail, validates registrations in-page and hides write surfaces from builders", async () => {
    const seeded = await seedWorkspace();
    const browser = await launch();
    try {
      const page = await browser.newPage();
      await page.goto(`${baseUrl}/ui?view=applications`);
      await signIn(page, "test-key");
      await page.waitForSelector("#applicationsView:not([hidden])");
      await page.waitForSelector(".application-item");
      expect(await page.textContent("#applicationsList")).toContain("field@1.0.0");

      await page.click(".application-item");
      await page.waitForFunction(
        () => document.querySelector("#applicationMeta")?.textContent?.includes("Pinned version 1.0.0"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.textContent("#applicationMeta")).toContain("Owner tenant-a");
      expect(await page.textContent("#applicationTools")).toContain("availability");
      expect(await page.textContent("#applicationTools")).toContain("create_job");
      expect(await page.textContent("#applicationAffected")).toContain("field-agent");

      await page.fill("#applicationManifest", "{not json");
      await page.click("#applicationValidate");
      await page.waitForFunction(
        () => document.querySelector("#applicationValidationErrors")?.textContent?.includes("not valid JSON"),
        null,
        { timeout: 15_000 },
      );

      const invalid = await fixtureManifest();
      invalid.tools[0].input = "missing-schema-v9";
      await page.fill("#applicationManifest", JSON.stringify(invalid));
      await page.click("#applicationValidate");
      await page.waitForFunction(
        () => document.querySelector("#applicationValidationErrors")?.textContent?.includes("/tools/0/input"),
        null,
        { timeout: 15_000 },
      );

      const valid = await fixtureManifest();
      valid.version = "1.0.1";
      valid.description = "Registered from the console.";
      await page.fill("#applicationManifest", JSON.stringify(valid));
      await page.click("#applicationRegister");
      await page.waitForFunction(
        () => document.querySelector("#applicationsList")?.textContent?.includes("field@1.0.1"),
        null,
        { timeout: 15_000 },
      );

      const builderPage = await browser.newPage();
      await builderPage.goto(`${baseUrl}/ui?view=applications&application=${seeded.applicationId}`);
      await signIn(builderPage, "builder-key");
      await builderPage.waitForFunction(
        () => document.querySelector("#applicationMeta")?.textContent?.includes("Pinned version"),
        null,
        { timeout: 15_000 },
      );
      expect(await builderPage.isVisible("#applicationRegisterCard")).toBe(false);
      expect(await builderPage.isVisible("#applicationDisable")).toBe(false);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("reviews a staged MCP diff, accepts selected capabilities only and preserves the snapshot on failed refresh", async () => {
    const seeded = await seedWorkspace();
    const browser = await launch();
    try {
      const page = await browser.newPage();
      await page.goto(`${baseUrl}/ui?view=applications`);
      await signIn(page, "test-key");
      await page.waitForSelector("#applicationsView:not([hidden])");
      await page.waitForFunction(
        (id) => (document.querySelector("#discoveryConnectionSelect") as HTMLSelectElement)?.value === id,
        seeded.mcpConnectionId,
        { timeout: 15_000 },
      );
      await page.waitForFunction(
        () => document.querySelector("#discoveryAcceptedTools")?.textContent?.includes("list_jobs"),
        null,
        { timeout: 15_000 },
      );
      const acceptedBefore = await page.textContent("#discoveryAcceptedTools");

      mockTools = [
        {
          name: "list_jobs",
          title: "list_jobs",
          description: "List jobs",
          inputSchema: {
            type: "object",
            required: ["customerId"],
            properties: { customerId: { type: "string" } },
          },
          annotations: { readOnlyHint: true },
        },
        {
          name: "delete_job",
          title: "delete_job",
          description: "Delete a job",
          inputSchema: { type: "object", properties: { jobId: { type: "string" } } },
          annotations: { destructiveHint: true },
        },
      ];
      await page.click("#discoveryRefresh");
      await page.waitForFunction(
        () => document.querySelector("#discoveryDiff")?.textContent?.includes("delete_job"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.textContent("#discoveryDiff")).toContain("changed (incompatible)");
      expect(await page.textContent("#discoveryAffected")).toContain("field-agent");
      expect(await page.textContent("#discoveryAcceptedTools")).toContain("list_jobs");
      expect(await page.textContent("#discoveryAcceptedTools")).not.toContain("delete_job");

      // Accept only the added tool; the incompatible change stays unaccepted.
      await page.uncheck('[data-discovery-name="list_jobs"]');
      await page.click("#discoveryAcceptSelected");
      await page.waitForFunction(
        () => document.querySelector("#discoveryAcceptedTools")?.textContent?.includes("delete_job"),
        null,
        { timeout: 15_000 },
      );
      const acceptedAfter = await page.textContent("#discoveryAcceptedTools");
      const beforeLine = acceptedBefore!.match(/list_jobs — read — [0-9a-f]+/)?.[0];
      expect(beforeLine).toBeTruthy();
      expect(acceptedAfter).toContain(beforeLine!);
      expect(acceptedAfter).toContain("delete_job");

      failListTools = true;
      await page.click("#discoveryRefresh");
      await page.waitForFunction(
        () => document.querySelector("#discoveryError")?.textContent?.includes("previous accepted snapshot"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.textContent("#discoveryAcceptedTools")).toContain("delete_job");
      failListTools = false;

      const builderPage = await browser.newPage();
      await builderPage.goto(`${baseUrl}/ui?view=applications`);
      await signIn(builderPage, "builder-key");
      await builderPage.waitForFunction(
        () => document.querySelector("#discoveryAcceptedTools")?.textContent?.includes("list_jobs"),
        null,
        { timeout: 15_000 },
      );
      expect(await builderPage.isVisible("#discoveryAcceptSelected")).toBe(false);
      expect(await builderPage.isVisible("#discoveryAcceptAll")).toBe(false);
    } finally {
      await app.close();
    }
  }, 90_000);
});

describe("AGT-42 connection catalog", () => {
  it("shows availability without secrets, tests and rotates credentials, and creates HTTP connections", async () => {
    const seeded = await seedWorkspace();
    const browser = await launch();
    try {
      const page = await browser.newPage();
      await page.goto(baseUrl + "/ui");
      await signIn(page, "test-key");
      await page.click("#openSystem");
      await page.click("#tabConnections");
      await page.waitForFunction(
        () => document.querySelector("#connectionsList")?.textContent?.includes("Available"),
        null,
        { timeout: 15_000 },
      );
      const catalogText = await page.textContent("#connectionsList");
      expect(catalogText).toContain("provider");
      expect(catalogText).not.toContain("sk_ui_marker_provider_1");
      expect(await page.evaluate(() => document.body.innerText)).not.toContain("sk_ui_marker_provider_1");

      const providerRow = page.locator('[data-connection-id="provider:default"]');
      await providerRow.locator('[data-action="test"]').click();
      await page.waitForFunction(
        () => document.querySelector("#connectionsStatusMsg")?.textContent?.includes("succeeded"),
        null,
        { timeout: 15_000 },
      );

      await providerRow.locator('[data-action="rotate"]').click();
      await providerRow.locator('input[type="password"]').fill("sk_ui_rotated_1");
      await providerRow.locator('button:has-text("Stage, test and rotate")').click();
      await page.waitForFunction(
        () => document.querySelector("#connectionsStatusMsg")?.textContent?.includes("Credential rotated"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.evaluate(() => document.body.innerText)).not.toContain("sk_ui_rotated_1");
      expect((await getProviderCredential(db, "tenant-a", SECRETS_KEY))?.apiKey).toBe("sk_ui_rotated_1");

      await page.fill("#httpConnectionName", "UI Backend");
      await page.fill("#httpBaseUrl", mockBaseUrl);
      await page.fill("#httpHealthPath", "/health");
      await page.click("#httpConnectionCreate");
      await page.waitForFunction(
        () => document.querySelector("#httpConnectionsList")?.textContent?.includes("UI Backend"),
        null,
        { timeout: 15_000 },
      );

      await db.query(`update mcp_connections set status = 'needs_auth' where id = $1`, [seeded.mcpConnectionId]);
      await page.click("#tabAdvanced");
      await page.click("#tabConnections");
      await page.waitForFunction(
        () => document.querySelector("#connectionsList")?.textContent?.includes("Needs authorization"),
        null,
        { timeout: 15_000 },
      );
      const reconnect = page.locator('[data-connection-id^="mcp:"] [data-action="reconnect"]');
      expect(await reconnect.count()).toBe(1);
      expect(await reconnect.first().evaluate((el) => !(el as HTMLButtonElement).hidden)).toBe(true);

      const builderPage = await browser.newPage();
      await builderPage.goto(baseUrl + "/ui");
      await signIn(builderPage, "builder-key");
      await builderPage.click("#openSystem");
      await builderPage.click("#tabConnections");
      await builderPage.waitForFunction(
        () => document.querySelector("#connectionsList")?.textContent?.includes("Available"),
        null,
        { timeout: 15_000 },
      );
      expect(await builderPage.locator('[data-action="rotate"]:visible').count()).toBe(0);
      expect(await builderPage.locator('[data-action="test"]:visible').count()).toBe(0);
      expect(await builderPage.evaluate(() => document.body.innerText)).not.toContain("sk_ui_rotated_1");
    } finally {
      await app.close();
    }
  }, 90_000);
});
