# @kasitek/agents-client

Server-side TypeScript client for **Nexus**, licensed under **Apache-2.0**.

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

## Channel management

Use management credentials on your backend to configure website channels.
The catalogue supplies supported kinds, appearance defaults and limit settings.
Updates require the current revision, supplied in the body or through
`ifMatch`. A stale revision returns a conflict.

```ts
const catalogue = await client.getChannelCatalogue();
const { channel } = await client.createAgentChannel(agentId, {
  kind: "website",
  name: "Customer support",
  config: {
    appearance: { title: "How can we help?" },
    allowedOrigins: ["https://www.example.com"],
  },
});
const { channel: paused } = await client.updateChannel(channel.id, {
  revision: channel.revision,
  status: "paused",
});
console.log(paused.readiness);
```

The channel response includes generated installation details and configuration
readiness. Keep management credentials out of website scripts.

## Public website conversations (browser-safe)

`@kasitek/agents-client/public` talks only to the public widget contract at
`/v1/public/widgets/:publicKey/*`. It is browser-safe (no Node.js imports), uses
only the server URL and the channel's public key (`wk_...`), and can be used by
a custom website client without loading the widget script. Management API keys
are neither required nor accepted.

```ts
import { createPublicWebsiteClient } from "@kasitek/agents-client/public";

const client = createPublicWebsiteClient({
  baseUrl: "https://agents.example.com",
  publicKey: "wk_...",
});

const config = await client.getConfig();
if (!config.available) throw new Error(config.reason ?? "Chat unavailable");

const session = await client.startSession(); // { sessionId, visitorToken, expiresAt }
const history = await client.getHistory({ limit: 50 }); // oldest-to-newest page
const oldPage = await client.getHistory({ before: history.nextCursor });

const stream = client.streamEvents({
  onResync: async () => {
    // Cursor expired: reload visitor-visible history, then keep streaming.
    await client.getHistory();
  },
  onEvent: (event) => {
    // text.delta | message.completed | run.completed | run.failed only
    if (event.type === "run.completed") stream.close();
  },
  onClose: (info) => console.log("stream closed", info.reason),
  signal: abortController.signal,
});

const accepted = await client.sendMessage("Hello", {
  clientRequestId: crypto.randomUUID(),
});
console.log(accepted.runId);
await stream.done;
```

- **Resume:** store `sessionId`, `visitorToken`, `expiresAt` and `cursor` (see
  `client.getSession()`) and restore them with
  `createPublicWebsiteClient({ baseUrl, publicKey, session })` or
  `client.setSession(...)`, then call `resumeSession()` and `getHistory()`.
- **Streaming:** fetch-based SSE with the Bearer visitor token, `AbortSignal`
  cancellation, stable event IDs, `Last-Event-ID`/`after` resume, bounded
  reconnect with server `retry` hints, deduplication by event ID, and history
  resync signaling when a cursor expires.
- **Safe errors:** failures throw `PublicClientError` with `status`, `code`,
  `category` (`expired`, `unavailable`, `limit`, `rate`, `network`, `aborted`
  or `error`), `retryAfter`, `requestId` and `fieldPath` when present. Token
  expiry (local or server-reported) clears local credentials; start a new chat
  instead of revealing old history. Reuse the same `clientRequestId` when
  retrying an uncertain send so the server does not create a duplicate run.

A complete minimal custom client is in
[`examples/public-custom-client.ts`](examples/public-custom-client.ts).

## Agent-centric workspace lifecycle

Unscoped `createAgent` calls use the Draft/Live workspace contract. Each agent
has one editable Draft and zero or one Live pointer; ordinary invocation by
`agentId` resolves only Live and returns `AGENT_NOT_DEPLOYED` until deployed.

```ts
const inventory = await client.listWorkspaceAgents({ projectId, q, state: "draft_only" });
const created = await client.createAgent("Campaign Strategist", config); // draft only
await client.updateWorkspaceAgentDraft(created.id, {
  config: nextConfig,
  revision: created.draftRevision,
  expectedConfigHash: created.configHash,
});
await client.testAgentDraft(created.draftId!, { mode: "fixture", content: "Plan a launch" });
const deployed = await client.deployWorkspaceAgent(created.id, {
  revision: 2,
  expectedConfigHash: nextHash,
  expectedLiveRevision: 0,
});
const session = await client.createAgentSession(created.id, { title: "Live chat" });
await client.rollbackWorkspaceAgent(created.id, {
  expectedLiveRevision: deployed.pointer.revision,
});
```

Projects are optional groups. `createProject`, `deleteProject` (with explicit
`ungroup` or `reassignTo`) and `updateWorkspaceAgent(id, { projectId })` manage
grouping without environment setup. `createApiKey({ projectId, grants })` binds
a restricted backend key to one group; rotation preserves the restriction and
attribution. See [`docs/execution/create-deploy.md`](../../docs/execution/create-deploy.md)
for the state machine, permission matrix, compatibility path and concurrency
guarantees.

## Browser and protocol clients

- `@kasitek/agents-client/browser` — deployment-scoped browser client with
  session SSE reconnect, frontend tools, versioned state and persisted
  interactions.
- `@kasitek/agents-client/ag-ui` — protocol adapter reference client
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


## Persistent chat

`AgentServerClient` exposes the durable chat contract on `/v1/sessions`:

```ts
const client = new AgentServerClient({ baseUrl, apiKey });

const chatA = await client.createChat({
  agentId,
  message: "Remember that my project codename is Alpha.",
  clientRequestId: crypto.randomUUID(),
});

const chatB = await client.createChat({
  agentId,
  mode: "draft",
  draftId,
  message: "Draft a launch checklist.",
  clientRequestId: crypto.randomUUID(),
});

const list = await client.listChats({ agentId, mode: "live" });
const detail = await client.getChat(chatA.sessionId, { limit: 50 });
const turn = await client.sendChatMessage(chatA.sessionId, "Continue.", {
  clientRequestId: crypto.randomUUID(),
});
for await (const event of client.streamChatEvents(chatA.sessionId, { lastEventId: "0" })) {
  // run.completed / run.failed / text.delta ...
}
await client.updateChat(chatA.sessionId, { title: "Launch notes", expectedRevision: detail.session.revision });
await client.archiveChat(chatA.sessionId);
await client.restoreChat(chatA.sessionId);
await client.retryChat(chatA.sessionId);
await client.stopChat(chatA.sessionId);
await client.deleteChat(chatA.sessionId);
```

`createChat` supports Live and Draft modes, first-message create-on-first-send idempotency, per-chat model override objects, archive/search/pagination, contract-defined errors (`CHAT_BUSY`, `IDEMPOTENCY_CONFLICT`, `REVISION_CONFLICT`) and SSE resume. A runnable example is in `examples/persistent-chat.ts`.
