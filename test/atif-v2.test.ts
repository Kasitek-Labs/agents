import { describe, expect, it } from "vitest";
import {
  ATIF_V2_SCHEMA_VERSION,
  buildAtifV2FromRun,
  type AtifRunEventRow,
} from "../packages/core/src/trajectory/atif-v2.js";

function row(id: number, type: string, data: Record<string, unknown>, at: string): AtifRunEventRow {
  return { id, type, data, created_at: at };
}

describe("ATIF v2 trajectory projection", () => {
  it("projects model calls, tools, approvals, sub-agents and redacts secrets", () => {
    const events: AtifRunEventRow[] = [
      row(1, "run.started", { runId: "run-1", agentId: "agent-1", timestampMs: 1000 }, "2026-01-01T00:00:01.000Z"),
      row(2, "turn.started", { runId: "run-1", turn: 1 }, "2026-01-01T00:00:01.100Z"),
      row(3, "message.started", { runId: "run-1", turn: 1, messageId: "msg-1", role: "assistant" }, "2026-01-01T00:00:01.200Z"),
      row(4, "model.started", { runId: "run-1", turn: 1, callId: "m1", provider: "openai", requestedModel: "gpt-4o", attempt: 1, timestampMs: 1000 }, "2026-01-01T00:00:01.300Z"),
      row(5, "model.completed", {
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
        timestampMs: 1420,
      }, "2026-01-01T00:00:01.420Z"),
      row(6, "turn.completed", { runId: "run-1", turn: 1, usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }, "2026-01-01T00:00:01.450Z"),
      row(7, "message.completed", {
        runId: "run-1",
        turn: 1,
        messageId: "msg-1",
        role: "assistant",
        content: "Delegating and looking up.",
        toolCalls: [
          { callId: "call-1", name: "delegate_research", arguments: { prompt: "Research pricing" } },
          {
            callId: "call-2",
            name: "lookup_customer",
            arguments: { apiKey: "sk-live-secret1234567890", query: "acme" },
          },
        ],
      }, "2026-01-01T00:00:01.500Z"),
      row(8, "tool.requested", {
        runId: "run-1",
        turn: 1,
        callId: "call-1",
        toolName: "delegate_research",
        arguments: { prompt: "Research pricing" },
        toolSource: "subagent",
      }, "2026-01-01T00:00:01.600Z"),
      row(9, "run.delegated", {
        runId: "run-1",
        parentRunId: "run-1",
        childRunId: "child-1",
        childAgentId: "researcher",
        turn: 1,
      }, "2026-01-01T00:00:01.650Z"),
      row(10, "run.started", { runId: "child-1", agentId: "researcher" }, "2026-01-01T00:00:01.700Z"),
      row(11, "turn.started", { runId: "child-1", turn: 1 }, "2026-01-01T00:00:01.710Z"),
      row(12, "message.started", { runId: "child-1", turn: 1, messageId: "child-msg", role: "assistant" }, "2026-01-01T00:00:01.720Z"),
      row(13, "model.started", { runId: "child-1", turn: 1, callId: "cm1", provider: "openai", requestedModel: "gpt-4o", attempt: 1, timestampMs: 1700 }, "2026-01-01T00:00:01.730Z"),
      row(14, "model.completed", {
        runId: "child-1",
        turn: 1,
        callId: "cm1",
        provider: "openai",
        requestedModel: "gpt-4o",
        servedModel: "gpt-4o",
        latencyMs: 50,
        finishReason: "stop",
        usage: { inputTokens: 30, outputTokens: 10, cachedTokens: null, reasoningTokens: null },
        costUsd: null,
        costSource: "unavailable",
        retryCount: 0,
        timestampMs: 1750,
      }, "2026-01-01T00:00:01.750Z"),
      row(15, "turn.completed", { runId: "child-1", turn: 1, usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 } }, "2026-01-01T00:00:01.760Z"),
      row(16, "message.completed", {
        runId: "child-1",
        turn: 1,
        messageId: "child-msg",
        role: "assistant",
        content: "Research complete.",
        toolCalls: [],
      }, "2026-01-01T00:00:01.770Z"),
      row(17, "run.completed", {
        runId: "child-1",
        output: "Research complete.",
        finishReason: "stop",
        counters: { turns: 1, toolCalls: 0, inputTokens: 30, outputTokens: 10, totalTokens: 40, cachedInputTokens: 0, costUsd: 0 },
      }, "2026-01-01T00:00:01.780Z"),
      row(18, "tool.completed", {
        runId: "run-1",
        turn: 1,
        callId: "call-1",
        toolName: "delegate_research",
        result: { status: "Completed", childRunId: "child-1" },
        isError: false,
        latencyMs: 180,
        toolSource: "subagent",
      }, "2026-01-01T00:00:01.790Z"),
      row(19, "tool.requested", {
        runId: "run-1",
        turn: 1,
        callId: "call-2",
        toolName: "lookup_customer",
        arguments: { apiKey: "sk-live-secret1234567890", query: "acme" },
        toolSource: "mcp",
        mcpServerName: "crm",
        mcpToolName: "lookup",
      }, "2026-01-01T00:00:01.800Z"),
      row(20, "approval.requested", {
        runId: "run-1",
        turn: 1,
        request: {
          requestId: "appr-1",
          opId: "appr-1",
          callId: "call-2",
          toolName: "lookup_customer",
          source: "mcp",
          risk: "read",
          reason: "Needs approval",
          scopes: ["once"],
        },
      }, "2026-01-01T00:00:01.810Z"),
      row(21, "approval.decided", {
        runId: "run-1",
        turn: 1,
        requestId: "appr-1",
        approved: true,
        scope: "once",
        decidedBy: "user-1",
      }, "2026-01-01T00:00:01.820Z"),
      row(22, "tool.completed", {
        runId: "run-1",
        turn: 1,
        callId: "call-2",
        toolName: "lookup_customer",
        result: {
          record: { email: "ada@example.com", password: "hunter2" },
          headers: { authorization: "Bearer abcdefghijklmnopqrstuvwxyz" },
        },
        isError: false,
        latencyMs: 75,
        toolSource: "mcp",
        mcpServerName: "crm",
        mcpToolName: "lookup",
      }, "2026-01-01T00:00:01.830Z"),
      row(23, "turn.started", { runId: "run-1", turn: 2 }, "2026-01-01T00:00:01.900Z"),
      row(24, "message.started", { runId: "run-1", turn: 2, messageId: "msg-2", role: "assistant" }, "2026-01-01T00:00:01.910Z"),
      row(25, "model.started", { runId: "run-1", turn: 2, callId: "m2", provider: "openai", requestedModel: "gpt-4o", attempt: 1, timestampMs: 1900 }, "2026-01-01T00:00:01.920Z"),
      row(26, "model.completed", {
        runId: "run-1",
        turn: 2,
        callId: "m2",
        provider: "openai",
        requestedModel: "gpt-4o",
        servedModel: "gpt-4o",
        latencyMs: 60,
        finishReason: "stop",
        usage: { inputTokens: 200, outputTokens: 40, cachedTokens: 20, reasoningTokens: 0 },
        costUsd: 0.02,
        costSource: "provider",
        retryCount: 0,
        timestampMs: 1960,
      }, "2026-01-01T00:00:01.960Z"),
      row(27, "turn.completed", { runId: "run-1", turn: 2, usage: { inputTokens: 200, outputTokens: 40, totalTokens: 240 } }, "2026-01-01T00:00:01.970Z"),
      row(28, "message.completed", {
        runId: "run-1",
        turn: 2,
        messageId: "msg-2",
        role: "assistant",
        content: "Final answer.",
        toolCalls: [],
      }, "2026-01-01T00:00:01.980Z"),
      row(29, "run.completed", {
        runId: "run-1",
        output: "Final answer.",
        finishReason: "stop",
        counters: { turns: 2, toolCalls: 2, inputTokens: 330, outputTokens: 70, totalTokens: 400, cachedInputTokens: 30, costUsd: 0.03 },
      }, "2026-01-01T00:00:02.000Z"),
    ];

    const bundle = buildAtifV2FromRun({
      run: {
        id: "run-1",
        tenant_id: "tenant-1",
        session_id: "sess-1",
        agent_id: "agent-1",
        status: "completed",
        input: { prompt: "Research pricing and look up Acme." },
        created_at: "2026-01-01T00:00:00.000Z",
      },
      events,
      agentName: "Sales Agent",
      agentVersion: 3,
      agentInstructions: "Use tools carefully. api_key=supersecretvalue",
      modelName: "gpt-4o",
      modelProvider: "openai",
      agentNames: { researcher: "Researcher" },
      now: new Date("2026-01-01T00:00:03.000Z"),
    });

    expect(bundle.eventsNdjson).not.toContain("sk-live-secret");
    expect(bundle.eventsNdjson).not.toContain("hunter2");
    expect(bundle.eventsNdjson).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(bundle.eventsNdjson).not.toContain("supersecretvalue");
    expect(bundle.trajectoriesNdjson).not.toContain("sk-live-secret");
    expect(bundle.trajectoriesNdjson).not.toContain("hunter2");
    expect(bundle.trajectoriesNdjson).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(bundle.trajectoriesNdjson).not.toContain("supersecretvalue");

    const meta = bundle.trajectoryRecords[0] as { type: string; meta: Record<string, unknown> };
    expect(meta.type).toBe("meta");
    expect(meta.meta.schema_version).toBe(ATIF_V2_SCHEMA_VERSION);
    expect(meta.meta.document_type).toBe("trajectories");

    const trajectories = bundle.trajectoryRecords.filter((record) => record.type === "trajectory");
    expect(trajectories.map((record) => record.trajectory_id)).toEqual(["run-1", "child-1"]);
    const root = trajectories[0]!.trajectory as Record<string, unknown>;
    const child = trajectories[1]!.trajectory as Record<string, unknown>;
    expect(root.status).toBe("completed");
    expect(root.child_trajectory_ids).toEqual(["child-1"]);
    expect(child.parent_trajectory_id).toBe("run-1");
    expect(child.parent_reason).toBe("subagent");
    expect(child.parent_action_id).toBe("1:call-1");
    expect((child.agent as Record<string, unknown>).name).toBe("Researcher");

    const rootSteps = bundle.trajectoryRecords
      .filter((record) => record.type === "step" && record.trajectory_id === "run-1")
      .map((record) => record.step as Record<string, unknown>);
    expect(rootSteps.map((step) => step.step_id)).toEqual([1, 2, 3]);
    expect(rootSteps[0]!.source).toBe("user");
    const firstAgentStep = rootSteps[1]!;
    expect(firstAgentStep.stop_reason).toBe("tools");
    expect(firstAgentStep.metrics).toMatchObject({
      input_tokens: 100,
      output_tokens: 20,
      cache_read_tokens: 10,
      reasoning_tokens: 5,
      cost_usd: 0.01,
      cost_source: "reported",
      response_id: "msg-1",
      duration_ms: 120,
    });
    const actions = firstAgentStep.actions as Array<Record<string, unknown>>;
    expect(actions).toHaveLength(2);
    const delegateAction = actions[0]!;
    const lookupAction = actions[1]!;
    expect(delegateAction).toMatchObject({
      action_id: "1:call-1",
      name: "delegate_research",
      canonical: {
        type: "subagent",
        subagent: { trajectory_id: "child-1", agent_name: "Researcher" },
      },
    });
    expect(lookupAction).toMatchObject({
      action_id: "1:call-2",
      name: "lookup_customer",
      executor: "external",
      errored: false,
      approval: { decision: "approved", authority: "user", reviewer: "user-1" },
      canonical: {
        type: "mcp_tool",
        mcp: { server_name: "crm", tool_name: "lookup" },
      },
      metrics: { duration_ms: 75 },
    });
    expect((lookupAction.arguments as Record<string, unknown>).apiKey).toBe("[REDACTED]");
    expect(lookupAction.output).toEqual([
      {
        type: "data",
        data: {
          record: { email: "ada@example.com", password: "[REDACTED]" },
          headers: { authorization: "[REDACTED]" },
        },
      },
    ]);

    const finalStep = rootSteps[2]!;
    expect(finalStep.source).toBe("agent");
    expect(finalStep.content).toEqual([{ type: "text", text: "Final answer." }]);
    expect(finalStep.metrics).toMatchObject({
      input_tokens: 200,
      output_tokens: 40,
      cache_read_tokens: 20,
      reasoning_tokens: 0,
      cost_usd: 0.02,
      cost_source: "reported",
    });

    const sessionRecord = bundle.trajectoryRecords.find((record) => record.type === "session");
    expect(sessionRecord?.session_id).toBe("sess-1");
    const sessionMetrics = (sessionRecord?.session as Record<string, unknown>).final_metrics as Record<string, unknown>;
    expect(sessionMetrics.total_steps).toBe(5);
    expect(sessionMetrics.total_input_tokens).toBe(330);
    expect(sessionMetrics.total_output_tokens).toBe(70);
    expect(sessionMetrics.total_llm_calls).toBe(3);

    // Events document carries model events, step/action updates, and child lineage.
    const eventTypes = bundle.eventRecords
      .filter((record) => record.type === "event")
      .map((record) => {
        const event = record.event as Record<string, unknown>;
        if (event.step) return "step";
        if (event.action) return "action";
        if (event.trajectory) return "trajectory";
        return "other";
      });
    expect(eventTypes).toContain("step");
    expect(eventTypes).toContain("action");
    expect(eventTypes).toContain("trajectory");
    const eventMeta = bundle.eventRecords[0] as { type: string; meta: Record<string, unknown> };
    expect(eventMeta.meta.document_type).toBe("events");
    const modelEvents = bundle.eventRecords
      .filter((record) => record.type === "event")
      .map((record) => record.event as Record<string, unknown>)
      .filter((event) => event.action && (event.action as Record<string, unknown>).action_id === "1:call-2");
    expect(modelEvents.length).toBeGreaterThanOrEqual(3);
  });

  it("records model failures, retries and failed runs in ATIF", () => {
    const bundle = buildAtifV2FromRun({
      run: {
        id: "run-fail",
        tenant_id: "tenant-1",
        session_id: "sess-fail",
        agent_id: "agent-1",
        status: "failed",
        input: { prompt: "Try it" },
        error: { code: "EXECUTION_FAILED", message: "provider unavailable" },
        created_at: "2026-01-01T00:00:00.000Z",
      },
      events: [
        row(1, "run.started", { runId: "run-fail", agentId: "agent-1" }, "2026-01-01T00:00:00.100Z"),
        row(2, "turn.started", { runId: "run-fail", turn: 1 }, "2026-01-01T00:00:00.200Z"),
        row(3, "model.started", { runId: "run-fail", turn: 1, callId: "m1", provider: "openai", requestedModel: "gpt-4o", attempt: 1, timestampMs: 200 }, "2026-01-01T00:00:00.300Z"),
        row(4, "model.failed", { runId: "run-fail", turn: 1, callId: "m1", provider: "openai", requestedModel: "gpt-4o", attempt: 1, retryable: true, errorCode: "RATE_LIMITED", latencyMs: 25, timestampMs: 325 }, "2026-01-01T00:00:00.325Z"),
        row(5, "run.failed", { runId: "run-fail", code: "EXECUTION_FAILED", message: "provider unavailable" }, "2026-01-01T00:00:00.400Z"),
      ],
      agentName: "Agent",
      now: new Date("2026-01-01T00:00:01.000Z"),
    });
    const root = bundle.trajectoryRecords.find((record) => record.type === "trajectory")!
      .trajectory as Record<string, unknown>;
    expect(root.status).toBe("failed");
    expect(root.error).toEqual({ code: "EXECUTION_FAILED", message: "provider unavailable" });
    const agentStepRecord = bundle.trajectoryRecords.find(
      (record) =>
        record.type === "step" && (record.step as Record<string, unknown>).source === "agent",
    )!;
    const step = agentStepRecord.step as Record<string, unknown>;
    expect(step.stop_reason).toBe("errored");
    expect(step.metrics).toMatchObject({ retry_count: 1 });
    const extensions = step.extensions as Record<string, Record<string, unknown>>;
    const modelCalls = extensions["com.kasitek.nexus"].modelCalls as Array<Record<string, unknown>>;
    expect(modelCalls[0]).toMatchObject({ errorCode: "RATE_LIMITED", retryable: true });
  });
});
