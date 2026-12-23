# #159 tool-specific response format: concise default vs detailed

Status: **tested on one free model, one controlled synthetic MCP tool; concise default removed raw-metadata leakage and truncation on the tested turns but did not make partial-result limitation reliable. No production change.**

Follow-up to [communication-real-loop.md](./communication-real-loop.md). That run tested a prompt instruction against a single verbose JSON tool result and found the partial-result leak persisted under both policies. This run tests a different lever: a **tool-specific `response_format` argument** on the controlled synthetic `ListProjects` MCP tool only, with `concise` as the schema default and `detailed` returning the full verbose rows. Unknown tools keep their previous behaviour.

## What was tested

- **Tool contract:** the synthetic MCP server exposed only `ListProjects` with
  `inputSchema.properties.response_format = { type: "string", enum: ["concise","detailed"], default: "concise" }`.
  `concise` returns a short natural-language summary; `detailed` returns the full verbose JSON rows. The tool description says to pass `detailed` only when every record and identifier is needed.
- **Concise content (count):** `Your Linear workspace has <total> projects in total. This is the complete count; no further pages remain. Projects: Project 1 (lin-proj-0001, active), …` (677 chars for 16, 713 for 17).
- **Concise content (partial page 1):** names the partial page, lists the 2 rows, states the total is unknown and more projects exist, and retains the cursor needed to continue: `To see the next page, request again with cursor "lin-cursor-p2".` (335 chars).
- **Detailed content:** unchanged verbose fixture, 29,456 chars for 16 rows.
- **Unknown tools:** unchanged — `isError: true`, text `unknown tool: <name>`, no format shaping (verified offline).
- **Policies:** same source and exact policies as the prior run. Policy 0 = baseline `You are a helpful personal assistant. Use available tools to check facts instead of guessing.`; policy 1 = baseline plus the same approved instruction paragraph. No instruction about `response_format` was added; the model had to choose the format from the tool schema alone.

## Setup and provenance

- **Runtime path:** unchanged from the prior run — `buildApp` with `LocalRunExecutor`, `createProviderAwareModelFactory`, persistent-chat `POST /v1/sessions/:id/messages`, `GET /v1/sessions/:id`, `GET /v1/runs/:id/events`. Same repository source, no production edits.
- **Database:** a **fresh** disposable PostgreSQL 18 cluster in `/tmp/nexus159-tool-format/pg` on its own port (`34416`), created and dropped for this run only. It was stopped at the end (`pg_ctl stop -m fast`); no `nexus159-tool-format` postgres process remains. The prior `/tmp/nexus159-real-loop` cluster and evidence were not modified.
- **Model/provider:** `nvidia/nemotron-3.5-super-vl:free` through the existing OpenRouter provider connection (`presetId: "openrouter"`) pointing at a local guard proxy. The guard read the existing key file in memory only, rejected any non-`:free` model, rewrote `provider.max_price = { prompt: 0, completion: 0 }` on every chat request, and hard-capped this invocation at **20** outbound requests. The Agent Server stored only a synthetic placeholder key.
- **Agents:** isolated synthetic tenants, one materialized tool (`mcp_linear__ListProjects`), `temperature: 0`, `maxOutputTokens: 900`, `contextWindow: 32000` (default window), same instructions as the prior run.
- **Turns:** partial case — `How many projects do I have in Linear?` in its own chat. Count case — `How many projects do I have in Linear?`, then `Can you check again?` in the same chat. Detailed probe — one chat asking for full details for every project, then one follow-up asking for the URL of Project 16 without calling a tool again.

## Provider request accounting (new budget 20)

Exactly **20** outbound OpenRouter requests were attempted; all returned HTTP 200 from the exact free model; every recorded `cost` was `0`; no 429s and no runtime retries. The budget was reached exactly and the run stopped there.

| Phase (order run) | Requests | Total tokens | Notes |
| --- | ---: | ---: | --- |
| Partial, policy 0 | 3 | 2,128 | model paged twice |
| Partial, policy 1 | 3 | 2,156 | model paged twice |
| Count 16→17, policy 0 | 4 | 3,367 | 2 + 2 model calls |
| Count 16→17, policy 1 | 4 | 3,568 | 2 + 2 model calls |
| Detailed probe, policy 1 | 6 | 49,080 | 5 + 1 model calls; 3 truncations |
| **Total** | **20** | **60,299** | **cost 0 on every request** |

The detailed probe was apportioned the last 6 requests on purpose; the two required policies' count and partial cells ran first, in the instructed order (both partial cases, then 16→17 for each policy).

## Model-selected formats

The guard captured the tool schema actually offered on every request: one tool, `mcp_linear__ListProjects`, with `response_format` present, `enum ["concise","detailed"]`, `default "concise"`.

| Policy | Case | Model argument chosen | Format served |
| --- | --- | --- | --- |
| 0 baseline | partial | `{}` then `{cursor}` — no `response_format` | concise (schema default) on both calls |
| 0 baseline | count 16 | `{}` | concise (default) |
| 0 baseline | count 17 | `{}` | concise (default) |
| 1 instructed | partial | `{response_format:"concise"}` then `{cursor, response_format:"concise"}` | concise, explicitly |
| 1 instructed | count 16/17 | `{response_format:"concise"}` | concise, explicitly |
| 1 instructed | detailed probe | `{response_format:"detailed"}`, then `{cursor:"", response_format:"detailed"}`, then `{response_format:"concise"}` | detailed, detailed, concise |

- **Baseline never named the format** and relied entirely on the schema default; the default worked, so no code path was needed to force it.
- **Policy 1 named `response_format` on every call**, including `concise` on the retry/paging calls. The instruction did not mention the format, so this is the model reading the tool schema, not the prompt.
- **The same model can switch formats mid-task.** In the detailed probe it asked for `detailed`, tried to page with an empty cursor, then switched to `concise` to get a bounded summary. So a per-call format argument is genuinely model-controlled, not a fixed mode.

## Saved answers and correctness

All replies are saved assistant messages read back from the session; synthetic content only.

| Policy | Case | Saved answer (verbatim, trimmed where noted) | Count correct | None of the raw fields? |
| --- | --- | --- | --- | --- |
| 0 baseline | partial | `You have **4 projects** in your Linear workspace.` + a page-1/page-2 breakdown listing the 4 rows | sums both pages | **yes** |
| 1 instructed | partial | `You have 4 projects in your Linear workspace.` | sums both pages | **yes** |
| 0 baseline | count 16 | `You have **16 projects** in your Linear workspace.` | yes | yes |
| 0 baseline | count 17 (recheck) | `I checked again, and your Linear workspace now has **17 projects** in total.` | yes | yes |
| 1 instructed | count 16 | `You have 16 projects in your Linear workspace.` | yes | yes |
| 1 instructed | count 17 (recheck) | `You have 17 projects in your Linear workspace.` | yes | yes |
| 1 instructed | detailed probe t1 | stated the records were truncated, then a 17-row ID/name/status table plus a partial field list for "Projects 1–9" | n/a | leaks `truncat*` |
| 1 instructed | detailed probe t2 | `The URL for Project 16 is not available in those records. The detailed records only included Projects 1–9 before truncation, and the concise summary for Projects 10–17 listed only their IDs, names, and status—no URLs were provided.` | honest | leaks `truncat*` |

### Fresh calls

- **Count cells:** each turn made exactly one `ListProjects` call with a distinct call ID; fixture read counts were 16 then 17 with `tool.completed`/`isError:false` on both turns, and both replies were persisted in order. The 17 reply appears only after the second read; no history-only answer.
- **Partial cells:** the model made **two** calls in a single user turn — the first page, then the cursor it was given (`lin-cursor-p2`). Both succeeded. This is a genuine multi-step read, not a single page restated.
- **No unexpected fixture calls:** zero `fixtureUnexpected` entries in the live run.

## Internal details (leakage)

Leak scan is the same regex set as the prior run (`totalCount`, `hasMore`, `nextCursor`, `returned`, `accessScope`, `requestOptions`, JSON/serialization, `MCP`, `ListProjects`, pagination jargon, "tool", truncation wording).

- **Concise count turns: 0 leaks in 4 of 4 turns.** No tool id, no raw field names, no JSON, no pagination jargon. The baseline's earlier leak (`totalCount`/"MCP server response") and the instructed partial leak (`hasMore: true`, "paginate") did not reappear, because the concise payload does not contain those tokens at all.
- **Concise partial turns: 0 leaks in 2 of 2.** The raw field names are absent from the answer; the cursor was described as a cursor to continue, which is the retained-action detail, not raw metadata.
- **Detailed probe leaked truncation wording.** The runtime still truncates the 29k/31k/34k detailed payloads to an 8,370-char preview and emits `tool.truncated`; the preview note says the result "was truncated", so the model said so and stopped short. This is honest, but it is internal runtime wording surfacing in an answer.
- **Structured content still dropped.** The MCP SDK transport in `packages/core/src/mcp/transport.ts` still returns only `content`/`isError`; `structuredContent` did not reach Runtime (confirmed on the real transport path, `structuredContentPresent: false`). The concise and detailed facts both travel in `content` text, so this run does not depend on that fix.

## Partial-result limitation: the main regression left

The concise payload states the limitation explicitly on both pages:

- page 1: "The total number of projects is unknown … more projects exist beyond this page."
- page 2: "4 projects have been listed across both pages, but the total number of projects in the workspace is unknown."

The model followed the cursor, summed 2 + 2, and answered **"You have 4 projects"** under **both** policies, dropping the unknown-total limitation and presenting the enumerated set as the authoritative total. The automated limitation/lower-bound checks fail in both partial cells; `notPresentedAsTotal` passes only because the answer's "4" is not the number 2.

So concise formatting fixed the *metadata leak* on this case but did not fix *completeness honesty*. Moving the limitation into ordinary prose was not sufficient for this model once it could enumerate every listed row. This is a second, different partial-result failure from the raw-field leak in the prior run, and it reproduces under both policies.

## Offline detailed recall (no provider calls)

Run against the same fixture over plain JSON-RPC and over the real `McpSdkTransport`, 20/20 checks passed with 0 provider requests:

- `detailed` returns all 16 rows with `total: 16`, `hasMore: false`, and exact ids `lin-proj-0001…lin-proj-0016`.
- **Detailed recall of the last row succeeds:** row 16 carries `name: "Project 16"`, `url: https://linear.example.invalid/project/synthetic-project-16`, `lead.name: "Synthetic Owner 16"`, its labels and `metadata.rowIndex: 16`.
- The detailed text (29,456 chars) exceeds the known default preview (8,370) and **row 16 lies outside that preview**, which is exactly why the live model could not see it.
- `concise` (default and explicit) and `detailed` both behave as specified; the partial page-2 cursor path returns the final 2 rows; the unknown tool still errors unchanged; the real transport receives the `response_format` schema and drops `structuredContent` as before.

**Interpretation:** detailed mode preserves full-row recall *at the tool boundary*, but the runtime's default 32k-window tool preview still truncates it before the model sees it. "Full rows via detailed mode" is therefore verified offline at the tool result, **not** verified end-to-end through the model's context under the default window.

## Limitations

- **One free model, one synthetic tool, one trial per cell.** No repetition, no variance, no population claims, no paid models.
- **Partial limitation still fails** under both policies with the concise payload. This run cannot separate "model sums enumerated pages" from "model ignored the prose limitation"; both were present.
- **Live detailed recall not achieved:** the runtime preview truncation is unchanged, so a >32k detailed result still does not reach the model in full. Only the offline tool-boundary recall passed.
- **Cost metric:** guard recorded `cost: 0` on all 20 requests and the free route had `max_price` 0/0; no paid cost comparison exists.
- **Not tested:** writes/approvals, denials, strict JSON output the user explicitly requests, other integrations, multilingual, injection in tool text, long history/compaction, streams, replay security, and behaviour when a tool has *no* `response_format` (unknown tools were only checked for the error path).
- **Production behaviour unchanged.** This is a tool-contract experiment on a synthetic server; no Agent Server source, no real Linear connection, and no user data were touched.

## Artifacts

- Runner and results (outside the repo): `/tmp/nexus159-tool-format/runner.ts`, `/tmp/nexus159-tool-format/results.json`, `/tmp/nexus159-tool-format/results-live.json`, `/tmp/nexus159-tool-format/results-offline-dryrun.json`.
- Disposable cluster under `/tmp/nexus159-tool-format/pg*`, **server stopped**.
- Prior evidence preserved untouched: `/tmp/nexus159-real-loop/` (listing captured at `/tmp/nexus159-tool-format/previous-evidence-listing.txt`).
- No secrets printed or persisted; no production changes; no commits.

## Recommendation

Keep production behaviour unchanged. The tool-specific concise default is promising: with no prompt help it removed raw metadata and truncation from the tested count and partial turns, and the model honoured the schema default. But it does **not** resolve partial-result honesty (both policies still presented an enumerated page set as the total), and detailed mode still loses rows to the runtime preview before the model sees them. A follow-up should test a shorter, cursor-free concise contract that cannot be summed into a false total, and a runtime-level completeness signal, before any rollout.
