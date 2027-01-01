# Agent Server documentation

> Current architecture, operating and verification documentation for the implemented Agent Server.

Start with system context and component architecture, then the execution flow and lifecycle. The diagrams are supporting views; these pages document responsibilities, invariants, trade-offs and validation.


## Architecture

- [System context](architecture/context.md)
- [Component architecture](architecture/components.md)
- [Deployment topology](architecture/containers.md)
- [Concepts and public contracts](architecture/concepts.md)
- [Data ownership](architecture/data-ownership.md)
- [Security and trust boundaries](architecture/security.md)
- [Persistent agent chat](architecture/persistent-chat.md)
- [Customer conversations (operator observability)](conversations.md)
- [Agent answer style and tool-detail disclosure](architecture/communication-rule.md)
- [Persistent chat rollout and rollback](operations/persistent-chat-rollout.md)

## Execution

- [Create and deploy an agent](execution/create-deploy.md)
- [End-to-end execution](execution/execution-flow.md)
- [Run lifecycle](execution/lifecycle.md)
- [Run events, observability and ATIF v2 trajectories](execution/trajectories.md)

## Integration

- [Model provider connections and agent bindings](providers.md)
- [Nexus Default managed inference opt-in](operations/managed-inference.md)
- [Managed web search opt-in](operations/managed-web-search.md)
- [Secure Nexus server pairing](operations/secure-pairing.md)
- [MCP OAuth apps](operations/mcp-oauth-apps.md)
- [MCP catalogue integration for Nexus](integration/mcp-catalogue-nexus.md)
- [Tools and HTTP connections API contract](integration/tools-api-contract.md)
- [Application integration](integration/application-integration.md)
- [Portable integration packages](integration/integration-packages.md)
- [Protocol adapters](protocol-adapters.md)
- [Example integration: KasiTek Platform](integration/kasitek.md)

## Verification

- [Verification](verification/test-strategy.md)
- [API contract helpers and legacy exceptions](../docs/api-contracts.md)
- [Headless management parity matrix](verification/headless-parity.md)
- [UI and SDK parity matrix](verification/ui-parity.md)
- [Clean-install reference scenario](verification/clean-install.md)
- [Persistent chat verification](verification/persistent-chat.md)
- [UI and package retirement](verification/ui-retirement.md)
- [Releasing and dry-run procedure](operations/releasing.md)

## Decisions

- [Architecture decisions](decisions/README.md)

## Contributing

- [Contributor guide to the architecture](contributing/documentation.md)

## Diagram sources

SVG and Mermaid source pairs live in `diagrams/`. Markdown is the editable documentation source.
