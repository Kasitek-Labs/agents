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
import { startFieldManagerBackend } from "../examples/field-manager/backend.mjs";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for field-manager embed tests");

let db: Database;
let app: FastifyInstance;
let baseUrl: string;
let backend: Awaited<ReturnType<typeof startFieldManagerBackend>>;

const DISPATCH_TOKEN = "dispatch-token-a";
const SUPPORT_TOKEN = "support-token-a";

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "field-manager-embed-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: "field-manager-embed-secrets-32ch",
};

const dispatchConfig = {
  instructions: "Coordinate field jobs for the signed-in customer.",
  model: { model: "scripted" },
  tools: [
    {
      name: "ask_user",
      description: "Ask the user to pick a technician slot",
      kind: "custom",
      interaction: true,
      inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
    },
    {
      name: "open_job",
      description: "Open an existing job in the host app",
      kind: "custom",
      frontend: true,
      inputSchema: {
        type: "object",
        required: ["jobId"],
        properties: { jobId: { type: "string" } },
      },
    },
  ],
};

const supportConfig = {
  instructions: "Answer read-only questions about field jobs.",
  model: { model: "scripted" },
  tools: [
    {
      name: "ask_user",
      description: "Ask the user a question",
      kind: "custom",
      interaction: true,
      inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
    },
  ],
};

function dispatchTurn(request: any): any {
  const messages = (request?.messages ?? []) as Array<Record<string, unknown>>;
  const lastUserIndex = messages.map((m) => m.role).lastIndexOf("user");
  const current = lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : messages;
  const toolNames = current
    .filter((m) => m.role === "tool")
    .map((m) => String((m as any).toolName ?? ""));
  if (toolNames.includes("open_job")) return { content: "job opened" };
  if (toolNames.includes("ask_user")) {
    return { toolCalls: [{ callId: "c2", name: "open_job", arguments: { jobId: "slot-a1" } }] };
  }
  return {
    toolCalls: [
      {
        callId: "c1",
        name: "ask_user",
        arguments: {
          prompt: "Choose a technician",
          kind: "selection",
          component: {
            name: "technician-picker",
            version: 1,
            props: {
              technicians: [
                { id: "slot-a1", label: "Ada Lovelace" },
                { id: "slot-a2", label: "Grace Hopper" },
              ],
            },
          },
        },
      },
    ],
  };
}

async function startWith() {
  if (app) await app.close();
  const turns: ScriptedTurn[] = [
    dispatchTurn as never,
    dispatchTurn as never,
    dispatchTurn as never,
    dispatchTurn as never,
    dispatchTurn as never,
    dispatchTurn as never,
  ];
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter(turns) });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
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

async function createActivated(name: string, agentConfig: unknown) {
  const created = await request("POST", "/v1/agents", { name, config: agentConfig });
  expect(created.status).toBe(200);
  const activated = await request("POST", `/v1/agents/${created.body.id}/activate`, {
    versionId: created.body.versionId,
  });
  expect(activated.status).toBe(201);
  return { agentId: created.body.id as string, deploymentId: activated.body.pointer.deploymentId as string };
}

async function mintToken(agentId: string) {
  const minted = await request("POST", "/v1/embedded-sessions", {
    audience: "field-manager",
    allowedOrigins: ["https://app.example"],
    principalId: "user-a",
    agentId,
  });
  expect(minted.status).toBe(201);
  return minted.body.session.token as string;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor timed out");
}

let dispatchAgentId: string;
let dispatchDeploymentId: string;
let supportAgentId: string;
let supportDeploymentId: string;

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  backend = await startFieldManagerBackend({
    [DISPATCH_TOKEN]: { customerId: "customer-a", capabilities: ["availability:read", "job:create"] },
    [SUPPORT_TOKEN]: { customerId: "customer-a", capabilities: ["availability:read"] },
  });
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  backend.calls.length = 0;
  backend.jobs.clear();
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
  await db.query(
    `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
     values ('tenant-a', 'openai', 'http://127.0.0.1:9', 'scripted', 'dummy-encrypted')`,
  );
  await startWith();
  const dispatch = await createActivated("Dispatch", dispatchConfig);
  dispatchAgentId = dispatch.agentId;
  dispatchDeploymentId = dispatch.deploymentId;
  const support = await createActivated("Support", supportConfig);
  supportAgentId = support.agentId;
  supportDeploymentId = support.deploymentId;
});

afterAll(async () => {
  if (app) await app.close();
  await backend.close();
  if (db) await db.pool.end();
});

async function fetchAvailability() {
  const response = await fetch(`${backend.baseUrl}/availability?customerId=customer-a`, {
    headers: { authorization: `Bearer ${DISPATCH_TOKEN}` },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { slots: Array<{ id: string; technician: string }> };
}

function backendCallCounts() {
  return {
    total: backend.calls.length,
    jobWrites: backend.calls.filter((c: any) => c.method === "POST" && c.path === "/jobs").length,
    availabilityReads: backend.calls.filter((c: any) => c.method === "GET" && c.path === "/availability").length,
  };
}

describe("AGT-31 Field Manager embed", () => {
  it("runs the browser scenario: picker choice opens an existing job without any final write", async () => {
    const availability = await fetchAvailability();
    expect(availability.slots.map((s) => s.id)).toContain("slot-a1");

    const token = await mintToken(dispatchAgentId);
    const browser = createBrowserClient({ baseUrl, token });
    await browser.registerFrontendTools({
      audience: "field-manager",
      tools: [
        {
          name: "open_job",
          description: "Open a job",
          inputSchema: { type: "object", required: ["jobId"], properties: { jobId: { type: "string" } } },
        },
      ],
      stateKeys: [{ key: "region", versions: [1] }],
    });

    const session = await browser.createSession();
    const sessionId = session.id as string;
    const opened: string[] = [];
    const handle = await browser.handleFrontendInvocations(sessionId, {
      open_job: async (args: any) => {
        opened.push(String(args.jobId));
        return { opened: args.jobId };
      },
    });

    const sending = fetch(`${baseUrl}/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ content: "Schedule a repair" }),
    });

    await waitFor(async () => (await browser.listPendingInteractions(sessionId)).length === 1);
    const pending = (await browser.listPendingInteractions(sessionId))[0] as any;
    expect(pending.schemaSnapshot.component).toMatchObject({ name: "technician-picker", version: 1 });
    expect(pending.schemaSnapshot.fields).toEqual([
      { name: "choice", required: true, options: ["slot-a1", "slot-a2"] },
    ]);

    // Close the picker (unsubscribe) and return: same request, same revision.
    handle.close();
    await handle.done;
    const resumedClient = createBrowserClient({ baseUrl, token });
    const resumed = (await resumedClient.getInteraction(pending.id)) as any;
    expect(resumed.id).toBe(pending.id);
    expect(resumed.revision).toBe(pending.revision);
    expect(resumed.status).toBe("pending");

    const handle2 = await resumedClient.handleFrontendInvocations(sessionId, {
      open_job: async (args: any) => {
        opened.push(String(args.jobId));
        return { opened: args.jobId };
      },
    });
    const receipt = await resumedClient.respondToInteraction(resumed.id, resumed.revision, { choice: "slot-a1" });
    expect(receipt).toMatchObject({ status: "responded", response: { choice: "slot-a1" } });

    const sent = await sending;
    expect(sent.status).toBe(200);
    expect(opened).toEqual(["slot-a1"]);
    handle2.close();
    await handle2.done;

    const counts = backendCallCounts();
    expect(counts.jobWrites).toBe(0);
    expect(counts.availabilityReads).toBeGreaterThanOrEqual(1);
    expect(backend.jobs.size).toBe(0);
  }, 90_000);

  it("runs the SDK-only scenario against the same backend", async () => {
    await fetchAvailability();
    const sdk = new AgentServerClient({ baseUrl, apiKey: "test-key-user", allowInsecureHttp: true });
    const session = await sdk.createSession(dispatchDeploymentId);
    const sessionId = session.id;
    const sending = fetch(`${baseUrl}/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: { authorization: "Bearer test-key-user", "content-type": "application/json" },
      body: JSON.stringify({ content: "Schedule a repair via SDK only" }),
    });
    await waitFor(async () => {
      const pending = await sdk.listPendingInteractions({ sessionId });
      return pending.interactions.length === 1;
    });
    const pending = (await sdk.listPendingInteractions({ sessionId })).interactions[0];
    const receipt = await sdk.respondToInteraction(pending.id, {
      revision: pending.revision,
      response: { choice: "slot-a2" },
    });
    expect(receipt.receipt).toMatchObject({ status: "responded", response: { choice: "slot-a2" } });
    const sent = await sending;
    expect(sent.status).toBe(200);
    // The SDK-only path has no frontend client: open_job returns a typed unavailable result,
    // but the interaction itself completed normally.
    const counts = backendCallCounts();
    expect(counts.jobWrites).toBe(0);
  }, 90_000);

  it("keeps Support narrower: token binding denied cross-deployment and backend write denied", async () => {
    const supportToken = await mintToken(supportAgentId);
    const supportBrowser = createBrowserClient({ baseUrl, token: supportToken });
    await expect(supportBrowser.createSession()).resolves.toBeTruthy();
    const cross = await request("POST", "/v1/sessions", { deploymentId: dispatchDeploymentId }, supportToken);
    expect(cross.status).toBe(403);

    const write = await fetch(`${backend.baseUrl}/jobs`, {
      method: "POST",
      headers: { authorization: `Bearer ${SUPPORT_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ slotId: "slot-a1", customerId: "customer-a" }),
    });
    expect(write.status).toBe(403);
    expect(backend.jobs.size).toBe(0);
    void supportDeploymentId;
  }, 90_000);
});
