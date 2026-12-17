# @kasitek/agents-client

Server-side TypeScript client for **KasiTek Agents**, licensed under **Apache-2.0**.

## Install

```bash
pnpm add @kasitek/agents-client
```

## Security model

- Server-side only. Browser construction throws unless `allowBrowser: true`.
- HTTPS required outside localhost; `allowInsecureHttp` is for local tests only.
- Use `tokenProvider` for short-lived credentials or secret-manager lookups.
- Never embed a long-lived API key in a browser or mobile app.

## Typed client

`createOpenAPIClient` is generated from the committed OpenAPI schema and exposes
typed `client.GET/POST/...` calls. `AgentServerClient` adds token refresh,
pagination, retries, timeouts, and SSE helpers.

```ts
import { AgentServerClient, createOpenAPIClient } from "@kasitek/agents-client";

const client = new AgentServerClient({
  baseUrl: "https://agents.example.com",
  tokenProvider: async () => getShortLivedToken(),
});

for await (const event of client.streamRunEvents(runId, { lastEventId })) {
  console.log(event.type, event.data);
}
```

## Browser and protocol clients

- `@kasitek/agents-client/browser` — deployment-scoped browser client with
  session SSE reconnect, frontend tools, versioned state and persisted
  interactions.
- `@kasitek/agents-client/ag-ui` — protocol adapter reference client (AGT-56)
  mapping canonical lifecycle/stream/tool/frontend/wait/result events to a
  documented AG-UI subset, an allowlisted declarative A2UI-style component
  subset with explicit fallback, and out-of-order replay helpers. See
  [`docs/protocol-adapters.md`](../../docs/protocol-adapters.md).
- `@kasitek/agents-client/react` — optional React bindings over the headless
  browser client.

## Portable integration packages

`AgentServerClient` exposes `validateIntegrationPackage`,
`exportIntegrationPackage`, `previewIntegrationPackage`,
`installIntegrationPackage` and `listIntegrationPackageInstalls`. Packages are
declarative bundles installed with the destination tenant's own connection
bindings, explicit tool/permission acceptance and a reviewed update digest.
See [`docs/integration/integration-packages.md`](../../docs/integration/integration-packages.md).
