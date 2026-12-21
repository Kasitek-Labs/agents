# Issue #151 verification — observability and ATIF v2 trajectories

> Verified on 2026-12-21 against the branch `feat/issue-151-observability`.

## Automated checks

Runtime (`Kasitek-Labs/runtime` worktree):

```bash
pnpm verify
```

- `check:boundaries`, `typecheck`, `build`, `test` (198 tests), `verify:examples`, `verify:create`, `pack:verify` passed.

Agents (`Kasitek-Labs/agents` worktree):

```bash
pnpm typecheck
pnpm build
pnpm check:memory-boundaries
pnpm lint
pnpm --dir sdk/typescript build && pnpm --dir sdk/typescript test
```

- New unit/integration tests:
  - `test/atif-v2.test.ts` — ATIF v2 steps, parallel actions, MCP provenance, approvals, sub-agent links, secret redaction, all run event types preserved in lossless extension records, failure/retry projection.
  - `test/genai-observability.test.ts` — `invoke_agent` / `chat` / `execute_tool` / retrieval / memory / approval spans, parent-child links, status and content capture.
  - `test/observability-api.test.ts` — live traceparent propagation, real resilient provider attempts matching persisted `model.*` events, run-level OTLP spans.
  - `test/run-trajectory-api.test.ts` — scoped `GET /v1/runs/:id/trajectory` (`atif-v2`, `atif-v2-events`), invalid format, tenant isolation, secret redaction.
  - `test/mcp.test.ts` — MCP tool event provenance (`mcpServerName`, `mcpToolName`, `toolSource`, `latencyMs`) and ATIF canonical MCP validation.
- Agents SDK: 24 tests passed.
- ATIF v2 output validated against the official JSON Schema 2020-12 (`atif-record.schema.json` + companion schemas) with Ajv.

## Live end-to-end check with Spectra

A real Agent Server process (built from this branch, PostgreSQL database, live OpenAI-compatible mock provider) was started on `127.0.0.1:4269`. A Spectra `AgentServerTargetAdapter` trial ran against it, calling `echo_tool` through a real model tool-call turn and final response. The run was then fetched through the new trajectory endpoint in both formats and validated against the official ATIF v2 schema.

Observed evidence:

```json
{
  "runId": "664d8b23-17ae-4509-ac21-42db27ed0e0a",
  "spectraTrial": {
    "status": "completed",
    "finalOutput": "E2E complete.",
    "toolCalls": [{ "name": "echo_tool", "status": "ok" }],
    "trajectorySteps": 4
  },
  "trajectoryEndpoint": {
    "format": "atif-v2",
    "schemaVersion": "ATIF-v2.0",
    "records": 44,
    "trajectory": {
      "id": "664d8b23-17ae-4509-ac21-42db27ed0e0a",
      "status": "completed",
      "agent": "Spectra Nexus E2E Agent",
      "stepCount": 3,
      "finalMetrics": {
        "total_steps": 3,
        "total_llm_calls": 2,
        "total_input_tokens": 95,
        "total_output_tokens": 18,
        "total_cache_read_tokens": 8,
        "total_reasoning_tokens": 2,
        "total_duration_ms": 164
      }
    },
    "echoToolAction": {
      "action_id": "1:call_e2e_1",
      "name": "echo_tool",
      "executor": "environment",
      "output": [{ "type": "data", "data": { "message": "hello from Spectra" } }],
      "metrics": { "duration_ms": 20 }
    },
    "steps": [
      { "step_id": 1, "source": "user", "actions": [] },
      { "step_id": 2, "source": "agent", "stop_reason": "tools", "actions": ["echo_tool"] },
      { "step_id": 3, "source": "agent", "stop_reason": "completed", "actions": [] }
    ]
  },
  "eventsEndpoint": {
    "format": "atif-v2-events",
    "records": 48,
    "rawEventRows": 38,
    "losslessExtensions": 38,
    "capturedEventTypes": [
      "context.usage",
      "message.completed",
      "message.started",
      "model.completed",
      "model.started",
      "provider.resolved",
      "provider.served",
      "run.completed",
      "run.started",
      "state.transition",
      "step.completed",
      "step.started",
      "tool.completed",
      "tool.requested",
      "tool_call.delta",
      "turn.completed",
      "turn.started"
    ]
  },
  "schemaValidation": { "consolidated": "valid", "events": "valid" }
}
```

The live run persisted 38 `run_events` rows and the ATIF v2 `atif-v2-events` document contained 38 lossless `com.kasitek.nexus.run-event` extension records, one for every persisted event row. Both endpoint responses were also captured at `/tmp/opencode/e2e-151/nexus-run.atif.jsonl` and `/tmp/opencode/e2e-151/nexus-run.atif-e.jsonl` during verification.
