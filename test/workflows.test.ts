import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for workflow tests");

let db: Database;
let app: FastifyInstance;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { mode: "deterministic", apiKey: "", model: "deterministic" },
  workerId: "workflow-test-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

async function call(method: string, path: string, body?: unknown, key = "test-key") {
  const response = await app.inject({
    method: method as never,
    url: path,
    ...(body !== undefined ? { payload: body as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function createTool(name: string) {
  const created = await call("POST", "/v1/tools", {
    name,
    kind: "echo",
    inputSchema: { type: "object", properties: { customer: { type: "string" } } },
    config: { description: `${name} fixture tool` },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return created.body.id as string;
}

function fieldServiceDefinition(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: "1.0",
    id: "field-service",
    title: "Field service scheduling",
    description: "Dispatch, overtime approval, booking and confirmation",
    entry: "interpret",
    inputSchema: {
      type: "object",
      required: ["customer"],
      properties: { customer: { type: "string", minLength: 1 } },
    },
    steps: [
      {
        id: "interpret",
        kind: "agent",
        agent: "dispatcher",
        inputSchema: { type: "object", properties: { customer: { type: "string" } } },
        outputSchema: {
          type: "object",
          required: ["date", "zone", "region"],
          properties: {
            date: { type: "string" },
            zone: { type: "string" },
            region: { type: "string" },
          },
        },
      },
      { id: "route", kind: "branch", title: "Route regular or overtime" },
      { id: "validate", kind: "tool", tool: "field-api", operation: "validate_quote" },
      { id: "approve", kind: "approval", approvers: ["supervisor"], separationOfDuty: true, actionFields: ["slot", "price"], timeoutMs: 300_000 },
      { id: "book", kind: "tool", tool: "create_job", operation: "book" },
      { id: "confirm", kind: "wait", waitFor: "signal", prompt: "Confirm booking", timeoutMs: 60_000 },
      { id: "done", kind: "complete" },
      { id: "declined", kind: "complete" },
      { id: "expired", kind: "complete" },
      { id: "notify_timeout", kind: "complete" },
    ],
    edges: [
      { from: "interpret", to: "route", on: "success" },
      { from: "route", to: "approve", when: { field: "facts.overtime", op: "eq", value: true }, label: "overtime" },
      { from: "route", to: "validate", when: { field: "facts.overtime", op: "eq", value: false }, label: "regular" },
      { from: "validate", to: "book", on: "success" },
      { from: "approve", to: "book", on: "approved", label: "supervisor-approved" },
      { from: "approve", to: "declined", on: "denied", label: "supervisor-denied" },
      { from: "approve", to: "expired", on: "expired", label: "approval-expired" },
      { from: "book", to: "confirm", on: "success" },
      { from: "confirm", to: "done", on: "success" },
      { from: "confirm", to: "notify_timeout", on: "timeout" },
    ],
    fixtures: [
      {
        name: "regular",
        input: { customer: "case-1" },
        facts: { overtime: false },
        outputs: {
          interpret: { date: "2026-01-05", zone: "A", region: "EU" },
          validate: { quote: 120 },
          book: { jobId: "job-1" },
        },
        outcomes: { confirm: "success" },
        expect: {
          terminalStep: "done",
          path: ["interpret", "route", "validate", "book", "confirm", "done"],
        },
      },
      {
        name: "overtime",
        input: { customer: "case-2" },
        facts: { overtime: true },
        outputs: {
          interpret: { date: "2026-01-05", zone: "B", region: "EU" },
          book: { jobId: "job-2" },
        },
        outcomes: { approve: "approved", confirm: "success" },
        expect: { terminalStep: "done" },
      },
      {
        name: "denied",
        input: { customer: "case-3" },
        facts: { overtime: true },
        outputs: { interpret: { date: "2026-01-05", zone: "B", region: "EU" } },
        outcomes: { approve: "denied" },
        expect: { terminalStep: "declined" },
      },
      {
        name: "expired",
        input: { customer: "case-4" },
        facts: { overtime: true },
        outputs: { interpret: { date: "2026-01-05", zone: "B", region: "EU" } },
        outcomes: { approve: "expired" },
        expect: { terminalStep: "expired" },
      },
      {
        name: "confirm-timeout",
        input: { customer: "case-5" },
        facts: { overtime: false },
        outputs: {
          interpret: { date: "2026-01-05", zone: "A", region: "EU" },
          validate: { quote: 120 },
          book: { jobId: "job-5" },
        },
        outcomes: { confirm: "timeout" },
        expect: { terminalStep: "notify_timeout" },
      },
    ],
    ...overrides,
  };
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
  app = buildApp({ db, config });
  await app.listen({ port: 0, host: "127.0.0.1" });
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-32 workflow definitions, versioning and simulation", () => {
  it("validates deterministic topological order, simulates fixture branches with zero effects, and keeps published revisions pinned", async () => {
    await createTool("field-api");
    await createTool("create_job");

    const created = await call("POST", "/v1/workflows", {
      name: "field-service",
      description: "Field service scheduling workflow",
      definition: fieldServiceDefinition(),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const workflowId = created.body.workflow.id as string;
    expect(created.body.workflow).toMatchObject({ name: "field-service", latestRevision: 1, publishedRevision: null });
    expect(created.body.revision).toMatchObject({ revision: 1, status: "draft" });
    const originalDigest = created.body.revision.digest as string;
    expect(originalDigest).toMatch(/^[a-f0-9]{64}$/);

    // Validation returns a deterministic topological order and typed step metadata.
    const validated = await call("POST", `/v1/workflows/${workflowId}/validate`, {});
    expect(validated.status).toBe(200);
    expect(validated.body.validation.valid).toBe(true);
    expect(validated.body.validation.diagnostics).toEqual([]);
    const order = validated.body.validation.topologicalOrder as string[];
    expect(order[0]).toBe("interpret");
    expect(order).toHaveLength(10);
    expect(order.indexOf("route")).toBeLessThan(order.indexOf("validate"));
    expect(order.indexOf("approve")).toBeLessThan(order.indexOf("book"));
    expect(order.indexOf("book")).toBeLessThan(order.indexOf("confirm"));
    const validatedAgain = await call("POST", `/v1/workflows/${workflowId}/validate`, {});
    expect(validatedAgain.body.validation.topologicalOrder).toEqual(order);

    // Simulation walks all fixture branches (regular, overtime, denied, expired, timeout) with evidence and no effects.
    const countsBefore = await Promise.all([
      db.one<{ count: string }>(`select count(*)::text as count from tool_effects`),
      db.one<{ count: string }>(`select count(*)::text as count from runs`),
      db.one<{ count: string }>(`select count(*)::text as count from deployments`),
      db.one<{ count: string }>(`select count(*)::text as count from outbox_jobs`),
    ]);
    const simulated = await call("POST", `/v1/workflows/${workflowId}/simulate`, {});
    expect(simulated.status, JSON.stringify(simulated.body)).toBe(200);
    expect(simulated.body.validation.valid).toBe(true);
    const simulation = simulated.body.simulation;
    expect(simulation.simulated).toBe(true);
    expect(simulation.passed).toBe(true);
    const fixtures = Object.fromEntries(
      (simulation.fixtures as Array<Record<string, any>>).map((entry) => [entry.fixture, entry]),
    );
    expect(Object.keys(fixtures).sort()).toEqual(["confirm-timeout", "denied", "expired", "overtime", "regular"]);
    expect(fixtures.regular.path).toEqual(["interpret", "route", "validate", "book", "confirm", "done"]);
    expect(fixtures.regular.terminalStep).toBe("done");
    expect(fixtures.regular.effects).toEqual([]);
    expect(fixtures.overtime.terminalStep).toBe("done");
    expect(fixtures.overtime.path).toContain("approve");
    expect(fixtures.overtime.branchEvidence).toContainEqual(
      expect.objectContaining({
        stepId: "route",
        to: "approve",
        label: "overtime",
        matched: true,
      }),
    );
    expect(fixtures.overtime.branchEvidence).toContainEqual(
      expect.objectContaining({ stepId: "approve", on: "approved", to: "book" }),
    );
    expect(fixtures.denied.terminalStep).toBe("declined");
    expect(fixtures.denied.branchEvidence).toContainEqual(
      expect.objectContaining({ stepId: "approve", on: "denied", to: "declined" }),
    );
    expect(fixtures.expired.terminalStep).toBe("expired");
    expect(fixtures.expired.branchEvidence).toContainEqual(
      expect.objectContaining({ stepId: "approve", on: "expired", to: "expired" }),
    );
    expect(fixtures["confirm-timeout"].terminalStep).toBe("notify_timeout");
    expect(fixtures["confirm-timeout"].branchEvidence).toContainEqual(
      expect.objectContaining({ stepId: "confirm", on: "timeout", to: "notify_timeout" }),
    );
    for (const result of simulation.fixtures) {
      expect(result.passed).toBe(true);
      expect(result.effects).toEqual([]);
      expect(result.branchEvidence.length).toBeGreaterThan(0);
    }
    const countsAfter = await Promise.all([
      db.one<{ count: string }>(`select count(*)::text as count from tool_effects`),
      db.one<{ count: string }>(`select count(*)::text as count from runs`),
      db.one<{ count: string }>(`select count(*)::text as count from deployments`),
      db.one<{ count: string }>(`select count(*)::text as count from outbox_jobs`),
    ]);
    expect(countsAfter.map((row) => row?.count)).toEqual(countsBefore.map((row) => row?.count));

    // Typed input validation rejects bad fixture input without effects.
    const badInput = await call("POST", `/v1/workflows/${workflowId}/simulate`, {
      fixtures: [{ name: "bad-input", input: {} }],
    });
    expect(badInput.status).toBe(200);
    expect(badInput.body.simulation.passed).toBe(false);
    expect(badInput.body.simulation.fixtures[0].errors[0].code).toBe("INVALID_INPUT");

    // Publish revision 1, edit the graph into revision 2 and verify revision 1 stays pinned.
    const published = await call("POST", `/v1/workflows/${workflowId}/publish`, { expectedRevision: 1 });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.revision).toMatchObject({ revision: 1, status: "published" });
    expect(published.body.revision.digest).toBe(originalDigest);

    const editedDefinition = fieldServiceDefinition({ title: "Field service scheduling v2" });
    (editedDefinition.steps as Array<Record<string, unknown>>).find((step) => step.id === "route")!.title = "Route v2";
    const draft2 = await call("PUT", `/v1/workflows/${workflowId}/draft`, {
      definition: editedDefinition,
      expectedRevision: 1,
    });
    expect(draft2.status, JSON.stringify(draft2.body)).toBe(200);
    expect(draft2.body.revision).toMatchObject({ revision: 2, status: "draft" });
    expect(draft2.body.revision.digest).not.toBe(originalDigest);

    const rev1 = await call("GET", `/v1/workflows/${workflowId}/revisions/1`);
    expect(rev1.status).toBe(200);
    expect(rev1.body.revision.status).toBe("published");
    expect(rev1.body.revision.digest).toBe(originalDigest);
    expect((rev1.body.revision.definition as Record<string, unknown>).title).toBe("Field service scheduling");

    const published2 = await call("POST", `/v1/workflows/${workflowId}/publish`, { expectedRevision: 2 });
    expect(published2.status).toBe(200);
    expect(published2.body.revision.revision).toBe(2);
    const workflow = await call("GET", `/v1/workflows/${workflowId}`);
    expect(workflow.body.workflow.publishedRevision).toBe(2);
    expect(workflow.body.revisions.map((entry: any) => [entry.revision, entry.status])).toEqual([
      [1, "published"],
      [2, "published"],
    ]);
    const rev1After = await call("GET", `/v1/workflows/${workflowId}/revisions/1`);
    expect(rev1After.body.revision.digest).toBe(originalDigest);
    expect((rev1After.body.revision.definition as Record<string, unknown>).title).toBe("Field service scheduling");
  }, 90_000);

  it("reports precise diagnostics for cycles, unresolved tools, unlimited loops and missing timeout branches", async () => {
    await createTool("field-api");
    await createTool("create_job");
    const base = () => fieldServiceDefinition({ fixtures: [] });

    // Cycle diagnostics.
    const cyclic = base();
    cyclic.steps.push(
      { id: "left", kind: "tool", tool: "field-api" },
      { id: "right", kind: "tool", tool: "field-api" },
    );
    cyclic.edges.push(
      { from: "left", to: "right", on: "success" },
      { from: "right", to: "left", on: "success" },
    );
    const cyclicCheck = await call("POST", "/v1/workflows/validate", { definition: cyclic });
    expect(cyclicCheck.status).toBe(200);
    expect(cyclicCheck.body.validation.valid).toBe(false);
    expect(cyclicCheck.body.validation.topologicalOrder).toEqual([]);
    const cycleDiagnostic = cyclicCheck.body.validation.diagnostics.find((entry: any) => entry.code === "CYCLE");
    expect(cycleDiagnostic).toBeTruthy();
    expect(cycleDiagnostic.message).toContain("left → right → left");
    expect(cycleDiagnostic.details.cycle).toEqual(["left", "right", "left"]);

    // Unresolved tool reference diagnostics from scoped resolution.
    const missingTool = base();
    (missingTool.steps as Array<Record<string, unknown>>).find((step) => step.id === "validate")!.tool = "ghost-tool";
    const unresolved = await call("POST", "/v1/workflows/validate", { definition: missingTool });
    expect(unresolved.body.validation.valid).toBe(false);
    expect(unresolved.body.validation.diagnostics).toContainEqual(
      expect.objectContaining({
        path: "/steps/validate/tool",
        code: "UNRESOLVED_TOOL_REF",
        stepId: "validate",
      }),
    );

    // Unlimited loop edge diagnostics; a bounded loop edge is accepted.
    const looped = base();
    looped.edges.push({ from: "confirm", to: "book", on: "success", loop: true } as never);
    const unlimited = await call("POST", "/v1/workflows/validate", { definition: looped });
    expect(unlimited.body.validation.valid).toBe(false);
    expect(unlimited.body.validation.diagnostics).toContainEqual(
      expect.objectContaining({
        path: `/edges/${looped.edges.length - 1}/maxIterations`,
        code: "UNLIMITED_LOOP",
      }),
    );
    const bounded = await call("POST", "/v1/workflows/validate", {
      definition: {
        ...base(),
        edges: [...base().edges, { from: "confirm", to: "book", on: "timeout", loop: true, maxIterations: 3 }].filter(
          (edge) => !(edge.from === "confirm" && edge.on === "timeout" && !("maxIterations" in edge)),
        ),
      },
    });
    expect(bounded.body.validation.valid).toBe(true);

    // Missing timeout, denied and approval branches are precise.
    const missingBranches = base();
    missingBranches.edges = missingBranches.edges.filter(
      (edge) => !(edge.from === "approve" && (edge.on === "expired" || edge.on === "denied")) && !(edge.from === "confirm" && edge.on === "timeout"),
    );
    const missing = await call("POST", "/v1/workflows/validate", { definition: missingBranches });
    expect(missing.body.validation.valid).toBe(false);
    expect(missing.body.validation.diagnostics).toContainEqual(
      expect.objectContaining({ path: "/steps/approve", code: "MISSING_TIMEOUT_BRANCH", stepId: "approve" }),
    );
    expect(missing.body.validation.diagnostics).toContainEqual(
      expect.objectContaining({ path: "/steps/approve", code: "MISSING_DENIED_BRANCH", stepId: "approve" }),
    );
    expect(missing.body.validation.diagnostics).toContainEqual(
      expect.objectContaining({ path: "/steps/confirm", code: "MISSING_TIMEOUT_BRANCH", stepId: "confirm" }),
    );

    // Unknown step targets and invalid predicates.
    const unknownRef = base();
    unknownRef.edges.push({ from: "done", to: "nowhere", on: "success" });
    const badRef = await call("POST", "/v1/workflows/validate", { definition: unknownRef });
    expect(badRef.body.validation.diagnostics).toContainEqual(
      expect.objectContaining({ path: `/edges/${unknownRef.edges.length - 1}/to`, code: "UNKNOWN_STEP_REF" }),
    );
    const badPredicate = base();
    badPredicate.edges = badPredicate.edges.map((edge) =>
      edge.from === "route" && edge.label === "overtime"
        ? { ...edge, when: { field: "", op: "eq", value: true } }
        : edge,
    );
    const predicateCheck = await call("POST", "/v1/workflows/validate", { definition: badPredicate });
    expect(predicateCheck.body.validation.diagnostics).toContainEqual(
      expect.objectContaining({ code: "INVALID_PREDICATE" }),
    );

    // An invalid draft can be saved but cannot be published.
    const created = await call("POST", "/v1/workflows", { name: "invalid-flow", definition: cyclic });
    expect(created.status).toBe(201);
    const workflowId = created.body.workflow.id as string;
    const publish = await call("POST", `/v1/workflows/${workflowId}/publish`, { expectedRevision: 1 });
    expect(publish.status).toBe(400);
    expect(publish.body.error.code).toBe("WORKFLOW_INVALID");
    expect(publish.body.error.details.diagnostics.some((entry: any) => entry.code === "CYCLE")).toBe(true);
    const after = await call("GET", `/v1/workflows/${workflowId}`);
    expect(after.body.revisions[0].status).toBe("draft");
    expect(after.body.workflow.publishedRevision).toBeNull();
  }, 90_000);

  it("extends the resolver for workflow references with published revisions and compatibility blockers", async () => {
    await createTool("field-api");
    await createTool("create_job");
    const created = await call("POST", "/v1/workflows", { name: "field-service", definition: fieldServiceDefinition({ fixtures: [] }) });
    const workflowId = created.body.workflow.id as string;
    const published = await call("POST", `/v1/workflows/${workflowId}/publish`, { expectedRevision: 1 });
    expect(published.status).toBe(200);
    const digest = published.body.revision.digest as string;

    const definitionFor = (workflow: unknown) => ({
      schemaVersion: "1.0",
      kind: "AgentDefinition",
      name: "workflow-agent",
      declaredPermissions: [],
      config: {
        instructions: "Run the field service workflow.",
        model: { model: "deterministic" },
        metadata: { workflow },
      },
    });

    const preflight = await call("POST", "/v1/agent-definitions/preflight", {
      definition: definitionFor({ name: "field-service", version: 1 }),
    });
    expect(preflight.status, JSON.stringify(preflight.body)).toBe(200);
    const plan = preflight.body.plan;
    expect(plan.ready, JSON.stringify(plan.blockers)).toBe(true);
    expect(plan.requiredCapabilities).toContain("workflow");
    expect(plan.bindings.workflows).toEqual([
      {
        ref: "field-service",
        workflowId,
        name: "field-service",
        revision: 1,
        digest,
      },
    ]);
    expect(plan.expectedRevisions.workflows["field-service"]).toEqual({ workflowId, revision: 1, digest });

    // A new draft revision is not published yet; pinned draft refs block.
    const draft2 = await call("PUT", `/v1/workflows/${workflowId}/draft`, {
      definition: fieldServiceDefinition({ title: "Second revision", fixtures: [] }),
      expectedRevision: 1,
    });
    expect(draft2.status).toBe(200);
    const draftRef = await call("POST", "/v1/agent-definitions/preflight", {
      definition: definitionFor({ name: "field-service", version: 2 }),
    });
    expect(draftRef.body.plan.ready).toBe(false);
    expect(draftRef.body.plan.blockers).toContainEqual(
      expect.objectContaining({ path: "/config/metadata/workflow", code: "WORKFLOW_NOT_PUBLISHED" }),
    );

    const missingRef = await call("POST", "/v1/agent-definitions/preflight", {
      definition: definitionFor({ name: "missing-workflow" }),
    });
    expect(missingRef.body.plan.ready).toBe(false);
    expect(missingRef.body.plan.blockers).toContainEqual(
      expect.objectContaining({ path: "/config/metadata/workflow", code: "WORKFLOW_NOT_FOUND" }),
    );

    // Publishing revision 2 makes the latest published reference resolve to revision 2 with its digest.
    const publish2 = await call("POST", `/v1/workflows/${workflowId}/publish`, { expectedRevision: 2 });
    expect(publish2.status).toBe(200);
    const latestRef = await call("POST", "/v1/agent-definitions/preflight", {
      definition: definitionFor({ name: "field-service" }),
    });
    expect(latestRef.body.plan.ready).toBe(true);
    expect(latestRef.body.plan.bindings.workflows[0]).toMatchObject({
      workflowId,
      name: "field-service",
      revision: 2,
      digest: publish2.body.revision.digest,
    });
  }, 90_000);
});
