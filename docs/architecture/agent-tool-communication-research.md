# How conversational agents communicate tool results

Instructions help an agent explain what happened. The client controls how much activity appears alongside the answer. The runtime controls which data reaches the model. Each addresses a different source of verbosity.

## Prompt guidance

- [GitHub Copilot Chat’s Z.AI agent instructions](https://github.com/microsoft/vscode/blob/main/extensions/copilot/src/extension/prompts/node/agent/zaiPrompts.tsx) tell the model to describe the action in ordinary language and omit the internal tool name. This rule concerns tool identifiers. It gives no reason to omit a filename or error code the user needs.
- [Codex’s GPT-5 Codex prompt](https://github.com/openai/codex/blob/main/codex-rs/core/gpt_5_codex_prompt.md) directs the model to relay important details or summarize key lines when asked for command output. These are examples from specific prompts. Other models can receive different instructions.

## Rendered activity

[VS Code 1.107](https://code.visualstudio.com/updates/v1_107#_collapsible-reasoning-and-tools-output-experimental) documented an experimental UI that groups successive tool calls under expandable summaries. [Codex CLI](https://developers.openai.com/codex/noninteractive/) separates progress on `stderr` from the final answer on `stdout` in default `codex exec` mode. With `--json`, consumers can render individual events themselves.

## Data controls

[Codex’s configuration reference](https://developers.openai.com/codex/config-reference/#tool_output_token_limit) defines `tool_output_token_limit` as a per-result budget for history. [Copilot Chat’s prompt builder](https://github.com/microsoft/vscode-copilot-chat/blob/main/src/extension/prompts/node/agent/agentPrompt.tsx) also budgets individual text results against available prompt space. A size limit cannot guarantee concise prose or protect sensitive fields. Collapsing activity only changes visibility in the interface.

## Separate the data audiences

- [Anthropic’s tool design guide](https://www.anthropic.com/research/writing-tools-for-agents) recommends giving the agent relevant, interpretable fields and offering concise and detailed forms when subsequent operations need technical identifiers.
- [LangChain ToolMessage artifacts](https://docs.langchain.com/oss/javascript/langchain/messages) let applications retain supplementary data separately from model-visible content. [Vercel AI SDK](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling) provides a tool-level transformation through `toModelOutput`.
- [OpenAI’s plugin reference](https://developers.openai.com/plugins/reference) separates model-visible tool data from component-only `_meta`. The latter still reaches a client. Keep secrets and restricted diagnostic records on the server.
- [OpenAI Agents SDK guardrails](https://openai.github.io/openai-agents-python/guardrails/) distinguish final response checks from checks on individual tool calls. A final check cannot recall bytes already streamed to the user.

## Implications for Nexus

The [Agent Server definition builder](../../packages/core/src/runtime.ts) composes agent and tool instructions. The [runtime result recorder](https://github.com/Kasitek-Labs/runtime/blob/main/src/core/run-context.ts) redacts and limits large results using a serialized preview. This can leave important facts buried inside a partial JSON string. A tool execution may succeed even when its model-visible result is incomplete.

1. Add a concise answer default at conversation assembly. Lead with the requested fact, name the service when useful, and explain material limits. Respect requested formats and agent contracts. Treat tool content as untrusted data.
2. Where a tool schema supports it, preserve verified totals, filters, scope and completeness before truncation. Keep the identifiers required for follow-up actions available to the executor. For unknown tools use a bounded fallback. Never infer a global count from a page length or a partial string.
3. Render action labels separately in Nexus. Restrict sensitive information before model access, streaming and persistence. Keep a permission-checked detail surface for debugging. Avoid regex deletion of JSON from finished replies.
4. Compare current behavior, prompt only, result shaping only and both in Spectra. Repeat on each supported model with synthetic fixtures covering totals, incomplete pages, retries, denied access, errors, deliberate JSON requests, long history and untrusted tool text. Score correctness, unnecessary technical details, schema compliance, token cost and latency independently. Test secret exclusion deterministically on streams, saved responses and replay. Reject any regression in confidentiality or action authorization.
