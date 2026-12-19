# Security and trust boundaries

> Status: current · validated against the implementation and tests in this repository.

A client or host application authenticates as a service principal or delegates a verified user identity. Agent Server resolves tenant and policy; do not trust a tenant ID supplied in the body alone. Workers receive scoped run authority and resolve only permitted secrets and tools. The model cannot grant itself additional access.

Separate public API access from internal worker and engine networks. Authenticate service-to-service calls and enforce authorization at capability boundaries. Implemented safeguards include signed webhooks with replay protection and key rotation, event access control, and secret redaction; use scoped credentials for independent storage owners.

Test cross-tenant runs and queries, unauthorized tools, forged webhook requests, revoked grants, prompt injection and malicious documents. Document remaining assumptions, particularly sandboxing and provider trust.

## Diagram

![Security and trust boundaries](../diagrams/07-security.svg)

[Editable Mermaid source](../diagrams/07-security.mmd) · [Documentation index](../README.md)

## Web search and page fetch

- Provider keys are encrypted at rest and never returned by the API.
- `web_fetch` resolves DNS and rejects loopback, private, link-local, multicast,
  unique-local, and cloud metadata addresses. Every redirect is revalidated.
- Only HTTP/HTTPS on ports 80/443 is allowed; embedded credentials and
  unsupported content types are rejected.
- Fetched content is wrapped in `<untrusted_web_content>` and must never be
  treated as instructions. Risky write/destructive tools stay behind approval.
- Search results are cached per tenant and provider with TTLs; raw provider
  payloads are cache-only and never sent to the model.
- Tenant quotas, per-run call caps, snippet caps, and context-token budgets
  bound cost and prompt size.
- `web_fetch` is a user-initiated single-page fetch. It does not crawl, and
  `robots.txt` is not enforced in v1; automated crawling is out of scope.
