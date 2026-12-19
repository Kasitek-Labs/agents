# Database migrations

Migrations live in `packages/db/migrations`, are applied in filename order, and
are recorded in `schema_migrations` with a SHA-256 checksum.

- The runner takes a Postgres advisory lock and applies all migrations in one
  transaction.
- An applied migration is never re-run.
- A checksum mismatch fails the run instead of silently accepting edited SQL.
- A failed migration rolls back the entire run.
- Seed data is separate (`pnpm seed`), not part of migrations.
- Rollback is restore-based. For breaking changes use expand/contract: add the
  new shape, deploy code that reads/writes both, backfill, then remove the old
  shape in a later migration.

Commands:

```bash
DATABASE_URL=... pnpm migrate
DATABASE_URL=... pnpm seed
```

## Model provider connections (`0067_provider_connections`)

Migration `0067` is additive. It creates `provider_connections` and
`provider_default_bindings`, then backfills each existing `provider_credentials`
row once with a deterministic ID (`pc_legacy_<hash>`), preserving provider,
endpoint, encrypted credential and model. A default binding is created only when
the legacy model is non-empty; no model is invented. Legacy `openai` rows using a
non-OpenAI endpoint are flagged `review_reason = 'ambiguous_custom_mapping'`.
The SQL is idempotent and verified for reruns, fresh installs and upgrades.
Rollback is code-only or restore-based: deploy previous code (legacy
`provider_credentials` mirror stays in sync for legacy-managed connections),
retain all connection rows and never collapse multiple connections into one
legacy row. See [providers.md](providers.md).

## Agent workspace lifecycle (`0062_agent_workspace_lifecycle`)

Migration `0062` is additive and supports the pre-production Draft/Live agent
contract (`docs/execution/create-deploy.md`). Existing agents, projects,
drafts, deployments and pointers are preserved; existing `agents` rows default
to `lifecycle_mode = false` and keep the legacy bounded compatibility path.

Before cutover (and during upgrade rehearsal), run the read-only, secret-free
inventory:

```bash
DATABASE_URL=... pnpm lifecycle:inventory
```

It prints counts and affected IDs for default projects/environments, null or
partial scopes, agents with multiple active drafts, scoped or multiple
pointers, legacy deployments without pointers, paused Live agents and
conflicting bindings. Never guess Live from the newest version, merge agents by
name, discard drafts or broaden access while resolving mismatches; ambiguous
rows stay on the legacy path until an operator explicitly maps them. Release
rollback is code-only and restore-based; do not drop additive columns without
reconciling `environment_pointers`, `deployment_history` and `audit_log` for
releases made after cutover.
