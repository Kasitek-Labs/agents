# Concepts and public contracts

> Status: current · validated against the implementation and tests in this repository.

| Concept | Meaning |
|---|---|
| Agent | Editable logical definition |
| Version | Immutable published execution configuration |
| Deployment | Addressable binding to an agent version |
| Conversation | Application-owned message history |
| Run | One submitted invocation with public identity |
| Execution | Engine-owned workload linked to a run |
| Grant | Scoped authority for a capability |
| Provider | Configured model, tool, memory or knowledge integration |

Expose stable resource IDs, explicit tenant scope, request idempotency, typed errors and versioned API contracts. REST endpoints and SDK methods are defined by the committed OpenAPI schema (`docs/openapi.json`), the generated SDK operations and their contract tests. Never expose engine storage or internal IDs as required client dependencies.

[Documentation index](../README.md)
