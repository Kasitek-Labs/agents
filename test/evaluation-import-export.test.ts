import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for evaluation import/export tests");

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
  workerId: "evaluation-import-worker",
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
      datasetRef: { name: "faq", version: "1" },
    },
  ],
};

async function request(method: string, url: string, payload?: unknown, key = "test-key") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function seedSourceCatalog() {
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
  await request("POST", `/v1/evaluations/datasets/${dataset.body.resource.id}/publish`, { expectedRevision: 1 });

  const grader = await request("POST", "/v1/evaluations/graders", {
    name: "tone-check",
    payload: { type: "text", op: "contains", value: "sorry" },
  });
  expect(grader.status).toBe(201);
  await request("POST", `/v1/evaluations/graders/${grader.body.resource.id}/publish`, { expectedRevision: 1 });

  const suite = await request("POST", "/v1/evaluations/suites", { name: "field-exceptions", payload: suitePayload });
  expect(suite.status).toBe(201);
  await request("POST", `/v1/evaluations/suites/${suite.body.resource.id}/publish`, { expectedRevision: 1 });
  return suite.body.resource.id as string;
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
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter([]) });
  await app.listen({ port: 0, host: "127.0.0.1" });
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-62 portable suite import/export", () => {
  it("round-trips an exported suite into a fresh tenant with reviewed mappings", async () => {
    const suiteId = await seedSourceCatalog();
    const exported = await request("GET", `/v1/evaluations/suites/${suiteId}/export`);
    expect(exported.status).toBe(200);
    const document = exported.body.document;
    expect(document).toMatchObject({ kind: "EvaluationSuiteExport" });
    expect(document.datasets.map((d: any) => d.name)).toEqual(["faq"]);
    expect(document.graders.map((g: any) => g.name)).toEqual(["tone-check"]);
    expect(document.suite.digest).toMatch(/^[0-9a-f]{64}$/);

    // Preview into tenant B: creates suite + both dependencies, creates nothing yet.
    const preview = await request("POST", "/v1/evaluations/imports/preview", { document }, "test-key-b");
    expect(preview.status).toBe(200);
    expect(preview.body.plan.blockers).toEqual([]);
    expect(preview.body.plan.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "dataset", action: "create" }),
        expect.objectContaining({ kind: "grader", action: "create" }),
        expect.objectContaining({ kind: "suite", action: "create" }),
      ]),
    );
    const suitesBefore = await request("GET", "/v1/evaluations/suites", undefined, "test-key-b");
    expect(suitesBefore.body.resources).toHaveLength(0);

    const committed = await request("POST", "/v1/evaluations/imports", { document }, "test-key-b");
    expect(committed.status).toBe(201);
    expect(committed.body.resource.id).not.toBe(suiteId);
    expect(committed.body.revision.payload).toEqual(suitePayload);
    expect(committed.body.revision.dependencies.import.sourceDigest).toBe(document.suite.digest);

    const datasets = await request("GET", "/v1/evaluations/datasets", undefined, "test-key-b");
    expect(datasets.body.resources.map((r: any) => r.name)).toEqual(["faq"]);

    // Repeating the same import cannot silently overwrite: collision + already-applied.
    const repeatPreview = await request("POST", "/v1/evaluations/imports/preview", { document }, "test-key-b");
    expect(repeatPreview.body.plan.blockers).toContainEqual(
      expect.objectContaining({ code: "IMPORT_ALREADY_APPLIED" }),
    );
    const repeat = await request("POST", "/v1/evaluations/imports", { document }, "test-key-b");
    expect(repeat.status).toBe(409);
  });

  it("remaps names explicitly and rewrites suite references", async () => {
    const suiteId = await seedSourceCatalog();
    const exported = await request("GET", `/v1/evaluations/suites/${suiteId}/export`);
    const remapping = {
      suiteName: "field-exceptions-copy",
      datasets: { faq: "support-faq" },
      graders: { "tone-check": "polite-tone" },
    };
    const committed = await request(
      "POST",
      "/v1/evaluations/imports",
      { document: exported.body.document, remapping },
      "test-key-b",
    );
    expect(committed.status).toBe(201);
    expect(committed.body.resource.name).toBe("field-exceptions-copy");
    const task = (committed.body.revision.payload.tasks as any[])[0];
    expect(task.datasetRef.name).toBe("support-faq");
    expect(task.graderRefs[0].id).toBe("polite-tone");
    const datasets = await request("GET", "/v1/evaluations/datasets", undefined, "test-key-b");
    expect(datasets.body.resources.map((r: any) => r.name)).toEqual(["support-faq"]);
  });

  it("blocks unresolved dependencies and rejects credentials/executable content", async () => {
    const suiteId = await seedSourceCatalog();
    const exported = await request("GET", `/v1/evaluations/suites/${suiteId}/export`);
    const document = exported.body.document;

    // Strip a bundled dependency: destination cannot resolve it.
    const incomplete = { ...document, datasets: [], graders: document.graders };
    const preview = await request("POST", "/v1/evaluations/imports/preview", { document: incomplete }, "test-key-b");
    expect(preview.body.plan.blockers).toContainEqual(expect.objectContaining({ code: "UNRESOLVED_DEPENDENCY" }));
    const commit = await request("POST", "/v1/evaluations/imports", { document: incomplete }, "test-key-b");
    expect(commit.status).toBe(400);

    const withSecret = JSON.parse(JSON.stringify(document));
    withSecret.suite.payload.tasks[0].apiKey = "sk_live_should_never_import";
    const secretPreview = await request("POST", "/v1/evaluations/imports/preview", { document: withSecret }, "test-key-b");
    expect(secretPreview.status).toBe(400);
    expect(secretPreview.body.error.code).toBe("CREDENTIALS_REJECTED");

    const withCode = JSON.parse(JSON.stringify(document));
    withCode.suite.payload.tasks[0].handler = "require('child_process')";
    const codePreview = await request("POST", "/v1/evaluations/imports/preview", { document: withCode }, "test-key-b");
    expect(codePreview.status).toBe(400);
    expect(codePreview.body.error.code).toBe("EXECUTABLE_REJECTED");

    // Nothing was created in tenant B by the rejected attempts.
    const suites = await request("GET", "/v1/evaluations/suites", undefined, "test-key-b");
    expect(suites.body.resources).toHaveLength(0);
  });
});
