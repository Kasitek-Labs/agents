import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig, ToolConfig } from "../packages/contracts/src/types.js";
import {
  RUN_ACTIVITY_EVENT_TYPES,
  approvalEligibility,
  pendingApprovalView,
  projectRunActivityEvent,
  safeRunActivityData,
  summarizeRunActivity,
  type SafeRunActivityEvent,
} from "../packages/core/src/run-activity.js";

const sentinel = "PRIVATE_ARGUMENT_SENTINEL_145";
const reasoningSentinel = "sk-live-private_reasoning_145";
const outputSentinel = "PRIVATE_OUTPUT_SENTINEL_145";
const memorySentinel = "PRIVATE_MEMORY_SENTINEL_145";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for run activity tests");

let db: Database;
let app: FastifyInstance | undefined;
let baseUrl: string;
let toolServer: Server;
let toolUrl: string;
let httpCalls = 0;

const baseConfig: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "run-activity-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const toolConfig = (overrides: Partial<ToolConfig> = {}): ToolConfig => ({
  name: "write_report",
  description: "Write a report",
  kind: "http",
  method: "POST",
  url: toolUrl,
  allowedHosts: ["127.0.0.1"],
  risk: "write",
  requiresApproval: true,
  inputSchema: {
    type: "object",
    properties: { note: { type: "string" } },
    additionalProperties: true,
  },
  ...overrides,
});

async function request(
  method: string,
  url: string,
  payload?: unknown,
  key = "test-key",
  headers: Record<string, string> = {},
) {
  const response = await app!.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}`, ...headers },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function startApp(
  turns: Parameters<typeof createScriptedModelAdapter>[0],
  configOverrides: Partial<ServerConfig> = {},
) {
  if (app) await app.close();
  const model = createScriptedModelAdapter(turns);
  app = buildApp({
    db,
    config: { ...baseConfig, ...configOverrides },
    modelFactory: () => model,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
  return { model };
}

async function createAgent(
  name: string,
  config: AgentVersionConfig,
  key = "test-key",
) {
  const created = await request("POST", "/v1/agents", { name, config }, key);
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {}, key);
  expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
  return { agentId: created.body.id as string, deploymentId: deployed.body.id as string };
}

async function createApprovalAgent(name: string, key = "test-key") {
  return createAgent(
    name,
    {
      instructions: "Use the write tool.",
      model: { model: "scripted" },
      approvalPolicy: { mode: "ask" },
      tools: [toolConfig()],
    },
    key,
  );
}

async function sendChat(agentId: string, content: string, key = "test-key") {
  const created = await request("POST", "/v1/sessions", { agentId, message: content }, key);
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return created.body as { sessionId: string; runId: string; status: string };
}

async function pollUntil(check: () => Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("condition was not met");
}

async function readSse(
  path: string,
  options: { lastEventId?: string; until?: RegExp; timeoutMs?: number; apiKey?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; frames: Array<{ id?: string; event?: string; data?: any; raw: string }>; text: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 8_000);
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: {
        authorization: `Bearer ${options.apiKey ?? "test-key"}`,
        ...(options.lastEventId ? { "last-event-id": options.lastEventId } : {}),
        ...(options.headers ?? {}),
      },
      signal: controller.signal,
    });
    if (!response.body) return { status: response.status, frames: [], text: "" };
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const until = options.until ?? /event: run\.completed\n/;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
      if (until.test(text)) break;
    }
    controller.abort();
    await reader.cancel().catch(() => undefined);
    const frames = text
      .split("\n\n")
      .map((block) => block.trim())
      .filter((block) => block.startsWith("id:"))
      .map((block) => {
        const lines = block.split("\n");
        const idLine = lines.find((line) => line.startsWith("id:")) ?? "";
        const eventLine = lines.find((line) => line.startsWith("event:")) ?? "";
        const dataLine = lines.find((line) => line.startsWith("data:")) ?? "";
        let data: any;
        try {
          data = JSON.parse(dataLine.replace(/^data:\s*/, ""));
        } catch {
          data = undefined;
        }
        return {
          ...(idLine ? { id: idLine.replace(/^id:\s*/, "").trim() } : {}),
          ...(eventLine ? { event: eventLine.replace(/^event:\s*/, "").trim() } : {}),
          ...(data !== undefined ? { data } : {}),
          raw: block,
        };
      });
    return { status: response.status, frames, text };
  } finally {
    clearTimeout(timeout);
  }
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  toolServer = createServer((req, res) => {
    req.resume();
    httpCalls += 1;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => toolServer.listen(0, "127.0.0.1", resolve));
  const address = toolServer.address() as { port: number };
  toolUrl = `http://127.0.0.1:${address.port}/tool`;
});

beforeEach(async () => {
  httpCalls = 0;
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
    tenantName: "Beta",
    principalId: "principal-b",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key-b",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-b",
    role: "user",
    grants: ["agents:read", "sessions:read", "sessions:write", "runs:read", "runs:write"],
    apiKey: "user-b-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-member",
    role: "user",
    grants: ["agents:read", "sessions:read", "sessions:write", "runs:read"],
    apiKey: "member-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-second",
    role: "admin",
    grants: ["*"],
    apiKey: "second-key",
  });
});

afterEach(async () => {
  if (app) {
    await app.close();
    app = undefined;
  }
});

afterAll(async () => {
  if (db) await db.pool.end();
  await new Promise<void>((resolve) => toolServer.close(() => resolve()));
});

describe("safe run activity projection", () => {
  it("allowlists event fields, never copies raw arguments/results/reasoning/memory", () => {
    expect(RUN_ACTIVITY_EVENT_TYPES).toContain("tool.started");
    expect(RUN_ACTIVITY_EVENT_TYPES).toContain("text.delta");
    expect(RUN_ACTIVITY_EVENT_TYPES).toContain("provider.resolved");
    expect(RUN_ACTIVITY_EVENT_TYPES).toContain("provider.served");
    expect(RUN_ACTIVITY_EVENT_TYPES).toContain("message.completed");
    expect(RUN_ACTIVITY_EVENT_TYPES).not.toContain("reasoning.delta");
    expect(RUN_ACTIVITY_EVENT_TYPES).not.toContain("tool_call.delta");

    const resolvedProvider = safeRunActivityData("provider.resolved", {
      runId: "r1",
      model: "openai/gpt-4.1",
      requestedModel: "gpt-4.1",
      connectionId: "conn-1",
      presetId: "openai",
      credentialVersion: 3,
      protocol: "responses",
      secret: sentinel,
    });
    expect(resolvedProvider).toEqual({
      model: "openai/gpt-4.1",
      requestedModel: "gpt-4.1",
      connectionId: "conn-1",
      presetId: "openai",
    });
    expect(JSON.stringify(resolvedProvider)).not.toContain(sentinel);
    expect(resolvedProvider).not.toHaveProperty("credentialVersion");
    expect(resolvedProvider).not.toHaveProperty("protocol");

    const servedProvider = safeRunActivityData("provider.served", {
      runId: "r1",
      actualModel: "openai/gpt-4.1-mini",
      connectionId: null,
      credentialVersion: 3,
      secret: sentinel,
    });
    expect(servedProvider).toEqual({
      actualModel: "openai/gpt-4.1-mini",
      connectionId: null,
    });
    expect(JSON.stringify(servedProvider)).not.toContain(sentinel);

    expect(
      safeRunActivityData("reasoning.delta", {
        runId: "r1",
        turn: 1,
        delta: `Checking ${reasoningSentinel} safely`,
      }),
    ).toBeUndefined();
    expect(
      safeRunActivityData("tool_call.delta", {
        runId: "r1",
        turn: 1,
        argumentsDelta: sentinel,
      }),
    ).toBeUndefined();
    expect(
      safeRunActivityData("memory.written", {
        runId: "r1",
        turn: 1,
        key: memorySentinel,
      }),
    ).toBeUndefined();

    const requested = safeRunActivityData("tool.requested", {
      runId: "r1",
      turn: 1,
      callId: "c1",
      toolName: "write_report",
      arguments: { note: sentinel },
      toolSource: "custom",
    });
    expect(requested).toEqual({
      callId: "c1",
      toolName: "write_report",
      toolSource: "custom",
      turn: 1,
    });
    expect(JSON.stringify(requested)).not.toContain(sentinel);

    const started = safeRunActivityData("tool.started", {
      runId: "r1",
      turn: 1,
      callId: "c1",
      toolName: "write_report",
      attempt: 2,
      timestampMs: 1760000000123,
      toolSource: "builtin",
    });
    expect(started).toMatchObject({
      callId: "c1",
      toolName: "write_report",
      attempt: 2,
      timestampMs: 1760000000123,
    });

    const completed = safeRunActivityData("tool.completed", {
      runId: "r1",
      turn: 1,
      callId: "c1",
      toolName: "write_report",
      result: { output: outputSentinel },
      isError: false,
    });
    expect(completed).toEqual({
      callId: "c1",
      toolName: "write_report",
      isError: false,
      turn: 1,
    });
    expect(JSON.stringify(completed)).not.toContain(outputSentinel);

    const approval = safeRunActivityData("approval.requested", {
      runId: "r1",
      turn: 1,
      request: {
        requestId: "req-1",
        callId: "c1",
        toolName: "write_report",
        arguments: { note: sentinel },
        reason: "Needs review",
        risk: "write",
        source: "custom",
        scopes: ["once"],
        expiresAtMs: 1760000000000,
      },
    });
    expect(approval).toMatchObject({
      requestId: "req-1",
      callId: "c1",
      toolName: "write_report",
      summary: "Needs review",
      expiresAt: new Date(1760000000000).toISOString(),
    });
    expect(JSON.stringify(approval)).not.toContain(sentinel);

    const completedMessage = safeRunActivityData("message.completed", {
      runId: "r1",
      turn: 2,
      messageId: "msg-2",
      role: "assistant",
      content: "Checking the report before writing it.",
      parts: [{ type: "reasoning", text: reasoningSentinel }],
      reasoning: reasoningSentinel,
      toolCalls: [
        { callId: "c1", name: "write_report", arguments: { note: sentinel } },
        { id: "c2", name: "lookup_source", arguments: { query: sentinel } },
      ],
    });
    expect(completedMessage).toEqual({
      content: "Checking the report before writing it.",
      turn: 2,
      messageId: "msg-2",
      hasToolCalls: true,
      toolCallIds: ["c1", "c2"],
    });
    expect(JSON.stringify(completedMessage)).not.toContain(sentinel);
    expect(JSON.stringify(completedMessage)).not.toContain(reasoningSentinel);
    expect(
      safeRunActivityData("message.completed", {
        turn: 3,
        messageId: "msg-3",
        role: "assistant",
        content: "Final answer.",
        toolCalls: [],
      }),
    ).toEqual({
      content: "Final answer.",
      turn: 3,
      messageId: "msg-3",
      hasToolCalls: false,
      toolCallIds: [],
    });
    expect(
      safeRunActivityData("message.completed", {
        turn: 1,
        messageId: "msg-user",
        role: "user",
        content: "private input",
      }),
    ).toBeUndefined();
    expect(safeRunActivityData("text.delta", { runId: "r1", delta: "visible answer" })).toEqual({
      delta: "visible answer",
    });
    expect(
      safeRunActivityData("context.retrieval", {
        runId: "r1",
        turn: 1,
        memoryCount: 2,
        knowledgeCount: 4,
        memories: [{ content: memorySentinel }],
      }),
    ).toEqual({ memoryCount: 2, knowledgeCount: 4, turn: 1 });
    expect(
      projectRunActivityEvent({
        id: 42,
        type: "future.event",
        data: { secret: sentinel },
        created_at: new Date(1760000000000),
      }),
    ).toBeUndefined();
  });

  it("returns exact pending approval review fields and eligibility rules", () => {
    const view = pendingApprovalView(
      {
        requestId: "req-1",
        opId: "req-1",
        callId: "c1",
        toolName: "write_report",
        arguments: { note: sentinel },
        reason: "Needs review",
        expiresAtMs: 1760000000000,
        displayName: "Write report",
        risk: "write",
      },
      { canDecide: true },
    );
    expect(view).toEqual({
      requestId: "req-1",
      callId: "c1",
      toolName: "write_report",
      canDecide: true,
      summary: "Needs review",
      expiresAt: new Date(1760000000000).toISOString(),
    });
    expect(Object.keys(view!).sort()).toEqual([
      "callId",
      "canDecide",
      "expiresAt",
      "requestId",
      "summary",
      "toolName",
    ]);
    expect(JSON.stringify(view)).not.toContain(sentinel);

    const viewer = { principalId: "user-1", role: "user", grants: ["sessions:write"] as string[] };
    expect(
      approvalEligibility({
        viewer,
        runPrincipalId: "user-1",
        runStatus: "waiting",
        status: "pending",
      }).canDecide,
    ).toBe(true);
    expect(
      approvalEligibility({
        viewer: { principalId: "user-1", role: "user", grants: ["runs:read"] },
        runPrincipalId: "user-1",
        runStatus: "waiting",
        status: "pending",
      }),
    ).toEqual({ canDecide: false, reason: "missing_approval_grant" });
    expect(
      approvalEligibility({
        viewer,
        runPrincipalId: "other",
        runStatus: "waiting",
        status: "pending",
      }),
    ).toEqual({ canDecide: false, reason: "not_run_owner" });
    expect(
      approvalEligibility({
        viewer,
        runPrincipalId: "user-1",
        runStatus: "completed",
        status: "pending",
      }),
    ).toEqual({ canDecide: false, reason: "run_terminal" });
    expect(
      approvalEligibility({
        viewer,
        runPrincipalId: "user-1",
        runStatus: "waiting",
        status: "pending",
        escalated: true,
        escalationRole: "admin",
      }),
    ).toEqual({ canDecide: false, reason: "escalation_role_required" });
    expect(
      approvalEligibility({
        viewer,
        runPrincipalId: "user-1",
        runStatus: "waiting",
        status: "pending",
        alreadySignedOff: true,
      }),
    ).toEqual({ canDecide: false, reason: "already_signed_off" });
  });

  it("summarizes unique visible actions without counting retries, approvals or deltas", () => {
    const summary = summarizeRunActivity(
      [
        { type: "text.delta", data: { delta: "x" } },
        { type: "tool.requested", data: { callId: "c1", toolName: "t" } },
        { type: "approval.requested", data: { requestId: "req-1", callId: "c1", toolName: "t" } },
        { type: "tool.started", data: { callId: "c1", toolName: "t", attempt: 1 } },
        { type: "tool.retried", data: { callId: "c1", toolName: "t", attempt: 1 } },
        { type: "tool.started", data: { callId: "c1", toolName: "t", attempt: 2 } },
        { type: "tool.completed", data: { callId: "c1", toolName: "t", isError: false } },
        { type: "model.started", data: { callId: "m1" } },
        { type: "model.completed", data: { callId: "m1" } },
        { type: "context.retrieval", data: { knowledgeCount: 4 } },
        { type: "run.delegated", data: { childRunId: "child-1" } },
      ],
      {
        status: "completed",
        created_at: new Date(1000),
        updated_at: new Date(4500),
      },
    );
    expect(summary).toEqual({
      stepCount: 3,
      durationMs: 3500,
      status: "completed",
      hasErrors: false,
    });

    const textOnly = summarizeRunActivity(
      [
        { type: "text.delta", data: { delta: "hi" } },
        { type: "model.started", data: { callId: "m1" } },
        { type: "model.completed", data: { callId: "m1" } },
      ],
      { status: "completed", created_at: new Date(1000), updated_at: new Date(1500) },
    );
    expect(textOnly).toEqual({
      stepCount: 0,
      durationMs: 500,
      status: "completed",
      hasErrors: false,
    });

    const modelFailed = summarizeRunActivity(
      [
        { type: "model.started", data: { callId: "m1" } },
        { type: "model.failed", data: { callId: "m1", errorCode: "RATE" } },
      ],
      { status: "failed", created_at: new Date(1000), updated_at: new Date(2000) },
    );
    expect(modelFailed).toEqual({
      stepCount: 0,
      durationMs: 1000,
      status: "failed",
      hasErrors: true,
    });

    const failed = summarizeRunActivity(
      [
        { type: "tool.completed", data: { callId: "c1", toolName: "t", isError: true } },
        { type: "run.failed", data: { code: "FAILED" } },
      ],
      { status: "failed", created_at: new Date(1000), updated_at: new Date(2000) },
    );
    expect(failed.hasErrors).toBe(true);
    expect(failed.stepCount).toBe(1);
  });
});

describe("run activity endpoints and SSE", () => {
  it("serves replay, pending approvals, SSE projection, reconnect and legacy compatibility", async () => {
    await startApp([
      { toolCalls: [{ callId: "c-write", name: "write_report", arguments: { note: sentinel } }] },
      { content: "approved and finished" },
    ]);
    const { agentId } = await createApprovalAgent("activity-agent");
    const created = await sendChat(agentId, "write the report");
    expect(created.status).toBe("waiting");
    const runId = created.runId;
    const sessionId = created.sessionId;

    // Raw persisted events do contain the private sentinel argument.
    const rawEvents = await request("GET", `/v1/runs/${runId}/events`);
    expect(JSON.stringify(rawEvents.body.events)).toContain(sentinel);

    const startedAt = Date.now();
    await db.query(
      `insert into run_events(tenant_id, run_id, session_id, type, data) values
         ($1, $2, $3, 'reasoning.delta', $4::jsonb),
         ($1, $2, $3, 'tool_call.delta', $5::jsonb),
         ($1, $2, $3, 'memory.written', $6::jsonb),
         ($1, $2, $3, 'tool.completed', $7::jsonb),
         ($1, $2, $3, 'tool.started', $8::jsonb),
         ($1, $2, $3, 'text.delta', $9::jsonb),
         ($1, $2, $3, 'message.completed', $10::jsonb)`,
      [
        "tenant-a",
        runId,
        sessionId,
        JSON.stringify({ runId, turn: 1, delta: reasoningSentinel }),
        JSON.stringify({ runId, turn: 1, argumentsDelta: sentinel }),
        JSON.stringify({ runId, turn: 1, key: memorySentinel }),
        JSON.stringify({
          runId,
          turn: 1,
          callId: "c-secret",
          toolName: "secret_tool",
          result: { output: outputSentinel },
          isError: false,
        }),
        JSON.stringify({
          runId,
          turn: 1,
          callId: "c-started",
          toolName: "lookup_source",
          attempt: 2,
          timestampMs: startedAt,
          toolSource: "builtin",
        }),
        JSON.stringify({ runId, turn: 1, messageId: "msg-1", delta: "Hello activity" }),
        JSON.stringify({
          runId,
          turn: 1,
          messageId: "msg-1",
          role: "assistant",
          content: "Public progress update",
          reasoning: reasoningSentinel,
          toolCalls: [
            { callId: "c-progress", name: "lookup_source", arguments: { note: sentinel } },
          ],
        }),
      ],
    );

    const waitingActivity = await request("GET", `/v1/runs/${runId}/activity?view=activity`);
    expect(waitingActivity.status).toBe(200);
    expect(waitingActivity.body.view).toBe("activity");
    expect(waitingActivity.body.status).toBe("waiting");
    expect(Array.isArray(waitingActivity.body.events)).toBe(true);
    expect(waitingActivity.body.pendingApprovals).toHaveLength(1);
    const card = waitingActivity.body.pendingApprovals[0];
    expect(Object.keys(card).sort()).toEqual([
      "callId",
      "canDecide",
      "expiresAt",
      "requestId",
      "summary",
      "toolName",
    ]);
    expect(card).toMatchObject({
      callId: "c-write",
      toolName: "write_report",
      canDecide: true,
    });
    expect(card.requestId).toBeTruthy();
    expect(card.summary).toBeTruthy();
    expect(card.expiresAt).toBeTruthy();

    const waitingText = JSON.stringify(waitingActivity.body);
    for (const secret of [sentinel, reasoningSentinel, outputSentinel, memorySentinel]) {
      expect(waitingText).not.toContain(secret);
    }

    // Session detail must also project pending_approvals safely on the wire.
    const sessionDetail = await request("GET", `/v1/sessions/${sessionId}`);
    expect(sessionDetail.status).toBe(200);
    expect(sessionDetail.body.latestRun.pending_approvals).toHaveLength(1);
    expect(sessionDetail.body.latestRun.pending_approvals[0]).toMatchObject({
      requestId: card.requestId,
      callId: "c-write",
      toolName: "write_report",
      canDecide: true,
      summary: card.summary,
      expiresAt: card.expiresAt,
    });
    expect(sessionDetail.body.latestRun).not.toHaveProperty("principal_id");
    expect(JSON.stringify(sessionDetail.body)).not.toContain(sentinel);

    // includeDeltas=0 omits text.delta chunks while retaining step events and
    // completed message boundaries.
    const noDeltas = await request("GET", `/v1/runs/${runId}/activity?view=activity&includeDeltas=0`);
    expect(noDeltas.status).toBe(200);
    expect(noDeltas.body.events.some((event: SafeRunActivityEvent) => event.type === "text.delta")).toBe(false);
    expect(noDeltas.body.events.some((event: SafeRunActivityEvent) => event.type === "tool.started")).toBe(true);
    const noDeltasCompleted = noDeltas.body.events.find(
      (event: SafeRunActivityEvent) =>
        event.type === "message.completed" && event.data.messageId === "msg-1",
    );
    expect(noDeltasCompleted?.data).toEqual({
      content: "Public progress update",
      turn: 1,
      messageId: "msg-1",
      hasToolCalls: true,
      toolCallIds: ["c-progress"],
    });
    expect(JSON.stringify(noDeltas.body)).not.toContain(sentinel);
    expect(JSON.stringify(noDeltas.body)).not.toContain(reasoningSentinel);
    expect(waitingText).not.toContain("reasoning.delta");
    expect(waitingText).not.toContain("tool_call.delta");
    expect(waitingText).not.toContain("memory.written");
    expect(waitingActivity.body.events.some((event: SafeRunActivityEvent) => event.type === "tool.started" && event.data.callId === "c-started" && event.data.attempt === 2 && event.data.timestampMs === startedAt)).toBe(true);
    expect(waitingActivity.body.events.some((event: SafeRunActivityEvent) => event.type === "text.delta")).toBe(true);
    for (const event of waitingActivity.body.events as SafeRunActivityEvent[]) {
      expect(event).toHaveProperty("id");
      expect(event).toHaveProperty("type");
      expect(event).toHaveProperty("data");
      expect(event).toHaveProperty("created_at");
    }

    // Legacy shape without view=activity stays kind-oriented and distinct.
    const legacyActivity = await request("GET", `/v1/runs/${runId}/activity`);
    expect(legacyActivity.status).toBe(200);
    expect(legacyActivity.body.view).toBeUndefined();
    expect(legacyActivity.body.status).toBeUndefined();
    expect(Array.isArray(legacyActivity.body.events)).toBe(true);

    // Cross-user and cross-tenant reads fail; admin read remains allowed.
    expect((await request("GET", `/v1/runs/${runId}/activity?view=activity`, undefined, "user-b-key")).status).toBe(404);
    expect((await request("GET", `/v1/runs/${runId}/activity?view=activity`, undefined, "test-key-b")).status).toBe(404);
    expect((await request("GET", `/ui/run-events/stream?runId=${runId}&view=activity`, undefined, "user-b-key")).status).toBe(404);

    // Switch the run to a test-side completed state with a final terminal
    // event after the seeded events so SSE replay includes the outcome.
    await db.query(
      `insert into run_events(tenant_id, run_id, session_id, type, data)
       values ($1, $2, $3, 'run.completed', $4::jsonb)`,
      [
        "tenant-a",
        runId,
        sessionId,
        JSON.stringify({
          runId,
          output: "final answer",
          finishReason: "stop",
          counters: { turns: 1, toolCalls: 1 },
        }),
      ],
    );

    const stream = await readSse(`/ui/run-events/stream?runId=${runId}&view=activity`);
    expect(stream.status).toBe(200);
    expect(stream.text).toContain("event: run.completed");
    expect(stream.text).toContain("event: tool.started");
    expect(stream.text).toContain("Hello activity");
    for (const secret of [sentinel, reasoningSentinel, outputSentinel, memorySentinel]) {
      expect(stream.text).not.toContain(secret);
    }
    const ids = stream.frames.map((frame) => frame.id).filter(Boolean) as string[];
    expect(new Set(ids).size).toBe(ids.length);
    const startedFrame = stream.frames.find((frame) => frame.event === "tool.started");
    expect(startedFrame?.data).toMatchObject({
      id: startedFrame?.id,
      type: "tool.started",
      data: {
        callId: "c-started",
        toolName: "lookup_source",
        attempt: 2,
        timestampMs: startedAt,
      },
    });
    expect(startedFrame?.data.created_at).toBeTruthy();
    const terminal = stream.frames.find((frame) => frame.event === "run.completed");
    expect(terminal?.data.type).toBe("run.completed");

    // Reconnect after a middle cursor: no duplicate IDs, terminal still sent.
    const middleCursor = stream.frames[Math.floor(stream.frames.length / 2)]!.id!;
    const resumed = await readSse(`/ui/run-events/stream?runId=${runId}&view=activity`, {
      lastEventId: middleCursor,
    });
    expect(resumed.status).toBe(200);
    expect(resumed.text).toContain("event: run.completed");
    for (const frame of resumed.frames) {
      expect(Number(frame.id)).toBeGreaterThan(Number(middleCursor));
    }
    expect(new Set(resumed.frames.map((frame) => frame.id)).size).toBe(resumed.frames.length);

    // Stale/ahead-of-head cursor replays from the beginning (no skipped steps).
    const stale = await readSse(`/ui/run-events/stream?runId=${runId}&view=activity`, {
      lastEventId: "999999999999999",
    });
    expect(stale.status).toBe(200);
    expect(stale.frames[0]?.id).toBe(ids[0]);
    expect(stale.text).toContain("event: tool.started");
    expect(stale.text).toContain("event: run.completed");
    expect(new Set(stale.frames.map((frame) => frame.id)).size).toBe(stale.frames.length);

    // Legacy default stream keeps its existing raw event envelope/behavior.
    const legacyStream = await readSse(`/ui/run-events/stream?runId=${runId}`);
    expect(legacyStream.status).toBe(200);
    expect(legacyStream.text).toContain("event: provider.resolved");
    expect(legacyStream.text).toContain("event: run.completed");
  });

  it("decides a run-scoped approval once with the exact requestId and zero duplicate writes", async () => {
    await startApp([
      { toolCalls: [{ callId: "c-write", name: "write_report", arguments: { note: sentinel } }] },
      { content: "done" },
    ]);
    const { agentId } = await createApprovalAgent("approve-once-agent");
    const created = await sendChat(agentId, "write once");
    const runId = created.runId;
    const activity = await request("GET", `/v1/runs/${runId}/activity?view=activity`);
    const requestId = activity.body.pendingApprovals[0].requestId as string;

    const wrong = await request("POST", `/v1/runs/${runId}/approve`, {
      requestId: "wrong-request-id",
      approved: true,
      scope: "once",
    });
    expect(wrong.status).toBe(409);
    expect(httpCalls).toBe(0);

    const foreign = await request(
      "POST",
      `/v1/runs/${runId}/approve`,
      { requestId, approved: true, scope: "once" },
      "user-b-key",
    );
    expect([403, 404]).toContain(foreign.status);
    expect(httpCalls).toBe(0);

    const [first, second] = await Promise.all([
      request("POST", `/v1/runs/${runId}/approve`, {
        requestId,
        approved: true,
        scope: "once",
      }),
      request("POST", `/v1/runs/${runId}/approve`, {
        requestId,
        approved: true,
        scope: "once",
      }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    await pollUntil(async () => {
      const run = await request("GET", `/v1/runs/${runId}`);
      return run.body.run.status === "completed";
    });
    expect(httpCalls).toBe(1);

    const replay = await request("POST", `/v1/runs/${runId}/approve`, {
      requestId,
      approved: true,
      scope: "once",
    });
    expect(replay.status).toBe(409);
    expect(httpCalls).toBe(1);

    const completed = await request("GET", `/v1/runs/${runId}/activity?view=activity`);
    expect(completed.body.status).toBe("completed");
    expect(completed.body.pendingApprovals).toEqual([]);
    expect(completed.body.events.some((event: SafeRunActivityEvent) => event.type === "run.completed")).toBe(true);
    expect(JSON.stringify(completed.body)).not.toContain(sentinel);
  });

  it("denial, expiry and stop before execution produce zero tool writes", async () => {
    await startApp([
      { toolCalls: [{ callId: "c1", name: "write_report", arguments: { note: sentinel } }] },
      { content: "denied path done" },
    ]);
    const { agentId } = await createApprovalAgent("zero-write-agent");

    // Denial.
    const deniedChat = await sendChat(agentId, "deny this");
    const deniedActivity = await request("GET", `/v1/runs/${deniedChat.runId}/activity?view=activity`);
    const deniedRequestId = deniedActivity.body.pendingApprovals[0].requestId as string;
    const denied = await request("POST", `/v1/runs/${deniedChat.runId}/approve`, {
      requestId: deniedRequestId,
      approved: false,
      scope: "once",
    });
    expect(denied.status).toBe(200);
    await pollUntil(async () => {
      const run = await request("GET", `/v1/runs/${deniedChat.runId}`);
      return run.body.run.status === "completed";
    });
    expect(httpCalls).toBe(0);
    const deniedEvents = await request("GET", `/v1/runs/${deniedChat.runId}/activity?view=activity`);
    expect(deniedEvents.body.events.some((event: SafeRunActivityEvent) => event.type === "tool.started")).toBe(false);

    // Expiry.
    await startApp([
      { toolCalls: [{ callId: "c2", name: "write_report", arguments: { note: sentinel } }] },
      { content: "expired path unused" },
    ]);
    const expiredChat = await sendChat(agentId, "expire this");
    const expiredActivity = await request("GET", `/v1/runs/${expiredChat.runId}/activity?view=activity`);
    const expiredRequestId = expiredActivity.body.pendingApprovals[0].requestId as string;
    await db.query(
      `update approval_requests set expires_at = now() - interval '1 minute'
       where run_id = $1 and request_id = $2`,
      [expiredChat.runId, expiredRequestId],
    );
    const expiredDecision = await request("POST", `/v1/runs/${expiredChat.runId}/approve`, {
      requestId: expiredRequestId,
      approved: true,
      scope: "once",
    });
    expect(expiredDecision.status).toBe(409);
    expect(httpCalls).toBe(0);
    const expiredAfter = await request("GET", `/v1/runs/${expiredChat.runId}/activity?view=activity`);
    expect(expiredAfter.body.status).toBe("failed");
    expect(expiredAfter.body.pendingApprovals).toEqual([]);
    const expiredEvents = await request("GET", `/v1/runs/${expiredChat.runId}/activity?view=activity`);
    expect(expiredEvents.body.events.some((event: SafeRunActivityEvent) => event.type === "approval.expired")).toBe(true);
    expect(expiredEvents.body.events.some((event: SafeRunActivityEvent) => event.type === "tool.started")).toBe(false);

    // Stop before approval.
    await startApp([
      { toolCalls: [{ callId: "c3", name: "write_report", arguments: { note: sentinel } }] },
      { content: "stopped path unused" },
    ]);
    const stoppedChat = await sendChat(agentId, "stop this");
    const stoppedActivity = await request("GET", `/v1/runs/${stoppedChat.runId}/activity?view=activity`);
    const stoppedRequestId = stoppedActivity.body.pendingApprovals[0].requestId as string;
    const stopped = await request("POST", `/v1/runs/${stoppedChat.runId}/cancel`, {
      reason: "stop before approval",
    });
    expect(stopped.status).toBe(200);
    const lateDecision = await request("POST", `/v1/runs/${stoppedChat.runId}/approve`, {
      requestId: stoppedRequestId,
      approved: true,
      scope: "once",
    });
    expect(lateDecision.status).toBe(409);
    expect(httpCalls).toBe(0);
  });

  it("rejects empty requestId when a run has multiple pending approvals", async () => {
    await startApp([
      {
        toolCalls: [
          { callId: "m1", name: "write_report", arguments: { note: sentinel } },
          { callId: "m2", name: "write_report", arguments: { note: sentinel } },
        ],
      },
      { content: "unused" },
    ]);
    const { agentId } = await createApprovalAgent("multi-pending-agent");
    const created = await sendChat(agentId, "write twice");
    const activity = await request("GET", `/v1/runs/${created.runId}/activity?view=activity`);
    expect(activity.body.pendingApprovals).toHaveLength(2);
    const withoutRequestId = await request("POST", `/v1/runs/${created.runId}/approve`, {
      approved: true,
      scope: "once",
    });
    expect(withoutRequestId.status).toBe(400);
    expect(withoutRequestId.body.error.code).toBe("REQUEST_ID_REQUIRED");
    expect(httpCalls).toBe(0);
  });

  it("computes canDecide from escalation role and second-approver eligibility", async () => {
    await startApp([
      { toolCalls: [{ callId: "esc-1", name: "write_report", arguments: { note: sentinel } }] },
      { content: "escalation done" },
    ]);
    const policy = await request("PUT", "/v1/approval-policies", {
      scopeType: "org",
      scopeId: "tenant-a",
      mode: "ask",
      rules: [],
      escalation: { afterSeconds: 1, role: "admin", requireSecondApprover: true },
    });
    expect(policy.status).toBe(200);
    const { agentId } = await createApprovalAgent("escalation-activity-agent", "member-key");
    const created = await sendChat(agentId, "write with escalation", "member-key");
    const activity = await request("GET", `/v1/runs/${created.runId}/activity?view=activity`, undefined, "member-key");
    const requestId = activity.body.pendingApprovals[0].requestId as string;
    await db.query(
      `update approval_requests set created_at = now() - interval '3 seconds'
       where run_id = $1 and request_id = $2`,
      [created.runId, requestId],
    );
    const escalated = await request(
      "GET",
      `/v1/runs/${created.runId}/activity?view=activity`,
      undefined,
      "member-key",
    );
    expect(escalated.body.pendingApprovals[0].canDecide).toBe(false);

    // Admin (not the chat owner) can read and decide through the same checks.
    const adminView = await request(
      "GET",
      `/v1/runs/${created.runId}/activity?view=activity`,
      undefined,
      "second-key",
    );
    expect(adminView.status).toBe(200);
    expect(adminView.body.pendingApprovals[0].canDecide).toBe(true);
    const firstSignoff = await request(
      "POST",
      `/v1/runs/${created.runId}/approve`,
      { requestId, approved: true, scope: "once" },
      "second-key",
    );
    expect(firstSignoff.status).toBe(200);
    expect(firstSignoff.body.status).toContain("awaiting_second_approver");
    expect(httpCalls).toBe(0);
    const afterSignoff = await request(
      "GET",
      `/v1/runs/${created.runId}/activity?view=activity`,
      undefined,
      "second-key",
    );
    expect(afterSignoff.body.pendingApprovals[0].canDecide).toBe(false);
    const signedViewer = await request(
      "GET",
      `/v1/runs/${created.runId}/activity?view=activity`,
      undefined,
      "test-key",
    );
    expect(signedViewer.body.pendingApprovals[0].canDecide).toBe(true);
  });

  it("returns complete activity and SSE replay for runs with more than 1,000 events", async () => {
    await startApp([
      { toolCalls: [{ callId: "bulk-base", name: "write_report", arguments: { note: sentinel } }] },
      { content: "unused" },
    ]);
    const { agentId } = await createApprovalAgent("bulk-agent");
    const created = await sendChat(agentId, "bulk events");
    const runId = created.runId;
    const sessionId = created.sessionId;
    await db.query(
      `insert into run_events(tenant_id, run_id, session_id, type, data)
       select 'tenant-a', $1, $2, 'tool.started',
              jsonb_build_object(
                'runId', $1::text, 'turn', 1, 'callId', 'bulk-' || i,
                'toolName', 'bulk_tool', 'attempt', 1,
                'timestampMs', 1700000000000 + i
              )
       from generate_series(1, 1100) as i`,
      [runId, sessionId],
    );
    await db.query(
      `insert into run_events(tenant_id, run_id, session_id, type, data)
       values ($1, $2, $3, 'run.completed', $4::jsonb)`,
      [
        "tenant-a",
        runId,
        sessionId,
        JSON.stringify({
          runId,
          output: "bulk complete",
          finishReason: "stop",
          counters: { turns: 1, toolCalls: 1100 },
        }),
      ],
    );
    await db.query(`update runs set status = 'completed', updated_at = now() where id = $1`, [runId]);

    const replay = await request("GET", `/v1/runs/${runId}/activity?view=activity&limit=500`);
    expect(replay.status).toBe(200);
    expect(replay.body.events.length).toBeGreaterThan(1_100);
    const callIds = replay.body.events
      .filter((event: SafeRunActivityEvent) => event.type === "tool.started")
      .map((event: SafeRunActivityEvent) => event.data.callId);
    expect(callIds).toContain("bulk-1");
    expect(callIds).toContain("bulk-1100");
    expect(replay.body.events.at(-1)).toMatchObject({ type: "run.completed" });

    const stream = await readSse(`/ui/run-events/stream?runId=${runId}&view=activity`, {
      until: /event: run\.completed\ndata: [^\n]+\n\n/,
      timeoutMs: 10_000,
    });
    expect(stream.status).toBe(200);
    const toolStarted = stream.frames.filter((frame) => frame.event === "tool.started");
    expect(toolStarted).toHaveLength(1100);
    expect(stream.text).toContain("bulk-1100");
    expect(stream.frames.at(-1)?.event).toBe("run.completed");
    const frameIds = stream.frames.map((frame) => frame.id);
    expect(new Set(frameIds).size).toBe(frameIds.length);
  });

  it("batch-loads transcript activity summaries with runId and does not invent tool.started", async () => {
    await startApp([
      { toolCalls: [{ callId: "t1", name: "echo_tool", arguments: {} }] },
      { content: "first answer" },
      { content: "second answer" },
    ]);
    const { agentId } = await createAgent("summary-agent", {
      instructions: "Answer and call the tool once.",
      model: { model: "scripted" },
      tools: [
        {
          name: "echo_tool",
          description: "Echo",
          kind: "echo",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
    const created = await request("POST", "/v1/sessions", {
      agentId,
      message: "first question",
    });
    expect(created.status).toBe(200);
    const sessionId = created.body.sessionId as string;
    const second = await request("POST", `/v1/sessions/${sessionId}/messages`, {
      content: "second question",
    });
    expect(second.status).toBe(200);

    const detail = await request("GET", `/v1/sessions/${sessionId}`);
    expect(detail.status).toBe(200);
    const assistantMessages = detail.body.messages.filter((message: any) => message.role === "assistant");
    expect(assistantMessages).toHaveLength(2);
    expect(typeof assistantMessages[0].runId).toBe("string");
    expect(assistantMessages[0].activitySummary).toMatchObject({
      stepCount: 1,
      status: "completed",
      hasErrors: false,
    });
    expect(typeof assistantMessages[1].runId).toBe("string");
    expect(assistantMessages[1].activitySummary).toMatchObject({
      stepCount: 0,
      status: "completed",
      hasErrors: false,
    });
    for (const message of assistantMessages) {
      expect(typeof message.activitySummary.durationMs).toBe("number");
      expect(message.activitySummary.durationMs).toBeGreaterThanOrEqual(0);
    }
    for (const message of detail.body.messages.filter((item: any) => item.role === "user")) {
      expect(message.activitySummary).toBeUndefined();
    }

    // The pinned runtime emits tool.started for the real invocation.
    const firstRunId = assistantMessages[0].runId as string;
    const currentActivity = await request("GET", `/v1/runs/${firstRunId}/activity?view=activity`);
    expect(currentActivity.status).toBe(200);
    expect(
      currentActivity.body.events.some((event: SafeRunActivityEvent) => event.type === "tool.started"),
    ).toBe(true);

    // Older runtime event streams without tool.started are replayed without
    // fabricating a start event or start timestamp. Remove the persisted start
    // rows explicitly so the assertion does not depend on the pinned runtime
    // package being stale.
    await db.query(`delete from run_events where run_id = $1 and type = 'tool.started'`, [firstRunId]);
    const activity = await request("GET", `/v1/runs/${firstRunId}/activity?view=activity`);
    expect(activity.status).toBe(200);
    expect(activity.body.events.some((event: SafeRunActivityEvent) => event.type === "tool.started")).toBe(false);
    const requested = activity.body.events.find(
      (event: SafeRunActivityEvent) => event.type === "tool.requested",
    );
    expect(requested).toBeTruthy();
    expect(requested.data).not.toHaveProperty("timestampMs");
    expect(requested.data).not.toHaveProperty("startedAt");
  });

  it("emits authorization_lost when access is revoked mid-stream on view=activity", async () => {
    await startApp([
      { toolCalls: [{ callId: "rev-1", name: "write_report", arguments: { note: sentinel } }] },
      { content: "unused" },
    ]);
    const { agentId } = await createApprovalAgent("revoke-agent", "member-key");
    const created = await sendChat(agentId, "hold waiting", "member-key");

    const streamPromise = readSse(`/ui/run-events/stream?runId=${created.runId}&view=activity`, {
      apiKey: "member-key",
      until: /event: closed\ndata: [^\n]+\n\n/,
      timeoutMs: 6_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    await db.query(
      `update api_keys set revoked_at = now() where tenant_id = 'tenant-a' and principal_id = 'principal-member'`,
    );
    await db.query(
      `update sessions set deleted_at = now() where session_id = $1 and tenant_id = 'tenant-a'`,
      [created.sessionId],
    );
    const stream = await streamPromise;
    expect(stream.status).toBe(200);
    expect(stream.text).toContain("event: closed");
    expect(stream.text).toContain('"reason":"authorization_lost"');
  });
});
