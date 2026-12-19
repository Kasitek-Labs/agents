# End-to-end execution

> Status: current · validated against the implementation and tests in this repository.

Example: A client application submits “Do you have platters for eight people?” with a request key. The API authorizes and pins the deployment version. It commits the application run and a submission record in the transactional outbox, returns a run ID, then submits idempotent work to the engine (or executes it in the API process in `inline` mode).

A worker receives the workload, obtains scoped definition and history, and runs the agent library. The runtime retrieves relevant context, calls the model, authorizes tools and produces an outcome. The engine commits durable progress; the application persists its result projection and delivers status and events to the client application.

Crash reconciliation covers the windows between application commit and engine submission, and between engine completion and application projection: the engine dispatcher submits outbox rows idempotently, the reconciler repairs terminal status from engine state, and the event projector copies engine events into `engine_run_events`. Streaming text is provisional until the final result is committed; multi-replica deployments deliver committed events through DB-polled SSE with a `Last-Event-ID` cursor ([ADR 0009](../decisions/0009-multi-replica-sse.md)). The server and engine may use separate databases, so code must not assume a shared transaction.

## Diagram

![End-to-end execution](../diagrams/05-run-sequence.svg)

[Editable Mermaid source](../diagrams/05-run-sequence.mmd) · [Documentation index](../README.md)
