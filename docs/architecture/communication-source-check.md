# How agents present tool results

Source review for [Agent Server #159](https://github.com/Kasitek-Labs/agents/issues/159). The issue contains the implementation checklist. These public sources establish specific behaviors and design patterns. They give no guarantee about model compliance.

## Instructions

- [VS Code Copilot’s Z.AI prompt](https://github.com/microsoft/vscode/blob/002aecd5bc3f324bce031159354771df65489185/extensions/copilot/src/extension/prompts/node/agent/zaiPrompts.tsx#L88) says “NEVER mention tool names to users” and illustrates how to describe the action instead. This is one model-specific prompt. Nexus needs an exception for requested technical detail.
- [Codex’s GPT-5 prompt](https://github.com/openai/codex/blob/e31a5d863f20a2ea185c74647152fb5009271570/codex-rs/core/gpt_5_codex_prompt.md#L48) asks the model to “relay the important details in your answer or summarize the key lines”. It concerns reporting command output.
- [Claude Code’s Concise style](https://code.claude.com/docs/en/output-styles#concise) leads with the result, keeps simple answers short and allows full-length deliverables. This is a selectable style. Its public documentation does not establish a blanket rule about tool names in Claude’s default prompt.

## Implementation

- [OpenAI Agents SDK MCP handling](https://openai.github.io/openai-agents-python/mcp/#mcp-tool-outputs-text-images-and-other-content) maps text blocks to text and handles images, multiple blocks and structured content separately. This is the precedent for the narrow text conversion in #159.
- [Anthropic’s tool design guide](https://www.anthropic.com/research/writing-tools-for-agents) proposes concise and detailed tool responses when the tool author controls the schema. IDs needed for later actions must remain retrievable. Nexus cannot assume that a remote integration offers those modes.
- [Vercel AI SDK](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling) supports a tool-specific `toModelOutput` function. [LangChain](https://docs.langchain.com/oss/python/langchain/messages) keeps supplementary application data in a separate artifact field. Both patterns distinguish the model’s input from data used elsewhere.
- [Claude Agent SDK streaming](https://code.claude.com/docs/en/agent-sdk/streaming-output) distinguishes generated text from partial tool arguments. [Codex CLI](https://developers.openai.com/codex/noninteractive/) sends progress and final text to separate streams in its default non-interactive mode.

## Application to Nexus

Nexus already separates [Activity](../../packages/core/src/run-activity.ts) from the answer. Its chat client still shows any internal details the assistant writes in prose. The narrow implementation is to compose the chat default once, pass plain MCP text through once, and prevent Runtime’s own preview wrappers from accumulating across [recording](https://github.com/Kasitek-Labs/runtime/blob/aa16ea6c3681c03aacd46ded544cf111f0e1d65a/src/core/run-context.ts#L622), [compaction](https://github.com/Kasitek-Labs/runtime/blob/aa16ea6c3681c03aacd46ded544cf111f0e1d65a/src/context/compaction.ts#L234) and [request planning](https://github.com/Kasitek-Labs/runtime/blob/aa16ea6c3681c03aacd46ded544cf111f0e1d65a/src/context/request-planner.ts#L149). Preserve evidence, access checks, error status, call identity and references. The user can still request permitted technical output.
