import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  MemoryAuthorizationError,
  createCategoryRegistry,
  deriveRecordId,
  createMemoryClient,
  type AuthorizationRequest,
  type BoundMemory,
  type MemoryAuthorizer,
  type MemoryCategoryRegistry,
  type MemoryStore,
  type VerifiedMemoryIdentity,
} from "@kasitek/memory";
import { createPostgresMemoryStore } from "@kasitek/memory/postgres";
import { createSqliteMemoryStore } from "@kasitek/memory/sqlite";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../apps/api/src/app.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { memoryScopeForRequest } from "../packages/core/src/memory/client.js";
import { importLegacyMemoryRecords } from "../packages/core/src/memory/legacy-import.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for memory library integration tests");

let db: Database;
let app: FastifyInstance;
const cleanupPaths: string[] = [];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "memory-library-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
  secretsKey: "memory-library-integration-secret-32chars",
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

async function publishCategory(): Promise<void> {
  const published = await request("POST", "/v1/memory/categories", category);
  expect(published.status, JSON.stringify(published.body)).toBe(201);
}

async function registerStore(input: Record<string, unknown>): Promise<string> {
  const store = await request("POST", "/v1/memory/stores", input);
  expect(store.status, JSON.stringify(store.body)).toBe(201);
  return store.body.store.id as string;
}

function independentRegistry(): MemoryCategoryRegistry {
  const registry = createCategoryRegistry();
  registry.registerSchema(category.schema);
  registry.registerCategory({
    id: category.categoryId,
    version: category.version,
    subjects: category.subjects,
    mode: "explicit",
    keys: {
      "preferred-slot": {
        schema: "slot-v1",
        cardinality: "single",
        searchableFields: ["weekday", "period", "timeZone"],
      },
    },
    retentionDays: category.retentionDays,
    recall: category.recall,
  });
  return registry;
}

interface ResolvedTestScope {
  tenantId: string;
  projectId: string;
  environmentId: string;
}

async function defaultTestScope(): Promise<ResolvedTestScope> {
  const row = await db.one<{ project_id: string; environment_id: string }>(
    `select p.id as project_id, e.id as environment_id
     from projects p
     join environments e on e.project_id = p.id and e.tenant_id = p.tenant_id
     where p.tenant_id = 'tenant-a'
     order by (p.is_default is true) desc, (e.is_default is true) desc, p.id, e.id
     limit 1`,
  );
  if (!row) throw new Error("default test scope not created");
  return { tenantId: "tenant-a", projectId: row.project_id, environmentId: row.environment_id };
}

function independentClient(
  store: MemoryStore,
  storeId: string,
  scope: ResolvedTestScope,
  principalId = "principal-a",
): BoundMemory {
  const identity: VerifiedMemoryIdentity = {
    scope: memoryScopeForRequest(scope, storeId),
    actor: { kind: "user", id: principalId },
    subject,
  };
  const authorizer: MemoryAuthorizer = {
    authorize(request: AuthorizationRequest) {
      if (!["remember", "correct", "forget", "recall", "inspect", "list", "inspect-deletion"].includes(request.operation)) {
        throw new MemoryAuthorizationError("denied");
      }
      return {
        operation: request.operation,
        scope: identity.scope,
        actor: identity.actor,
        subject: identity.subject,
        categories: [
          {
            categoryId: category.categoryId,
            version: category.version,
            sourceVisible: true,
          },
        ],
      };
    },
  };
  return createMemoryClient({
    store,
    clock: { now: () => new Date() },
    categories: independentRegistry(),
    authorizer,
    identity,
  });
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

async function seedAndOpen() {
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
  app = buildApp({
    db,
    config,
    modelFactory: () => createScriptedModelAdapter([]),
  });
  await app.ready();
}

beforeEach(async () => {
  await seedAndOpen();
});

afterEach(async () => {
  for (const path of cleanupPaths.splice(0)) {
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
  delete process.env.MEMORY_TEST_SQLITE_SECRET_FILE;
  delete process.env.MEMORY_TEST_PG_URL;
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("MEM-21A managed records through @kasitek/memory", () => {
  it("round-trips through a file-backed SQLite store and an independent library client", { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(`${tmpdir()}/agents-memory-`);
    cleanupPaths.push(dir);
    const dbPath = `${dir}/memory.sqlite`;
    const secretFile = `${dir}/secret.txt`;
    await writeFile(secretFile, dbPath, { mode: 0o600 });
    await db.query(
      `insert into secret_refs(id, tenant_id, name, provider, reference)
       values ('sec-sqlite', 'tenant-a', 'memory-sqlite-path', 'file', $1)`,
      [secretFile],
    );
    const storeId = await registerStore({
      name: "sqlite-memory",
      kind: "sqlite",
      secretRef: "sec-sqlite",
    });
    await publishCategory();
    const scope = await defaultTestScope();

    const created = await request(
      "POST",
      "/v1/memory/records",
      {
        storeId,
        subject,
        categoryId: category.categoryId,
        key: "preferred-slot",
        value,
        source,
      },
      { headers: { "Idempotency-Key": "http-remember-1" } },
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const recordId = created.body.receipt.id as string;

    const libraryStore = createSqliteMemoryStore({ databasePath: dbPath, storeId });
    try {
      const library = independentClient(libraryStore, storeId, scope);
      const inspected = await library.inspect(recordId);
      expect(inspected.value).toEqual(value);

      const recalled = await library.recall({ text: "morning" });
      expect(recalled.items).toHaveLength(1);
      expect(recalled.items[0]!.id).toBe(recordId);

      const corrected = await library.correct(
        recordId,
        { generation: 1, revision: 1 },
        { ...value, weekday: "monday" },
        { type: "conversation-event", id: "evt-library-correct" },
        "library-correct-1",
      );
      expect(corrected).toMatchObject({ id: recordId, generation: 1, revision: 2 });
    } finally {
      await libraryStore.close();
    }

    const afterLibraryCorrection = await request("GET", `/v1/memory/records/${recordId}`);
    expect(afterLibraryCorrection.status).toBe(200);
    expect(afterLibraryCorrection.body.record).toMatchObject({
      revision: 2,
      value: { ...value, weekday: "monday" },
    });

    // HTTP observes the library revision and writes through the same store.
    const staleHttp = await request(
      "PATCH",
      `/v1/memory/records/${recordId}`,
      { value: { ...value, weekday: "tuesday" }, source },
      { headers: { "If-Match": '"g1.r1"', "Idempotency-Key": "http-correct-stale" } },
    );
    expect(staleHttp.status).toBe(412);
    const httpCorrection = await request(
      "PATCH",
      `/v1/memory/records/${recordId}`,
      { value: { ...value, weekday: "tuesday" }, source: { type: "conversation-event", id: "evt-http-correct" } },
      { headers: { "If-Match": '"g1.r2"', "Idempotency-Key": "http-correct-2" } },
    );
    expect(httpCorrection.status, JSON.stringify(httpCorrection.body)).toBe(200);
    expect(httpCorrection.body.receipt).toMatchObject({ generation: 1, revision: 3 });

    const libraryStoreAgain = createSqliteMemoryStore({ databasePath: dbPath, storeId });
    try {
      const library = independentClient(libraryStoreAgain, storeId, scope);
      const inspected = await library.inspect(recordId);
      expect(inspected.value).toEqual({ ...value, weekday: "tuesday" });
      const forgotten = await library.forget(recordId, { generation: 1, revision: 3 }, "library-forget-1");
      expect(forgotten).toMatchObject({ id: recordId, status: "pending", attempts: 0 });
    } finally {
      await libraryStoreAgain.close();
    }

    const afterLibraryForget = await request("GET", `/v1/memory/records/${recordId}`);
    expect(afterLibraryForget.status).toBe(404);
    const recallAfterForget = await request("POST", "/v1/memory/recall", {
      storeId,
      subject,
      text: "tuesday",
    });
    expect(recallAfterForget.body.items).toEqual([]);
    const deletion = await request("GET", `/v1/memory/deletions/${recordId}`);
    expect(deletion.status).toBe(200);
    expect(deletion.body.deletion).toMatchObject({ id: recordId, status: "pending" });
  });

  it("isolates two PostgreSQL-backed stores that share one database", { timeout: 45_000 }, async () => {
    process.env.MEMORY_TEST_PG_URL = databaseUrl;
    await db.query(
      `insert into secret_refs(id, tenant_id, name, provider, reference)
       values ('sec-pg', 'tenant-a', 'memory-pg-url', 'env', 'MEMORY_TEST_PG_URL')`,
    );
    const storeA = await registerStore({
      name: "postgres-a",
      kind: "postgres",
      secretRef: "sec-pg",
    });
    const storeB = await registerStore({
      name: "postgres-b",
      kind: "postgres",
      secretRef: "sec-pg",
    });
    await publishCategory();
    const scope = await defaultTestScope();

    const create = async (storeId: string, weekday: string, opId: string) =>
      request(
        "POST",
        "/v1/memory/records",
        {
          storeId,
          subject,
          categoryId: category.categoryId,
          key: "preferred-slot",
          value: { ...value, weekday },
          source,
        },
        { headers: { "Idempotency-Key": opId } },
      );
    const a = await create(storeA, "thursday", "pg-a-remember");
    const b = await create(storeB, "monday", "pg-b-remember");
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(b.status, JSON.stringify(b.body)).toBe(201);
    const recordA = a.body.receipt.id as string;
    const recordB = b.body.receipt.id as string;
    expect(recordA).not.toBe(recordB);

    const recallA = await request("POST", "/v1/memory/recall", {
      storeId: storeA,
      subject,
      text: "thursday",
    });
    const recallB = await request("POST", "/v1/memory/recall", {
      storeId: storeB,
      subject,
      text: "thursday",
    });
    expect(recallA.body.items.map((item: any) => item.value.weekday)).toEqual(["thursday"]);
    expect(recallB.body.items).toEqual([]);

    const libraryStoreA = createPostgresMemoryStore({ connectionString: databaseUrl, storeId: storeA });
    const libraryStoreB = createPostgresMemoryStore({ connectionString: databaseUrl, storeId: storeB });
    try {
      const libraryA = independentClient(libraryStoreA, storeA, scope);
      const libraryB = independentClient(libraryStoreB, storeB, scope);
      expect((await libraryA.inspect(recordA)).value).toMatchObject({ weekday: "thursday" });
      expect((await libraryB.inspect(recordB)).value).toMatchObject({ weekday: "monday" });
      await expect(libraryA.inspect(recordB)).rejects.toMatchObject({ code: "not_found" });

      const correctedA = await libraryA.correct(
        recordA,
        { generation: 1, revision: 1 },
        { ...value, weekday: "friday" },
        { type: "conversation-event", id: "pg-library-correct" },
        "pg-library-correct-1",
      );
      expect(correctedA.revision).toBe(2);
    } finally {
      await libraryStoreA.close();
      await libraryStoreB.close();
    }

    const inspectB = await request("GET", `/v1/memory/records/${recordB}`);
    expect(inspectB.status).toBe(200);
    expect(inspectB.body.record.value).toMatchObject({ weekday: "monday" });
    const inspectA = await request("GET", `/v1/memory/records/${recordA}`);
    expect(inspectA.body.record).toMatchObject({ revision: 2, value: { ...value, weekday: "friday" } });
  });

  it("fails explicitly when a configured store adapter cannot resolve its secret", { timeout: 30_000 }, async () => {
    await db.query(
      `insert into secret_refs(id, tenant_id, name, provider, reference)
       values ('sec-missing', 'tenant-a', 'missing-memory-url', 'env', 'MISSING_MEMORY_TEST_DATABASE_URL')`,
    );
    const storeId = await registerStore({
      name: "missing-postgres",
      kind: "postgres",
      secretRef: "sec-missing",
    });
    await publishCategory();
    const failed = await request(
      "POST",
      "/v1/memory/records",
      {
        storeId,
        subject,
        categoryId: category.categoryId,
        key: "preferred-slot",
        value,
        source,
      },
      { headers: { "Idempotency-Key": "missing-store-write" } },
    );
    expect(failed.status).toBe(503);
    expect(failed.body.error.code).toBe("MEMORY_STORE_UNAVAILABLE");
    expect(JSON.stringify(failed.body)).not.toContain("MISSING_MEMORY_TEST_DATABASE_URL");
    const list = await request("GET", `/v1/memory/records?storeId=${storeId}&subjectType=customer&subjectId=c42`);
    expect(list.status).toBe(503);
    expect(list.body.error.code).toBe("MEMORY_STORE_UNAVAILABLE");
    expect(JSON.stringify(list.body)).not.toContain("MISSING_MEMORY_TEST_DATABASE_URL");
  });

  it("imports populated legacy 0063 records idempotently without recreating forgotten values", { timeout: 45_000 }, async () => {
    process.env.MEMORY_TEST_PG_URL = databaseUrl;
    await db.query(
      `insert into secret_refs(id, tenant_id, name, provider, reference)
       values ('sec-import-pg', 'tenant-a', 'memory-import-pg-url', 'env', 'MEMORY_TEST_PG_URL')`,
    );
    const storeId = await registerStore({
      name: "legacy-postgres",
      kind: "postgres",
      secretRef: "sec-import-pg",
    });
    await publishCategory();
    const scope = await defaultTestScope();
    const memoryScope = memoryScopeForRequest(scope, storeId);
    const activeId = deriveRecordId(memoryScope, subject, category.categoryId, "preferred-slot");
    const forgottenSubject = { type: "customer", id: "c43" };
    const forgottenId = deriveRecordId(
      memoryScope,
      forgottenSubject,
      category.categoryId,
      "preferred-slot",
    );
    const now = new Date();
    const expires = new Date(now.getTime() + 90 * 86_400_000).toISOString();
    const nowIso = now.toISOString();
    const sourceJson = JSON.stringify(source);
    const actorJson = JSON.stringify({ principalId: "principal-a" });

    const insertRecord = async (
      id: string,
      subjectRow: { type: string; id: string },
      state: "active" | "forgotten",
      revision: number,
      value: unknown,
      validTo: string | null,
    ) => {
      await db.query(
        `insert into memory_records(
           id, tenant_id, project_id, environment_id, store_id, subject_type, subject_id,
           category_id, category_version, key, generation, revision, state, value, source,
           actor, recorded_at, valid_from, valid_to, expires_at
         ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16::jsonb,$17,$17,$18,$19)`,
        [
          id,
          "tenant-a",
          scope.projectId,
          scope.environmentId,
          storeId,
          subjectRow.type,
          subjectRow.id,
          category.categoryId,
          category.version,
          "preferred-slot",
          1,
          revision,
          state,
          value === null ? null : JSON.stringify(value),
          sourceJson,
          actorJson,
          nowIso,
          validTo,
          expires,
        ],
      );
    };
    await insertRecord(activeId, subject, "active", 1, value, null);
    await db.query(
      `insert into memory_receipts(
         tenant_id, store_id, actor_principal_id, operation_id, kind, digest, record_id,
         generation, revision, status, attempts, completed_at, created_at
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        "tenant-a",
        storeId,
        "principal-a",
        "pre-cutover-remember",
        "remember",
        "legacy-digest",
        activeId,
        1,
        1,
        null,
        0,
        null,
        nowIso,
      ],
    );
    await insertRecord(forgottenId, forgottenSubject, "forgotten", 2, null, null);
    await db.query(
      `insert into memory_receipts(
         tenant_id, store_id, actor_principal_id, operation_id, kind, digest, record_id,
         generation, revision, status, attempts, completed_at, created_at
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        "tenant-a",
        storeId,
        "principal-a",
        "pre-cutover-forget",
        "forget",
        "legacy-digest",
        forgottenId,
        1,
        2,
        "pending",
        1,
        null,
        nowIso,
      ],
    );

    const report = await importLegacyMemoryRecords(db);
    expect(report).toMatchObject({
      storesProcessed: 1,
      recordsScanned: 2,
      recordsImported: 2,
      recordsAlreadyPresent: 0,
      refsUpserted: 2,
    });

    const active = await request("GET", `/v1/memory/records/${activeId}`);
    expect(active.status, JSON.stringify(active.body)).toBe(200);
    expect(active.body.record).toMatchObject({
      id: activeId,
      generation: 1,
      revision: 1,
      value,
      source,
    });

    // Replaying the pre-cutover remember returns the imported receipt and
    // leaves exactly one head/current revision.
    const replay = await request(
      "POST",
      "/v1/memory/records",
      {
        storeId,
        subject,
        categoryId: category.categoryId,
        key: "preferred-slot",
        value,
        source,
      },
      { headers: { "Idempotency-Key": "pre-cutover-remember" } },
    );
    expect(replay.status, JSON.stringify(replay.body)).toBe(201);
    expect(replay.body.receipt).toEqual({
      id: activeId,
      operationId: "pre-cutover-remember",
      generation: 1,
      revision: 1,
    });
    const replayAgain = await request(
      "POST",
      "/v1/memory/records",
      {
        storeId,
        subject,
        categoryId: category.categoryId,
        key: "preferred-slot",
        value,
        source,
      },
      { headers: { "Idempotency-Key": "pre-cutover-remember" } },
    );
    expect(replayAgain.status).toBe(201);
    const activeHeads = await db.query<{ count: number }>(
      `select count(*)::int as count from memory.heads where record_id = $1`,
      [activeId],
    );
    const activeRevisions = await db.query<{ count: number }>(
      `select count(*)::int as count from memory.revisions where record_id = $1`,
      [activeId],
    );
    expect(Number(activeHeads[0]?.count)).toBe(1);
    expect(Number(activeRevisions[0]?.count)).toBe(1);

    const forgotten = await request("GET", `/v1/memory/records/${forgottenId}`);
    expect(forgotten.status).toBe(404);
    const recall = await request("POST", "/v1/memory/recall", {
      storeId,
      subject: forgottenSubject,
      text: "friday",
    });
    expect(recall.body.items).toEqual([]);
    const deletion = await request("GET", `/v1/memory/deletions/${forgottenId}`);
    expect(deletion.status, JSON.stringify(deletion.body)).toBe(200);
    expect(deletion.body.deletion).toMatchObject({
      id: forgottenId,
      generation: 1,
      revision: 2,
      status: "pending",
      attempts: 1,
    });
    const forgottenRevisions = await db.query<{ count: number }>(
      `select count(*)::int as count from memory.revisions where record_id = $1`,
      [forgottenId],
    );
    expect(Number(forgottenRevisions[0]?.count)).toBe(0);
    const cleanupRows = await db.query<{ count: number }>(
      `select count(*)::int as count from memory.cleanup where record_id = $1`,
      [forgottenId],
    );
    expect(Number(cleanupRows[0]?.count)).toBe(1);

    const rerun = await importLegacyMemoryRecords(db);
    expect(rerun).toMatchObject({
      recordsScanned: 2,
      recordsImported: 0,
      recordsAlreadyPresent: 2,
      refsUpserted: 2,
    });
    const headsAfterRerun = await db.query<{ count: number }>(
      `select count(*)::int as count from memory.heads where record_id = any($1::text[])`,
      [[activeId, forgottenId]],
    );
    expect(Number(headsAfterRerun[0]?.count)).toBe(2);
  });

  it("lists across subjects without a subject filter and keeps cursor scope bound", { timeout: 30_000 }, async () => {
    const storeId = await registerStore({ name: "list-memory", kind: "in-memory" });
    await publishCategory();
    for (const [id, op] of [
      ["c42", "list-remember-a"],
      ["c43", "list-remember-b"],
    ] as const) {
      const response = await request(
        "POST",
        "/v1/memory/records",
        {
          storeId,
          subject: { type: "customer", id },
          categoryId: category.categoryId,
          key: "preferred-slot",
          value,
          source,
        },
        { headers: { "Idempotency-Key": op } },
      );
      expect(response.status, JSON.stringify(response.body)).toBe(201);
    }
    const all = await request("GET", `/v1/memory/records?storeId=${storeId}`);
    expect(all.status).toBe(200);
    expect(all.body.records).toHaveLength(2);
    expect(all.body.records.map((record: any) => record.subject.id).sort()).toEqual(["c42", "c43"]);

    const first = await request("GET", `/v1/memory/records?storeId=${storeId}&limit=1`);
    expect(first.status).toBe(200);
    expect(first.body.records).toHaveLength(1);
    expect(first.body.truncated).toBe(true);
    const next = await request(
      "GET",
      `/v1/memory/records?storeId=${storeId}&limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`,
    );
    expect(next.status).toBe(200);
    expect(next.body.records).toHaveLength(1);
    expect(next.body.records[0].id).not.toBe(first.body.records[0].id);
    const wrongQuery = await request(
      "GET",
      `/v1/memory/records?storeId=${storeId}&limit=1&categoryId=appointment-preferences&cursor=${encodeURIComponent(first.body.nextCursor)}`,
    );
    expect(wrongQuery.status).toBe(400);
    expect(wrongQuery.body.error.code).toBe("INVALID_CURSOR");
  });
});
