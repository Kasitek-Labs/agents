import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for evaluation preview tests");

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
  workerId: "evaluation-preview-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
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

const suitePayload = {
  schemaVersion: "1.0",
  id: "field-exceptions",
  title: "Field exceptions",
  suiteKind: "regression",
  tasks: [
    {
      id: "tone",
      title: "Tone",
      turns: [{ content: "Technician is late" }],
      graders: [{ type: "text", op: "contains", value: "sorry" }],
    },
    {
      id: "tool-use",
      title: "Tool use",
      turns: [{ content: "Check availability" }],
      graders: [{ type: "tool_calls", op: "must_call", name: "availability" }],
      datasetRef: { name: "faq", version: "1" },
    },
  ],
};

let agentId: string;
let pointerDeploymentId: string;
let v2VersionId: string;
let suiteId: string;
let expensiveVersionId: string;

async function seedCatalogAndAgent() {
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

  const suite = await request("POST", "/v1/evaluations/suites", { name: "field-exceptions", payload: suitePayload });
  expect(suite.status).toBe(201);
  suiteId = suite.body.resource.id;
  await request("POST", `/v1/evaluations/suites/${suiteId}/publish`, { expectedRevision: 1 });

  const created = await request("POST", "/v1/agents", {
    name: "candidate-agent",
    config: {
      instructions: "Coordinate field jobs.",
      model: { model: "scripted" },
      tools: [
        {
          name: "availability",
          description: "Check availability",
          kind: "echo",
          inputSchema: { type: "object", properties: { customerId: { type: "string" } } },
        },
      ],
    },
  });
  expect(created.status).toBe(200);
  agentId = created.body.id;
  const activated = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: created.body.versionId });
  expect(activated.status).toBe(201);
  pointerDeploymentId = activated.body.pointer.deploymentId;

  const v2 = await request("POST", `/v1/agents/${agentId}/versions`, {
    config: {
      instructions: "Coordinate field jobs v2.",
      model: { model: "scripted" },
      tools: [
        {
          name: "availability",
          description: "Check availability",
          kind: "echo",
          inputSchema: { type: "object", properties: { customerId: { type: "string" } } },
        },
      ],
    },
  });
  expect(v2.status).toBe(200);
  v2VersionId = v2.body.id;

  const expensive = await request("POST", `/v1/agents/${agentId}/versions`, {
    config: { instructions: "Expensive.", model: { model: "some-expensive-model" } },
  });
  expect(expensive.status).toBe(200);
  expensiveVersionId = expensive.body.id;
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
  await db.query(
    `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
     values ('tenant-a', 'openai', 'http://127.0.0.1:9', 'scripted', 'dummy-encrypted')`,
  );
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter([]) });
  await app.listen({ port: 0, host: "127.0.0.1" });
  await seedCatalogAndAgent();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

async function effectCounts() {
  const deployments = await db.one<{ count: number }>(`select count(*)::int as count from deployments`);
  const sessions = await db.one<{ count: number }>(`select count(*)::int as count from sessions`);
  const runs = await db.one<{ count: number }>(`select count(*)::int as count from runs`);
  return { deployments: deployments?.count ?? 0, sessions: sessions?.count ?? 0, runs: runs?.count ?? 0 };
}

describe("AGT-63 budgeted evaluation preview", () => {
  it("previews counts, isolation, budget and digest in mock mode with zero effects", async () => {
    const before = await effectCounts();
    const preview = await request("POST", "/v1/evaluations/preview", {
      suiteId,
      mode: "mock",
      repeat: 2,
      maxConcurrent: 2,
      budget: { currency: "USD", limitMinor: 500, hardLimit: true },
    });
    expect(preview.status).toBe(200);
    const p = preview.body.preview;
    expect(p).toMatchObject({
      exploratory: false,
      mode: "mock",
      isolationMode: "mock",
      approvedIdentity: "principal-a",
      trialCount: 6,
      taskCount: 2,
      repeat: 2,
    });
    expect(p.candidate).toBeNull();
    expect(p.blockers).toEqual([]);
    expect(p.previewDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(new Date(p.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(await effectCounts()).toEqual(before);

    // Budget changes change the digest (stale admission detection input).
    const otherBudget = await request("POST", "/v1/evaluations/preview", {
      suiteId,
      mode: "mock",
      repeat: 2,
      budget: { currency: "USD", limitMinor: 900, hardLimit: true },
    });
    expect(otherBudget.body.preview.previewDigest).not.toBe(p.previewDigest);
  });

  it("marks draft suites exploratory and blocks pointer-active production targets in sandbox mode", async () => {
    const draft = await request("POST", "/v1/evaluations/suites", {
      name: "draft-suite",
      payload: suitePayload,
    });
    const draftPreview = await request("POST", "/v1/evaluations/preview", {
      suiteId: draft.body.resource.id,
      mode: "mock",
    });
    expect(draftPreview.body.preview.exploratory).toBe(true);

    const pointer = await request("POST", "/v1/evaluations/preview", {
      suiteId,
      mode: "sandbox",
      target: { deploymentId: pointerDeploymentId },
    });
    expect(pointer.body.preview.blockers).toContainEqual(
      expect.objectContaining({ path: "/target/deploymentId", code: "PRODUCTION_TARGET_FORBIDDEN" }),
    );

    const bound = await request("POST", "/v1/evaluations/preview", {
      suiteId,
      mode: "sandbox",
      target: { versionId: v2VersionId },
    });
    expect(bound.body.preview.candidate).toMatchObject({
      agentId,
      versionId: v2VersionId,
      deploymentId: null,
      pointerActive: false,
    });
    expect(bound.body.preview.isolationMode).toBe("sandbox-test-deployment");
    expect(bound.body.preview.blockers).toEqual([]);
  });

  it("blocks unknown billing under a hard budget and dangling dataset references precisely", async () => {
    const expensive = await request("POST", "/v1/evaluations/preview", {
      suiteId,
      mode: "sandbox",
      target: { versionId: expensiveVersionId },
      budget: { currency: "USD", limitMinor: 500, hardLimit: true },
    });
    expect(expensive.body.preview.blockers).toContainEqual(
      expect.objectContaining({ path: "/budget", code: "UNKNOWN_BILLING" }),
    );
    expect(expensive.body.preview.budget.pricingCovered).toBe(false);

    const danglingPayload = {
      ...suitePayload,
      tasks: [
        {
          id: "needs-dataset",
          turns: [{ content: "hi" }],
          graders: [{ type: "text", op: "contains", value: "ok" }],
          datasetRef: { name: "missing-dataset" },
        },
      ],
    };
    const danglingSuite = await request("POST", "/v1/evaluations/suites", {
      name: "dangling-suite",
      payload: danglingPayload,
    });
    const dangling = await request("POST", "/v1/evaluations/preview", {
      suiteId: danglingSuite.body.resource.id,
      mode: "mock",
    });
    expect(dangling.body.preview.blockers).toContainEqual(
      expect.objectContaining({ code: "DANGLING_DATASET_REF" }),
    );
  });

  it("resolves matching aliases per environment scope", async () => {
    const projectA = await request("POST", "/v1/projects", { name: "Eval A" });
    const projectB = await request("POST", "/v1/projects", { name: "Eval B" });
    const envA = (await request("POST", "/v1/environments", { projectId: projectA.body.project.id, name: "test" })).body.environment.id as string;
    const envB = (await request("POST", "/v1/environments", { projectId: projectB.body.project.id, name: "test" })).body.environment.id as string;
    const scopeA = { projectId: projectA.body.project.id as string, environmentId: envA };
    const scopeB = { projectId: projectB.body.project.id as string, environmentId: envB };

    const suiteA = await request("POST", "/v1/evaluations/suites", { name: "alias-suite", payload: suitePayload }, scopeA);
    const suiteB = await request(
      "POST",
      "/v1/evaluations/suites",
      { name: "alias-suite", payload: { ...suitePayload, title: "Other env suite" } },
      scopeB,
    );
    expect(suiteA.status).toBe(201);
    expect(suiteB.status).toBe(201);
    expect(suiteA.body.resource.id).not.toBe(suiteB.body.resource.id);

    const previewA = await request("POST", "/v1/evaluations/preview", { suiteId: suiteA.body.resource.id, mode: "mock" }, scopeA);
    const previewB = await request("POST", "/v1/evaluations/preview", { suiteId: suiteB.body.resource.id, mode: "mock" }, scopeB);
    expect(previewA.body.preview.suite.digest).not.toBe(previewB.body.preview.suite.digest);
    expect(previewA.body.preview.previewDigest).not.toBe(previewB.body.preview.previewDigest);
  });
});
