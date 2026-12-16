import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for evaluation catalog tests");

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
  workerId: "evaluation-catalog-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const suitePayload = {
  schemaVersion: "1.0",
  id: "field-exceptions",
  title: "Field exceptions",
  suiteKind: "regression",
  tasks: [
    {
      id: "late-arrival",
      title: "Late arrival",
      turns: [{ content: "Technician is late" }],
      graders: [{ type: "text", op: "contains", value: "sorry" }],
      graderRefs: [{ id: "tone-check" }],
    },
  ],
};

async function request(
  method: string,
  url: string,
  payload?: unknown,
  options: { key?: string; projectId?: string; environmentId?: string } = {},
) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: {
      authorization: `Bearer ${options.key ?? "test-key"}`,
      ...(options.projectId ? { "x-project-id": options.projectId } : {}),
      ...(options.environmentId ? { "x-environment-id": options.environmentId } : {}),
    },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function startApp() {
  if (app) await app.close();
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter([]) });
  await app.listen({ port: 0, host: "127.0.0.1" });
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
    tenantId: "tenant-b",
    tenantName: "Bravo",
    principalId: "principal-b",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key-b",
  });
  await startApp();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-61 scoped evaluation catalog", () => {
  it("creates drafts with optimistic concurrency, publishes immutably, and survives restart", async () => {
    const grader = await request("POST", "/v1/evaluations/graders", {
      name: "tone-check",
      payload: { type: "text", op: "contains", value: "sorry" },
    });
    expect(grader.status).toBe(201);
    const created = await request("POST", "/v1/evaluations/suites", {
      name: "field-exceptions",
      payload: suitePayload,
    });
    expect(created.status).toBe(201);
    const suiteId = created.body.resource.id as string;
    expect(created.body.revision).toMatchObject({ revision: 1, status: "draft" });
    const draftDigest = created.body.revision.digest as string;
    expect(draftDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(created.body.revision.dependencies).toMatchObject({ graders: ["tone-check"] });

    const duplicate = await request("POST", "/v1/evaluations/suites", {
      name: "field-exceptions",
      payload: suitePayload,
    });
    expect(duplicate.status).toBe(409);

    const updatedPayload = { ...suitePayload, title: "Field exceptions v2" };
    const updated = await request("PUT", `/v1/evaluations/suites/${suiteId}/draft`, {
      payload: updatedPayload,
      expectedRevision: 1,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.revision.digest).not.toBe(draftDigest);

    const stale = await request("PUT", `/v1/evaluations/suites/${suiteId}/draft`, {
      payload: suitePayload,
      expectedRevision: 99,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("REVISION_CONFLICT");

    const published = await request("POST", `/v1/evaluations/suites/${suiteId}/publish`, { expectedRevision: 1 });
    expect(published.status).toBe(200);
    expect(published.body.revision.status).toBe("published");
    const publishedDigest = published.body.revision.digest as string;

    // Editing after publish creates a new draft revision; published stays immutable.
    const nextDraft = await request("PUT", `/v1/evaluations/suites/${suiteId}/draft`, {
      payload: { ...updatedPayload, title: "Field exceptions v3" },
      expectedRevision: 1,
    });
    expect(nextDraft.status).toBe(200);
    expect(nextDraft.body.revision).toMatchObject({ revision: 2, status: "draft" });

    const fetchedV1 = await request("GET", `/v1/evaluations/suites/${suiteId}/revisions/1`);
    expect(fetchedV1.body.revision.digest).toBe(publishedDigest);
    expect(fetchedV1.body.revision.payload.title).toBe("Field exceptions v2");

    // Restart the server: exact previous revision + digest still fetchable.
    await startApp();
    const afterRestart = await request("GET", `/v1/evaluations/suites/${suiteId}/revisions/1`);
    expect(afterRestart.status).toBe(200);
    expect(afterRestart.body.revision.digest).toBe(publishedDigest);
  });

  it("isolates tenants and projects, validates payloads, and archives", async () => {
    const graderB = await request(
      "POST",
      "/v1/evaluations/graders",
      { name: "tone-check", payload: { type: "text", op: "contains", value: "sorry" } },
      "test-key-b",
    );
    expect(graderB.status).toBe(201);
    const projectA = await request("POST", "/v1/projects", { name: "Project A" });
    const projectB = await request("POST", "/v1/projects", { name: "Project B" });
    expect(projectA.status).toBe(201);
    expect(projectB.status).toBe(201);
    const projA = projectA.body.project.id as string;
    const projB = projectB.body.project.id as string;
    const envA = (await request("POST", "/v1/environments", { projectId: projA, name: "test-a" })).body.environment.id as string;
    const envB = (await request("POST", "/v1/environments", { projectId: projB, name: "test-b" })).body.environment.id as string;
    const scopeA = { projectId: projA, environmentId: envA };
    const scopeB = { projectId: projB, environmentId: envB };

    const inA = await request(
      "POST",
      "/v1/evaluations/suites",
      { name: "scoped-suite", payload: suitePayload },
      scopeA,
    );
    expect(inA.status).toBe(201);
    const suiteId = inA.body.resource.id as string;

    // Same name in the other tenant is independent.
    const inB = await request(
      "POST",
      "/v1/evaluations/suites",
      { name: "scoped-suite", payload: suitePayload },
      { key: "test-key-b" },
    );
    expect(inB.status).toBe(201);
    expect(inB.body.resource.id).not.toBe(suiteId);

    // Same tenant, different project: invisible and not found.
    const listB = await request("GET", "/v1/evaluations/suites", undefined, scopeB);
    expect(listB.body.resources.map((r: any) => r.id)).not.toContain(suiteId);
    const getB = await request("GET", `/v1/evaluations/suites/${suiteId}`, undefined, scopeB);
    expect(getB.status).toBe(404);

    const invalid = await request("POST", `/v1/evaluations/suites/${suiteId}/validate`, {
      payload: { schemaVersion: "1.0", id: "bad", tasks: [] },
    }, scopeA);
    expect(invalid.body.valid).toBe(false);
    expect(invalid.body.issues).toContainEqual(expect.objectContaining({ code: "EMPTY_TASKS" }));

    const valid = await request("POST", `/v1/evaluations/suites/${suiteId}/validate`, {}, scopeA);
    expect(valid.body.valid).toBe(true);

    const archived = await request("POST", `/v1/evaluations/suites/${suiteId}/archive`, {}, scopeA);
    expect(archived.status).toBe(200);
    const listAfter = await request("GET", "/v1/evaluations/suites", undefined, scopeA);
    expect(listAfter.body.resources.map((r: any) => r.id)).not.toContain(suiteId);
    // History remains fetchable by exact revision after archive.
    const history = await request("GET", `/v1/evaluations/suites/${suiteId}/revisions/1`, undefined, scopeA);
    expect(history.status).toBe(200);
  });

  it("catalogs datasets and graders with the same revision discipline", async () => {
    const dataset = await request("POST", "/v1/evaluations/datasets", {
      name: "faq",
      payload: {
        format: "jsonl",
        rows: [
          { id: "q1", input: { content: "Where is my invoice?" } },
          { id: "q2", input: { content: "Refund window?" } },
        ],
      },
    });
    expect(dataset.status).toBe(201);
    const datasetId = dataset.body.resource.id as string;
    const publishedDataset = await request("POST", `/v1/evaluations/datasets/${datasetId}/publish`, { expectedRevision: 1 });
    expect(publishedDataset.body.revision.status).toBe("published");

    const grader = await request("POST", "/v1/evaluations/graders", {
      name: "tone-check",
      payload: { type: "text", op: "contains", value: "sorry" },
    });
    expect(grader.status).toBe(201);
    const badGrader = await request("POST", "/v1/evaluations/graders", {
      name: "evil",
      payload: { type: "run_shell", command: "rm -rf /" },
    });
    expect(badGrader.status).toBe(400);
  });
});
