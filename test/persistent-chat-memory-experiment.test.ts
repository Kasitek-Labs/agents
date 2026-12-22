import type { ModelProviderPort } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../apps/api/src/app.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for persistent chat memory tests");

let db: Database;
let app: FastifyInstance;
let modelCalls: Array<Record<string, unknown>> = [];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "capture" },
  workerId: "persistent-chat-memory-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: "persistent-chat-memory-secret-32chars",
};

function captureModel(): ModelProviderPort {
  return {
    id: "capture",
    async generate(request) {
      modelCalls.push(
        JSON.parse(
          JSON.stringify({
            systemInstructions: request.systemInstructions,
            messages: request.messages,
          }),
        ),
      );
      return {
        content: "noted",
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      };
    },
  };
}

async function request(
  method: string,
  url: string,
  payload?: unknown,
  options: { key?: string; headers?: Record<string, string> } = {},
) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: {
      authorization: `Bearer ${options.key ?? "test-key"}`,
      ...(options.headers ?? {}),
    },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

const category = {
  categoryId: "profile-fact",
  version: 1,
  schema: {
    id: "codename-v1",
    type: "object",
    fields: { codename: { type: "string" } },
  },
  subjects: ["customer"],
  keys: { "project-codename": { schema: "codename-v1", cardinality: "single" } },
  retentionDays: 30,
  recall: { maxEntries: 4, maxTokens: 200 },
  searchableFields: { "project-codename": ["codename"] },
};
const source = { type: "conversation-event", id: "evt-chat-memory" };

async function setupMemory(): Promise<{ bindingId: string; storeId: string }> {
  const store = await request("POST", "/v1/memory/stores", { name: "chat-memory-store", kind: "in-memory" });
  expect(store.status, JSON.stringify(store.body)).toBe(201);
  const published = await request("POST", "/v1/memory/categories", category);
  expect(published.status, JSON.stringify(published.body)).toBe(201);
  const binding = await request("POST", "/v1/memory/bindings", {
    name: "chat-memory-binding",
    storeId: store.body.store.id,
    categories: [{ categoryId: "profile-fact", version: 1 }],
    allowedModes: ["exact", "lexical"],
    defaultMode: "lexical",
    outage: "fail",
    required: true,
    limits: { maxEntries: 4, maxTokens: 200 },
  });
  expect(binding.status, JSON.stringify(binding.body)).toBe(201);
  return { bindingId: binding.body.binding.id as string, storeId: store.body.store.id as string };
}

async function createAgent(name: string, memoryBindingId?: string): Promise<string> {
  const created = await request("POST", "/v1/agents", {
    name,
    config: {
      instructions: "Use explicit approved memory when bound.",
      model: { model: "capture" },
      ...(memoryBindingId ? { memoryBindingId } : {}),
    },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return created.body.id as string;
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
    principalId: "principal-b",
    role: "user",
    grants: ["agents:read", "agents:test", "agents:write", "sessions:read", "sessions:write", "runs:read", "runs:write", "memory:read", "memory:write", "memory:forget"],
    apiKey: "user-b-key",
  });
  modelCalls = [];
  app = buildApp({ db, config, modelFactory: () => captureModel() });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("persistent chat memory experiment (opt-in)", () => {
  it("keeps recall opt-in and isolated, supports forgetting and strips Draft bindings", { timeout: 30_000 }, async () => {
    const { bindingId, storeId } = await setupMemory();
    const boundAgent = await createAgent("Memory-bound chat agent", bindingId);
    const unboundAgent = await createAgent("Memory-off chat agent");

    // Explicit save through the record API; chat persistence never writes memory automatically.
    const remembered = await request(
      "POST",
      "/v1/memory/records",
      {
        storeId,
        subject: { type: "customer", id: "c1" },
        categoryId: "profile-fact",
        key: "project-codename",
        value: { codename: "ORION-42" },
        source,
      },
      { headers: { "Idempotency-Key": "remember-chat-fact-1" } },
    );
    expect(remembered.status, JSON.stringify(remembered.body)).toBe(201);
    const recordId = remembered.body.receipt.id as string;

    // Chat A on the bound agent recalls the synthetic fact with an explicit subject.
    modelCalls = [];
    const chatA = await request("POST", "/v1/sessions", {
      agentId: boundAgent,
      message: "What is the ORION project codename?",
      memorySubject: { type: "customer", id: "c1" },
    });
    expect(chatA.status, JSON.stringify(chatA.body)).toBe(200);
    expect(JSON.stringify(modelCalls)).toContain("<managed_memory>");
    expect(JSON.stringify(modelCalls)).toContain("ORION-42");

    // Chat B with memory off (unbound agent) has no recall.
    modelCalls = [];
    const chatB = await request("POST", "/v1/sessions", {
      agentId: unboundAgent,
      message: "What is the ORION project codename?",
      memorySubject: { type: "customer", id: "c1" },
    });
    expect(chatB.status).toBe(200);
    expect(JSON.stringify(modelCalls)).not.toContain("<managed_memory>");
    expect(JSON.stringify(modelCalls)).not.toContain("ORION-42");

    // Intentionally enabling a scoped binding for a subject recalls only that subject;
    // another subject does not receive the fact.
    modelCalls = [];
    const chatB2 = await request("POST", "/v1/sessions", {
      agentId: boundAgent,
      message: "Recall the ORION project codename after enabling the scoped binding.",
      memorySubject: { type: "customer", id: "c1" },
    });
    expect(chatB2.status).toBe(200);
    expect(JSON.stringify(modelCalls)).toContain("ORION-42");
    modelCalls = [];
    const otherSubject = await request("POST", "/v1/sessions", {
      agentId: boundAgent,
      message: "What is the ORION project codename?",
      memorySubject: { type: "customer", id: "c2" },
    });
    expect(otherSubject.status).toBe(200);
    expect(JSON.stringify(modelCalls)).not.toContain("ORION-42");

    // Another user cannot open chat A.
    const otherUser = await request("GET", `/v1/sessions/${chatA.body.sessionId}`, undefined, { key: "user-b-key" });
    expect(otherUser.status).toBe(404);

    // Draft chat on the bound agent strips the production memory binding, even with a subject.
    const draft = await request("POST", "/v1/agent-drafts", {
      agentId: boundAgent,
      config: {
        instructions: "Draft with memory binding removed at execution.",
        model: { model: "capture" },
        memoryBindingId: bindingId,
      },
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const recallBefore = await db.one<{ count: number }>(
      `select count(*)::int as count from memory_activity where operation = 'recall'`,
    );
    modelCalls = [];
    const draftChat = await request("POST", "/v1/sessions", {
      agentId: boundAgent,
      draftId: draft.body.draft.id,
      mode: "draft",
      message: "Draft question",
      memorySubject: { type: "customer", id: "c1" },
    });
    expect(draftChat.status, JSON.stringify(draftChat.body)).toBe(200);
    expect(JSON.stringify(modelCalls)).not.toContain("ORION-42");
    const recallAfter = await db.one<{ count: number }>(
      `select count(*)::int as count from memory_activity where operation = 'recall'`,
    );
    expect(Number(recallAfter?.count)).toBe(Number(recallBefore?.count));

    // Forgetting removes future recall while transcripts remain intact.
    const detail = await request("GET", `/v1/memory/records/${recordId}`);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    const forgotten = await request(
      "DELETE",
      `/v1/memory/records/${recordId}`,
      undefined,
      { headers: { "If-Match": '"g1.r1"', "Idempotency-Key": "forget-chat-fact-1" } },
    );
    expect(forgotten.status, JSON.stringify(forgotten.body)).toBe(202);
    modelCalls = [];
    const afterForget = await request("POST", "/v1/sessions", {
      agentId: boundAgent,
      message: "Do you still remember the ORION project codename?",
      memorySubject: { type: "customer", id: "c1" },
    });
    expect(afterForget.status).toBe(200);
    expect(JSON.stringify(modelCalls)).not.toContain("ORION-42");
    const savedTranscript = await request("GET", `/v1/sessions/${chatA.body.sessionId}`);
    expect(savedTranscript.status).toBe(200);
    expect(JSON.stringify(savedTranscript.body.messages)).toContain("What is the ORION project codename?");
  });
});
