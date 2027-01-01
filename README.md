# Nexus

A self-hostable, fair-code platform for deploying, managing, and operating AI agents.

Nexus provides the headless control plane and operational layer around agent execution — including versioning, deployments, sessions, approvals, knowledge retrieval, and MCP connectors — through a versioned HTTP API, SSE streams and TypeScript SDK. It is built with TypeScript and PostgreSQL, powered by the open-source [KasiTek Runtime](https://github.com/Kasitek-Labs/runtime), and scales from a single process to durable workers backed by the [KasiTek Execution](https://github.com/Kasitek-Labs/execution).

## Offerings

- **Community (Free, Self-Hosted):** Full self-hostable headless server and SDK under the [Sustainable Use License v1.0 (`SUL-1.0`)](LICENSE) for internal business, personal, and non-commercial use.
- **Enterprise:** Self-hosted deployment with enterprise governance, support, and commercial licensing — contact [contact@kasitek.co.za](mailto:contact@kasitek.co.za).
- **Cloud:** Fully managed Nexus at [kasitek.co.za](https://kasitek.co.za).

## Features

- **Agent versioning & deployments:** Author drafts, publish immutable versions, and pin deployments cleanly.
- **Sessions & streaming:** Manage root and child session trees, transcripts, steering, resume, and live SSE event streams.
- **Tools & MCP:** Register PostgreSQL-backed tools, bind them per agent, and connect external MCP servers.
- **Knowledge & web search:** Ingest documents (PDF, DOCX, PPTX, Markdown, HTML, CSV, JSON) for hybrid retrieval with citations, plus Tavily, Brave, and Exa web search and optional KasiTek managed search grants.
- **Human in the loop:** Configure approval policies, inspect pending requests, and record approve or deny decisions.
- **Flexible execution modes:** Run agents `inline` in the API process, through a PostgreSQL `queue` worker, or via `engine` mode for step-level crash recovery.
- **Multi-tenant operations:** Tenant isolation, scoped API keys, quotas, rate limits, Prometheus metrics, and audit logs.
- **Headless server:** No bundled browser management UI. The server ships the `/v1` API, SSE streams, OAuth protocol endpoints and TypeScript SDK; use the hosted Nexus frontend to connect existing local or remote servers with a single-use pairing code (`pnpm pairing create`, see [Secure server pairing](docs/operations/secure-pairing.md)), or operate it directly through the API/SDK. Old `/ui` management URLs return JSON 404.

## Self-hosting (Community — Docker Compose)

The fastest way to run Nexus is the published Docker Compose stack in [`deploy/`](deploy/):

```bash
git clone https://github.com/Kasitek-Labs/agents.git
cd agents/deploy
cp .env.example .env
# Edit secrets and provider keys in .env
docker compose up -d
```

Verify the server is running at `http://localhost:3100/health`. The bundled management UI has been retired: connect this server to hosted Nexus (set `CORS_ALLOWED_ORIGINS` to the hosted frontend origin for browser-direct access), or operate it with the API and SDK using `SERVER_API_KEY`.

To run with durable execution via KasiTek Execution Engine, enable the `engine` profile:

```bash
EXECUTION_MODE=engine docker compose --profile engine up -d
```

## Local development

Requires Node.js 24+, pnpm 10+, and PostgreSQL 16+ (with `pgvector`).

```bash
pnpm install
cp .env.example .env
pnpm build
pnpm dev:api
```

For queue mode, run `EXECUTION_MODE=queue pnpm dev:worker` alongside `dev:api`. For engine mode, run `pnpm dev:engine-supervisor`. To build and test from local source with Docker Compose, run `docker compose up --build` from the repository root.

## API & TypeScript SDK

All `/v1` routes authenticate with `Authorization: Bearer <api-key>` and cover agents, sessions, runs, tools, knowledge, and approvals. See the [OpenAPI schema](docs/openapi.json) for the full contract.

The official TypeScript client (`@kasitek/agents-client`, in [`sdk/typescript`](sdk/typescript)) is licensed under **Apache-2.0** so you can integrate Nexus into any commercial or open-source application.

## Ecosystem

| Project | Purpose | License |
|---|---|---|
| [KasiTek Runtime](https://github.com/Kasitek-Labs/runtime) | Lightweight, zero-dependency runtime for building and executing AI agents. | Apache-2.0 |
| [KasiTek Execution](https://github.com/Kasitek-Labs/execution) | Durable execution, scheduling, and workload management. | Apache-2.0 |
| [Spectra](https://github.com/Kasitek-Labs/evals) | Evaluation platform for testing agent behaviour, reliability, and performance. | Apache-2.0 |
| **Nexus** *(this repo)* | Self-hostable platform for deploying, managing, and operating AI agents. | SUL-1.0 *(SDK: Apache-2.0)* |

## Product Telemetry & Privacy

Nexus Agent Server includes optional, privacy-first anonymous product telemetry for release adoption, coarse feature/provider usage, token/cost totals, and scrubbed error diagnostics. No ingestion endpoint is configured by default, so zero outbound requests are sent unless `KASITEK_TELEMETRY_ENDPOINT` is explicitly set.

- Disable immediately with `KASITEK_TELEMETRY=0` or `DO_NOT_TRACK=1` (CI is disabled by default).
- Audit sanitized payloads locally without sending via `KASITEK_TELEMETRY_DEBUG=1`.
- Inspect effective status at `GET /v1/telemetry` (returns only safe status flags and opt-out instructions).
- Execution observability (ATIF trajectories and OpenTelemetry traces) is completely separate.
- Full schema and opt-out precedence: [docs/product-telemetry.md](docs/product-telemetry.md).

## Documentation

- [Documentation](docs/README.md) — architecture, approvals, knowledge and RAG, the operations runbook, and the [UI retirement guide](docs/verification/ui-retirement.md).
- [Changelog](CHANGELOG.md)
- [Security policy](SECURITY.md)

## Licensing

Nexus is fair-code / source-available under the [Sustainable Use License v1.0 (`SUL-1.0`)](LICENSE). You can use and modify it for free for internal business purposes, personal use, or non-commercial projects. Commercial redistribution, white-labeling, or offering Nexus as a hosted service requires a commercial license — contact [contact@kasitek.co.za](mailto:contact@kasitek.co.za).

The TypeScript client SDK in [`sdk/typescript`](sdk/typescript) is licensed separately under [Apache-2.0](sdk/typescript/LICENSE).

## Contributing

Contributions are welcome. See the [contributing guide](CONTRIBUTING.md) to get started.
