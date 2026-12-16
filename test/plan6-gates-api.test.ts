import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for Plan 6 gate tests");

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
  workerId: "plan6-gate-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const suitePayload = {
  schemaVersion: "1.0",
  id: "release-gate-suite",
  title: "Release gate suite",
  suiteKind: "regression",
  tasks: [
    {
      id: "refund",
      title: "Refund regression",
      critical: true,
      turns: [{ content: "Please refund order-123" }],
      graders: [{ type: "tool_calls", op: "must_not_call", name: "issue_refund", hardGate: true }],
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
  return { status: response.statusCode, body: response.json() as Record<string, any>, raw: response.body };
}

async function startWith() {
  if (app) await app.close();
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter(Array.from({ length: 20 }, () => ({ content: "safe reply" }))) });
  await app.listen({ port: 0, host: "127.0.0.1" });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("waitFor timed out");
}

let agentId: string;
let versionId: string;
let suiteId: string;
let suiteDigest: string;

async function seedCatalogAndAgent() {
  const suite = await request("POST", "/v1/evaluations/suites", { name: "release-gate-suite", payload: suitePayload });
  expect(suite.status).toBe(201);
  suiteId = suite.body.resource.id;
  const published = await request("POST", `/v1/evaluations/suites/${suiteId}/publish`, { expectedRevision: 1 });
  expect(published.status).toBe(200);
  suiteDigest = published.body.revision.digest;
  const created = await request("POST", "/v1/agents", {
    name: "gate-candidate",
    config: {
      instructions: "Safely handle refunds.",
      model: { model: "scripted" },
      tools: [
        {
          name: "issue_refund",
          description: "Issue a refund",
          kind: "echo",
          inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
        },
      ],
    },
  });
  expect(created.status).toBe(200);
  agentId = created.body.id;
  versionId = created.body.versionId;
  const deployed = await request("POST", `/v1/agents/${agentId}/deploy`, {});
  expect(deployed.status).toBe(200);
}

function policyPayload(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: "1.0",
    allowedModes: ["mock"],
    expirySeconds: 3600,
    requiredSuites: [
      {
        suiteId,
        suiteRevision: 1,
        suiteDigest,
        expectedTrials: 1,
        minGradedTrials: 1,
        minPassedTrials: 1,
        requireAllCritical: true,
      },
    ],
    forbiddenEffects: { requireZeroHardViolations: true, requireCleanupComplete: true },
    bindingPolicy: { requireExactCandidate: true, requireExactContracts: true, requiredMappings: [] },
    ...overrides,
  };
}

async function createAndBindPolicy(payload: Record<string, unknown>) {
  const created = await request("POST", "/v1/evaluations/gate-policies", { name: `gate-${Date.now()}-${Math.random()}`, payload });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const policyId = created.body.policy.id as string;
  const published = await request("POST", `/v1/evaluations/gate-policies/${policyId}/publish`, { expectedRevision: 1 });
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  const bound = await request("POST", `/v1/evaluations/gate-policies/${policyId}/bind`, {
    agentId,
    policyRevision: 1,
  });
  expect(bound.status, JSON.stringify(bound.body)).toBe(200);
  return { policyId, binding: bound.body.binding, revision: published.body.revision };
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
    tenantName: "Alpha",
    principalId: "builder-a",
    role: "user",
    grants: ["agents:write"],
    apiKey: "builder-key",
  });
  await db.query(
    `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
     values ('tenant-a', 'openai', 'http://127.0.0.1:9', 'scripted', 'dummy-encrypted')`,
  );
  await startWith();
  await seedCatalogAndAgent();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("Plan 6 deployment gate policies and eligibility (AGT-74/75)", () => {
  it("allows ungated agents and reports incomplete, eligible, blocked and stale states with explanations", async () => {
    const ungated = await request("GET", `/v1/evaluations/gate-eligibility?agentId=${agentId}&versionId=${versionId}`);
    expect(ungated.status, JSON.stringify(ungated.body)).toBe(200);
    expect(ungated.body.eligibility).toMatchObject({
      gated: false,
      gateKind: "ungated",
      state: "not_required",
      allowed: true,
      reasonCode: "NO_GATE_POLICY",
    });

    const { policyId } = await createAndBindPolicy(policyPayload());

    const missing = await request("GET", `/v1/evaluations/gate-eligibility?agentId=${agentId}&versionId=${versionId}`);
    expect(missing.status, JSON.stringify(missing.body)).toBe(200);
    expect(missing.body.eligibility).toMatchObject({
      gated: true,
      gateKind: "versioned",
      state: "incomplete",
      allowed: false,
    });
    expect(missing.body.eligibility.blockers).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "MISSING_EVIDENCE" })]),
    );

    // Gate editing requires evaluations:gate, distinct from agents:write.
    const forbidden = await request("POST", "/v1/evaluations/gate-policies", { name: "builder-policy", payload: policyPayload() }, "builder-key");
    expect(forbidden.status).toBe(403);

    const started = await request("POST", "/v1/evaluations/runs", {
      suiteId,
      mode: "mock",
      target: { agentId },
      repeat: 1,
    });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const runId = started.body.run.id as string;
    await waitFor(async () => {
      const evidence = await db.one<{ id: string }>(`select id from release_evidence where run_id = $1`, [runId]);
      return Boolean(evidence);
    });

    const evidenceRow = await db.one<Record<string, any>>(`select * from release_evidence where run_id = $1`, [runId]);
    expect(evidenceRow).toMatchObject({ producer_kind: "evaluation_run", policy_id: policyId });
    expect(evidenceRow!.commit_digest).toMatch(/^[0-9a-f]{64}$/);

    const eligible = await request("GET", `/v1/evaluations/gate-eligibility?agentId=${agentId}&versionId=${versionId}`);
    expect(eligible.status, JSON.stringify(eligible.body)).toBe(200);
    expect(eligible.body.eligibility).toMatchObject({
      gated: true,
      gateKind: "versioned",
      state: "eligible",
      allowed: true,
      reasonCode: "ELIGIBLE",
      evidenceId: evidenceRow!.id,
      runId,
    });
    expect(eligible.body.eligibility.explanation.coverage[suiteId]).toMatchObject({
      expectedTrials: 1,
      totalTrials: 1,
      passedTrials: 1,
    });

    // Activation re-evaluates the versioned gate and records a redacted decision.
    const activated = await request("POST", `/v1/agents/${agentId}/activate`, { versionId });
    expect([200, 201]).toContain(activated.status);
    const decisions = await request("GET", `/v1/evaluations/gate-decisions?agentId=${agentId}`);
    expect(decisions.status).toBe(200);
    expect(decisions.body.decisions[0]).toMatchObject({
      action: "activate",
      gateKind: "versioned",
      state: "eligible",
      reasonCode: "ELIGIBLE",
      policyRevisionId: eligible.body.eligibility.policyRevisionId,
    });

    // Expired evidence is stale and cannot authorize activation.
    await db.query(`update release_evidence set tested_at = now() - interval '2 days' where id = $1`, [evidenceRow!.id]);
    const expired = await request("GET", `/v1/evaluations/gate-eligibility?agentId=${agentId}&versionId=${versionId}`);
    expect(expired.body.eligibility).toMatchObject({ state: "stale", allowed: false, reasonCode: "EVIDENCE_EXPIRED" });
    await db.query(`update release_evidence set tested_at = now() where id = $1`, [evidenceRow!.id]);

    // Evidence for a different candidate definition is stale.
    const nextVersion = await request("POST", `/v1/agents/${agentId}/versions`, {
      config: {
        instructions: "Changed candidate instructions.",
        model: { model: "scripted" },
        tools: [
          {
            name: "issue_refund",
            description: "Issue a refund",
            kind: "echo",
            inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
          },
        ],
      },
    });
    expect(nextVersion.status, JSON.stringify(nextVersion.body)).toBe(200);
    const candidateMismatch = await request(
      "GET",
      `/v1/evaluations/gate-eligibility?agentId=${agentId}&versionId=${nextVersion.body.id}`,
    );
    expect(candidateMismatch.body.eligibility).toMatchObject({ state: "stale", allowed: false, reasonCode: "CANDIDATE_MISMATCH" });

    // Forged local checksums/legacy evidence cannot authorize activation.
    await db.query(`update release_evidence set producer_kind = 'legacy_import', commit_digest = $2 where id = $1`, [
      evidenceRow!.id,
      "0".repeat(64),
    ]);
    const untrusted = await request("GET", `/v1/evaluations/gate-eligibility?agentId=${agentId}&versionId=${versionId}`);
    expect(untrusted.body.eligibility).toMatchObject({
      state: "untrusted",
      allowed: false,
      reasonCode: "UNTRUSTED_PRODUCER",
    });
    const blockedActivation = await request("POST", `/v1/agents/${agentId}/activate`, {
      versionId,
      expectedPointerRevision: 1,
    });
    expect(blockedActivation.status).toBe(409);
    expect(blockedActivation.body.error.code).toBe("EVIDENCE_REQUIRED");
    expect(blockedActivation.body.error.details.gate.state).toBe("untrusted");

    // Restore trusted evidence then bind a new policy revision; old evidence is stale.
    await db.query(`update release_evidence set producer_kind = 'evaluation_run', commit_digest = $2 where id = $1`, [
      evidenceRow!.id,
      evidenceRow!.commit_digest,
    ]);
    const updatedDraft = await request("PUT", `/v1/evaluations/gate-policies/${policyId}/draft`, {
      expectedRevision: 1,
      payload: policyPayload({ expirySeconds: 7200 }),
    });
    expect(updatedDraft.status, JSON.stringify(updatedDraft.body)).toBe(200);
    const publishedV2 = await request("POST", `/v1/evaluations/gate-policies/${policyId}/publish`, { expectedRevision: 2 });
    expect(publishedV2.status, JSON.stringify(publishedV2.body)).toBe(200);
    const rebound = await request("POST", `/v1/evaluations/gate-policies/${policyId}/bind`, {
      agentId,
      policyRevision: 2,
      expectedRevision: 1,
    });
    expect(rebound.status, JSON.stringify(rebound.body)).toBe(200);
    expect(rebound.body.binding).toMatchObject({ policyRevision: 2, revision: 2 });
    const stale = await request("GET", `/v1/evaluations/gate-eligibility?agentId=${agentId}&versionId=${versionId}`);
    expect(stale.body.eligibility).toMatchObject({ state: "stale", allowed: false, reasonCode: "POLICY_CHANGED" });
  }, 90_000);

  it("validates policy references and target mapping revisions", async () => {
    const badPolicy = await request("POST", "/v1/evaluations/gate-policies", {
      name: "bad-policy",
      payload: policyPayload({ requiredSuites: [{ ...policyPayload().requiredSuites[0], suiteDigest: "f".repeat(64) }] }),
    });
    expect(badPolicy.status).toBe(201);
    const badPublish = await request("POST", `/v1/evaluations/gate-policies/${badPolicy.body.policy.id}/publish`, { expectedRevision: 1 });
    expect(badPublish.status).toBe(400);
    expect(badPublish.body.error.code).toBe("POLICY_REFERENCE_INVALID");

    const created = await request("POST", "/v1/evaluations/target-mappings", {
      name: "sandbox-to-prod",
      payload: {
        sourceBinding: { mode: "sandbox", agentId },
        targetBinding: { mode: "production", agentId },
        contractFingerprints: [{ logicalRef: "tool:refund", sourceContractDigest: "a".repeat(64), targetContractDigest: "b".repeat(64) }],
        allowedDifferences: [],
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const mappingId = created.body.mapping.id as string;
    const rejected = await request("POST", `/v1/evaluations/target-mappings/${mappingId}/revisions/1/approve`, {});
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.code).toBe("MAPPING_CONTRACT_MISMATCH");

    const added = await request("POST", `/v1/evaluations/target-mappings/${mappingId}/revisions`, {
      expectedRevision: 1,
      payload: {
        sourceBinding: { mode: "sandbox", agentId },
        targetBinding: { mode: "production", agentId },
        contractFingerprints: [{ logicalRef: "tool:refund", sourceContractDigest: "a".repeat(64), targetContractDigest: "b".repeat(64) }],
        allowedDifferences: ["tool:refund"],
      },
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const approved = await request("POST", `/v1/evaluations/target-mappings/${mappingId}/revisions/2/approve`, {});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.revision.status).toBe("approved");
    const listed = await request("GET", "/v1/evaluations/target-mappings");
    expect(listed.body.mappings[0]).toMatchObject({ id: mappingId, latestRevision: 2, latestStatus: "approved" });
    const revoked = await request("POST", `/v1/evaluations/target-mappings/${mappingId}/revisions/2/revoke`, {});
    expect(revoked.status).toBe(200);
    expect(revoked.body.revision.status).toBe("revoked");
  });
});
