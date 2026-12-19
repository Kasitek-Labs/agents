# Hosting qualification report

- schemaVersion: 1.0
- generatedAt: 2026-12-16T20:15:00.000Z
- catalogVersion: 2026-12-16.1
- rolloutGate: blocked
- parityClaim: blocked
- failingDeployments: hosted

| Target | Deployment | Status | Reason | Blockers |
| --- | --- | --- | --- | --- |
| community-self-hosted | community-local | passed | QUALIFIED | 0 |
| hosted | hosted | untested | HOSTED_ACCESS_UNAVAILABLE | 1 |

## community-self-hosted checks
- console-mirror: passed — headless server returns 404 for retired console UI and bearer API mirrors the created agent and operations health
- crash-fixture: passed — idempotent retry returned the existing run with no duplicate provider write
- denial: passed — supportWriteDenied=true builderWriteDenied=true crossTenantDenied=true
- first-run-time: passed — first run completed with one verified job in 139ms
- grant-isolation: passed — support and cross-tenant writes/reads/session isolation verified
- rollback-guard: passed — rollback restored the initial deployment pointer after v2 activation
- second-agent-creation: passed — second agent created and deployed in 9ms
- verified-domain-write: passed — committedJobs=1 idempotencyKeys=1 providerReceipts=1

## hosted blockers
- [hosted] HOSTED_ACCESS_UNAVAILABLE: no observation was supplied for required target "hosted"

## Rollout gate blockers
- [hosted] HOSTED_ACCESS_UNAVAILABLE: no observation was supplied for required target "hosted"
