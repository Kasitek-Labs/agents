#!/usr/bin/env node
// Procurement second-application setup (AGT-55).
//
// Uses only the published `@kasitek/agents-client` server SDK and the
// synthetic procurement backend. Registers the independent application
// manifest, binds a tenant-owned HTTP connection, publishes inventory,
// preview and protected purchase tools, and creates Buyer/Viewer agents from
// configuration. No Agents core module is imported.
import { readFile } from "node:fs/promises";
import { AgentServerClient } from "@kasitek/agents-client";
import { startProcurementBackend } from "./backend.mjs";

const baseUrl = process.env.AGENT_BASE_URL ?? "http://127.0.0.1:3100";
const apiKey = process.env.AGENT_API_KEY;
if (!apiKey) throw new Error("AGENT_API_KEY is required");
const buyerToken = "procurement-buyer-token";
const viewerToken = "procurement-viewer-token";
process.env.PROCUREMENT_BUYER_TOKEN = buyerToken;
process.env.PROCUREMENT_VIEWER_TOKEN = viewerToken;

const backend = await startProcurementBackend({
  [buyerToken]: { customerId: "customer-p", capabilities: ["procurement:read", "procurement:request"] },
  [viewerToken]: { customerId: "customer-p", capabilities: ["procurement:read"] },
});

try {
  const client = new AgentServerClient({ baseUrl, apiKey });
  const manifest = JSON.parse(
    await readFile(new URL("./manifest.json", import.meta.url), "utf8"),
  );
  const validated = await client.validateApplication(manifest);
  if (!validated.valid) throw new Error(`manifest invalid: ${JSON.stringify(validated.errors)}`);
  const application = await client.registerApplication(manifest);
  const secretRef = await client.createSecretRef({
    name: "procurement-buyer-token",
    provider: "env",
    reference: "PROCUREMENT_BUYER_TOKEN",
  });
  const connection = await client.createHttpConnection({
    name: "Procurement backend",
    baseUrl: backend.baseUrl,
    healthPath: "/health",
    secretRefId: secretRef.id,
  });
  const inventory = await client.createTool({
    name: "inventory_lookup",
    kind: "http",
    inputSchema: {
      type: "object",
      required: ["customerId", "query"],
      properties: { customerId: { type: "string" }, query: { type: "string" } },
    },
    config: { url: "/inventory", method: "GET", risk: "read", requiredGrants: ["procurement:read"] },
    connectionId: connection.connection.id,
    outputSchema: { type: "object", required: ["items"] },
  });
  const preview = await client.createTool({
    name: "preview_order",
    kind: "http",
    inputSchema: {
      type: "object",
      required: ["customerId", "itemId", "quantity"],
      properties: {
        customerId: { type: "string" },
        itemId: { type: "string" },
        quantity: { type: "integer" },
      },
    },
    config: { url: "/preview", method: "POST", risk: "read", requiredGrants: ["procurement:read"] },
    connectionId: connection.connection.id,
    outputSchema: { type: "object", required: ["previewId", "total"] },
  });
  const purchase = await client.createTool({
    name: "request_purchase",
    kind: "http",
    inputSchema: {
      type: "object",
      required: ["customerId", "previewId", "itemId", "quantity"],
      properties: {
        customerId: { type: "string" },
        previewId: { type: "string" },
        itemId: { type: "string" },
        quantity: { type: "integer" },
      },
    },
    config: {
      url: "/purchase-requests",
      method: "POST",
      risk: "write",
      requiredGrants: ["procurement:request"],
    },
    connectionId: connection.connection.id,
    outputSchema: { type: "object", required: ["orderId", "status"] },
    retry: { mode: "deduplicated", maxAttempts: 2 },
    idempotencyHeader: "idempotency-key",
  });

  const buyer = await client.createAgent("Procurement Buyer", {
    instructions: "Look up inventory, preview prices and request a protected purchase.",
    model: { model: "deterministic" },
    toolIds: [inventory.id, preview.id, purchase.id],
  });
  const viewer = await client.createAgent("Procurement Viewer", {
    instructions: "Look up inventory and preview prices only.",
    model: { model: "deterministic" },
    toolIds: [inventory.id, preview.id],
  });

  const crossCustomer = await fetch(`${backend.baseUrl}/inventory?customerId=customer-q`, {
    headers: { authorization: `Bearer ${buyerToken}` },
  });
  const viewerWrite = await fetch(`${backend.baseUrl}/purchase-requests`, {
    method: "POST",
    headers: { authorization: `Bearer ${viewerToken}`, "content-type": "application/json" },
    body: JSON.stringify({ customerId: "customer-p", itemId: "item-a", quantity: 1 }),
  });

  console.log(
    JSON.stringify(
      {
        ok: crossCustomer.status === 403 && viewerWrite.status === 403,
        application: { id: application.application.id, digest: application.application.digest },
        tools: { inventory: inventory.id, preview: preview.id, purchase: purchase.id },
        agents: { buyer: buyer.id, viewer: viewer.id },
        backendChecks: {
          crossCustomerStatus: crossCustomer.status,
          viewerWriteStatus: viewerWrite.status,
          ordersCreated: backend.orders.size,
        },
      },
      null,
      2,
    ),
  );
} finally {
  await backend.close();
}
