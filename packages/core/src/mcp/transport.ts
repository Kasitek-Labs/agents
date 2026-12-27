import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ServerTracer } from "../telemetry.js";
import type {
  JsonObject,
  JsonSchema,
  JsonValue,
  McpCallToolResult,
  McpClientTransport,
} from "@kasitek/runtime";
import { McpAuthRequired, McpDiscoveryError } from "./errors.js";
import type { McpToolDescriptor, McpTransportType } from "./types.js";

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
  /** Total wall-clock deadline for one complete discovery, including connect. Defaults to timeoutMs. */
  discoveryDeadlineMs?: number;
  /** Pre-loaded accepted tool metadata (e.g., from mcp_discovery_snapshots). */
  knownTools?: readonly McpToolDescriptor[];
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
  private lastCompleteDiscovery?: { rawTools: readonly SdkTool[] };

  constructor(private readonly options: McpSdkTransportOptions) {}

  async listTools(signal?: AbortSignal): Promise<readonly McpToolDescriptor[]> {
    if (signal?.aborted) {
      throw new McpDiscoveryError(MCP_DISCOVERY_FAILURE_MESSAGES.cancelled);
    }
    if (this.toolsCache && this.toolsCache.expiresAt > Date.now()) {
      return this.toolsCache.tools;
    }
    const limits = this.discoveryLimits();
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
      const client = await this.connect(controller.signal);
      const rawTools: SdkTool[] = [];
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
        // SDK listTools replaces live validators on every page. Use its
        // underlying request and schema, then publish metadata only once.
        const request = cursor === undefined
          ? { method: "tools/list" as const }
          : { method: "tools/list" as const, params: { cursor } };
        const result: SdkListToolsResult = await client.request(request, ListToolsResultSchema, {
          signal: controller.signal,
          ...(this.options.timeoutMs && this.options.timeoutMs < remainingMs
            ? { timeout: this.options.timeoutMs }
            : {}),
        });
        if (deadlineExpired || Date.now() >= deadlineAt) {
          throw new McpDiscoveryError(
            `MCP tool discovery exceeded its ${limits.deadlineMs}ms total deadline; no tools were published.`,
          );
        }
        if (signal?.aborted) {
          throw new McpDiscoveryError(MCP_DISCOVERY_FAILURE_MESSAGES.cancelled);
        }
        pages += 1;
        responseBytes += Buffer.byteLength(JSON.stringify(result), "utf8");
        if (responseBytes > limits.maxResponseBytes) {
          throw new McpDiscoveryError(
            `MCP tool discovery exceeded the maximum response size of ${limits.maxResponseBytes} bytes; no tools were published.`,
          );
        }
        if (!Array.isArray(result.tools)) {
          throw new McpDiscoveryError(MCP_DISCOVERY_FAILURE_MESSAGES.missingTools);
        }
        if (rawTools.length + result.tools.length > limits.maxTools) {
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
          rawTools.push(tool);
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
      // The SDK replaces its metadata/output-validator cache on every
      // listTools page. Re-register the complete staged catalogue on the same
      // client so early-page output schemas remain validated on callTool.
      try {
        this.cacheSdkToolMetadata(client, rawTools);
      } catch (error) {
        this.restoreSdkToolMetadata(client);
        throw error;
      }
      this.lastCompleteDiscovery = { rawTools };
      const ttl = this.options.cacheTtlMs ?? 0;
      if (ttl > 0) {
        this.toolsCache = { tools: descriptors, expiresAt: Date.now() + ttl };
      }
      return descriptors;
    } catch (error) {
      if (error instanceof McpDiscoveryError || error instanceof McpAuthRequired) throw error;
      throw this.mapDiscoveryError(error, signal, deadlineExpired, limits);
    } finally {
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
    const client = await this.connect(signal);
    const started = Date.now();
    const span = this.options.tracer?.startSpan("mcp.tool.call", {
      ...(this.options.connectionId ? { connectionId: this.options.connectionId } : {}),
      toolName: name,
    });
    try {
      const result = await client.callTool(
        { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
        undefined,
        {
          ...(signal ? { signal } : {}),
          ...(this.options.timeoutMs ? { timeout: this.options.timeoutMs } : {}),
        },
      );
      mcpToolMetrics.calls += 1;
      span?.setAttribute("outcome", result.isError ? "tool_error" : "ok");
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
      span?.setAttribute("error", error instanceof Error ? error.name : "MCPError");
      throw this.mapError(error);
    } finally {
      mcpToolMetrics.latencyMs += Date.now() - started;
      mcpToolMetrics.samples += 1;
      span?.setAttribute("durationMs", Date.now() - started);
      span?.end();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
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
    };
  }

  private cacheSdkToolMetadata(client: Client, tools: readonly SdkTool[]): void {
    // The installed SDK keeps this helper private in its declaration file but
    // exposes it on the client instance and documents it as the post-listTools
    // metadata cache hook.
    const target = client as unknown as {
      cacheToolMetadata?: (tools: readonly SdkTool[]) => void;
    };
    if (!target.cacheToolMetadata) {
      throw new McpDiscoveryError("MCP SDK metadata validation unavailable. Check the SDK version.");
    }
    target.cacheToolMetadata(tools);
  }

  private restoreSdkToolMetadata(client: Client): void {
    this.cacheSdkToolMetadata(client, this.lastCompleteDiscovery?.rawTools ?? []);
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
    const common = {
      ...(this.options.authProvider ? { authProvider: this.options.authProvider } : {}),
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
      ...(this.options.headers ? { requestInit: { headers: this.options.headers } } : {}),
      redirectPolicy: "same-origin" as const,
    };
    const transport =
      this.options.transport === "sse"
        ? new SSEClientTransport(url, common)
        : new StreamableHTTPClientTransport(url, common);
    try {
      await client.connect(transport, {
        ...(signal ? { signal } : {}),
        ...(this.options.timeoutMs ? { timeout: this.options.timeoutMs } : {}),
      });
    } catch (error) {
      await client.close().catch(() => undefined);
      throw this.mapError(error);
    }
    if (this.options.knownTools?.length && !this.lastCompleteDiscovery) {
      this.cacheSdkToolMetadata(client, this.options.knownTools as unknown as readonly SdkTool[]);
      this.lastCompleteDiscovery = { rawTools: this.options.knownTools as unknown as readonly SdkTool[] };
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
