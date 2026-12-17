# Protocol adapters — AG-UI reference client and A2UI-style declarative subset

> Status: current as of 2026-12-17 (Plan 8, AGT-56) · Versions: `ag-ui-reference/1.0`, `a2ui-declarative/1.0`, canonical state machine `interactions/1.0`

The second client is a non-React, non-native reference client in the browser-safe
SDK entry point `@kasitek/agents-client/ag-ui`. It consumes the same canonical
committed event stream, persisted interaction state machine and frontend tool
endpoints as the native console and browser client. It does not add a server
transport or permission path.

## Versioned compatibility matrix

`PROTOCOL_COMPATIBILITY_MATRIX` in `sdk/typescript/src/ag-ui.ts` is the
authoritative machine-readable table; this document mirrors it.

| Adapter | Version | Scope | Claim |
|---|---|---|---|
| Canonical interaction state machine | `interactions/1.0` | Server interactions + session SSE + frontend tool bridge | Existing AGT-27/28/29 contract |
| AG-UI reference adapter | `ag-ui-reference/1.0` | Event naming subset + custom envelopes | Supported subset only |
| A2UI-style declarative components | `a2ui-declarative/1.0` | Allowlisted declarative components + fallback | Supported subset only |

### Canonical event mappings

| Canonical event | AG-UI mapping | Fidelity | Notes |
|---|---|---|---|
| `run.started` | `RUN_STARTED` | exact | Carries run/thread/agent ids |
| `message.started` | `TEXT_MESSAGE_START` | exact | — |
| `text.delta` | `TEXT_MESSAGE_CONTENT` | exact | Lazily starts a message if needed |
| `run.completed` | `TEXT_MESSAGE_END` + `RUN_FINISHED` | mapped | Output/counters carried in `result` |
| `run.failed` | `RUN_ERROR` | mapped | Code/message preserved |
| `run.cancelled` | `RUN_FINISHED` | lossy | No AG-UI cancel event; `result.status=cancelled` and `lossy=true` |
| `run.waiting` / `run.paused` | `CUSTOM(kasitek.run.state)` | custom | AG-UI has no durable wait primitive |
| `tool.requested` | `TOOL_CALL_START`/`ARGS`/`END` | mapped | Server tool call |
| `tool.completed` | `TOOL_CALL_RESULT` | mapped | Canonical result content |
| `frontend.tool.invocation` | `TOOL_CALL_START`/`ARGS`/`END` | mapped | Marked `role=client_action`; ack/result stays on canonical endpoints |
| `frontend.tool.result` | `TOOL_CALL_RESULT` | custom | Always carries `authoritative=false` |
| `interaction.requested` | `CUSTOM(kasitek.interaction.requested)` | custom | AG-UI has no human wait/approval primitive; client syncs canonical interaction state |
| `interaction.responded` | `CUSTOM(kasitek.interaction.receipt)` | custom | Emits the committed server receipt |
| `interaction.cancelled` / `interaction.expired` | `CUSTOM(kasitek.interaction.state)` | custom | State is explicit |
| `approval.requested` | `CUSTOM(kasitek.approval.requested)` | custom | Approval stays distinct from input/selection |
| `access.denied` | `CUSTOM(kasitek.access.denied)` | custom | Permission denial stays visible |

Unknown canonical event types map to `CUSTOM(kasitek.unsupported_event)` with
`lossy=true`; they are never claimed as native AG-UI support.

### Allowlisted declarative component subset

Only these built-in component names at the listed versions are rendered by the
reference client:

- `selection` v1
- `technician-picker` v1
- `confirmation` v1
- `form` v1

Props must be plain JSON data; executable keys (`code`, `handler`, `script`,
`html`, `on*`, `__*` and similar) fail closed. Custom components, unknown names,
outdated versions and malformed props are still retained as pending server
state and receive an explicit fallback:

- selection interactions (or a `choice` field with options) → `selection` fallback
- approval interactions → `confirmation` fallback with `decision`
- input interactions → `form` fallback
- otherwise → `unsupported` fallback that preserves the pending task

The fallback never auto-submits and never converts an input/selection response
into an approval.

### Unsupported mappings and non-claims

The following are intentionally outside this trial and are **not claimed** as
supported:

- AG-UI shared mutable state snapshots and deltas
- AG-UI server-side tool call execution semantics (canonical tool receipts remain the source of truth)
- AG-UI bidirectional/streaming tool arguments beyond one complete JSON payload
- AG-UI native human-in-the-loop/approval primitive (represented as CUSTOM events plus canonical interactions)
- Arbitrary A2UI components, remote catalogs, executable expressions, actions or client code
- A2UI table/chart/custom renderers in this reference subset (generic safe fallback only)

## Canonical state and recovery

The reference client never keeps its own answer authority. Pending tasks are
recovered from `GET /v1/interactions/pending` on connect/reconnect, responses
are committed via `POST /v1/interactions/{id}/respond` with the current
revision, and receipts are compared with
`GET /v1/interactions/{id}`. Closing the stream and creating a new reference
client at the previous committed cursor recovers the same pending interaction
id/revision from server state.

Out-of-order replay sorts committed event ids, de-duplicates repeated ids and
replays through the same mapper. `test/fixtures/plan8/agui-out-of-order.json`
and `test/plan8-protocol-adapters.test.ts` verify that the shuffled replay
produces the same final receipt summary as commit order and that the final
interaction/frontend action receipts match server state.

## Permission invariants

- Adapter calls carry only the deployment-scoped browser token; there is no
  admin key or new server route in the reference client.
- A browser token for another user cannot list, read or answer the interaction
  (404 / empty pending list).
- `respond()` rejects `decision` on non-approval interactions locally, and the
  server independently rejects it with `400 SELECTION_CANNOT_APPROVE`.
- `choose()` only submits selection interactions; `approve()` only submits
  explicit approval decisions.
- Frontend action results go through `/ack` then `/result` and remain
  non-authoritative (`authoritative: false`), never a write receipt.

## Verification

Run:

```bash
DATABASE_URL=postgresql://... pnpm vitest run test/plan8-protocol-adapters.test.ts
```

The suite drives a real server session through the non-native reference client,
tests unknown-component fallback, reconnect on server state, raw and adapter
approval-conversion rejection, cross-user denial, out-of-order replay fixtures,
receipt comparison and the documented compatibility matrix.
