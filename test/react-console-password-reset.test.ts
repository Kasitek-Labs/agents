import { existsSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createAccount } from "../packages/core/src/accounts.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for password reset UI tests");

let db: Database;
let browser: Browser;
let app: FastifyInstance;
let baseUrl = "";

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
    workerId: "react-console-password-reset",
    rateLimitPerMinute: 20_000,
    registrationMode: "invite",
    publicBaseUrl: "http://127.0.0.1:3100",
    secretsKey: "react-console-password-reset-secrets-32",
    passwordResetDebugReturnLink: true,
    ui: {
      enabled: true,
      sessionSecret: "react-console-password-reset-session-32",
      sessionTtlSeconds: 28_800,
      secureCookies: false,
    },
  };
}

async function launch(): Promise<Browser> {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
  if (!existsSync(executablePath)) throw new Error(`Playwright chromium is unavailable at ${executablePath}`);
  return chromium.launch({ headless: true, executablePath });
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

describe("React console password reset flow", () => {
  it("shows Forgot password, sends a debug link, resets the password and signs in", async () => {
    await createAccount(db, {
      tenantId: "tenant-a",
      email: "reset-ui@example.com",
      password: "old-password-123",
      displayName: "Reset Operator",
      role: "admin",
    });
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    const page = await context.newPage();
    try {
      await page.goto(`${baseUrl}/ui`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Sign in" }).waitFor();

      // Invalid sign-in errors stay readable without request UUID noise.
      await page.locator('input[type="email"]').fill("reset-ui@example.com");
      await page.locator("#auth-password").fill("wrong-password-123");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      const loginError = page.getByRole("alert").filter({ hasText: "Invalid email or password" });
      await loginError.waitFor();
      const errorText = await loginError.innerText();
      expect(errorText).not.toContain("request ");
      expect(errorText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);

      await page.getByRole("button", { name: "Forgot password?" }).click();
      await page.getByRole("heading", { name: "Reset your password" }).waitFor();
      await page.locator('input[type="email"]').fill("reset-ui@example.com");
      await page.getByRole("button", { name: "Send reset link" }).click();
      await page
        .getByText("If an account exists for that email, a reset link is on its way.")
        .waitFor({ timeout: 10_000 });
      const debugLink = page.getByRole("link", { name: "Open reset link" });
      await debugLink.waitFor();
      const href = await debugLink.getAttribute("href");
      const token = new URL(href!).searchParams.get("token");
      expect(token).toBeTruthy();

      await page.goto(`${baseUrl}/ui/reset-password?token=${encodeURIComponent(token!)}`, {
        waitUntil: "domcontentloaded",
      });
      await page.getByRole("heading", { name: "Choose a new password" }).waitFor();
      await page.locator("#reset-password").fill("new-password-456");
      await page.locator("#reset-password-confirm").fill("new-password-456");
      await page.getByRole("button", { name: "Set new password" }).click();

      await page.getByRole("heading", { name: "Sign in" }).waitFor({ timeout: 10_000 });
      await page
        .getByText("Password updated. Sign in with your new password.")
        .waitFor();
      await page.locator('input[type="email"]').fill("reset-ui@example.com");
      await page.locator("#auth-password").fill("new-password-456");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.getByRole("heading", { level: 1, name: "Overview" }).waitFor({ timeout: 15_000 });
    } finally {
      await context.close();
    }
  });

  it("shows the invalid-link state when the token is missing and lets the user return to sign in", async () => {
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    const page = await context.newPage();
    try {
      await page.goto(`${baseUrl}/ui/reset-password`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Reset link invalid" }).waitFor();
      await page.getByRole("button", { name: "Back to sign in" }).click();
      await page.getByRole("heading", { name: "Sign in" }).waitFor();
    } finally {
      await context.close();
    }
  });
});
