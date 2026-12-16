import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { webhookSignature } from "../packages/core/src/webhooks.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for Developers UI tests");

let db: Database;
let app: FastifyInstance;
let baseUrl = "";
let mockServer: ReturnType<typeof createServer>;
let mockUrl = "";
const browsers: Browser[] = [];

interface UiHookRequest {
  eventId: string;
  eventType: string;
  keyId: string;
  signature: string;
  signatureValid: boolean;
  body: string;
  duplicate: boolean;
}

const secretsByKey = new Map<string, string>();
const requests: UiHookRequest[] = [];
const processed = new Set<string>();

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { mode: "deterministic", apiKey: "", model: "deterministic" },
  workerId: "developers-ui-worker",
  rateLimitPerMinute: 20_000,
  registrationMode: "invite",
  secretsKey: "developers-ui-secrets-key-32chars",
};

async function launch(): Promise<Browser> {
  const executablePath =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
  if (!existsSync(executablePath)) throw new Error(`Playwright chromium is unavailable at ${executablePath}`);
  const browser = await chromium.launch({ headless: true, executablePath });
  browsers.push(browser);
  return browser;
}

async function call(method: string, path: string, body?: unknown, key = "test-key") {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, body: payload as Record<string, any> };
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

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  mockServer = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const header = (name: string) => {
        const value = request.headers[name];
        return Array.isArray(value) ? value[0] ?? "" : String(value ?? "");
      };
      const keyId = header("x-kasitek-signature-key");
      const signature = header("x-kasitek-signature");
      const eventId = header("x-kasitek-event-id");
      const secret = secretsByKey.get(keyId);
      const duplicate = processed.has(eventId);
      if (!duplicate) processed.add(eventId);
      requests.push({
        eventId,
        eventType: header("x-kasitek-event-type"),
        keyId,
        signature,
        signatureValid: secret ? webhookSignature(secret, rawBody) === signature : false,
        body: rawBody,
        duplicate,
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ received: true, duplicate }));
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const address = mockServer.address() as { port: number };
  mockUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  secretsByKey.clear();
  requests.length = 0;
  processed.clear();
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
  app = buildApp({ db, config });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  for (const browser of browsers) await browser.close().catch(() => undefined);
  if (app) await app.close();
  if (mockServer) await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  if (db) await db.pool.end();
});

describe("AGT-60 Developers webhook console", () => {
  it("registers a signed endpoint with a reveal-once secret, tests delivery, replays the same event id, rotates the signing key and stops delivery when inactive", async () => {
    const browser = await launch();
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "test-key");
    await page.click("#openDevelopers");
    await page.waitForFunction(() => {
      const view = document.querySelector("#developerView") as HTMLElement | null;
      return Boolean(view && !view.hidden);
    });

    await page.fill("#whName", "ui-receiver");
    await page.fill("#whUrl", `${mockUrl}/ui-hook`);
    await page.fill("#whAllowedHosts", "127.0.0.1");
    await page.fill("#whEventFilters", "workflow.run.completed, workflow.approval.decided");
    await page.fill("#whMaxAttempts", "2");
    await page.fill("#whTimeoutMs", "1500");
    await page.fill("#whRetryBackoffMs", "50");
    await page.fill("#whDescription", "Developers UI receiver");
    await page.click("#whCreate");
    await waitForText(page, "#devStatus", "Webhook endpoint registered: ui-receiver");
    await page.waitForSelector("#whSecretPanel:not([hidden])", { timeout: 10_000 });
    const firstSecret = (await page.textContent("#whNewSecret")) as string;
    const firstKeyId = (await page.textContent("#whNewKeyId")) as string;
    expect(firstSecret).toMatch(/^whsec_/);
    expect(firstKeyId).toMatch(/^whk_/);
    secretsByKey.set(firstKeyId, firstSecret);

    const endpointId = (await page.evaluate(
      () => state.developers?.endpoints?.find((entry: any) => entry.name === "ui-receiver")?.id,
    )) as string;
    expect(endpointId).toBeTruthy();
    const endpointCard = page.locator(`[data-webhook-endpoint-id="${endpointId}"]`);
    await endpointCard.waitFor({ timeout: 10_000 });
    expect(await endpointCard.getAttribute("data-webhook-status")).toBe("active");
    const endpointText = await endpointCard.textContent();
    expect(endpointText).toContain("workflow.run.completed, workflow.approval.decided");
    expect(endpointText).toContain("2 attempt(s)");
    expect(endpointText).toContain(firstKeyId);
    expect(endpointText).toContain("127.0.0.1");
    // Secret is shown once and cleared from the DOM when dismissed.
    await page.click("#whSecretDismiss");
    expect(await page.locator("#whSecretPanel").isHidden()).toBe(true);
    expect(await page.textContent("#whNewSecret")).toBe("");
    const listed = await call("GET", "/v1/webhook-endpoints");
    expect(JSON.stringify(listed.body)).not.toContain(firstSecret);

    // Test delivery: receiver validates the signature on the exact transmitted body.
    await endpointCard.locator('[data-wh-action="test"]').click();
    await waitForText(page, "#devStatus", "Test delivery delivered: event evt_");
    const firstTest = requests.find((entry) => entry.eventType === "webhook.test");
    expect(firstTest).toBeTruthy();
    expect(firstTest!.signatureValid).toBe(true);
    expect(firstTest!.keyId).toBe(firstKeyId);
    const deliveryCard = page.locator(`[data-webhook-delivery-id][data-event-id="${firstTest!.eventId}"]`);
    await deliveryCard.waitFor({ timeout: 10_000 });
    expect(await deliveryCard.getAttribute("data-delivery-status")).toBe("delivered");
    const deliveryText = await deliveryCard.textContent();
    expect(deliveryText).toContain("webhook.test");
    expect(deliveryText).toContain("1/2");
    expect(deliveryText).toContain("HTTP 200");

    // Replay resends the same event ID/body to the receiver; receiver deduplicates it.
    await deliveryCard.locator("[data-wh-replay]").click();
    await waitForText(page, "#devStatus", "Replayed event evt_");
    await page.waitForFunction(
      (eventId) => {
        const card = document.querySelector(
          `[data-webhook-delivery-id][data-event-id="${eventId}"]`,
        );
        return Boolean(card && card.textContent?.includes("replays 1"));
      },
      firstTest!.eventId,
      { timeout: 10_000 },
    );
    const replayedRequests = requests.filter((entry) => entry.eventId === firstTest!.eventId);
    expect(replayedRequests).toHaveLength(2);
    expect(replayedRequests[0]!.body).toBe(replayedRequests[1]!.body);
    expect(replayedRequests.every((entry) => entry.signatureValid)).toBe(true);
    expect(replayedRequests[1]!.duplicate).toBe(true);
    expect(await page.textContent("#whDeliveryList")).toContain("round 1 attempt 1");

    // Rotate signing key: new secret is shown once and subsequent deliveries use the new key.
    await endpointCard.locator('[data-wh-action="rotate"]').click();
    await waitForText(page, "#devStatus", "Rotated signing key to whk_");
    await page.waitForSelector("#whSecretPanel:not([hidden])", { timeout: 10_000 });
    const secondSecret = (await page.textContent("#whNewSecret")) as string;
    const secondKeyId = (await page.textContent("#whNewKeyId")) as string;
    expect(secondSecret).toMatch(/^whsec_/);
    expect(secondKeyId).not.toBe(firstKeyId);
    expect(secondSecret).not.toBe(firstSecret);
    secretsByKey.set(secondKeyId, secondSecret);
    await page.click("#whSecretDismiss");
    expect(await page.textContent("#whNewSecret")).toBe("");
    const rotatedCard = page.locator(`[data-webhook-endpoint-id="${endpointId}"]`);
    await page.waitForFunction(
      ({ id, keyId }) => {
        const card = document.querySelector(`[data-webhook-endpoint-id="${id}"]`);
        return Boolean(card && card.textContent?.includes(keyId) && card.textContent?.includes("Previous key"));
      },
      { id: endpointId, keyId: secondKeyId },
      { timeout: 10_000 },
    );
    await rotatedCard.locator('[data-wh-action="test"]').click();
    await waitForText(page, "#devStatus", "Test delivery delivered: event evt_");
    const rotatedTest = [...requests].reverse().find((entry) => entry.eventType === "webhook.test");
    expect(rotatedTest).toBeTruthy();
    expect(rotatedTest!.keyId).toBe(secondKeyId);
    expect(rotatedTest!.signatureValid).toBe(true);

    // Inactive endpoint stops delivery and rejects test/replay with a safe error.
    const requestsBeforeDeactivate = requests.length;
    await page.locator(`[data-webhook-endpoint-id="${endpointId}"] [data-wh-action="deactivate"]`).click();
    await waitForText(page, "#devStatus", "Endpoint deactivated");
    await page.waitForFunction(
      (id) => {
        const card = document.querySelector(`[data-webhook-endpoint-id="${id}"]`);
        return card?.getAttribute("data-webhook-status") === "inactive";
      },
      endpointId,
      { timeout: 10_000 },
    );
    await page.locator(`[data-webhook-endpoint-id="${endpointId}"] [data-wh-action="test"]`).click();
    await page.waitForFunction(
      () => {
        const node = document.querySelector("#developersError") as HTMLElement | null;
        return Boolean(node && !node.hidden && node.textContent?.includes("ENDPOINT_INACTIVE"));
      },
      null,
      { timeout: 10_000 },
    );
    expect(requests.length).toBe(requestsBeforeDeactivate);
    await context.close();
  }, 90_000);
});
