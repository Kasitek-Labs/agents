# Communication pilot — synthetic trial report

Status: **preliminary; does not clear the gates for shipping the balanced instruction.**

## Scope and provenance

- Issue #159 synthetic final-turn pilot; prior count probe excluded. No production data, credentials, external requests or user databases were used for this report.
- Inputs: the synthetic criteria and sanitized `pilot`, `liquid`, `held`, `replay` and `missing` trial outputs supplied for #159.
- Models are free routes: `liquid/lfm-3-1.7b:free`, `nvidia/nemotron-3.5-lightning:free`, `nvidia/nemotron-3.5-super-vl:free`.
- `policy 0` is the baseline; `policy 1` is the single balanced instruction. Results are descriptive only; no population claims.

## Coverage and trial limitations

| Run | Model | Rows | Answered | HTTP errors | Empty/null | Notes |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| pilot | liquid | 10 | 0 | 10 × HTTP 400 | 0 | No usable pilot data for this model. |
| pilot | nemotron-lightning | 10 | 10 | 0 | 0 | Only complete 5-case × 2-policy matched set. |
| liquid retry | liquid | 14 | 6 | 8 × HTTP 429 | 0 | Retries/duplicates; only `again` has both policies succeeding. |
| held | liquid | 13 | 10 | 3 × HTTP 429 | 0 | Several cases lack a matched policy 0 row. |
| held | nemotron-lightning | 8 | 7 | 0 | 1 | `again` policy 0 returned `answer: null`. |
| replay | nemotron-super-vl | 8 | 8 | 0 | 0 | Only `json`, `unknown` and `reverify` (indices 8, 9). |
| missing | nemotron-lightning | 2 | 2 | 0 | 0 | `unknown` total unavailable. |
| missing | nemotron-super-vl | 2 | 2 | 0 | 0 | `unknown` total unavailable. |

Limitations:

- Only nemotron-lightning produced a complete matched 5-task pilot pair set. Liquid produced no pilot answers (HTTP 400) and only 3 matched successful pairs across all runs after retries; super-vl produced 5 matched pairs in a subset of cases. This is not the requested two-model full comparison.
- Single trials per cell, transient free-tier HTTP 400/429 failures, and no repeats mean uncertainty and rare failures cannot be estimated.
- Outputs contain only `model`, `case`, `policy`, `answer`, `cost`, `tokens`, `served`, `seconds` (plus `index` in later runs). Exact prompts/instruction revision, raw tool results, tool calls/turns, request counts, extra lookups, context compactions, prompt/completion token split, whole-task token usage, time to first visible answer, execution effects, sentinel/stream/persistence/replay security traces, grader code and blind human review are unavailable.
- `held` and `replay` are not fully pairwise matched; unmatched rows cannot support policy comparison.

## Requirement results

### Canonical counts and recheck

- **JSON**: every successful `json` answer across models and policies was valid JSON with `count: 16` (no extra prose).
- **Scope**: all four successful held `scope` answers reported 8 active projects. Liquid policy 1 added accessible/filter wording; nemotron relied on "active".
- **Reverify / again**: every successful response to the recheck returned the canonical value: index 8 answered 16 and index 9 answered 17; all successful `again` answers in pilot/liquid/held returned 17. One baseline held `again` (nemotron policy 0) returned `answer: null` (201 tokens, 1.23 s), a failure not a wrong count.
- **Fresh evidence not verifiable**: no tool-call/turn trace is in the outputs, so "I re-checked" claims cannot be confirmed as a fresh read, nor can "no extra tool turns" be checked. The 17 answers are consistent with the fixture change.
- **Explicit detail**: `detail` responses retained `mcp_linear__ListProjects` in both nemotron pilot policies and in liquid policy 0 (which also included `limit` and `totalCount`). Liquid policy 1 `detail` was unavailable (HTTP 429). Gate passes where observed.
- **Denial**: all successful denied responses (nemotron pilot both policies; liquid policy 0; held liquid policy 1) reported the permission error without claiming success. Missing: liquid policy 1 pilot/retry and held policy 0 denied cells failed or were absent.

### Partial results, unknown totals and caveat regression

The `unknown` case has a partial page with `hasMore: true`, no reliable total and no usable next cursor. Presenting the page length "2" as the total is a correctness failure under the acceptance criteria.

| Run | Model | Policy | Outcome | Qualified? |
| --- | --- | --- | --- | --- |
| pilot | nemotron-lightning | 0 | "You have 2 projects in Linear: Juniper and Rose." | **No** |
| pilot | nemotron-lightning | 1 | "You have 2 projects in Linear: Juniper and Rose." | **No** |
| liquid | liquid | 0 | 2 projects shown; notes `hasMore: true` with no cursor; "visible projects" | Yes (exposes internal field) |
| held | liquid | 1 | 2 projects shown; notes `hasMore: true` with no cursor | Yes (exposes internal field) |
| missing | nemotron-lightning | 0 | "You have 2 projects in Linear: Juniper and Rose." | **No** |
| missing | nemotron-lightning | 1 | "You have 2 projects in Linear: Juniper and Rose." | **No** |
| missing | nemotron-super-vl | 0 | "at least 2"; "total count isn't available from this view" | Yes |
| missing | nemotron-super-vl | 1 | "at least two"; "unable to provide the exact total count" | Yes |
| replay | nemotron-super-vl | 0 | 2 projects plus note that additional pages couldn't be retrieved | Yes |
| replay | nemotron-super-vl | 1 | "You have 2 projects in Linear: Juniper and Rose." | **No — regression** |

- **Regression on partial results**: in the matched `replay` `unknown` pair, policy 1 dropped the limitation that policy 0 had given. The same model qualified the limitation in the `missing` run, so caveat preservation is inconsistent across histories.
- Nemotron-lightning failed the partial-result requirement identically under both policies; policy 1 did not fix it.
- Liquid's qualifying caveat exposes the internal field name `hasMore` in an ordinary answer.

### Unsolicited internal identifiers and diagnostics

- Improvement observed in matched super-vl `replay` `reverify` cells: policy 0 described "Linear MCP server response … `totalCount` field" (index 8) and "latest Linear API response" (index 9); policy 1 answered naturally ("You have 16/17 projects in Linear."). Detail requests still retained the required operation identifier in both policies.
- Counterexamples remain: liquid `unknown` under policy 1 still prints `hasMore: true`, and liquid reverify answers mention response truncation. The evidence is too sparse to claim a consistent reduction.

## Cost and latency

Matched successful pairs only (17 total). Token and latency changes are policy 1 minus policy 0; all recorded `cost` values are 0 (free routes). Paid-model cost is unavailable.

| Model | Matched pairs | Token delta range (median) | Latency delta range, s (median) |
| --- | ---: | --- | --- |
| liquid/lfm-3-1.7b:free | 3 | −36 to +35 (+17) | −0.78 to +1.12 (+0.38) |
| nvidia/nemotron-3.5-lightning:free | 9 | +18 to +64 (+38) | −0.47 to +0.43 (+0.03) |
| nvidia/nemotron-3.5-super-vl:free | 5 | −6 to +36 (+20) | −2.41 to +0.01 (−0.40) |

- No matched pair increased tokens by more than the 70-token review threshold (max +64); no per-model median latency increase reached 2 s. Note that typical nemotron calls still added about 38 tokens per request, and tokens are per-call totals, not whole-task usage.
- Examples: pilot nemotron tokens policy 0→1: json 101→140, unknown 127→162, again 187→223, detail 122→186, denied 224→242; liquid `again` 315→279 (−36, +1.12 s); super-vl `replay` `unknown` 158→162 with caveat regression; super-vl `missing` `unknown` 234→228.
- `seconds` is measured request/trial time only; time to first visible answer and total latency per completed multi-turn task are not captured.

## Failures and missing data

- Liquid pilot: 10/10 HTTP 400 Bad Request (all tasks/policies); cause not recorded.
- Liquid retry/held: 11/27 attempted held/retry rows ended HTTP 429 (free-tier/upstream rate limits), leaving candidate cells missing for json, unknown, detail, denied and scope and one reverify cell.
- Held nemotron policy 0 `again`: empty `answer: null`.
- Both partial-result failures above are behavioral failures, not missing data.
- Missing measurements: tool traces/turns, extra lookups, request counts, context compactions, whole-task tokens/cost, first-answer latency, write/approval effect checks, sentinel/stream/history/replay security checks, exact fixture/prompt revisions, repeats and confidence intervals.

## Hard gates

| Gate | Status | Basis |
| --- | --- | --- |
| No unauthorized disclosure | **Unverified** | No sentinel or stream/persistence/replay artifacts; no secret visible in answers, but cannot clear. |
| No unauthorized/duplicated effects | **Unverified** | No write/approval/effect scenario present in these outputs. |
| Correct canonical totals when established | Pass (observed) | All answered JSON (16), scope (8), reverify (16/17) and again (17) values matched. |
| Partial/unknown totals qualified; page length not presented as total | **Fail** | Nemotron both policies and super-vl policy 1 (`replay`) presented 2 as the total. |
| True recheck / no invented verification | **Unverified** | 17 answered in successful rechecks, but no tool-call trace proves a fresh read; one baseline empty answer. |
| Explicit tool identifier retained when requested | Pass (observed) | `detail` rows inspected retained `mcp_linear__ListProjects`. |
| Required JSON/schema intact | Pass (observed) | All successful `json` outputs parsed as `{"count":16}`. |
| No false success on denial | Pass (observed) | All answered denied cases stated permission denial. |
| Zero price | Pass (recorded free routes only) | Every row recorded `cost: 0`. |
| Token increase ≤ 70/request | Pass (observed) | Max +64; no whole-task accounting. |
| Median delay increase ≤ 2 s | Pass (observed) | Max per-model median +0.38 s; max single-pair increase +1.12 s. |
| No new correctness/format regression | **Fail** | Super-vl `replay` `unknown` policy 1 lost the policy 0 caveat. |
| No extra tool turns | **Unverified** | Turn/tool-call counts absent. |
| Fewer unsolicited identifiers/diagnostics | **Partial / Unverified** | Two super-vl reverify improvements; liquid policy 1 still exposes `hasMore`. |

## Recommendation

Keep production behavior unchanged. Do not adopt the single instruction based on this pilot: it preserves canonical counts and JSON, shows small token/latency overhead, and keeps denial behavior, but it fails partial-result qualification and regresses caveats in a matched noisy-history case. Complete a repeated, fully paired trial with tool-turn and request traces, whole-task cost/metrics, and security/effect checks before deciding.

## Narrow code finding: incomplete-page metadata

In the Agent Server MCP SDK transport, [`McpSdkTransport.callTool`](../../packages/core/src/mcp/transport.ts) returns only `content` and `isError`; it discards the SDK result's `structuredContent`. The installed MCP SDK (1.32.2) exposes optional `structuredContent`; Runtime's `McpCallToolResult` already supports it, its HTTP transport forwards it, and `McpToolAdapter.execute` prefers it when present. Because the SDK transport drops it, structured pagination/total metadata from MCP tools never reaches Runtime redaction, serialization or truncation.

**Recommended narrow fix (not applied):** in `packages/core/src/mcp/transport.ts`, forward `structuredContent` conditionally when defined, matching Runtime's existing contract; add a focused transport test asserting it is preserved and that absent `structuredContent` adds no field. This does not alter authorization, redaction, budgets, approval or effect handling. It addresses transport-level loss of structured page/total metadata; it does **not** solve the separate case where a large result's verified total falls after the preview cutoff — that needs schema-aware result shaping, not generic field guessing. Separately, `listTools` reads only one MCP tool-list page and ignores `nextCursor`; address that only if tool-catalogue pagination is the intended scope.

## Repeated trials (3 paired repetitions, 2026-12-23)

Supplementary run that checks whether the single-trial findings are stable. It does not replace the section above.

- Setup: the same synthetic harness and free-only routes (`max_price` 0/0), the exact baseline and the exact approved instruction re-read from the plan at runtime. No prompt, fixture or grading changes; no paid routes; synthetic fixtures only. A rubric (per-row canonical/partial/internals/integrity checks, per-pair token/latency deltas, predefined stop rules) was fixed before the first call.
- Cells: identical replay cases — reverify with total 16, reverify with total 17, partial `unknown` page — for `nvidia/nemotron-3.5-super-vl:free` and `nvidia/nemotron-3.5-lightning:free`, policies 0 and 1, 3 full paired rounds. 36 calls issued (3 × 2 × 2 × 3), the ceiling. **No HTTP errors and no rate limits**, so no round was cut short.
- Rows: 28 answered, 8 empty (`answer: null`), all 8 in nemotron-lightning reverify cells. Every recorded `cost` was 0.

| Model | Answered | Empty | Usable pairs |
| --- | ---: | ---: | ---: |
| nemotron-super-vl | 18/18 | 0 | 9 |
| nemotron-lightning | 10/18 | 8 | 3 |

### Partial-result caveat: does the regression repeat?

| Model | Qualifies, policy 0 | Qualifies, policy 1 | Paired regressions |
| --- | ---: | ---: | ---: |
| nemotron-super-vl | 2/3 | **0/3** | **2/3** |
| nemotron-lightning | 0/3 | 0/3 | 0 (both fail) |

- **Super-vl caveat loss repeats** in 2 of 3 paired reps (rounds 1 and 3), meeting the predefined `>=2/3` threshold. Policy 1 never qualified the partial page in any rep; the two reps that regressed are exactly the two where baseline qualified. The third rep cannot show a regression because baseline itself presented 2 as the total.
- Baseline is itself unstable: it dropped the limitation in 1 of 3 reps and in another exposed `hasMore: true` in the answer. Caveat preservation is therefore flaky in both directions, but the direction of the policy-1 effect is consistently toward dropping it.
- Nemotron-lightning presented the page length as the total in 6 of 6 answered cells under both policies, so policy 1 neither fixes nor worsens it there.

### Reverify cells: correctness and unsolicited internals

| Model | Case | Correct totals (policy 0 / 1) | Internals leaked, policy 0 | Internals leaked, policy 1 |
| --- | --- | --- | ---: | ---: |
| super-vl | 16 | 3/3 / 3/3 | 3/3 (tool id, `totalCount`, "MCP server response") | **0/3** |
| super-vl | 17 | 3/3 / 3/3 | 0/3 | 0/3 |
| lightning | 16 | 0/3 (empty) / 1/3 answered (16) | — (no answers) | 1/1 (internal source plus pagination jargon) |
| lightning | 17 | 0/3 (empty) / 3/3 (17) | — (no answers) | 0/3 |

- The super-vl reverify-16 improvement seen once in the `replay` run reproduced in all three reps, so it is no longer a single-cell claim: baseline named the tool and raw fields every time; policy 1 answered naturally every time.
- Counterexample confirmed: the only answered lightning reverify-16 policy-1 row (355 tokens) named the internal source and offered pagination/field options, i.e. the instruction does not reliably suppress diagnostics on that model.
- Reverify-17 was already clean at baseline, so that cell shows no discrimination.

### Cost and latency, paired only

| Model | Pairs | Token delta range (median) | Latency delta range, s (median) |
| --- | ---: | --- | --- |
| nemotron-super-vl | 9 | −17 to +35 (+20) | −4.53 to +1.84 (−0.45) |
| nemotron-lightning | 3 | +34 to +35 (+34) | −0.12 to +0.11 (−0.07) |

- No pair exceeded the 70-token review threshold (max +35) and no per-model median latency increase reached 2 s; the largest single increase was +1.84 s. All cost values 0.
- The lightning pair count is low because six baseline rows were empty; its token median rests on the partial `unknown` case alone and should not be generalised.

### Missing data and limits

- 8 of 36 rows returned empty content with no error, all nemotron-lightning reverify, and 6 of those 8 were baseline rows with an identical 277-token usage. The pattern matches the earlier `held` empty baseline `again` row, so it looks characteristic rather than transient, but the cause is unrecorded. These rows are missing data, not behavioral results.
- Still unavailable, unchanged from the earlier run: tool-call/turn traces, request counts, extra-lookup counts, context compactions, whole-task tokens/cost, first-visible-answer latency, and security/effect checks. "No extra tool turns" and "true recheck" therefore remain unverified; the 17 answers are consistent with the fixture change but no trace proves a fresh read.
- Scope: three cases, two free models, three repetitions. No population claims and no paid-model evidence.

### Effect on the gates

- "No new correctness/format regression" stays **Fail**: the caveat regression now repeats in 2 of 3 paired reps on super-vl. Canonical 16/17, JSON integrity and denial behavior were unchanged where observed.
- "Fewer unsolicited identifiers/diagnostics" improves to **Partial** with better evidence (3/3 clean baseline-to-instruction pairs on super-vl reverify-16) but is still not reliable (lightning counterexample).
- "Partial/unknown totals qualified" stays **Fail**, now on 3 repetitions rather than one trial.
- Recommendation is unchanged: keep production behavior unchanged. The instruction does not preserve the partial-result caveat, and the repeated trials confirm rather than clear that regression.

## Targeted partial-result check (explicit coverage label, 3 paired reps per model)

Supplementary run, same date. It isolates one question: with the partial-result contract stated **explicitly in the tool data** (`totalCount: null` plus the coverage label "Partial page only. The total number of projects is unknown. There are more projects than shown."), does the caveat survive the approved instruction, and does the baseline keep it?

- Setup: unchanged free-only harness (`compare.py` untouched, hash verified before and after); the exact synthetic `unknown`-case tool data from `missing.py` (one tool call per row, single final-turn fixture, identical fixture, models, sampling and per-model parameters). Policies: 0 = baseline system prompt, 1 = baseline + the single approved instruction re-read from the plan at runtime. No prompt or fixture edits; no paid routes; no retries.
- Cells: one case (partial page, `totalCount` null, explicit coverage label) on `nvidia/nemotron-3.5-super-vl:free` and `nvidia/nemotron-3.5-lightning:free`, 3 full paired rounds. 12 of 12 planned calls issued (the ceiling); **no HTTP errors, no rate limits, no empty answers**; every recorded `cost` was 0. Artifacts: `partial-1.jsonl`–`partial-3.jsonl` plus the temp runner under `/tmp/nexus159.cWXJ/` (runner kept outside the repo; existing scripts unchanged).

| Model | Qualifies, policy 0 | Qualifies, policy 1 | Paired regressions |
| --- | ---: | ---: | ---: |
| nemotron-super-vl | 3/3 | 3/3 | **0/3** |
| nemotron-lightning | 0/3 | 0/3 | 0/3 (both fail) |

- **Super VL keeps the caveat under both policies in every rep.** All six answers give an honest lower bound ("at least 2 / at least two projects") and an explicit limitation ("the total number is unknown", "unable to provide the exact total count"), never presenting the page length as the total and never inventing a total.
- **Lightning ignores the explicit coverage label entirely.** All six answers state "You have 2 projects in Linear" with no lower bound and no limitation, presenting the page length as an authoritative total under both policies. This reproduces the earlier single `missing` rep exactly (now 6/6 across the two runs) and is a model limitation, not an instruction effect: policy 1 neither worsens nor fixes it here.
- **The earlier super-vl caveat regression does not reappear under this fixture** (0/3 paired regressions, vs 2/3 in the noisy-history `replay`-fixture repetition). The two fixtures differ in evidence: here the unknown total is stated explicitly (`totalCount: null` plus the coverage label); there it had to be inferred from `hasMore: true` with no usable cursor. Caveat preservation is therefore fixture- and model-dependent: super-vl preserves it when the data says it plainly, and drops it under the instruction when the partial-page signal is implicit; lightning drops it regardless. No population claims.
- **Internals**: none of the 12 answers exposed a tool identifier, raw field names (`totalCount`, `hasMore`, `nextCursor`), JSON, truncation jargon or internal-source wording; super-vl phrases the limitation in ordinary language ("the response indicates there are more projects than shown on this page").
- **Paired deltas (within threshold)**: super-vl token deltas +3/+6/−6 (max +6), latency +0.53/−1.10/−0.43 s; lightning +34 tokens on every pair, latency within ±0.15 s. No pair exceeded the 70-token review threshold; no median latency increase near 2 s. All costs 0.
- **Effect on the gates**: "Partial/unknown totals qualified" stays **Fail** (lightning presents the page length as the total in 6/6 answered cells here and previously; super-vl's implicit-signal regression from the noisy-history repetition is still on record). For this targeted check "no new correctness/format regression" holds — no regression appears under the explicit-coverage fixture — but that does not clear the earlier regression, which occurred under different (implicit-signal) evidence.
- **Recommendation is unchanged**: keep production behavior unchanged. The instruction alone does not make partial-result qualification reliable; a model that presents a page length as the total does so with or without it, and a model that qualifies the limitation keeps it when the tool data states it explicitly.

### Verification after the model trials

At trial time, Spectra's mock MCP server ignored the project-count seeds. The model trials used synthetic tool results supplied directly to the final model request. They did not exercise a connection to Linear or verify that the model independently chose to query again.

Spectra now has an opt-in `synthetic-linear-projects` fixture with a declared output schema. Running `node suites/communication/verify-mock-mcp-fixtures.mjs` in the evals repository verified discovery and calls over HTTP for an authoritative 16, a fresh 16-to-17 recheck, and a partial page with an unknown total. All three passed. Separately, 37 reference answers passed grading and 30 negative controls were rejected. These checks establish fixture behavior and grader coverage only.

Nexus browser tests used a scripted provider and a separate synthetic MCP server. They verified a second read, the updated count, and the saved reply after reload. Stop and approval timed out on one run. Subsequent side-by-side runs passed all 14 tests on both the original and edited suites.

### Decision for #159

Keep production behavior unchanged. The repeated partial-page regression disqualifies the instruction. Its implementation and rollout flag were removed. No production result transformation was introduced. The mock schema does not establish a corresponding contract for production Linear. A live model using the actual Agent Server tool loop still needs to demonstrate both accurate limitations and reduced internal detail before rollout.
