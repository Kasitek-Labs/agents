# Persistent agent chat implementation plan

Status — proposed implementation, December 2026. Covers Agent Server, its TypeScript SDK and Nexus. No runtime changes in this document.

## Release goal

Open Lina, start two chats, pick different models and work in each. Close the browser during a reply. Tomorrow, sign in on another authorized device connected to the same server, find either chat and continue with its context intact. This works for Draft and Live, even with long-term memory disabled.

Chat replaces Playground as the first agent tab. Configure, Activity and Versions remain available. Chat is the place to use an agent daily. Debugging information is available on demand through links to Activity.

## Starting point

- Agent Server already lists sessions by agent with titles and previews, accepts messages, exposes transcripts and streams events. Inspect apps/api/src/app.ts under /v1/sessions and the underlying repositories before adding storage.
- Draft test runs under /v1/agent-drafts/:id/test-runs use temporary execution state. Nexus builds recent history into the prompt. A test summary cannot reconstruct a chat.
- In kastek/products/cloud/web/src/nexus-ui, features/playgroundChat.ts keeps threads in playgroundAgentStates. Refresh loses the list and Live session references. Trace store.tsx, context.tsx and features/AgentDetail.tsx when replacing that state.
- Existing memory bindings are documented in ../memory-control-plane.md. Chat must work without a memory store.

## 1. Establish the server contract and privacy boundary

Treat a chat as a durable, user-facing session with a stable ID. Prefer extending existing session metadata and transcript storage. First prove a session can exist before deployment and survive draft cleanup. If deployment constraints prevent that, add a conversation record linking execution sessions and ordered turns. Keep one authoritative source for each message. Document the schema choice before migration.

- Scope chats by tenant, project, environment, agent, mode and stable authenticated owner. Derive identity from verified credentials. Never use a rotating token, browser key or pairing ID as the owner. Require a verified end-user identity for shared integrations or isolate by service principal.
- Make chats private by default. Check ownership and current agent permissions on every operation, including search, streams, generic session endpoints, activity previews, exports and forks. Define privileged audit access separately. Exclude internal, child, embedded and unrelated API sessions from personal history.
- Store title, manual-title flag, timestamps, archive state and model override per chat. Record resolved model, provider, draft revision or deployed version, execution reference and outcome per turn. Keep provider secrets and internal traces out of transcripts.
- Add scoped indexes for recent activity and search. Use stable cursor pagination with an ID tie-breaker. Save content on the connected Agent Server. Cloud handles authentication and routing. Keep client caches in memory and clear them on account or server changes.

Gate — migration tests on empty and populated databases, plus two users sharing an agent who cannot discover or open each other's chats through any route. Verify direct and proxied pairing.

## 2. Deliver a Live chat through the API and SDK

Extend /v1/sessions where compatible. Publish the exact request, response, error and event schemas in OpenAPI and sdk/typescript. Keep existing SDK callers working. Provide a standalone example that starts two chats and resumes one from a new process.

| Operation | Expected behavior |
| --- | --- |
| Create and send | Create on first send with a client request ID. A retry after a lost response returns the same chat and turn. |
| List and search | Filter by agent, mode and archive state. Search titles and message text within authorized scope. Return recent activity, preview and run state. |
| Open and continue | Page through ordered messages. Resume events from the last confirmed sequence and reconcile gaps from the server. |
| Manage | Rename, archive, restore, delete and change or reset the model override. Detect stale updates from another tab. |
| Control generation | Stop the active run, show failures and retry as a distinct attempt without duplicating the user message. |

Persist the user turn and durable work request together. Reconcile interrupted runs after restart. Allow independent chats to run concurrently. For the first release, reject a second simultaneous send in the same chat with a recoverable busy state. Disconnecting the browser must leave the run intact.

Use a short first-message title initially. Preserve manual renames. Revalidate provider permissions and model availability on send. Show the actual model used where available. Never silently switch a user-selected model. Keep Live provider restrictions and agent defaults intact.

Live chats follow the agent's currently active deployment on each new message, including rollback, while keeping the chat ID and transcript. Show the effective version in the header and mark inline version transitions. Keep in-flight runs on their starting version, preserve explicit pinning for tests/evaluation, and keep Draft chats on the saved draft. If a pinned deployment is unavailable, keep history readable and explain how to continue safely.

Gate — restart the server mid-conversation, reconnect mid-stream, retry a timed-out send and resume from another SDK client. Verify one user turn and at most one successful response per attempt.

## 3. Make Draft equally durable

Use the same chat contract and a separate Draft history. Keep sandbox resources temporary. Capture the input and draft revision before execution and persist the visible result before cleanup. Ensure cleanup cannot cascade into chat history. Preserve one-off test runs for existing clients.

Build role-aware context on the server from the selected chat only. Remove browser prompt concatenation for durable chats. Budget context for the chosen model, reserve output space and keep complete recent turns. Preserve the full saved transcript independently. Exclude failed attempts and internal instructions from replay. Show when earlier history falls outside the context window.

Use the latest saved draft on each new turn. Mark configuration changes inline and offer a fresh chat. Deployment leaves Draft history intact and never moves sandbox messages into Live. Preserve draft tool isolation and prevent writes to production memory.

Gate — chat before first deployment, edit the draft, deploy, restart and resume. Confirm sandbox cleanup, correct revision labels, model isolation and no cross-chat or Draft-to-Live context leakage.

## 4. Replace Playground with Chat in Nexus

- Default to Live for deployed agents and Draft otherwise. Remember the last mode per agent. Clearly label Draft sandbox and Live actions. Never change modes silently when a chat is open.
- Add a collapsible history sidebar with New chat, search, recency groups, active selection and rename, archive and delete actions. Use a drawer on mobile. Keep the composer visible and give messages the main screen area.
- Support direct links, browser back and refresh. Restore the selected chat from the URL after authorization. On entry without a link, offer the most recent chat. Preserve old Playground links through redirects.
- Keep Markdown, code copying, the searchable model picker and per-chat selection. Add stop, retry and reconnect states. Preserve scroll position when loading older messages. Announce new replies accessibly. Keep keyboard navigation and visible focus.
- Show offline, unauthorized, loading and empty states separately. Never replace unavailable history with a misleading blank chat. Reset visible content immediately on identity changes.

Gate — desktop and mobile browser tests covering the release goal, history actions, a long transcript, a failed model, revoked access and switching chats while a reply is running.

## 5. Roll out and protect existing data

Deploy additive migrations and server capabilities first, then SDK and Nexus behind a feature flag. Detect older servers and clearly label temporary chats there. Backfill only Live sessions with provable ownership and origin. Leave ambiguous sessions in existing authorized operational views. Previously lost browser-only Draft chats cannot be recovered.

Archive is reversible. Confirm deletion, stop active work, prevent late events from restoring the chat and remove it from history, search and context immediately. Define purge timing for messages, indexes, attachments, backups and retained audit records before release. Explain any retention exceptions in the UI.

Pilot locally with Lina and an isolated second account. Measure save failures, duplicate sends, reconnect failures and history latency without logging message content. Roll back by disabling the new UI while preserving saved data and compatible read paths. Release after all gates pass with memory disabled.

## 6. Follow-up memory experiments

Keep cross-chat recall opt-in and independent of transcript persistence. Reuse memory bindings with separate test stores and explicit user and agent boundaries. Show which memories were read or written and support inspection and forgetting. Explain whether deleting a chat affects derived memories.

Run a paired experiment with a synthetic fact in chat A. Confirm recall in A after restart, no recall in B with memory off, and intended recall in B only after enabling a scoped binding and saving the fact. Verify isolation for another user and confirm forgetting removes future recall. Reuse the SDK contract later for embedded chat and messaging integrations with their own verified identities.
