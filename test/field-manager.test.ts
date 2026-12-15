import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { AgentServerClient } from "../sdk/typescript/src/index.js";
// @ts-expect-error - plain ESM example backend
import { startFieldManagerBackend } from "../examples/field-manager/backend.mjs";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for field-manager tests");

const manifestPath = join(new URL(".", import.meta.url).pathname, "../examples/field-manager/manifest.json");

let db: Database;
let app: FastifyInstance;
let baseUrl: string;
let backend: Awaited<ReturnType<typeof startFieldManagerBackend>>;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "dispatch-a-key",
  tenantId: "tenant-a",
  principalId: "dispatch-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "field-manager-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: "field-manager-secrets-key-32chars-long",
};

async function request(method: string, url: string, payload?: unknown, key = "dispatch-a-key") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function createDeployedAgent(
  name: string,
  agentConfig: Record<string, unknown>,
  key: string,
) {
  const created = await request("POST", "/v1/agents", { name, config: agentConfig }, key);
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {}, key);
  expect(deployed.status).toBe(200);
  return { agentId: created.body.id as string, deploymentId: deployed.body.id as string };
}

async function sendAndPoll(deploymentId: string, content: string, key: string) {
  const session = await request("POST", "/v1/sessions", { deploymentId }, key);
  expect(session.status).toBe(200);
  const sent = await request("POST", `/v1/sessions/${session.body.id}/messages`, { content }, key);
  expect(sent.status).toBe(200);
  const runId = sent.body.runId as string;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const run = await request("GET", `/v1/runs/${runId}`, undefined, key);
    const status = run.body.run?.status as string;
    if (["completed", "failed", "cancelled"].includes(status)) {
      const sessionResult = await request("GET", `/v1/sessions/${session.body.id}`, undefined, key);
      const assistant = [...(sessionResult.body.messages ?? [])]
        .reverse()
        .find((message: any) => message.role === "assistant");
      return {
        runId,
        status,
        assistantContent: String(assistant?.content ?? ""),
        sessionId: session.body.id as string,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("run did not finish");
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  process.env.FIELD_DISPATCH_TOKEN = "dispatch-token-a";
  process.env.FIELD_B_TOKEN = "dispatch-token-b";
  backend = await startFieldManagerBackend({
    "dispatch-token-a": { customerId: "customer-a", capabilities: ["availability:read", "job:create"] },
    "support-token-a": { customerId: "customer-a", capabilities: ["availability:read"] },
    "dispatch-token-b": { customerId: "customer-b", capabilities: ["availability:read", "job:create"] },
  });
});

afterAll(async () => {
  delete process.env.FIELD_DISPATCH_TOKEN;
  delete process.env.FIELD_B_TOKEN;
  if (app) await app.close();
  await backend.close();
  if (db) await db.pool.end();
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "dispatch-a",
    role: "admin",
    grants: ["field:read", "field:write"],
    apiKey: "dispatch-a-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "support-a",
    role: "user",
    grants: ["field:read"],
    apiKey: "support-a-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Bravo",
    principalId: "dispatch-b",
    role: "admin",
    grants: ["field:read", "field:write"],
    apiKey: "dispatch-b-key",
  });
});

describe("AGT-13 two agents share one Field Manager installation safely", () => {
  it("runs Dispatch and Support against one installation across two tenants", async () => {
    const scripted = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "availability", arguments: { customerId: "customer-a" } }] },
      { content: "slots-a" },
      { toolCalls: [{ callId: "c2", name: "create_job", arguments: { slotId: "slot-a1", customerId: "customer-a" } }] },
      { content: "created-a" },
      { toolCalls: [{ callId: "c3", name: "availability", arguments: { customerId: "customer-a" } }] },
      { content: "slots-support" },
      { toolCalls: [{ callId: "c4", name: "create_job", arguments: { slotId: "slot-a2", customerId: "customer-a" } }] },
      { content: "cannot-create" },
      { toolCalls: [{ callId: "c5", name: "availability", arguments: { customerId: "customer-b" } }] },
      { content: "denied-cross" },
      { toolCalls: [{ callId: "c6", name: "availability", arguments: { customerId: "customer-b" } }] },
      { content: "slots-b" },
    ]);
    app = buildApp({ db, config, modelFactory: () => scripted });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${address.port}`;

    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, any>;
    const adminA = new AgentServerClient({ baseUrl, apiKey: "dispatch-a-key" });

    async function installForTenant(
      client: AgentServerClient,
      connectionName: string,
      secretEnvName: string,
    ) {
      const application = await client.registerApplication(manifest);
      const secretRef = await client.createSecretRef({
        name: `${connectionName}-token`,
        provider: "env",
        reference: secretEnvName,
      });
      const connection = await client.createHttpConnection({
        name: connectionName,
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
        config: { url: "/availability", method: "GET", risk: "read", requiredGrants: ["field:read"] },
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
        config: { url: "/jobs", method: "POST", risk: "write", requiredGrants: ["field:write"] },
        connectionId: connection.connection.id,
        outputSchema: { type: "object", required: ["jobId"] },
        retry: { mode: "deduplicated", maxAttempts: 1 },
        idempotencyHeader: "idempotency-key",
      });
      return { application, connection, availability, createJob };
    }

    const tenantA = await installForTenant(adminA, "Field Manager A", "FIELD_DISPATCH_TOKEN");

    const dispatchAgent = await createDeployedAgent(
      "Dispatch",
      {
        instructions: "Coordinate field jobs.",
        model: { model: "scripted" },
        toolIds: [tenantA.availability.id, tenantA.createJob.id],
      },
      "dispatch-a-key",
    );
    const supportAgent = await createDeployedAgent(
      "Support",
      {
        instructions: "Read-only field job help.",
        model: { model: "scripted" },
        toolIds: [tenantA.availability.id, tenantA.createJob.id],
      },
      "dispatch-a-key",
    );

    // Dispatch reads the customer's slots, then creates a job.
    const read = await sendAndPoll(dispatchAgent.deploymentId, "show slots", "dispatch-a-key");
    expect(read.status).toBe("completed");
    expect(read.assistantContent).toBe("slots-a");
    const created = await sendAndPoll(dispatchAgent.deploymentId, "book slot-a1", "dispatch-a-key");
    expect(created.status).toBe("completed");
    expect(created.assistantContent).toBe("created-a");
    expect(backend.jobs.size).toBe(1);
    expect(
      backend.calls.filter((call: any) => call.path === "/availability" && call.status === 200),
    ).toHaveLength(1);

    // Support can read, but its write attempt is denied at dispatch with zero backend effects.
    const supportRead = await sendAndPoll(supportAgent.deploymentId, "show slots", "support-a-key");
    expect(supportRead.assistantContent).toBe("slots-support");
    const supportWrite = await sendAndPoll(supportAgent.deploymentId, "book slot-a2", "support-a-key");
    expect(supportWrite.assistantContent).toBe("cannot-create");
    expect(backend.jobs.size).toBe(1);
    expect(backend.calls.filter((call: any) => call.path === "/jobs")).toHaveLength(1);
    const deniedEvents = await db.query<{ data: Record<string, unknown> }>(
      `select data from run_events where run_id = $1 and type = 'access.denied'`,
      [supportWrite.runId],
    );
    if (deniedEvents.length > 0) {
      expect(deniedEvents[0]?.data.reasonCode).toBe("MISSING_GRANT");
    } else {
      // The runtime required-grants check may deny before the dispatch gate;
      // either layer must surface a tool error with zero backend effects.
      const toolEvents = await db.query<{ data: Record<string, unknown> }>(
        `select data from run_events where run_id = $1 and type = 'tool.completed'`,
        [supportWrite.runId],
      );
      expect(toolEvents.some((event) => event.data.isError === true)).toBe(true);
    }

    // The backend independently rejects cross-customer reads.
    const cross = await sendAndPoll(dispatchAgent.deploymentId, "show other customer", "dispatch-a-key");
    expect(cross.assistantContent).toBe("denied-cross");
    expect(
      backend.calls.some((call: any) => call.path === "/availability" && call.status === 403),
    ).toBe(true);

    // Second tenant registers the same manifest digest and reads only its own slots.
    const adminB = new AgentServerClient({ baseUrl, apiKey: "dispatch-b-key" });
    const tenantB = await installForTenant(adminB, "Field Manager B", "FIELD_B_TOKEN");
    expect(tenantB.application.application.digest).toBe(tenantA.application.application.digest);
    expect(tenantB.application.application.id).not.toBe(tenantA.application.application.id);
    const dispatchB = await createDeployedAgent(
      "Dispatch B",
      {
        instructions: "Coordinate field jobs.",
        model: { model: "scripted" },
        toolIds: [tenantB.availability.id, tenantB.createJob.id],
      },
      "dispatch-b-key",
    );
    const readB = await sendAndPoll(dispatchB.deploymentId, "show slots", "dispatch-b-key");
    expect(readB.assistantContent).toBe("slots-b");
    expect(
      backend.calls.some(
        (call: any) =>
          call.path === "/availability" && call.tokenCustomerId === "customer-b" && call.status === 200,
      ),
    ).toBe(true);

    // Redacted approval/audit evidence: run submissions recorded, tokens absent.
    const audits = await db.query<{ action: string; metadata: Record<string, unknown> }>(
      `select action, metadata from audit_log where tenant_id = 'tenant-a' and action = 'run.submit'`,
    );
    expect(audits.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(audits)).not.toContain("dispatch-token-a");
    expect(JSON.stringify(audits)).not.toContain("support-token-a");

    // Revoking the connection disables subsequent access without deleting the installation.
    const revoked = await adminA.revokeConnection(`http:${tenantA.connection.connection.id}`, {
      reason: "contract ended",
    });
    expect(revoked.revoked).toBe(true);
    const jobsBefore = backend.jobs.size;
    const session = await request("POST", "/v1/sessions", { deploymentId: dispatchAgent.deploymentId });
    const attempted = await request(
      "POST",
      `/v1/sessions/${session.body.id}/messages`,
      { content: "book again" },
    );
    if (attempted.status === 200) {
      const runId = attempted.body.runId as string;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const run = await request("GET", `/v1/runs/${runId}`);
        if (["completed", "failed", "cancelled"].includes(run.body.run?.status)) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    expect(backend.jobs.size).toBe(jobsBefore);
    const toolsAlive = await db.one<{ count: number }>(
      `select count(*)::int as count from tools where tenant_id = 'tenant-a'`,
    );
    expect(toolsAlive?.count).toBeGreaterThanOrEqual(2);
    const agentsAlive = await db.one<{ count: number }>(
      `select count(*)::int as count from agents where tenant_id = 'tenant-a'`,
    );
    expect(agentsAlive?.count).toBeGreaterThanOrEqual(2);
    const connectionAfter = await adminA.getConnection(`http:${tenantA.connection.connection.id}`);
    expect(connectionAfter.connection.status).toBe("disabled");
  });
});
