import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  createKnowledgeService,
  type KnowledgeService,
} from "../packages/core/src/knowledge/index.js";
import { preflightAgentDefinition } from "../packages/core/src/preflight.js";
import type { PortableAgentDefinition } from "../packages/core/src/agent-definition.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for knowledge access tests");

let db: Database;
let app: FastifyInstance;
let knowledge: KnowledgeService;
let storageDir: string;
let serverConfig: ServerConfig;

function config(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { apiKey: "", model: "scripted" },
    workerId: "knowledge-access-worker",
    rateLimitPerMinute: 10_000,
    registrationMode: "invite",
    publicBaseUrl: "https://example.test",
    knowledge: {
      storage: { backend: "local", dir: storageDir },
      embedding: {
        provider: "deterministic",
        model: "deterministic-1536",
        dimensions: 1536,
        batchSize: 16,
        concurrency: 2,
        maxRetries: 1,
        maxInputTokens: 8191,
      },
      chunkSize: 120,
      chunkOverlap: 20,
      maxFileBytes: 5_000_000,
      allowedMimeTypes: ["text/markdown", "text/plain", "application/json"],
      reranker: { provider: "lexical", timeoutMs: 1000 },
      cache: { ttlMs: 0, maxEntries: 0 },
      redaction: { enabled: false, pii: false, secrets: false },
      citationMode: "document",
      maxSearchLimit: 20,
      indexBackend: "pgvector",
    },
    ...overrides,
  } as ServerConfig;
}

async function request(
  method: string,
  url: string,
  payload?: unknown,
  key = "test-key",
) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function download(kbId: string, documentId: string, key = "test-key", grant?: string) {
  const response = await app.inject({
    method: "GET",
    url: `/v1/knowledge-bases/${kbId}/documents/${documentId}/download${grant ? `?grant=${encodeURIComponent(grant)}` : ""}`,
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, text: response.body };
}

async function createKnowledgeBase(name = "Policies") {
  const response = await request("POST", "/v1/knowledge-bases", { name });
  expect(response.status).toBe(201);
  return response.body.knowledgeBase.id as string;
}

async function upload(kbId: string, filename: string, content: string) {
  const session = await request("POST", `/v1/knowledge-bases/${kbId}/upload-sessions`, {
    filename,
    mimeType: "text/markdown",
    sizeBytes: Buffer.byteLength(content),
  });
  expect(session.status).toBe(201);
  const sessionId = session.body.uploadSession.id as string;
  const put = await app.inject({
    method: "PUT",
    url: `/v1/knowledge-bases/${kbId}/upload-sessions/${sessionId}`,
    payload: Buffer.from(content),
    headers: {
      authorization: "Bearer test-key",
      "content-type": "application/octet-stream",
    },
  });
  expect(put.statusCode).toBe(204);
  const complete = await request("POST", `/v1/knowledge-bases/${kbId}/upload-sessions/${sessionId}/complete`, {});
  expect(complete.status).toBe(201);
  await knowledge.processJob(complete.body.job.id);
  const document = await knowledge.getDocument("tenant-a", kbId, complete.body.document.id);
  return document as unknown as Record<string, any>;
}

async function search(kbId: string, query: string, key = "test-key") {
  const response = await request("POST", `/v1/knowledge-bases/${kbId}/search`, { query, debug: true }, key);
  expect(response.status).toBe(200);
  return response.body as Record<string, any>;
}

async function restrictToA2(kbId: string, documentId: string) {
  const patched = await request(
    "PATCH",
    `/v1/knowledge-bases/${kbId}/documents/${documentId}/acl`,
    { acl: { principals: ["principal-a2"] } },
  );
  expect(patched.status).toBe(200);
}

beforeEach(async () => {
  if (!db) {
    db = createDatabase(databaseUrl);
    await migrate(db);
  }
  await resetDatabase(db);
  storageDir = await mkdtemp(join(tmpdir(), "kasitek-knowledge-access-"));
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-a",
    apiKey: "test-key",
    grants: [],
    role: "admin",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-a2",
    apiKey: "test-key-a2",
    grants: [],
    role: "user",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    principalId: "principal-b",
    apiKey: "test-key-b",
    grants: [],
    role: "admin",
  });
  serverConfig = config();
  knowledge = createKnowledgeService(db, serverConfig, { workerId: "knowledge-access-test" });
  app = buildApp({
    db,
    config: serverConfig,
    modelFactory: () => {
      throw new Error("model not used");
    },
    knowledge,
  });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-59 document ACL enforcement on delivery", () => {
  it("denies detail, chunks, download and listing to principals outside the ACL", async () => {
    const kbId = await createKnowledgeBase();
    const document = await upload(kbId, "handbook.md", "# Leave\n\nEmployees receive 25 days of annual leave.");
    await restrictToA2(kbId, document.id);

    const ownerDetail = await request("GET", `/v1/knowledge-bases/${kbId}/documents/${document.id}`);
    expect(ownerDetail.status).toBe(403);
    expect(ownerDetail.body.error.code).toBe("KNOWLEDGE_ACCESS_DENIED");

    const ownerChunks = await request("GET", `/v1/knowledge-bases/${kbId}/documents/${document.id}/chunks`);
    expect(ownerChunks.status).toBe(403);

    const ownerDownload = await download(kbId, document.id);
    expect(ownerDownload.status).toBe(403);
    expect(ownerDownload.text).not.toContain("annual leave");

    const ownerList = await request("GET", `/v1/knowledge-bases/${kbId}/documents`);
    expect(ownerList.body.documents).toEqual([]);

    const allowedDetail = await request("GET", `/v1/knowledge-bases/${kbId}/documents/${document.id}`, undefined, "test-key-a2");
    expect(allowedDetail.status).toBe(200);
    const allowedChunks = await request("GET", `/v1/knowledge-bases/${kbId}/documents/${document.id}/chunks`, undefined, "test-key-a2");
    expect(allowedChunks.status).toBe(200);
    expect(allowedChunks.body.chunks.length).toBeGreaterThan(0);
    const allowedDownload = await download(kbId, document.id, "test-key-a2");
    expect(allowedDownload.status).toBe(200);
    expect(allowedDownload.text).toContain("annual leave");
    const allowedList = await request("GET", `/v1/knowledge-bases/${kbId}/documents`, undefined, "test-key-a2");
    expect(allowedList.body.documents.map((d: any) => d.id)).toEqual([document.id]);
  });

  it("issues bounded citation grants and rechecks the live ACL on delivery", async () => {
    const kbId = await createKnowledgeBase();
    const document = await upload(kbId, "policy.md", "# Policy\n\nThe quixotic retrieval term appears here.");
    await restrictToA2(kbId, document.id);

    const denied = await request("GET", `/v1/knowledge/citations/access?documentId=${document.id}`);
    expect(denied.status).toBe(200);
    expect(denied.body).toMatchObject({ accessible: false, reason: "denied" });
    expect(denied.body.grant).toBeUndefined();

    const allowed = await request("GET", `/v1/knowledge/citations/access?documentId=${document.id}`, undefined, "test-key-a2");
    expect(allowed.body.accessible).toBe(true);
    const grant = allowed.body.grant as string;
    expect(typeof grant).toBe("string");

    const withGrant = await download(kbId, document.id, "test-key-a2", grant);
    expect(withGrant.status).toBe(200);

    const tampered = await download(kbId, document.id, "test-key-a2", `${grant}x`);
    expect(tampered.status).toBe(403);

    // Tightening the ACL after issuance revokes delivery despite the grant.
    await db.query(`update knowledge_documents set acl = $2::jsonb where id = $1`, [
      document.id,
      JSON.stringify({ principals: ["someone-else"] }),
    ]);
    const afterTighten = await download(kbId, document.id, "test-key-a2", grant);
    expect(afterTighten.status).toBe(403);

    // Restoring the ACL admits the still-unexpired grant again.
    await restrictToA2(kbId, document.id);
    const restored = await download(kbId, document.id, "test-key-a2", grant);
    expect(restored.status).toBe(200);

    const crossTenant = await request("GET", `/v1/knowledge/citations/access?documentId=${document.id}`, undefined, "test-key-b");
    expect(crossTenant.body).toMatchObject({ accessible: false, reason: "not_found" });
  });
});

describe("AGT-59 retention expiry", () => {
  it("stops serving expired documents in search, listing and delivery until cleared", async () => {
    const kbId = await createKnowledgeBase();
    const document = await upload(kbId, "seasonal.md", "# Seasonal\n\nThe zephyrterm clause applies this quarter.");

    const before = await search(kbId, "zephyrterm");
    expect(before.snippets.length).toBeGreaterThan(0);

    const bad = await request("PATCH", `/v1/knowledge-bases/${kbId}/documents/${document.id}/retention`, {
      expiresAt: "not-a-date",
    });
    expect(bad.status).toBe(400);

    const expired = await request("PATCH", `/v1/knowledge-bases/${kbId}/documents/${document.id}/retention`, {
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    expect(expired.status).toBe(200);

    const after = await search(kbId, "zephyrterm");
    expect(after.noEvidence).toBe(true);

    const list = await request("GET", `/v1/knowledge-bases/${kbId}/documents`);
    expect(list.body.documents).toEqual([]);

    const detail = await request("GET", `/v1/knowledge-bases/${kbId}/documents/${document.id}`);
    expect(detail.status).toBe(410);
    expect(detail.body.error.code).toBe("KNOWLEDGE_EXPIRED");

    const got = await download(kbId, document.id);
    expect(got.status).toBe(410);
    expect(got.text).not.toContain("zephyrterm");

    const access = await request("GET", `/v1/knowledge/citations/access?documentId=${document.id}`);
    expect(access.body).toMatchObject({ accessible: false, reason: "expired" });

    const cleared = await request("PATCH", `/v1/knowledge-bases/${kbId}/documents/${document.id}/retention`, {
      expiresAt: null,
    });
    expect(cleared.status).toBe(200);
    const restoredDownload = await download(kbId, document.id);
    expect(restoredDownload.status).toBe(200);
    const restoredSearch = await search(kbId, "zephyrterm");
    expect(restoredSearch.snippets.length).toBeGreaterThan(0);
  });
});

describe("AGT-59 preflight knowledge visibility", () => {
  it("reports accessible document counts and warns when the principal sees none", async () => {
    const kbId = await createKnowledgeBase();
    const document = await upload(kbId, "restricted.md", "# Restricted\n\nThe invisibleterm content is here.");
    await restrictToA2(kbId, document.id);

    const definition = {
      schemaVersion: "1.0",
      kind: "AgentDefinition",
      name: "kb-agent",
      declaredPermissions: [],
      config: {
        instructions: "Help.",
        model: { model: "deterministic" },
        knowledgeBaseIds: [kbId],
      },
    } as unknown as PortableAgentDefinition;
    const scope = { tenantId: "tenant-a", projectId: null, environmentId: null, legacyDefault: true };

    const outsider = await preflightAgentDefinition(db, serverConfig, {
      definition,
      scope,
      principalGrants: [],
      principalId: "principal-a",
    });
    expect(outsider.bindings.knowledgeBases).toMatchObject([{ id: kbId, accessibleDocuments: 0 }]);
    expect(outsider.warnings).toContainEqual(expect.objectContaining({ code: "KNOWLEDGE_NO_ACCESS" }));

    const insider = await preflightAgentDefinition(db, serverConfig, {
      definition,
      scope,
      principalGrants: [],
      principalId: "principal-a2",
    });
    expect(insider.bindings.knowledgeBases).toMatchObject([{ id: kbId, accessibleDocuments: 1 }]);
    expect(insider.warnings.map((w) => w.code)).not.toContain("KNOWLEDGE_NO_ACCESS");
  });
});
