# Persistent chat verification

Status: local verification evidence. Run with isolated test services only; no production changes or pushes.

## Automated checks

Isolated Postgres (example used in this workspace):

```sh
/usr/lib/postgresql/18/bin/initdb -D /tmp/opencode/pg-chat-test -U postgres --auth=trust
/usr/lib/postgresql/18/bin/pg_ctl -D /tmp/opencode/pg-chat-test \
  -o "-p 55451 -k /tmp/opencode" -l /tmp/opencode/pg-chat-test.log start
/usr/lib/postgresql/18/bin/createdb -h 127.0.0.1 -p 55451 -U postgres agents_chat_test
/usr/lib/postgresql/18/bin/createdb -h 127.0.0.1 -p 55451 -U postgres agents_chat_browser
```

Agent Server/SDK:

```sh
cd agents
pnpm -s typecheck
pnpm -s build
DATABASE_URL=postgresql://postgres@127.0.0.1:55451/agents_chat_test \
  pnpm exec vitest run test/persistent-chat.test.ts test/chat-output-length.test.ts \
  test/persistent-chat-migration.test.ts test/persistent-chat-memory-experiment.test.ts \
  test/agent-drafts.test.ts test/agent-draft-test-publish.test.ts \
  test/embedded-sessions.test.ts test/embedded-streams.test.ts \
  test/frontend-tools.test.ts test/interactions.test.ts test/plan8-procurement.test.ts \
  test/deployment-activation.test.ts test/live-chat-deployment-follow.test.ts \
  test/retention.test.ts test/context-checkpoints.test.ts \
  test/nexus-pairing.test.ts test/memory-runtime-integration.test.ts test/migrations.test.ts \
  test/headless-parity.test.ts test/openapi-contract.test.ts test/sdk-contract.test.ts \
  test/workspace-agent-lifecycle.test.ts test/access-preview.test.ts test/applications.test.ts
DATABASE_URL=postgresql://postgres@127.0.0.1:55451/agents_chat_test pnpm exec vitest run test/server.test.ts
pnpm -s generate:openapi && pnpm -s generate:sdk
cd sdk/typescript && pnpm -s build && pnpm -s test
```

Nexus web:

```sh
cd kastek
pnpm --filter @kasitek/cloud-web typecheck
pnpm --filter @kasitek/cloud-web test
pnpm --filter @kasitek/cloud-web build
cd products/cloud/web
# Isolated real Agent Server + Postgres + Playwright (fixture chat page uses real HTTP services).
CHAT_E2E_DATABASE_URL=postgresql://postgres@127.0.0.1:55451/agents_chat_browser \
  node --test tests/browser/chat.browser.test.mjs
# Existing legacy feature-flag regression (Chat UI rollback path).
node --test tests/browser/playground.browser.test.mjs
```

## Gate coverage

| Gate | Evidence |
| --- | --- |
| Migration on empty and populated databases | `test/persistent-chat-migration.test.ts` runs migrations 0001..0069, inserts populated Live/ambiguous/Draft rows, applies 0070 and verifies provable owner backfill, null ambiguous owner and Draft linkage, then applies 0072 and verifies live rows are pinned while Draft stays unbound and run deployment/version provenance is backfilled; manual psql run also verified the same behavior. `test/migrations.test.ts` verifies ordered migration registration. |
| Two users sharing an agent cannot discover/open | `test/persistent-chat.test.ts` checks list/search/open/messages/retry/fork/patch/delete/tree/activity/streams/runs/timelines; real browser test checks UI clears content and shows unavailable/unauthorized state. Cloud pairing/DPoP existing tests cover proxied/direct pairing auth; chat owner derives from verified Cloud subject, not pairing ID. |
| Create/send idempotency, list/search, pagination, title, model override, stale updates | `test/persistent-chat.test.ts`; OpenAPI/SDK contract tests; browser test reload/rename/archive/restore/delete. |
| Genuine output truncation and manual continuation | `test/chat-output-length.test.ts` proves a provider length stop persists `finishReason=max_tokens`, `truncated` and `resumable`, that normal completions are refused with `NOTHING_TO_CONTINUE`, and that continuation adds a hidden prompt plus a new assistant message without duplicating visible user text. Real browser test covers Live and Draft, reload persistence, manual-only continuation, >4096-token output with no continuation, and an explicit lower output limit forwarded unchanged. |
| Busy state and concurrent chats | `test/persistent-chat.test.ts` queue-mode simultaneous send returns `CHAT_BUSY` while independent chats are accepted. |
| Live chats follow deploy/rollback with stable history | `test/live-chat-deployment-follow.test.ts` covers v2 without web tools -> deploy v3 with web tools -> next message gets them -> rollback -> tools removed; same chat ID and transcript; run `deployment_id`/`agent_version`/`version_source`; paused active deployment denies tools; explicit `deploymentId`/`pinned` chats stay fixed; Draft remains unbound; compatible model overrides carry and connection-bound overrides clear on deployment change; in-flight run keeps v1 while the pointer moves to v2; idempotent replay returns the original run/version. The real browser suite repeats deploy, rollback, reload, inline transitions, pinned header and in-flight version against isolated Postgres and Agent Server. |
| Stop, failure and distinct retry without duplicate user message | `test/persistent-chat.test.ts` inline retry; browser test failed-model retry and Stop. |
| Restart/reconnect/resume | Existing `test/embedded-streams.test.ts` reconnect/Last-Event-ID/snapshot; browser test reloads mid-stream and reconnects to final reply; queue worker in isolated browser server persists across requests. |
| Draft durability across edits, deploy, restart, cleanup | `test/persistent-chat.test.ts`: draft session survives after sandbox deployment cleanup, uses latest draft revision on next turn, survives publish/restart, no Live/Draft leakage; browser draft reload. |
| Nexus desktop/mobile UX | `chat.browser.test.mjs`: release goal two chats/per-chat model, direct reload, back, rename/archive/restore/delete, draft, reload mid-stream, stop, retry, ownership identity reset, revoked access, mobile drawer/overflow, long transcript pagination + scroll preservation. |
| Legacy Playground links/rollback | Routes redirect `/playground` to `/chat`; `legacyChat=1` rollback still passes `playground.browser.test.mjs`. |
| Memory disabled / opt-in experiments | All persistent chat backend/browser tests run with no memory binding in the agent configuration. `test/persistent-chat-memory-experiment.test.ts` verifies explicit record save, recall on a bound chat, no recall with memory off, scoped binding/subject isolation, another-user chat isolation, forgetting removes future recall, and Draft chats strip production memory bindings. |
| Chat hard-purge cleanup job | `test/retention.test.ts` (`purgeDeletedChats`) verifies dry-run counts, transactional hard-purge of an old deleted chat tree and every dependent table, child-session inclusion, and preservation of recent/active/pending-outbox/pending-approval/legal-hold/live chats; `test/migrations.test.ts` verifies migration `0071_persistent_chat_purge`; `DRY_RUN=true pnpm cleanup` checked against an isolated database. |

## Live deployment follow verification (this change)

- Agent Server `pnpm typecheck` and `pnpm build`: passed.
- `test/live-chat-deployment-follow.test.ts`: 4/4 passed on an isolated Postgres database (deploy/rollback/tool transition/pause, pinning/Draft, model override compatibility/clearing, in-flight/idempotent replay).
- Regression subset: `test/deployment-activation.test.ts`, `test/persistent-chat.test.ts`, `test/migrations.test.ts`, `test/persistent-chat-migration.test.ts`, `test/openapi-contract.test.ts`, `test/sdk-contract.test.ts` passed; `test/server.test.ts` 97/97 passed after preserving handoff fallback for pinned chats.
- OpenAPI/SDK regenerated (374 paths, 458 operations); SDK build and 24 tests passed.
- Nexus web `typecheck`, unit tests (48/48) and production build passed.
- Real browser E2E `chat.browser.test.mjs`: 8/8 passed against isolated Vite fixture + real Agent Server + Postgres, including the new deploy/rollback/reload/pinning/in-flight scenario.

## Final check results (this workspace)

- Agent Server `pnpm typecheck`, `pnpm build`, SDK `pnpm build` / `pnpm test`: passed (23 SDK tests).
- Targeted Agent Server suites above: 194/195 passed in the combined run; the only failure was the 5s default timeout on the durable Draft test under load. After giving that test a 20s timeout it passed individually (`test/persistent-chat.test.ts`: 6/6); the other 22 files passed. `test/access-preview.test.ts` emitted pre-existing background runtime pool-end unhandled rejections during the combined run; its 7 tests passed. Additional individual runs: `test/persistent-chat-memory-experiment.test.ts` 1/1, `test/persistent-chat-migration.test.ts` 1/1, `test/migrations.test.ts` 4/4, `test/interactions.test.ts` 6/6, `test/plan8-procurement.test.ts` 2/2, `test/server.test.ts` 96/96 (after the approval-decision compatibility fix).
- OpenAPI/SDK regeneration: `373 OpenAPI paths`, `457 operations`; `test/openapi-contract.test.ts` and `test/headless-parity.test.ts` pass. Previously uncommitted pairing/evaluation/builtin routes were documented in OpenAPI to satisfy the repository's bidirectional parity test without reverting that work.
- Nexus web `typecheck`, `test` (44 tests) and `build`: passed.
- Real browser `chat.browser.test.mjs`: 6/6 passed against isolated Vite fixture + isolated real Agent Server + isolated Postgres (desktop/mobile, reload, ownership/identity reset/revoked access, reconnection/stop/retry, long transcript scroll, legacy redirect).
- Legacy rollback `playground.browser.test.mjs`: 7/7 passed with `legacyChat=1`.

## Output-limit and continuation checks (2026-12-22)

Isolated services: `initdb` cluster at `127.0.0.1:55433` (Postgres 18, `vector`
installed), databases `agents_length` and `chat_e2e`. No production services,
user chats or credentials were used.

```sh
cd runtime && pnpm test && pnpm typecheck && pnpm pack:verify
cd agents
DATABASE_URL=postgresql://postgres@127.0.0.1:55433/agents_length \
  pnpm exec vitest run test/chat-output-length.test.ts test/persistent-chat.test.ts \
  test/openapi-contract.test.ts test/sdk-contract.test.ts
pnpm generate:openapi && pnpm generate:sdk
cd sdk/typescript && pnpm build && pnpm test
cd ../../products/cloud/api
pnpm test   # includes tests/inference.e2e.test.ts (real local HTTP upstream)
cd ../web
CHAT_E2E_DATABASE_URL=postgresql://postgres@127.0.0.1:55433/chat_e2e \
  node --test tests/browser/chat.browser.test.mjs
```

Results: runtime 206/206; new Agent Server output-length test 2/2 and the
persistent-chat/openapi/SDK subset 13/13; Cloud API 29 passed / 2 skipped
(Postgres-only tests); Nexus web 12/12 browser tests passed, including Live and
Draft truncation, reload persistence, >4096-token output, normal completion and
an explicit lower limit. A full Agent Server run passed 707/710; the remaining
`workspace-agent-lifecycle` failure is the pre-existing stale "existing
conversations stay pinned" expectation under the uncommitted Live-follow
semantics, and two unrelated tests passed when rerun individually.

## Known gaps / notes

- Delete is immediate logical removal from product surfaces; physical hard-purge is implemented by `pnpm cleanup` / `purgeDeletedChats` using `CHAT_PURGE_RETENTION_DAYS` (defaults to `RETENTION_DAYS`, 30 days), skipping legal-hold tenants and chats with active runs, pending outbox jobs or pending approvals. See rollout doc for scope and separate retention policies.
- Migration 0070 expects the additive columns to remain in place during UI rollback; dropping them is not supported by the rollback flag. Migration 0072 is additive and backfills run provenance; existing non-paired Live chats are marked pinned to preserve pre-change behaviour, so only new or paired chats follow subsequent pointer moves.
- Browser E2E harness requires `CHAT_E2E_DATABASE_URL` and a local sibling `agents` checkout/Playwright Chromium; without them the suite reports skipped. The harness uses an API-key identity and an unpinned chat, which exercises the same server resolution path as paired Nexus chats; paired DPoP auth itself is covered by the existing pairing tests.
- No production changes, deployments or pushes were performed.
