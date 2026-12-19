# Hosting qualification harness

`run.mjs` runs the identical public-client and console scenarios through endpoints and environment bindings only, then emits a raw `HostingQualificationObservation` for the Evals `qualify hosting report` normalizer and rollout gate.

Scenarios cover:

- time to first run (`first-run-time`)
- independent second-agent creation (`second-agent-creation`)
- a verified Field Manager job write with committed job/idempotency/receipt counts (`verified-domain-write`)
- support and builder grant isolation plus cross-tenant denial (`grant-isolation`)
- explicit denied write/activation paths (`denial`)
- deployment activation rollback guard (`rollback-guard`)
- idempotent retry after a simulated worker crash with no duplicate provider write (`crash-fixture`)
- headless retirement + bearer API mirror (`console-mirror`)

It also runs one native mock evaluation so the mode matrix records `evaluationModes.mock: "tested"` only after the path succeeds.

## Community self-hosted run

```bash
QUALIFICATION_BASE_URL=http://127.0.0.1:3100 \
QUALIFICATION_API_KEY="$ADMIN_KEY" \
QUALIFICATION_CROSS_TENANT_API_KEY="$OTHER_TENANT_KEY" \
QUALIFICATION_FIXTURE_TOKEN="qualification-fixture-token" \
node reference/hosting-qualification/run.mjs
```

If no `QUALIFICATION_FIXTURE_BASE_URL` is set, the script starts the deterministic in-process fixture backend (`fixture-backend.mjs`). The target API process must be able to resolve the env secret ref `QUALIFICATION_FIXTURE_TOKEN` (same as the fixture token). Set `QUALIFICATION_OBSERVATION_OUT` to write the observation JSON and `QUALIFICATION_DEBUG=true` for failure diagnostics.

`community-observation.json` is the recorded Community self-hosted observation from the Community self-hosted run. A hosted observation is intentionally absent until hosted access is available: the Evals report marks `hosted` as `untested` (`HOSTED_ACCESS_UNAVAILABLE`) and blocks the parity claim (`rolloutGate.allowed=false`) rather than claiming parity.

## Hosted run

Use the same script with only endpoint/environment bindings changed:

```bash
QUALIFICATION_BASE_URL="$HOSTED_URL" \
QUALIFICATION_API_KEY="$HOSTED_ADMIN_KEY" \
QUALIFICATION_CROSS_TENANT_API_KEY="$HOSTED_OTHER_TENANT_KEY" \
QUALIFICATION_DEPLOYMENT_KIND=hosted \
QUALIFICATION_TARGET_ID=hosted-pilot \
QUALIFICATION_FIXTURE_BASE_URL="$HOSTED_FIXTURE_URL" \
QUALIFICATION_FIXTURE_TOKEN="$HOSTED_FIXTURE_TOKEN" \
QUALIFICATION_CONSOLE_URL="$HOSTED_CONSOLE_URL" \
node reference/hosting-qualification/run.mjs
```

The hosted fixture must expose the same `/health`, `/availability`, `/jobs` and `/__stats` contract as `fixture-backend.mjs`.
