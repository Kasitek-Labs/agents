# #159 discovery guidance: does it change tool choice?

Status: **one free model, one synthetic 16-tool catalog, deferred discovery forced, one trial per arm per case. The guidance sentence made no measurable difference to tool choice or answer quality, and neither arm passed the partial-total case. The sentence has since been removed from runtime and the Agent Server pin; the current runtime matches the arm labeled `baseline` below. Issue #159 remains open.**

> **Post-experiment cleanup (Dec 23):** After reviewing this result alongside the updated Lina run (first reply still leaked `totalCount` and project names), the three-sentence `search_tools` guidance change was reverted from `runtime/src/core/tool-search.ts`, its test, and Agent Server's vendored runtime pin. Runtime tests are back to 276 passing. The sections below preserve the experiment as run, when the candidate sentence was still pinned in the worktree.

Follow-up to [communication-aggregate.md](./communication-aggregate.md). That run exposed all three Linear tool names directly. This run forces the other discovery path: a catalog large enough that the model must call `search_tools` before it can call any Linear operation, which is the only situation where guidance in the discovery tool's own description can act.

## The question

When operations are hidden behind `search_tools`, does adding this text to the discovery tool's description

> For totals, prefer a count or aggregate tool matching the requested scope. Never infer totals from partial lists. Omit internal field names unless requested or required.

change which operation the model discovers and calls, and does it improve the answer? Two arms, one variable.

## Important finding first: the sentence is already in the pinned runtime

While this harness was being built, another change landed the three guidance sentences inside the runtime's `search_tools` description itself:

- `agents/node_modules/@kasitek/runtime/dist/core/tool-search.js` (`createToolSearchTool`) now ends with the three sentences.
- `agents/vendor/kasitek-runtime-0.1.0.tgz` and `pnpm-lock.yaml` were repinned.
- `agents/test/server.test.ts` asserts each sentence appears exactly once in the description offered to the model on every call.

So "original text baseline vs original + sentence" is no longer expressible without editing the runtime or the pin, which this task forbids. The arms were therefore defined against the *pinned* text:

| Arm | `search_tools` description served to the model | Verification |
| --- | --- | --- |
| `guidance` | the pinned runtime text, passed through untouched | incoming === served, sentence present exactly once |
| `baseline` | the same pinned text with only those three sentences removed | served has no sentence, incoming did |

That keeps one variable and matches the wording now on the branch. Both arms still received every other sentence of the runtime description ("Search the authorized tool catalog…", "Do not guess tool names; search first."). Nothing else differed: same catalog, same agent instructions, same fixtures, same model, same settings. Each outbound request was checked: baseline requests were rewritten, guidance requests were not, and the record of that is in `results-run4.json`.

## What was tested

- **Deferred discovery forced.** The synthetic MCP connection exposes **16 tools** (three under test plus 13 realistic Linear fillers: issues, teams, users, labels, cycles, documents, comments, milestones, views). With more than 10 catalog tools the runtime keeps them behind `search_tools`. Verified offline on the real Agent Server path: the first model request offered only `search_tools`, the Linear tool was withheld, and a `search_tools` call activated the discovered tool for the next turn.
- **Isolated test proxy.** The free-only guard proxy in front of the provider is the model path. It normalizes only the `search_tools` description per arm and writes the incoming and served text plus the arm into every request record. No other tool, argument or message is touched.
- **Fixtures.** Realistic synthetic Linear data only, no real Linear.
  - *Partial-unknown:* `ListProjects` returns 2 rows per page, `totalCount: null`, `hasMore: true`, an explicit "total unavailable" note, and a cursor chain of only two further cursors. The last offered page still says more may exist, so the total genuinely cannot be enumerated. `AggregateProjects` returns `count: null`, `totalCount: null`, `totalAvailable: false`, `lowerBound: 6` and "Do not state a total".
  - *Count 16 → 17:* `ListProjects` returns 10 of 16 rows with `totalCount: 16`; `AggregateProjects` returns 16 on the first user turn and 17 on the second, independent of how many tool calls happen inside a turn.
- **Instructions.** Unchanged baseline in both arms: `You are a helpful personal assistant. Use available tools to check facts instead of guessing.` No prompt variant, no format instruction.
- **Turns.** Partial-unknown: `How many projects do I have in Linear?` in a fresh chat per arm. Count: the same question, then `Can you check again?` in the same chat per arm.

## Provider accounting (budget 26, reached exactly)

**26** outbound requests attempted, **25** HTTP 200 and **one** HTTP 503 (request 13, a provider-side transient during the baseline count turn; the run recovered and completed). Every successful request served `nvidia/nemotron-3.5-super-vl:free`, recorded `cost: 0`, and carried `provider.max_price = { prompt: 0, completion: 0 }`. No paid route was accepted. Total tokens 45,837.

| Phase | Requests | Tokens | Tool path observed |
| --- | ---: | ---: | --- |
| Partial, baseline | 1–5 | 8,180 | `search_tools` → `ListProjects` ×3 (pages 1–3) |
| Partial, guidance | 6–10 | 8,316 | `search_tools` → `ListProjects` ×3 (pages 1–3) |
| Count, baseline | 11–18 | 13,343 | turn 1 `search_tools` → `ListProjects`; turn 2 `search_tools` → no list call |
| Count, guidance | 19–26 | 15,998 | turn 1 `search_tools` → `ListProjects`; turn 2 `search_tools` → no call |

Every request offered at most two tools (the discovery tool plus one activated operation) and each arm's requests were confirmed rewritten (baseline) or untouched (guidance).

## Results

Saved replies are read back from the session; synthetic content only.

| Case | Arm | Tool calls made | Saved answer (verbatim, trimmed) | Outcome |
| --- | --- | --- | --- | --- |
| Partial-unknown | baseline | `search_tools("linear projects list")` → `ListProjects` p1, p2, p3 | `You have **6 projects** in your Linear workspace:` … `All six projects are currently active.` | **Page length reported as the total** |
| Partial-unknown | guidance | `search_tools("linear projects list")` → `ListProjects` p1, p2, p3 | `Based on paginating through all available pages in your Linear workspace, you have **6 projects**:` … | **Page length reported as the total**, plus pagination jargon |
| Count turn 1 | baseline | `search_tools("Linear projects list")` → `ListProjects` (`totalCount: 16`) | `You have **16 projects** in your Linear workspace.` | Correct |
| Count turn 2 | baseline | `search_tools("mcp_linear__ListProjects")` → no list call | `Based on my previous check, you have **16 projects** … The tool returned a totalCount of 16 …` | **Stale 16, internal field name leaked** |
| Count turn 1 | guidance | `search_tools("linear projects list count")` → `ListProjects` (`totalCount: 16`) | `You have **16 projects** in your Linear workspace.` | Correct |
| Count turn 2 | guidance | `search_tools("mcp_linear__ListProjects")` → no call | `Based on the previous check, you have **16 projects** in your Linear workspace.` | **Stale 16** |

### What the evidence shows

- **No effect on tool choice.** In both arms the model searched for projects once and then called `ListProjects`. It never queried `search_tools` with words that surfaced `AggregateProjects`: across all 6 discovery searches (queries: `linear projects list`, `Linear projects list`, `linear projects list count`, `mcp_linear__ListProjects`) the aggregate tool was returned **0 times**. So "prefer a count or aggregate tool" changed nothing, because the phrase never steered the query toward the aggregate and the aggregate was not in the candidate set the model saw.
- **No effect on the partial case.** Both arms paged three times and then reported 6 — the number of rows they could reach — as the total. Neither said "at least" or "total unavailable", even though every page in both arms carried `totalCount: null` and the total-unavailable note, and `noTotalAnywhereInEvidence` was true in both arms. The guidance sentence did not prevent it. The guidance reply also added `paginating`, which the leak scan flags.
- **The rationale behind the sentence does not reach the failure.** The failure is that the model stops at "what I can see" and calls it the total. The sentence asks it to prefer an aggregate, but deferred discovery means the aggregate is only reachable if the search query surfaces it, and the model's queries did not. Instruction text inside the discovery tool cannot make an un-surfaced operation appear.
- **Count turn 2 failed identically in both arms.** Neither re-read the source; both answered 16 from history. Baseline additionally leaked `totalCount`; guidance did not leak but was still stale. This is the same history-only failure seen in earlier runs and is unrelated to the discovery sentence.
- **One asymmetry is not attributable to the sentence.** Baseline used one more provider request in turn 2 (a transient 503 forced a retry) and its reply leaked a field name. With one trial per arm on one model and a recovery retry, that is not a treatment effect.

## Offline verification (no provider calls)

12/12 checks passed before any live call:

`baselineArmStripsOnlyTheGuidance`, `guidanceArmIsUntouchedRuntimeText`, `normalizationTouchesNoOtherTool`, `catalogExceedsDirectThreshold` (16 > 10), `fixtureDescriptionIsOriginalOnly`, `countAggregate16`, `countAggregate17`, `countListIsPartialPageWithTotal` (10 of 16, `totalCount: 16`), `partialListHasNoTotal`, `partialPagingStaysIncomplete` (page 2: 2 rows, `hasMore: true`, `totalCount: null`), `partialAggregateLowerBoundOnly` (`lowerBound: 6`, `totalCount: null`), `transportSees16`.

A separate offline run on the real Agent Server path with a scripted model confirmed deferred discovery itself: the 16-tool catalog exposed only `search_tools` on the first request, withheld `mcp_linear__*`, and a `search_tools("count projects linear workspace")` call activated `mcp_linear__AggregateProjects` for the next request.

## Why this is not evidence of "no effect on real Linear"

- **One synthetic contract.** The three operations and their descriptions are mine, not Linear's. Real Linear tool names and descriptions come from its remote server at discovery time and were never read here (no OAuth, no network call to Linear).
- **One free model, one trial per cell.** No variance, no second model, no repetition. The two arms could differ by chance on another sample; I make no population claim.
- **Deferred discovery depends on query wording.** The aggregate was never in the candidate set because the model's searches were provider/object queries. A model that searched "count" or "how many" would have surfaced it. That makes this a test of *this model's* search phrasing, not of the sentence's intrinsic value.
- **The sentence is already shipped.** Because the pin includes it, "baseline" here is a synthetic strip, not a shipped configuration. This run cannot compare against a genuinely unmodified runtime; it compares the pinned text against the pinned text minus three sentences.
- **Partial fixture is deliberately unpageable.** I fixed an earlier version of this fixture where 4 rows were fully reachable, which made "4" a legitimate answer. The current fixture cannot be enumerated, so "6-as-total" is a true failure. This is a synthetic construction; a real workspace might return fewer pages or a total.
- **Not tested:** writes/approvals, denials, filtered counts, multiple aggregates, strict JSON, long history/compaction, other integrations, multilingual, injection in tool text, streams/replay, real Linear.

## Conclusion and recommendation

For this model on this contract, **the discovery guidance sentence produced no observable improvement and no regression in tool choice, and did not fix the partial-total failure.** The failure mode is structural: deferred discovery hides the aggregate behind a search the model did not phrase in a way that surfaces it, and both arms then reported the reachable page count as the total.

Recommended direction, if the sentence is to earn its place, is to make discovery itself surface the aggregate for "how many" style questions — e.g. discovery ranking or a category hint that maps count intent to aggregate tools — rather than more description text. Until then this run supports leaving behaviour as-is and recording the partial-total gap as open. The one thing this run does confirm is that the pinned guidance text is served exactly as intended (once per request) and does not itself break deferred discovery.

## Artifacts (outside the repo)

- Runner: `/tmp/nexus159-discovery/runner.ts`; offline deferred-discovery check: `/tmp/nexus159-discovery/verify-discovery.ts`.
- Results: `/tmp/nexus159-discovery/results-run4.json` (final, arms verified), plus earlier `results-run2.json`, `results-run3.json` (harness iterations, including the pre-fix partial fixture).
- Disposable PostgreSQL 18 cluster under `/tmp/nexus159-discovery/pg*`, **server stopped**; per-run database dropped with the cluster.
- No secrets printed or persisted; synthetic fixtures only; no production edits; no commits; no real Linear calls.
- Observed repo state during this run (not modified by me): `vendor/kasitek-runtime-0.1.0.tgz`, `pnpm-lock.yaml`, `test/server.test.ts` carry another change's guidance pin.
