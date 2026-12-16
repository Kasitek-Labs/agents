import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter, type ScriptedTurn } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";
import {
  createBrowserClient,
  type FrontendInvocationHandle,
} from "../sdk/typescript/src/browser.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for frontend tool tests");

let db: Database;
let app: FastifyInstance;
let baseUrl: string;
const openHandles: FrontendInvocationHandle[] = [];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "frontend-tools-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const agentConfig: AgentVersionConfig = {
  instructions: "Use frontend tools when asked.",
  model: { model: "scripted" },
  tools: [
    {
      name: "open_job",
      description: "Open a job in the host app",
      kind: "custom",
      frontend: true,
      inputSchema: {
        type: "object",
        properties: { jobId: { type: "string" } },
        required: ["jobId"],
      },
    },
    {
      name: "close_job",
      description: "Close a job in the host app",
      kind: "custom",
      frontend: true,
      inputSchema: {
        type: "object",
        properties: { jobId: { type: "string" } },
        required: ["jobId"],
      },
    },
  ] as AgentVersionConfig["tools"],
};

async function request(method: string, url: string, payload?: unknown, key = "test-key", origin?: string) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: {
      authorization: `Bearer ${key}`,
      ...(origin ? { origin } : {}),
    },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function startWith(turns: ScriptedTurn[]) {
  if (app) await app.close();
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter(turns) });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
}

let agentId: string;
let deploymentId: string;
let browserToken: string;

async function seedAgentAndToken() {
  const created = await request("POST", "/v1/agents", { name: "field-agent", config: agentConfig });
  expect(created.status).toBe(200);
  agentId = created.body.id;
  const activated = await request("POST", `/v1/agents/${agentId}/activate`, {
    versionId: created.body.versionId,
  });
  expect(activated.status).toBe(201);
  deploymentId = activated.body.pointer.deploymentId;

  const minted = await request("POST", "/v1/embedded-sessions", {
    audience: "field-manager",
    allowedOrigins: ["https://app.example"],
    principalId: "user-a",
    agentId,
  });
  expect(minted.status).toBe(201);
  browserToken = minted.body.session.token;
}

function browserClient() {
  return createBrowserClient({ baseUrl, token: browserToken });
}

async function registerOpenJob() {
  const client = browserClient();
  const payload = await client.registerFrontendTools({
    audience: "field-manager",
    tools: [
      {
        name: "open_job",
        description: "Open a job",
        inputSchema: {
          type: "object",
          properties: { jobId: { type: "string" } },
          required: ["jobId"],
        },
      },
    ],
    stateKeys: [{ key: "region", versions: [1, 2] }, { key: "selection" }],
  });
  return payload;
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
  await db.query(
    `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
     values ('tenant-a', 'openai', 'http://127.0.0.1:9', 'scripted', 'dummy-encrypted')`,
  );
  await startWith(Array.from({ length: 10 }, () => ({ content: "ok" })));
  await seedAgentAndToken();
});

afterEach(async () => {
  for (const handle of openHandles.splice(0)) {
    try {
      handle.close();
      await Promise.race([handle.done, new Promise((resolve) => setTimeout(resolve, 2000))]);
    } catch {
      // already closed
    }
  }
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-28 frontend tools and application state", () => {
  it("executes a registered frontend tool through the bridge with a non-authoritative receipt", async () => {
    await startWith([
      { toolCalls: [{ callId: "c1", name: "open_job", arguments: { jobId: "42" } }] },
      { content: "job opened" },
    ]);
    const registration = await registerOpenJob();
    expect(registration.registration).toMatchObject({ audience: "field-manager", principalId: "user-a" });

    // Code registration is rejected: schemas only.
    const withCode = await request(
      "POST",
      "/v1/frontend-tools/registrations",
      {
        audience: "field-manager",
        tools: [{ name: "open_job", code: "navigate('/jobs/42')" }],
      },
      browserToken,
      "https://app.example",
    );
    expect(withCode.status).toBe(400);
    expect(withCode.body.error.code).toBe("INVALID_FRONTEND_REGISTRATION");

    const session = await request("POST", "/v1/sessions", { deploymentId });
    const sessionId = session.body.id as string;
    let calls = 0;
    const handle = await browserClient().handleFrontendInvocations(sessionId, {
      open_job: async (args: any) => {
        calls += 1;
        return { navigated: args.jobId };
      },
    });
    openHandles.push(handle);
    const sent = await request(
      "POST",
      `/v1/sessions/${sessionId}/messages`,
      { content: "open job 42" },
      browserToken,
      "https://app.example",
    );
    expect(sent.status).toBe(200);
    expect(calls).toBe(1);

    const invocation = await db.one<{ status: string; result: Record<string, unknown> }>(
      `select status, result from frontend_tool_invocations where tool_name = 'open_job'`,
    );
    expect(invocation?.status).toBe("completed");
    expect(invocation?.result).toMatchObject({ output: { navigated: "42" }, authoritative: false });

    // Duplicate result delivery returns the stored receipt unchanged.
    const rows = await db.query<{ id: string }>(`select id from frontend_tool_invocations`);
    const duplicate = await request(
      "POST",
      `/v1/frontend-tools/invocations/${rows[0].id}/result`,
      { status: "completed", output: { navigated: "other" } },
      "test-key-user",
    );
    expect(duplicate.status).toBe(200);
    expect(duplicate.body.receipt).toMatchObject({ status: "completed", authoritative: false });
    expect(duplicate.body.receipt.result.output).toEqual({ navigated: "42" });
    handle.close();
  }, 60_000);

  it("returns typed results for unsupported handlers and unregistered tools", async () => {
    const conditionalTurn = (request: any) => {
      const messages = (request?.messages ?? []) as Array<Record<string, unknown>>;
      const lastUserIndex = messages.map((m) => m.role).lastIndexOf("user");
      const currentRun = lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : messages;
      if (currentRun.some((m) => m.role === "tool")) return { content: "handled" };
      const text = JSON.stringify(messages[lastUserIndex] ?? {});
      if (text.includes("close job")) {
        return { toolCalls: [{ callId: "c2", name: "close_job", arguments: { jobId: "7" } }] };
      }
      return { toolCalls: [{ callId: "c1", name: "open_job", arguments: { jobId: "7" } }] };
    };
    await startWith([
      conditionalTurn as never,
      conditionalTurn as never,
      conditionalTurn as never,
      conditionalTurn as never,
      conditionalTurn as never,
      conditionalTurn as never,
    ]);
    await registerOpenJob();
    const session = await request("POST", "/v1/sessions", { deploymentId });
    const sessionId = session.body.id as string;
    const handle = await browserClient().handleFrontendInvocations(sessionId, {});
    openHandles.push(handle);

    const first = await request(
      "POST",
      `/v1/sessions/${sessionId}/messages`,
      { content: "open job 7" },
      browserToken,
      "https://app.example",
    );
    expect(first.status).toBe(200);
    const unsupported = await db.one<{ status: string }>(
      `select status from frontend_tool_invocations where tool_name = 'open_job'`,
    );
    expect(unsupported?.status).toBe("unsupported");

    const second = await request(
      "POST",
      `/v1/sessions/${sessionId}/messages`,
      { content: "close job 7" },
      browserToken,
      "https://app.example",
    );
    expect(second.status).toBe(200);
    const transcript = await request("GET", `/v1/sessions/${sessionId}/transcript`);
    const text = JSON.stringify(transcript.body);
    expect(text).toContain("FRONTEND_HANDLER_UNSUPPORTED");
    expect(text).toContain("FRONTEND_TOOL_NOT_REGISTERED");
    const closeRows = await db.query(`select id from frontend_tool_invocations where tool_name = 'close_job'`);
    expect(closeRows).toEqual([]);
    handle.close();
  }, 60_000);

  it("requires acknowledgement before results and publishes only allowlisted versioned state", async () => {
    await registerOpenJob();
    const session = await request("POST", "/v1/sessions", { deploymentId });
    const created = await request(
      "POST",
      "/v1/frontend-tools/invocations",
      {
        sessionId: session.body.id,
        toolName: "open_job",
        arguments: { jobId: "9" },
      },
      "test-key-user",
    );
    expect(created.status).toBe(201);
    const invocationId = created.body.invocation.invocationId as string;

    const early = await request(
      "POST",
      `/v1/frontend-tools/invocations/${invocationId}/result`,
      { status: "completed", output: { ok: true } },
      browserToken,
      "https://app.example",
    );
    expect(early.status).toBe(409);

    const acked = await request(
      "POST",
      `/v1/frontend-tools/invocations/${invocationId}/ack`,
      {},
      browserToken,
      "https://app.example",
    );
    expect(acked.status).toBe(200);
    expect(acked.body.receipt).toMatchObject({ invocationId, status: "acked", authoritative: false });

    const client = browserClient();
    const published = await client.publishState({ audience: "field-manager", key: "region", value: { code: "eu" }, version: 1 });
    expect(published.state).toMatchObject({ key: "region", version: 1 });

    await expect(
      client.publishState({ audience: "field-manager", key: "region", value: { code: "us" }, version: 1 }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      client.publishState({ audience: "field-manager", key: "region", value: { code: "us" }, version: 3 }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.publishState({ audience: "field-manager", key: "passwords", value: {}, version: 1 }),
    ).rejects.toMatchObject({ status: 400 });

    const state = await client.getState("field-manager");
    expect(state).toEqual([{ key: "region", value: { code: "eu" }, version: 1 }]);
  }, 60_000);

  it("deduplicates repeated invocation delivery in the browser client", async () => {
    let executions = 0;
    const acks: string[] = [];
    const results: string[] = [];
    const sseBody = [
      `id: 10\nevent: frontend.tool.invocation\ndata: ${JSON.stringify({ invocationId: "inv-1", toolName: "open_job", arguments: { jobId: "5" } })}\n\n`,
      `id: 11\nevent: frontend.tool.invocation\ndata: ${JSON.stringify({ invocationId: "inv-1", toolName: "open_job", arguments: { jobId: "5" } })}\n\n`,
    ].join("");
    const client = createBrowserClient({
      baseUrl: "https://agents.example.test",
      token: "scoped-token",
      fetchImpl: (async (url: string, init?: RequestInit) => {
        const target = String(url);
        if (target.includes("/events/stream")) {
          let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller;
              controller.enqueue(new TextEncoder().encode(sseBody));
            },
          });
          init?.signal?.addEventListener("abort", () => {
            try {
              streamController?.close();
            } catch {
              // already closed
            }
          });
          return { ok: true, status: 200, body: stream } as Response;
        }
        if (target.includes("/ack")) {
          acks.push(target);
          return { ok: true, status: 200, json: async () => ({ receipt: { invocationId: "inv-1", status: "acked" } }) } as Response;
        }
        if (target.includes("/result")) {
          results.push(target);
          return { ok: true, status: 200, json: async () => ({ receipt: { invocationId: "inv-1", status: "completed" } }) } as Response;
        }
        void init;
        return { ok: true, status: 200, json: async () => ({}) } as Response;
      }) as typeof fetch,
    });
    const handle = await client.handleFrontendInvocations("sess-1", {
      open_job: async () => {
        executions += 1;
        return { navigated: "5" };
      },
    });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && results.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(executions).toBe(1);
    expect(results).toHaveLength(1);
    expect(acks.length).toBeGreaterThanOrEqual(1);
    expect(handle.processedInvocations()).toEqual(["inv-1"]);
    handle.close();
    await handle.done.catch(() => undefined);
  }, 60_000);
});
