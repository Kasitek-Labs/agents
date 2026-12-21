import type { RunEvent } from "@kasitek/runtime";
import type { ServerSpan, ServerTracer, SpanContext } from "./telemetry.js";
import { redactSecrets } from "./security.js";

type Attr = string | number | boolean | readonly string[] | readonly number[] | readonly boolean[];

interface TrackedSpan {
  span: ServerSpan;
  ended: boolean;
}

interface RunSpan {
  tracked: TrackedSpan;
  context: SpanContext;
}

export interface GenAiRunStart {
  runId: string;
  tenantId?: string;
  sessionId?: string | null;
  agentId: string;
  agentName?: string;
  agentVersion?: string;
  model?: string;
  provider?: string;
  executionAdapter?: string;
  attempt?: number;
  engineExecutionId?: string;
  extraAttributes?: Record<string, Attr>;
}

function safeText(value: unknown, max = 500): string {
  const text = typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);
  return redactSecrets(text).slice(0, max);
}

/**
 * Projects Nexus run events onto OpenTelemetry GenAI semantic-convention
 * spans. The runtime stays dependency-free; this adapter lives in the Agent
 * Server where the tracer is configured.
 */
export class GenAiSpanTracker {
  private readonly runs = new Map<string, RunSpan>();
  private readonly modelCalls = new Map<string, TrackedSpan>();
  private readonly toolCalls = new Map<string, TrackedSpan>();
  private readonly approvals = new Map<string, TrackedSpan>();
  private rootRunId: string | undefined;
  private readonly capturesContent: boolean;

  constructor(private readonly tracer: ServerTracer) {
    this.capturesContent = tracer.capturesContent === true;
  }

  startRootRun(info: GenAiRunStart, parentContext?: SpanContext): ServerSpan {
    this.rootRunId = info.runId;
    const attributes: Record<string, Attr> = {
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.id": info.agentId,
      "gen_ai.agent.name": info.agentName ?? info.agentId,
      ...(info.agentVersion ? { "gen_ai.agent.version": info.agentVersion } : {}),
      ...(info.sessionId ? { "gen_ai.conversation.id": info.sessionId } : {}),
      ...(info.model ? { "gen_ai.request.model": info.model } : {}),
      ...(info.provider ? { "gen_ai.provider.name": info.provider } : {}),
      runId: info.runId,
      sessionId: info.sessionId ?? "",
      agentId: info.agentId,
      ...(info.tenantId ? { tenantId: info.tenantId } : {}),
      ...(info.executionAdapter ? { executionAdapter: info.executionAdapter } : {}),
      ...(info.attempt !== undefined ? { attempt: info.attempt } : {}),
      ...(info.engineExecutionId ? { engineExecutionId: info.engineExecutionId } : {}),
      ...(info.extraAttributes ?? {}),
    };
    const span = this.tracer.startSpan("invoke_agent", attributes, parentContext);
    this.runs.set(info.runId, {
      tracked: { span, ended: false },
      context: { traceId: span.traceId, parentSpanId: span.spanId },
    });
    return span;
  }

  /** Set an attribute on the root span (for example `run.status`). */
  setRootAttribute(key: string, value: Attr): void {
    if (!this.rootRunId) return;
    const root = this.runs.get(this.rootRunId);
    if (root && !root.tracked.ended) root.tracked.span.setAttribute(key, value);
  }

  finishRoot(input: { status: string; error?: unknown }): void {
    if (!this.rootRunId) return;
    const root = this.runs.get(this.rootRunId);
    if (!root || root.tracked.ended) return;
    root.tracked.span.setAttribute("run.status", input.status);
    if (input.error !== undefined) {
      root.tracked.span.setAttribute("error.type", "RUN_FAILED");
      root.tracked.span.setStatus?.({
        code: "ERROR",
        ...(input.error instanceof Error ? { message: safeText(input.error.message) } : {}),
      });
    } else if (input.status === "Failed" || input.status === "Cancelled") {
      root.tracked.span.setStatus?.({ code: "ERROR" });
    } else {
      root.tracked.span.setStatus?.({ code: "OK" });
    }
    root.tracked.span.end();
    root.tracked.ended = true;
  }

  /** Close any spans left open (for example after an exception or suspension). */
  finishAll(): void {
    for (const map of [this.modelCalls, this.toolCalls, this.approvals]) {
      for (const tracked of map.values()) this.endTracked(tracked);
      map.clear();
    }
    for (const run of this.runs.values()) {
      if (run.tracked.ended) continue;
      if (run.context.parentSpanId === undefined && this.rootRunId) continue;
      this.endTracked(run.tracked);
    }
    if (this.rootRunId) {
      const root = this.runs.get(this.rootRunId);
      if (root) this.endTracked(root.tracked);
    }
  }

  private endTracked(tracked: TrackedSpan): void {
    if (tracked.ended) return;
    tracked.ended = true;
    tracked.span.end();
  }

  private parentForRun(runId: string): SpanContext | undefined {
    return this.runs.get(runId)?.context ?? this.runs.get(this.rootRunId ?? "")?.context;
  }

  private startChild(
    name: string,
    runId: string,
    attributes: Record<string, Attr>,
  ): { tracked: TrackedSpan; context: SpanContext } {
    const parent = this.parentForRun(runId);
    const span = this.tracer.startSpan(name, attributes, parent);
    return {
      tracked: { span, ended: false },
      context: { traceId: span.traceId, parentSpanId: span.spanId },
    };
  }

  private startImmediateChild(runId: string, name: string, attributes: Record<string, Attr>): void {
    const child = this.startChild(name, runId, attributes);
    this.endTracked(child.tracked);
  }

  private callKey(runId: unknown, callId: string): string {
    return `${String(runId ?? "run")}:${callId}`;
  }

  observe(event: RunEvent): void {
    switch (event.type) {
      case "run.started": {
        if (event.runId === this.rootRunId) return;
        if (!this.runs.has(event.runId)) {
          const child = this.startChild("invoke_agent", event.runId, {
            "gen_ai.operation.name": "invoke_agent",
            "gen_ai.agent.id": event.agentId,
            "gen_ai.agent.name": event.agentId,
            runId: event.runId,
          });
          this.runs.set(event.runId, child);
        }
        return;
      }
      case "run.delegated": {
        if (this.runs.has(event.childRunId)) return;
        const child = this.startChild("invoke_agent", event.parentRunId, {
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.agent.id": event.childAgentId,
          "gen_ai.agent.name": event.childAgentId,
          "gen_ai.parent.run_id": event.parentRunId,
          "nexus.delegation.parent_run_id": event.parentRunId,
          "nexus.delegation.child_run_id": event.childRunId,
          "nexus.delegation.reason": "subagent",
          runId: event.childRunId,
        });
        this.runs.set(event.childRunId, child);
        return;
      }
      case "model.started": {
        const attributes: Record<string, Attr> = {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": event.provider,
          "gen_ai.request.model": event.requestedModel,
          "nexus.turn": event.turn,
          "nexus.call_id": event.callId,
          "nexus.attempt": event.attempt,
        };
        const child = this.startChild("chat", event.runId, attributes);
        const key = this.callKey(event.runId, event.callId);
        const existing = this.modelCalls.get(key);
        if (existing) this.endTracked(existing);
        this.modelCalls.set(key, child.tracked);
        return;
      }
      case "model.completed": {
        const key = this.callKey(event.runId, event.callId);
        const tracked = this.modelCalls.get(key);
        this.modelCalls.delete(key);
        if (!tracked) return;
        const { span } = tracked;
        span.setAttribute("gen_ai.response.model", event.servedModel);
        span.setAttribute("gen_ai.response.finish_reasons", [event.finishReason]);
        if (event.usage.inputTokens !== null) {
          span.setAttribute("gen_ai.usage.input_tokens", event.usage.inputTokens);
        }
        if (event.usage.outputTokens !== null) {
          span.setAttribute("gen_ai.usage.output_tokens", event.usage.outputTokens);
        }
        if (event.usage.cachedTokens !== null) {
          span.setAttribute("gen_ai.usage.cache_read.input_tokens", event.usage.cachedTokens);
        }
        if (event.usage.reasoningTokens !== null) {
          span.setAttribute("gen_ai.usage.reasoning.output_tokens", event.usage.reasoningTokens);
        }
        if (event.costUsd !== null) span.setAttribute("nexus.cost.usd", event.costUsd);
        span.setAttribute("nexus.cost.source", event.costSource);
        span.setAttribute("nexus.latency_ms", event.latencyMs);
        span.setAttribute("nexus.retry_count", event.retryCount);
        span.setStatus?.({ code: "OK" });
        this.endTracked(tracked);
        return;
      }
      case "model.failed": {
        const key = this.callKey(event.runId, event.callId);
        const tracked = this.modelCalls.get(key);
        this.modelCalls.delete(key);
        if (!tracked) return;
        const { span } = tracked;
        span.setAttribute("error.type", event.errorCode);
        span.setAttribute("nexus.retryable", event.retryable);
        span.setAttribute("nexus.latency_ms", event.latencyMs);
        span.setAttribute("nexus.attempt", event.attempt);
        span.setStatus?.({ code: "ERROR", message: event.errorCode });
        this.endTracked(tracked);
        return;
      }
      case "tool.requested": {
        const key = this.callKey(event.runId, event.callId);
        const existing = this.toolCalls.get(key);
        if (existing) this.endTracked(existing);
        const attributes: Record<string, Attr> = {
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": event.toolName,
          "gen_ai.tool.call.id": event.callId,
          "gen_ai.tool.type": event.toolSource ?? "builtin",
          ...(event.mcpServerName ? { "mcp.server.name": event.mcpServerName } : {}),
          ...(event.mcpToolName ? { "mcp.tool.name": event.mcpToolName } : {}),
          ...(event.toolSource ? { "nexus.tool.source": event.toolSource } : {}),
          "nexus.turn": event.turn,
        };
        if (this.capturesContent) {
          attributes["gen_ai.tool.arguments"] = safeText(event.arguments, 4_000);
        }
        const child = this.startChild("execute_tool", event.runId, attributes);
        this.toolCalls.set(key, child.tracked);
        return;
      }
      case "tool.completed": {
        const key = this.callKey(event.runId, event.callId);
        let tracked = this.toolCalls.get(key);
        this.toolCalls.delete(key);
        if (!tracked) {
          const child = this.startChild("execute_tool", event.runId, {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": event.toolName,
            "gen_ai.tool.call.id": event.callId,
            "gen_ai.tool.type": event.toolSource ?? "builtin",
            ...(event.mcpServerName ? { "mcp.server.name": event.mcpServerName } : {}),
            ...(event.mcpToolName ? { "mcp.tool.name": event.mcpToolName } : {}),
          });
          tracked = child.tracked;
        }
        const { span } = tracked;
        span.setAttribute("gen_ai.tool.call.id", event.callId);
        if (event.latencyMs !== undefined) span.setAttribute("nexus.latency_ms", event.latencyMs);
        if (event.mcpServerName) span.setAttribute("mcp.server.name", event.mcpServerName);
        if (event.mcpToolName) span.setAttribute("mcp.tool.name", event.mcpToolName);
        if (event.toolSource) span.setAttribute("nexus.tool.source", event.toolSource);
        if (this.capturesContent) {
          span.setAttribute("gen_ai.tool.result", safeText(event.result, 4_000));
        }
        if (event.isError) {
          span.setAttribute("error.type", "TOOL_ERROR");
          span.setStatus?.({ code: "ERROR", message: "TOOL_ERROR" });
        } else {
          span.setStatus?.({ code: "OK" });
        }
        this.endTracked(tracked);
        return;
      }
      case "tool.denied": {
        const key = this.callKey(event.runId, event.callId);
        const tracked = this.toolCalls.get(key);
        if (!tracked) return;
        tracked.span.setAttribute("nexus.tool.denied", true);
        tracked.span.setAttribute("nexus.tool.denied_reason", safeText(event.reason, 200));
        if (event.latencyMs !== undefined) {
          tracked.span.setAttribute("nexus.latency_ms", event.latencyMs);
        }
        if (event.toolSource) tracked.span.setAttribute("nexus.tool.source", event.toolSource);
        if (event.mcpServerName) tracked.span.setAttribute("mcp.server.name", event.mcpServerName);
        if (event.mcpToolName) tracked.span.setAttribute("mcp.tool.name", event.mcpToolName);
        return;
      }
      case "tool.timed_out": {
        const key = this.callKey(event.runId, event.callId);
        const tracked = this.toolCalls.get(key);
        if (!tracked) return;
        tracked.span.setAttribute("error.type", "TOOL_TIMEOUT");
        tracked.span.setAttribute("nexus.tool.timeout_ms", event.timeoutMs);
        if (event.latencyMs !== undefined) {
          tracked.span.setAttribute("nexus.latency_ms", event.latencyMs);
        }
        tracked.span.setStatus?.({ code: "ERROR", message: "TOOL_TIMEOUT" });
        return;
      }
      case "tool.retried": {
        const key = this.callKey(event.runId, event.callId);
        const tracked = this.toolCalls.get(key);
        if (!tracked) return;
        tracked.span.setAttribute("nexus.tool.retry_count", event.attempt);
        if (event.latencyMs !== undefined) {
          tracked.span.setAttribute("nexus.latency_ms", event.latencyMs);
        }
        return;
      }
      case "tool.truncated": {
        const key = this.callKey(event.runId, event.callId);
        const tracked = this.toolCalls.get(key);
        if (!tracked) return;
        tracked.span.setAttribute("nexus.tool.truncated", true);
        return;
      }
      case "approval.requested": {
        const request = event.request;
        const key = this.callKey(event.runId, request.requestId ?? request.opId);
        const existing = this.approvals.get(key);
        if (existing) this.endTracked(existing);
        const child = this.startChild("approval", event.runId, {
          "nexus.operation.name": "approval",
          "nexus.approval.request_id": request.requestId ?? request.opId,
          "nexus.approval.call_id": request.callId,
          "gen_ai.tool.name": request.toolName,
          "nexus.approval.tool_source": request.source ?? "custom",
          "nexus.approval.risk": request.risk ?? "write",
          "nexus.turn": event.turn,
        });
        this.approvals.set(key, child.tracked);
        return;
      }
      case "approval.decided": {
        const key = this.callKey(event.runId, event.requestId);
        let tracked = this.approvals.get(key);
        this.approvals.delete(key);
        if (!tracked) {
          const child = this.startChild("approval", event.runId, {
            "nexus.operation.name": "approval",
            "nexus.approval.request_id": event.requestId,
          });
          tracked = child.tracked;
        }
        tracked.span.setAttribute("nexus.approval.decision", event.approved ? "approved" : "rejected");
        tracked.span.setAttribute("nexus.approval.authority", event.autoReviewed ? "policy" : "user");
        if (event.scope) tracked.span.setAttribute("nexus.approval.scope", event.scope);
        if (event.autoReviewed !== undefined) {
          tracked.span.setAttribute("nexus.approval.auto_reviewed", event.autoReviewed);
        }
        tracked.span.setStatus?.({ code: "OK" });
        this.endTracked(tracked);
        return;
      }
      case "approval.expired": {
        const key = this.callKey(event.runId, event.requestId);
        const tracked = this.approvals.get(key);
        this.approvals.delete(key);
        if (!tracked) return;
        tracked.span.setAttribute("nexus.approval.decision", "timeout");
        tracked.span.setAttribute("error.type", "APPROVAL_EXPIRED");
        tracked.span.setStatus?.({ code: "ERROR", message: "APPROVAL_EXPIRED" });
        this.endTracked(tracked);
        return;
      }
      case "context.retrieval": {
        this.startImmediateChild(event.runId, "retrieval", {
          "gen_ai.operation.name": "retrieval",
          "nexus.retrieval.enrichment_id": event.enrichmentId,
          "nexus.retrieval.message_id": event.messageId,
          "nexus.retrieval.memory_count": event.memoryCount,
          "nexus.retrieval.knowledge_count": event.knowledgeCount,
          "nexus.retrieval.estimated_tokens": event.estimatedTokens,
          "nexus.turn": event.turn,
        });
        return;
      }
      case "context.retrieval_failed": {
        const child = this.startChild("retrieval", event.runId, {
          "gen_ai.operation.name": "retrieval",
          "nexus.retrieval.message_id": event.messageId,
          "nexus.retrieval.required": event.required,
          "error.type": "RETRIEVAL_FAILED",
        });
        child.tracked.span.setAttribute("nexus.retrieval.reason", safeText(event.reason, 200));
        child.tracked.span.setStatus?.({ code: "ERROR", message: "RETRIEVAL_FAILED" });
        this.endTracked(child.tracked);
        return;
      }
      case "context.managed_memory_retrieved": {
        this.startImmediateChild(event.runId, "memory.retrieval", {
          "nexus.memory.retrieval_id": event.retrievalId,
          "nexus.memory.reference_count": event.referenceCount,
          "nexus.memory.truncated": event.truncated === true,
          "nexus.memory.required": event.required,
          "nexus.turn": event.turn,
        });
        return;
      }
      case "context.managed_memory_resolved": {
        this.startImmediateChild(event.runId, "memory.resolve", {
          "nexus.memory.retrieval_id": event.retrievalId,
          "nexus.memory.resolved_count": event.resolvedCount,
          "nexus.memory.dropped_count": event.droppedCount,
          "nexus.memory.estimated_tokens": event.estimatedTokens,
          "nexus.memory.required": event.required,
          "nexus.turn": event.turn,
        });
        return;
      }
      case "context.managed_memory_failed": {
        const child = this.startChild(`memory.${event.phase}`, event.runId, {
          "nexus.memory.message_id": event.messageId,
          "nexus.memory.required": event.required,
          "error.type": "MEMORY_UNAVAILABLE",
          "nexus.turn": event.turn,
        });
        child.tracked.span.setAttribute("nexus.memory.reason", safeText(event.reason, 200));
        child.tracked.span.setStatus?.({ code: "ERROR", message: "MEMORY_UNAVAILABLE" });
        this.endTracked(child.tracked);
        return;
      }
      case "memory.written": {
        this.startImmediateChild(event.runId, "memory.write", {
          "nexus.memory.scope": event.scope,
          "nexus.memory.id": event.id,
          ...(event.key ? { "nexus.memory.key": safeText(event.key, 120) } : {}),
          "nexus.turn": event.turn,
        });
        return;
      }
      case "run.completed":
      case "run.failed":
      case "run.cancelled": {
        const run = this.runs.get(event.runId);
        if (!run) return;
        const { span } = run.tracked;
        const status =
          event.type === "run.completed"
            ? "Completed"
            : event.type === "run.failed"
              ? "Failed"
              : "Cancelled";
        span.setAttribute("run.status", status);
        if (event.type === "run.completed") {
          span.setAttribute("gen_ai.usage.input_tokens", event.counters.inputTokens);
          span.setAttribute("gen_ai.usage.output_tokens", event.counters.outputTokens);
          span.setAttribute("nexus.cost.usd", event.counters.costUsd);
          span.setAttribute("nexus.finish_reason", event.finishReason);
          if (this.capturesContent) {
            span.setAttribute("nexus.run.output", safeText(event.output, 4_000));
          }
          span.setStatus?.({ code: "OK" });
        } else if (event.type === "run.failed") {
          span.setAttribute("error.type", event.code);
          span.setStatus?.({ code: "ERROR", message: safeText(event.message, 200) });
        } else {
          span.setAttribute("error.type", "RUN_CANCELLED");
          span.setStatus?.({ code: "ERROR", message: safeText(event.reason, 200) });
        }
        if (event.runId !== this.rootRunId) {
          this.endTracked(run.tracked);
        }
        return;
      }
      default:
        return;
    }
  }
}
