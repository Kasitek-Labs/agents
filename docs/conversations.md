# Customer conversations

Operator read and review APIs for channel-managed customer conversations. The
source of truth is the existing channel conversation, session transcript,
delivery ledger, run and usage-cost data. No conversation history is copied
into a second store.

Migration `0084_conversation_management` adds operator review, flag and archive
columns to `channel_conversations`; it does not change automation status or the
session archive column.

## Access

All routes are workspace-scoped and enforce the normal tenant, project,
environment and paired/delegated authorization checks.

| Capability | Required grant |
| --- | --- |
| List, analytics, detail and transcript | `sessions:read` (or `sessions:write`) |
| Flag, mark reviewed, archive and restore | `sessions:write` |
| Run links and the latest run id | `runs:read`, exposed per conversation as `capabilities.canInspectRuns` |

A visitor token used by the public widget cannot call these routes. A caller
without `runs:read` can still read the customer transcript; message `runId`
fields and `latestRunId` are returned as `null`. Playground and internal
sessions (`origin <> 'channel'`) are excluded.

## Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /v1/conversations` | Cursor-paginated conversation summaries |
| `GET /v1/conversations/analytics` | Scoped metrics, trend, breakdowns and attention list |
| `GET /v1/conversations/:id` | Conversation metadata, cost coverage and capabilities |
| `GET /v1/conversations/:id/messages` | Customer-visible transcript, delivery state and attachments |
| `PATCH /v1/conversations/:id/review` | `{ flagged?: boolean, reviewed?: boolean }` |
| `POST /v1/conversations/:id/archive` | Archive from operator view |
| `POST /v1/conversations/:id/restore` | Restore to operator view |

List and analytics accept the same filters: `agentId`, `channelKind`,
`channelId`, `from`, `to` (half-open UTC timestamps), `status`
(`active`/`paused_handoff`), `deliveryFailed`, `awaitingResponse`, `unanswered`,
`flagged`, `review` (`reviewed`/`needs_review`), `archived`
(`active`/`archived`/`all`, default `active`), `q` (search), and `attention`.
`groupBy` (`day`/`hour`) applies only to analytics. Search is bounded to 200
characters and covers agent/channel names, the session title and customer-visible
message content.

List cursors are opaque keyset positions over `(last activity, conversation id)`.
Transcript cursors are sequence values using `before` (older) or `after` (newer).

## Transcript projection

Only customer-visible transcript rows (`ui_visible = true`, `role in ('user',
'assistant')`) with non-empty text or fetched attachments are returned. Hidden
prompts, tool rows, assistant tool-call turns, system messages, internal
reasoning and raw provider payloads are excluded. Text is secret-redacted.

Participant labels are derived from the channel kind plus a short hash of the
tenant/channel/peer tuple; raw peer identifiers and provider sender labels are
never returned. Channel attachment metadata comes only from recorded provider
events; unsafe URL schemes and embedded credentials are stripped.

Delivery state is evidence-based:

- Website replies are reported as `generated` from committed transcripts and run
  state. No read receipt or delivery guarantee is implied.
- External messaging replies aggregate recorded outbound delivery events.
  `failed`/`dead` after retries is failed; a mix of failed and sent parts is
  `partial`; pending rows are `pending`; receipts advance to `sent`, `delivered`
  or `read`.
- A completed run without outbound delivery rows is `generated` (the reply was
  produced but no send is recorded). Failed/cancelled runs without delivery rows
  are `failed`.

Duplicate webhook events and repeated delivery attempts do not create duplicate
messages.

## Metrics

Unanswered uses a five-minute threshold (`CONVERSATION_UNANSWERED_THRESHOLD_MS`).
Awaiting response means the latest customer message has no successful assistant
reply after it.

| Metric | Definition |
| --- | --- |
| `conversations` | Distinct conversations with customer-visible activity in the selected interval |
| `newConversations` | Conversations created in the selected interval |
| `messages` | Deduplicated customer-visible messages with activity in the interval |
| `knownChannelParticipants` | Distinct channel connection plus external peer pairs |
| `medianFirstResponseMs` | Median time from first accepted customer message to first generated website reply or first sent/delivered/read external reply, for conversations created in the interval |
| `awaitingResponse` / `unanswered` | Current-state attention counts within the selected conversation cohort |
| `failedDeliveries` | Outbound messages whose current terminal delivery state is failed/dead within the interval |
| `flagged` / `needsReview` | Current review state within the cohort |
| Recorded cost | Sum of `usage_cost_records` for runs in the interval; missing run cost is reported as incomplete coverage, never zero |

Charts cover volume over time, channel distribution, agent comparison and
busiest weekday/hour buckets (UTC). Conversation detail also reports lifetime
recorded run cost and how many runs have cost records.

## Review and archive semantics

- Flagging records `flagged`, `flagged_at` and `flagged_by`.
- Marking reviewed records the latest customer-visible user message sequence
  and message id as a watermark. `needsReview` is true when the latest customer
  message sequence is newer than the watermark.
- Archiving sets `archived_at` / `archived_by` on the conversation only. It does
  not delete history, change session archive state, stop automation or send
  replies.
- New customer message activity after `archived_at` makes the conversation
  effectively active again and invalidates review freshness without deleting the
  earlier review timestamp or audit records.
- Mutations write existing `audit_log` entries with actions
  `conversation.flag`, `conversation.review`, `conversation.archive` and
  `conversation.restore`.

## Rollout and rollback

1. Apply additive migration `0084_conversation_management`.
2. Deploy the Agent Server API with the `/v1/conversations` routes.
3. Deploy the Nexus UI that exposes Conversations.

Older Nexus clients ignore the additive columns and routes. Older Agent Servers
return 404 for the conversation routes; Nexus surfaces a clear server-upgrade
message instead of negotiating a separate compatibility protocol.

Roll back Nexus UI exposure first if needed. The API and migration are additive,
so they can remain while the UI is rolled back. Preserve conversation messages,
review state and audit history; dropping the additive columns is a later
destructive decision and is not part of a normal rollback. Production
deployment remains a separate release action.

## Known limitations

- Analytics is evaluated on the selected Agent Server only; federated search
  across paired servers is deferred.
- No process flow or settings UI exists for the unanswered threshold.
- Cost coverage reflects only `usage_cost_records`; provider-billed charges are
  not mixed into conversation cost.
- Website receipts are not claimed, and historical first-response timings
  depend on recorded message/delivery timestamps.
