import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for memory control plane tests");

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
  workerId: "memory-control-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

async function request(method: string, url: string, payload?: unknown, key = "test-key") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  let body: Record<string, any>;
  try {
    body = response.json() as Record<string, any>;
  } catch {
    body = {};
  }
  return { status: response.statusCode, body };
}

const categoryV1 = {
  categoryId: "appointment-preferences",
  version: 1,
  schema: {
    id: "slot-v1",
    type: "object",
    fields: {
      weekday: { type: "string" },
      period: { type: "string" },
      timeZone: { type: "string" },
    },
  },
  subjects: ["customer"],
  keys: { "preferred-slot": { schema: "slot-v1", cardinality: "single" } },
  retentionDays: 90,
  recall: { maxEntries: 4, maxTokens: 200 },
  searchableFields: { "preferred-slot": ["weekday", "period", "timeZone"] },
};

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
    principalId: "manager-a",
    role: "user",
    grants: ["memory:manage"],
    apiKey: "manager-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "viewer-a",
    role: "user",
    grants: ["memory:read"],
    apiKey: "viewer-key",
  });
  await db.query(
    `insert into secret_refs(id, tenant_id, name, provider, reference)
     values ('sec-db-a', 'tenant-a', 'memory-db', 'env', 'MEMORY_DB_PASSWORD_A'),
            ('sec-embed-a', 'tenant-a', 'memory-embed', 'env', 'MEMORY_EMBED_KEY_A'),
            ('sec-db-b', 'tenant-b', 'memory-db', 'env', 'MEMORY_DB_PASSWORD_B')`,
  );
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

describe("MEM-20 memory control plane", () => {
  it("registers, tests and binds stores and immutable category versions headlessly", { timeout: 30_000 }, async () => {
    const created = await request("POST", "/v1/memory/stores", {
      name: "north-vector",
      kind: "pgvector",
      modes: ["exact", "lexical", "semantic", "hybrid"],
      secretRef: "sec-db-a",
      embedding: {
        provider: "openai-compatible",
        model: "embed-v1",
        modelVersion: "2026-01",
        dimensions: 32,
        remote: true,
        secretRef: "sec-embed-a",
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const store = created.body.store;
    expect(store).toMatchObject({
      name: "north-vector",
      kind: "pgvector",
      durability: "database",
      secretRef: "sec-db-a",
      embedding: { provider: "openai-compatible", dimensions: 32, remote: true },
    });
    expect(JSON.stringify(created.body)).not.toContain("MEMORY_DB_PASSWORD_A");
    expect(JSON.stringify(created.body)).not.toContain("MEMORY_EMBED_KEY_A");

    const listed = await request("GET", "/v1/memory/stores");
    expect(listed.body.stores).toHaveLength(1);
    const health = await request("POST", `/v1/memory/stores/${store.id}/test`, {});
    expect(health.status, JSON.stringify(health.body)).toBe(200);
    expect(health.body.health).toMatchObject({
      status: "ready",
      indexReady: true,
      secretReference: { configured: true, available: true },
      embedding: { configured: true, provider: "openai-compatible" },
    });
    expect(JSON.stringify(health.body)).not.toContain("MEMORY_DB_PASSWORD_A");

    const category = await request("POST", "/v1/memory/categories", categoryV1);
    expect(category.status, JSON.stringify(category.body)).toBe(201);
    expect(category.body.category).toMatchObject({
      categoryId: "appointment-preferences",
      version: 1,
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const versions = await request(
      "GET",
      "/v1/memory/categories/appointment-preferences/versions",
    );
    expect(versions.body.versions).toHaveLength(1);

    const preview = await request("POST", "/v1/memory/bindings/preview", {
      storeId: store.id,
      categories: [{ categoryId: "appointment-preferences", version: 1 }],
      allowedModes: ["exact", "lexical", "semantic", "hybrid"],
      defaultMode: "hybrid",
      limits: { maxEntries: 5, maxTokens: 400, minSimilarity: 0.35 },
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.preview).toMatchObject({
      ready: true,
      blockers: [],
      categories: [{ categoryId: "appointment-preferences", version: 1 }],
      effective: { defaultMode: "hybrid", remoteQueryTextAllowed: false },
    });

    const binding = await request("POST", "/v1/memory/bindings", {
      name: "dispatch-binding",
      storeId: store.id,
      categories: [{ categoryId: "appointment-preferences", version: 1 }],
      allowedModes: ["exact", "lexical", "semantic"],
      defaultMode: "lexical",
      allowRemoteQueryText: false,
      limits: { maxEntries: 5, maxTokens: 400, minSimilarity: 0.35 },
    });
    expect(binding.status, JSON.stringify(binding.body)).toBe(201);
    expect(binding.body.binding).toMatchObject({
      name: "dispatch-binding",
      storeId: store.id,
      required: true,
      outage: "fail",
    });
    const bindings = await request("GET", "/v1/memory/bindings");
    expect(bindings.body.bindings).toHaveLength(1);
    const fetched = await request("GET", `/v1/memory/bindings/${binding.body.binding.id}`);
    expect(fetched.body.binding.id).toBe(binding.body.binding.id);

    // Tenant isolation: another tenant sees no stores/bindings and cannot test the store.
    const otherStores = await request("GET", "/v1/memory/stores", undefined, "test-key-b");
    expect(otherStores.body.stores).toEqual([]);
    const otherTest = await request(
      "POST",
      `/v1/memory/stores/${store.id}/test`,
      {},
      "test-key-b",
    );
    expect(otherTest.status).toBe(404);
  });

  it("rejects raw credentials, missing refs, immutable version conflicts and incompatible bindings", { timeout: 30_000 }, async () => {
    const rawCredential = await request("POST", "/v1/memory/stores", {
      name: "bad-store",
      kind: "postgres",
      apiKey: "should-not-be-accepted",
    });
    expect(rawCredential.status).toBe(400);
    expect(rawCredential.body.error.code).toBe("MEMORY_VALIDATION_ERROR");

    const missingSecret = await request("POST", "/v1/memory/stores", {
      name: "missing-secret",
      kind: "postgres",
      modes: ["exact", "lexical"],
      secretRef: "sec-missing",
    });
    expect(missingSecret.status).toBe(400);
    expect(missingSecret.body.error.code).toBe("UNKNOWN_SECRET_REF");

    const memoryStore = await request("POST", "/v1/memory/stores", {
      name: "local-memory",
      kind: "in-memory",
    });
    expect(memoryStore.status).toBe(201);
    expect(memoryStore.body.store.modes).toEqual(["exact", "lexical"]);
    const duplicate = await request("POST", "/v1/memory/stores", {
      name: "local-memory",
      kind: "in-memory",
    });
    expect(duplicate.status).toBe(409);

    const noEmbedding = await request("POST", "/v1/memory/stores", {
      name: "vector-no-embedding",
      kind: "pgvector",
      modes: ["exact", "semantic"],
      secretRef: "sec-db-a",
    });
    expect(noEmbedding.status).toBe(201);
    const health = await request(
      "POST",
      `/v1/memory/stores/${noEmbedding.body.store.id}/test`,
      {},
    );
    expect(health.body.health.status).toBe("misconfigured");
    expect(health.body.health.blockers.map((item: any) => item.code)).toContain(
      "EMBEDDING_PROVIDER_MISSING",
    );

    const first = await request("POST", "/v1/memory/categories", categoryV1);
    expect(first.status).toBe(201);
    const duplicateCategory = await request("POST", "/v1/memory/categories", categoryV1);
    expect(duplicateCategory.status).toBe(409);
    expect(duplicateCategory.body.error.code).toBe("MEMORY_CATEGORY_VERSION_EXISTS");
    const outOfOrder = await request("POST", "/v1/memory/categories", {
      ...categoryV1,
      version: 3,
    });
    expect(outOfOrder.status).toBe(409);
    expect(outOfOrder.body.error.code).toBe("MEMORY_CATEGORY_VERSION_OUT_OF_ORDER");
    const second = await request("POST", "/v1/memory/categories", {
      ...categoryV1,
      version: 2,
      retentionDays: 120,
    });
    expect(second.status).toBe(201);

    const missingCategory = await request("POST", "/v1/memory/bindings/preview", {
      storeId: memoryStore.body.store.id,
      categories: [{ categoryId: "appointment-preferences", version: 9 }],
    });
    expect(missingCategory.body.preview.ready).toBe(false);
    expect(missingCategory.body.preview.blockers.map((item: any) => item.code)).toContain(
      "MEMORY_CATEGORY_VERSION_MISSING",
    );
    const unsupportedMode = await request("POST", "/v1/memory/bindings", {
      name: "bad-mode",
      storeId: memoryStore.body.store.id,
      categories: [{ categoryId: "appointment-preferences", version: 1 }],
      allowedModes: ["semantic"],
      defaultMode: "semantic",
    });
    expect(unsupportedMode.status).toBe(409);
    expect(unsupportedMode.body.error.details.blockers.map((item: any) => item.code)).toContain(
      "MEMORY_MODE_UNSUPPORTED",
    );
  });

  it("validates logical memory bindings in agent preflight and exports only logical refs", { timeout: 30_000 }, async () => {
    const store = await request("POST", "/v1/memory/stores", {
      name: "preflight-memory",
      kind: "in-memory",
    });
    await request("POST", "/v1/memory/categories", categoryV1);
    const binding = await request("POST", "/v1/memory/bindings", {
      name: "preflight-binding",
      storeId: store.body.store.id,
      categories: [{ categoryId: "appointment-preferences", version: 1 }],
      allowedModes: ["exact", "lexical"],
      defaultMode: "lexical",
    });
    const definition = {
      schemaVersion: "1.0",
      kind: "AgentDefinition",
      name: "memory-agent",
      declaredPermissions: [],
      config: {
        instructions: "Use permitted memory.",
        model: { model: "deterministic" },
        memoryBindingId: binding.body.binding.id,
      },
    };
    const ready = await request("POST", "/v1/agent-definitions/preflight", { definition });
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    expect(ready.body.plan.ready).toBe(true);
    expect(ready.body.plan.bindings.memory).toMatchObject({
      bindingId: binding.body.binding.id,
      storeId: store.body.store.id,
      modes: ["exact", "lexical"],
      ready: true,
    });
    expect(JSON.stringify(ready.body)).not.toContain("MEMORY_DB_PASSWORD_A");

    const missing = await request("POST", "/v1/agent-definitions/preflight", {
      definition: {
        ...definition,
        config: { ...definition.config, memoryBindingId: "membind_missing" },
      },
    });
    expect(missing.body.plan.ready).toBe(false);
    expect(missing.body.plan.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "MEMORY_BINDING_NOT_FOUND" }),
      ]),
    );

    const serialized = await request("POST", "/v1/agent-definitions/serialize", {
      definition,
      format: "json",
    });
    expect(serialized.status).toBe(200);
    expect(serialized.body.definition.config.memoryBindingId).toBe(binding.body.binding.id);
    expect(JSON.stringify(serialized.body)).not.toContain("sec-db-a");

    const wrongTenant = await request(
      "POST",
      "/v1/agent-definitions/preflight",
      { definition },
      "test-key-b",
    );
    expect(wrongTenant.body.plan.ready).toBe(false);
    expect(wrongTenant.body.plan.blockers.map((item: any) => item.code)).toContain(
      "MEMORY_BINDING_NOT_FOUND",
    );
  });

  it("enforces separate manage/read permissions, revocation and redacted audit metadata", { timeout: 30_000 }, async () => {
    const created = await request(
      "POST",
      "/v1/memory/stores",
      { name: "managed-store", kind: "in-memory" },
      "manager-key",
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const health = await request(
      "POST",
      `/v1/memory/stores/${created.body.store.id}/test`,
      {},
      "manager-key",
    );
    expect(health.status).toBe(200);
    expect(health.body.health.status).toBe("ready");

    // A record-read grant cannot manage configuration/health, and a manage grant cannot be assumed to read facts.
    const viewerCreate = await request(
      "POST",
      "/v1/memory/stores",
      { name: "viewer-store", kind: "in-memory" },
      "viewer-key",
    );
    expect(viewerCreate.status).toBe(403);
    expect(viewerCreate.body.error.code).toBe("FORBIDDEN");
    const viewerList = await request("GET", "/v1/memory/stores", undefined, "viewer-key");
    expect(viewerList.status).toBe(403);

    // Revocation blocks the next operation immediately.
    await db.query(
      `update api_keys set revoked_at = now() where principal_id = 'manager-a'`,
    );
    const revoked = await request(
      "POST",
      "/v1/memory/stores",
      { name: "after-revoke", kind: "in-memory" },
      "manager-key",
    );
    expect(revoked.status).toBe(401);

    // Audit metadata carries safe identifiers only, never raw values, lookup text or secrets.
    const auditRows = await db.query<{ metadata: Record<string, unknown> }>(
      `select metadata from audit_log where tenant_id = 'tenant-a' and action like 'memory_%' order by id`,
    );
    expect(auditRows.length).toBeGreaterThan(0);
    for (const row of auditRows) {
      expect(row.metadata).not.toHaveProperty("value");
      expect(row.metadata).not.toHaveProperty("queryText");
      expect(row.metadata).not.toHaveProperty("secretRef");
      expect(JSON.stringify(row.metadata)).not.toContain("MEMORY_DB_PASSWORD_A");
    }
  });
});
