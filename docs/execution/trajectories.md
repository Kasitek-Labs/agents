# Run events, observability and ATIF v2 trajectories

> Status: current.

The Agent Server records every runtime `RunEvent` in `run_events` and exposes
three complementary views: the raw run event list, OpenTelemetry spans through
the configured tracer, and an ATIF v2 trajectory projection for evaluation and
debugging.

## Model call and tool events

The runtime emits first-class per-model-call events at the provider request
boundary:

- `model.started` — `callId`, `provider`, `requestedModel`, `attempt`, `timestampMs`
- `model.completed` — `servedModel`, `latencyMs`, `finishReason`, token usage
  (`inputTokens`, `outputTokens`, `cachedTokens`, `reasoningTokens`), `costUsd`,
  `costSource` (`provider`, `estimated` or `unavailable`), `retryCount`
- `model.failed` — `retryable`, `errorCode`, `latencyMs`, `attempt`

Provider wrappers that perform their own retries report each real upstream
attempt through the runtime observer, so call counts match real provider
requests rather than conversation turns. Missing provider usage is reported as
`null` instead of being inferred.

Tool events (`tool.requested`, `tool.completed`, `tool.denied`, `tool.timed_out`,
`tool.retried`) carry `toolSource` (`builtin`, `mcp` or `subagent`), `latencyMs`
when measured, and `mcpServerName` / `mcpToolName` for MCP tools. The console
timeline continues to hide raw tool outputs (`toolOutputOmitted: true`); the
trajectory projection below preserves tool inputs and outputs for authorized
consumers after secret redaction.

## ATIF v2 trajectory endpoint

`GET /v1/runs/:id/trajectory` returns ATIF v2.0 NDJSON:

| `format` | Document |
| --- | --- |
| `atif-v2` (default) | Consolidated `.atif.jsonl` (`document_type: "trajectories"`) with session, trajectory and step records |
| `atif-v2-events` | Append-only `.atif-e.jsonl` (`document_type: "events"`) preserving each projected event |

The endpoint uses the same `runs:read` authorization and project/environment
scope checks as other run read endpoints, including paired Cloud permissions.
It returns `application/x-ndjson`, sets `x-atif-schema-version: ATIF-v2.0` and
`cache-control: no-store`, and records a `run.trajectory.export` audit entry.
Unknown formats return `400 INVALID_TRAJECTORY_FORMAT`; runs outside the scope
return `404`.

The projection maps run events into ATIF steps and actions, including parallel
tool calls, model retries and usage/cost provenance, tool outputs, MCP
canonical provenance, approval decisions, retrieval and memory metadata, and
delegated sub-agent trajectories linked by `parent_trajectory_id`,
`parent_action_id` and `canonical.subagent`. Every persisted run event also
has a lossless `com.kasitek.nexus.run-event` ATIF extension record containing
its redacted payload, so event types without a native ATIF equivalent
(session events, lifecycle transitions, catalog/search/load events,
`message.started`, and Agent Server events such as `provider.*` or
`access.denied`) are preserved verbatim in both formats. It is not the console
timeline and does not expose raw secrets: arguments, outputs, messages, tool
results, error messages and provider metadata are recursively redacted by key
and credential patterns before serialization.

TypeScript clients can fetch both formats through
`AgentServerClient.getRunTrajectory(runId, { format, projectId, environmentId })`.
Streaming run events remains available through `streamRunEvents(runId)`.

## OpenTelemetry GenAI spans

When an OTLP or console tracer is configured, run execution emits spans using
OpenTelemetry GenAI semantic-convention names and attributes:

- `invoke_agent` — root run span and delegated child-run spans, carrying agent,
  version, session and model attributes
- `chat` — per provider request under the owning `invoke_agent` span, with
  request/response model, finish reasons, token usage, cost provenance and
  retry count
- `execute_tool` — per tool/MCP call, with tool name, call ID, source, MCP
  server/tool names and latency
- `retrieval`, `memory.retrieval`, `memory.resolve`, `memory.write` and
  `approval` — child spans with safe metadata and status

Incoming W3C `traceparent` headers are preserved through run creation so the
HTTP request span is the parent of `invoke_agent`; delegated child runs share
the trace. Configure export with `OTEL_TRACES=otlp` /
`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`,
`OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` and `OTEL_SERVICE_NAME`.
Prompt, tool argument/output and run-output content is not attached by default.
Set `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true` to opt into
redacted content capture.
