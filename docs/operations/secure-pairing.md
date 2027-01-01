---
owner: platform-engineering
status: current
last_reviewed: 2026-12-27
---

# Secure Nexus server pairing

Agent Server accepts short-lived, sender-constrained delegated access from Nexus Cloud
without receiving or storing a static Cloud API key. The full cross-product protocol,
claim definitions and Cloud-side release record live in the KasiTek Cloud repository at
`products/cloud/docs/secure-server-pairing.md`.

## Cloud-initiated enrollment

Administrators can connect a server by generating a single-use setup command in Nexus
Cloud (**Connect server -> Setup command** or **Existing server**) instead of looking
up workspace UUIDs or copying pairing codes back. Legacy `nxp_...` pairing codes remain
supported for compatibility.

```bash
# Protected stdin input (recommended; never pass enrollment tokens on argv)
printf '%s\n' "$NEXUS_ENROLL_TOKEN" | \
AGENTS_API_URL=http://127.0.0.1:3100 \
AGENTS_ADMIN_API_KEY="$ADMIN_API_KEY" \
pnpm pairing enroll \
  --cloud-issuer https://nexus.example.com \
  --server-url https://agents.example.com \
  --preset operator \
  --token-stdin \
  --yes
```

Inside a running container:

```bash
printf '%s\n' "$NEXUS_ENROLL_TOKEN" | \
docker exec -i -e NEXUS_ENROLL_TOKEN \
  -e AGENTS_API_URL=http://127.0.0.1:3100 \
  -e AGENTS_ADMIN_API_KEY="$ADMIN_API_KEY" \
  <container-name> node /app/dist/apps/api/src/pairing-cli.js enroll \
  --cloud-issuer https://nexus.example.com \
  --preset operator \
  --token-stdin
```

- Enrollment tokens (`nxe_...`) are 256-bit random values with a 300-second TTL, stored
  only as SHA-256 hashes (`enrollment_token_hash`), and never printed, logged, or placed
  in URLs. Token input precedence is `--token-stdin` > `NEXUS_ENROLL_TOKEN` > hidden
  no-echo TTY prompt; `--token` on argv is rejected.
- `GET /v1/pairing/capabilities` (unauthenticated read-only discovery) advertises
  `product: "nexus"`, `protocolVersion: "1.0"`, `modes: ["enrollment", "code"]`,
  `enrollmentSupported: true`, `interactiveApprovalSupported: true`,
  `interactiveApprovalPath: "/ui/nexus/connect"`, persistent `serverId`, `serverOrigin`,
  `keyThumbprint`, and `permissionPresets`.
- `POST /v1/pairing/enroll` (local administrator Bearer key) inspects the enrollment
  via `/.well-known/nexus/configuration` (`enrollment_inspect_url` /
  `enrollment_claim_url`), enforces `product === "nexus"`, signs an ES256
  `nexus-enrollment-claim+jwt` using the persistent server identity key, persists a
  pending row idempotently, and returns the non-secret `approvalUrl`
  (`?enrollment=<id>`). Passing `inspectOnly: true` previews workspace and permissions
  without claiming.
- Browser handoff at `/ui/nexus/connect#token=<nxe_...>&cloudIssuer=<origin>` lets a
  local administrator approve an enrollment without the CLI. The page reads and
  immediately scrubs the fragment, keeps the token in page memory only, and posts it
  same-origin with the existing administrator UI session and CSRF token to
  `/ui/nexus/connect/inspect`. The server stores a short-lived, session-bound opaque
  transaction and returns only verified Cloud metadata; `/ui/nexus/connect/approve`
  accepts only a non-empty subset of the verified requested permissions and runs the
  existing `enrollWithCloud` claim flow, after which Nexus polling confirms and
  activates the connection. `/ui/nexus/connect/deny` discards the transaction without
  claiming. Replay, concurrent approval, cancellation, and expiry fail closed.
- `POST /v1/pairing/enroll/activate` (DPoP-bound Cloud `nexus-pairing-grant`, exempt
  from Bearer auth alongside `/v1/pairing/complete`) atomically activates the pending
  enrollment pairing (revoking any older active pairing for the same tenant, Cloud
  issuer, and Cloud workspace) and returns a signed `nexus-pairing-receipt` containing
  `enrollment_id`.
- **One-time startup enrollment** (optional for unattended deployments): set
  `NEXUS_ENROLL_TOKEN` and `NEXUS_ENROLL_ISSUER` (with optional `NEXUS_ENROLL_PRESET` or
  `NEXUS_ENROLL_PERMISSIONS`). The server runs enrollment once after startup and skips
  silently on restarts once `enrollment_token_hash` is recorded in `pending` or `active`
  state. Tokens are scrubbed from logs and errors.

## Legacy pairing code setup

Create a single-use pairing code bound to the exact Cloud issuer, Cloud workspace,
server origin, product `nexus` and local permission ceiling:

```bash
AGENTS_API_URL=http://127.0.0.1:3100 \
AGENTS_ADMIN_API_KEY="$ADMIN_API_KEY" \
pnpm pairing create \
  --cloud-issuer https://nexus.example.com \
  --cloud-workspace "<cloud-workspace-id>" \
  --server-url https://agents.example.com \
  --preset operator \
  --ttl-seconds 300 \
  --yes
```

- `--yes` is required in non-interactive shells; interactive use asks for confirmation
  and prints the exact approvals. Codes are 256-bit random values (`nxp_…`), shown
  once, stored as SHA-256 hashes, rate-limited, single-use and expire within 300 seconds.
- `--server-url` must match `PUBLIC_BASE_URL` when it is configured. HTTPS is required
  except for HTTP IPv4/IPv6 loopback development origins.
- Use `--preset readonly`, `--preset operator` or `--preset full`, or pass an explicit
  `--permissions` CSV as the local permission ceiling. `full` is the complete supported
  grant list, including `providers:manage` and `web_search:manage`; reserve it for a
  trusted operator's own managed preview. Presets are applied only when a pairing is
  created, so existing pairings retain their stored ceiling until they are explicitly
  re-paired. `--preset` and `--permissions` can be combined; the result is the union.
- Supported grants:
  `agents:read`, `agents:write`, `agents:author`, `agents:test`, `agents:deploy`,
  `agents:live-test`, `agents:invoke`, `sessions:read`, `sessions:write`, `runs:read`,
  `runs:write`, `tools:read`, `tools:write`, `knowledge:read`, `knowledge:write`,
  `memory:read`, `memory:write`, `approvals:write`, `projects:read`, `web:search`,
  `agents:delegate`, `providers:manage`, `web_search:manage`.
- Cloud owners and admins may receive `providers:manage` and `web_search:manage` only
  when the local ceiling includes them. Members never receive either grant. Local
  administrator routes (API keys, users, secrets, pairing and server settings) remain
  unavailable to every paired grant.

Other commands:

```bash
pnpm pairing list
pnpm pairing revoke <pairingId>
pnpm pairing rotate-key
```

The equivalent admin API is `POST /v1/pairing/requests`, `GET /v1/pairing`,
`POST /v1/pairing/:pairingId/revoke` and `POST /v1/pairing/key/rotate`, all requiring
an administrator Bearer key (the CLI writes the key from `AGENTS_ADMIN_API_KEY` or
`SERVER_API_KEY`). Plaintext codes and private keys are never logged or stored in
plaintext; the persistent server signing key is encrypted at rest with `SECRETS_KEY`.

## Runtime behavior

- `POST /v1/pairing/inspect` returns a signed `nexus-pairing-info` JWT from the
  persistent server key (`nexus_server_identity`).
- `POST /v1/pairing/complete` requires a Cloud-signed `nexus-pairing-grant` sent with
  `Authorization: DPoP <grant>` plus a DPoP proof (`typ=dpop+jwt`, ES256 public JWK,
  `htm`, `htu`, `iat`, `jti`, `ath`). It verifies the Cloud signature through pinned
  Cloud JWKS (refreshed on an unknown `kid`), checks issuer/audience/server/workspace/
  pairing/product/ceiling, consumes the code atomically, revokes any previous active
  pairing for the same Cloud issuer/workspace/local tenant and returns a signed
  `nexus-pairing-receipt`.
- `POST /v1/pairing/revoke` is authorized only by a Cloud-signed
  `nexus-pairing-revoke` token with a DPoP proof. Local administrators use
  `POST /v1/pairing/:pairingId/revoke`.
- Delegated access tokens (`nexus-delegated-access`) are accepted only with
  `Authorization: DPoP <token>` and a per-request DPoP proof. Token lifetime must be
  <= 300 seconds, audience must equal this server's persistent `serverId`, workspace and
  pairing must match an active local pairing, permissions must be within the ceiling,
  and DPoP proof `jti` values are stored in `nexus_dpop_replays` to reject replay.
- Every Cloud subject maps to its own local principal in `principals`
  (`role = "user"`) and `nexus_pairing_identities`. Individual grants are the
  intersection of token permissions and the local ceiling; paired users are never
  mapped to the shared administrator principal. When `KASITEK_SEARCH_URL` is
  configured, paired managers with `web_search:manage` can provision or rotate
  the managed `remote` search credential using a scoped workspace grant; Cloud
  proxy pairing may do this automatically without exposing the upstream search
  key. See [Managed web search opt-in](managed-web-search.md).
- Permission-scoped route enforcement applies to `/v1` and the `/ui` SSE protocol
  endpoints. The matched route determines the permission, while the proof binds
  to the actual request URL. Unknown route families are denied. Agent readers
  and authors can discover models without gaining provider management rights.
  Provider connection mutations require `providers:manage`; web search settings,
  credential and test routes require `web_search:manage`; MCP connection and
  application administration require `tools:write`. Paired tokens may read
  approval policies for the Approvals screen; writes remain local-administrator
  only. Local administrator routes (API keys, users, secrets, pairing and server
  settings) remain denied to paired tokens even when other management grants are
  present. Streams
  re-check pairing/identity state and token expiry and close with
  `authorization_lost` when authorization ends.
- Standalone SDK Bearer keys, UI session login keys and embedded browser sessions are
  unchanged and continue to use the existing authentication path.

## Configuration

Set `SECRETS_KEY` (32+ chars) to encrypt the persistent server identity key at rest.
Set `PUBLIC_BASE_URL` to this server's exact public origin so pairing codes cannot be
approved for another origin. Set `CORS_ALLOWED_ORIGINS` to the hosted Nexus frontend
origin for browser-direct pairing and DPoP calls; the CORS allowlist includes the
`dpop` request header. A reverse proxy that terminates TLS must preserve the original
path and forward the `Authorization` and `DPoP` headers.

## Database migration

`0069_nexus_pairing.sql` adds:

- `nexus_server_identity` — persistent `serverId`, ES256 key pair (`private_jwk_encrypted`
  with `SECRETS_KEY`), public JWK and previous public keys for rotation.
- `nexus_pairings` — approved issuer/workspace/origin/ceiling, single-use code hash and
  expiry, pinned Cloud JWKS, status and revocation metadata. One active pairing per
  local tenant + Cloud issuer + Cloud workspace is enforced by a partial unique index;
  a new completion revokes the previous active pairing in the same transaction.
- `nexus_pairing_identities` — per-pairing Cloud subject to local principal mapping,
  grants and status.
- `nexus_dpop_replays` — `jti` replay cache with expiry.

`0075_nexus_enrollment.sql` extends `nexus_pairings` with nullable `enrollment_id`
(partial unique index) and `enrollment_token_hash` (partial lookup index) for
cloud-initiated enrollment. No plaintext enrollment tokens are persisted.

The migration is additive and does not alter existing API keys, UI sessions or
embedded browser sessions.

## Verification

```bash
DATABASE_URL=<dedicated-postgres-db> pnpm vitest run test/nexus-pairing.test.ts
```

The test covers admin authorization, signed inspect/receipt assertions, wrong
workspace/audience/issuer/ceiling, forged/expired tokens, single-use code replay, DPoP
method/URI/`ath`/`iat`/replay/key mismatch, individual identities, permission ceiling and
admin route denial, SSE stream authorization refresh, Cloud JWKS key rotation, local
re-pair rotation, server key rotation and Cloud-signed revocation grants. The
cross-product browser integration test in KasiTek Cloud exercises the CLI, real Cloud
and Agent Server processes, Postgres and Chromium.

## Operations notes

- To disconnect a server from Nexus, run `pnpm pairing revoke <pairingId>` on the Agent
  Server as well as disconnecting in Nexus; disconnecting from Nexus calls the same
  Cloud-signed revoke path when the server is reachable.
- Rotating the Agent Server identity key (`pnpm pairing rotate-key`) affects future
  pairing assertions and receipts; active pairings continue to verify Cloud tokens.
- Cloud signing key rotation is transparent: publish the new Cloud key and keep old
  public keys in Cloud JWKS; this server refreshes JWKS on an unknown `kid`.
- Pairing codes are printed once and never stored; recreate a code if it expires or is
  consumed.
