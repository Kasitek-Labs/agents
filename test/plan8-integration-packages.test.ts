import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter, type ScriptedTurn } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { AgentServerClient, type AgentServerError } from "../sdk/typescript/src/index.js";
// @ts-expect-error - plain ESM example backend
import { startProcurementBackend } from "../examples/procurement/backend.mjs";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for integration package tests");

const manifestPath = join(new URL(".", import.meta.url).pathname, "../examples/procurement/manifest.json");
const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "a-key",
  tenantId: "tenant-a",
  principalId: "admin-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "integration-package-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: "integration-packages-secret-32chars",
};

let db: Database;
let app: FastifyInstance;
let baseUrl: string;
let backendA: Awaited<ReturnType<typeof startProcurementBackend>>;
let backendB: Awaited<ReturnType<typeof startProcurementBackend>>;

function currentTools(request: any): Array<{ toolName: string; content: string }> {
  const messages = (request?.messages ?? []) as Array<Record<string, unknown>>;
  const lastUserIndex = messages.map((message) => message.role).lastIndexOf("user");
  return messages
    .slice(lastUserIndex + 1)
    .filter((message) => message.role === "tool")
    .map((message) => ({ toolName: String(message.toolName ?? ""), content: JSON.stringify(message.content) }));
}

function packageTurn(request: any): ScriptedTurn {
  const tools = currentTools(request);
  if (tools.length === 0) {
    return {
      toolCalls: [
        {
          callId: "inventory-package-1",
          name: "inventory_lookup",
          arguments: { customerId: "customer-p", query: "widget" },
        },
      ],
    };
  }
  return { content: "inventory checked from installed package" };
}

async function startApp() {
  if (app) await app.close();
  const turns = Array.from({ length: 80 }, () => packageTurn as never);
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter(turns) });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function expectApiError(promise: Promise<unknown>, status: number, code: string) {
  const error = (await promise.then(
    () => undefined,
    (caught) => caught,
  )) as AgentServerError | undefined;
  expect(error, `expected ${status} ${code}`).toBeTruthy();
  expect(error?.status, JSON.stringify(error?.body)).toBe(status);
  expect(error?.code).toBe(code);
  return error!;
}

async function setupSampleTenant() {
  process.env.PACK_TENANT_A_TOKEN = "pack-a-token";
  process.env.PACK_TENANT_B_TOKEN = "pack-b-token";
  const adminA = new AgentServerClient({ baseUrl, apiKey: "a-key" });
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, any>;
  const application = await adminA.registerApplication(manifest);
  const secretA = await adminA.createSecretRef({
    name: "pack-a-token",
    provider: "env",
    reference: "PACK_TENANT_A_TOKEN",
  });
  const connectionA = await adminA.createHttpConnection({
    name: "Procurement A",
    baseUrl: backendA.baseUrl,
    healthPath: "/health",
    secretRefId: secretA.id,
  });
  const inventory = await adminA.createTool({
    name: "inventory_lookup",
    kind: "http",
    inputSchema: manifest.schemas["inventory-query-v1"],
    config: { url: "/inventory", method: "GET", risk: "read", requiredGrants: ["procurement:read"] },
    connectionId: connectionA.connection.id,
    outputSchema: manifest.schemas["inventory-v1"],
  });
  const preview = await adminA.createTool({
    name: "preview_order",
    kind: "http",
    inputSchema: manifest.schemas["order-draft-v1"],
    config: { url: "/preview", method: "POST", risk: "read", requiredGrants: ["procurement:read"] },
    connectionId: connectionA.connection.id,
    outputSchema: manifest.schemas["quote-v1"],
  });
  const purchase = await adminA.createTool({
    name: "request_purchase",
    kind: "http",
    inputSchema: manifest.schemas["purchase-order-v1"],
    config: {
      url: "/purchase-requests",
      method: "POST",
      risk: "write",
      requiredGrants: ["procurement:request"],
    },
    connectionId: connectionA.connection.id,
    outputSchema: manifest.schemas["purchase-receipt-v1"],
    retry: { mode: "deduplicated", maxAttempts: 2 },
    idempotencyHeader: "idempotency-key",
  });
  const workflowDefinition = {
    schemaVersion: "1.0",
    id: "procurement-flow",
    title: "Procurement flow",
    description: "Look up inventory before completing the procurement request.",
    entry: "lookup",
    steps: [
      { id: "lookup", kind: "tool", tool: "inventory_lookup", title: "Look up inventory" },
      { id: "done", kind: "complete", title: "Done" },
    ],
    edges: [{ from: "lookup", to: "done", on: "success" }],
  };
  const workflow = await adminA.createWorkflow({ name: "procurement-flow", definition: workflowDefinition });
  await adminA.publishWorkflow(String(workflow.workflow.id), { expectedRevision: 1 });
  const buyer = await adminA.createAgent("buyer", {
    instructions: "Look up inventory and request approved purchases.",
    model: { model: "deterministic" },
    toolIds: [inventory.id, preview.id, purchase.id],
  });
  const viewer = await adminA.createAgent("viewer", {
    instructions: "Look up inventory prices only.",
    model: { model: "deterministic" },
    toolIds: [inventory.id],
  });
  const exported = await adminA.exportIntegrationPackage({
    applicationId: application.application.id,
    workflowId: String(workflow.workflow.id),
    agentIds: [buyer.id, viewer.id],
  });
  return {
    adminA,
    application: application.application,
    connectionA: connectionA.connection,
    tools: { inventory, preview, purchase },
    workflow,
    agents: { buyer, viewer },
    exported,
  };
}

async function installCleanTenantConnection() {
  const adminB = new AgentServerClient({ baseUrl, apiKey: "b-key" });
  const secretB = await adminB.createSecretRef({
    name: "pack-b-token",
    provider: "env",
    reference: "PACK_TENANT_B_TOKEN",
  });
  const connectionB = await adminB.createHttpConnection({
    name: "Procurement B",
    baseUrl: backendB.baseUrl,
    healthPath: "/health",
    secretRefId: secretB.id,
  });
  return { adminB, connectionB: connectionB.connection };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  process.env.PACK_TENANT_A_TOKEN = "pack-a-token";
  process.env.PACK_TENANT_B_TOKEN = "pack-b-token";
  backendA = await startProcurementBackend({
    "pack-a-token": { customerId: "customer-p", capabilities: ["procurement:read", "procurement:request"] },
  });
  backendB = await startProcurementBackend({
    "pack-b-token": { customerId: "customer-p", capabilities: ["procurement:read", "procurement:request"] },
  });
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  backendA.calls.length = 0;
  backendA.orders.clear();
  backendB.calls.length = 0;
  backendB.orders.clear();
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Sample Tenant A",
    principalId: "admin-a",
    role: "admin",
    grants: ["*"],
    apiKey: "a-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Clean Tenant B",
    principalId: "admin-b",
    role: "admin",
    grants: ["*"],
    apiKey: "b-key",
  });
  await startApp();
});

afterAll(async () => {
  delete process.env.PACK_TENANT_A_TOKEN;
  delete process.env.PACK_TENANT_B_TOKEN;
  if (app) await app.close();
  if (backendA) await backendA.close();
  if (backendB) await backendB.close();
  if (db) await db.pool.end();
});

describe("AGT-57 portable integration packages and templates", () => {
  it("exports a sanitized package, requires review/acceptance, installs into a clean tenant with its own connection, and blocks breaking updates", async () => {
    const sample = await setupSampleTenant();
    expect(sample.exported.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(sample.exported.package).toMatchObject({
      schemaVersion: "1.0",
      kind: "IntegrationPackage",
      name: "procurement",
      version: "1.0.0",
      manifest: expect.objectContaining({ name: "procurement" }),
      workflow: expect.objectContaining({ id: "procurement-flow" }),
      uiContracts: expect.objectContaining({
        components: expect.any(Array),
        clientTools: expect.any(Array),
        events: expect.any(Array),
      }),
      setup: expect.objectContaining({
        instructions: expect.any(String),
        connections: [{ ref: "procurement-backend", kind: "http" }],
      }),
    });
    expect((sample.exported.package.agents as any[]).map((agent) => agent.name).sort()).toEqual(["buyer", "viewer"]);
    const buyerPackage = (sample.exported.package.agents as any[]).find((agent) => agent.name === "buyer");
    expect(buyerPackage.declaredPermissions).toContain("procurement:read");
    expect(buyerPackage.declaredPermissions).toContain("procurement:request");
    expect(buyerPackage.config.toolRefs).toEqual(["inventory_lookup", "preview_order", "request_purchase"]);
    expect(buyerPackage.config.toolIds).toBeUndefined();

    // No tenant data, live credentials, local ids or inherited grants in the bundle.
    const serialized = JSON.stringify(sample.exported.package);
    expect(serialized).not.toContain("tenant-a");
    expect(serialized).not.toContain("tenant-b");
    expect(serialized).not.toContain(sample.connectionA.id);
    expect(serialized).not.toContain(sample.tools.inventory.id);
    expect(serialized).not.toContain("pack-a-token");
    expect(serialized).not.toContain("PACK_TENANT_A_TOKEN");
    expect(serialized).not.toContain("sk_");
    expect(serialized).not.toContain("Bearer ");
    expect(serialized).not.toMatch(/"grants"\s*:/);

    const { adminB, connectionB } = await installCleanTenantConnection();
    const validated = await adminB.validateIntegrationPackage(sample.exported.package);
    expect(validated).toMatchObject({ valid: true, digest: sample.exported.digest, errors: [] });

    // Explicit refusal of a declared permission creates no resources.
    const refused = await expectApiError(
      adminB.installIntegrationPackage({
        package: sample.exported.package,
        connections: { "procurement-backend": { connectionId: connectionB.id } },
        acceptedTools: ["inventory_lookup", "preview_order", "request_purchase"],
        acceptedPermissions: ["procurement:read"],
      }),
      403,
      "PACKAGE_GRANT_REFUSED",
    );
    expect(refused.status).toBe(403);
    expect((await adminB.listApplications()).applications).toEqual([]);
    expect((await adminB.listAgents()).agents).toEqual([]);
    expect((await adminB.listWorkflows()).workflows).toEqual([]);
    expect((await adminB.listIntegrationPackageInstalls()).installs).toEqual([]);

    // The destination tenant must bind its own connection.
    await expectApiError(
      adminB.installIntegrationPackage({
        package: sample.exported.package,
        connections: {},
        acceptedTools: ["inventory_lookup", "preview_order", "request_purchase"],
        acceptedPermissions: ["procurement:read", "procurement:request"],
      }),
      400,
      "CONNECTION_BINDING_REQUIRED",
    );
    await expectApiError(
      adminB.installIntegrationPackage({
        package: sample.exported.package,
        connections: { "procurement-backend": { connectionId: connectionB.id } },
        acceptedTools: ["inventory_lookup"],
        acceptedPermissions: ["procurement:read", "procurement:request"],
      }),
      409,
      "TOOL_ACCEPTANCE_REQUIRED",
    );

    const installed = await adminB.installIntegrationPackage({
      package: sample.exported.package,
      connections: { "procurement-backend": { connectionId: connectionB.id } },
      acceptedTools: ["inventory_lookup", "preview_order", "request_purchase"],
      acceptedPermissions: ["procurement:read", "procurement:request"],
    });
    expect(installed.application).toMatchObject({ name: "procurement", version: "1.0.0" });
    expect(installed.workflow).toMatchObject({ name: "procurement-flow", publishedRevision: 1 });
    expect(installed.tools.map((tool) => tool.name).sort()).toEqual([
      "inventory_lookup",
      "preview_order",
      "request_purchase",
    ]);
    expect(installed.tools.every((tool) => tool.created)).toBe(true);
    expect(installed.agents.map((agent) => agent.name).sort()).toEqual(["buyer", "viewer"]);
    expect(installed.agents.every((agent) => agent.created)).toBe(true);
    expect(installed).toMatchObject({
      acceptedTools: ["inventory_lookup", "preview_order", "request_purchase"],
      acceptedPermissions: ["procurement:read", "procurement:request"],
      connections: { "procurement-backend": connectionB.id },
    });
    const installs = await adminB.listIntegrationPackageInstalls();
    expect(installs.installs).toHaveLength(1);
    expect(installs.installs[0]).toMatchObject({
      package: { name: "procurement", version: "1.0.0", digest: sample.exported.digest },
      revision: 1,
      applicationId: installed.application.id,
    });

    // Tools are bound to tenant B's own managed connection, not tenant A's.
    for (const createdTool of installed.tools) {
      const detail = await adminB.getTool(createdTool.id);
      expect(detail.tool.httpConnectionId).toBe(connectionB.id);
      expect(detail.tool.httpConnectionId).not.toBe(sample.connectionA.id);
    }

    // Both packaged agents can be activated/deployed without source edits.
    const buyerAgent = installed.agents.find((agent) => agent.name === "buyer")!;
    const viewerAgent = installed.agents.find((agent) => agent.name === "viewer")!;
    const buyerActivated = await adminB.activateAgent(buyerAgent.id, { versionId: buyerAgent.versionId });
    const viewerActivated = await adminB.activateAgent(viewerAgent.id, { versionId: viewerAgent.versionId });
    expect(buyerActivated.pointer.deploymentId).toBeTruthy();
    expect(viewerActivated.pointer.deploymentId).toBeTruthy();
    const session = await adminB.createSession(buyerActivated.pointer.deploymentId);
    const sent = await adminB.sendSessionMessage(session.id, "check widget inventory");
    const run = await adminB.getRun(sent.runId);
    expect(run.run.status).toBe("completed");
    expect(backendB.calls.some((call: any) => call.path === "/inventory" && call.status === 200)).toBe(true);
    expect(backendA.calls).toEqual([]);
    const transcript = JSON.stringify(await adminB.getSession(session.id));
    expect(transcript).toContain("inventory checked from installed package");

    // Reviewable update: add a tool and a compatible schema change.
    const update = structuredClone(sample.exported.package) as Record<string, any>;
    update.version = "1.1.0";
    update.manifest.version = "1.1.0";
    update.manifest.schemas["cancel-receipt-v1"] = {
      type: "object",
      required: ["orderId", "status"],
      properties: { orderId: { type: "string" }, status: { type: "string" } },
    };
    update.manifest.tools.push({
      name: "cancel_purchase",
      transport: "http",
      input: "purchase-order-v1",
      output: "cancel-receipt-v1",
      effect: "write",
      retry: "deduplicated",
    });
    update.setup.toolBindings.push({
      tool: "cancel_purchase",
      connection: "procurement-backend",
      path: "/purchase-requests/cancel",
      method: "POST",
    });
    const updateBuyer = (update.agents as any[]).find((agent) => agent.name === "buyer");
    updateBuyer.config.toolRefs = [
      "cancel_purchase",
      "inventory_lookup",
      "preview_order",
      "request_purchase",
    ];
    expect((await adminB.validateIntegrationPackage(update)).valid).toBe(true);
    const preview = await adminB.previewIntegrationPackage(update);
    expect(preview.current).toMatchObject({
      version: "1.0.0",
      digest: sample.exported.digest,
      revision: 1,
    });
    expect(preview.diff.newTools).toEqual(["cancel_purchase"]);
    expect(preview.diff.entries).toContainEqual(
      expect.objectContaining({ path: "/manifest/tools/cancel_purchase", kind: "added" }),
    );
    expect(preview.requiresAcceptance.tools).toEqual(["cancel_purchase"]);
    expect(preview.blockers).toEqual([]);

    // Updating requires the exact reviewed diff digest and explicit acceptance of new tools.
    await expectApiError(
      adminB.installIntegrationPackage({
        package: update,
        connections: { "procurement-backend": { connectionId: connectionB.id } },
        acceptedTools: ["cancel_purchase"],
        acceptedPermissions: ["procurement:read", "procurement:request"],
      }),
      409,
      "PACKAGE_DIFF_UNREVIEWED",
    );
    await expectApiError(
      adminB.installIntegrationPackage({
        package: update,
        connections: { "procurement-backend": { connectionId: connectionB.id } },
        acceptedTools: [],
        acceptedPermissions: ["procurement:read", "procurement:request"],
        previewDigest: preview.previewDigest,
      }),
      409,
      "TOOL_ACCEPTANCE_REQUIRED",
    );
    const updated = await adminB.installIntegrationPackage({
      package: update,
      connections: { "procurement-backend": { connectionId: connectionB.id } },
      acceptedTools: ["cancel_purchase"],
      acceptedPermissions: ["procurement:read", "procurement:request"],
      previewDigest: preview.previewDigest,
    });
    expect(updated.application).toMatchObject({ name: "procurement", version: "1.1.0" });
    expect(updated.tools.map((tool) => tool.name)).toContain("cancel_purchase");
    expect(updated.tools).toHaveLength(4);
    expect(updated.install.revision).toBe(2);
    expect((await adminB.listApplications()).applications.map((entry) => entry.version).sort()).toEqual([
      "1.0.0",
      "1.1.0",
    ]);

    // Breaking schema change: same update is blocked and state stays at 1.1.0.
    const breaking = structuredClone(update);
    breaking.version = "1.2.0";
    breaking.manifest.version = "1.2.0";
    breaking.manifest.schemas["quote-v1"].required.push("approvalCode");
    const breakingPreview = await adminB.previewIntegrationPackage(breaking);
    expect(breakingPreview.diff.breaking).toBe(true);
    expect(breakingPreview.blockers).toContainEqual(
      expect.objectContaining({ code: "REQUIRED_FIELD_ADDED" }),
    );
    await expectApiError(
      adminB.installIntegrationPackage({
        package: breaking,
        connections: { "procurement-backend": { connectionId: connectionB.id } },
        acceptedTools: [],
        acceptedPermissions: ["procurement:read", "procurement:request"],
        previewDigest: breakingPreview.previewDigest,
      }),
      409,
      "REQUIRED_FIELD_ADDED",
    );
    expect((await adminB.listIntegrationPackageInstalls()).installs[0]).toMatchObject({
      package: { version: "1.1.0" },
      revision: 2,
    });

    // Removed tool: blocked with an explicit diff and no overwrite.
    const removed = structuredClone(update);
    removed.version = "1.3.0";
    removed.manifest.version = "1.3.0";
    removed.manifest.tools = removed.manifest.tools.filter((tool: any) => tool.name !== "cancel_purchase");
    removed.setup.toolBindings = removed.setup.toolBindings.filter(
      (binding: any) => binding.tool !== "cancel_purchase",
    );
    const removedBuyer = (removed.agents as any[]).find((agent) => agent.name === "buyer");
    removedBuyer.config.toolRefs = removedBuyer.config.toolRefs.filter((ref: string) => ref !== "cancel_purchase");
    const removedPreview = await adminB.previewIntegrationPackage(removed);
    expect(removedPreview.diff.removedTools).toEqual(["cancel_purchase"]);
    expect(removedPreview.blockers).toContainEqual(expect.objectContaining({ code: "TOOL_REMOVED" }));
    await expectApiError(
      adminB.installIntegrationPackage({
        package: removed,
        connections: { "procurement-backend": { connectionId: connectionB.id } },
        acceptedTools: [],
        acceptedPermissions: ["procurement:read", "procurement:request"],
        previewDigest: removedPreview.previewDigest,
      }),
      409,
      "TOOL_REMOVED",
    );
    expect((await adminB.listIntegrationPackageInstalls()).installs[0]).toMatchObject({
      package: { version: "1.1.0" },
      revision: 2,
    });
    const finalDetail = await adminB.getTool(updated.tools.find((tool) => tool.name === "cancel_purchase")!.id);
    expect(finalDetail.tool.name).toBe("cancel_purchase");
  }, 90_000);
});
