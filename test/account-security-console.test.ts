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
if (!databaseUrl) throw new Error("DATABASE_URL is required for account security console tests");

let db: Database;
let app: FastifyInstance;
let baseUrl: string;
const browsers: Browser[] = [];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-accounts",
  principalId: "principal-admin",
  executionMode: "inline",
  model: { mode: "deterministic", apiKey: "", model: "deterministic" },
  workerId: "account-security-console-test",
  rateLimitPerMinute: 10_000,
  registrationMode: "open",
  ui: {
    enabled: true,
    sessionSecret: "account-security-console-session-secret-32chars",
    sessionTtlSeconds: 28_800,
    secureCookies: false,
  },
};

async function launch(): Promise<Browser> {
  const executablePath =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
  if (!existsSync(executablePath)) throw new Error(`Playwright chromium is unavailable at ${executablePath}`);
  const browser = await chromium.launch({ headless: true, executablePath });
  browsers.push(browser);
  return browser;
}

async function waitForWorkspace(page: Page) {
  await page.waitForFunction(
    () => document.querySelector("#status")?.textContent?.includes("signed in"),
    null,
    { timeout: 15_000 },
  );
  await page.waitForFunction(() => document.body.dataset.workspaceReady === "true", null, {
    timeout: 15_000,
  });
}

async function signInEmail(page: Page, email: string, password: string) {
  await page.goto(`${baseUrl}/ui`);
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click("#loginButton");
  await waitForWorkspace(page);
}

async function signInApiKey(page: Page, key: string) {
  await page.goto(`${baseUrl}/ui`);
  await page.click("#useApiKey");
  await page.fill("#apiKey", key);
  await page.click("#saveKey");
  await waitForWorkspace(page);
}

async function openAccountSettings(page: Page) {
  await page.click("#openSystem");
  await page.waitForSelector("#systemDialog[open]");
  await page.click("#tabAccount");
  await page.waitForSelector("#accountSection:not([hidden])");
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-accounts",
    tenantName: "Accounts",
    principalId: "principal-admin",
    role: "admin",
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

describe("Account & security settings", () => {
  it("shows the password form with eye toggles, handles errors, changes the password and signs out other sessions", async () => {
    const browser = await launch();
    const firstContext = await browser.newContext();
    const secondContext = await browser.newContext();
    const keyOnlyContext = await browser.newContext();
    const ownerPage = await firstContext.newPage();
    const otherPage = await secondContext.newPage();
    const keyOnlyPage = await keyOnlyContext.newPage();
    try {
      await ownerPage.goto(`${baseUrl}/ui`);
      await ownerPage.click("#showRegister");
      await ownerPage.fill("#registerName", "Owner");
      await ownerPage.fill("#registerEmail", "owner@example.com");
      await ownerPage.fill("#registerPassword", "old-password-123");
      await ownerPage.click("#registerButton");
      await waitForWorkspace(ownerPage);

      // Second browser session for the same account.
      await signInEmail(otherPage, "owner@example.com", "old-password-123");

      await openAccountSettings(ownerPage);
      expect(await ownerPage.isVisible("#accountPasswordForm")).toBe(true);
      expect(await ownerPage.isVisible("#accountPasswordUnavailable")).toBe(false);
      expect(await ownerPage.textContent("#accountSecurityIdentity")).toContain("owner@example.com");

      // Eye toggle reveals and hides the password without changing its value.
      await ownerPage.fill("#accountNewPassword", "new-password-456");
      expect(await ownerPage.getAttribute("#accountNewPassword", "type")).toBe("password");
      const newPasswordToggle = ownerPage.locator('.password-toggle[data-password-target="accountNewPassword"]');
      await newPasswordToggle.click();
      expect(await ownerPage.getAttribute("#accountNewPassword", "type")).toBe("text");
      expect(await newPasswordToggle.getAttribute("aria-pressed")).toBe("true");
      expect(await ownerPage.inputValue("#accountNewPassword")).toBe("new-password-456");
      await newPasswordToggle.click();
      expect(await ownerPage.getAttribute("#accountNewPassword", "type")).toBe("password");
      expect(await newPasswordToggle.getAttribute("aria-pressed")).toBe("false");

      // Wrong current password shows a clear error and leaves the password unchanged.
      await ownerPage.fill("#accountCurrentPassword", "wrong-current-password");
      await ownerPage.fill("#accountNewPassword", "new-password-456");
      await ownerPage.fill("#accountConfirmPassword", "new-password-456");
      await ownerPage.click("#changePasswordButton");
      await ownerPage.waitForFunction(
        () => document.querySelector("#accountPasswordStatus")?.textContent?.includes("Current password is incorrect"),
        null,
        { timeout: 15_000 },
      );
      const oldStillWorks = await app.inject({
        method: "POST",
        url: "/ui/login",
        payload: { email: "owner@example.com", password: "old-password-123" },
      });
      expect(oldStillWorks.statusCode).toBe(200);

      // Client-side validation for weak and mismatched confirmation.
      await ownerPage.fill("#accountCurrentPassword", "old-password-123");
      await ownerPage.fill("#accountNewPassword", "new-password-456");
      await ownerPage.fill("#accountConfirmPassword", "different-password-789");
      await ownerPage.click("#changePasswordButton");
      await ownerPage.waitForFunction(
        () => document.querySelector("#accountPasswordStatus")?.textContent?.includes("do not match"),
        null,
        { timeout: 5_000 },
      );
      await ownerPage.fill("#accountNewPassword", "short");
      await ownerPage.fill("#accountConfirmPassword", "short");
      await ownerPage.click("#changePasswordButton");
      await ownerPage.waitForFunction(
        () => document.querySelector("#accountPasswordStatus")?.textContent?.includes("at least 10 characters"),
        null,
        { timeout: 5_000 },
      );

      // Successful change clears fields, preserves this session and reports revoked sessions/keys.
      await ownerPage.fill("#accountCurrentPassword", "old-password-123");
      await ownerPage.fill("#accountNewPassword", "new-password-456");
      await ownerPage.fill("#accountConfirmPassword", "new-password-456");
      await ownerPage.click("#changePasswordButton");
      await ownerPage.waitForFunction(
        () => document.querySelector("#accountPasswordStatus")?.textContent?.includes("Password changed."),
        null,
        { timeout: 15_000 },
      );
      const statusText = String(await ownerPage.textContent("#accountPasswordStatus"));
      expect(statusText).toContain("other session");
      expect(statusText).toContain("login key");
      expect(await ownerPage.inputValue("#accountCurrentPassword")).toBe("");
      expect(await ownerPage.inputValue("#accountNewPassword")).toBe("");
      expect(await ownerPage.inputValue("#accountConfirmPassword")).toBe("");
      expect(await ownerPage.evaluate(() => document.body.textContent)).not.toContain("new-password-456");

      const ownerSession = await ownerPage.evaluate(async () => {
        const response = await fetch("/ui/session", { credentials: "same-origin" });
        return response.status;
      });
      expect(ownerSession).toBe(200);

      const otherStatuses = await Promise.all(
        secondContext.pages().map((page) =>
          page.evaluate(async () => (await fetch("/ui/session", { credentials: "same-origin" })).status),
        ),
      );
      expect(otherStatuses.every((status) => status === 401)).toBe(true);
      const oldLogin = await app.inject({
        method: "POST",
        url: "/ui/login",
        payload: { email: "owner@example.com", password: "old-password-123" },
      });
      expect(oldLogin.statusCode).toBe(401);

      // API-key-only operator session sees an explanatory note instead of the form.
      await signInApiKey(keyOnlyPage, "test-key");
      await openAccountSettings(keyOnlyPage);
      expect(await keyOnlyPage.isVisible("#accountPasswordForm")).toBe(false);
      expect(await keyOnlyPage.isVisible("#accountPasswordUnavailable")).toBe(true);
      expect(await keyOnlyPage.textContent("#accountPasswordUnavailable")).toContain("unavailable");
    } finally {
      await firstContext.close();
      await secondContext.close();
      await keyOnlyContext.close();
    }
  }, 120_000);
});
