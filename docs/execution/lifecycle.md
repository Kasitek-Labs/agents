# Run lifecycle

> Status: current · validated against the implementation and tests in this repository.

Public run states include accepted, queued, running, waiting, retrying and terminal completed, failed or cancelled. These are projections of durable engine state, not an independent scheduler. Application acceptance and engine acceptance may occur at different times; distinguish them clearly.

Cancellation is requested until confirmed by the engine. Reconciliation repairs stale projections and replays committed events using stable IDs where supported. Repeated submissions with the same scoped request key must resolve to the original run or a documented conflict.

Duplicate submission, interrupted dispatch, late events, cancellation races and engine restart are covered by the worker, engine dispatcher/reconciler/projector and API tests (`test/worker.test.ts`, `test/engine-dispatcher.test.ts`, `test/engine-contract.test.ts`, `test/engine-api-e2e.test.ts`, `test/server.test.ts`). Public state mapping and event ordering are implemented in the API and SDK.

## Diagram

![Run lifecycle](../diagrams/08-lifecycle.svg)

[Editable Mermaid source](../diagrams/08-lifecycle.mmd) · [Documentation index](../README.md)
