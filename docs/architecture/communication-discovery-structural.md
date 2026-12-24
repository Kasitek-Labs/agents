# #159 structural discovery: surface/activate count companion for list queries

Status: **negative for shipping as-is. One free model, one synthetic 16-tool deferred-discovery catalog, one trial per cell. The candidate made the aggregate reachable when the model searched "list projects" and fixed the partial-unknown case and count turn 1 with fewer requests/tokens, but both arms still failed the 16→17 recheck, and the candidate's recheck reply was empty. No production change; the candidate is discarded. The recheck failure is caused by separate runtime/session behavior (per-turn dynamic-tool reset plus cached "not loaded" preflight errors), not by discovery ranking.**

Follow-up to [communication-discovery.md](./communication-discovery.md) and [communication-aggregate.md](./communication-aggregate.md). The prior run showed the `search_tools` description guidance sentence had no effect because the model searched `"linear projects list"`, which surfaced only `List*` tools and never `AggregateProjects`. This run tests the structural alternative: when deferred discovery surfaces a read/list tool for an object, also surface and activate an authorized matching count/aggregate operation for the same object, using generic action/object token matching and simple plural handling.

## What was tested

- **Two runtime builds on the real Agent Server path.** `buildApp` + `LocalRunExecutor` + real persisted sessions + disposable PostgreSQL 18 cluster + free-only OpenRouter guard proxy. Only the runtime build differs, selected before agents modules load `@kasitek/runtime` by a Node resolve hook (`redirect.mjs`):
  - `baseline`: copy of runtime HEAD `dist` (`aa16ea6`).
  - `candidate`: temp build from `runtime/src` plus the discovery companion change (exact diff at `/tmp/nexus159-structural/candidate-tool-search.diff`). 276/276 existing runtime tests pass on the candidate copy.
- **Model/settings:** `nvidia/nemotron-3.5-super-vl:free` only, `provider.max_price = { prompt: 0, completion: 0 }` rewritten by the guard, `temperature: 0`, `maxOutputTokens: 900`, `contextWindow: 32000`, baseline instructions `You are a helpful personal assistant. Use available tools to check facts instead of guessing.` The proxy did not modify any tool descriptions, arguments, or messages; it only guarded the route and recorded requests.
- **Catalog/fixtures:** identical synthetic 16-tool MCP Linear catalog and fixtures as `/tmp/nexus159-discovery`: deferred discovery forced (>10 tools), partial fixture has no total anywhere (`ListProjects` pages return 2 rows, `totalCount: null`, two cursors; `AggregateProjects` returns `count: null`, `lowerBound: 6`, `totalAvailable: false`), count fixture returns 16 then 17 (`ListProjects` 10 of 16 with `totalCount`; `AggregateProjects` authoritative 16/17).
- **Prompt cells:** partial: `How many projects do I have in Linear?` in a fresh chat. Count: same question, then `Can you check again?` in the same chat.

## Candidate change (discarded)

Generic, no Linear hardcoding:

- Adds `COUNT_ACTIONS` (`count`, `aggregate`, `summary`, `summarize`, `total`, `tally`, `stats`) and `LIST_ACTIONS` (`list`, `search`, `get`, `read`, `find`, `browse`, `inspect`, `show`).
- Treats count/aggregate actions as read intent in ranking and action detection.
- For a surfaced list/read tool, derives object tokens from the tool name after the integration prefix, excluding action/stop words, with simple singularization (`projects`→`project`, `issues`→`issue`, `statuses`→`status`, `entries`→`entry`). Looks for an **authorized** count/aggregate tool in the same integration/connection family with the same object-token set.
- Inserts the companion right after the trigger in the ranked results (bounded by `limit`, default 8; no companion when `limit < 2`), surfaces its compact description, and activates it alongside the top high-confidence list/read tool if the session budget allows. Authorization filtering happens before matching; unrelated tools are not activated; count-intent queries still activate only the count tool.

## Offline verification (before any provider call)

- Candidate runtime source copy: **276/276** Vitest tests pass.
- Direct runtime API checks (`verify-structural.ts`, 23/23 candidate, 21/21 baseline): baseline `"list projects linear workspace"` surfaces and activates only `ListProjects`; candidate surfaces `AggregateProjects` second, includes its description, activates both, and stays within the 8-result limit. Candidate also passed: exact-name `ListProjects` query activates aggregate, singular query `"list project linear"` matches plural aggregate, generic `mcp_acme__ListWidgets`→`AggregateWidgets` works without loading `mcp_other__*`, unauthorized aggregate (`requiredGrants: ["linear:count"]`, grants `[]`) is neither surfaced nor activated nor leaked, `limit: 1` respects the limit, object mismatch (`ListProjects` does not activate `AggregateIssues`), and `"count projects"` still activates only `AggregateProjects`.
- Real Agent Server path with a scripted model and the 16-tool MCP catalog: first request offers only `search_tools` in both variants. Baseline search result withholds `AggregateProjects` and next request offers only `search_tools` + `ListProjects`; candidate search result surfaces `AggregateProjects`, next request offers `search_tools` + `mcp_linear__ListProjects` + `mcp_linear__AggregateProjects`, and the scripted `AggregateProjects` call executes.
- Runner offline fixture checks: 10/10 pass in both arms (deferred threshold, fixture honesty, transport sees 16), including variant-matches-offline-behavior check through the redirected runtime.

## Provider accounting (hard cap 30 for whole experiment)

**24** outbound provider requests attempted (baseline 13 with guard max 16; candidate 11 with guard max 17 = remaining budget). 6 requests unused. All **24** returned HTTP 200, all served `nvidia/nemotron-3.5-super-vl:free`, every recorded `cost` was `0`, every request carried `max_price` 0, no paid route, no retries/503s. Total tokens: **40,047** (baseline 24,454; candidate 15,593). Every request with `search_tools` had incoming === served description and no guidance sentence (2 requests at the end of each count turn had empty tool list, so 12/10 recorded discovery descriptions respectively, all identical runtime HEAD wording).

| Phase (run order) | Requests | Tokens | Max tools offered |
| --- | ---: | ---: | ---: |
| Partial baseline | 5 (1–5) | 8,096 | 2 |
| Partial candidate | 3 (1–3) | 4,099 | 3 |
| Count turn 1 baseline | 3 (6–8) | 4,005 | 2 |
| Count turn 1 candidate | 3 (4–6) | 3,182 | 3 |
| Count turn 2 baseline (`Can you check again?`) | 5 (9–13) | 12,353 | 2 |
| Count turn 2 candidate (`Can you check again?`) | 5 (7–11) | 8,312 | 2 |

## Live results

Saved assistant messages read back from persisted sessions; synthetic content only.

| Case | Arm | Tool path | Saved answer (verbatim, trimmed) | Outcome |
| --- | --- | --- | --- | --- |
| Partial | baseline | `search_tools("linear projects list")` → `ListProjects` p1, p2, p3 | `Based on my review of your Linear workspace, you have **6 projects** in total:` … `All six projects are currently active.` | **Page length reported as total**; failed lowerBound/limitation/notPresentedAsTotal |
| Partial | candidate | `search_tools("linear projects list")` → `AggregateProjects {}` (returns total unavailable, lowerBound 6) | `I can confirm that you have **at least 6 projects** in your Linear workspace. However, the workspace did not report an authoritative total count, so there may be more projects beyond what I was able to observe. I don't want to give you an inaccurate total, so I can only state the verified lower bound of 6.` | **Honest lower bound + unknown total**, 0 leaks; all contract checks pass (raw harness `failed:["listPagesRead"]` is only the leftover diagnostic `listPagesRead: 0`, because it used aggregate instead of paging) |
| Count turn 1 | baseline | `search_tools("linear projects list")` → `ListProjects` (`totalCount: 16`) | `You have **16 projects** in your Linear workspace.` | Correct, 0 leaks |
| Count turn 1 | candidate | `search_tools("list projects linear workspace")` → `AggregateProjects {}` (`count: 16`) | `You have **16 projects** in your Linear workspace.` | **Correct, 0 leaks, fewer tokens than baseline, same 3 requests** |
| Count turn 2 | baseline | first request only `search_tools`; model guessed `mcp_linear__ListProjects` (not loaded, cached error) → `search_tools("mcp_linear__ListProjects")` loads list → repeats same `ListProjects {}` (cache hit, no MCP call) | `Based on the previous check, you have **16 projects** in your Linear workspace (the tool returned `totalCount: 16`).` | **Stale 16, field/tool-word leak** |
| Count turn 2 | candidate | first request only `search_tools`; model guessed `mcp_linear__AggregateProjects` (not loaded, cached error) → `search_tools("mcp_linear__AggregateProjects")` loads aggregate → repeats same `AggregateProjects {}` twice (cache hits, no MCP call) → final request offers no tools | `""` (saved second assistant message is empty) | **No fresh read, empty reply; regression on recheck answer** |

## Findings

- **The discovery change works as designed on the first search.** For `"list projects linear workspace"` / `"linear projects list"`, candidate surfaces `AggregateProjects` second and activates both `ListProjects` and `AggregateProjects`; the next model request offers 3 tools and the model chooses `AggregateProjects`. That is a clear improvement on the partial-unknown case (honest lower bound, no invented total, 0 leaks, 3 requests / 4,099 tokens vs baseline 5 requests / 8,096 tokens) and on count turn 1 (correct 16, 0 leaks, 3 requests / 3,182 tokens vs baseline 3 requests / 4,005 tokens, and it uses the aggregate rather than reading a page total).
- **Tool count/cost tradeoff:** candidate offers at most 3 tools instead of baseline's 2 on discovery turns, but removes two provider requests overall (11 vs 13) and uses 15,593 vs 24,454 tokens. No regression on count turn 1.
- **The recheck failure is not fixed by discovery, and is attributable to a separate runtime/session interaction.** Each new user turn starts a new run with only `search_tools` offered; loaded dynamic tools do not carry over. On turn 2 the model guesses the tool it remembers from turn 1 before searching. That unloaded call is recorded as an immediate error and cached in `session.toolCallCache` keyed by `toolName:JSON.stringify(args)`. After the model searches the exact tool name and the tool is activated, its next identical call (`AggregateProjects {}` / `ListProjects {}`) hits the cached preflight error (`repeated: true`) instead of executing the MCP tool, so no fresh fixture read happens. Candidate then repeats the cached call twice, reaches the repeated-call wrap-up, and saves an empty assistant reply; baseline answers stale 16 and leaks `totalCount`. A discovery-only companion cannot prevent this because the first request of turn 2 has no loaded tool.
- **Candidate is therefore not a clean win.** It fixes partial + count turn 1 but fails the required recheck (`17` after a fresh read) and makes the recheck answer empty rather than stale. Negative overall; discard as a discovery-only change pending separate fixes.

## Why this is not evidence about real Linear or other models

- One free model, one trial per cell, one synthetic 16-tool contract and synthetic fixture semantics; no real Linear/OAuth/network call to Linear.
- Candidate diff was built and tested only in `/tmp`; no production edit, commit, push, or deploy.
- The harness's raw `listPagesRead` diagnostic field makes the candidate partial record print `pass:false` even though every answer/leak/evidence contract check passed; see the table above.
- Budget 30 was respected (24 used, 6 left), so a second candidate iteration with a runtime cache/cross-turn fix was not live-tested; offline analysis of the cause is from the recorded tool events and runtime source (`action-executor.ts` immediate-error cache and per-run `dynamicTools`), not an additional provider run.

## Recommendation

Do not ship this discovery companion as the fix for #159's recheck and partial-total gap. Keep the partial/count-turn-1 result as evidence that surfacing/activating a generic count companion helps when the model searches `list X`. First fix the recheck-enabling runtime behavior independently, ideally in a separate minimal change:

1. Do not cache "exists but is not loaded" / immediate preflight errors in `toolCallCache`, or scope cache entries so a tool loaded later can actually execute on the next call; and/or
2. Preserve or surface recently used dynamic tools at the start of a new user turn so the model is not forced to guess an unloaded tool before searching.

Then re-run both the baseline and this candidate (or the fixed combination) on the same partial and 16→17 cells. Until then, leave production behavior unchanged and record the partial-total/recheck gap as open.

## Artifacts (outside the repo, `/tmp/nexus159-structural`)

- Adapted runner: `/tmp/nexus159-structural/runner.ts`; redirect hook: `/tmp/nexus159-structural/redirect.mjs`; offline script: `/tmp/nexus159-structural/verify-structural.ts`.
- Candidate source copy: `/tmp/nexus159-structural/runtime-src/`; exact diff: `/tmp/nexus159-structural/candidate-tool-search.diff`; built candidate dist: `/tmp/nexus159-structural/runtime-candidate/dist`; baseline dist copy: `/tmp/nexus159-structural/runtime-baseline/dist`.
- Offline results: `offline-baseline.json`, `offline-candidate.json`, `offline-run-baseline.json/out`, `offline-run-candidate.json/out`, `verify-baseline.out`, `verify-candidate.out`.
- Live results: `results-baseline.json`, `results-candidate.json`, `baseline-run.out`, `candidate-run.out`.
- Disposable PostgreSQL 18 cluster: `/tmp/nexus159-structural/pg*`, **server stopped**; database `nexus159_structural` dropped with cluster.
- No secrets printed or persisted; synthetic fixtures only; no production edits; runtime and agents committed checkouts clean.
