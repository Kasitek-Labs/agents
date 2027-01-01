# Managed Nexus entitlements

Status: current as of 2027-01-01.

The Agent Server can enforce Nexus Cloud product entitlements when it is paired
to a Cloud workspace and the operator explicitly sets `KASITEK_ENTITLEMENTS_URL`.
Without that setting the server remains in standalone/BYOK mode: no entitlement
fetch, no Cloud dependency and no change to existing model, search or tool
configuration. The URL is the paired Cloud origin; HTTP is allowed only for
loopback development addresses.

## Snapshot fetch

On each managed check the server signs a short-lived `NexusServer` assertion
with its persistent pairing identity and calls Cloud
`POST /v1/entitlements/snapshot`. The assertion is bound to the active local
pairing (`pairingId`, `serverId`, Cloud issuer and workspace) and product
`nexus`. Cloud verifies the active host pairing and its pinned server public
key, resolves the workspace's canonical Billing payer, and returns the signed
Billing snapshot plus its signed token:

```json
{
  "configured": true,
  "managed": true,
  "workspaceId": "…",
  "snapshot": { "version": 1, "product": "agents", "access": "active", "…": "…" },
  "token": "<billing signed snapshot token>"
}
```

`configured: false` keeps enforcement dormant. Missing pairing, unavailable
Cloud, invalid snapshots and unresolved keys fail closed with `503`/`403`
rather than falling back to unbounded managed operation.

Access states follow the approved policy:

- `active`, `trialing` and `grace` permit included paid features.
- `read_only` and `none` deny managed product work.
- Limits stay enforced during `grace`; wallet funds, spend caps, seats and
  resource limits are never bypassed by grace.

## Enforced boundaries

All checks use the existing Billing snapshot limits/features; there is no
parallel counter or accounting store in the Agent Server.

| Capability | Enforcement |
| --- | --- |
| `agents.feature.manage` | Agent and channel writes, direct session/message/retry/continue/steer/ask/resume routes, draft test runs, public widget config/session/message routes, workflow run creation/tick and worker steps, channel inbound/outbound delivery, and the central `LocalRunExecutor` gate for inline, queue and engine execution. Denials return `403` with `BILLING_REQUIRED`, `BILLING_READ_ONLY` or `BILLING_PLAN_REQUIRED`. |
| `limit.agent_count` | `POST /v1/agents`, `POST /v1/workspace/agents` and new agents created by `POST /v1/integration-packages/install`. Each insert takes a PostgreSQL transaction advisory lock for the tenant, counts existing agents and compares with the snapshot under the same transaction. A full plan rejects with `403 BILLING_LIMIT_REACHED`; raising the plan restores creation. |
| `limit.agent_channels` | Website/messaging channel creation, WhatsApp embedded signup and Meta OAuth asset selection. Provider side effects are preflighted when already full, and the insert rechecks under a PostgreSQL transaction advisory lock against the tenant channel count. |
| `agents.feature.branding` | Creating or updating a website channel with `appearance.showBranding=false` requires the feature. Public widget config projects `showBranding=true` while the feature is absent (for example after downgrade) and restores the stored setting after upgrade. |
| Execution boundaries | Direct requests and widgets reject before creating a run. Queued/engine runs and connected-channel jobs fail or cancel before any model or provider call: executor failures record `run.failed`/`access.denied` with the entitlement code and release channel spend reservations; inbound channel events are skipped with the denial code; outbound deliveries are cancelled without calling the provider; workflow runs fail before executing steps. |
| Shared seats | Hosted delegated workspace access token issuance (Cloud side) admits the workspace member through Billing `POST /internal/seats/admit`. Core-linked organizations remain covered by Core/Growth seat admission; standalone/self-hosted deployments remain independent. |

The server does not retry entitlement denials as transient provider failures.

## Catalog gaps

The current Agent Server has no implementation for these catalog capabilities,
so they are not invented or silently mapped to unrelated behavior:

- `agents.feature.handoff` (human shared-inbox handoff): only agent-to-agent
  handoff configuration and conversation `paused_handoff` status exist; there
  is no human handoff tool, inbox route or staff handoff operation.
- `agents.feature.assignment` and `agents.feature.analytics`: no inbox
  assignment or inbox analytics routes exist.
- `limit.crawl_pages`: no website crawler or crawl admission route exists.
- Managed web search (`agents.feature.web_search` / `limit.web_search_monthly`)
  remains owned by the existing Cloud search and settlement paths.

## Local setup

1. Pair the Agent Server to the Cloud workspace and confirm the pairing is
   active.
2. Set `KASITEK_ENTITLEMENTS_URL` to the paired Cloud origin (for local
   development, for example `http://127.0.0.1:4160`).
3. Start the API and workers. All processes that execute runs or deliver
   channel/workflow work must receive the same setting.
4. Verify with a direct API request: denial after setting the workspace to a
   read-only/none access state (or lowering a limit), then recovery after
   upgrading/restoring the plan.

The focused test suite is:

```sh
DATABASE_URL=postgres://postgres@127.0.0.1:55432/<fresh_db> \
  pnpm exec vitest run test/managed-entitlements.test.ts
```
