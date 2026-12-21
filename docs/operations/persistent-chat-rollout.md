# Persistent chat rollout and rollback

Owner: Agents platform. Status: local/pilot ready; production rollout requires the gates in [verification/persistent-chat.md](../verification/persistent-chat.md).

## Rollout sequence

1. **Database first.** Apply additive migration `0070_persistent_chat.sql` before deploying API/worker code that reads the new columns. It is safe on empty and populated databases. Backfill assigns ownership only to legacy Live root/fork sessions with provable owner and published-deployment origin. Ambiguous rows remain visible only in existing authorized operational views. Browser-only Draft chats that were never saved cannot be recovered.
2. **Server capability.** Deploy Agent Server API/worker with `/v1/sessions` chat extensions, Draft chat persistence, ownership checks, SSE reconciliation and the new OpenAPI/SDK artifacts. Keep existing API-key, embedded and paired Cloud routes compatible.
3. **SDK/examples.** Publish the updated TypeScript SDK and verify `sdk/typescript/examples/persistent-chat.ts` starts two chats and resumes one from a new process against an isolated server.
4. **Nexus behind the Chat UI flag.** Ship Chat as the first agent tab (`/agents/{id}/chat`). Old `/agents/{id}/playground` links redirect to Chat. The legacy in-memory Playground remains available only as a rollback switch (`localStorage["nexus.chat.ui"]="off"` or `?legacyChat=1`) while saved chat data remains intact in Agent Server.
5. **Older servers.** Nexus detects an older server when the chat history endpoint is unavailable and labels the surface as a temporary chat rather than presenting it as saved history.
6. **Pilot locally.** Use Lina and an isolated second account against an isolated Agent Server (no production changes or pushes). Verify both archived/deployed and Draft-first flows, reload, ownership isolation, reconnection, stop/retry and long transcript pagination with memory disabled.
7. **Release gate.** Pass all gates in [verification/persistent-chat.md](../verification/persistent-chat.md) with memory disabled before broader release.

## Metrics (no message content)

Measure only non-content counters/timings: save/create failures, duplicate send/idempotency replays, `CHAT_BUSY` rate, reconnect success/failure, stream authorization/lost-connection closes, chat list/detail latency, and delete/stop outcomes. Never log message text, titles, prompts, transcripts or provider secrets in diagnostics/metrics.

## Rollback

- Disable the new Nexus Chat UI with the flag (`nexus.chat.ui="off"` or `?legacyChat=1`); this only switches rendering back to legacy Playground for the browser session. Saved chats remain in Agent Server and compatible read paths remain available.
- Do not drop the new columns/tables during rollback. The migration is additive; old API paths continue to operate.
- If a server rollback removes chat routes, the new UI labels history unavailable/temporary where possible and does not silently replace unavailable history with a blank chat.
- Cloud control-plane remains unchanged: it continues to own accounts/workspaces/host routing and proxy paired requests; chat content stays on the connected Agent Server.

## Delete and purge policy

Archive is reversible. Delete immediately stops active work, removes the chat from history/search/context/streams and prevents late events from restoring it. Product-level deletion is implemented as `deleted_at` plus cancelled work and removed request receipts. Before production release, define and document the hard-purge window for `sessions`, `session_transcript`, `runs`, indexes, attachments and backups, and keep privileged audit records under their separate retention. Explain any retention exceptions (legal hold/backups) in the UI.
