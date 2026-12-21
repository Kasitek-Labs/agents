import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createScriptedModelAdapter, RetryableOperationError } from "@kasitek/runtime";
import { ResilientModelProvider } from "../packages/core/src/resilience.js";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { ServerTracer, SpanContext, TelemetryAttributeValue } from "../packages/core/src/telemetry.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for observability API tests");

let db: Database;
let app: FastifyInstance;

function configFor(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { apiKey: "", model: "scripted" },
    workerId: "observability-api-worker",
    registrationMode: "invite",
    ...overrides,
  };
}

interface CapturedSpan {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  attributes: Record<string, TelemetryAttributeValue>;
  status?: { code: "OK" | "ERROR"; message?: string };
  ended: boolean;
}

function capturingTracer(): { tracer: ServerTracer; spans: CapturedSpan[] } {
  const spans: CapturedSpan[] = [];
  let seq = 0;
  return {
    spans,
    tracer: {
      startSpan(name, attributes = {}, context?: SpanContext) {
        seq += 1;
        const traceId = context?.traceId ?? "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const spanId = seq.toString(16).padStart(16, "0");
        const captured: CapturedSpan = {
          name,
          traceId,
          spanId,
          ...(context?.parentSpanId ? { parentSpanId: context.parentSpanId } : {}),
          attributes: { ...attributes },
          ended: false,
        };
        spans.push(captured);
        return {
          traceId,
          spanId,
          setAttribute(key, value) {
            captured.attributes[key] = value;
          },
          setStatus(status) {
            captured.status = status;
          },
          end() {
            captured.ended = true;
          },
        };
      },
    },
  };
}

async function request(
  method: string,
  url: string,
  payload?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: "Bearer test-key", ...headers },
  });
  const contentType = String(response.headers["content-type"] ?? "");
  const isJson = /^application\/json\b|application\/[^;]*\+json/.test(contentType);
  return { status: response.statusCode, body: (isJson ? response.json() : null) as Record<string, any>, raw: response.body };
}

let captured: ReturnType<typeof capturingTracer>;

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Tenant A",
    principalId: "principal-a",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
  captured = capturingTracer();
  const model = createScriptedModelAdapter([
    {
      toolCalls: [{ callId: "call-1", name: "echo_tool", arguments: { message: "hi" } }],
      servedModel: "served-model-1",
      usage: { inputTokens: 25, outputTokens: 5, cachedInputTokens: 2 },
    },
    {
      content: "done",
      servedModel: "served-model-2",
      usage: { inputTokens: 30, outputTokens: 4 },
    },
  ]);
  app = buildApp({
    db,
    config: configFor(),
    modelFactory: () => model,
    tracer: captured.tracer,
  });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("GenAI OpenTelemetry spans from real runs", () => {
  it("propagates traceparent and emits invoke_agent, chat and execute_tool spans", async () => {
    const agent = await request("POST", "/v1/agents", {
      name: "Observable Agent",
      config: {
        instructions: "Trace me.",
        model: { model: "scripted" },
        tools: [
          {
            name: "echo_tool",
            description: "Echo arguments",
            inputSchema: {
              type: "object",
              properties: { message: { type: "string" } },
            },
            kind: "echo",
          },
        ],
      },
    });
    expect(agent.status, JSON.stringify(agent.body)).toBe(200);
    const deployed = await request("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    const session = await request("POST", "/v1/sessions", { deploymentId: deployed.body.id });
    expect(session.status, JSON.stringify(session.body)).toBe(200);

    const traceId = "0123456789abcdef0123456789abcdef";
    const incomingParentSpanId = "fedcba9876543210";
    const message = await request(
      "POST",
      `/v1/sessions/${session.body.id}/messages`,
      { content: "Run the tool." },
      { traceparent: `00-${traceId}-${incomingParentSpanId}-01` },
    );
    expect(message.status, JSON.stringify(message.body)).toBe(200);
    const runId = message.body.runId as string;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const run = await request("GET", `/v1/runs/${runId}`);
      if (["completed", "failed", "cancelled"].includes(run.body?.run?.status)) {
        expect(run.body.run.status).toBe("completed");
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const postRequestSpan = captured.spans.find(
      (span) =>
        span.name === "http.request" &&
        span.attributes.method === "POST" &&
        String(span.attributes.url ?? "").includes("/messages"),
    )!;
    expect(postRequestSpan.traceId).toBe(traceId);
    expect(postRequestSpan.parentSpanId).toBe(incomingParentSpanId);

    const invokeSpan = captured.spans.find(
      (span) => span.name === "invoke_agent" && span.attributes.runId === runId,
    )!;
    expect(invokeSpan).toBeDefined();
    expect(invokeSpan.traceId).toBe(traceId);
    expect(invokeSpan.parentSpanId).toBe(postRequestSpan.spanId);
    expect(invokeSpan.attributes).toMatchObject({
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": "Observable Agent",
      "gen_ai.request.model": "scripted",
      "run.status": "Completed",
    });
    expect(invokeSpan.status?.code).toBe("OK");
    expect(invokeSpan.ended).toBe(true);

    const chatSpans = captured.spans.filter(
      (span) =>
        span.name === "chat" &&
        span.traceId === traceId &&
        span.parentSpanId === invokeSpan.spanId,
    );
    expect(chatSpans).toHaveLength(2);
    expect(chatSpans[0]!.attributes).toMatchObject({
      "gen_ai.request.model": "scripted",
      "gen_ai.response.model": "served-model-1",
      "gen_ai.response.finish_reasons": ["tool_calls"],
      "gen_ai.usage.input_tokens": 25,
      "gen_ai.usage.output_tokens": 5,
      "gen_ai.usage.cache_read.input_tokens": 2,
    });
    expect(chatSpans[1]!.attributes).toMatchObject({
      "gen_ai.response.model": "served-model-2",
      "gen_ai.usage.input_tokens": 30,
      "gen_ai.usage.output_tokens": 4,
    });
    expect(chatSpans.every((span) => span.status?.code === "OK" && span.ended)).toBe(true);

    const toolSpans = captured.spans.filter((span) => span.name === "execute_tool");
    expect(toolSpans).toHaveLength(1);
    expect(toolSpans[0]!.parentSpanId).toBe(invokeSpan.spanId);
    expect(toolSpans[0]!.attributes).toMatchObject({
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "echo_tool",
      "gen_ai.tool.call.id": "call-1",
      "gen_ai.tool.type": "builtin",
      "nexus.tool.source": "builtin",
    });
    expect(typeof toolSpans[0]!.attributes["nexus.latency_ms"]).toBe("number");
    expect(toolSpans[0]!.status?.code).toBe("OK");
    expect(toolSpans[0]!.ended).toBe(true);
  });

  it("records every real provider attempt through the resilience wrapper", async () => {
    await app.close();
    let providerCalls = 0;
    const primary = {
      id: "flaky-primary",
      async generate() {
        providerCalls += 1;
        if (providerCalls === 1) {
          throw new RetryableOperationError("temporary overload", { code: "RATE_LIMITED" });
        }
        return {
          content: "recovered",
          toolCalls: [],
          finishReason: "stop" as const,
          servedModel: "flaky-served-model",
          usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
        };
      },
    };
    const resilient = new ResilientModelProvider(primary, { maxRetries: 1, retryBaseMs: 1 });
    captured = capturingTracer();
    app = buildApp({
      db,
      config: configFor({ workerId: "observability-retry-worker" }),
      modelFactory: () => resilient,
      tracer: captured.tracer,
    });
    await app.ready();

    const agent = await request("POST", "/v1/agents", {
      name: "Flaky Agent",
      config: { instructions: "Retry.", model: { model: "flaky" } },
    });
    expect(agent.status, JSON.stringify(agent.body)).toBe(200);
    const deployed = await request("POST", `/v1/agents/${agent.body.id}/deploy`, {});
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    const session = await request("POST", "/v1/sessions", { deploymentId: deployed.body.id });
    expect(session.status, JSON.stringify(session.body)).toBe(200);
    const message = await request("POST", `/v1/sessions/${session.body.id}/messages`, {
      content: "Please recover.",
    });
    expect(message.status, JSON.stringify(message.body)).toBe(200);
    const runId = message.body.runId as string;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const run = await request("GET", `/v1/runs/${runId}`);
      if (["completed", "failed", "cancelled"].includes(run.body?.run?.status)) {
        expect(run.body.run.status, JSON.stringify(run.body.run)).toBe("completed");
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    expect(providerCalls).toBe(2);
    const runEvents = await request("GET", `/v1/runs/${runId}/events`);
    const events = runEvents.body.events as Array<{ type: string; data: Record<string, any> }>;
    const modelEvents = events.filter((event) => event.type.startsWith("model."));
    expect(modelEvents.map((event) => event.type)).toEqual([
      "model.started",
      "model.failed",
      "model.started",
      "model.completed",
    ]);
    expect(modelEvents[1]!.data).toMatchObject({
      errorCode: "RATE_LIMITED",
      retryable: true,
      attempt: 1,
    });
    expect(modelEvents[3]!.data).toMatchObject({
      servedModel: "flaky-served-model",
      retryCount: 1,
      usage: { inputTokens: 12, outputTokens: 3, cachedTokens: null, reasoningTokens: null },
      costSource: "unavailable",
      costUsd: null,
    });
    expect(events.filter((event) => event.type === "message.started")).toHaveLength(1);

    const trajectory = await request("GET", `/v1/runs/${runId}/trajectory`);
    expect(trajectory.status, trajectory.raw).toBe(200);
    const records = trajectory.raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, any>);
    const step = records
      .filter((record) => record.type === "step")
      .map((record) => record.step)
      .find((step) => step.source === "agent");
    expect(step.metrics).toMatchObject({ retry_count: 1, input_tokens: 12, output_tokens: 3 });
    const calls = step.extensions["com.kasitek.nexus"].modelCalls as Array<Record<string, unknown>>;
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ errorCode: "RATE_LIMITED", retryable: true });
    expect(calls[1]).toMatchObject({ servedModel: "flaky-served-model", retryCount: 1 });
    const trajectoryRecord = records.find((record) => record.type === "trajectory")!;
    expect(trajectoryRecord.trajectory.final_metrics.total_llm_calls).toBe(2);
  });
});
