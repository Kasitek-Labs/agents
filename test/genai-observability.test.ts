import { describe, expect, it } from "vitest";
import type { RunEvent } from "@kasitek/runtime";
import { GenAiSpanTracker } from "../packages/core/src/genai-observability.js";
import type {
  ServerSpan,
  ServerTracer,
  SpanContext,
  TelemetryAttributeValue,
} from "../packages/core/src/telemetry.js";

interface CapturedSpan {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  attributes: Record<string, TelemetryAttributeValue>;
  status?: { code: "OK" | "ERROR"; message?: string };
  ended: boolean;
}

function capturingTracer(options: { capturesContent?: boolean } = {}): {
  tracer: ServerTracer;
  spans: CapturedSpan[];
} {
  const spans: CapturedSpan[] = [];
  let seq = 0;
  const tracer: ServerTracer = {
    capturesContent: options.capturesContent === true,
    startSpan(name, attributes = {}, context?: SpanContext) {
      seq += 1;
      const traceId = context?.traceId ?? "11111111111111111111111111111111";
      const spanId = `span-${seq}`;
      const captured: CapturedSpan = {
        name,
        traceId,
        spanId,
        ...(context?.parentSpanId ? { parentSpanId: context.parentSpanId } : {}),
        attributes: { ...attributes },
        ended: false,
      };
      spans.push(captured);
      const span: ServerSpan = {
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
      return span;
    },
  };
  return { tracer, spans };
}

const baseRun = {
  runId: "run-1",
  sessionId: "session-1",
  tenantId: "tenant-1",
  agentId: "agent-1",
  agentName: "Sales Agent",
  agentVersion: "3",
  model: "gpt-4o",
  provider: "openai",
  executionAdapter: "local",
  attempt: 1,
};

describe("GenAiSpanTracker", () => {
  it("emits invoke_agent, chat, execute_tool, approval and retrieval spans with parent links", () => {
    const { tracer, spans } = capturingTracer();
    const tracker = new GenAiSpanTracker(tracer);
    tracker.startRootRun(baseRun, {
      traceId: "0123456789abcdef0123456789abcdef",
      parentSpanId: "http-span-1",
    });
    const events: RunEvent[] = [
      { type: "run.started", runId: "run-1", agentId: "agent-1", timestampMs: 1 },
      { type: "turn.started", runId: "run-1", turn: 1 },
      {
        type: "model.started",
        runId: "run-1",
        turn: 1,
        callId: "m1",
        provider: "openai",
        requestedModel: "gpt-4o",
        attempt: 1,
        timestampMs: 10,
      },
      {
        type: "model.completed",
        runId: "run-1",
        turn: 1,
        callId: "m1",
        provider: "openai",
        requestedModel: "gpt-4o",
        servedModel: "gpt-4o-mini",
        latencyMs: 120,
        finishReason: "tool_calls",
        usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 10, reasoningTokens: 5 },
        costUsd: 0.01,
        costSource: "provider",
        retryCount: 0,
        timestampMs: 130,
      },
      {
        type: "tool.requested",
        runId: "run-1",
        turn: 1,
        callId: "call-1",
        toolName: "lookup_customer",
        arguments: { apiKey: "sk-secret1234567890", query: "acme" },
        toolSource: "mcp",
        mcpServerName: "crm",
        mcpToolName: "lookup",
      },
      {
        type: "approval.requested",
        runId: "run-1",
        turn: 1,
        request: {
          id: "appr-1",
          requestId: "appr-1",
          opId: "appr-1",
          runId: "run-1",
          callId: "call-1",
          toolName: "lookup_customer",
          source: "mcp",
          risk: "read",
          arguments: { query: "acme" },
          fingerprint: "fp",
          reason: "Needs approval",
          policyMode: "custom",
          scopes: ["once"],
          turn: 1,
          actionIndex: 0,
          createdAtMs: 1,
        },
      },
      {
        type: "approval.decided",
        runId: "run-1",
        turn: 1,
        requestId: "appr-1",
        approved: true,
        scope: "once",
        decidedBy: "user-1",
      },
      {
        type: "tool.completed",
        runId: "run-1",
        turn: 1,
        callId: "call-1",
        toolName: "lookup_customer",
        result: { ok: true, token: "secret-token-value" },
        isError: false,
        latencyMs: 75,
        toolSource: "mcp",
        mcpServerName: "crm",
        mcpToolName: "lookup",
      },
      {
        type: "context.retrieval",
        runId: "run-1",
        turn: 1,
        enrichmentId: "enr-1",
        messageId: "msg-1",
        memoryCount: 2,
        knowledgeCount: 3,
        estimatedTokens: 120,
      },
      {
        type: "context.managed_memory_retrieved",
        runId: "run-1",
        turn: 1,
        messageId: "msg-1",
        retrievalId: "ret-1",
        referenceCount: 2,
        required: false,
      },
      {
        type: "memory.written",
        runId: "run-1",
        turn: 1,
        id: "mem-1",
        scope: "thread",
        key: "preference",
      },
      {
        type: "run.completed",
        runId: "run-1",
        output: "done",
        finishReason: "stop",
        counters: {
          turns: 1,
          toolCalls: 1,
          inputTokens: 100,
          outputTokens: 20,
          totalTokens: 120,
          cachedInputTokens: 10,
          costUsd: 0.01,
        },
      },
    ];
    for (const event of events) tracker.observe(event);
    // Root span is finished explicitly by the executor.
    expect(spans.find((span) => span.name === "invoke_agent")?.ended).toBe(false);
    tracker.finishRoot({ status: "Completed" });
    tracker.finishAll();

    const root = spans.find((span) => span.name === "invoke_agent")!;
    expect(root.traceId).toBe("0123456789abcdef0123456789abcdef");
    expect(root.parentSpanId).toBe("http-span-1");
    expect(root.attributes).toMatchObject({
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.id": "agent-1",
      "gen_ai.agent.name": "Sales Agent",
      "gen_ai.agent.version": "3",
      "gen_ai.conversation.id": "session-1",
      "gen_ai.request.model": "gpt-4o",
      "gen_ai.provider.name": "openai",
    });
    expect(root.attributes["run.status"]).toBe("Completed");
    expect(root.status?.code).toBe("OK");
    expect(root.ended).toBe(true);

    const chat = spans.find((span) => span.name === "chat")!;
    expect(chat.parentSpanId).toBe(root.spanId);
    expect(chat.attributes).toMatchObject({
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": "openai",
      "gen_ai.request.model": "gpt-4o",
      "gen_ai.response.model": "gpt-4o-mini",
      "gen_ai.response.finish_reasons": ["tool_calls"],
      "gen_ai.usage.input_tokens": 100,
      "gen_ai.usage.output_tokens": 20,
      "gen_ai.usage.cache_read.input_tokens": 10,
      "gen_ai.usage.reasoning.output_tokens": 5,
      "nexus.cost.usd": 0.01,
      "nexus.cost.source": "provider",
      "nexus.latency_ms": 120,
      "nexus.retry_count": 0,
    });
    expect(chat.status?.code).toBe("OK");
    expect(chat.ended).toBe(true);

    const tool = spans.find((span) => span.name === "execute_tool")!;
    expect(tool.parentSpanId).toBe(root.spanId);
    expect(tool.attributes).toMatchObject({
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "lookup_customer",
      "gen_ai.tool.call.id": "call-1",
      "gen_ai.tool.type": "mcp",
      "mcp.server.name": "crm",
      "mcp.tool.name": "lookup",
      "nexus.tool.source": "mcp",
      "nexus.latency_ms": 75,
    });
    expect(tool.attributes["gen_ai.tool.arguments"]).toBeUndefined();
    expect(tool.attributes["gen_ai.tool.result"]).toBeUndefined();
    expect(tool.status?.code).toBe("OK");
    expect(tool.ended).toBe(true);

    const approval = spans.find((span) => span.name === "approval")!;
    expect(approval.parentSpanId).toBe(root.spanId);
    expect(approval.attributes).toMatchObject({
      "nexus.approval.request_id": "appr-1",
      "nexus.approval.call_id": "call-1",
      "nexus.approval.decision": "approved",
      "nexus.approval.authority": "user",
      "nexus.approval.scope": "once",
    });
    expect(approval.ended).toBe(true);

    expect(
      spans.find((span) => span.name === "retrieval")?.attributes,
    ).toMatchObject({
      "gen_ai.operation.name": "retrieval",
      "nexus.retrieval.memory_count": 2,
      "nexus.retrieval.knowledge_count": 3,
      "nexus.retrieval.estimated_tokens": 120,
    });
    expect(
      spans.find((span) => span.name === "memory.retrieval")?.parentSpanId,
    ).toBe(root.spanId);
    expect(spans.find((span) => span.name === "memory.write")?.attributes).toMatchObject({
      "nexus.memory.scope": "thread",
      "nexus.memory.id": "mem-1",
    });
  });

  it("links delegated child trajectories under the parent run span and marks failures", () => {
    const { tracer, spans } = capturingTracer();
    const tracker = new GenAiSpanTracker(tracer);
    tracker.startRootRun(baseRun);
    const root = spans[0]!;
    const events: RunEvent[] = [
      {
        type: "run.delegated",
        runId: "run-1",
        parentRunId: "run-1",
        childRunId: "child-run",
        childAgentId: "researcher",
        turn: 1,
      },
      { type: "run.started", runId: "child-run", agentId: "researcher", timestampMs: 2 },
      {
        type: "model.started",
        runId: "child-run",
        turn: 1,
        callId: "m1",
        provider: "openai",
        requestedModel: "gpt-4o",
        attempt: 1,
        timestampMs: 3,
      },
      {
        type: "model.failed",
        runId: "child-run",
        turn: 1,
        callId: "m1",
        provider: "openai",
        requestedModel: "gpt-4o",
        attempt: 1,
        retryable: true,
        errorCode: "RATE_LIMITED",
        latencyMs: 5,
        timestampMs: 8,
      },
      {
        type: "run.failed",
        runId: "child-run",
        code: "EXECUTION_FAILED",
        message: "boom",
        counters: {
          turns: 1,
          toolCalls: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          cachedInputTokens: 0,
          costUsd: 0,
        },
      },
    ];
    for (const event of events) tracker.observe(event);
    tracker.finishRoot({ status: "Completed" });
    tracker.finishAll();

    const child = spans.find(
      (span) => span.name === "invoke_agent" && span.spanId !== root.spanId,
    )!;
    expect(child.parentSpanId).toBe(root.spanId);
    expect(child.attributes).toMatchObject({
      "gen_ai.agent.id": "researcher",
      "gen_ai.parent.run_id": "run-1",
      "nexus.delegation.child_run_id": "child-run",
    });
    expect(child.attributes["run.status"]).toBe("Failed");
    expect(child.status?.code).toBe("ERROR");
    expect(child.ended).toBe(true);

    const chat = spans.find((span) => span.name === "chat")!;
    expect(chat.parentSpanId).toBe(child.spanId);
    expect(chat.attributes["error.type"]).toBe("RATE_LIMITED");
    expect(chat.attributes["nexus.retryable"]).toBe(true);
    expect(chat.status?.code).toBe("ERROR");
    expect(chat.ended).toBe(true);
  });

  it("captures redacted tool content only when content capture is opted in", () => {
    const { tracer, spans } = capturingTracer({ capturesContent: true });
    const tracker = new GenAiSpanTracker(tracer);
    tracker.startRootRun(baseRun);
    tracker.observe({
      type: "tool.requested",
      runId: "run-1",
      turn: 1,
      callId: "call-1",
      toolName: "http_tool",
      arguments: { apiKey: "sk-supersecretkey1234567890", query: "hello" },
      toolSource: "builtin",
    });
    tracker.observe({
      type: "tool.completed",
      runId: "run-1",
      turn: 1,
      callId: "call-1",
      toolName: "http_tool",
      result: { password: "hunter2", ok: true },
      isError: true,
      toolSource: "builtin",
    });
    tracker.finishRoot({ status: "Completed" });
    tracker.finishAll();
    const tool = spans.find((span) => span.name === "execute_tool")!;
    expect(String(tool.attributes["gen_ai.tool.arguments"])).not.toContain(
      "sk-supersecretkey1234567890",
    );
    expect(String(tool.attributes["gen_ai.tool.result"])).not.toContain("hunter2");
    expect(tool.attributes["gen_ai.tool.arguments"]).toContain("[REDACTED]");
    expect(tool.status?.code).toBe("ERROR");
  });
});
