import type { ModelProviderPort } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../apps/api/src/app.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for memory runtime integration tests");

let db: Database;
let app: FastifyInstance;
let modelCalls: Array<{ systemInstructions: string; messages: unknown[] }> = [];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "capture" },
  workerId: "memory-runtime-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: "memory-runtime-integration-secret-32chars",
};

function capturingModelFactory(): ModelProviderPort {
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
  let body: Record<string, any>;
  try {
    body = response.json() as Record<string, any>;
  } catch {
    body = {};
  }
  return { status: response.statusCode, body };
}

const category = {
  categoryId: "appointment-preferences",
  version: 1,
  schema: {
    id: "slot-v1",
    type: "object",
    fields: {
      weekday: { type: "enum", values: ["monday", "tuesday", "wednesday", "thursday", "friday"] },
      period: { type: "enum", values: ["morning", "afternoon", "evening"] },
      timeZone: { type: "timeZone" },
    },
  },
  subjects: ["customer"],
  keys: { "preferred-slot": { schema: "slot-v1", cardinality: "single" } },
  retentionDays: 90,
  recall: { maxEntries: 4, maxTokens: 200 },
  searchableFields: { "preferred-slot": ["weekday", "period", "timeZone"] },
};
const source = { type: "conversation-event", id: "evt-memory-runtime" };

async function setupBinding(): Promise<string> {
  const store = await request("POST", "/v1/memory/stores", {
    name: "runtime-memory-store",
    kind: "in-memory",
  });
  expect(store.status, JSON.stringify(store.body)).toBe(201);
  const published = await request("POST", "/v1/memory/categories", category);
  expect(published.status, JSON.stringify(published.body)).toBe(201);
  const binding = await request("POST", "/v1/memory/bindings", {
    name: "runtime-binding",
    storeId: store.body.store.id,
    categories: [{ categoryId: "appointment-preferences", version: 1 }],
    allowedModes: ["exact", "lexical"],
    defaultMode: "lexical",
    outage: "fail",
    required: true,
    limits: { maxEntries: 4, maxTokens: 400 },
  });
  expect(binding.status, JSON.stringify(binding.body)).toBe(201);
  return binding.body.binding.id as string;
}

async function createLegacyAgent(name: string, memoryBindingId?: string): Promise<string> {
  const created = await request("POST", "/v1/agents", {
    name,
    config: {
      instructions: "Use approved memory when it is available.",
      model: { model: "capture" },
      ...(memoryBindingId ? { memoryBindingId } : {}),
    },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  expect(created.body.id).toBeTruthy();
  return created.body.id as string;
}

async function remember(
  storeId: string,
  subjectId: string,
  weekday: string,
  operationId: string,
): Promise<string> {
  const response = await request(
    "POST",
    "/v1/memory/records",
    {
      storeId,
      subject: { type: "customer", id: subjectId },
      categoryId: "appointment-preferences",
      key: "preferred-slot",
      value: { weekday, period: "morning", timeZone: "Africa/Johannesburg" },
      source,
    },
    { headers: { "Idempotency-Key": operationId } },
  );
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.receipt.id as string;
}

async function sendSessionMessage(
  agentId: string,
  content: string,
  options: { subject?: { type: string; id: string }; temporary?: boolean } = {},
) {
  const created = await request("POST", "/v1/sessions", {
    agentId,
    ...(options.subject ? { memorySubject: options.subject } : {}),
    ...(options.temporary ? { memoryTemporary: true } : {}),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  modelCalls = [];
  const message = await request("POST", `/v1/sessions/${created.body.sessionId}/messages`, { content });
  return { sessionId: created.body.sessionId as string, message, calls: [...modelCalls] };
}

function capturedText(calls: typeof modelCalls): string {
  return JSON.stringify(calls);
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
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Bravo",
    principalId: "principal-b",
    role: "admin",
    apiKey: "test-key-b",
  });
  modelCalls = [];
  app = buildApp({
    db,
    config,
    modelFactory: () => capturingModelFactory(),
  });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("MEM-22 managed memory in Agents runs", () => {
  it("recalls live revisions per subject, skips temporary sessions and leaves unbound agents unchanged", { timeout: 30_000 }, async () => {
    const bindingId = await setupBinding();
    const stores = await request("GET", "/v1/memory/stores");
    const storeId = stores.body.stores[0].id as string;
    const boundAgent = await createLegacyAgent("Memory-backed agent", bindingId);
    const unboundAgent = await createLegacyAgent("Plain agent");

    const first = await remember(storeId, "c42", "friday", "runtime-remember-1");
    await remember(storeId, "c43", "monday", "runtime-remember-2");

    const c42 = await sendSessionMessage(boundAgent, "Do I prefer morning appointments?", {
      subject: { type: "customer", id: "c42" },
    });
    expect(c42.message.status, JSON.stringify(c42.message.body)).toBe(200);
    expect(c42.message.body.status).toBe("completed");
    expect(capturedText(c42.calls)).toContain("<managed_memory>");
    expect(capturedText(c42.calls)).toContain("friday");
    expect(capturedText(c42.calls)).not.toContain("monday");

    // Correct the preference; a new session sees only the new revision.
    const corrected = await request(
      "PATCH",
      `/v1/memory/records/${first}`,
      {
        value: { weekday: "tuesday", period: "morning", timeZone: "Africa/Johannesburg" },
        source: { type: "conversation-event", id: "evt-corrected" },
      },
      { headers: { "If-Match": '"g1.r1"', "Idempotency-Key": "runtime-correct-1" } },
    );
    expect(corrected.status, JSON.stringify(corrected.body)).toBe(200);

    const afterCorrection = await sendSessionMessage(boundAgent, "Which morning weekday works now?", {
      subject: { type: "customer", id: "c42" },
    });
    expect(afterCorrection.message.body.status).toBe("completed");
    expect(capturedText(afterCorrection.calls)).toContain("tuesday");
    expect(capturedText(afterCorrection.calls)).not.toContain("friday");

    // Another subject never receives c42's preference.
    const otherSubject = await sendSessionMessage(boundAgent, "Do I prefer morning appointments?", {
      subject: { type: "customer", id: "c43" },
    });
    expect(capturedText(otherSubject.calls)).toContain("monday");
    expect(capturedText(otherSubject.calls)).not.toContain("tuesday");

    // Temporary sessions perform zero memory operations and inject no block.
    const recallCountBefore = await db.one<{ count: number }>(
      `select count(*)::int as count from memory_activity where operation = 'recall'`,
    );
    const temporary = await sendSessionMessage(boundAgent, "Temporary morning chat", {
      subject: { type: "customer", id: "c42" },
      temporary: true,
    });
    expect(temporary.message.body.status).toBe("completed");
    expect(capturedText(temporary.calls)).not.toContain("<managed_memory>");
    expect(capturedText(temporary.calls)).not.toContain("tuesday");
    const recallCountAfter = await db.one<{ count: number }>(
      `select count(*)::int from memory_activity where operation = 'recall'`,
    );
    expect(Number(recallCountAfter?.count)).toBe(Number(recallCountBefore?.count));

    // Agents with no binding remain unchanged.
    const unbound = await sendSessionMessage(unboundAgent, "Plain run", {
      subject: { type: "customer", id: "c42" },
    });
    expect(unbound.message.body.status).toBe("completed");
    expect(capturedText(unbound.calls)).not.toContain("<managed_memory>");
    expect(capturedText(unbound.calls)).not.toContain("tuesday");
  });

  it("fails a required bound run explicitly when no memory subject was supplied", { timeout: 30_000 }, async () => {
    const bindingId = await setupBinding();
    const agent = await createLegacyAgent("Memory-required agent", bindingId);
    const session = await request("POST", "/v1/sessions", { agentId: agent });
    expect(session.status, JSON.stringify(session.body)).toBe(200);
    modelCalls = [];
    const message = await request("POST", `/v1/sessions/${session.body.sessionId}/messages`, {
      content: "No subject was provided.",
    });
    expect(message.body.status).toBe("failed");
    expect(capturedText(modelCalls)).not.toContain("<managed_memory>");
  });
});
