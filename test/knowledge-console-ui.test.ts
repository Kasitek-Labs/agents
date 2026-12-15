import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  createKnowledgeService,
  type KnowledgeService,
} from "../packages/core/src/knowledge/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for AGT-44 console UI tests");

let db: Database;
let app: FastifyInstance;
let knowledge: KnowledgeService;
let baseUrl: string;
let storageDir: string;
const browsers: Browser[] = [];

function serverConfig(): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { mode: "deterministic", apiKey: "", model: "deterministic" },
    workerId: "knowledge-console-ui-worker",
    rateLimitPerMinute: 10_000,
    registrationMode: "invite",
    secretsKey: "knowledge-console-ui-secrets-32",
    publicBaseUrl: "https://example.test",
    knowledge: {
      storage: { backend: "local", dir: storageDir },
      embedding: {
        provider: "deterministic",
        model: "deterministic-1536",
        dimensions: 1536,
        batchSize: 16,
        concurrency: 2,
        maxRetries: 1,
        maxInputTokens: 8191,
      },
      chunkSize: 120,
      chunkOverlap: 20,
      maxFileBytes: 5_000_000,
      allowedMimeTypes: ["text/markdown", "text/plain", "application/json"],
      reranker: { provider: "lexical", timeoutMs: 1000 },
      cache: { ttlMs: 0, maxEntries: 0 },
      redaction: { enabled: false, pii: false, secrets: false },
      citationMode: "document",
      maxSearchLimit: 20,
      indexBackend: "pgvector",
    },
  } as ServerConfig;
}

async function request(method: string, url: string, payload?: unknown, key = "test-key") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function createKb(name: string) {
  const response = await request("POST", "/v1/knowledge-bases", { name });
  expect(response.status).toBe(201);
  return response.body.knowledgeBase.id as string;
}

async function upload(kbId: string, filename: string, content: string) {
  const session = await request("POST", `/v1/knowledge-bases/${kbId}/upload-sessions`, {
    filename,
    mimeType: "text/markdown",
    sizeBytes: Buffer.byteLength(content),
  });
  expect(session.status).toBe(201);
  const sessionId = session.body.uploadSession.id as string;
  const put = await app.inject({
    method: "PUT",
    url: `/v1/knowledge-bases/${kbId}/upload-sessions/${sessionId}`,
    payload: Buffer.from(content),
    headers: { authorization: "Bearer test-key", "content-type": "application/octet-stream" },
  });
  expect(put.statusCode).toBe(204);
  const complete = await request("POST", `/v1/knowledge-bases/${kbId}/upload-sessions/${sessionId}/complete`, {});
  expect(complete.status).toBe(201);
  await knowledge.processJob(complete.body.job.id);
  const document = await knowledge.getDocument("tenant-a", kbId, complete.body.document.id);
  return document!.id;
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

async function openPreview(page: Page, agentId: string, kbName: string) {
  await page.goto(`${baseUrl}/ui?agent=${agentId}`);
  await page.waitForFunction(() => document.body.dataset.workspaceReady === "true", null, {
    timeout: 15_000,
  });
  await page.waitForSelector("#configureAgent:not([disabled])", { timeout: 15_000 });
  await page.click("#configureAgent");
  await page.waitForSelector("#agentDialog[open]");
  await page.click('[data-agent-tab="knowledge"]');
  const row = page.locator(".knowledge-document", { hasText: kbName }).first();
  await row.getByRole("button", { name: "Preview" }).click();
  await page.waitForSelector("#knowledgePreviewDialog[open]");
}

async function previewSearch(page: Page, query: string) {
  await page.fill("#knowledgePreviewQuery", query);
  await page.click("#knowledgePreviewSearchButton");
}

let vaultKbId: string;
let guideKbId: string;
let agentId: string;
let secretDocId: string;

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  storageDir = await mkdtemp(join(tmpdir(), "kasitek-knowledge-console-"));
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
    principalId: "principal-a2",
    role: "user",
    grants: [],
    apiKey: "test-key-a2",
  });
  const cfg = serverConfig();
  knowledge = createKnowledgeService(db, cfg, { workerId: "knowledge-console-ui-test" });
  app = buildApp({ db, config: cfg, modelFactory: createDeterministicModelFactory(), knowledge });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;

  vaultKbId = await createKb("Vault");
  guideKbId = await createKb("Guide");
  secretDocId = await upload(vaultKbId, "secret.md", "# Vault\n\nThe vaultterm procedure is restricted.");
  await upload(guideKbId, "guide.md", "# Guide\n\nThe publicterm guide is open to everyone.");
  await db.query(`update knowledge_documents set acl = $2::jsonb where id = $1`, [
    secretDocId,
    JSON.stringify({ principals: ["principal-a2"] }),
  ]);

  const created = await request("POST", "/v1/agents", {
    name: "kb-agent",
    config: {
      instructions: "Use the attached knowledge.",
      model: { model: "deterministic" },
      knowledgeBaseIds: [vaultKbId, guideKbId],
    },
  });
  expect(created.status).toBe(200);
  agentId = created.body.id;
  const deployed = await request("POST", `/v1/agents/${agentId}/deploy`, {});
  expect(deployed.status).toBe(200);
});

afterAll(async () => {
  for (const browser of browsers) await browser.close().catch(() => undefined);
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-44 knowledge assignments with ACL checks", () => {
  it("shows only authorized sources in preview, opens citation artifacts with a grant, and honors retention revocation", async () => {
    const capabilities = await request("GET", "/v1/capabilities");
    expect(capabilities.body.memory).toEqual({ enabled: false });

    const browser = await launch();
    try {
      // Principal A is outside the Vault ACL: no document, no evidence.
      const adminPage = await browser.newPage();
      await adminPage.goto(`${baseUrl}/ui`);
      await signIn(adminPage, "test-key");
      await openPreview(adminPage, agentId, "Vault");
      await adminPage.waitForFunction(
        () => document.querySelector("#knowledgePreviewDocuments")?.textContent?.includes("can access"),
        null,
        { timeout: 15_000 },
      );
      expect(await adminPage.textContent("#knowledgePreviewDocuments")).not.toContain("secret.md");
      await previewSearch(adminPage, "vaultterm");
      await adminPage.waitForFunction(
        () => document.querySelector("#knowledgePreviewResults")?.textContent?.includes("No evidence"),
        null,
        { timeout: 15_000 },
      );
      await adminPage.close();

      // Principal A2 is authorized: document, snippet, citation artifact.
      const page = await browser.newPage();
      await page.goto(`${baseUrl}/ui`);
      await signIn(page, "test-key-a2");
      await openPreview(page, agentId, "Vault");
      await page.waitForFunction(
        () => document.querySelector("#knowledgePreviewDocuments")?.textContent?.includes("secret.md"),
        null,
        { timeout: 15_000 },
      );
      await previewSearch(page, "vaultterm");
      await page.waitForFunction(
        () => document.querySelector("#knowledgePreviewResults")?.textContent?.includes("Citations"),
        null,
        { timeout: 15_000 },
      );
      expect(await page.textContent("#knowledgePreviewResults")).toContain("vaultterm procedure");

      const popupPromise = page.waitForEvent("popup", { timeout: 15_000 });
      await page.getByRole("button", { name: "Open artifact" }).first().click();
      const popup = await popupPromise;
      const download = await popup.waitForEvent("download", { timeout: 15_000 });
      expect(download.suggestedFilename()).toContain("secret");

      // Retention: expire the document, then confirm it disappears from
      // search and is badged expired; clearing restores visibility.
      const docRow = page.locator("#knowledgePreviewDocuments .knowledge-document", { hasText: "secret.md" }).first();
      await docRow.locator("input[type='date']").fill("2000-01-01");
      await docRow.getByRole("button", { name: "Set expiry" }).click();
      await page.waitForFunction(
        () => document.querySelector("#knowledgePreviewDocuments")?.textContent?.includes("Expiry saved"),
        null,
        { timeout: 15_000 },
      );
      await page.waitForFunction(
        () => document.querySelector("#knowledgePreviewDocuments")?.textContent?.includes("expired"),
        null,
        { timeout: 15_000 },
      );
      await previewSearch(page, "vaultterm");
      await page.waitForFunction(
        () => document.querySelector("#knowledgePreviewResults")?.textContent?.includes("No evidence"),
        null,
        { timeout: 15_000 },
      );

      const expiredRow = page.locator("#knowledgePreviewDocuments .knowledge-document", { hasText: "secret.md" }).first();
      await expiredRow.getByRole("button", { name: "Clear expiry" }).click();
      await page.waitForFunction(
        () => document.querySelector("#knowledgePreviewDocuments")?.textContent?.includes("no expiry"),
        null,
        { timeout: 15_000 },
      );
      await previewSearch(page, "vaultterm");
      await page.waitForFunction(
        () => document.querySelector("#knowledgePreviewResults")?.textContent?.includes("Citations"),
        null,
        { timeout: 15_000 },
      );
      await page.close();
    } finally {
      await browser.close().catch(() => undefined);
    }
  }, 180_000);

  it("surfaces failed indexing with a working reindex action", async () => {
    await db.query(`update knowledge_documents set status = 'error', error = 'synthetic parse failure' where id = $1`, [
      secretDocId,
    ]);
    const browser = await launch();
    try {
      const page = await browser.newPage();
      await page.goto(`${baseUrl}/ui`);
      await signIn(page, "test-key-a2");
      await openPreview(page, agentId, "Vault");
      await page.waitForFunction(
        () => document.querySelector("#knowledgePreviewDocuments")?.textContent?.includes("synthetic parse failure"),
        null,
        { timeout: 15_000 },
      );
      const docRow = page.locator("#knowledgePreviewDocuments .knowledge-document", { hasText: "secret.md" }).first();
      await docRow.getByRole("button", { name: "Reindex" }).click();
      await page.waitForFunction(
        () => document.querySelector("#knowledgePreviewDocuments")?.textContent?.includes("Reindex queued"),
        null,
        { timeout: 15_000 },
      );

      const job = await db.one<{ id: string }>(
        `select id from knowledge_jobs where document_id = $1 order by created_at desc limit 1`,
        [secretDocId],
      );
      expect(job).toBeTruthy();
      await knowledge.processJob(job!.id);

      await page.click("#knowledgePreviewCloseButton");
      await openPreview(page, agentId, "Vault");
      await page.waitForFunction(
        () =>
          document.querySelector("#knowledgePreviewDocuments")?.textContent?.includes("ready") &&
          !document.querySelector("#knowledgePreviewDocuments")?.textContent?.includes("synthetic parse failure"),
        null,
        { timeout: 15_000 },
      );
      await page.close();
    } finally {
      await browser.close().catch(() => undefined);
    }
  }, 180_000);
});
