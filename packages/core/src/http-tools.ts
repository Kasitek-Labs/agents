import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { JsonValue, ToolExecutionContext } from "@kasitek/runtime";
import type { ToolConfig } from "../../contracts/src/types.js";
import { McpResponseTooLargeError } from "./mcp/errors.js";
import { createJsonByteGuardStream } from "./mcp/response-limits.js";
import { isPrivateAddress } from "./mcp/url.js";
import { redactSecrets } from "./security.js";

export const HTTP_TOOL_LIMITS = {
  maxResponseBytes: 4 * 1024 * 1024,
  maxRedirects: 5,
  maxRetryAfterMs: 30_000,
  defaultTimeoutMs: 30_000,
  maxTotalDeadlineMs: 120_000,
} as const;

export const PROTECTED_HTTP_HEADERS = new Set<string>([
  "authorization",
  "proxy-authorization",
  "cookie",
  "host",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-real-ip",
  "connection",
  "content-length",
  "transfer-encoding",
  "x-signature",
  "x-timestamp",
  "x-run-id",
  "x-tenant-id",
  "x-tool-call-id",
]);

const REDIRECT_STATUSES = new Set<number>([301, 302, 303, 307, 308]);

export interface HttpToolErrorOptions {
  statusCode?: number;
  retryable: boolean;
  definitive: boolean;
  contentType?: string;
}

export class HttpToolError extends Error {
  readonly code: string;
  readonly statusCode?: number;
  readonly retryable: boolean;
  readonly definitive: boolean;
  readonly contentType?: string;

  constructor(code: string, message: string, options: HttpToolErrorOptions) {
    super(redactSecrets(message));
    this.name = "HttpToolError";
    this.code = code;
    this.retryable = options.retryable;
    this.definitive = options.definitive;
    if (options.statusCode !== undefined) this.statusCode = options.statusCode;
    if (options.contentType !== undefined) this.contentType = options.contentType;
  }
}

export interface ValidateHttpDestinationOptions {
  approvedOrigin?: string;
  allowedHosts?: readonly string[];
  allowPrivateUrls?: boolean;
}

export async function validateHttpDestination(
  rawUrl: string,
  options?: ValidateHttpDestinationOptions,
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpToolError("HTTP_INVALID_URL", `Invalid tool URL: ${rawUrl}`, {
      retryable: false,
      definitive: true,
    });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new HttpToolError("HTTP_INVALID_URL", `Tool URL must use http or https: ${rawUrl}`, {
      retryable: false,
      definitive: true,
    });
  }
  if (url.username || url.password) {
    throw new HttpToolError(
      "HTTP_INVALID_URL",
      "Tool URL must not contain embedded credentials",
      {
        retryable: false,
        definitive: true,
      },
    );
  }
  if (url.hash) {
    throw new HttpToolError("HTTP_INVALID_URL", "Tool URL must not contain a fragment", {
      retryable: false,
      definitive: true,
    });
  }
  if (options?.approvedOrigin) {
    let approved: URL;
    try {
      approved = new URL(options.approvedOrigin);
    } catch {
      throw new HttpToolError(
        "HTTP_ORIGIN_MISMATCH",
        "Invalid approved origin for HTTP tool",
        {
          retryable: false,
          definitive: true,
        },
      );
    }
    if (url.origin !== approved.origin) {
      throw new HttpToolError(
        "HTTP_ORIGIN_MISMATCH",
        `Tool URL origin ${url.origin} does not match approved origin ${approved.origin}`,
        {
          retryable: false,
          definitive: true,
        },
      );
    }
  }
  const rawHost = url.hostname.toLowerCase();
  const hostname = rawHost.replace(/^\[|\]$/g, "");
  const normalizedAllowedHosts = options?.allowedHosts?.map((entry) => entry.toLowerCase()) ?? [];
  const explicitlyAllowed =
    normalizedAllowedHosts.length > 0 &&
    (normalizedAllowedHosts.includes(rawHost) || normalizedAllowedHosts.includes(hostname));
  if (normalizedAllowedHosts.length > 0 && !explicitlyAllowed) {
    throw new HttpToolError(
      "HTTP_HOST_NOT_ALLOWED",
      `Tool URL host is not in the allowlist: ${rawHost}`,
      {
        retryable: false,
        definitive: true,
      },
    );
  }
  const skipPrivateCheck =
    options?.allowPrivateUrls === true ||
    (options?.allowPrivateUrls === undefined && explicitlyAllowed);
  if (!skipPrivateCheck) {
    if (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local")
    ) {
      throw new HttpToolError(
        "HTTP_PRIVATE_ADDRESS_BLOCKED",
        `Tool URL target is not allowed: ${rawHost}`,
        {
          retryable: false,
          definitive: true,
        },
      );
    }
    if (isIP(hostname)) {
      if (isPrivateAddress(hostname)) {
        throw new HttpToolError(
          "HTTP_PRIVATE_ADDRESS_BLOCKED",
          `Tool URL target is not allowed: ${rawHost}`,
          {
            retryable: false,
            definitive: true,
          },
        );
      }
      return url;
    }
    let addresses: Array<{ address: string }>;
    try {
      addresses = await lookup(hostname, { all: true, verbatim: true });
    } catch {
      throw new HttpToolError(
        "HTTP_DNS_RESOLUTION_FAILED",
        `Could not resolve tool host: ${rawHost}`,
        {
          retryable: false,
          definitive: false,
        },
      );
    }
    if (addresses.length === 0) {
      throw new HttpToolError(
        "HTTP_DNS_RESOLUTION_FAILED",
        `Could not resolve tool host: ${rawHost}`,
        {
          retryable: false,
          definitive: false,
        },
      );
    }
    if (addresses.some((entry) => isPrivateAddress(entry.address))) {
      throw new HttpToolError(
        "HTTP_PRIVATE_ADDRESS_BLOCKED",
        `Tool URL resolved to a private or loopback address: ${rawHost}`,
        {
          retryable: false,
          definitive: true,
        },
      );
    }
  }
  return url;
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  maxMs: number = HTTP_TOOL_LIMITS.maxRetryAfterMs,
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return undefined;
    return Math.min(Math.max(0, Math.round(seconds * 1000)), maxMs);
  }
  if (/^-\d+(?:\.\d+)?$/.test(trimmed)) return 0;
  const parsedDate = Date.parse(trimmed);
  if (Number.isNaN(parsedDate)) return undefined;
  return Math.min(Math.max(0, parsedDate - Date.now()), maxMs);
}

export async function readBoundedBodyBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const guarded = createJsonByteGuardStream(response.body, {
    maxBytes,
    operation: "tool_call",
  });
  const reader = guarded.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    }
  } catch (error) {
    if (
      error instanceof McpResponseTooLargeError ||
      (error instanceof Error && error.message.includes("exceeded the maximum allowed size"))
    ) {
      throw new HttpToolError(
        "HTTP_RESPONSE_TOO_LARGE",
        `HTTP tool response exceeded the maximum allowed size of ${maxBytes} bytes`,
        {
          statusCode: response.status,
          retryable: false,
          definitive: false,
        },
      );
    }
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader may already be released or detached after cancel/error.
    }
  }
  if (totalBytes === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export function parseHttpResponsePayload(
  response: Response,
  bodyBytes: Uint8Array,
): JsonValue {
  if (response.status === 204 || response.status === 205 || bodyBytes.byteLength === 0) {
    return { ok: true, status: response.status, empty: true };
  }
  const rawContentType = response.headers.get("content-type") ?? "";
  const essence = rawContentType.split(";")[0]!.trim().toLowerCase();
  if (essence === "application/json" || essence.endsWith("+json")) {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bodyBytes);
    try {
      return JSON.parse(text) as JsonValue;
    } catch {
      throw new HttpToolError(
        "HTTP_MALFORMED_RESPONSE",
        "HTTP tool returned malformed JSON response",
        {
          statusCode: response.status,
          retryable: false,
          definitive: false,
          contentType: essence,
        },
      );
    }
  }
  if (essence === "text/plain") {
    return new TextDecoder("utf-8", { fatal: false }).decode(bodyBytes);
  }
  throw new HttpToolError(
    "HTTP_UNEXPECTED_CONTENT_TYPE",
    essence
      ? `HTTP tool returned unexpected content-type: ${essence}`
      : "HTTP tool returned a non-empty response without a content-type header",
    {
      statusCode: response.status,
      retryable: false,
      definitive: false,
      contentType: essence,
    },
  );
}

function hasCrlf(value: string): boolean {
  return /[\r\n]/.test(value);
}

function scrubToolSecrets(message: string, tool: ToolConfig): string {
  let out = redactSecrets(message);
  const secrets: string[] = [];
  if (tool.authToken) secrets.push(tool.authToken);
  if (tool.signingSecret) secrets.push(tool.signingSecret);
  if (tool.httpAuth) {
    if (tool.httpAuth.type === "bearer") secrets.push(tool.httpAuth.token);
    else if (tool.httpAuth.type === "api_key") secrets.push(tool.httpAuth.value);
    else if (tool.httpAuth.type === "basic") secrets.push(tool.httpAuth.password);
    else if (tool.httpAuth.type === "custom_headers") {
      secrets.push(...Object.values(tool.httpAuth.headers));
    }
  }
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join("[REDACTED]");
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }
  return out;
}

function assertValidHeaderPart(name: string, value: string): string {
  const trimmed = name.trim();
  if (!trimmed || hasCrlf(trimmed) || hasCrlf(value)) {
    throw new HttpToolError(
      "HTTP_INVALID_HEADER",
      "HTTP tool header contains invalid characters",
      {
        retryable: false,
        definitive: true,
      },
    );
  }
  return trimmed.toLowerCase();
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    throw new HttpToolError("HTTP_ABORTED", "HTTP tool call was aborted", {
      retryable: false,
      definitive: false,
    });
  }
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new HttpToolError("HTTP_ABORTED", "HTTP tool call was aborted", {
          retryable: false,
          definitive: false,
        }),
      );
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function applyToolAuth(
  target: URL,
  headers: Record<string, string>,
  tool: ToolConfig,
): void {
  if (tool.httpAuth) {
    switch (tool.httpAuth.type) {
      case "none":
        break;
      case "bearer": {
        const rawName = tool.httpAuth.headerName ?? "authorization";
        const prefix = tool.httpAuth.prefix ?? "Bearer ";
        const value = `${prefix}${tool.httpAuth.token}`;
        const lower = assertValidHeaderPart(rawName, value);
        if (lower !== "authorization" && PROTECTED_HTTP_HEADERS.has(lower)) {
          throw new HttpToolError(
            "HTTP_PROTECTED_HEADER",
            `Header "${lower}" is protected and cannot be overridden`,
            { retryable: false, definitive: true },
          );
        }
        headers[lower] = value;
        break;
      }
      case "api_key": {
        if (hasCrlf(tool.httpAuth.name) || hasCrlf(tool.httpAuth.value)) {
          throw new HttpToolError(
            "HTTP_INVALID_HEADER",
            "HTTP tool credential contains invalid characters",
            { retryable: false, definitive: true },
          );
        }
        if (tool.httpAuth.location === "header") {
          const lower = assertValidHeaderPart(tool.httpAuth.name, tool.httpAuth.value);
          if (lower !== "authorization" && PROTECTED_HTTP_HEADERS.has(lower)) {
            throw new HttpToolError(
              "HTTP_PROTECTED_HEADER",
              `Header "${lower}" is protected and cannot be overridden`,
              { retryable: false, definitive: true },
            );
          }
          headers[lower] = tool.httpAuth.value;
        } else {
          target.searchParams.set(tool.httpAuth.name, tool.httpAuth.value);
        }
        break;
      }
      case "basic": {
        const encoded = Buffer.from(`${tool.httpAuth.username}:${tool.httpAuth.password}`).toString(
          "base64",
        );
        const value = `Basic ${encoded}`;
        assertValidHeaderPart("authorization", value);
        headers["authorization"] = value;
        break;
      }
      case "custom_headers": {
        for (const [rawName, value] of Object.entries(tool.httpAuth.headers)) {
          const lower = assertValidHeaderPart(rawName, value);
          if (PROTECTED_HTTP_HEADERS.has(lower)) continue;
          headers[lower] = value;
        }
        break;
      }
    }
  } else if (tool.authToken) {
    const value = `Bearer ${tool.authToken}`;
    assertValidHeaderPart("authorization", value);
    headers["authorization"] = value;
  }
}

export function applySignedRuntimeHeaders(
  target: URL,
  headers: Record<string, string>,
  tool: Pick<ToolConfig, "signingSecret" | "idempotencyHeader">,
  methodForSignature: string,
  body: string,
  ctx: Pick<ToolExecutionContext, "runId" | "callId" | "idempotencyKey"> & {
    identity: Pick<ToolExecutionContext["identity"], "tenantId" | "principalId">;
  },
): void {
  const timestamp = String(Date.now());
  const signature = tool.signingSecret
    ? createHmac("sha256", tool.signingSecret)
        .update(`${timestamp}\n${methodForSignature}\n${target}\n${body}`)
        .digest("hex")
    : undefined;
  const idempotencyKey = ctx.idempotencyKey ?? `${ctx.runId}:${ctx.callId}`;
  const idempotencyHeader = assertValidHeaderPart(
    tool.idempotencyHeader ?? "idempotency-key",
    idempotencyKey,
  );
  headers[idempotencyHeader] = idempotencyKey;
  headers["x-run-id"] = ctx.runId;
  headers["x-tenant-id"] = String(ctx.identity.tenantId ?? "");
  headers["x-tool-call-id"] = ctx.callId;
  headers["x-timestamp"] = timestamp;
  if (signature) {
    headers["x-signature"] = signature;
  }
}

interface PerformHttpRequestParams {
  tool: ToolConfig;
  target: URL;
  method: string;
  headers: Record<string, string>;
  body: string;
  hasBody: boolean;
  hasCredentials: boolean;
  destinationOptions: ValidateHttpDestinationOptions;
  ctx: ToolExecutionContext;
  fetchImpl: typeof fetch;
  maxAttempts: number;
  backoffMs: number;
  perAttemptTimeoutMs: number;
  deadlineAt: number;
  maxResponseBytes: number;
}

async function performHttpRequestWithRetry(
  params: PerformHttpRequestParams,
): Promise<{ payload: JsonValue; bytesRead: number }> {
  const {
    tool,
    target,
    method,
    headers,
    body,
    hasBody,
    hasCredentials,
    destinationOptions,
    ctx,
    fetchImpl,
    maxAttempts,
    backoffMs,
    perAttemptTimeoutMs,
    deadlineAt,
    maxResponseBytes,
  } = params;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (ctx.signal.aborted) {
      throw new HttpToolError("HTTP_ABORTED", "HTTP tool call was aborted", {
        retryable: false,
        definitive: false,
      });
    }
    const remainingBudgetMs = deadlineAt - Date.now();
    if (remainingBudgetMs <= 0) {
      throw new HttpToolError(
        "HTTP_TIMEOUT",
        `HTTP tool "${tool.name}" exceeded total deadline`,
        {
          retryable: false,
          definitive: false,
        },
      );
    }

    const controller = new AbortController();
    const attemptTimeoutMs = Math.max(1, Math.min(perAttemptTimeoutMs, remainingBudgetMs));
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("tool timeout"));
    }, attemptTimeoutMs);
    const signal = AbortSignal.any([ctx.signal, controller.signal]);

    let retryWaitMs: number | undefined;
    try {
      await validateHttpDestination(target.toString(), destinationOptions);
      let currentUrl = target;
      let response: Response;
      let redirectCount = 0;

      while (true) {
        response = await fetchImpl(currentUrl, {
          method,
          headers,
          redirect: "manual",
          ...(hasBody ? { body } : {}),
          signal,
        });
        if (!REDIRECT_STATUSES.has(response.status)) break;
        const location = response.headers.get("location");
        if (!location) {
          await response.body?.cancel().catch(() => undefined);
          throw new HttpToolError(
            "HTTP_INVALID_REDIRECT",
            `HTTP tool "${tool.name}" received redirect (${response.status}) without a Location header`,
            {
              statusCode: response.status,
              retryable: false,
              definitive: false,
            },
          );
        }
        if (redirectCount >= HTTP_TOOL_LIMITS.maxRedirects) {
          await response.body?.cancel().catch(() => undefined);
          throw new HttpToolError(
            "HTTP_TOO_MANY_REDIRECTS",
            `HTTP tool "${tool.name}" exceeded maximum redirects (${HTTP_TOOL_LIMITS.maxRedirects})`,
            {
              statusCode: response.status,
              retryable: false,
              definitive: false,
            },
          );
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          await response.body?.cancel().catch(() => undefined);
          throw new HttpToolError(
            "HTTP_INVALID_REDIRECT",
            `HTTP tool "${tool.name}" received an invalid redirect Location`,
            {
              statusCode: response.status,
              retryable: false,
              definitive: false,
            },
          );
        }
        await response.body?.cancel().catch(() => undefined);
        if (nextUrl.origin !== currentUrl.origin && (hasCredentials || tool.approvedOrigin)) {
          throw new HttpToolError(
            "HTTP_CROSS_ORIGIN_REDIRECT_BLOCKED",
            "Refused redirect to a different origin",
            {
              statusCode: response.status,
              retryable: false,
              definitive: true,
            },
          );
        }
        await validateHttpDestination(nextUrl.toString(), destinationOptions);
        if (hasBody && response.status !== 307 && response.status !== 308) {
          throw new HttpToolError(
            "HTTP_WRITE_REDIRECT_BLOCKED",
            `HTTP tool "${tool.name}" refused ${response.status} redirect on ${method} request`,
            {
              statusCode: response.status,
              retryable: false,
              definitive: false,
            },
          );
        }
        redirectCount += 1;
        currentUrl = nextUrl;
      }

      if (response.ok) {
        try {
          const bodyBytes = await readBoundedBodyBytes(response, maxResponseBytes);
          return {
            payload: parseHttpResponsePayload(response, bodyBytes),
            bytesRead: bodyBytes.byteLength,
          };
        } catch (okError) {
          if (okError instanceof HttpToolError) throw okError;
          if (ctx.signal.aborted) {
            throw new HttpToolError("HTTP_ABORTED", "HTTP tool call was aborted", {
              statusCode: response.status,
              retryable: false,
              definitive: false,
            });
          }
          if (timedOut || Date.now() >= deadlineAt) {
            throw new HttpToolError(
              "HTTP_TIMEOUT",
              timedOut
                ? `HTTP tool "${tool.name}" timed out reading response`
                : `HTTP tool "${tool.name}" exceeded total deadline reading response`,
              {
                statusCode: response.status,
                retryable: false,
                definitive: false,
              },
            );
          }
          throw new HttpToolError(
            "HTTP_MALFORMED_RESPONSE",
            scrubToolSecrets(okError instanceof Error ? okError.message : String(okError), tool),
            {
              statusCode: response.status,
              retryable: false,
              definitive: false,
            },
          );
        }
      }

      const retryAfterHeader = response.headers.get("retry-after");
      await response.body?.cancel().catch(() => undefined);
      const retryable =
        response.status === 429 || response.status === 408 || response.status >= 500;
      if (!retryable) {
        throw new HttpToolError(
          `HTTP_${response.status}`,
          `Tool ${tool.name} returned HTTP ${response.status}`,
          {
            statusCode: response.status,
            retryable: false,
            definitive: true,
          },
        );
      }
      const retryError = new HttpToolError(
        `HTTP_${response.status}`,
        `Tool ${tool.name} returned HTTP ${response.status}`,
        {
          statusCode: response.status,
          retryable: true,
          definitive: false,
        },
      );
      lastError = retryError;
      if (attempt >= maxAttempts) {
        throw retryError;
      }
      const remainingAfterResponse = deadlineAt - Date.now();
      if (remainingAfterResponse <= 0) {
        throw retryError;
      }
      const retryAfterMs = parseRetryAfterMs(retryAfterHeader, HTTP_TOOL_LIMITS.maxRetryAfterMs);
      const plannedWaitMs = retryAfterMs ?? backoffMs;
      if (plannedWaitMs >= remainingAfterResponse) {
        throw new HttpToolError(
          "HTTP_TIMEOUT",
          `HTTP tool "${tool.name}" exceeded total deadline before retry`,
          {
            statusCode: response.status,
            retryable: false,
            definitive: false,
          },
        );
      }
      retryWaitMs = plannedWaitMs;
    } catch (error) {
      if (error instanceof HttpToolError) throw error;
      if (ctx.signal.aborted) {
        throw new HttpToolError("HTTP_ABORTED", "HTTP tool call was aborted", {
          retryable: false,
          definitive: false,
        });
      }
      if (timedOut || Date.now() >= deadlineAt) {
        throw new HttpToolError(
          "HTTP_TIMEOUT",
          timedOut
            ? `HTTP tool "${tool.name}" timed out`
            : `HTTP tool "${tool.name}" exceeded total deadline`,
          {
            retryable: false,
            definitive: false,
          },
        );
      }
      lastError = error;
      if (attempt >= maxAttempts) {
        throw new HttpToolError(
          "HTTP_NETWORK_ERROR",
          scrubToolSecrets(error instanceof Error ? error.message : String(error), tool),
          {
            retryable: true,
            definitive: false,
          },
        );
      }
      retryWaitMs = Math.min(backoffMs, Math.max(0, deadlineAt - Date.now()));
    } finally {
      clearTimeout(timeout);
    }

    if (retryWaitMs !== undefined) {
      await abortableSleep(retryWaitMs, ctx.signal);
    }
  }

  throw lastError instanceof HttpToolError
    ? lastError
    : new HttpToolError(
        "HTTP_NETWORK_ERROR",
        scrubToolSecrets(lastError instanceof Error ? lastError.message : `Tool ${tool.name} failed`, tool),
        {
          retryable: false,
          definitive: false,
        },
      );
}

export async function executeHttpTool(
  tool: ToolConfig,
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
  fetchImpl: typeof fetch = fetch,
): Promise<JsonValue> {
  if (!tool.url) {
    throw new HttpToolError("HTTP_INVALID_URL", `HTTP tool "${tool.name}" requires a url`, {
      retryable: false,
      definitive: true,
    });
  }
  const destinationOptions: ValidateHttpDestinationOptions = {
    ...(tool.approvedOrigin !== undefined ? { approvedOrigin: tool.approvedOrigin } : {}),
    ...(tool.allowedHosts !== undefined ? { allowedHosts: tool.allowedHosts } : {}),
    ...(tool.allowPrivateUrls !== undefined ? { allowPrivateUrls: tool.allowPrivateUrls } : {}),
  };

  const hasCredentials = Boolean(
    (tool.httpAuth && tool.httpAuth.type !== "none") || tool.authToken || tool.signingSecret,
  );
  const isManualOrNone = tool.retry?.mode === "manual" || tool.retry?.mode === "none";
  const maxAttempts = isManualOrNone ? 1 : Math.max(1, tool.retry?.maxAttempts ?? 1);
  const backoffMs = Math.max(0, tool.retry?.backoffMs ?? 100);
  const perAttemptTimeoutMs = Math.max(1, tool.timeoutMs ?? HTTP_TOOL_LIMITS.defaultTimeoutMs);
  const defaultTotalDeadlineMs = Math.max(
    perAttemptTimeoutMs,
    maxAttempts > 1
      ? perAttemptTimeoutMs * maxAttempts + backoffMs * (maxAttempts - 1)
      : perAttemptTimeoutMs,
  );
  const totalDeadlineMs = Math.min(
    Math.max(1, tool.totalDeadlineMs ?? defaultTotalDeadlineMs),
    HTTP_TOOL_LIMITS.maxTotalDeadlineMs,
  );
  const deadlineAt = Date.now() + totalDeadlineMs;
  const maxResponseBytes = tool.maxResponseBytes ?? HTTP_TOOL_LIMITS.maxResponseBytes;

  if (tool.httpAction) {
    const {
      validateHttpActionInputs,
      buildMappedHttpRequest,
      projectHttpResponse,
      extractValueByPath,
    } = await import("./http-action-builder.js");
    const action = tool.httpAction;
    const validatedArgs = validateHttpActionInputs(action.inputs, args);
    const mapped = buildMappedHttpRequest(action, tool.url, validatedArgs, ctx);
    const method = mapped.method;
    const hasBody = mapped.body !== undefined;
    const body = mapped.body ?? "";
    const target = mapped.url;
    const headers: Record<string, string> = { ...mapped.headers };

    // Apply connection credentials and protected runtime headers LAST so mapped headers cannot override them.
    applyToolAuth(target, headers, tool);
    applySignedRuntimeHeaders(target, headers, tool, method, body, ctx);

    const pagination = action.pagination;
    if (!pagination || pagination.mode !== "cursor") {
      const { payload } = await performHttpRequestWithRetry({
        tool,
        target,
        method,
        headers,
        body,
        hasBody,
        hasCredentials,
        destinationOptions,
        ctx,
        fetchImpl,
        maxAttempts,
        backoffMs,
        perAttemptTimeoutMs,
        deadlineAt,
        maxResponseBytes,
      });
      return projectHttpResponse(payload, action.response);
    }

    if (method !== "GET") {
      throw new HttpToolError(
        "HTTP_PAGINATION_REQUIRES_GET",
        "Cursor pagination is only supported for GET HTTP actions",
        { retryable: false, definitive: true },
      );
    }

    const cursorLocation = pagination.cursorLocation ?? "query";
    let cursorHeaderLower: string | undefined;
    if (cursorLocation === "header") {
      cursorHeaderLower = assertValidHeaderPart(pagination.cursorParam, "cursor");
      if (PROTECTED_HTTP_HEADERS.has(cursorHeaderLower)) {
        throw new HttpToolError(
          "HTTP_PROTECTED_HEADER",
          `Header "${cursorHeaderLower}" is protected and cannot be used for cursor pagination`,
          { retryable: false, definitive: true },
        );
      }
    }

    const maxPages = Math.min(Math.max(1, Math.floor(pagination.maxPages ?? 5)), 10);
    const maxTotalBytes = Math.min(
      Math.max(1, Math.floor(pagination.maxTotalBytes ?? maxResponseBytes)),
      maxResponseBytes,
    );
    const seenCursors = new Set<string>();
    const aggregatedItems: JsonValue[] = [];
    let currentCursor: string | undefined;
    let totalBytes = 0;
    let pagesFetched = 0;
    let truncated = false;
    let stoppedReason: "completed" | "max_pages" | "max_bytes" | "repeated_cursor" | "deadline" =
      "completed";

    while (pagesFetched < maxPages) {
      if (ctx.signal.aborted) {
        throw new HttpToolError("HTTP_ABORTED", "HTTP tool call was aborted", {
          retryable: false,
          definitive: false,
        });
      }
      if (Date.now() >= deadlineAt) {
        if (pagesFetched === 0) {
          throw new HttpToolError(
            "HTTP_TIMEOUT",
            `HTTP tool "${tool.name}" exceeded total deadline`,
            { retryable: false, definitive: false },
          );
        }
        truncated = true;
        stoppedReason = "deadline";
        break;
      }
      const remainingBytes = maxTotalBytes - totalBytes;
      if (remainingBytes <= 0) {
        truncated = true;
        stoppedReason = "max_bytes";
        break;
      }

      const pageUrl = new URL(target.toString());
      const pageHeaders: Record<string, string> = { ...mapped.headers };
      if (currentCursor !== undefined) {
        if (cursorLocation === "query") {
          pageUrl.searchParams.set(pagination.cursorParam, currentCursor);
        } else if (cursorHeaderLower) {
          assertValidHeaderPart(cursorHeaderLower, currentCursor);
          pageHeaders[cursorHeaderLower] = currentCursor;
        }
      }
      applyToolAuth(pageUrl, pageHeaders, tool);
      applySignedRuntimeHeaders(pageUrl, pageHeaders, tool, method, body, ctx);

      let pageResult: { payload: JsonValue; bytesRead: number };
      try {
        pageResult = await performHttpRequestWithRetry({
          tool,
          target: pageUrl,
          method,
          headers: pageHeaders,
          body,
          hasBody,
          hasCredentials,
          destinationOptions,
          ctx,
          fetchImpl,
          maxAttempts,
          backoffMs,
          perAttemptTimeoutMs,
          deadlineAt,
          maxResponseBytes: remainingBytes,
        });
      } catch (error) {
        if (
          error instanceof HttpToolError &&
          error.code === "HTTP_RESPONSE_TOO_LARGE" &&
          pagesFetched > 0
        ) {
          truncated = true;
          stoppedReason = "max_bytes";
          break;
        }
        throw error;
      }

      totalBytes += pageResult.bytesRead;
      pagesFetched += 1;

      if (pagination.itemsPath) {
        const rawItems = extractValueByPath(pageResult.payload, pagination.itemsPath);
        if (Array.isArray(rawItems)) {
          const projected = action.response?.fields
            ? projectHttpResponse(rawItems as JsonValue, { fields: action.response.fields })
            : (rawItems as JsonValue);
          if (Array.isArray(projected)) {
            aggregatedItems.push(...projected);
          } else {
            aggregatedItems.push(projected);
          }
        }
      } else {
        const projected = projectHttpResponse(pageResult.payload, action.response);
        if (Array.isArray(projected)) {
          aggregatedItems.push(...projected);
        } else {
          aggregatedItems.push(projected);
        }
      }

      const rawNextCursor = extractValueByPath(pageResult.payload, pagination.nextCursorPath);
      const nextCursor =
        rawNextCursor === null || rawNextCursor === undefined ? "" : String(rawNextCursor).trim();
      if (!nextCursor) {
        stoppedReason = "completed";
        break;
      }
      if (seenCursors.has(nextCursor)) {
        truncated = true;
        stoppedReason = "repeated_cursor";
        break;
      }
      seenCursors.add(nextCursor);
      currentCursor = nextCursor;

      if (pagesFetched >= maxPages) {
        truncated = true;
        stoppedReason = "max_pages";
        break;
      }
      if (totalBytes >= maxTotalBytes) {
        truncated = true;
        stoppedReason = "max_bytes";
        break;
      }
    }

    return {
      items: aggregatedItems,
      pagesFetched,
      truncated,
      stoppedReason,
    };
  }

  let target: URL;
  try {
    target = new URL(tool.url);
  } catch {
    throw new HttpToolError("HTTP_INVALID_URL", `Invalid tool URL: ${tool.url}`, {
      retryable: false,
      definitive: true,
    });
  }

  const method = (tool.method ?? "POST").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  const body = JSON.stringify(args);
  const queryAuthName =
    tool.httpAuth?.type === "api_key" && tool.httpAuth.location === "query"
      ? tool.httpAuth.name
      : undefined;

  if (!hasBody) {
    for (const [key, value] of Object.entries(args)) {
      if (value === undefined || value === null) continue;
      if (queryAuthName !== undefined && key === queryAuthName) continue;
      if (Array.isArray(value)) {
        for (const item of value) target.searchParams.append(key, String(item));
      } else if (typeof value === "object") {
        target.searchParams.set(key, JSON.stringify(value));
      } else {
        target.searchParams.set(key, String(value));
      }
    }
  }

  const headers: Record<string, string> = {};
  if (hasBody) {
    headers["content-type"] = "application/json";
  }

  applyToolAuth(target, headers, tool);
  applySignedRuntimeHeaders(target, headers, tool, tool.method ?? "POST", body, ctx);

  const { payload } = await performHttpRequestWithRetry({
    tool,
    target,
    method,
    headers,
    body,
    hasBody,
    hasCredentials,
    destinationOptions,
    ctx,
    fetchImpl,
    maxAttempts,
    backoffMs,
    perAttemptTimeoutMs,
    deadlineAt,
    maxResponseBytes,
  });
  return payload;
}
