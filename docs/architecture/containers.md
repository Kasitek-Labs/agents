# Deployment topology

> Status: current · validated against the implementation and tests in this repository.

The self-hosted Docker Compose stack (`deploy/compose.yaml`) includes PostgreSQL with pgvector, the API, queue workers, a knowledge worker and an optional `engine` profile for the independent Rust Execution Engine. Redis is not required: multi-replica API servers use shared PostgreSQL for state, rate limits (`RATE_LIMIT_STORE=postgres`) and DB-polled SSE streams (`Last-Event-ID` cursor), as described in [ADR 0009](../decisions/0009-multi-replica-sse.md). Embedding, object and secret providers are configurable. Engine storage is separately owned even when a shared database host is used with distinct credentials, schemas or databases.

API replicas and worker processes scale horizontally against the shared database; queue, engine dispatcher/reconciler/projector and knowledge workers run as separate processes. Stateless API handlers do not require sticky sessions. Workers load pinned configurations through scoped access. Health (`/health`), readiness (`/ready`), migrations (`pnpm migrate`), graceful shutdown and backup/restore procedures (`scripts/backup-restore-check.sh`, [operations/runbook](../operations/runbook.md)) are implemented.

Docker Compose is the supported self-hosting target. Kubernetes manifests and managed external service providers are not shipped in this repository; the Compose topology and its environment variables are the reference deployment.

## Diagram

![Deployment topology](../diagrams/03-deployment.svg)

[Editable Mermaid source](../diagrams/03-deployment.mmd) · [Documentation index](../README.md)
