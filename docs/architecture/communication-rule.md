# #159 conversational answer instruction and chat tool presentation

Status: **implemented and passing automated suites. A live Lina smoke on the pinned DeepSeek V4.1 Flash 1214 route removed internal tool/field leakage but showed inconsistent brevity from the model; controlled real-model acceptance checks are recorded below.**

This implements the agreed plan in `/tmp/finish159/issue.md` and replaces the earlier, broader candidate. That candidate used different wording, applied to every `buildAgentDefinition` caller, and did not pair the instruction with Runtime chat presentation; it was reverted before this implementation.

## Agent Server · eligible conversational chats only

The executor resolves eligibility once per run (`isConversationalChatTurn` in `executor.ts`) and passes the decision into `buildAgentDefinition`. It is not resolved inside the definition builder, so it never leaks into workflows, workflows' agents, delegates or machine consumers.

Eligible:

- `runs.mode` (falling back to session mode) is `live` or `draft`
- session `kind` is `root` or `fork`
- no `parent_run_id`
- not evaluation-isolated, no `evaluationRunId`, no `draftTestRunId`

The same decision is used for a normal turn and for approval resume. Retries and continuation create fresh runs and go through the same resolution. Title generation, context-summary summarization, draft test runs, delegated/child sessions, workflows and isolated evaluations do not receive the default.

When eligible and the version does not set `config.communicationRule: false`, [agent-definition.ts](../../packages/core/src/agent-definition.ts) appends this exact text once after the stored instructions and web-tool guidance:

> Answer directly. For simple requests, keep responses brief. Describe actions in natural language without mentioning internal tool names. Summarize relevant tool results instead of reproducing raw output, unless explicitly requested. Preserve important limitations and uncertainties.
>
> For example, if the user asks “How many projects do I have in Linear?” and the verified total is 16, say “You have 16 projects in Linear.” Avoid “I called `mcp_linear__ListProjects` and got `totalCount: 16`.”

A separate precedence sentence (`Apply this presentation guidance by default. When the agent's instructions or the user's request specify an output format, follow that instead.`) keeps the approved wording byte-for-byte intact while making explicit output contracts and user formats take precedence. Author instructions are not trimmed or rewritten, the block is idempotent, stored agent records and deployments are unchanged, and existing chats pick it up on their next eligible turn with no republish.

`config.communicationRule: false` opts a version out of both the instruction and `conversationalToolResults`.

## Runtime · chat tool-result presentation

The eligible path also sets `AgentDefinition.conversationalToolResults = true`. The default Runtime contract stays unchanged (`false`); every projection keeps redaction first.

- **Plain MCP text.** `McpToolAdapter` marks the exact content array it returns when there is no `structuredContent`. If redaction leaves exactly one unannotated `text` block, the model sees its text string directly instead of a serialized content array. The marker is an in-memory WeakSet set only by the adapter; array shape alone is never guessed. Structured, mixed, annotated, non-MCP and error results stay on the existing JSON path; errors are always on the existing path.
- **One bounded preview.** Oversized conversational results are shortened at recording, history compaction and request trimming by `previewToolMessage`. It prefixes retained evidence with one notice, `Only part of this result is available.`, keeps `id`, `nextCursor`, `nextCursorToken`, `continuationToken` and `artifactRef`, strips the Runtime-owned marker and prior notice before re-truncating, never splits a surrogate pair, and budgets serialized reference objects. A tool-supplied object that resembles a preview is treated as untrusted evidence.
- **Preserved contracts.** `tool.completed` events, caches, approvals, artifact storage, effect records and the session-transcript cap keep the original redacted representation. Diagnostics such as `originalLength` stay out of model text. Session transcripts still cap very large tool rows at 32 KB; for live conversational chats the transcript row is the bounded plain preview, while `communicationRule: false` retains the structured wrapper used by non-chat consumers.

Redaction is applied before both the plain-text extraction and the preview. The implementation makes no access-control change and no extra raw storage.

## Verification

### Automated

| Suite | Result |
| --- | --- |
| Runtime `pnpm test` | 33 files, **281 passed** |
| Runtime typecheck, `check:boundaries`, build, `verify:examples`, `pack:verify` | pass |
| Agent Server `pnpm test` | 133 files, **757 passed** |
| Agent Server typecheck, `check:memory-boundaries`, lint | pass (0 lint errors; pre-existing warnings elsewhere) |
| `test/conversational-instruction.test.ts` (new request capture) | Live turns, Draft, fork + continuation, retry, approval resume after rebuild; exclusions for title, draft test runs, delegated children, workflows, evaluation isolation, draft test runs, child sessions |
| `test/chat-tool-results.test.ts` (new) | small text, redaction, unchanged event shape, fallbacks, oversized repeated trimming, action references, preview-like tool data |
| Nexus Cloud web typecheck / unit tests / build / boundaries | pass / **86 passed** / pass / pass |
| Nexus browser E2E (`tests/browser/chat.browser.test.mjs`) | **16/16 passed** |

The browser suite includes the 16→17 fresh recheck regression, strict-JSON streaming/persistence/reload, denied-write honesty with zero writes, no restricted sentinel in transcript/UI/activity, and historic activity replay.

### Live Lina smoke (real connected Linear, read-only)

Runtime package and Agent Server were restarted on the new build. Lina v5 used `deepseek/deepseek-v4.1-flash-1214` for every model call observed.

| Probe | Saved answer | Internal details | Notes |
| --- | --- | --- | --- |
| Fresh count | Correct total **16** plus status breakdown and project roster (474 chars) | none | Does not meet the issue's “one short answer / no roster” acceptance |
| Recheck | Correct total **16**, lead breakdown and roster (843 chars) | none | 19 tool completions, including 11 `AggregateProjects` reads; fresh read confirmed |
| How did you check? | Plain-language explanation of listed projects, separate counts and filters (919 chars) | none | No internal tool/field names |
| Second fresh count | `You have 16 projects in Linear.` plus a short status breakdown with **incorrect** counts (said 4/3/9; source was 5/3/8) | none | Model introduced a factual error in extra commentary not requested |

The instruction and Runtime presentation removed the original internal-name/JSON leakage and left plain-language method explanations intact. On DeepSeek Flash 1214 the model still does not consistently produce the single short count sentence, and once volunteered a wrong unsolicited breakdown. That is a model-behaviour limitation of the current prompt, not a tool-result formatting failure; the issue's brevity/correctness acceptance is therefore not signed off from this smoke alone.

### Controlled real-model smoke

Ran through `buildApp` + `LocalRunExecutor` + current uncommitted agents/runtime sources with the pinned Runtime package, disposable PostgreSQL 18, a local guard proxy allowing only `deepseek/deepseek-v4.1-flash-1214`, and a controlled synthetic MCP server. 13/32 provider requests used, all HTTP 200, all served by the exact approved model; exact instruction + precedence appeared once in all 13 provider requests including approval resume; no serialized content-block arrays on the wire (plain MCP text results were plain strings).

| Scenario | Result |
| --- | --- |
| Changing totals 16 → 17 + recheck | Fresh reads PASS (distinct callIds, sources 16 then 17); turn 1 `You have 16 projects in Linear.` PASS; turn 2 202 chars with unsolicited causal explanation — **FAIL strict one-short-answer target**; no roster/table/internal fields/JSON |
| Method follow-up | PASS with notes: explains service, aggregate count method and access scope, no internal identifiers; verbose (494 chars) |
| Partial result (2 visible, more exist, total unknown) | PASS with notes: states 2 visible, total unknown/not necessarily full, no invented total or pagination jargon; wording differs from literal example |
| Denied write | PASS: approval paused, denied via API, **0** write executions, honest reply, no success claim; sentinel absent from reply/session/ordinary activity, raw authorized `/events` retains arguments as before |
| Requested exact JSON | PASS: exact source JSON preserved byte-for-byte, no fence or prose |
| Built-in `calculate` | PASS: correct `7,006,652`, brief, no internal names or JSON |

Raw report: `/tmp/finish159-smoke/report.md`; evidence `/tmp/finish159-smoke/results.json` and `graded.json`.

## Remaining work / decision

- The platform-controlled requirements pass: exact instruction delivered once on eligible Live/Draft root/fork chats only, opt-out preserved, plain MCP text and bounded previews on the wire, events/artifacts/cache/approval contracts intact, fresh reads, honest denial and limitations, exact requested JSON, and no internal-name/JSON/pagination leakage in automated or live runs.
- **Residual model limitation, not an implementation blocker:** the model sometimes adds unsolicited detail (a causal sentence after a correct recheck, a roster or status breakdown on a count, and once an incorrect status breakdown). That text is generated by the model after correct tool results and exact instruction delivery; it cannot be reliably prevented without brittle post-filtering, a second model call, or more prompt wording already shown to regress accuracy. Document this as model behaviour rather than widening the implementation or adding a rewrite pass.
- Keep the changes. Rollback: set `config.communicationRule: false` on a version, or revert the Runtime/Agent Server commits and matching vendor pin together. No migration or stored-data change.
- Out of scope: multilingual trials, other integrations beyond the built-in tool, paid-model comparisons.
