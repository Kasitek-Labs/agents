# Component architecture

> Status: current · validated against the implementation and tests in this repository.

| Module | Responsibility |
|---|---|
| Identity and policy | Authenticate callers, resolve tenant and enforce grants |
| Registry | Agent definitions, drafts and immutable versions |
| Capability management | Configure tools, knowledge and secret references |
| Conversations | Own application sessions and message history |
| Run management | Accept, cancel, query and approve runs |
| Event delivery | Expose SSE, webhooks and resumable status where supported |
| Observability | Correlated logs, traces, metrics and audit records |
| Worker integration | Deliver scoped configuration and receive results |

Start as a modular application, not a fleet of microservices. Separate the worker process for execution and scaling. The API and workers share explicit contracts; database access remains under application ownership.

## Diagram

![Component architecture](../diagrams/02-components.svg)

[Editable Mermaid source](../diagrams/02-components.mmd) · [Documentation index](../README.md)

## Web search

`packages/core/src/web-search` owns the provider-neutral search and fetch
surface. It has three adapters (Tavily, Brave, Exa), a provider registry,
tenant settings/credentials, search/fetch caches, usage quotas, SSRF-safe page
fetching, and the `web_search` / `web_fetch` built-in tools.

The workspace has a default provider. Each agent can override it with
`webSearchProvider`. Each provider has its own encrypted credential, so tenants
can save all three and switch without re-entry. Search
results are normalized before they reach the model; page content is wrapped as
untrusted reference material.

## Workflows, evaluations, inboxes and outbound webhooks

- `packages/core/src/workflows` owns the declarative workflow contract, immutable
  revisions, fixture simulator, durable run ledger with waits/outbox, action
  approvals/consent, versioned triggers and tool-effect rechecks. Runs pin a
  published revision and fail closed when the execution mode lacks durable
  waits (`WORKFLOW_DURABILITY_REQUIRED`).
- `packages/core/src/evaluations` owns the scoped catalog, preview/compiler,
  bounded run/trial worker, progress events, comparisons and baselines. Mock
  runs execute the deterministic adapter without creating deployments.
- `packages/core/src/run-timeline.ts` joins session trees, run events,
  workflow waits/approvals, tool effects and provider receipts into a redacted
  timeline with request-ID lookup, controlled reconciliation permissions and a
  resumable stream. Hidden tool outputs and hidden transcript rows are omitted
  from timelines and exports.
- `packages/core/src/webhooks.ts` registers scoped signed endpoints with event
  filters, an HMAC signing key rotation window, bounded retry budgets and an
  outbox delivery ledger. Replay resends a stored event only and never invokes
  the underlying business tool.
- The console exposes Workflows (author/simulate/triggers/inspector), Inboxes
  (inputs vs approvals), Developers (webhooks/deliveries/replay) and
  Evaluations views using the same public API through the cookie-session BFF.
