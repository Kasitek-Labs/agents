# Secret references

Tool auth/signing values are stored as `secret_refs`; the API stores a provider
and reference, never the resolved value.

Supported providers:

- `env` — value from the process environment.
- `file` — value read from a file at execution time; rewriting the file rotates
  the secret without a restart.
- `vault` — Vault KV v1/v2 using `VAULT_ADDR`, `VAULT_TOKEN`, `VAULT_MOUNT`,
  `VAULT_KV_VERSION`, and `VAULT_FIELD`.

Resolution happens in the execution scope (worker/session execution), not in CRUD
handlers. API responses and events redact secret-shaped values.

## Model provider connections

Provider connection credentials are stored encrypted with `SECRETS_KEY` in
`provider_connections.encrypted_api_key`, or as a tenant-owned `secret_refs`
reference in `provider_connections.secret_ref_id` (resolved at test/discovery/
execution time). They are never returned to clients, written to browser
persistence, put in URLs, logs, traces, errors, job payloads, agent definitions
or evidence. Rotating a connection key increments `credential_version` and
invalidates discovery caches. See [providers.md](providers.md).
