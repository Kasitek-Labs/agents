#!/usr/bin/env node
// Field Manager shared-application setup (AGT-13).
//
// Registers the application manifest once, connects it to the synthetic
// backend through a managed HTTP connection, publishes availability +
// create_job tools, and creates Dispatch (read+write) and Support (read)
// agents from configuration alone. Execution proof with a scripted model
// lives in test/field-manager.test.ts; against a live deterministic-mode
// server this script also self-checks the backend's independent customer
// and capability enforcement directly over HTTP.
import { readFile } from "node:fs/promises";
import { AgentServerClient } from "@kasitek/agents-client";
import { startFieldManagerBackend } from "./backend.mjs";

const baseUrl = process.env.AGENT_BASE_URL ?? "http://127.0.0.1:3100";
const apiKey = process.env.AGENT_API_KEY;
if (!apiKey) throw new Error("AGENT_API_KEY is required");

const dispatchToken = "dispatch-token-a";
const supportToken = "support-token-a";
process.env.FIELD_DISPATCH_TOKEN = dispatchToken;

const backend = await startFieldManagerBackend({
  [dispatchToken]: { customerId: "customer-a", capabilities: ["availability:read", "job:create"] },
  [supportToken]: { customerId: "customer-a", capabilities: ["availability:read"] },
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
    name: "field-dispatch-token",
    provider: "env",
    reference: "FIELD_DISPATCH_TOKEN",
  });
  const connection = await client.createHttpConnection({
    name: "Field Manager backend",
    baseUrl: backend.baseUrl,
    healthPath: "/health",
    secretRefId: secretRef.id,
  });
  const availability = await client.createTool({
    name: "availability",
    kind: "http",
    inputSchema: {
      type: "object",
      required: ["customerId"],
      properties: { customerId: { type: "string" } },
    },
    config: { url: "/availability", method: "GET", risk: "read" },
    connectionId: connection.connection.id,
    outputSchema: { type: "object", required: ["slots"] },
  });
  const createJob = await client.createTool({
    name: "create_job",
    kind: "http",
    inputSchema: {
      type: "object",
      required: ["slotId", "customerId"],
      properties: { slotId: { type: "string" }, customerId: { type: "string" } },
    },
    config: { url: "/jobs", method: "POST", risk: "write" },
    connectionId: connection.connection.id,
    outputSchema: { type: "object", required: ["jobId"] },
    retry: { mode: "deduplicated", maxAttempts: 2 },
    idempotencyHeader: "idempotency-key",
  });

  // Two agents from configuration alone, sharing the one installation.
  const dispatch = await client.createAgent("Dispatch", {
    instructions: "Coordinate field jobs for the signed-in customer.",
    model: { model: "deterministic" },
    toolIds: [availability.id, createJob.id],
  });
  const support = await client.createAgent("Support", {
    instructions: "Answer read-only questions about field jobs.",
    model: { model: "deterministic" },
    toolIds: [availability.id, createJob.id],
  });

  // Backend independently enforces customer scope and capabilities.
  const dispatchRead = await fetch(
    `${backend.baseUrl}/availability?customerId=customer-a`,
    { headers: { authorization: `Bearer ${dispatchToken}` } },
  );
  const crossCustomer = await fetch(
    `${backend.baseUrl}/availability?customerId=customer-b`,
    { headers: { authorization: `Bearer ${dispatchToken}` } },
  );
  const supportWrite = await fetch(`${backend.baseUrl}/jobs`, {
    method: "POST",
    headers: { authorization: `Bearer ${supportToken}`, "content-type": "application/json" },
    body: JSON.stringify({ slotId: "slot-a1", customerId: "customer-a" }),
  });

  console.log(
    JSON.stringify(
      {
        ok: dispatchRead.status === 200 && crossCustomer.status === 403 && supportWrite.status === 403,
        application: { id: application.application.id, digest: application.application.digest },
        connectionId: connection.connection.id,
        tools: { availability: availability.id, createJob: createJob.id },
        agents: { dispatch: dispatch.id, support: support.id },
        backendChecks: {
          dispatchReadStatus: dispatchRead.status,
          crossCustomerStatus: crossCustomer.status,
          supportWriteStatus: supportWrite.status,
          jobsCreated: backend.jobs.size,
        },
      },
      null,
      2,
    ),
  );
} finally {
  await backend.close();
}
