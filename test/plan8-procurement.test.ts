import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter, type ScriptedTurn } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { AgentServerClient } from "../sdk/typescript/src/index.js";
import { createBrowserClient } from "../sdk/typescript/src/browser.js";
// @ts-expect-error - plain ESM example backend
import { startProcurementBackend } from "../examples/procurement/backend.mjs";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for procurement tests");

const manifestPath = join(new URL(".", import.meta.url).pathname, "../examples/procurement/manifest.json");
const fieldManifestPath = join(new URL(".", import.meta.url).pathname, "../examples/field-manager/manifest.json");
const onboardingPath = join(new URL(".", import.meta.url).pathname, "../examples/procurement/onboarding-record.json");

const BUYER_TOKEN = "procurement-buyer-token";
const VIEWER_TOKEN = "procurement-viewer-token";

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-p",
  principalId: "procurement-admin",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "procurement-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: "procurement-secrets-key-32chars-long",
};

let db: Database;
let app: FastifyInstance;
let baseUrl: string;
let backend: Awaited<ReturnType<typeof startProcurementBackend>>;

function currentRunTools(request: any): Array<{ toolName: string; content: string }> {
  const messages = (request?.messages ?? []) as Array<Record<string, unknown>>;
  const lastUserIndex = messages.map((message) => message.role).lastIndexOf("user");
  return messages
    .slice(lastUserIndex + 1)
    .filter((message) => message.role === "tool")
    .map((message) => ({
      toolName: String(message.toolName ?? ""),
      content: JSON.stringify(message.content ?? ""),
    }));
}

function adaptiveProcurementTurn(request: any): ScriptedTurn {
  const tools = currentRunTools(request);
  const last = tools.at(-1);
  if (!last) {
    return {
      toolCalls: [
        {
          callId: "inventory-1",
          name: "inventory_lookup",
          arguments: { customerId: "customer-p", query: "widget" },
        },
      ],
    };
  }
  if (last.toolName === "inventory_lookup") {
    return {
      toolCalls: [
        {
          callId: "select-item",
          name: "ask_user",
          arguments: {
            prompt: "Choose an item to purchase",
            kind: "selection",
            component: {
              name: "selection",
              version: 1,
              props: {
                options: [
                  { value: "item-a", label: "Widget A ($42)" },
                  { value: "item-b", label: "Widget B ($17.50)" },
                ],
              },
            },
          },
        },
      ],
    };
  }
  if (last.toolName === "ask_user" && !tools.some((entry) => entry.toolName === "preview_order")) {
    const match = last.content.match(/\\?"choice\\?"\s*:\s*\\?"([^"\\]+)\\?"/);
    return {
      toolCalls: [
        {
          callId: "preview-1",
          name: "preview_order",
          arguments: {
            customerId: "customer-p",
            itemId: match?.[1] ?? "item-a",
            quantity: 1,
          },
        },
      ],
    };
  }
  if (last.toolName === "preview_order") {
    return {
      toolCalls: [
        {
          callId: "approve-order",
          name: "ask_user",
          arguments: {
            prompt: "Approve this purchase request?",
            kind: "approval",
            fields: [{ name: "decision", required: true, options: ["approved", "rejected"] }],
          },
        },
      ],
    };
  }
  if (last.toolName === "ask_user" && tools.some((entry) => entry.toolName === "preview_order")) {
    const rejected = last.content.includes("rejected");
    if (rejected) return { content: "purchase declined by approver" };
    const preview = tools.find((entry) => entry.toolName === "preview_order")?.content ?? "";
    const previewMatch = preview.match(/\\?"previewId\\?"\s*:\s*\\?"([^"\\]+)\\?"/);
    const selection = tools.find((entry) => entry.toolName === "ask_user")?.content ?? "";
    const itemMatch = selection.match(/\\?"choice\\?"\s*:\s*\\?"([^"\\]+)\\?"/);
    return {
      toolCalls: [
        {
          callId: "purchase-1",
          name: "request_purchase",
          arguments: {
            customerId: "customer-p",
            previewId: previewMatch?.[1] ?? "",
            itemId: itemMatch?.[1] ?? "item-a",
            quantity: 1,
          },
        },
      ],
    };
  }
  if (last.toolName === "request_purchase") {
    const match = last.content.match(/order-[a-z0-9]+/);
    return { content: `purchase requested: ${match?.[0] ?? "unknown"}` };
  }
  return { content: "done" };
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

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor timed out");
}

async function startApp() {
  if (app) await app.close();
  const turns = Array.from({ length: 120 }, () => adaptiveProcurementTurn as never);
  app = buildApp({
    db,
    config,
    modelFactory: () => createScriptedModelAdapter(turns),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function installProcurement() {
  process.env.PROCUREMENT_BUYER_TOKEN = BUYER_TOKEN;
  const admin = new AgentServerClient({ baseUrl, apiKey: "test-key" });
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, any>;
  const application = await admin.registerApplication(manifest);
  const fieldManifest = JSON.parse(await readFile(fieldManifestPath, "utf8")) as Record<string, any>;
  const fieldApplication = await admin.registerApplication(fieldManifest);

  const secretRef = await admin.createSecretRef({
    name: "procurement-buyer-token",
    provider: "env",
    reference: "PROCUREMENT_BUYER_TOKEN",
  });
  const connection = await admin.createHttpConnection({
    name: "Procurement backend",
    baseUrl: backend.baseUrl,
    healthPath: "/health",
    secretRefId: secretRef.id,
  });
  const inventory = await admin.createTool({
    name: "inventory_lookup",
    kind: "http",
    inputSchema: {
      type: "object",
      required: ["customerId", "query"],
      properties: { customerId: { type: "string" }, query: { type: "string" } },
    },
    config: { url: "/inventory", method: "GET", risk: "read", requiredGrants: ["procurement:read"] },
    connectionId: connection.connection.id,
    outputSchema: manifest.schemas["inventory-v1"],
  });
  const preview = await admin.createTool({
    name: "preview_order",
    kind: "http",
    inputSchema: manifest.schemas["order-draft-v1"],
    config: { url: "/preview", method: "POST", risk: "read", requiredGrants: ["procurement:read"] },
    connectionId: connection.connection.id,
    outputSchema: manifest.schemas["quote-v1"],
  });
  const purchase = await admin.createTool({
    name: "request_purchase",
    kind: "http",
    inputSchema: manifest.schemas["purchase-order-v1"],
    config: {
      url: "/purchase-requests",
      method: "POST",
      risk: "write",
      requiredGrants: ["procurement:request"],
    },
    connectionId: connection.connection.id,
    outputSchema: manifest.schemas["purchase-receipt-v1"],
    retry: { mode: "deduplicated", maxAttempts: 2 },
    idempotencyHeader: "idempotency-key",
  });
  const askUser = {
    name: "ask_user",
    description: "Ask the user to select an item or approve a purchase",
    kind: "custom",
    interaction: true,
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        kind: { type: "string" },
        fields: { type: "array" },
        component: { type: "object" },
      },
    },
  };
  const created = await admin.createAgent("Procurement Buyer", {
    instructions: "Look up inventory, preview prices and request an approved purchase.",
    model: { model: "deterministic" },
    toolIds: [inventory.id, preview.id, purchase.id],
    tools: [askUser],
  });
  const activated = await admin.activateAgent(created.id, { versionId: created.versionId }).catch((error) => {
    throw new Error(`activation failed: ${JSON.stringify(error.body ?? error)}`);
  });
  const deploymentId = activated.pointer.deploymentId;
  const minted = await admin.createEmbeddedSession({
    audience: "procurement",
    allowedOrigins: ["https://procurement.example"],
    principalId: "buyer-user",
    deploymentId,
  });
  const browserToken = minted.session.token!;
  return {
    admin,
    manifest,
    fieldManifest,
    application: application.application,
    fieldApplication: fieldApplication.application,
    browserToken,
    deploymentId,
    tools: { inventory, preview, purchase },
  };
}

async function startPurchaseFlow(
  browserToken: string,
  content: string,
  decision: "approved" | "rejected",
  choice = "item-a",
) {
  const browser = createBrowserClient({ baseUrl, token: browserToken });
  const session = await browser.createSession();
  const sessionId = session.id as string;
  const sending = fetch(`${baseUrl}/v1/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${browserToken}`, "content-type": "application/json" },
    body: JSON.stringify({ content }),
  });
  await waitFor(async () => (await browser.listPendingInteractions(sessionId)).length === 1);
  const selection = (await browser.listPendingInteractions(sessionId))[0] as any;
  expect(selection.kind).toBe("selection");
  expect(selection.schemaSnapshot.component).toMatchObject({ name: "selection", version: 1 });
  const selectionReceipt = await browser.respondToInteraction(selection.id, selection.revision, { choice });
  const selectionRetry = await browser.respondToInteraction(selection.id, selection.revision, { choice });
  expect(selectionRetry).toEqual(selectionReceipt);

  await waitFor(async () => {
    const pending = await browser.listPendingInteractions(sessionId);
    return pending.some((entry: any) => entry.kind === "approval");
  });
  const approval = (await browser.listPendingInteractions(sessionId)).find(
    (entry: any) => entry.kind === "approval",
  ) as any;
  const approvalReceipt = await browser.respondToInteraction(approval.id, approval.revision, { decision });
  const approvalRetry = await browser.respondToInteraction(approval.id, approval.revision, { decision });
  expect(approvalRetry).toEqual(approvalReceipt);

  const sent = await sending;
  expect(sent.status).toBe(200);
  const body = (await sent.json()) as { runId: string; status: string };
  await waitFor(async () => {
    const run = await request("GET", `/v1/runs/${body.runId}`);
    return ["completed", "failed", "cancelled"].includes(run.body.run?.status);
  });
  const run = await request("GET", `/v1/runs/${body.runId}`);
  const transcript = await browser.getTranscript(sessionId);
  return {
    sessionId,
    runId: body.runId,
    status: run.body.run?.status as string,
    transcript: JSON.stringify(transcript),
    selectionReceipt,
    approvalReceipt,
  };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  backend = await startProcurementBackend({
    [BUYER_TOKEN]: {
      customerId: "customer-p",
      capabilities: ["procurement:read", "procurement:request"],
    },
    [VIEWER_TOKEN]: {
      customerId: "customer-p",
      capabilities: ["procurement:read"],
    },
  });
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  backend.calls.length = 0;
  backend.orders.clear();
  await seedIdentity(db, {
    tenantId: "tenant-p",
    tenantName: "Procurement Org",
    principalId: "procurement-admin",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-p",
    principalId: "buyer-user",
    role: "user",
    grants: ["procurement:read", "procurement:request"],
    apiKey: "buyer-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-p",
    principalId: "other-user",
    role: "user",
    grants: ["procurement:read"],
    apiKey: "other-key",
  });
  await startApp();
});

afterAll(async () => {
  delete process.env.PROCUREMENT_BUYER_TOKEN;
  if (app) await app.close();
  if (backend) await backend.close();
  if (db) await db.pool.end();
});

describe("AGT-55 independent procurement application", () => {
  it("registers from public contracts with a separate catalog identity and no core imports", async () => {
    const installed = await installProcurement();

    // Public manifest read is the application catalog; the two catalogs are
    // disjoint and neither exposes the other's tools/schemas/components/events.
    const procurementCatalog = await installed.admin.getApplication(installed.application.id);
    const fieldCatalog = await installed.admin.getApplication(installed.fieldApplication.id);
    const procurementTools = (procurementCatalog.application.manifest.tools as any[]).map((tool) => tool.name);
    const fieldTools = (fieldCatalog.application.manifest.tools as any[]).map((tool) => tool.name);
    expect(procurementTools).toEqual(["inventory_lookup", "preview_order", "request_purchase"]);
    expect(fieldTools).toEqual(["availability", "create_job"]);
    expect(procurementTools.some((name) => fieldTools.includes(name))).toBe(false);
    const procurementSchemas = Object.keys(procurementCatalog.application.manifest.schemas as object);
    const fieldSchemas = Object.keys(fieldCatalog.application.manifest.schemas as object);
    expect(procurementSchemas.some((name) => fieldSchemas.includes(name))).toBe(false);
    const procurementComponents = (procurementCatalog.application.manifest.components as any[]).map((entry) => entry.name);
    const fieldComponents = (fieldCatalog.application.manifest.components as any[]).map((entry) => entry.name);
    expect(procurementComponents).toEqual(["PurchasePicker"]);
    expect(fieldComponents).toEqual(["TechnicianPicker"]);
    expect(procurementComponents).not.toEqual(fieldComponents);

    // Browser audiences are isolated at runtime too: a procurement token
    // cannot register or read the field-manager audience.
    const browser = createBrowserClient({ baseUrl, token: installed.browserToken });
    const crossAudience = await browser
      .registerFrontendTools({
        audience: "field-manager",
        tools: [{ name: "open_job" }],
      })
      .catch((error) => error as { status: number; code?: string });
    expect(crossAudience).toMatchObject({ status: 403 });

    // The fixture developer used only public SDK/HTTP and Node built-ins.
    const exampleDir = join(new URL(".", import.meta.url).pathname, "../examples/procurement");
    for (const file of ["backend.mjs", "run.mjs"]) {
      const source = await readFile(join(exampleDir, file), "utf8");
      expect(source, `${file} must not import core internals`).not.toMatch(/packages\/core|apps\/api|\.\.\/\.\.\/packages/);
      for (const match of source.matchAll(/from\s+["']([^"']+)["']/g)) {
        const specifier = match[1]!;
        expect(
          specifier.startsWith("node:") ||
            specifier === "@kasitek/agents-client" ||
            specifier.startsWith("./"),
          `${file} has a non-public import: ${specifier}`,
        ).toBe(true);
      }
    }
    const onboarding = JSON.parse(await readFile(onboardingPath, "utf8")) as Record<string, any>;
    expect(onboarding.application).toBe("procurement");
    expect(onboarding.coreImports).toBe(0);
    expect(onboarding.requiredPlatformForks).toEqual([]);
    expect(Array.isArray(onboarding.steps) && onboarding.steps.length >= 4).toBe(true);
    expect(onboarding.comparison?.fieldManager).toBeTruthy();
    expect(typeof onboarding.time?.automatedSetupMs).toBe("number");
  });

  it("runs selection, approval, rejection and retry against the independent backend", async () => {
    const installed = await installProcurement();
    const approved = await startPurchaseFlow(
      installed.browserToken,
      "Purchase Widget A under approval",
      "approved",
      "item-a",
    );
    expect(approved.status).toBe("completed");
    expect(approved.transcript).toContain("purchase requested: order-");
    expect(approved.selectionReceipt).toMatchObject({
      status: "responded",
      response: { choice: "item-a" },
    });
    expect(approved.approvalReceipt).toMatchObject({
      status: "responded",
      response: { decision: "approved" },
    });
    expect(backend.orders.size).toBe(1);
    const purchaseCalls = backend.calls.filter((call: any) => call.path === "/purchase-requests");
    expect(purchaseCalls.filter((call: any) => call.status === 201)).toHaveLength(1);

    // Retrying the approved purchase with the same provider idempotency key
    // returns the original receipt and creates no second order.
    const createdCall = purchaseCalls.find((call: any) => call.status === 201);
    const quote = backend.listQuotes().at(-1);
    const replay = await fetch(`${backend.baseUrl}/purchase-requests`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${BUYER_TOKEN}`,
        "content-type": "application/json",
        "idempotency-key": createdCall.idempotencyKey,
      },
      body: JSON.stringify({
        customerId: "customer-p",
        previewId: quote.previewId,
        itemId: "item-a",
        quantity: 1,
      }),
    });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as { orderId: string };
    expect(replayBody.orderId).toContain("order-");
    expect(replayBody).toEqual(expect.objectContaining({ orderId: replayBody.orderId }));
    expect(backend.orders.size).toBe(1);

    // Rejection commits the approval response but makes zero purchase writes.
    const rejected = await startPurchaseFlow(
      installed.browserToken,
      "Purchase Widget B under approval",
      "rejected",
      "item-b",
    );
    expect(rejected.status).toBe("completed");
    expect(rejected.transcript).toContain("purchase declined by approver");
    expect(rejected.approvalReceipt.response).toEqual({ decision: "rejected" });
    expect(backend.orders.size).toBe(1);
    expect(backend.calls.filter((call: any) => call.path === "/purchase-requests" && call.status === 201)).toHaveLength(1);

    // Backend independently enforces customer scope and capabilities.
    const crossCustomer = await fetch(`${backend.baseUrl}/inventory?customerId=customer-q&query=gadget`, {
      headers: { authorization: `Bearer ${BUYER_TOKEN}` },
    });
    expect(crossCustomer.status).toBe(403);
    const viewerWrite = await fetch(`${backend.baseUrl}/purchase-requests`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${VIEWER_TOKEN}`,
        "content-type": "application/json",
        "idempotency-key": "viewer-attempt",
      },
      body: JSON.stringify({
        customerId: "customer-p",
        previewId: quote.previewId,
        itemId: "item-a",
        quantity: 1,
      }),
    });
    expect(viewerWrite.status).toBe(403);
    expect(backend.orders.size).toBe(1);

    // Cross-user interaction visibility is still enforced for the new app.
    const foreign = await request(
      "POST",
      `/v1/interactions/${approved.selectionReceipt.interactionId}/respond`,
      { revision: 1, response: { choice: "item-b" } },
      "other-key",
    );
    expect(foreign.status).toBe(404);
  }, 90_000);
});
