import { existsSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for governance UI tests");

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
  workerId: "governance-ui-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: "governance-ui-secrets-key-32chars",
};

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

async function keyStatus(secret: string): Promise<number> {
  const response = await fetch(`${baseUrl}/v1/agents`, {
    headers: { authorization: `Bearer ${secret}` },
  });
  return response.status;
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
    principalId: "user-a",
    role: "user",
    grants: [],
    apiKey: "test-key-user",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "builder-b",
    role: "user",
    grants: ["agents:read"],
    apiKey: "test-key-b2",
  });
  await db.query(
    `insert into user_accounts(id, tenant_id, principal_id, email, display_name, password_hash, role, status)
     values ('acct-user-a', 'tenant-a', 'user-a', 'user-a@example.test', 'User A', 'unused-test-hash', 'user', 'active')`,
  );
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

describe("AGT-49 governance console", () => {
  it("provisions scoped keys with reveal-once secrets, validates reach, rotates, revokes, and audits redacted", async () => {
    const browser = await launch();
    try {
      const page = await browser.newPage();
      await page.goto(`${baseUrl}/ui`);
      await signIn(page, "test-key");
      await page.click("#openSystem");
      await page.waitForSelector("#systemDialog[open]");
      await page.click("#tabGovernance");
      await page.waitForFunction(
        () => document.querySelector("#govKeyPrincipal")?.options.length === 3,
        null,
        { timeout: 15_000 },
      );

      await page.fill("#govKeyLabel", "dev-laptop");
      await page.selectOption("#govKeyPrincipal", "user-a");
      await page.check('input.gov-grant[value="agents:read"]');
      await page.click("#govCreateKey");
      await page.waitForFunction(
        () => {
          const reveal = document.querySelector("#govKeyReveal") as HTMLElement | null;
          const input = document.querySelector("#govKeyRevealInput") as HTMLInputElement | null;
          return Boolean(reveal && !reveal.hidden && input?.value?.startsWith("sk_"));
        },
        null,
        { timeout: 15_000 },
      );
      const firstSecret = await page.inputValue("#govKeyRevealInput");
      expect(firstSecret).toMatch(/^sk_/);
      expect(await keyStatus(firstSecret)).toBe(200);

      await page.click("#govKeyRevealDismiss");
      await page.waitForFunction(
        () => {
          const input = document.querySelector("#govKeyRevealInput") as HTMLInputElement | null;
          return input?.value === "";
        },
        null,
        { timeout: 15_000 },
      );
      const afterDismiss = await page.evaluate(() => document.body.innerText);
      expect(afterDismiss).not.toContain(firstSecret);

      const listText = await page.textContent("#govKeysList");
      expect(listText).toContain("dev-laptop");
      expect(listText).toContain("agents:read");

      await page.getByRole("button", { name: "Validate reach" }).first().click();
      await page.waitForFunction(
        () => document.querySelector("#govKeyReach")?.textContent?.includes("canActivateDeployments"),
        null,
        { timeout: 15_000 },
      );
      const reach = await page.textContent("#govKeyReach");
      expect(reach).toContain("✓ canReadAgents");
      expect(reach).toContain("✗ canActivateDeployments");

      await page.getByRole("button", { name: "Rotate" }).first().click();
      await page.waitForFunction(
        () => {
          const reveal = document.querySelector("#govKeyReveal") as HTMLElement | null;
          const input = document.querySelector("#govKeyRevealInput") as HTMLInputElement | null;
          return Boolean(reveal && !reveal.hidden && input?.value?.startsWith("sk_"));
        },
        null,
        { timeout: 15_000 },
      );
      const rotatedSecret = await page.inputValue("#govKeyRevealInput");
      expect(rotatedSecret).not.toBe(firstSecret);
      expect(await keyStatus(firstSecret)).toBe(401);
      expect(await keyStatus(rotatedSecret)).toBe(200);
      await page.click("#govKeyRevealDismiss");

      await page.getByRole("button", { name: "Revoke" }).first().click();
      // The rotate confirmation already contains the word "revoked", so poll
      // the credential itself rather than the status line.
      const deadline = Date.now() + 15_000;
      let lastStatus = 0;
      while (Date.now() < deadline) {
        lastStatus = await keyStatus(rotatedSecret);
        if (lastStatus === 401) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(lastStatus).toBe(401);

      // Role assignments list the seeded account.
      expect(await page.textContent("#govUsersList")).toContain("User A");

      // Audit filter shows key lifecycle events without any secret material.
      await page.fill("#govAuditAction", "api_key.create");
      await page.click("#govAuditLoad");
      await page.waitForFunction(
        () => document.querySelector("#govAuditList")?.textContent?.includes("api_key.create"),
        null,
        { timeout: 15_000 },
      );
      const auditText = await page.textContent("#govAuditList");
      expect(auditText).not.toMatch(/sk_[a-f0-9]{16,}/);

      // Quickstarts carry placeholders only.
      expect(await page.textContent("#govQuickstartCurl")).toContain("YOUR_SCOPED_TOKEN");
      expect(await page.textContent("#govQuickstartSdk")).toContain("YOUR_SCOPED_TOKEN");
      await page.close();

      // Non-admin builders do not see the governance tab.
      const builderPage = await browser.newPage();
      await builderPage.goto(`${baseUrl}/ui`);
      await signIn(builderPage, "test-key-b2");
      await builderPage.click("#openSystem");
      await builderPage.waitForSelector("#systemDialog[open]");
      expect(await builderPage.isVisible("#tabGovernance")).toBe(false);
      await builderPage.close();
    } finally {
      await browser.close().catch(() => undefined);
    }
  }, 180_000);
});
