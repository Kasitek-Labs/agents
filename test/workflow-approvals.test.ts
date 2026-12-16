import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for workflow approval tests");

let db: Database;
let app: FastifyInstance;
let baseUrl = "";
let mockServer: ReturnType<typeof createServer>;
let mockUrl = "";
let createJobHits = 0;
let mockBody = "";

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "engine",
  engine: { baseUrl: "http://127.0.0.1:9", token: "engine-token", tenantId: "tenant-a" },
  model: { mode: "deterministic", apiKey: "", model: "deterministic" },
  workerId: "workflow-approval-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

async function call(method: string, path: string, body?: unknown, key = "test-key") {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, body: payload as Record<string, any> };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 15_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

function approvalDefinition(id = "approval-flow", approvalTimeoutMs = 600_000) {
  return {
    schemaVersion: "1.0",
    id,
    title: "Approval-gated booking",
    entry: "select",
    inputSchema: {
      type: "object",
      required: ["caseId"],
      properties: { caseId: { type: "string" } },
    },
    steps: [
      { id: "select", kind: "wait", waitFor: "input", prompt: "Pick a slot", timeoutMs: 600_000 },
      {
        id: "approve",
        kind: "approval",
        operation: "book_job",
        approvers: ["supervisor", "portal:client"],
        separationOfDuty: true,
        actionFields: ["slot", "price", "destination", "clientId"],
        timeoutMs: approvalTimeoutMs,
      },
      { id: "hold", kind: "wait", waitFor: "input", prompt: "Hold before dispatch", timeoutMs: 600_000 },
      { id: "create_job", kind: "tool", tool: "create_job" },
      { id: "done", kind: "complete", result: { booked: true } },
      { id: "denied", kind: "complete", result: { denied: true } },
      { id: "expired", kind: "complete", result: { expired: true } },
    ],
    edges: [
      { from: "select", to: "approve", on: "success" },
      { from: "select", to: "expired", on: "timeout" },
      { from: "approve", to: "hold", on: "approved" },
      { from: "approve", to: "denied", on: "denied" },
      { from: "approve", to: "expired", on: "expired" },
      { from: "hold", to: "create_job", on: "success" },
      { from: "hold", to: "expired", on: "timeout" },
      { from: "create_job", to: "done", on: "success" },
    ],
  };
}

async function createJobTool() {
  const created = await call("POST", "/v1/tools", {
    name: "create_job",
    kind: "http",
    inputSchema: { type: "object", properties: {} },
    config: {
      url: `${mockUrl}/create_job`,
      method: "POST",
      risk: "write",
      requiredGrants: ["jobs:write"],
      allowedHosts: ["127.0.0.1"],
    },
    retry: { mode: "deduplicated", maxAttempts: 1 },
    idempotencyHeader: "idempotency-key",
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
}

async function createWorkflow(id = "approval-flow", approvalTimeoutMs = 600_000) {
  const created = await call("POST", "/v1/workflows", {
    name: id,
    definition: approvalDefinition(id, approvalTimeoutMs),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const workflowId = created.body.workflow.id as string;
  const published = await call("POST", `/v1/workflows/${workflowId}/publish`, { expectedRevision: 1 });
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  return workflowId;
}

const defaultFacts = {
  slot: "2026-01-05T10:00",
  price: 120,
  destination: "12 Field Road",
  clientId: "client-1",
};

async function startRun(workflowId: string, facts: Record<string, unknown> = defaultFacts, key = "requester-key") {
  const started = await call(
    "POST",
    "/v1/workflow-runs",
    { workflowId, input: { caseId: `case-${Date.now()}-${Math.random()}` }, facts },
    key,
  );
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  return started.body.run.id as string;
}

async function advance(runId: string, key = "requester-key") {
  return call("GET", `/v1/workflow-runs/${runId}`, undefined, key);
}

async function runToApproval(workflowId: string, key = "requester-key", facts: Record<string, unknown> = defaultFacts) {
  const runId = await startRun(workflowId, facts, key);
  await waitFor(async () => (await advance(runId, key)).body.run?.status === "waiting", 15_000, "select wait");
  let current = await advance(runId, key);
  const selectWaitId = current.body.run.wait.id as string;
  const signalled = await call(
    "POST",
    `/v1/workflow-runs/${runId}/signal`,
    { waitId: selectWaitId, response: { selected: true }, idempotencyKey: `select-${runId}` },
    key,
  );
  expect(signalled.status, JSON.stringify(signalled.body)).toBe(202);
  await waitFor(async () => {
    const polled = await advance(runId, key);
    return polled.body.run?.status === "waiting" && polled.body.run?.currentStep === "approve";
  }, 15_000, "approval wait");
  current = await advance(runId, key);
  const approvals = await call("GET", `/v1/workflow-approvals?runId=${runId}`, undefined, key);
  expect(approvals.status).toBe(200);
  const approval = approvals.body.approvals[0];
  return { runId, selectWaitId, approvalWaitId: current.body.run.wait.id as string, approval };
}

async function runToHold(runId: string, key = "requester-key") {
  await waitFor(async () => {
    const polled = await advance(runId, key);
    return polled.body.run?.status === "waiting" && polled.body.run?.currentStep === "hold";
  }, 15_000, "hold wait");
  const current = await advance(runId, key);
  return current.body.run.wait.id as string;
}

async function signalHold(runId: string, holdWaitId: string, key = "requester-key") {
  const signalled = await call(
    "POST",
    `/v1/workflow-runs/${runId}/signal`,
    { waitId: holdWaitId, response: { confirmed: true }, idempotencyKey: `hold-${runId}` },
    key,
  );
  expect(signalled.status, JSON.stringify(signalled.body)).toBe(202);
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  mockServer = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      if (request.url === "/create_job") {
        createJobHits += 1;
        mockBody = body;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jobId: `job-${createJobHits}` }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const address = mockServer.address() as { port: number };
  mockUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  createJobHits = 0;
  mockBody = "";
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
    principalId: "requester-a",
    role: "user",
    grants: ["agents:read", "agents:write", "jobs:write", "supervisor"],
    apiKey: "requester-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "supervisor-a",
    role: "user",
    grants: ["agents:read", "agents:write", "supervisor", "jobs:write"],
    apiKey: "supervisor-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "outsider-a",
    role: "user",
    grants: ["agents:read"],
    apiKey: "outsider-key",
  });
  app = buildApp({ db, config });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
  await createJobTool();
});

afterAll(async () => {
  if (app) await app.close();
  if (mockServer) await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  if (db) await db.pool.end();
});

describe("AGT-36 workflow action approvals bound to exact action details", () => {
  it("lets an eligible supervisor or portal reviewer approve one unchanged action with matching safe summaries", async () => {
    const workflowId = await createWorkflow();

    // Supervisor path.
    const supervisorRun = await runToApproval(workflowId);
    expect(supervisorRun.approval).toMatchObject({
      status: "pending",
      operation: "book_job",
      stepId: "approve",
      eligible: true,
      selfApprovalBlocked: true,
      separationOfDuty: true,
    });
    expect(supervisorRun.approval.actionDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(supervisorRun.approval.actionSummary.fields).toMatchObject({
      slot: "2026-01-05T10:00",
      price: 120,
      destination: "12 Field Road",
      clientId: "client-1",
    });
    const detail = await call("GET", `/v1/workflow-approvals/${supervisorRun.approval.id}`, undefined, "supervisor-key");
    expect(detail.status).toBe(200);
    expect(detail.body.approval.actionSummary).toEqual(supervisorRun.approval.actionSummary);
    const wrongDigest = await call(
      "POST",
      `/v1/workflow-approvals/${supervisorRun.approval.id}/decision`,
      { approved: true, expectedDigest: "not-the-digest" },
      "supervisor-key",
    );
    expect(wrongDigest.status).toBe(409);
    expect(wrongDigest.body.error.code).toBe("APPROVAL_STALE");
    expect(createJobHits).toBe(0);

    const decided = await call(
      "POST",
      `/v1/workflow-approvals/${supervisorRun.approval.id}/decision`,
      { approved: true, expectedDigest: supervisorRun.approval.actionDigest, reason: "approved overtime" },
      "supervisor-key",
    );
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    expect(decided.body.approval).toMatchObject({
      status: "approved",
      responderKind: "principal",
      decidedByPrincipalId: "supervisor-a",
      decisionDigest: supervisorRun.approval.actionDigest,
    });
    const holdWaitId = await runToHold(supervisorRun.runId);
    await signalHold(supervisorRun.runId, holdWaitId);
    await waitFor(async () => (await advance(supervisorRun.runId)).body.run?.status === "completed", 15_000, "supervisor run done");
    let run = await advance(supervisorRun.runId);
    expect(run.body.run.result).toEqual({ booked: true });
    expect(createJobHits).toBe(1);
    expect(JSON.parse(mockBody).facts.slot).toBe("2026-01-05T10:00");
    // Replaying the decision cannot create a second job.
    const replay = await call(
      "POST",
      `/v1/workflow-approvals/${supervisorRun.approval.id}/decision`,
      { approved: true, expectedDigest: supervisorRun.approval.actionDigest },
      "supervisor-key",
    );
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe("APPROVAL_ALREADY_DECIDED");
    expect(createJobHits).toBe(1);

    // Client-portal reviewer path; portal and API expose the same safe action summary.
    const portalRun = await runToApproval(workflowId, "requester-key", {
      ...defaultFacts,
      slot: "2026-01-06T14:00",
      clientId: "client-2",
    });
    const portalDetail = await call("GET", `/v1/workflow-approvals/${portalRun.approval.id}`, undefined, "requester-key");
    expect(portalDetail.status).toBe(200);
    const portalUrl = portalDetail.body.approval.portalUrl as string;
    expect(portalUrl).toMatch(/^\/v1\/client-portal\/approvals\//);
    const portalView = await call("GET", portalUrl, undefined, "");
    expect(portalView.status).toBe(200);
    expect(portalView.body.approval.actionSummary).toEqual(portalDetail.body.approval.actionSummary);
    expect(portalView.body.approval.actionDigest).toBe(portalDetail.body.approval.actionDigest);
    expect(portalView.body.approval.eligible).toBe(true);
    const portalDecision = await call(
      "POST",
      `${portalUrl}/decision`,
      { approved: true, reason: "client accepts", expectedDigest: portalRun.approval.actionDigest },
      "",
    );
    expect(portalDecision.status, JSON.stringify(portalDecision.body)).toBe(200);
    expect(portalDecision.body.approval).toMatchObject({
      status: "approved",
      responderKind: "portal",
      decidedBy: "client",
    });
    const portalHoldWaitId = await runToHold(portalRun.runId);
    await signalHold(portalRun.runId, portalHoldWaitId);
    await waitFor(async () => (await advance(portalRun.runId)).body.run?.status === "completed", 15_000, "portal run done");
    run = await advance(portalRun.runId);
    expect(run.body.run.result).toEqual({ booked: true });
    expect(createJobHits).toBe(2);
  }, 90_000);

  it("blocks unauthorized, self, denied, expired, revoked, opted-out and revoked-grant paths with zero create_job calls", async () => {
    const workflowId = await createWorkflow();

    // Self-approval and non-eligible responders are rejected.
    const authRun = await runToApproval(workflowId);
    const selfDecision = await call(
      "POST",
      `/v1/workflow-approvals/${authRun.approval.id}/decision`,
      { approved: true },
      "requester-key",
    );
    expect(selfDecision.status).toBe(403);
    expect(selfDecision.body.error.code).toBe("SELF_APPROVAL_FORBIDDEN");
    const outsiderDecision = await call(
      "POST",
      `/v1/workflow-approvals/${authRun.approval.id}/decision`,
      { approved: true },
      "outsider-key",
    );
    expect(outsiderDecision.status).toBe(403);
    expect(outsiderDecision.body.error.code).toBe("NOT_ELIGIBLE");
    // An ineligible reader sees only coordination metadata and never the
    // bearer portal URL capability or confidential proposed action values.
    const outsiderDetail = await call(
      "GET",
      `/v1/workflow-approvals/${authRun.approval.id}`,
      undefined,
      "outsider-key",
    );
    expect(outsiderDetail.status).toBe(200);
    expect(outsiderDetail.body.approval).toMatchObject({
      eligible: false,
      confidentialWithheld: true,
      actionSummary: null,
    });
    expect(outsiderDetail.body.approval.portalUrl).toBeUndefined();
    expect(JSON.stringify(outsiderDetail.body)).not.toContain("12 Field Road");
    expect(JSON.stringify(outsiderDetail.body)).not.toContain("/v1/client-portal/approvals/");
    // Direct signal cannot bypass an approval wait.
    const bypass = await call(
      "POST",
      `/v1/workflow-runs/${authRun.runId}/signal`,
      { waitId: authRun.approvalWaitId, response: { approved: true } },
      "supervisor-key",
    );
    expect(bypass.status).toBe(409);
    expect(bypass.body.error.code).toBe("APPROVAL_DECISION_REQUIRED");
    expect(createJobHits).toBe(0);

    // Every normalized action field edit invalidates prior approval and follows the expired branch.
    for (const change of [
      { slot: "2026-01-07T09:00" },
      { price: 150 },
      { destination: "99 Other Street" },
      { clientId: "client-9" },
    ]) {
      const changedRun = await runToApproval(workflowId);
      const originalDigest = changedRun.approval.actionDigest as string;
      const changed = await call(
        "POST",
        `/v1/workflow-runs/${changedRun.runId}/changes`,
        { changes: change, reason: "client change request" },
        "requester-key",
      );
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
      expect(changed.body.invalidatedApprovals).toHaveLength(1);
      expect(changed.body.invalidatedApprovals[0].previousDigest).toBe(originalDigest);
      expect(changed.body.invalidatedApprovals[0].currentDigest).not.toBe(originalDigest);
      await waitFor(async () => (await advance(changedRun.runId)).body.run?.status === "completed", 15_000, "changed run expired branch");
      const expiredRun = await advance(changedRun.runId);
      expect(expiredRun.body.run.result).toEqual({ expired: true });
      const approvalNow = await call("GET", `/v1/workflow-approvals/${changedRun.approval.id}`, undefined, "supervisor-key");
      expect(approvalNow.body.approval).toMatchObject({
        status: "invalidated",
        invalidationReason: "action_changed",
      });
      const staleDecision = await call(
        "POST",
        `/v1/workflow-approvals/${changedRun.approval.id}/decision`,
        { approved: true },
        "supervisor-key",
      );
      expect(staleDecision.status).toBe(409);
      expect(staleDecision.body.error.code).toBe("APPROVAL_INVALIDATED");
    }
    expect(createJobHits).toBe(0);

    // Denied approval follows the denied branch.
    const deniedRun = await runToApproval(workflowId);
    const denied = await call(
      "POST",
      `/v1/workflow-approvals/${deniedRun.approval.id}/decision`,
      { approved: false, reason: "slot not acceptable" },
      "supervisor-key",
    );
    expect(denied.status).toBe(200);
    await waitFor(async () => (await advance(deniedRun.runId)).body.run?.status === "completed", 15_000, "denied branch");
    const deniedResult = await advance(deniedRun.runId);
    expect(deniedResult.body.run.result).toEqual({ denied: true });
    expect(createJobHits).toBe(0);

    // Expired approval request cannot be decided and follows the expired branch.
    const expiryWorkflowId = await createWorkflow("expiry-approval", 60);
    const expiryRun = await startRun(expiryWorkflowId);
    await waitFor(async () => (await advance(expiryRun)).body.run?.status === "waiting", 15_000, "expiry select wait");
    const expirySelect = await advance(expiryRun);
    await call(
      "POST",
      `/v1/workflow-runs/${expiryRun}/signal`,
      { waitId: expirySelect.body.run.wait.id, response: { selected: true }, idempotencyKey: "expiry-select" },
      "requester-key",
    );
    await waitFor(async () => {
      const polled = await advance(expiryRun);
      return polled.body.run?.currentStep === "approve";
    }, 15_000, "expiry approval step");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const expiryApprovalList = await call("GET", `/v1/workflow-approvals?runId=${expiryRun}`, undefined, "test-key");
    const expiryApproval = expiryApprovalList.body.approvals[0];
    expect(expiryApproval.status).toBe("expired");
    await waitFor(async () => (await advance(expiryRun)).body.run?.status === "completed", 15_000, "expiry branch");
    const expiryCompleted = await advance(expiryRun);
    expect(expiryCompleted.body.run.result).toEqual({ expired: true });
    const expiryDecision = await call(
      "POST",
      `/v1/workflow-approvals/${expiryApproval.id}/decision`,
      { approved: true },
      "supervisor-key",
    );
    expect(expiryDecision.status).toBe(409);
    expect(expiryDecision.body.error.code).toBe("APPROVAL_EXPIRED");
    expect(createJobHits).toBe(0);

    // Approved then revoked before dispatch blocks the write.
    const revokeRun = await runToApproval(workflowId);
    await call(
      "POST",
      `/v1/workflow-approvals/${revokeRun.approval.id}/decision`,
      { approved: true },
      "supervisor-key",
    );
    const revokeHoldWait = await runToHold(revokeRun.runId);
    const revoked = await call(
      "POST",
      `/v1/workflow-approvals/${revokeRun.approval.id}/revoke`,
      { reason: "approval withdrawn" },
      "requester-key",
    );
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    await signalHold(revokeRun.runId, revokeHoldWait);
    await waitFor(async () => (await advance(revokeRun.runId)).body.run?.status === "failed", 15_000, "revoked run failed");
    const revokedRun = await advance(revokeRun.runId);
    expect(revokedRun.body.run.error.code).toBe("APPROVAL_REVOKED");
    expect(createJobHits).toBe(0);

    // Opt-out during approval wait invalidates approval and follows expired path.
    const optOutRun = await runToApproval(workflowId);
    const optedOut = await call(
      "POST",
      `/v1/workflow-runs/${optOutRun.runId}/consent`,
      { optOut: true, reason: "stop contact" },
      "requester-key",
    );
    expect(optedOut.status, JSON.stringify(optedOut.body)).toBe(200);
    expect(optedOut.body.invalidatedApprovalIds).toEqual([optOutRun.approval.id]);
    await waitFor(async () => (await advance(optOutRun.runId)).body.run?.status === "completed", 15_000, "opt-out expired branch");
    const optOutCompleted = await advance(optOutRun.runId);
    expect(optOutCompleted.body.run.result).toEqual({ expired: true });
    const optOutDecision = await call(
      "POST",
      `/v1/workflow-approvals/${optOutRun.approval.id}/decision`,
      { approved: true },
      "supervisor-key",
    );
    expect(optOutDecision.status).toBe(409);
    expect(optOutDecision.body.error.code).toBe("APPROVAL_INVALIDATED");
    expect(createJobHits).toBe(0);

    // Opt-out after approval during the hold wait blocks execution with consent withdrawal.
    const holdOptOut = await runToApproval(workflowId);
    await call("POST", `/v1/workflow-approvals/${holdOptOut.approval.id}/decision`, { approved: true }, "supervisor-key");
    const holdWait1 = await runToHold(holdOptOut.runId);
    await call("POST", `/v1/workflow-runs/${holdOptOut.runId}/consent`, { granted: false, reason: "client opted out" }, "requester-key");
    await signalHold(holdOptOut.runId, holdWait1);
    await waitFor(async () => (await advance(holdOptOut.runId)).body.run?.status === "failed", 15_000, "opt-out hold failed");
    const holdOptOutRun = await advance(holdOptOut.runId);
    expect(holdOptOutRun.body.run.error.code).toBe("CONSENT_WITHDRAWN");
    expect(createJobHits).toBe(0);

    // Revoking the requester's grant after approval blocks the write at execution.
    const grantRun = await runToApproval(workflowId);
    await call("POST", `/v1/workflow-approvals/${grantRun.approval.id}/decision`, { approved: true }, "supervisor-key");
    const grantHoldWait = await runToHold(grantRun.runId);
    await db.query(
      `update principals set grants = '["agents:read","agents:write"]'::jsonb where id = 'requester-a' and tenant_id = 'tenant-a'`,
    );
    await signalHold(grantRun.runId, grantHoldWait);
    await waitFor(async () => (await advance(grantRun.runId)).body.run?.status === "failed", 15_000, "grant revoked failed");
    const grantFailed = await advance(grantRun.runId);
    expect(grantFailed.body.run.error.code).toBe("WORKFLOW_TOOL_FORBIDDEN");
    expect(createJobHits).toBe(0);
  }, 150_000);
});
