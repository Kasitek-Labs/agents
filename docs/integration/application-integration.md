# Application integration

> Status: current · validated against the implementation and tests in this repository.

Host and client applications integrate with Agent Server strictly through its versioned public API, client SDK and extension points. The consuming application manages its own users, billing, domain workflows and domain-specific tools; Agent Server manages generic agent definitions, versions, sessions, capability references and durable runs. The optional management UI is just another API consumer, not a required runtime dependency.

## Public contract & extension points
- **Management & Run APIs**: Versioned REST API and TypeScript SDK for agents, immutable versions, deployments, sessions, runs and approvals.
- **Event delivery**: SSE for live provisional token streams and run events; signed webhooks for asynchronous delivery.
- **Custom tool provider contract**: Scoped HTTP/MCP tool endpoints exposed by the host application for domain operations (e.g. inventory, bookings, CRM or internal workflows).
- **Client & protocol adapters**: Headless browser client (`@kasitek/agents-client/browser`) plus the documented AG-UI reference client and allowlisted A2UI-style declarative subset (`@kasitek/agents-client/ag-ui`; see [protocol adapters](../protocol-adapters.md)).
- **Portable integration packages**: Declarative export/import of manifests, workflow, UI contracts and agent templates without code, tenant data, credentials or inherited grants (see [integration packages](integration-packages.md)).
- **Identity & tenancy**: Service principal authentication or delegated verified user identity mapped to explicit tenant scope and grants; no direct database access by consuming applications.

For the second-application proof, see [`examples/procurement`](../../examples/procurement/README.md) and `test/plan8-procurement.test.ts`. Field Manager remains the first reference host; procurement reuses the same public SDK and persisted interaction contracts with independent application identity, schemas, catalog and backend data.

Use a mock host-application client in integration tests. Pin a compatible server version and run consumer contract tests before releases. A minimal self-hosted reference deployment works standalone without any external platform.

For a concrete worked example of how a commercial platform consumes this contract, see [Example integration: KasiTek Platform](kasitek.md).

## Diagram

![Application integration contract](../diagrams/09-integration.svg)

[Editable Mermaid source](../diagrams/09-integration.mmd) · [Documentation index](../README.md)
