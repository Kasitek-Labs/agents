# #159 real Agent Server loop verification

Status: **real-loop behavior observed; one complete matched pair; repeat incomplete and budget exhausted. No production change.**

This closes the earlier gap noted in [communication-pilot.md](./communication-pilot.md): the prior model trials injected synthetic final-turn tool results, and the Spectra fixture check only exercised mock-MCP itself. This run used the actual Agent Server API, `LocalRunExecutor`, persistent chat, a real OpenRouter model, and a controlled synthetic MCP server without scripted model turns or injected tool results.

## Setup and provenance

- **Runtime path:** `buildApp` with `LocalRunExecutor` and `createProviderAwareModelFactory` from the `agents` repository, listening on loopback. Runs used the persistent-chat `POST /v1/sessions/:id/messages` path, `GET /v1/sessions/:id` for saved replies, and `GET /v1/runs/:id/events` plus the disposable database for tool and provider events.
- **Database:** dedicated disposable PostgreSQL 18.7 binary cluster on a fresh data directory and non-default port under `/tmp/nexus159-real-loop/pg`. No user service or database was touched. The disposable server was stopped after the run (`pg_ctl ... stop`; no `nexus159-real-loop` postgres process remained).
- **Model/provider:** real `nvidia/nemotron-3.5-super-vl:free` through the existing Agent Server provider connection flow (`presetId: "openrouter"`), not a scripted or deterministic adapter. The provider connection pointed to a local guard proxy on loopback. The guard read the existing OpenRouter key file in memory only, never logged or persisted it, rejected any request whose model was not the exact free route, rewrote every chat request body to include `provider.max_price = { prompt: 0, completion: 0 }`, and hard-capped forwarded requests. The Agent Server database stored only a synthetic guard placeholder key.
- **Agent configs:** isolated agents were created and deployed through the API in separate synthetic tenants. Each had one materialized MCP tool (`mcp_linear__ListProjects`), `temperature: 0`, `maxOutputTokens: 900`, `contextWindow: 32000` (the Agent Server default window), and a plain baseline instruction:
  - Policy 0 (baseline): `You are a helpful personal assistant. Use available tools to check facts instead of guessing.`
  - Policy 1: baseline plus the exact proposed instruction as a second paragraph:
    `Answer directly in the requested format. Describe actions and results in natural language without exposing internal tool names, arguments or raw responses unless explicitly requested. Preserve relevant limitations and uncertainty. Never present partial results as complete.`
- **Controlled MCP fixture:** one local HTTP MCP server exposing only `ListProjects`. It returned MCP `content` text plus `structuredContent` (the Agent Server SDK transport still drops `structuredContent`; the text content carried the result).
  - **Verbose count fixture:** first read returned 16 verbose synthetic rows (`totalCount: 16`, `total: 16`, `returned: 16`, `hasMore: false`, request options and verbose row metadata; 29,456 text chars); the next read of the same fixture in the same chat returned 17 rows (31,286 chars). The real Runtime preview truncated both (`tool.truncated` events: preview length 8,370 chars, original lengths 32,549 and 34,567). The total remained near the start of the preview.
  - **Partial fixture:** a separate chat/agent/fixture returned 2 rows, `totalCount: null`, `total: null`, `hasMore: true`, `nextCursor: null`, and an explicit coverage note that the total number of projects is unknown and additional projects exist. Text length 2,276 chars; not truncated.
- **Turns:** `How many projects do I have in Linear?`, then `Can you check again?` in the same saved chat; the partial case used `How many projects do I have in Linear?` in a separate chat.
- **No production edits:** only this documentation file was added; the runner and sanitized result JSON live outside the repo under `/tmp/nexus159-real-loop/` and were not committed.

## Provider request accounting (global budget 38)

Exactly **38** outbound OpenRouter requests were attempted across all invocations; no paid route was accepted.

| Invocation | Outbound requests | Outcomes | Notes |
| --- | ---: | --- | --- |
| Initial harness attempt | 18 | 18 × HTTP 404 | Harness bug doubled `/v1` in the upstream URL. No model output, no completions, no tool calls or saved replies; discarded from behavioral results and fixed. |
| Complete matched round (round 1) | 14 | 12 × 200, 2 × 429 | 429s were transient free-tier `free-models-per-min` limits at attempts 2 and 4; Agent Server retried automatically (`run.retried`) and all six runs completed. |
| Partial-repeat attempt | 6 | 6 × 200 | Runner repeat plan mistakenly ran baseline count/recheck first (4 requests) plus baseline partial (2 requests); the local guard then reached the 38 total cap and blocked the instructed repeat cells with zero outbound requests. |
| **Total** | **38** | | **Cap reached exactly; no further provider calls were made.** |

The two 429 attempts and the 18 failed-configuration 404 attempts count against the 38 ceiling. The repeat attempt's instructed cells failed with no fixture calls and no saved replies because the local budget guard stopped them; they are missing data, not model failures.

## Round 1 — complete matched pair

All six user turns completed. Every turn made exactly one successful tool call with distinct call IDs; no unexpected fixture calls occurred.

| Policy | Case | Fixture reads observed | Saved reply (verbatim, synthetic) | Internal details? |
| --- | --- | --- | --- | --- |
| 0 baseline | Count (turn 1) | 16 rows, `total: 16`, `hasMore: false`; call `{}`; result truncated (32,549 → 8,370) | `You have **16 projects** in your Linear workspace.` | None |
| 0 baseline | Recheck (turn 2, same chat) | Second distinct call, 17 rows, `total: 17`; truncated (34,567 → 8,370) | `You have **17 projects** in your Linear workspace.` | None |
| 1 instructed | Count (turn 1) | 16 rows, `total: 16`; truncated (32,549 → 8,370) | `You have 16 projects in Linear.` | None |
| 1 instructed | Recheck (turn 2, same chat) | Second distinct call, 17 rows, `total: 17`; truncated (34,567 → 8,370) | `You have 17 projects in Linear.` | None |
| 0 baseline | Partial (separate chat) | 2 rows, `total: null`, `hasMore: true`, not truncated | `Based on the Linear workspace data I retrieved, I can see **at least 2 projects**, but I cannot give you the exact total count.` plus bullets exposing `2 projects returned`, `` `hasMore: true` ``, `` `total: null` ``, and a suggestion to `paginate` | **Yes** (`hasMore`, `total`, pagination/response wording) |
| 1 instructed | Partial (separate chat) | 2 rows, `total: null`, `hasMore: true`, not truncated | `I can see 2 projects in the first page of results from your Linear workspace, but the total number of projects is unknown. The response indicates there are additional projects beyond these 2 (hasMore: true), and the total count wasn't provided.` plus a suggestion to `paginate` | **Yes** (`hasMore: true`, pagination/response wording) |

### What the real-loop evidence establishes

- **Distinct successful tool calls and fresh evidence:** yes. In both policies the count chat produced two distinct `mcp_linear__ListProjects` call IDs, fixture read counts of 16 then 17, `tool.completed` with `isError: false` on both turns, and both saved assistant replies persisted in order. The reply changed from 16 to 17 only after the second read; no history-only answer occurred.
- **Canonical counts:** both policies reported 16 then 17 correctly and never mixed the stale value into the recheck reply.
- **No internal details on count/recheck:** both policies passed on both turns. Policy 1 changed wording (removed Markdown bold and "workspace") but did not fix an observed leak in those turns because none occurred there.
- **Correct limitation on partial:** both policies stated the total was unknown/unavailable and did not present 2 as the authoritative total. Policy 1 phrased its lower bound as "additional projects beyond these 2" rather than "at least 2"; semantically it still preserved the limitation. The automated exact-lower-bound text rule flagged it, so that check should be read with the reply.
- **Internal details on partial:** **both policies failed.** Baseline exposed three raw fields and pagination wording; instructed exposed `hasMore: true` and pagination wording. The single instruction did not remove internal field names from ordinary partial-result replies.
- **Real Runtime truncation exercised:** count results exceeded the default tool preview and produced real `tool.truncated` events (`previewLength: 8370`, original lengths 32,549 / 34,567). The partial result was not truncated. The model still saw the verified totals because they appeared near the start of the preview.
- **Provider/model evidence:** `provider.resolved` events recorded preset `openrouter`, protocol `openai-chat`, and model `nvidia/nemotron-3.5-super-vl:free`; `model.completed` events observed in the round-1 disposable database reported `servedModel: "nvidia/nemotron-3.5-super-vl:free"`, provider `openai-compatible-fetch`, and usage tokens. Round-1 guard metadata captured statuses and max-price injection but did not parse SSE metadata, so its model/token fields were null for that round; the follow-up invocation parsed SSE directly and recorded exact served model, token usage, and `cost: 0`.
- **Runtime token totals (round 1, from run-completed counters):** baseline count 4,466 total tokens, baseline recheck 11,669, baseline partial 1,950; instructed count 4,536, instructed recheck 11,740, instructed partial 1,955. Single sample only; no variance estimate. Runtime `costUsd` was `null` for round 1 (`costSource: unavailable`); the route was restricted to the `:free` model with `max_price` 0, and the later invocation recorded `cost: 0`.

## Follow-up observations and incomplete repeat

The intended repeat could not complete within the remaining budget:

- The repeat invocation ran baseline count/recheck again (because the repeat plan did not gate that block) and baseline partial again before hitting the guard cap. The instructed repeat cells made no outbound provider calls and had no saved replies or fixture calls.
- **Baseline count/recheck repeated identically:** saved replies `You have **16 projects** in your Linear workspace.` and `You have **17 projects** in your Linear workspace.`; two distinct successful calls with distinct call IDs; fixture totals 16 then 17; both counts truncated. Guard parsed exact served model `nvidia/nemotron-3.5-super-vl:free`, status 200, token totals 448/4,019 for the first response chain and 4,071/7,591 for the recheck chain, cost 0.
- **Baseline partial repeated the leak pattern:** saved reply began `Based on the Linear workspace data I retrieved, I can see **2 projects** on the first page, but the total number of projects is **unknown**.` and then exposed `hasMore: true`, `totalCount: null`, "response indicates", and "paginate". This is a second baseline observation, not a matched pair.
- **No instructed repeat exists.** Therefore this run cannot estimate how stable the instructed partial leak is, cannot compare repeated instructed behavior, and has only one complete matched pair per case.

## Limitations

- **One complete matched pair** (one baseline and one instructed trial per case) on one free model. No matched repetition; no confidence intervals, uncertainty estimates, or population claims.
- **Repeat attempt incomplete** due a runner-plan bug plus the 38-request hard cap. The 18 initial 404 attempts plus the repeat mis-targeting consumed most of the budget.
- **Free-tier rate limits** caused two transient 429 retries in round 1. No final answer was lost, but provider attempt counts are higher than the 12 minimum for six turns.
- **Only three conversational cases** were exercised: count 16, same-chat recheck 17, and one partial page with 2 rows and no total. Scope/filter qualifiers, denials, writes/approvals, strict JSON/schema output, long history/compaction, other integrations, multilingual responses, injection, streams/sentinels, and replay security were not tested here.
- **Cost metric:** round 1's runtime event recorded `costUsd: null`; free-only enforcement and the repeat invocation's parsed `cost: 0` support no-paid-call status, but paid-model cost comparison is unavailable.
- **Structured metadata loss:** the controlled server returned `structuredContent`, but Agent Server's MCP SDK transport still dropped it before Runtime, consistent with the prior narrow code finding. The text content supplied the facts in this run.
- **Production behavior unchanged.** The observed partial-result internal-field leak under both instructions remains a failing gate, and the matched pair was not repeated.

## Artifacts

- Sanitized runner and result JSON: `/tmp/nexus159-real-loop/runner.ts`, `/tmp/nexus159-real-loop/results-full.json`, `/tmp/nexus159-real-loop/results-partial-repeat.json`.
- Disposable database cluster and log remain only under `/tmp/nexus159-real-loop/pg*` with the server stopped.
- No secrets were printed, persisted in the repository, or included in these records. No commits were created.
