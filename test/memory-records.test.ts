import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for memory record tests");

let db: Database;
let app: FastifyInstance;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "memory-record-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: "memory-record-test-secret-key-32chars",
};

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
const subject = { type: "customer", id: "c42" };
const source = { type: "conversation-event", id: "evt-1" };
const value = { weekday: "friday", period: "morning", timeZone: "Africa/Johannesburg" };

async function setupStoreAndCategory(): Promise<string> {
  const store = await request("POST", "/v1/memory/stores", {
    name: "records-store",
    kind: "in-memory",
  });
  expect(store.status, JSON.stringify(store.body)).toBe(201);
  const published = await request("POST", "/v1/memory/categories", category);
  expect(published.status, JSON.stringify(published.body)).toBe(201);
  return store.body.store.id as string;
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
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "reader-a",
    role: "user",
    grants: ["memory:read"],
    apiKey: "reader-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "writer-a",
    role: "user",
    grants: ["memory:write"],
    apiKey: "writer-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "forgetter-a",
    role: "user",
    grants: ["memory:forget"],
    apiKey: "forget-key",
  });
  app = buildApp({
    db,
    config,
    modelFactory: () => createScriptedModelAdapter([]),
  });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("MEM-21 memory records, recall, deletion and activity API", () => {
  it("runs remember, recall, inspect, list pagination, correction and deletion lifecycle with idempotency", { timeout: 30_000 }, async () => {
    const storeId = await setupStoreAndCategory();
    const created = await request(
      "POST",
      "/v1/memory/records",
      { storeId, subject, categoryId: "appointment-preferences", key: "preferred-slot", value, source },
      { headers: { "Idempotency-Key": "op-remember-1" } },
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const receipt = created.body.receipt;
    expect(receipt).toMatchObject({ generation: 1, revision: 1, operationId: "op-remember-1" });
    const recordId = receipt.id as string;

    // Identical replay returns the same receipt; changed input with the same key conflicts.
    const replay = await request(
      "POST",
      "/v1/memory/records",
      { storeId, subject, categoryId: "appointment-preferences", key: "preferred-slot", value, source },
      { headers: { "Idempotency-Key": "op-remember-1" } },
    );
    expect(replay.status).toBe(201);
    expect(replay.body.receipt).toEqual(receipt);
    const changed = await request(
      "POST",
      "/v1/memory/records",
      { storeId, subject, categoryId: "appointment-preferences", key: "preferred-slot", value: { ...value, period: "afternoon" }, source },
      { headers: { "Idempotency-Key": "op-remember-1" } },
    );
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");

    const missingKey = await request("POST", "/v1/memory/records", {
      storeId, subject, categoryId: "appointment-preferences", key: "preferred-slot", value, source,
    });
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");

    const malformed = await request(
      "POST",
      "/v1/memory/records",
      {
        storeId,
        subject,
        categoryId: "appointment-preferences",
        key: "preferred-slot",
        value: { weekday: "friday", period: "midnight", timeZone: "UTC" },
        source,
      },
      { headers: { "Idempotency-Key": "op-malformed" } },
    );
    expect(malformed.status).toBe(422);
    expect(malformed.body.error.code).toBe("INVALID_MEMORY_VALUE");

    const inspected = await request("GET", `/v1/memory/records/${recordId}`);
    expect(inspected.status).toBe(200);
    expect(inspected.body.record).toMatchObject({
      id: recordId,
      subject,
      categoryId: "appointment-preferences",
      key: "preferred-slot",
      value,
      source,
    });
    const notFound = await request("GET", "/v1/memory/records/mem_missing");
    expect(notFound.status).toBe(404);

    const recall = await request("POST", "/v1/memory/recall", { storeId, subject, text: "morning" });
    expect(recall.status).toBe(200);
    expect(recall.body.items).toHaveLength(1);
    expect(recall.body.items[0]).toMatchObject({
      id: recordId,
      reasonCode: "lexical-match",
      value,
    });
    const explicitRecall = await request("POST", "/v1/memory/recall", {
      storeId, subject, keys: [{ categoryId: "appointment-preferences", key: "preferred-slot" }],
    });
    expect(explicitRecall.body.items[0].reasonCode).toBe("explicit-key");
    const miss = await request("POST", "/v1/memory/recall", { storeId, subject, text: "unmatched" });
    expect(miss.body.items).toEqual([]);

    // Cursor pagination binds the query, subject and caller.
    const page = await request("GET", `/v1/memory/records?storeId=${storeId}&subjectType=customer&subjectId=c42&limit=1`);
    expect(page.status).toBe(200);
    expect(page.body.records).toHaveLength(1);
    const wrongCursorQuery = await request(
      "GET",
      `/v1/memory/records?storeId=${storeId}&subjectType=customer&subjectId=c42&categoryId=other&cursor=${encodeURIComponent(page.body.nextCursor ?? "bad")}`,
    );
    expect(wrongCursorQuery.status).toBe(400);
    const otherTenant = await request("GET", `/v1/memory/records/${recordId}`, undefined, { key: "test-key-b" });
    expect(otherTenant.status).toBe(404);

    // Correction preconditions and concurrent edits.
    const missingIfMatch = await request(
      "PATCH",
      `/v1/memory/records/${recordId}`,
      { value: { ...value, period: "afternoon" }, source },
      { headers: { "Idempotency-Key": "op-correct-missing" } },
    );
    expect(missingIfMatch.status).toBe(428);
    const stale = await request(
      "PATCH",
      `/v1/memory/records/${recordId}`,
      { value: { ...value, period: "afternoon" }, source },
      { headers: { "If-Match": '"g1.r9"', "Idempotency-Key": "op-correct-stale" } },
    );
    expect(stale.status).toBe(412);
    expect(stale.body.error.code).toBe("MEMORY_VERSION_CONFLICT");

    const [left, right] = await Promise.all([
      request(
        "PATCH",
        `/v1/memory/records/${recordId}`,
        { value: { ...value, period: "afternoon" }, source: { type: "conversation-event", id: "evt-2" } },
        { headers: { "If-Match": '"g1.r1"', "Idempotency-Key": "op-correct-left" } },
      ),
      request(
        "PATCH",
        `/v1/memory/records/${recordId}`,
        { value: { ...value, period: "evening" }, source: { type: "conversation-event", id: "evt-3" } },
        { headers: { "If-Match": '"g1.r1"', "Idempotency-Key": "op-correct-right" } },
      ),
    ]);
    expect([left.status, right.status].sort()).toEqual([200, 412]);
    const winner = left.status === 200 ? left : right;
    expect(winner.body.receipt).toMatchObject({ generation: 1, revision: 2 });
    const winnerIdempotency =
      left.status === 200 ? "op-correct-left" : "op-correct-right";
    const winnerValue = left.status === 200 ? { ...value, period: "afternoon" } : { ...value, period: "evening" };
    const winnerSource = left.status === 200 ? { type: "conversation-event", id: "evt-2" } : { type: "conversation-event", id: "evt-3" };
    const correctReplay = await request(
      "PATCH",
      `/v1/memory/records/${recordId}`,
      { value: winnerValue, source: winnerSource },
      { headers: { "If-Match": '"g1.r1"', "Idempotency-Key": winnerIdempotency } },
    );
    expect(correctReplay.status).toBe(200);
    expect(correctReplay.body.receipt).toEqual(winner.body.receipt);
    const afterCorrection = await request("GET", `/v1/memory/records/${recordId}`);
    expect(afterCorrection.body.record).toMatchObject({ revision: 2, value: winnerValue });

    // Forget hides the record immediately while cleanup remains pending.
    const forgetMissingPrecondition = await request(
      "DELETE",
      `/v1/memory/records/${recordId}`,
      undefined,
      { headers: { "Idempotency-Key": "op-forget-1" } },
    );
    expect(forgetMissingPrecondition.status).toBe(428);
    const forgotten = await request(
      "DELETE",
      `/v1/memory/records/${recordId}`,
      undefined,
      { headers: { "If-Match": '"g1.r2"', "Idempotency-Key": "op-forget-1" } },
    );
    expect(forgotten.status, JSON.stringify(forgotten.body)).toBe(202);
    expect(forgotten.body.receipt).toMatchObject({ id: recordId, status: "pending", attempts: 0 });
    const deletionReplay = await request(
      "DELETE",
      `/v1/memory/records/${recordId}`,
      undefined,
      { headers: { "If-Match": '"g1.r2"', "Idempotency-Key": "op-forget-1" } },
    );
    expect(deletionReplay.status).toBe(202);
    expect(deletionReplay.body.receipt).toEqual(forgotten.body.receipt);
    const status = await request("GET", `/v1/memory/deletions/${recordId}`);
    expect(status.status).toBe(200);
    expect(status.body.deletion).toMatchObject({ id: recordId, status: "pending", attempts: 0 });
    const statusByOperation = await request("GET", "/v1/memory/deletions/op-forget-1");
    expect(statusByOperation.status).toBe(200);
    expect(statusByOperation.body.deletion).toEqual(status.body.deletion);
    const afterForget = await request("GET", `/v1/memory/records/${recordId}`);
    expect(afterForget.status).toBe(404);
    const recallAfterForget = await request("POST", "/v1/memory/recall", { storeId, subject, text: "morning" });
    expect(recallAfterForget.body.items).toEqual([]);

    // Activity is redacted: identifiers/outcomes only, never values or query text.
    const activity = await request("GET", `/v1/memory/activity?storeId=${storeId}&subjectType=customer&subjectId=c42`);
    expect(activity.status).toBe(200);
    expect(activity.body.activity.some((entry: any) => entry.operation === "recall")).toBe(true);
    expect(JSON.stringify(activity.body)).not.toContain("friday");
    expect(JSON.stringify(activity.body)).not.toContain("morning");
  });

  it("enforces separate read/write/forget permissions and redacts activity", { timeout: 30_000 }, async () => {
    const storeId = await setupStoreAndCategory();
    const created = await request(
      "POST",
      "/v1/memory/records",
      { storeId, subject, categoryId: "appointment-preferences", key: "preferred-slot", value, source },
      { key: "writer-key", headers: { "Idempotency-Key": "op-writer" } },
    );
    expect(created.status).toBe(201);
    const recordId = created.body.receipt.id as string;

    const readerCreate = await request(
      "POST",
      "/v1/memory/records",
      { storeId, subject, categoryId: "appointment-preferences", key: "preferred-slot", value, source },
      { key: "reader-key", headers: { "Idempotency-Key": "op-reader" } },
    );
    expect(readerCreate.status).toBe(403);
    const readerInspect = await request("GET", `/v1/memory/records/${recordId}`, undefined, { key: "reader-key" });
    expect(readerInspect.status).toBe(200);
    const writerInspect = await request("GET", `/v1/memory/records/${recordId}`, undefined, { key: "writer-key" });
    expect(writerInspect.status).toBe(403);
    const readerForget = await request(
      "DELETE",
      `/v1/memory/records/${recordId}`,
      undefined,
      { key: "reader-key", headers: { "If-Match": '"g1.r1"', "Idempotency-Key": "op-reader-forget" } },
    );
    expect(readerForget.status).toBe(403);
    const forgetterDelete = await request(
      "DELETE",
      `/v1/memory/records/${recordId}`,
      undefined,
      { key: "forget-key", headers: { "If-Match": '"g1.r1"', "Idempotency-Key": "op-forgetter" } },
    );
    expect(forgetterDelete.status).toBe(202);

    const activity = await request("GET", `/v1/memory/activity?recordId=${recordId}`, undefined, { key: "reader-key" });
    expect(activity.status).toBe(200);
    expect(activity.body.activity.length).toBeGreaterThan(0);
    for (const entry of activity.body.activity) {
      expect(entry.metadata).not.toHaveProperty("value");
      expect(entry.metadata).not.toHaveProperty("queryText");
      expect(JSON.stringify(entry)).not.toContain("Africa/Johannesburg");
      expect(JSON.stringify(entry)).not.toContain("morning");
    }
  });
});
