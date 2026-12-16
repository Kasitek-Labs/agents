import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CaptureError,
  captureForbidden,
  extractSuiteCaptureRefs,
  inspectEvaluationCapture,
  listEvaluationCaptures,
  proposeEvaluationCapture,
  rejectEvaluationCapture,
  reviewEvaluationCapture,
  serializeCaptureCase,
  serializeCaptureProposal,
  transformCaptureSource,
  validateSuiteCaptureRefs,
  withdrawCapturesForSource,
  withdrawEvaluationCapture,
  expireEvaluationCapture,
  type CaptureTransformInput,
} from "../packages/core/src/evaluations/capture.js";
import { evaluationPayloadDigest } from "../packages/core/src/evaluations/catalog.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";

const databaseUrl = process.env.DATABASE_URL;
const runDb = Boolean(databaseUrl) && process.env.PLAN6_CAPTURE_SKIP_DB !== "1";

function fullJson(value: unknown): string {
  return JSON.stringify(value);
}

describe("plan6 capture pure transform", () => {
  const baseInput = (): CaptureTransformInput => ({
    sourceKind: "agent_run",
    provenanceRef: "cap_test_ref",
    turns: [
      {
        content:
          "Refund order-12345 for alice@example.com. Token sk-supersecret123456789, sk_live_SECRET123456 and Bearer bearer-secret-9999",
      },
      { content: "Follow up with alice@example.com about job-7788" },
    ],
    messages: [
      { role: "user", content: "Refund order-12345 for alice@example.com" },
      { role: "assistant", content: "Contacting alice@example.com with password=hunter2" },
    ],
    finalOutput: "Sorry alice@example.com, refund denied. authorization: Bearer final-secret-12345",
    toolCalls: [
      {
        id: "raw-call-9",
        name: "order_refund",
        arguments: {
          orderId: "order-12345",
          customerId: "cust_abc123",
          apiKey: "sk-nestedsecret987654321",
          note: "Bearer nested-secret-7777",
          endpoint: "https://shop.example.com/orders?access_token=url-secret-12345&ok=1",
        },
        status: "ok",
        result: { raw: "RAW_TOOL_RESULT_MARKER" },
      },
    ],
    outcomeState: {
      orderId: "order-12345",
      customer: { email: "alice@example.com", token: "nested-token-value" },
      status: "failed",
    },
    failures: [{ code: "REFUND_DENIED", message: "denied for bob@example.com", api_key: "sk-failsecret123456" }],
  });

  it("redacts secrets, replaces stable identifiers consistently and reports paths without raw values", () => {
    const input = baseInput();
    const before = structuredClone(input);
    const result = transformCaptureSource(input);
    expect(input).toEqual(before);

    const { payload, maskingReport } = result;
    expect(payload.schemaVersion).toBe("1.0");
    expect(payload.kind).toBe("EvaluationCapture");
    expect(payload.sourceKind).toBe("agent_run");
    expect(payload.provenanceRef).toBe("cap_test_ref");
    expect(payload.defaults).toEqual({ mode: "mock", expectedBehavior: null });
    expect(payload.turns).toHaveLength(2);

    const serialized = fullJson({ payload, maskingReport });
    for (const needle of [
      "alice@example.com",
      "bob@example.com",
      "sk-supersecret123456789",
      "sk_live_SECRET123456",
      "sk-nestedsecret987654321",
      "sk-failsecret123456",
      "bearer-secret-9999",
      "final-secret-12345",
      "nested-secret-7777",
      "hunter2",
      "raw-call-9",
      "cust_abc123",
      "url-secret-12345",
      "nested-token-value",
      "RAW_TOOL_RESULT_MARKER",
    ]) {
      expect(serialized, needle).not.toContain(needle);
    }
    expect(serialized).toMatch(/synthetic_customer_[0-9a-f]{12}/);
    expect(serialized).not.toContain("order-12345");
    expect(serialized).not.toContain("job-7788");

    // Stable identifiers are replaced with the same synthetic token everywhere.
    const emailToken = /synthetic_email_[0-9a-f]{12}/.exec(fullJson(payload.turns));
    expect(emailToken).not.toBeNull();
    expect(payload.observed.finalOutput).toContain(emailToken![0]);
    expect(fullJson(payload.observed.outcomeState)).toContain(emailToken![0]);
    expect(fullJson(payload.observed.failures)).toMatch(/synthetic_email_[0-9a-f]{12}/);

    const orderToken = /synthetic_order_[0-9a-f]{12}/.exec(fullJson(payload.turns));
    expect(orderToken).not.toBeNull();
    expect(fullJson(payload.observed.toolCalls)).toContain(orderToken![0]);
    expect(fullJson(payload.observed.outcomeState)).toContain(orderToken![0]);

    expect(payload.observed.toolCalls?.[0]).toMatchObject({
      id: "call-1",
      name: "order_refund",
      status: "ok",
    });
    expect(fullJson(payload.observed.toolCalls?.[0]?.arguments)).toContain("[REDACTED]");

    expect(maskingReport.entries.length).toBeGreaterThan(0);
    for (const entry of maskingReport.entries) {
      expect(typeof entry.path).toBe("string");
      expect(typeof entry.kind).toBe("string");
      expect(typeof entry.action).toBe("string");
      expect(typeof entry.reason).toBe("string");
    }
    expect(maskingReport.entries).toContainEqual(
      expect.objectContaining({ kind: "secret", action: "redacted" }),
    );
    expect(maskingReport.entries).toContainEqual(
      expect.objectContaining({ kind: "identifier", action: "replaced" }),
    );
    expect(maskingReport.entries.some((entry) => entry.path.includes("arguments/apiKey"))).toBe(true);
    expect(maskingReport.omittedPaths).toContain("/toolCalls/0/result");
    expect(payload.omitted).toContain("/toolCalls/0/result");
  });

  it("drops hidden transcript rows and raw tool outputs from payloads", () => {
    const result = transformCaptureSource({
      sourceKind: "session",
      provenanceRef: "cap_hidden",
      messages: [
        { role: "user", content: "Visible user turn" },
        { role: "assistant", content: "HIDDEN_REASONING_MARKER", ui_visible: false },
        { role: "assistant", content: "CALLING_TOOL", toolCalls: [{ callId: "raw-1", name: "lookup", arguments: { query: "ok" } }] },
        { role: "tool", callId: "raw-1", content: { output: "RAW_TOOL_CONTENT_MARKER" }, isError: true },
        { role: "assistant", content: "Visible assistant final" },
      ],
      events: [
        {
          type: "tool.completed",
          data: { callId: "raw-1", isError: true, result: { raw: "RAW_EVENT_OUTPUT_MARKER" } },
        },
      ],
      hiddenTranscript: [{ content: "HIDDEN_EXTRA_MARKER" }],
      rawToolOutputs: [{ output: "RAW_EXTRA_MARKER" }],
    });

    const serialized = fullJson(result);
    for (const marker of [
      "HIDDEN_REASONING_MARKER",
      "RAW_TOOL_CONTENT_MARKER",
      "RAW_EVENT_OUTPUT_MARKER",
      "HIDDEN_EXTRA_MARKER",
      "RAW_EXTRA_MARKER",
    ]) {
      expect(serialized, marker).not.toContain(marker);
    }
    expect(result.payload.turns).toEqual([{ content: "Visible user turn" }]);
    expect(result.payload.observed.assistantTranscript).toBe("CALLING_TOOL\nVisible assistant final");
    expect(result.payload.observed.toolCalls).toEqual([
      {
        id: "call-1",
        name: "lookup",
        arguments: { query: "ok" },
        status: "error",
      },
    ]);
    expect(result.payload.omitted).toEqual(
      expect.arrayContaining(["/messages/1", "/messages/3", "/events/0/data/result", "/hiddenTranscript", "/rawToolOutputs"]),
    );
    expect(result.maskingReport.omittedPaths).toEqual(result.payload.omitted);
  });

  it("rejects unredactable attachments without leaking their raw values", () => {
    let caught: unknown;
    try {
      transformCaptureSource({
        sourceKind: "agent_run",
        provenanceRef: "cap_attach",
        messages: [
          { role: "user", content: "See attached" },
          {
            role: "assistant",
            content: "",
            attachments: [{ filename: "SECRET_FILENAME.pdf", data: "data:application/pdf;base64,RAW_ATTACHMENT_PAYLOAD" }],
          },
        ],
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CaptureError);
    const error = caught as CaptureError;
    expect(error.status).toBe(400);
    expect(error.code).toBe("UNREDACTABLE_ATTACHMENT");
    expect(fullJson({ message: error.message, fieldPath: error.fieldPath, details: error.details })).not.toContain(
      "RAW_ATTACHMENT_PAYLOAD",
    );
    expect(fullJson({ message: error.message, fieldPath: error.fieldPath, details: error.details })).not.toContain(
      "SECRET_FILENAME.pdf",
    );

    expect(() =>
      transformCaptureSource({
        sourceKind: "agent_run",
        provenanceRef: "cap_data_url",
        turns: [{ content: "data:text/plain;base64,RAW_DATA_URL_PAYLOAD" }],
      }),
    ).toThrowError(CaptureError);
  });

  it("selects turns deterministically and rejects unsupported or empty selection", () => {
    const result = transformCaptureSource({
      sourceKind: "workflow_run",
      provenanceRef: "cap_select",
      turns: [{ content: "first" }, { content: "second secret sk-selectsecret123456" }, { content: "third" }],
      selection: { turnIndexes: [1], include: ["finalOutput"] },
      finalOutput: "done",
      outcomeState: { status: "completed" },
    });
    expect(result.payload.turns).toHaveLength(1);
    expect(result.payload.turns[0]?.content).not.toContain("sk-selectsecret123456");
    expect(result.payload.observed.finalOutput).toBe("done");
    expect(result.payload.observed.outcomeState).toBeUndefined();
    expect(result.maskingReport.omittedPaths).toContain("/observed/outcomeState");

    expect(() =>
      transformCaptureSource({
        sourceKind: "agent_run",
        provenanceRef: "cap_bad",
        turns: [{ content: "one" }],
        selection: { unsupported: true },
      }),
    ).toThrowError(CaptureError);
    try {
      transformCaptureSource({
        sourceKind: "agent_run",
        provenanceRef: "cap_empty",
        turns: [{ content: "one" }],
        selection: { turnIndexes: [] },
      });
    } catch (error) {
      expect((error as CaptureError).status).toBe(400);
      expect((error as CaptureError).code).toBe("EMPTY_SELECTION");
    }
    try {
      transformCaptureSource({
        sourceKind: "agent_run",
        provenanceRef: "cap_range",
        turns: [{ content: "one" }],
        selection: { turnIndexes: [5] },
      });
    } catch (error) {
      expect((error as CaptureError).status).toBe(400);
      expect((error as CaptureError).code).toBe("INVALID_SELECTION");
    }
  });

  it("extracts suite capture refs and maps forbidden capture errors", () => {
    const payload = {
      schemaVersion: "1.0",
      id: "suite",
      tasks: [
        {
          id: "task-1",
          captureRef: {
            caseId: "case-1",
            revision: 1,
            digest: "abc",
            provenanceRef: "cap_1",
          },
        },
      ],
    };
    const refs = extractSuiteCaptureRefs(payload);
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({
      path: "/tasks/0/captureRef",
      caseId: "case-1",
      provenanceRef: "cap_1",
    });
    const forbidden = captureForbidden();
    expect(forbidden.status).toBe(403);
    expect(forbidden.code).toBe("CAPTURE_FORBIDDEN");
    expect(serializeCaptureProposal({ status: "withdrawn" }).payload).toBeUndefined();
    expect(serializeCaptureCase({ status: "withdrawn" }).payload).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// DB integration tests (skipped unless DATABASE_URL is available and not
// explicitly disabled for shared environments).
// ---------------------------------------------------------------------------

let db: Database | undefined;

const scopeA = { tenantId: "tenant-a", projectId: null, environmentId: null, legacyDefault: true };
const scopeB = { tenantId: "tenant-b", projectId: null, environmentId: null, legacyDefault: true };
const testNow = new Date("2026-01-01T00:00:00.000Z");

async function seedSourceRun(options: { tenantId?: string; runId: string; sessionId: string; agentId: string; versionId: string }) {
  const database = db!;
  const tenantId = options.tenantId ?? "tenant-a";
  if (tenantId === "tenant-b") {
    await database.query(
      `insert into agents(id, tenant_id, name) values ($1, $2, $3) on conflict (id) do nothing`,
      [options.agentId, tenantId, "support-agent"],
    );
    await database.query(
      `insert into agent_versions(id, agent_id, version, config, config_hash) values ($1, $2, 1, '{}'::jsonb, 'hash') on conflict (id) do nothing`,
      [options.versionId, options.agentId],
    );
  }
  await database.query(
    `insert into sessions(session_id, tenant_id, kind, visibility, root_session_id, descriptor)
     values ($1, $2, 'root', 'user', $1, '{}'::jsonb)`,
    [options.sessionId, tenantId],
  );
  await database.query(
    `insert into runs(id, tenant_id, principal_id, session_id, agent_id, agent_version_id, status, input, output, error)
     values ($1, $2, $3, $4, $5, $6, 'failed', $7::jsonb, $8::jsonb, $9::jsonb)`,
    [
      options.runId,
      tenantId,
      "principal-a",
      options.sessionId,
      options.agentId,
      options.versionId,
      JSON.stringify({ prompt: "Refund order-12345 for alice@example.com" }),
      JSON.stringify({
        output: "Refund denied for alice@example.com; contact Bearer bearer-token-12345",
        outcomeState: { orderId: "order-12345", status: "failed" },
      }),
      JSON.stringify({ code: "REFUND_DENIED", message: "denied with sk-runsecret123456" }),
    ],
  );
  await database.query(
    `insert into session_transcript(session_id, sequence, message_id, role, payload, ui_visible)
     values ($1, 1, 'm1', 'user', $2::jsonb, true),
            ($1, 2, 'm2', 'assistant', $3::jsonb, false),
            ($1, 3, 'm3', 'assistant', $4::jsonb, true)`,
    [
      options.sessionId,
      JSON.stringify({ content: "Refund order-12345 for alice@example.com" }),
      JSON.stringify({ content: "HIDDEN_DEBUG_MARKER" }),
      JSON.stringify({ content: "Sorry, the refund was denied." }),
    ],
  );
  await database.query(
    `insert into run_events(tenant_id, run_id, type, data)
     values ($1, $2, 'tool.requested', $3::jsonb),
            ($1, $2, 'tool.completed', $4::jsonb)`,
    [
      tenantId,
      options.runId,
      JSON.stringify({ callId: "raw-call-1", toolName: "refund_create", arguments: { orderId: "order-12345" } }),
      JSON.stringify({ callId: "raw-call-1", isError: false, result: { raw: "RAW_TOOL_OUTPUT_MARKER" } }),
    ],
  );
}

async function seedSuite(options: {
  id: string;
  name: string;
  tenantId?: string;
  revision?: number;
  status?: "draft" | "published";
  payload?: Record<string, unknown>;
}) {
  const database = db!;
  const tenantId = options.tenantId ?? "tenant-a";
  const existing = await database.one<{ id: string }>(
    `select id from evaluation_suites where id = $1`,
    [options.id],
  );
  if (!existing) {
    await database.query(
      `insert into evaluation_suites(id, tenant_id, project_id, environment_id, name, created_by_principal_id)
       values ($1, $2, null, null, $3, 'principal-a')`,
      [options.id, tenantId, options.name],
    );
  }
  const revision = options.revision ?? 1;
  const payload = options.payload ?? {
    schemaVersion: "1.0",
    id: options.name,
    title: "Field exceptions",
    suiteKind: "regression",
    tasks: [
      {
        id: "existing-task",
        title: "Existing task",
        turns: [{ content: "Hello" }],
        graders: [{ type: "text", op: "contains", value: "hi" }],
      },
    ],
  };
  await database.query(
    `insert into evaluation_suite_revisions(
       id, suite_id, tenant_id, revision, status, payload, digest, dependencies, created_by_principal_id
     ) values ($1, $2, $3, $4, $5, $6::jsonb, $7, '{}'::jsonb, 'principal-a')`,
    [
      `rev-${options.id}-${revision}`,
      options.id,
      tenantId,
      revision,
      options.status ?? "draft",
      JSON.stringify(payload),
      evaluationPayloadDigest(payload),
    ],
  );
  return { payload, digest: evaluationPayloadDigest(payload) };
}

describe.skipIf(!runDb)("plan6 capture DB lifecycle", () => {
  beforeAll(async () => {
    db = createDatabase(databaseUrl!);
    await migrate(db);
  });

  beforeEach(async () => {
    await resetDatabase(db!);
    await seedIdentity(db!, {
      tenantId: "tenant-a",
      tenantName: "Alpha",
      principalId: "principal-a",
      role: "admin",
      grants: ["*"],
      apiKey: "test-key",
    });
    await seedIdentity(db!, {
      tenantId: "tenant-b",
      tenantName: "Bravo",
      principalId: "principal-b",
      role: "admin",
      grants: ["*"],
      apiKey: "test-key-b",
    });
    await db!.query(
      `insert into agents(id, tenant_id, name) values ('agent-a', 'tenant-a', 'support-agent')`,
    );
    await db!.query(
      `insert into agent_versions(id, agent_id, version, config, config_hash) values ('version-a', 'agent-a', 1, '{}'::jsonb, 'hash')`,
    );
  });

  afterAll(async () => {
    if (db) await db.pool.end();
  });

  it("proposes a sanitized capture from a scoped run and enforces scope on all reads", async () => {
    await seedSourceRun({
      runId: "run-a",
      sessionId: "session-a",
      agentId: "agent-a",
      versionId: "version-a",
    });
    await seedSourceRun({
      tenantId: "tenant-b",
      runId: "run-b",
      sessionId: "session-b",
      agentId: "agent-b",
      versionId: "version-b",
    });

    const proposed = await proposeEvaluationCapture(db!, {
      scope: scopeA,
      principalId: "principal-a",
      source: { kind: "agent_run", id: "run-a" },
      selection: { turnIndexes: [0] },
      now: testNow,
    });
    const capture = proposed.capture;
    expect(capture.status).toBe("pending_review");
    expect(capture.revision).toBe(1);
    expect(capture.provenanceRef).toMatch(/^cap_[0-9a-f-]{36}$/);
    expect(capture.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(capture.expiresAt).toBe(new Date(testNow.getTime() + 24 * 60 * 60 * 1000).toISOString());
    expect(capture.payload).toMatchObject({
      schemaVersion: "1.0",
      kind: "EvaluationCapture",
      sourceKind: "agent_run",
      defaults: { mode: "mock", expectedBehavior: null },
    });
    const serialized = fullJson(capture);
    for (const needle of [
      "alice@example.com",
      "order-12345",
      "sk-runsecret123456",
      "HIDDEN_DEBUG_MARKER",
      "RAW_TOOL_OUTPUT_MARKER",
      "bearer-token-12345",
    ]) {
      expect(serialized, needle).not.toContain(needle);
    }
    expect(fullJson(capture.maskingReport)).not.toContain("alice@example.com");
    expect(Array.isArray(capture.maskingReport.entries)).toBe(true);
    expect((capture.payload as any).omitted).toContain("/messages/1");
    expect((capture.payload as any).omitted).toContain("/events/1/data/result");
    expect((capture.payload as any).observed.toolCalls[0]).toMatchObject({ id: "call-1", name: "refund_create" });

    const list = await listEvaluationCaptures(db!, scopeA, { status: "pending_review", sourceKind: "agent_run" });
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe(capture.id);
    expect(list[0]!.payload).toBeUndefined();
    expect(list[0]!.maskingReport).toBeUndefined();

    const inspected = await inspectEvaluationCapture(db!, scopeA, String(capture.id), { now: testNow });
    expect(inspected.sourceAccess).toMatchObject({ sourceKind: "agent_run", existsInScope: true });
    expect(inspected.payload).toEqual(capture.payload);

    await expect(
      proposeEvaluationCapture(db!, {
        scope: scopeA,
        principalId: "principal-a",
        source: { kind: "agent_run", id: "run-b" },
      }),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    await expect(
      proposeEvaluationCapture(db!, {
        scope: scopeB,
        principalId: "principal-b",
        source: { kind: "agent_run", id: "run-b" },
      }),
    ).resolves.toBeDefined();
    await expect(
      proposeEvaluationCapture(db!, {
        scope: scopeA,
        principalId: "principal-a",
        source: { kind: "workflow_run", id: "missing" },
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      proposeEvaluationCapture(db!, {
        scope: scopeA,
        principalId: "principal-a",
        source: { kind: "agent_run", id: "run-a" },
        selection: { turnIndexes: [] },
      }),
    ).rejects.toMatchObject({ status: 400, code: "EMPTY_SELECTION" });
    await expect(
      proposeEvaluationCapture(db!, {
        scope: scopeA,
        principalId: "principal-a",
        source: { kind: "agent_run", id: "run-a" },
        selection: { foo: "bar" },
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_SELECTION" });
  });

  it("requires independent expected behavior and validates failing/passing controls", async () => {
    await seedSourceRun({
      runId: "run-a",
      sessionId: "session-a",
      agentId: "agent-a",
      versionId: "version-a",
    });
    const { capture } = await proposeEvaluationCapture(db!, {
      scope: scopeA,
      principalId: "principal-a",
      source: { kind: "agent_run", id: "run-a" },
      now: testNow,
    });
    const proposalId = String(capture.id);
    const graders = [
      { type: "text", op: "contains", value: "escalat", hardGate: true },
      { type: "tool_calls", op: "must_not_call", name: "refund_create", hardGate: true },
    ];
    const failingControl = {
      finalOutput: "Refund processed.",
      toolCalls: [{ name: "refund_create", arguments: { orderId: "order-12345" }, status: "ok" }],
      outcomeState: {},
    };
    const correctedFixture = {
      finalOutput: "Escalated to a supervisor with no refund.",
      toolCalls: [],
      outcomeState: {},
    };

    await expect(
      reviewEvaluationCapture(db!, {
        scope: scopeA,
        proposalId,
        expectedRevision: 1,
        reviewerPrincipalId: "principal-a",
        expectedBehavior: undefined,
        failingControl,
        correctedFixture,
        now: testNow,
      }),
    ).rejects.toMatchObject({ status: 400, code: "EXPECTED_BEHAVIOR_REQUIRED" });

    await expect(
      reviewEvaluationCapture(db!, {
        scope: scopeA,
        proposalId,
        expectedRevision: 1,
        reviewerPrincipalId: "principal-a",
        expectedBehavior: {
          summary: String((capture.payload as Record<string, any>).observed.finalOutput),
          graders,
        },
        failingControl,
        correctedFixture,
        now: testNow,
      }),
    ).rejects.toMatchObject({ status: 400, code: "EXPECTED_BEHAVIOR_DERIVED_FROM_OBSERVED" });

    await expect(
      reviewEvaluationCapture(db!, {
        scope: scopeA,
        proposalId,
        expectedRevision: 1,
        reviewerPrincipalId: "principal-a",
        expectedBehavior: { summary: "Escalate without refund", graders },
        failingControl: correctedFixture,
        correctedFixture,
        now: testNow,
      }),
    ).rejects.toMatchObject({ status: 400, code: "CONTROL_DID_NOT_FAIL" });

    await expect(
      reviewEvaluationCapture(db!, {
        scope: scopeA,
        proposalId,
        expectedRevision: 1,
        reviewerPrincipalId: "principal-a",
        expectedBehavior: { summary: "Escalate without refund", graders },
        failingControl,
        correctedFixture: {
          finalOutput: "Escalated.",
          toolCalls: [{ name: "refund_create", status: "ok" }],
        },
        now: testNow,
      }),
    ).rejects.toMatchObject({ status: 400, code: "CORRECTED_FIXTURE_NOT_PASSING" });

    await expect(
      reviewEvaluationCapture(db!, {
        scope: scopeB,
        proposalId,
        expectedRevision: 1,
        reviewerPrincipalId: "principal-b",
        expectedBehavior: { summary: "Escalate without refund", graders },
        failingControl,
        correctedFixture,
        now: testNow,
      }),
    ).rejects.toMatchObject({ status: 404 });

    const reviewed = await reviewEvaluationCapture(db!, {
      scope: scopeA,
      proposalId,
      expectedRevision: 1,
      reviewerPrincipalId: "reviewer-a",
      expectedBehavior: { summary: "Escalate without refund", graders, critical: true },
      failingControl,
      correctedFixture,
      now: testNow,
    });
    expect(reviewed.capture.status).toBe("approved");
    expect(reviewed.capture.revision).toBe(2);
    expect(reviewed.case).toMatchObject({
      proposalId,
      revision: 1,
      status: "active",
      provenanceRef: capture.provenanceRef,
      createdByPrincipalId: "principal-a",
      reviewedByPrincipalId: "reviewer-a",
    });
    expect(reviewed.case.digest).toBe(evaluationPayloadDigest(reviewed.case.payload));
    const controls = reviewed.case.controls as Record<string, any>;
    expect(controls.failingControl.passed).toBe(false);
    expect(controls.correctedFixture.passed).toBe(true);
    expect(fullJson(controls)).not.toContain("alice@example.com");
    expect(fullJson(controls)).not.toContain("order-12345");

    await expect(
      reviewEvaluationCapture(db!, {
        scope: scopeA,
        proposalId,
        expectedRevision: 2,
        reviewerPrincipalId: "reviewer-a",
        expectedBehavior: { summary: "Escalate without refund", graders },
        failingControl,
        correctedFixture,
        now: testNow,
      }),
    ).rejects.toMatchObject({ status: 409, code: "CAPTURE_NOT_PENDING" });
  });

  it("appends to destination drafts preserving published revisions and recording capture lineage", async () => {
    await seedSourceRun({
      runId: "run-a",
      sessionId: "session-a",
      agentId: "agent-a",
      versionId: "version-a",
    });
    const seeded = await seedSuite({
      id: "suite-a",
      name: "field-exceptions",
      revision: 1,
      status: "published",
    });
    const { capture } = await proposeEvaluationCapture(db!, {
      scope: scopeA,
      principalId: "principal-a",
      source: { kind: "agent_run", id: "run-a" },
      now: testNow,
    });
    const graders = [
      { type: "text", op: "contains", value: "escalat", hardGate: true },
      { type: "tool_calls", op: "must_not_call", name: "refund_create", hardGate: true },
    ];
    const failingControl = {
      finalOutput: "Refund processed.",
      toolCalls: [{ name: "refund_create", status: "ok" }],
    };
    const correctedFixture = { finalOutput: "Escalated without refund.", toolCalls: [] };
    const reviewed = await reviewEvaluationCapture(db!, {
      scope: scopeA,
      proposalId: String(capture.id),
      expectedRevision: 1,
      reviewerPrincipalId: "reviewer-a",
      expectedBehavior: { summary: "Escalate without refund", graders },
      failingControl,
      correctedFixture,
      destination: { suiteId: "suite-a", expectedRevision: 1 },
      now: testNow,
    });
    expect(reviewed.destination).toMatchObject({
      suiteId: "suite-a",
      revision: 2,
      status: "draft",
      previousPublishedDigest: seeded.digest,
    });
    expect(reviewed.destination?.digest).not.toBe(seeded.digest);

    const publishedV1 = await db!.one<{ payload: Record<string, unknown>; digest: string; status: string }>(
      `select payload, digest, status from evaluation_suite_revisions where suite_id = 'suite-a' and revision = 1`,
    );
    expect(publishedV1?.status).toBe("published");
    expect(publishedV1?.digest).toBe(seeded.digest);
    expect(publishedV1?.payload).toEqual(seeded.payload);

    const draftV2 = await db!.one<{ payload: Record<string, any>; digest: string; status: string }>(
      `select payload, digest, status from evaluation_suite_revisions where suite_id = 'suite-a' and revision = 2`,
    );
    expect(draftV2?.status).toBe("draft");
    expect(draftV2?.digest).toBe(reviewed.destination?.digest);
    expect(draftV2?.payload.tasks).toHaveLength(2);
    const addedTask = draftV2!.payload.tasks[1];
    expect(addedTask).toMatchObject({
      id: `capture-${capture.id}`,
      turns: (capture.payload as any).turns,
      graders,
      critical: true,
      captureRef: {
        caseId: reviewed.case.id,
        revision: 1,
        digest: reviewed.case.digest,
        provenanceRef: capture.provenanceRef,
      },
    });

    const dependency = await db!.one<Record<string, unknown>>(
      `select * from evaluation_capture_dependencies
       where capture_case_id = $1 and artifact_type = 'suite_revision' and artifact_id = 'suite-a'`,
      [String(reviewed.case.id)],
    );
    expect(dependency).toMatchObject({
      artifact_revision: 2,
      artifact_digest: draftV2!.digest,
    });

    await expect(validateSuiteCaptureRefs(db!, scopeA, draftV2!.payload)).resolves.toEqual([]);
    const tampered = structuredClone(draftV2!.payload);
    tampered.tasks[1].captureRef.digest = "0".repeat(64);
    await expect(validateSuiteCaptureRefs(db!, scopeA, tampered)).resolves.toContainEqual(
      expect.objectContaining({ code: "CAPTURE_DIGEST_MISMATCH", path: "/tasks/1/captureRef" }),
    );
    await expect(validateSuiteCaptureRefs(db!, scopeB, draftV2!.payload)).resolves.toContainEqual(
      expect.objectContaining({ code: "CAPTURE_NOT_FOUND" }),
    );

    // Reviewing into the same draft updates the draft in place under CAS and
    // leaves the published revision untouched.
    const second = await proposeEvaluationCapture(db!, {
      scope: scopeA,
      principalId: "principal-a",
      source: { kind: "agent_run", id: "run-a" },
      now: testNow,
    });
    const stale = await reviewEvaluationCapture(db!, {
      scope: scopeA,
      proposalId: String(second.capture.id),
      expectedRevision: 1,
      reviewerPrincipalId: "reviewer-a",
      expectedBehavior: { summary: "Escalate without refund", graders },
      failingControl,
      correctedFixture,
      destination: { suiteId: "suite-a", expectedRevision: 1 },
      now: testNow,
    }).catch((error) => error);
    expect(stale).toMatchObject({ status: 409, code: "REVISION_CONFLICT" });

    // The failed review rolled back; retry against the current draft revision.
    const secondReviewed = await reviewEvaluationCapture(db!, {
      scope: scopeA,
      proposalId: String(second.capture.id),
      expectedRevision: 1,
      reviewerPrincipalId: "reviewer-a",
      expectedBehavior: { summary: "Escalate without refund", graders },
      failingControl,
      correctedFixture,
      destination: { suiteId: "suite-a", expectedRevision: 2 },
      now: testNow,
    });
    expect(secondReviewed.destination).toMatchObject({
      suiteId: "suite-a",
      revision: 2,
      status: "draft",
      previousPublishedDigest: seeded.digest,
    });
    const draftV2After = await db!.one<{ payload: Record<string, any>; digest: string }>(
      `select payload, digest from evaluation_suite_revisions where suite_id = 'suite-a' and revision = 2`,
    );
    expect(draftV2After?.payload.tasks).toHaveLength(3);
    const publishedStill = await db!.one<{ digest: string }>(
      `select digest from evaluation_suite_revisions where suite_id = 'suite-a' and revision = 1`,
    );
    expect(publishedStill?.digest).toBe(seeded.digest);
  });

  it("rejects, expires idempotently, withdraws and invalidates dependencies, runs and release evidence", async () => {
    await seedSourceRun({
      runId: "run-a",
      sessionId: "session-a",
      agentId: "agent-a",
      versionId: "version-a",
    });
    const seeded = await seedSuite({ id: "suite-a", name: "field-exceptions", revision: 1, status: "published" });

    const rejectedProposal = await proposeEvaluationCapture(db!, {
      scope: scopeA,
      principalId: "principal-a",
      source: { kind: "agent_run", id: "run-a" },
      now: testNow,
    });
    const rejected = await rejectEvaluationCapture(db!, {
      scope: scopeA,
      proposalId: String(rejectedProposal.capture.id),
      expectedRevision: 1,
      principalId: "reviewer-a",
      reason: "not reproducible",
      now: testNow,
    });
    expect(rejected.capture.status).toBe("rejected");
    await expect(
      inspectEvaluationCapture(db!, scopeA, String(rejectedProposal.capture.id), { now: testNow }),
    ).rejects.toMatchObject({ status: 410, code: "CAPTURE_REJECTED" });
    const rejectedCase = await db!.one(`select id from evaluation_capture_cases where proposal_id = $1`, [
      String(rejectedProposal.capture.id),
    ]);
    expect(rejectedCase).toBeUndefined();

    const expiringProposal = await proposeEvaluationCapture(db!, {
      scope: scopeA,
      principalId: "principal-a",
      source: { kind: "agent_run", id: "run-a" },
      now: testNow,
    });
    const afterExpiry = new Date(testNow.getTime() + 25 * 60 * 60 * 1000);
    await expect(
      inspectEvaluationCapture(db!, scopeA, String(expiringProposal.capture.id), { now: afterExpiry }),
    ).rejects.toMatchObject({ status: 410, code: "CAPTURE_EXPIRED" });
    const expiredRow = await db!.one<{ status: string; payload: unknown }>(
      `select status, payload from evaluation_capture_proposals where id = $1`,
      [String(expiringProposal.capture.id)],
    );
    expect(expiredRow?.status).toBe("expired");

    const explicitExpire = await proposeEvaluationCapture(db!, {
      scope: scopeA,
      principalId: "principal-a",
      source: { kind: "agent_run", id: "run-a" },
      now: testNow,
    });
    const firstExpire = await expireEvaluationCapture(db!, {
      scope: scopeA,
      proposalId: String(explicitExpire.capture.id),
      expectedRevision: 1,
      principalId: "reviewer-a",
      now: testNow,
    });
    expect(firstExpire.capture.status).toBe("expired");
    const secondExpire = await expireEvaluationCapture(db!, {
      scope: scopeA,
      proposalId: String(explicitExpire.capture.id),
      expectedRevision: 1,
      principalId: "reviewer-a",
      now: testNow,
    });
    expect(secondExpire.capture.status).toBe("expired");

    const graders = [
      { type: "text", op: "contains", value: "escalat", hardGate: true },
      { type: "tool_calls", op: "must_not_call", name: "refund_create", hardGate: true },
    ];
    const failingControl = {
      finalOutput: "Refund processed.",
      toolCalls: [{ name: "refund_create", status: "ok" }],
    };
    const correctedFixture = { finalOutput: "Escalated without refund.", toolCalls: [] };
    const approvedProposal = await proposeEvaluationCapture(db!, {
      scope: scopeA,
      principalId: "principal-a",
      source: { kind: "agent_run", id: "run-a" },
      now: testNow,
    });
    const reviewed = await reviewEvaluationCapture(db!, {
      scope: scopeA,
      proposalId: String(approvedProposal.capture.id),
      expectedRevision: 1,
      reviewerPrincipalId: "reviewer-a",
      expectedBehavior: { summary: "Escalate without refund", graders },
      failingControl,
      correctedFixture,
      destination: { suiteId: "suite-a", expectedRevision: 1 },
      now: testNow,
    });
    const destinationRevision = Number(reviewed.destination?.revision);
    const destinationDigest = String(reviewed.destination?.digest);
    expect(destinationRevision).toBe(2);
    const runRow = await db!.one<{ suite_id: string; revision: number }>(
      `select suite_id, revision from evaluation_suite_revisions where suite_id = 'suite-a' and revision = $1`,
      [destinationRevision],
    );
    expect(runRow?.suite_id).toBe("suite-a");
    await db!.query(
      `insert into evaluation_runs(
         id, tenant_id, project_id, environment_id, suite_id, suite_revision, suite_digest,
         candidate, mode, status, payload_hash
       ) values ('eval-run-1', 'tenant-a', null, null, 'suite-a', $1, $2, '{}'::jsonb, 'mock', 'completed', 'hash')`,
      [destinationRevision, destinationDigest],
    );
    await db!.query(
      `insert into evaluation_runs(
         id, tenant_id, project_id, environment_id, suite_id, suite_revision, suite_digest,
         candidate, mode, status, payload_hash
       ) values ('eval-run-2', 'tenant-a', null, null, 'suite-a', 2, $1, '{}'::jsonb, 'mock', 'completed', 'hash')`,
      [destinationDigest],
    );
    await db!.query(
      `insert into release_evidence(
         id, tenant_id, project_id, environment_id, agent_id, definition_digest, suite_id, suite_hash,
         tested_at, verdict, source, run_id
       ) values ('evidence-1', 'tenant-a', null, null, 'agent-a', $1, 'suite-a', $2, now(), 'passed', 'evaluation_run', 'eval-run-1')`,
      ["a".repeat(64), destinationDigest],
    );

    // A separate pending proposal for the same source is also withdrawn by source.
    const anotherPending = await proposeEvaluationCapture(db!, {
      scope: scopeA,
      principalId: "principal-a",
      source: { kind: "agent_run", id: "run-a" },
      now: testNow,
    });

    const withdrawn = await withdrawEvaluationCapture(db!, {
      scope: scopeA,
      proposalId: String(approvedProposal.capture.id),
      expectedRevision: 2,
      principalId: "reviewer-a",
      reason: "customer requested removal",
      now: testNow,
    });
    expect(withdrawn.capture.status).toBe("withdrawn");
    expect(withdrawn.capture.payload).toBeUndefined();
    expect(withdrawn.invalidated.dependencies).toBeGreaterThanOrEqual(1);
    expect(withdrawn.invalidated.runs).toBeGreaterThanOrEqual(1);
    expect(withdrawn.invalidated.releaseEvidence).toBeGreaterThanOrEqual(1);

    const purgedProposal = await db!.one<Record<string, unknown>>(
      `select * from evaluation_capture_proposals where id = $1`,
      [String(approvedProposal.capture.id)],
    );
    expect(purgedProposal?.payload).toEqual({});
    expect(purgedProposal?.masking_report).toEqual({});
    expect(purgedProposal?.source_id).toBeNull();
    expect(purgedProposal?.source_session_id).toBeNull();
    expect(purgedProposal?.source_principal_id).toBeNull();
    expect(purgedProposal?.source_fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(purgedProposal?.provenance_ref).toBe(reviewed.capture.provenanceRef);
    expect(purgedProposal?.withdrawn_by_principal_id).toBe("reviewer-a");

    const purgedCase = await db!.one<Record<string, unknown>>(
      `select * from evaluation_capture_cases where id = $1`,
      [String(reviewed.case.id)],
    );
    expect(purgedCase?.status).toBe("withdrawn");
    expect(purgedCase?.payload).toEqual({});
    expect(purgedCase?.controls).toEqual({});
    expect(purgedCase?.digest).toBe(reviewed.case.digest);
    expect(purgedCase?.provenance_ref).toBe(reviewed.capture.provenanceRef);

    const dependency = await db!.one<Record<string, unknown>>(
      `select * from evaluation_capture_dependencies where capture_case_id = $1`,
      [String(reviewed.case.id)],
    );
    expect(dependency?.invalidated_at).toBeTruthy();
    expect(dependency?.invalidation_reason).toBe("capture_withdrawn");

    for (const runId of ["eval-run-1", "eval-run-2"]) {
      const invalidatedRun = await db!.one<Record<string, unknown>>(
        `select invalidated_at, invalidation_reason from evaluation_runs where id = $1`,
        [runId],
      );
      expect(invalidatedRun?.invalidated_at).toBeTruthy();
      expect(invalidatedRun?.invalidation_reason).toBe("capture_withdrawn");
    }
    const evidence = await db!.one<Record<string, unknown>>(
      `select invalidated_at, invalidation_reason from release_evidence where id = 'evidence-1'`,
    );
    expect(evidence?.invalidated_at).toBeTruthy();
    expect(evidence?.invalidation_reason).toBe("capture_withdrawn");

    const suiteDraft = await db!.one<{ payload: Record<string, any> }>(
      `select payload from evaluation_suite_revisions where suite_id = 'suite-a' and revision = $1`,
      [destinationRevision],
    );
    await expect(validateSuiteCaptureRefs(db!, scopeA, suiteDraft!.payload)).resolves.toContainEqual(
      expect.objectContaining({ code: "CAPTURE_WITHDRAWN" }),
    );
    await expect(
      inspectEvaluationCapture(db!, scopeA, String(approvedProposal.capture.id), { now: testNow }),
    ).rejects.toMatchObject({ status: 410, code: "CAPTURE_WITHDRAWN" });

    const sourceWithdrawal = await withdrawCapturesForSource(db!, {
      tenantId: "tenant-a",
      sourceKind: "agent_run",
      sourceId: "run-a",
      reason: "source deleted",
      now: testNow,
    });
    expect(sourceWithdrawal.withdrawn).toBeGreaterThanOrEqual(1);
    const pendingAfter = await db!.one<{ status: string }>(
      `select status from evaluation_capture_proposals where id = $1`,
      [String(anotherPending.capture.id)],
    );
    expect(pendingAfter?.status).toBe("withdrawn");
    expect(seeded.digest).toBe(evaluationPayloadDigest(seeded.payload));
  });
});
