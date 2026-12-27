import { McpResponseTooLargeError } from "./errors.js";

export const MCP_RESPONSE_LIMITS = {
  maxDiscoveryMessageBytes: 4 * 1024 * 1024,
  maxToolResultBytes: 16 * 1024 * 1024,
  maxErrorBodyBytes: 64 * 1024,
} as const;

export type McpOperationKind = "discovery" | "tool_call" | "protocol";

export interface JsonByteGuardOptions {
  maxBytes: number;
  operation: McpOperationKind;
  onComplete?: (decodedBytes: number) => void;
  onOverflow?: (error: McpResponseTooLargeError) => void;
}

export interface SseMessageByteGuardOptions {
  getMaxMessageBytes: () => number;
  getOperation: () => McpOperationKind;
  onMessageComplete?: (decodedBytes: number) => void;
  onOverflow?: (error: McpResponseTooLargeError) => void;
}

export interface ResponseBoundedFetchOptions {
  getMaxBytes: (operation: McpOperationKind) => number;
  getActiveStreamOperation?: () => McpOperationKind;
  maxErrorBodyBytes?: number;
  onResponseBytes?: (operation: McpOperationKind, decodedBytes: number) => void;
  onOverflow?: (error: McpResponseTooLargeError) => void;
}

const SCAN_NONE = 0;
const SCAN_CR = 1;
const SCAN_EOL = 2;
const SCAN_EOL_CR = 3;

const BYTE_LF = 0x0a;
const BYTE_CR = 0x0d;

function releaseReaderSafely(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    reader.releaseLock();
  } catch {
    // Reader may already be released or detached after cancel/error.
  }
}

export function createJsonByteGuardStream(
  body: ReadableStream<Uint8Array>,
  options: JsonByteGuardOptions,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let bytesRead = 0;
  let finished = false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) return;
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (error) {
        if (finished) return;
        finished = true;
        releaseReaderSafely(reader);
        controller.error(error);
        return;
      }
      if (finished) return;
      if (result.done) {
        finished = true;
        releaseReaderSafely(reader);
        options.onComplete?.(bytesRead);
        controller.close();
        return;
      }
      const chunk = result.value;
      bytesRead += chunk.byteLength;
      if (bytesRead > options.maxBytes) {
        finished = true;
        const overflowError = new McpResponseTooLargeError(options.operation, options.maxBytes);
        await reader.cancel(overflowError).catch(() => undefined);
        releaseReaderSafely(reader);
        options.onOverflow?.(overflowError);
        controller.error(overflowError);
        return;
      }
      // Forward the exact chunk reference without copying.
      controller.enqueue(chunk);
    },
    async cancel(reason) {
      if (finished) return;
      finished = true;
      await reader.cancel(reason).catch(() => undefined);
      releaseReaderSafely(reader);
    },
  });
}

export function createSseMessageByteGuardStream(
  body: ReadableStream<Uint8Array>,
  options: SseMessageByteGuardOptions,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let scanState = SCAN_NONE;
  let messageBytes = 0;
  let finished = false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) return;
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (error) {
        if (finished) return;
        finished = true;
        releaseReaderSafely(reader);
        controller.error(error);
        return;
      }
      if (finished) return;
      if (result.done) {
        finished = true;
        releaseReaderSafely(reader);
        if (messageBytes > 0) {
          const finalBytes = messageBytes;
          messageBytes = 0;
          options.onMessageComplete?.(finalBytes);
        }
        controller.close();
        return;
      }
      const chunk = result.value;
      if (chunk.byteLength === 0) {
        controller.enqueue(chunk);
        return;
      }

      let maxBytes = options.getMaxMessageBytes();
      for (let i = 0; i < chunk.byteLength; i += 1) {
        const byte = chunk[i]!;
        if (scanState === SCAN_EOL_CR && byte !== BYTE_LF) {
          // A bare CR ended the empty line, completing the preceding SSE message.
          const completedBytes = messageBytes;
          messageBytes = 0;
          scanState = SCAN_NONE;
          options.onMessageComplete?.(completedBytes);
          maxBytes = options.getMaxMessageBytes();
        }
        messageBytes += 1;
        if (messageBytes > maxBytes) {
          finished = true;
          const overflowError = new McpResponseTooLargeError(options.getOperation(), maxBytes);
          await reader.cancel(overflowError).catch(() => undefined);
          releaseReaderSafely(reader);
          options.onOverflow?.(overflowError);
          controller.error(overflowError);
          return;
        }
        if (scanState === SCAN_NONE) {
          if (byte === BYTE_CR) {
            scanState = SCAN_CR;
          } else if (byte === BYTE_LF) {
            scanState = SCAN_EOL;
          }
        } else if (scanState === SCAN_CR) {
          if (byte === BYTE_LF) {
            scanState = SCAN_EOL;
          } else if (byte === BYTE_CR) {
            // First CR terminated the previous non-empty line; second CR starts a blank line.
            scanState = SCAN_EOL_CR;
          } else {
            scanState = SCAN_NONE;
          }
        } else if (scanState === SCAN_EOL) {
          if (byte === BYTE_LF) {
            const completedBytes = messageBytes;
            messageBytes = 0;
            scanState = SCAN_NONE;
            options.onMessageComplete?.(completedBytes);
            maxBytes = options.getMaxMessageBytes();
          } else if (byte === BYTE_CR) {
            scanState = SCAN_EOL_CR;
          } else {
            scanState = SCAN_NONE;
          }
        } else {
          // scanState === SCAN_EOL_CR and byte === BYTE_LF
          const completedBytes = messageBytes;
          messageBytes = 0;
          scanState = SCAN_NONE;
          options.onMessageComplete?.(completedBytes);
          maxBytes = options.getMaxMessageBytes();
        }
      }

      // Forward the exact chunk reference without copying.
      controller.enqueue(chunk);
    },
    async cancel(reason) {
      if (finished) return;
      finished = true;
      await reader.cancel(reason).catch(() => undefined);
      releaseReaderSafely(reader);
    },
  });
}

function isRpcMethod(value: unknown, method: string): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "method" in value &&
    (value as { method?: unknown }).method === method
  );
}

function detectOperation(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  getActiveStreamOperation?: () => McpOperationKind,
): { method: string; operation: McpOperationKind } {
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (method === "POST" && typeof init?.body === "string") {
    try {
      const parsed: unknown = JSON.parse(init.body);
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      if (messages.some((message) => isRpcMethod(message, "tools/list"))) {
        return { method, operation: "discovery" };
      }
      if (messages.some((message) => isRpcMethod(message, "tools/call"))) {
        return { method, operation: "tool_call" };
      }
    } catch {
      // Non-JSON POST bodies fall back to protocol bounds.
    }
    return { method, operation: "protocol" };
  }
  return { method, operation: getActiveStreamOperation?.() ?? "protocol" };
}

export function createResponseBoundedFetch(
  baseFetch: typeof fetch,
  options: ResponseBoundedFetchOptions,
): typeof fetch {
  const boundedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { method, operation } = detectOperation(input, init, options.getActiveStreamOperation);
    const response = await baseFetch(input, init);
    if (
      !response.body ||
      response.status === 204 ||
      response.status === 205 ||
      response.status === 304 ||
      (response.status >= 300 && response.status < 400)
    ) {
      return response;
    }

    const rawContentType = response.headers.get("content-type");
    const essence = (rawContentType ?? "").split(";")[0]!.trim().toLowerCase();

    let guardedBody: ReadableStream<Uint8Array>;
    if (!response.ok) {
      guardedBody = createJsonByteGuardStream(response.body, {
        maxBytes: options.maxErrorBodyBytes ?? MCP_RESPONSE_LIMITS.maxErrorBodyBytes,
        operation,
        onOverflow: options.onOverflow,
      });
    } else if (essence === "text/event-stream") {
      const getEffectiveOperation = (): McpOperationKind =>
        method === "POST" ? operation : (options.getActiveStreamOperation?.() ?? operation);
      guardedBody = createSseMessageByteGuardStream(response.body, {
        getMaxMessageBytes: () => options.getMaxBytes(getEffectiveOperation()),
        getOperation: getEffectiveOperation,
        onMessageComplete: (decodedBytes) =>
          options.onResponseBytes?.(getEffectiveOperation(), decodedBytes),
        onOverflow: options.onOverflow,
      });
    } else {
      guardedBody = createJsonByteGuardStream(response.body, {
        maxBytes: options.getMaxBytes(operation),
        operation,
        onComplete: (decodedBytes) => options.onResponseBytes?.(operation, decodedBytes),
        onOverflow: options.onOverflow,
      });
    }

    const wrapped = new Response(guardedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    try {
      Object.defineProperty(wrapped, "url", { value: response.url });
    } catch {
      // Ignore non-configurable url properties on synthetic Response instances.
    }
    return wrapped;
  };

  return boundedFetch as typeof fetch;
}
