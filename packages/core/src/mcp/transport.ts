import {
  CallToolResultSchema,
  ErrorCode,
  ListToolsResultSchema,
  McpError as SdkMcpError,
} from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type {
  JsonSchemaType,
  JsonSchemaValidator,
  jsonSchemaValidator,
} from "@modelcontextprotocol/sdk/validation/types.js";
import type { ServerTracer } from "../telemetry.js";
import type {
  JsonObject,
  JsonSchema,
  JsonValue,
  McpCallToolResult,
  McpClientTransport,
} from "@kasitek/runtime";
import { McpAuthRequired, McpDiscoveryError, McpResponseTooLargeError } from "./errors.js";
import {
  MCP_RESPONSE_LIMITS,
  createResponseBoundedFetch,
  type McpOperationKind,
} from "./response-limits.js";
import type { McpToolDescriptor, McpToolExecution, McpTransportType } from "./types.js";

export interface McpSdkTransportOptions {
  connectionId?: string;
  serverUrl: string;
  transport?: McpTransportType;
  headers?: Record<string, string>;
  authProvider?: OAuthClientProvider;
  fetch?: typeof fetch;
  timeoutMs?: number;
  cacheTtlMs?: number;
  tracer?: ServerTracer;
  /**
   * Discovery traversal bounds. They are intentionally finite so a broken
   * provider cannot make discovery loop forever or return an unbounded
   * catalogue. Defaults are documented in `MCP_DISCOVERY_LIMITS`.
   */
  maxDiscoveryPages?: number;
  maxDiscoveryTools?: number;
  maxDiscoveryResponseBytes?: number;
  /** Maximum decoded size of a single discovery message/page response. */
  maxDiscoveryMessageBytes?: number;
  /** Maximum decoded size of a single tool call response. */
  maxToolResponseBytes?: number;
  /** Total wall-clock deadline for one complete discovery, including connect. Defaults to timeoutMs. */
  discoveryDeadlineMs?: number;
  /** Pre-loaded accepted tool metadata (e.g., from mcp_discovery_snapshots). */
  knownTools?: readonly McpToolDescriptor[];
  /** Custom JSON Schema validator provider for lazy tool output validation. */
  jsonSchemaValidator?: jsonSchemaValidator;
}

/**
 * Documented limits for one complete MCP tool discovery traversal.
 * A discovery is staged in memory and is only published if every page fits
 * within all of these bounds.
 */
export const MCP_DISCOVERY_LIMITS = {
  maxPages: 50,
  maxTools: 2_000,
  maxResponseBytes: 10 * 1024 * 1024,
  deadlineMs: 30_000,
} as const;

export const MCP_DISCOVERY_FAILURE_MESSAGES = {
  cancelled: "MCP tool discovery was cancelled; no tools were published.",
  repeatedCursor:
    "MCP server returned a repeated pagination cursor; discovery was stopped and no tools were published.",
  invalidCursor:
    "MCP server returned an invalid pagination cursor; discovery was stopped and no tools were published.",
  missingTools:
    "MCP server returned an invalid tools/list page; discovery was stopped and no tools were published.",
} as const;

interface ResolvedDiscoveryLimits {
  maxPages: number;
  maxTools: number;
  maxResponseBytes: number;
  deadlineMs: number;
}

interface ActiveDiscoveryState {
  remainingBytes: number;
  pageBytes: number;
  pageBytesObserved: boolean;
  maxPageBytes: number;
  totalLimitBytes: number;
  overflowError?: McpResponseTooLargeError;
}

interface CompiledOutputValidator {
  schemaSignature: string;
  validate: JsonSchemaValidator<unknown>;
}

type SdkListToolsResult = Awaited<ReturnType<Client["listTools"]>>;
type SdkTool = SdkListToolsResult["tools"][number];

export const mcpToolMetrics = {
  calls: 0,
  failures: 0,
  latencyMs: 0,
  samples: 0,
};

function asJsonSchema(value: unknown): JsonSchema {
  return (value ?? { type: "object", properties: {} }) as JsonSchema;
}

function asJsonObject(value: unknown): JsonObject {
  return (value && typeof value === "object" ? value : {}) as JsonObject;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback;
}

export class McpSdkTransport implements McpClientTransport {
  private client?: Client;
  private closed = false;
  private toolsCache?: { tools: readonly McpToolDescriptor[]; expiresAt: number };
  private toolMetadata = new Map<string, McpToolDescriptor>();
  private compiledOutputValidators = new Map<string, CompiledOutputValidator>();
  private schemaValidator?: jsonSchemaValidator;
  private activeDiscovery?: ActiveDiscoveryState;
  private activeDiscoveryController?: AbortController;
  private pendingStreamOverflow?: McpResponseTooLargeError;
  private inflightCalls = new Set<AbortController>();

  constructor(private readonly options: McpSdkTransportOptions) {
    if (options.knownTools?.length) {
      for (const tool of options.knownTools) {
        this.toolMetadata.set(tool.name, tool);
      }
    }
  }

  async listTools(signal?: AbortSignal): Promise<readonly McpToolDescriptor[]> {
    if (signal?.aborted) {
      throw new McpDiscoveryError(MCP_DISCOVERY_FAILURE_MESSAGES.cancelled);
    }
    if (this.toolsCache && this.toolsCache.expiresAt > Date.now()) {
      return this.toolsCache.tools;
    }
    const limits = this.discoveryLimits();
    const discoveryMessageCap = this.discoveryMessageLimit();
    const deadlineAt = Date.now() + limits.deadlineMs;
    const controller = new AbortController();
    let deadlineExpired = false;
    const onCallerAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onCallerAbort, { once: true });
    const timer = setTimeout(() => {
      deadlineExpired = true;
      controller.abort();
    }, limits.deadlineMs);
    timer.unref?.();

    try {
      // Connect before enabling discovery byte accounting so small test limits
      // like maxDiscoveryResponseBytes never reject the initialize handshake.
      const client = await this.connect(controller.signal);
      this.activeDiscovery = {
        remainingBytes: limits.maxResponseBytes,
        pageBytes: 0,
        pageBytesObserved: false,
        maxPageBytes: Math.min(discoveryMessageCap, limits.maxResponseBytes),
        totalLimitBytes: limits.maxResponseBytes,
      };
      this.activeDiscoveryController = controller;

      const descriptors: McpToolDescriptor[] = [];
      const seenNames = new Map<string, string>();
      const seenCursorValues = new Set<string>();
      let cursor: string | undefined;
      let pages = 0;
      let responseBytes = 0;
      for (;;) {
        if (deadlineExpired || Date.now() >= deadlineAt) {
          throw new McpDiscoveryError(
            `MCP tool discovery exceeded its ${limits.deadlineMs}ms total deadline; no tools were published.`,
          );
        }
        if (signal?.aborted) {
          throw new McpDiscoveryError(MCP_DISCOVERY_FAILURE_MESSAGES.cancelled);
        }
        if (pages >= limits.maxPages) {
          throw new McpDiscoveryError(
            `MCP tool discovery exceeded the maximum of ${limits.maxPages} pages; no tools were published.`,
          );
        }
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          throw new McpDiscoveryError(
            `MCP tool discovery exceeded its ${limits.deadlineMs}ms total deadline; no tools were published.`,
          );
        }
        const discoveryState = this.activeDiscovery;
        this.resetDiscoveryPage(discoveryState);

        const request = cursor === undefined
          ? { method: "tools/list" as const }
          : { method: "tools/list" as const, params: { cursor } };
        const result: SdkListToolsResult = await client.request(request, ListToolsResultSchema, {
          signal: controller.signal,
          ...(this.options.timeoutMs && this.options.timeoutMs < remainingMs
            ? { timeout: this.options.timeoutMs }
            : {}),
        });
        const pageOverflow = this.currentDiscoveryOverflow();
        if (pageOverflow) {
          throw this.discoveryOverflowError(pageOverflow, limits);
        }
        if (deadlineExpired || Date.now() >= deadlineAt) {
          throw new McpDiscoveryError(
            `MCP tool discovery exceeded its ${limits.deadlineMs}ms total deadline; no tools were published.`,
          );
        }
        if (signal?.aborted) {
          throw new McpDiscoveryError(MCP_DISCOVERY_FAILURE_MESSAGES.cancelled);
        }
        pages += 1;
        const observedPageBytes = discoveryState.pageBytesObserved
          ? discoveryState.pageBytes
          : Buffer.byteLength(JSON.stringify(result), "utf8");
        responseBytes += observedPageBytes;
        discoveryState.remainingBytes = Math.max(0, limits.maxResponseBytes - responseBytes);
        if (responseBytes > limits.maxResponseBytes) {
          throw new McpDiscoveryError(
            `MCP tool discovery exceeded the maximum response size of ${limits.maxResponseBytes} bytes; no tools were published.`,
          );
        }
        if (!Array.isArray(result.tools)) {
          throw new McpDiscoveryError(MCP_DISCOVERY_FAILURE_MESSAGES.missingTools);
        }
        if (descriptors.length + result.tools.length > limits.maxTools) {
          throw new McpDiscoveryError(
            `MCP tool discovery exceeded the maximum of ${limits.maxTools} tools; no tools were published.`,
          );
        }
        for (const tool of result.tools) {
          const descriptor = this.describeTool(tool);
          const signature = canonicalJson(descriptor);
          const previousSignature = seenNames.get(tool.name);
          if (previousSignature !== undefined) {
            if (previousSignature !== signature) {
              throw new McpDiscoveryError(
                `MCP server returned conflicting metadata for duplicate tool "${tool.name}"; discovery was stopped and no tools were published.`,
              );
            }
            continue;
          }
          seenNames.set(tool.name, signature);
          descriptors.push(descriptor);
        }
        const nextCursor = result.nextCursor;
        if (nextCursor === undefined) break;
        if (typeof nextCursor !== "string" || nextCursor.length === 0) {
          throw new McpDiscoveryError(MCP_DISCOVERY_FAILURE_MESSAGES.invalidCursor);
        }
        if (seenCursorValues.has(nextCursor)) {
          throw new McpDiscoveryError(MCP_DISCOVERY_FAILURE_MESSAGES.repeatedCursor);
        }
        if (responseBytes >= limits.maxResponseBytes) {
          throw new McpDiscoveryError(
            `MCP tool discovery exceeded the maximum response size of ${limits.maxResponseBytes} bytes; no tools were published.`,
          );
        }
        seenCursorValues.add(nextCursor);
        cursor = nextCursor;
      }
      if (deadlineExpired || Date.now() >= deadlineAt) {
        throw new McpDiscoveryError(
          `MCP tool discovery exceeded its ${limits.deadlineMs}ms total deadline; no tools were published.`,
        );
      }
      if (signal?.aborted) {
        throw new McpDiscoveryError(MCP_DISCOVERY_FAILURE_MESSAGES.cancelled);
      }

      const nextToolMetadata = new Map<string, McpToolDescriptor>();
      for (const descriptor of descriptors) {
        nextToolMetadata.set(descriptor.name, descriptor);
      }
      this.toolMetadata = nextToolMetadata;
      for (const [toolName, cached] of this.compiledOutputValidators) {
        const nextDescriptor = nextToolMetadata.get(toolName);
        if (
          !nextDescriptor?.outputSchema ||
          canonicalJson(nextDescriptor.outputSchema) !== cached.schemaSignature
        ) {
          this.compiledOutputValidators.delete(toolName);
        }
      }

      const ttl = this.options.cacheTtlMs ?? 0;
      if (ttl > 0) {
        this.toolsCache = { tools: descriptors, expiresAt: Date.now() + ttl };
      }
      return descriptors;
    } catch (error) {
      if (error instanceof McpDiscoveryError || error instanceof McpAuthRequired) throw error;
      const overflow =
        this.findOverflowError(error, controller.signal) ?? this.activeDiscovery?.overflowError;
      if (overflow) {
        if (this.pendingStreamOverflow === overflow) {
          this.pendingStreamOverflow = undefined;
        }
        throw this.discoveryOverflowError(overflow, limits);
      }
      throw this.mapDiscoveryError(error, signal, deadlineExpired, limits);
    } finally {
      const discoveryOverflow = this.activeDiscovery?.overflowError;
      if (discoveryOverflow && this.pendingStreamOverflow === discoveryOverflow) {
        this.pendingStreamOverflow = undefined;
      }
      this.activeDiscovery = undefined;
      this.activeDiscoveryController = undefined;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  async callTool(
    name: string,
    args: JsonObject,
    signal?: AbortSignal,
    meta?: JsonObject,
  ): Promise<McpCallToolResult> {
    const toolMeta = this.toolMetadata.get(name);
    if (toolMeta?.execution?.taskSupport === "required") {
      const error = new SdkMcpError(
        ErrorCode.InvalidRequest,
        `Tool "${name}" requires task-based execution and cannot be invoked through tools/call.`,
      );
      (error as Error & { definitive?: boolean }).definitive = true;
      throw error;
    }
    if (signal?.aborted) {
      throw this.createPreDispatchAbortError(signal);
    }

    let client: Client;
    try {
      client = await this.connect(signal);
    } catch (error) {
      const mapped = this.mapError(error);
      if (mapped instanceof McpAuthRequired) {
        (mapped as Error & { definitive?: boolean }).definitive = true;
      }
      throw mapped;
    }
    if (signal?.aborted) {
      throw this.createPreDispatchAbortError(signal);
    }

    const callController = new AbortController();
    this.inflightCalls.add(callController);
    const onCallerAbort = () => callController.abort(signal?.reason);
    signal?.addEventListener("abort", onCallerAbort, { once: true });

    const started = Date.now();
    const span = this.options.tracer?.startSpan("mcp.tool.call", {
      ...(this.options.connectionId ? { connectionId: this.options.connectionId } : {}),
      toolName: name,
    });
    try {
      const result = await client.request(
        {
          method: "tools/call",
          params: {
            name,
            arguments: args,
            ...(meta ? { _meta: meta } : {}),
          },
        },
        CallToolResultSchema,
        {
          signal: callController.signal,
          ...(this.options.timeoutMs ? { timeout: this.options.timeoutMs } : {}),
        },
      );
      if (callController.signal.aborted && callController.signal.reason instanceof McpResponseTooLargeError) {
        throw callController.signal.reason;
      }
      if (result.isError) {
        mcpToolMetrics.calls += 1;
        span?.setAttribute("outcome", "tool_error");
        return {
          content: result.content as JsonValue,
          isError: true,
          ...(result.structuredContent !== undefined
            ? { structuredContent: result.structuredContent as JsonValue }
            : {}),
        };
      }
      if (toolMeta?.outputSchema) {
        if (result.structuredContent === undefined) {
          throw new SdkMcpError(
            ErrorCode.InvalidRequest,
            `Tool ${name} has an output schema but did not return structured content`,
          );
        }
        const validate = this.getOutputValidator(name, toolMeta.outputSchema);
        const validation = validate(result.structuredContent);
        if (!validation.valid) {
          throw new SdkMcpError(
            ErrorCode.InvalidParams,
            `Structured content does not match the tool's output schema: ${validation.errorMessage}`,
          );
        }
      }
      mcpToolMetrics.calls += 1;
      span?.setAttribute("outcome", "ok");
      return {
        content: result.content as JsonValue,
        ...(result.isError !== undefined && result.isError !== null
          ? { isError: Boolean(result.isError) }
          : {}),
        ...(result.structuredContent !== undefined
          ? { structuredContent: result.structuredContent as JsonValue }
          : {}),
      };
    } catch (error) {
      mcpToolMetrics.failures += 1;
      span?.setAttribute("outcome", "error");
      const overflow = this.findOverflowError(error, callController.signal);
      if (overflow) {
        if (this.pendingStreamOverflow === overflow) {
          this.pendingStreamOverflow = undefined;
        }
        span?.setAttribute("error", overflow.name);
        throw overflow;
      }
      span?.setAttribute("error", error instanceof Error ? error.name : "MCPError");
      throw this.mapError(error);
    } finally {
      this.inflightCalls.delete(callController);
      signal?.removeEventListener("abort", onCallerAbort);
      mcpToolMetrics.latencyMs += Date.now() - started;
      mcpToolMetrics.samples += 1;
      span?.setAttribute("durationMs", Date.now() - started);
      span?.end();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.activeDiscoveryController?.abort();
    for (const controller of this.inflightCalls) {
      controller.abort();
    }
    this.inflightCalls.clear();
    const client = this.client;
    this.client = undefined;
    if (client) await client.close().catch(() => undefined);
  }

  private discoveryLimits(): ResolvedDiscoveryLimits {
    return {
      maxPages: positiveLimit(this.options.maxDiscoveryPages, MCP_DISCOVERY_LIMITS.maxPages),
      maxTools: positiveLimit(this.options.maxDiscoveryTools, MCP_DISCOVERY_LIMITS.maxTools),
      maxResponseBytes: positiveLimit(
        this.options.maxDiscoveryResponseBytes,
        MCP_DISCOVERY_LIMITS.maxResponseBytes,
      ),
      deadlineMs: positiveLimit(
        this.options.discoveryDeadlineMs ?? this.options.timeoutMs,
        MCP_DISCOVERY_LIMITS.deadlineMs,
      ),
    };
  }

  private discoveryMessageLimit(): number {
    return positiveLimit(
      this.options.maxDiscoveryMessageBytes,
      MCP_RESPONSE_LIMITS.maxDiscoveryMessageBytes,
    );
  }

  private toolResponseLimit(): number {
    return positiveLimit(
      this.options.maxToolResponseBytes,
      MCP_RESPONSE_LIMITS.maxToolResultBytes,
    );
  }

  private describeTool(tool: SdkTool): McpToolDescriptor {
    return {
      name: tool.name,
      ...(tool.title ? { title: tool.title } : {}),
      ...(tool.description ? { description: tool.description } : {}),
      inputSchema: asJsonSchema(tool.inputSchema),
      ...(tool.outputSchema ? { outputSchema: asJsonSchema(tool.outputSchema) } : {}),
      ...(tool.annotations ? { annotations: asJsonObject(tool.annotations) } : {}),
      securitySchemes: Array.isArray(tool._meta?.securitySchemes)
        ? (tool._meta.securitySchemes as JsonObject[])
        : [],
      ...(tool.execution ? { execution: asJsonObject(tool.execution) as McpToolExecution } : {}),
    };
  }

  private resetDiscoveryPage(state: ActiveDiscoveryState): void {
    state.pageBytes = 0;
    state.pageBytesObserved = false;
    state.overflowError = undefined;
  }

  private currentDiscoveryOverflow(): McpResponseTooLargeError | undefined {
    return this.activeDiscovery?.overflowError;
  }

  private getOutputValidator(name: string, outputSchema: JsonSchema): JsonSchemaValidator<unknown> {
    const schemaSignature = canonicalJson(outputSchema);
    const cached = this.compiledOutputValidators.get(name);
    if (cached && cached.schemaSignature === schemaSignature) {
      return cached.validate;
    }
    this.schemaValidator ??= this.options.jsonSchemaValidator ?? new AjvJsonSchemaValidator();
    const validate = this.schemaValidator.getValidator(outputSchema as JsonSchemaType);
    this.compiledOutputValidators.set(name, { schemaSignature, validate });
    return validate;
  }

  private createPreDispatchAbortError(signal: AbortSignal): Error {
    const reason = signal.reason;
    const message = reason instanceof Error ? reason.message : "The operation was aborted.";
    const error = new Error(message);
    error.name = reason instanceof Error ? reason.name : "AbortError";
    (error as Error & { definitive?: boolean }).definitive = true;
    return error;
  }

  private findOverflowError(
    error: unknown,
    signal?: AbortSignal,
  ): McpResponseTooLargeError | undefined {
    let current: unknown = error;
    const seen = new Set<unknown>();
    while (current && typeof current === "object" && !seen.has(current)) {
      seen.add(current);
      if (current instanceof McpResponseTooLargeError) return current;
      current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
    }
    if (signal?.aborted && signal.reason instanceof McpResponseTooLargeError) {
      return signal.reason;
    }
    return undefined;
  }

  private discoveryOverflowError(
    overflow: McpResponseTooLargeError,
    limits: ResolvedDiscoveryLimits,
  ): McpDiscoveryError {
    if (
      this.activeDiscovery &&
      this.activeDiscovery.maxPageBytes < this.activeDiscovery.totalLimitBytes &&
      overflow.limitBytes === this.activeDiscovery.maxPageBytes
    ) {
      return new McpDiscoveryError(
        `MCP tool discovery page exceeded the maximum message size of ${overflow.limitBytes} bytes; no tools were published.`,
      );
    }
    if (!this.activeDiscovery && overflow.operation === "protocol") {
      return new McpDiscoveryError(
        `MCP tool discovery exceeded the maximum message size of ${overflow.limitBytes} bytes; no tools were published.`,
      );
    }
    return new McpDiscoveryError(
      `MCP tool discovery exceeded the maximum response size of ${limits.maxResponseBytes} bytes; no tools were published.`,
    );
  }

  private mapDiscoveryError(
    error: unknown,
    callerSignal: AbortSignal | undefined,
    deadlineExpired: boolean,
    limits: ResolvedDiscoveryLimits,
  ): Error {
    if (error instanceof McpDiscoveryError || error instanceof McpAuthRequired) return error;
    if (deadlineExpired) {
      return new McpDiscoveryError(
        `MCP tool discovery exceeded its ${limits.deadlineMs}ms total deadline; no tools were published.`,
      );
    }
    if (callerSignal?.aborted) {
      return new McpDiscoveryError(MCP_DISCOVERY_FAILURE_MESSAGES.cancelled);
    }
    const mapped = this.mapError(error);
    if (mapped instanceof McpAuthRequired) return mapped;
    // Provider error text may echo cursors, credentials or entire response bodies.
    return new McpDiscoveryError("MCP tool discovery failed. Check the server connection and retry.");
  }

  private async connect(signal?: AbortSignal): Promise<Client> {
    if (this.closed) throw new Error("MCP transport is closed");
    if (this.client) return this.client;
    const client = new Client(
      { name: "agent-server", version: "0.1.0" },
      { capabilities: {} },
    );
    const url = new URL(this.options.serverUrl);
    const transportRef: { current?: SSEClientTransport | StreamableHTTPClientTransport } = {};

    const abortForStreamOverflow = (overflow: McpResponseTooLargeError): void => {
      if (this.activeDiscovery && overflow.operation === "discovery") {
        this.activeDiscovery.overflowError = overflow;
        this.activeDiscoveryController?.abort(overflow);
      }
      for (const controller of this.inflightCalls) {
        controller.abort(overflow);
      }
      if (this.client === client) {
        this.client = undefined;
      }
      void transportRef.current?.close().catch(() => undefined);
      void client.close().catch(() => undefined);
    };

    const boundedFetch = createResponseBoundedFetch(this.options.fetch ?? globalThis.fetch, {
      getMaxBytes: (op: McpOperationKind) => {
        if (op === "discovery") {
          if (this.activeDiscovery) {
            return Math.max(
              1,
              Math.min(this.activeDiscovery.maxPageBytes, this.activeDiscovery.remainingBytes),
            );
          }
          return this.discoveryMessageLimit();
        }
        if (op === "tool_call") {
          return this.toolResponseLimit();
        }
        return this.discoveryMessageLimit();
      },
      getActiveStreamOperation: (): McpOperationKind => {
        if (this.activeDiscovery) return "discovery";
        if (this.inflightCalls.size > 0) return "tool_call";
        return "protocol";
      },
      maxErrorBodyBytes: MCP_RESPONSE_LIMITS.maxErrorBodyBytes,
      onResponseBytes: (op: McpOperationKind, decodedBytes: number) => {
        if (op === "discovery" && this.activeDiscovery) {
          this.activeDiscovery.pageBytes += decodedBytes;
          this.activeDiscovery.pageBytesObserved = true;
        }
      },
      onOverflow: (overflow: McpResponseTooLargeError) => {
        if (overflow.operation === "discovery" && this.activeDiscovery) {
          this.activeDiscovery.overflowError = overflow;
        }
        this.pendingStreamOverflow = overflow;
        if (this.options.transport === "sse") {
          abortForStreamOverflow(overflow);
        }
      },
    });

    client.onerror = (error) => {
      const overflow = this.pendingStreamOverflow;
      if (!overflow) return;
      const text = error instanceof Error ? error.message : String(error);
      if (text.includes("SSE stream disconnected") && text.includes(overflow.message)) {
        this.pendingStreamOverflow = undefined;
        abortForStreamOverflow(overflow);
      }
    };

    const common = {
      ...(this.options.authProvider ? { authProvider: this.options.authProvider } : {}),
      fetch: boundedFetch,
      ...(this.options.headers ? { requestInit: { headers: this.options.headers } } : {}),
      redirectPolicy: "same-origin" as const,
    };
    const transport =
      this.options.transport === "sse"
        ? new SSEClientTransport(url, common)
        : new StreamableHTTPClientTransport(url, common);
    transportRef.current = transport;
    try {
      await client.connect(transport, {
        ...(signal ? { signal } : {}),
        ...(this.options.timeoutMs ? { timeout: this.options.timeoutMs } : {}),
      });
    } catch (error) {
      await client.close().catch(() => undefined);
      const overflow =
        this.options.transport === "sse" && this.pendingStreamOverflow
          ? this.pendingStreamOverflow
          : this.findOverflowError(error, signal);
      if (overflow) {
        if (this.pendingStreamOverflow === overflow) {
          this.pendingStreamOverflow = undefined;
        }
        throw overflow;
      }
      throw this.mapError(error);
    }
    if (this.closed) {
      await client.close().catch(() => undefined);
      throw new Error("MCP transport is closed");
    }
    this.client = client;
    return client;
  }

  private mapError(error: unknown): Error {
    if (error instanceof UnauthorizedError) {
      return new McpAuthRequired(
        "This MCP connection needs to be authorized before it can be used",
        this.options.connectionId,
      );
    }
    if (error instanceof Error) return error;
    return new Error(String(error));
  }
}
