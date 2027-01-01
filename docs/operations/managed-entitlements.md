# Managed Nexus entitlements

Status: current as of 2027-01-01.

The Agent Server enforces Nexus Cloud product entitlements when it is paired to
a Cloud workspace and `KASITEK_ENTITLEMENTS_URL` is configured. A server with no
managed path configured remains in standalone/BYOK mode without that setting: no
entitlement fetch, no Cloud dependency and no change to existing BYOK model,
search or tool configuration. The URL is the paired Cloud origin; HTTP is allowed
only for loopback development addresses.

`KASITEK_ENTITLEMENTS_URL` is required whenever a managed path is configured:
`KASITEK_INFERENCE_URL`, `KASITEK_SEARCH_URL` or startup Nexus enrollment
(`NEXUS_ENROLL_TOKEN`/`NEXUS_ENROLL_ISSUER`). Startup fails instead of running a
managed server without the entitlement gate. Cloud enrollment setup output
includes `KASITEK_ENTITLEMENTS_URL=<Cloud issuer>` with the enrollment token so
provisioned hosts receive both settings.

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

Because the deployment explicitly enabled managed enforcement,
`configured: false` fails closed with `503 ENTITLEMENTS_NOT_CONFIGURED` rather
than falling back to ungated operation. Missing pairing, unavailable Cloud,
missing limits, invalid or mismatched snapshots and expired snapshots also fail
closed with `503`/`403`.

The Agent Server validates the response identity itself: `workspaceId` must match
the paired workspace carried in its assertion, the snapshot `product` must be
`agents`, `tenantId` must match that Cloud workspace, and `issuedAt`/`expiresAt`
must be valid with an unexpired freshness window. It does not verify the Billing
signature token on the returned snapshot. Cloud verifies the Billing snapshot
through the real Billing client before returning it, while the Agent Server
trusts the JSON returned over its authenticated request to the configured Cloud
origin (HTTPS, except loopback HTTP for local development). This is Cloud-service
trust backed by transport security and the Agent Server assertion, not
independent cryptographic verification of the Billing token on the Agent host.

Access states follow the approved policy:

- `active`, `trialing` and `grace` permit included paid features.
- `read_only` and `none` deny managed product work.
- Limits stay enforced during `grace`; wallet funds, spend caps, seats and
  resource limits are never bypassed by grace.

## Enforced boundaries

All checks use the existing Billing snapshot limits/features; there is no
parallel counter or accounting store in the Agent Server. An explicit `null`
limit means unlimited; a missing sold hard-limit key is an invalid snapshot and
fails closed instead of becoming unlimited.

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
so they are not invented or silently mapped to unrelated behavior. The commercial
catalog currently offers these entries as implemented/hard-limit entitlements;
that conflict needs an owner decision on either implementing the capability or
removing/adjusting the sold offer:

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
   development, for example `http://127.0.0.1:4160`). This is required whenever
   managed inference, managed search or startup enrollment is enabled.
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
