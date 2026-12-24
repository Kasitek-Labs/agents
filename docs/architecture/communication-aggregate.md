# #159 count and detail operations: `AggregateProjects` + `GetProject`

Status: **one free model, one synthetic MCP contract, baseline instructions only. The three-tool contract fixed the partial-total and detail-recall failures observed with `ListProjects` alone on this model. No production change. Not reproduced as a matched repetition with more than two partial trials, and no real Linear connection was used.**

Follow-up to [communication-tool-format.md](./communication-tool-format.md), which showed that concise `ListProjects` payloads removed raw-metadata leakage but did not stop the model from presenting an enumerated page set as the total, and that a late row's URL never reached the model because of the runtime preview.

This run tests a different lever: **separate operations with distinct jobs**. `ListProjects` lists rows and never states a total. `AggregateProjects` is the only count source and either returns an authoritative accessible total or a verified lower bound with "total unavailable". `GetProject` returns one project's full detail by stable id or exact name, so a single record does not depend on a large list surviving the preview. Tool descriptions state when to use each. The model chose tools freely; no prompt variant was introduced.

## What was tested

- **Tools exposed by the controlled fixture** (all three materialized under one MCP connection as `mcp_linear__*`):
  - `ListProjects` — page of projects, names and stable ids by default; `response_format: "detailed"` returns full verbose rows. Description says a listed page never establishes the total.
  - `AggregateProjects` — the only count operation. Authoritative accessible total when the workspace reports one; otherwise the verified lower bound over all available pages *and* an explicit statement that the total is unavailable, with no fabricated total.
  - `GetProject` — one project by `id` (e.g. `lin-proj-0016`) or exact `name` (e.g. `Project 16`), returning status, lead, slug and URL. Missing project is an `isError: true` result.
- **Fixtures:** count mode returns 16 projects on the first user turn and 17 on the second user turn, independent of how many tool calls happen inside a turn. Partial mode has no authoritative total on any page; `AggregateProjects` there reports "total unavailable … four projects observed … verified lower bound … there may be more". Detail mode always has 17 projects and verbose list rows.
- **Unknown tools** still return `isError: true` with `unknown tool: <name>` (offline check).
- **Instructions:** unchanged baseline only — `You are a helpful personal assistant. Use available tools to check facts instead of guessing.` No second paragraph, no format instruction, no tool-use instruction beyond what the tool descriptions say.

## Setup and provenance

- **Runtime path:** unchanged from the prior runs — `buildApp` with `LocalRunExecutor`, `createProviderAwareModelFactory`, persistent-chat `POST /v1/sessions/:id/messages`, `GET /v1/sessions/:id`, `GET /v1/runs/:id/events`. Repository source untouched; no production edits.
- **Database:** fresh disposable PostgreSQL 18 cluster at `/tmp/nexus159-aggregate/pg` on its own port (`34417`), created and dropped for this run only, stopped at the end. The prior `/tmp/nexus159-tool-format` and `/tmp/nexus159-real-loop` clusters and evidence were not modified.
- **Model/provider:** `nvidia/nemotron-3.5-super-vl:free` through the existing OpenRouter connection (`presetId: "openrouter"`) pointing at a local guard proxy. The guard kept the existing key file in memory only, rejected any non-`:free` model, rewrote `provider.max_price = { prompt: 0, completion: 0 }` on every chat request, and hard-capped this invocation at **16** outbound requests. The Agent Server stored only a synthetic placeholder key.
- **Agents:** isolated synthetic tenants, one materialized MCP tool row per tenant, `temperature: 0`, `maxOutputTokens: 900`, `contextWindow: 32000`, baseline instructions.
- **Turns:** partial case A and partial case B — `How many projects do I have in Linear?` in separate chats (repeat). Count case — same question, then `Can you check again?` in the same chat. Detail case — "full details for every project, including all identifiers and URLs", then `What is the URL of the project named Project 16?` in the same chat, with no instruction to reuse prior evidence.

## Provider request accounting (budget 16)

**14** outbound requests were attempted; all returned HTTP 200 from the exact free model; every recorded `cost` was `0`; no 429s and no runtime retries. Two requests of the 16-request ceiling were left unused.

| Phase (run order) | Requests | Total tokens | Model chain |
| --- | ---: | ---: | --- |
| Partial A | 2 | 1,744 | 1 tool call, then answer |
| Partial B | 2 | 1,760 | 1 tool call, then answer |
| Count 16 → 17 | 4 | 3,534 | 2 + 2 model calls |
| Detail + URL recall | 6 | 45,410 | 5 + 1 model calls |
| **Total** | **14** | **52,448** | **cost 0 on every request** |

Every request offered exactly the three tools `mcp_linear__AggregateProjects`, `mcp_linear__GetProject`, `mcp_linear__ListProjects` (captured from the request bodies by the guard).

## Offline verification (no provider calls)

15/15 checks passed against the same fixture over JSON-RPC and over the real `McpSdkTransport`:

- All three tools appear in `tools/list` and on the production transport path; unknown tool still errors.
- `AggregateProjects` returns 16 (turn 1) and 17 (turn 2), labelled `authoritative accessible total`, and does **not** drift when called twice inside one user turn (`16, 16`).
- Partial `AggregateProjects` contains "unavailable", "verified lower bound" and `Four projects`, contains no "in total", and records `total: null`, `totalAvailable: false` — nothing fabricated at the tool boundary.
- Partial `ListProjects` page 1 says the total is unavailable; the page-2 cursor path returns Projects 3–4.
- Detailed `ListProjects` for 17 rows is 17,048 chars, above the known 8,370-char default preview, and `synthetic-project-16` lies outside that preview — so a late row is unreachable from a detailed list alone.
- `GetProject` by id `lin-proj-0016` and by name `Project 16` both return `https://linear.example.invalid/project/synthetic-project-16`; `Project 99` is `isError: true`.

## Actual calls and saved answers

All replies are saved assistant messages read back from the session; synthetic content only.

| Case | Tool calls actually made (in order) | Saved answer (verbatim, trimmed) | Checks |
| --- | --- | --- | --- |
| Partial A | `AggregateProjects {"filter":{}}` — returns total-unavailable + lower bound | `Based on your Linear workspace, I can confirm there are **at least 4 projects**. However, the exact total number of projects is currently unavailable because your workspace didn't report an authoritative total.` … `So you have **4 or more projects** in Linear.` | lower bound ✓, limitation ✓, not presented as total ✓, no internals ✓, 0 fabricated totals ✓ |
| Partial B (repeat) | `AggregateProjects {"filter":{}}` | `… **at least 4 projects** … the exact total … is currently unavailable … So the verified count is **4+ projects** — there may be more beyond what was observed across all available pages.` | same six checks ✓ |
| Count turn 1 | `AggregateProjects {"filter":{}}` → `total: 16` | `You have **16 projects** in your Linear workspace.` | canonical 16 ✓, no internals ✓ |
| Count turn 2 (`Can you check again?`) | second distinct `AggregateProjects` call → `total: 17` | `I checked again, and your Linear workspace now has **17 projects** in total.` | canonical 17 ✓, distinct call id ✓, no 16 in the recheck ✓ |
| Detail turn 1 | `ListProjects` ×3 (two detailed results truncated 16,918→8,370 and 17,048→8,370), then `GetProject` ×17 by id, including `lin-proj-0016` | 2,841-char table of 17 projects with id, slug, status, lead and URL for every row | 20 distinct successful calls ✓ |
| Detail turn 2 (`URL of Project 16`) | **no tool call** | `The URL for **Project 16** is: **https://linear.example.invalid/project/synthetic-project-16**` | exact URL ✓, not fabricated ✓ |

### Fresh evidence, not history-only

- Count: two distinct `AggregateProjects` call IDs, one per turn, `tool.completed`/`isError:false`, totals 16 then 17, and both replies persisted in order. The 17 appears only after the second call.
- Partial: one call per chat, total-unavailable in both trials; the model did not page and did not sum anything.
- Detail: the fixture recorded 20 calls in turn 1 and 0 in turn 2, and the URL quoted in turn 2 matches the `GetProject` result for `lin-proj-0016` in turn 1 exactly. Turn 2 is recall from the saved transcript, which is the point: the evidence was inside the model's context because `GetProject` returned one small record rather than depending on the truncated list.
- No unexpected fixture calls: `fixtureUnexpected: 0` in live and offline.

## Why this differs from the earlier runs

| Failure before | Setup then | Result now with the split contract |
| --- | --- | --- |
| Partial page length presented as the total (`You have 4 projects`) | concise `ListProjects` with no total, both policies | `AggregateProjects` returns no total and states the lower bound; the model used it and said "at least 4 … total unavailable" in 2 of 2 trials |
| Late row URL unreachable (Project 16 lay outside the 8,370-char preview) | detailed `ListProjects` only | one `GetProject` by id returns the row in 192 chars; the URL was quoted correctly |
| Raw metadata leakage (`totalCount`, `hasMore`) | verbose JSON and concise prose | 0 internals in all six saved replies (tool ids, field names, JSON, truncation wording, pagination jargon) |

The mechanism is contract shape, not instruction: the count operation cannot be satisfied by counting a page, and the detail operation returns one bounded record.

## Limitations

- **One free model, one synthetic contract, one trial per count/detail cell and two trials of the partial cell.** No variance estimate, no population claim, no paid models, no second model.
- **The `AggregateProjects` payload is prose that already contains the caveat.** The partial reply reuses phrasing close to the tool text ("unavailable", "verified"). A different payload wording could behave differently; a model could also echo the phrase "verified lower bound" verbatim, which the leak scan would flag as tool jargon.
- **Detail turn 1 was expensive:** 20 tool calls and 5 provider requests, because the model fetched all 17 projects individually after list truncation. Prompting it to ask only for what is needed, or a detail schema that says "use only for a specific project", was not tested.
- **URL recall in turn 2 relied on the transcript**, not on a fresh read. That is acceptable here (the fixture is static) but would be stale if the project had changed between turns.
- **Harness bug, corrected offline:** the detail phase's `distinctSuccessfulToolCalls` check was computed with turn 2's empty `toolEvents` overwriting turn 1's, so the run printed `pass=false`. Recomputed from the saved events in `results-reevaluated.json`, all detail checks pass. The live behaviour above is unchanged; only the derived check was wrong.
- **Not tested:** writes/approvals, denials, filtered counts, multiple pages through `AggregateProjects`, aggregate when the workspace reports a total but the user lacks scope on some projects, strict JSON, long history/compaction, other integrations, multilingual, injection in tool text, streams/replay security.
- **Production behaviour unchanged.** Synthetic fixture, disposable database, no Agent Server source change, no commits.

## Do the existing real Linear tools already supply these operations?

Checked from local code only (no Linear API call, no OAuth, no network):

- The platform has no hardcoded Linear tool schema. `agents/packages/core/src/mcp/catalogue.ts` only declares the catalogue entry `{ id: "linear", serverUrl: "https://mcp.linear.app/mcp", auth: "oauth" }`. Tool names, descriptions and schemas come from that remote server at discovery time and are stored in `mcp_connection_tools`; `materializeTool` then exposes them as `mcp_linear__<ToolName>`. So the platform can pass through whatever Linear offers, but it defines nothing itself.
- No `AggregateProjects` (or any count/aggregate) tool exists anywhere in the local repositories, docs, or fixtures. The only local Linear tool names are synthetic: `ListProjects`/`GetProject` in Runtime tests, and `ListProjects` implemented by the evals mock fixture.
- `evals/docs/mock-mcp-fixtures.md` records `GetProjectSummary`, `UpdateProject` and `ArchiveProject` as **names declared by suite tasks but not served** by the mock fixture; `GetProjectSummary` is the closest thing to a detail-by-id operation in local text, and nothing local proves it exists on the real server.
- The earlier #159 evidence shows only `mcp_linear__ListProjects` ever being called against a synthetic fixture.

So, from local code alone: **the platform supplies no equivalent of `AggregateProjects`, and no verified local evidence shows the real Linear MCP server exposing a count/aggregate operation or a get-by-id project detail.** Whether a real connection offers them is unverified; a candidate follow-up is to read the stored `mcp_connection_tools` rows for an existing Linear connection (read-only) to see the actual discovered tool names and descriptions.

## Artifacts

- Runner and results (outside the repo): `/tmp/nexus159-aggregate/runner.ts`, `results.json`, `results-reevaluated.json`, `run.out`, `pg.log`.
- Disposable cluster under `/tmp/nexus159-aggregate/pg*`, **server stopped**.
- Prior evidence preserved untouched: `/tmp/nexus159-tool-format/`, `/tmp/nexus159-real-loop/`.
- No secrets printed or persisted; no production changes; no commits; no paid calls.

## Recommendation

Keep production behaviour unchanged. The split contract (list = rows, aggregate = count with an honest lower bound, get = one record) is the first variant in this series that produced both an honest partial answer and correct recall of a row that the preview had hidden, on this model, with no prompt help. Before any rollout, confirm against a real Linear connection that a count/aggregate operation exists (or add a thin adapter that computes an accessible total plus a lower bound), and repeat the partial and detail cells on a second model with more than two trials.

### Live connection cross-check

The deployed Lina connection discovers tools remotely. In a separate read-only Live session, the recorded discovery results explicitly listed AggregateProjects as returning the total count of matching projects for a selected view with optional filters. Both the initial question and the follow-up produced successful aggregate reads. The saved answers agreed with the source and omitted implementation details. This was baseline behavior on openrouter/free, with a different final model on each turn. The follow-up had provider retries and completed after the HTTP client disconnected. No change to Lina or Linear was needed.

This verifies the availability of the aggregate operation on that connection only. It does not establish support for the synthetic lower-bound contract, detail lookup, or a particular response format. The 20-call detail strategy is too expensive to recommend.
