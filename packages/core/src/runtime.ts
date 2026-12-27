import {
  createLocalAgentSessionPort,
  createLocalExecutionAdapter,
  createOpenAICompatibleFetchAdapter,
  createDelegateTool,
  createKnowledgeSearchTool,
  createSessionTaskTool,
  type AgentDefinition,
  type AgentSessionPort,
  type AgentSessionPolicy,
  type AgentSessionStore,
  type ContextPolicy,
  type ExecutionAdapter,
  type JsonObject,
  type JsonValue,
  type KnowledgePort,
  type ManagedMemoryPolicy,
  type ManagedMemoryPort,
  type ModelProviderPort,
  type RetrievalConfig,
  type RunEvent,
  type RunIdentity,
  type ToolDefinition,
} from "@kasitek/runtime";
import { createHmac } from "node:crypto";
import type { ServerConfig } from "./config.js";
import { createResilientModelProvider } from "./resilience.js";
import { assertSafeToolUrl, redactSecrets } from "./security.js";
import { McpToolNameConflictError } from "./mcp/errors.js";
import {
  areIdenticalToolBindings,
  describeToolIdentity,
} from "./mcp/tool-identity.js";
import { ToolEffectReconciliationRequiredError, type ToolEffectStore } from "./tool-effects.js";
import type { AgentVersionConfig, DelegateConfig, ToolConfig } from "../../contracts/src/types.js";
import type { CitationMode } from "./knowledge/contracts.js";
import { createWebSearchTools } from "./web-search/tools.js";
import type { WebSearchServicePort } from "./web-search/contracts.js";
import { createUtilityBuiltinTools } from "./builtin-tools.js";
import { appendConversationalInstruction, wantsCommunicationRule } from "./agent-definition.js";

export type ModelFactory = (
  config: AgentVersionConfig,
  tenantId: string,
) => ModelProviderPort | Promise<ModelProviderPort>;

export interface ModelProviderOverride {
  apiKey?: string;
  baseUrl?: string;
}

/**
 * Deterministic model used by clean-install/CI and test configurations
 * (`MODEL_MODE=deterministic`). It never performs network calls and derives
 * its reply solely from the last user message.
 */
export function createDeterministicModelFactory(): ModelFactory {
  return async () => ({
    id: "deterministic-model",
    async generate(request, options) {
      if (options?.signal?.aborted) {
        throw new Error("Model call aborted before execution");
      }
      const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
      const content = `deterministic:${String(lastUser?.content ?? "ready").trim()}`;
      if (options?.onDelta) {
        options.onDelta({ type: "text.delta", delta: content });
      }
      const inputTokens = 20;
      const outputTokens = Math.max(1, Math.ceil(content.length / 4));
      return {
        content,
        toolCalls: [],
        finishReason: "stop",
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
        },
      };
    },
  });
}

export function createDefaultModelFactory(
  config: ServerConfig,
  resolveProvider?: (tenantId: string) => Promise<ModelProviderOverride | undefined>,
): ModelFactory {
  if (config.model.mode === "deterministic") return createDeterministicModelFactory();
  return async (agentConfig, tenantId) => {
    const provider = resolveProvider ? await resolveProvider(tenantId) : undefined;
    const apiKey = provider?.apiKey ?? config.model.apiKey;
    const baseUrl = provider?.baseUrl ?? config.model.baseUrl;
    const agentFallbacks = (agentConfig.model.fallbacks ?? []).map((entry) =>
      typeof entry === "string" ? entry : entry.model,
    );
    return createResilientModelProvider(
      createOpenAICompatibleFetchAdapter({
        apiKey,
        ...(baseUrl ? { baseUrl } : {}),
      }),
      {
        timeoutMs: config.model.timeoutMs,
        maxRetries: config.model.maxRetries,
        ...(config.model.fallbackModel ? { fallbackModel: config.model.fallbackModel } : {}),
        ...(agentFallbacks.length ? { fallbackModels: agentFallbacks } : {}),
        circuitFailureThreshold: config.model.circuitFailureThreshold,
        circuitCooldownMs: config.model.circuitCooldownMs,
      },
    );
  };
}

function defaultToolRisk(tool: ToolConfig): ToolDefinition["risk"] {
  if (tool.kind === "echo") return "read";
  if (tool.kind !== "http") return undefined;
  const host = (() => {
    try {
      return new URL(tool.url ?? "").hostname.toLowerCase();
    } catch {
      return "";
    }
  })();
  if (/(stripe|paypal|checkout|billing|payment)/.test(host)) return "financial";
  if (/(admin|iam|identity|auth0|okta|vault|secrets)/.test(host)) return "admin";
  if (tool.method === "GET") return "read";
  if (tool.method === "DELETE") return "destructive";
  return "write";
}

export function toolDefinition(
  tool: ToolConfig,
  effectStore?: ToolEffectStore,
  onExternalCost?: (record: { toolName: string; costUsd: number }) => void,
  invokeFrontendTool?: AgentKnowledgeOptions["invokeFrontendTool"],
  requestInteraction?: AgentKnowledgeOptions["requestInteraction"],
): ToolDefinition {
  const source =
    tool.source ??
    (tool.kind === "mcp" ? "mcp" : tool.kind === "http" ? "http" : "custom");
  const risk = tool.risk ?? defaultToolRisk(tool);
  const base: ToolDefinition = {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
    source,
    ...(risk ? { risk } : {}),
    displayName: tool.displayName ?? tool.name,
    ...(tool.connectionId ? { connectionId: tool.connectionId } : {}),
    ...(tool.target ? { target: tool.target } : {}),
    ...(tool.displayName ? { displayName: tool.displayName } : {}),
    ...(tool.mcpServerName ? { mcpServerName: tool.mcpServerName } : {}),
    ...(tool.mcpToolName ? { mcpToolName: tool.mcpToolName } : {}),
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
    ...(tool.requiredGrants ? { requiredGrants: tool.requiredGrants } : {}),
    ...(tool.requiresApproval !== undefined ? { requiresApproval: tool.requiresApproval } : {}),
    ...(tool.timeoutMs !== undefined ? { timeoutMs: tool.timeoutMs } : {}),
    async execute(args, ctx): Promise<JsonValue> {
      if (!effectStore) {
        const output = await invokeTool(tool, args, ctx, invokeFrontendTool, requestInteraction);
        if (tool.costPerCallUsd) onExternalCost?.({ toolName: tool.name, costUsd: tool.costPerCallUsd });
        return output;
      }
      const key = ctx.idempotencyKey ?? `${ctx.runId}:${ctx.callId}`;
      const contract =
        tool.retry?.mode === "manual" || tool.retry?.mode === "none"
          ? "manual"
          : "deduplicated";
      const claim = await effectStore.begin(tool.name, key, args as JsonValue, {
        contract,
        providerKey: key,
      });
      if (claim.state === "completed") return claim.output;
      const heartbeat = setInterval(() => {
        void effectStore.renew(tool.name, key).catch(() => undefined);
      }, 30_000);
      (heartbeat as unknown as { unref?: () => void }).unref?.();
      try {
        const output = await invokeTool(tool, args, ctx, invokeFrontendTool, requestInteraction);
        await effectStore.complete(tool.name, key, output);
        if (tool.costPerCallUsd) onExternalCost?.({ toolName: tool.name, costUsd: tool.costPerCallUsd });
        return output;
      } catch (error) {
        const definitive =
          Boolean(error && typeof error === "object" && (error as { definitive?: boolean }).definitive === true);
        const safeMessage = redactSecrets(error instanceof Error ? error.message : String(error));
        const state = await effectStore.fail(tool.name, key, safeMessage, {
          uncertain: contract === "manual" && !definitive,
        });
        if (state === "reconciliation_required") {
          throw new ToolEffectReconciliationRequiredError(tool.name, key, safeMessage, key);
        }
        throw error;
      } finally {
        clearInterval(heartbeat);
      }
    },
  };
  return base;
}

async function invokeTool(
  tool: ToolConfig,
  args: Parameters<ToolDefinition["execute"]>[0],
  ctx: Parameters<ToolDefinition["execute"]>[1],
  invokeFrontendTool?: AgentKnowledgeOptions["invokeFrontendTool"],
  requestInteraction?: AgentKnowledgeOptions["requestInteraction"],
): Promise<JsonValue> {
      if ((tool as { interaction?: boolean }).interaction === true) {
        if (!requestInteraction) {
          return {
            interaction: { error: "interactions are not available on this server", code: "INTERACTION_UNAVAILABLE" },
          } as JsonValue;
        }
        const argsRecord = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
        return requestInteraction({ toolName: tool.name, args: argsRecord, runId: ctx.runId, callId: ctx.callId });
      }
      if ((tool as { frontend?: boolean }).frontend === true) {
        if (!invokeFrontendTool) {
          return {
            frontend: { error: "frontend tools are not available on this server", code: "FRONTEND_UNAVAILABLE" },
            authoritative: false,
          } as JsonValue;
        }
        return invokeFrontendTool({ toolName: tool.name, args, runId: ctx.runId, callId: ctx.callId });
      }
      if (tool.execute) return tool.execute(args, ctx);
      if (tool.kind === "echo") return args as JsonValue;
      if (tool.kind === "mcp") {
        throw new Error(`MCP tool "${tool.name}" must be resolved by the MCP adapter`);
      }
      if (!tool.url) throw new Error(`HTTP tool "${tool.name}" requires a url`);
      const target = assertSafeToolUrl(tool.url, tool.allowedHosts);
      const body = JSON.stringify(args);
      const method = (tool.method ?? "POST").toUpperCase();
      if (method === "GET" || method === "HEAD") {
        for (const [key, value] of Object.entries(args)) {
          if (value === undefined || value === null) continue;
          if (Array.isArray(value)) {
            for (const item of value) target.searchParams.append(key, String(item));
          } else if (typeof value === "object") {
            target.searchParams.set(key, JSON.stringify(value));
          } else {
            target.searchParams.set(key, String(value));
          }
        }
      }
      const timestamp = String(Date.now());
      const signature = tool.signingSecret
        ? createHmac("sha256", tool.signingSecret)
            .update(`${timestamp}\n${tool.method ?? "POST"}\n${target}\n${body}`)
            .digest("hex")
        : undefined;
      const maxAttempts = Math.max(1, tool.retry?.maxAttempts ?? 1);
      const backoffMs = tool.retry?.backoffMs ?? 100;
      let lastError: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(new Error("tool timeout")), tool.timeoutMs ?? 30_000);
        const signal = AbortSignal.any([ctx.signal, controller.signal]);
        try {
          const hasBody = method !== "GET" && method !== "HEAD";
          const response = await fetch(target, {
            method,
            headers: {
              ...(hasBody ? { "content-type": "application/json" } : {}),
              ...(tool.authToken ? { authorization: `Bearer ${tool.authToken}` } : {}),
              [tool.idempotencyHeader ?? "idempotency-key"]: ctx.idempotencyKey ?? `${ctx.runId}:${ctx.callId}`,
              "x-run-id": ctx.runId,
              "x-tenant-id": String(ctx.identity.tenantId ?? ""),
              "x-tool-call-id": ctx.callId,
              "x-timestamp": timestamp,
              ...(signature ? { "x-signature": signature } : {}),
            },
            ...(hasBody ? { body } : {}),
            signal,
          });
          if (response.ok) {
            return (await response.json()) as JsonValue;
          }
          lastError = new Error(`Tool ${tool.name} returned HTTP ${response.status}`);
          if (response.status < 500 && response.status !== 429) {
            (lastError as Error & { definitive?: boolean }).definitive = true;
            throw lastError;
          }
        } catch (error) {
          lastError = error;
          if (ctx.signal.aborted || attempt === maxAttempts) throw error;
        } finally {
          clearTimeout(timeout);
        }
        if (attempt < maxAttempts) await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
  throw lastError instanceof Error ? lastError : new Error(`Tool ${tool.name} failed`);
}

export interface SystemHealthPort {
  check(identity: RunIdentity): Promise<JsonObject>;
}

export interface AgentKnowledgeOptions {
  onExternalCost?: (record: { toolName: string; costUsd: number }) => void;
  invokeFrontendTool?: (input: {
    toolName: string;
    args: unknown;
    runId: string;
    callId: string;
  }) => Promise<JsonValue>;
  requestInteraction?: (input: {
    toolName: string;
    args: Record<string, unknown>;
    runId: string;
    callId: string;
  }) => Promise<JsonValue>;
  knowledge?: KnowledgePort;
  retrieval?: RetrievalConfig;
  citationMode?: CitationMode;
  knowledgeLimit?: number;
  knowledgeFilter?: JsonObject;
  systemHealth?: SystemHealthPort;
  webSearch?: WebSearchServicePort;
  tenantId?: string;
  /** Explicit managed-memory policy for this agent version. */
  managedMemoryPolicy?: ManagedMemoryPolicy;
}

/**
 * Build the Runtime agent definition for one run.
 *
 * `conversational` is resolved per run by the executor for user-facing chat
 * turns only; when true and the version does not opt out, the approved
 * instruction and `conversationalToolResults` presentation are enabled.
 */
export function buildAgentDefinition(
  agentId: string,
  config: AgentVersionConfig,
  tools: readonly ToolConfig[] = [],
  delegates: readonly DelegateConfig[] = [],
  sessionPort?: AgentSessionPort,
  effectStore?: ToolEffectStore,
  knowledgeOptions?: AgentKnowledgeOptions,
  catalog: readonly ToolConfig[] = [],
  runtimeContext?: ContextPolicy,
  /** Resolved per run by the executor for user-facing chat only. */
  conversational = false,
): AgentDefinition {
  const addChecked = (
    list: ToolDefinition[],
    tool: ToolDefinition,
    allowSameIdentity = false,
  ): void => {
    const existing = list.find((entry) => entry.name === tool.name);
    if (existing) {
      const identical =
        areIdenticalToolBindings(existing, tool) ||
        (allowSameIdentity && describeToolIdentity(existing) === describeToolIdentity(tool));
      if (!identical) {
        throw new McpToolNameConflictError([
          {
            normalizedName: tool.name,
            identities: [
              ...new Set([
                describeToolIdentity(existing),
                describeToolIdentity(tool),
              ]),
            ].sort(),
          },
        ]);
      }
      return;
    }
    list.push(tool);
  };
  const definitions: ToolDefinition[] = [];
  for (const tool of tools) {
    addChecked(
      definitions,
      toolDefinition(tool, effectStore, knowledgeOptions?.onExternalCost, knowledgeOptions?.invokeFrontendTool, knowledgeOptions?.requestInteraction),
    );
  }
  const catalogDefinitions: ToolDefinition[] = [];
  for (const tool of catalog) {
    addChecked(
      catalogDefinitions,
      toolDefinition(tool, effectStore, knowledgeOptions?.onExternalCost, knowledgeOptions?.invokeFrontendTool, knowledgeOptions?.requestInteraction),
    );
  }
  if (knowledgeOptions?.knowledge) {
    addChecked(
      definitions,
      {
        ...createKnowledgeSearchTool(knowledgeOptions.knowledge, {
          ...(knowledgeOptions.knowledgeLimit !== undefined
            ? { limit: knowledgeOptions.knowledgeLimit }
            : {}),
          ...(knowledgeOptions.knowledgeFilter
            ? { filter: knowledgeOptions.knowledgeFilter }
            : {}),
        }),
        source: "builtin",
        risk: "read",
        displayName: "Search knowledge",
      },
      true,
    );
  }
  const webToolDefinitions: ToolDefinition[] = [];
  if (knowledgeOptions?.webSearch && knowledgeOptions.tenantId) {
    const webTools = createWebSearchTools(
      knowledgeOptions.webSearch,
      knowledgeOptions.tenantId,
      config.webSearchProvider,
    );
    for (const tool of webTools) {
      if (config.builtinTools?.includes(tool.name)) {
        addChecked(definitions, tool, true);
        webToolDefinitions.push(tool);
      }
    }
  }
  for (const tool of createUtilityBuiltinTools()) {
    if (config.builtinTools?.includes(tool.name)) {
      addChecked(definitions, tool, true);
    }
  }
  const systemHealth = knowledgeOptions?.systemHealth;
  if (config.builtinTools?.includes("system_health") && systemHealth) {
    addChecked(
      definitions,
      {
        name: "kasitek_service_health",
        description:
          "Checks the live health of the Kasitek agent server, database, execution engine, and MCP connections. Use only for Kasitek infrastructure health. Do not use for Linear project, issue, or document status.",
        source: "builtin",
        risk: "read",
        displayName: "Kasitek service health",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        async execute(_args, ctx) {
          return systemHealth.check(ctx.identity);
        },
      },
      true,
    );
  }
  if (sessionPort) {
    for (const delegate of delegates) {
      if (delegate.mode === "session") {
        addChecked(
          definitions,
          createDelegateTool({
            port: sessionPort,
            agentId: delegate.agentId,
            name: delegate.name ?? `delegate_${delegate.agentId.replace(/[^a-zA-Z0-9_]/g, "_")}`,
            ...(delegate.description ? { description: delegate.description } : {}),
            ...(delegate.context ? { context: delegate.context } : {}),
          }),
          true,
        );
      } else {
        const delegateName =
          delegate.name ?? `delegate_${delegate.agentId.replace(/[^a-zA-Z0-9_]/g, "_")}`;
        addChecked(
          definitions,
          createSessionTaskTool({
            port: sessionPort,
            agentId: delegate.agentId,
            name: delegateName,
            ...(delegate.description ? { description: delegate.description } : {}),
            ...(delegate.context ? { context: delegate.context } : {}),
          }),
          true,
        );
      }
    }
  }
  const finalCatalog: ToolDefinition[] = [...catalogDefinitions];
  for (const webTool of webToolDefinitions) {
    addChecked(finalCatalog, webTool, true);
  }
  for (const catalogTool of finalCatalog) {
    const existing = definitions.find((entry) => entry.name === catalogTool.name);
    if (existing && !areIdenticalToolBindings(existing, catalogTool)) {
      throw new McpToolNameConflictError([
        {
          normalizedName: catalogTool.name,
          identities: [
            ...new Set([
              describeToolIdentity(existing),
              describeToolIdentity(catalogTool),
            ]),
          ].sort(),
        },
      ]);
    }
  }
  if (finalCatalog.length > 0) {
    for (const entry of [...definitions, ...finalCatalog]) {
      if (entry.name === "search_tools") {
        throw new McpToolNameConflictError([
          {
            normalizedName: "search_tools",
            identities: [
              ...new Set(["builtin:search_tools", describeToolIdentity(entry)]),
            ].sort(),
          },
        ]);
      }
    }
  }
  const retrieval = knowledgeOptions?.retrieval ?? config.retrieval;
  const limits = {
    ...((config.limits as Record<string, unknown> | undefined) ?? {}),
    ...(config.maxLoadedTools !== undefined ? { maxLoadedTools: config.maxLoadedTools } : {}),
  };
  const webInstruction =
    webToolDefinitions.length > 0
      ? "\n\nYou have live web access through the directly available web_search and web_fetch tools. Use web_search for current web information and web_fetch to read a page. Do not use search_tools to look for them; they are already loaded."
      : "";
  const baseInstructions = `${config.instructions}${webInstruction}`;
  const shouldCompose = conversational && wantsCommunicationRule(config);
  return {
    id: agentId,
    instructions: shouldCompose
      ? appendConversationalInstruction(baseInstructions)
      : baseInstructions,
    ...(shouldCompose ? { conversationalToolResults: true } : {}),
    ...(config.tuning ? { tuning: config.tuning } : {}),
    model: config.model,
    tools: definitions,
    ...(finalCatalog.length > 0 ? { toolCatalog: finalCatalog } : {}),
    ...(config.approvalPolicy ? { approvalPolicy: config.approvalPolicy } : {}),
    ...(runtimeContext ?? config.contextPolicy
      ? { context: runtimeContext ?? config.contextPolicy }
      : {}),
    ...(config.handoffs ? { handoffs: config.handoffs } : {}),
    ...(Object.keys(limits).length > 0
      ? { limits: limits as AgentDefinition["limits"] }
      : {}),
    ...(retrieval ? { retrieval } : {}),
    ...(knowledgeOptions?.managedMemoryPolicy
      ? { managedMemory: knowledgeOptions.managedMemoryPolicy }
      : {}),
  };
}

export function createSessionPort(input: {
  model: ModelProviderPort;
  agents: Record<string, AgentDefinition>;
  store: AgentSessionStore;
  tenantId: string;
  principalId: string;
  grants?: readonly string[];
  policy?: AgentSessionPolicy;
  onEvent?: (event: RunEvent) => void;
  executionAdapter?: ExecutionAdapter;
  knowledge?: KnowledgePort;
  managedMemory?: ManagedMemoryPort;
}): AgentSessionPort {
  return createLocalAgentSessionPort({
    model: input.model,
    executionAdapter: input.executionAdapter ?? createLocalExecutionAdapter(),
    identity: { tenantId: input.tenantId, principalId: input.principalId, grants: input.grants ?? [] },
    agents: input.agents,
    ...(input.managedMemory ? { managedMemory: input.managedMemory } : {}),
    ...(input.knowledge ? { knowledge: input.knowledge } : {}),
    ...(input.store ? { store: input.store } : {}),
    ...(input.policy ? { policy: input.policy } : {}),
    ...(input.onEvent ? { onEvent: input.onEvent } : {}),
  });
}
