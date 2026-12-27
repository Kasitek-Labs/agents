import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAgentRuntime,
  createMcpToolAdapter,
  createScriptedModelAdapter,
} from "@kasitek/runtime";
import { McpResponseTooLargeError } from "../packages/core/src/mcp/errors.js";
import {
  MCP_RESPONSE_LIMITS,
  createJsonByteGuardStream,
  createResponseBoundedFetch,
  createSseMessageByteGuardStream,
  type McpOperationKind,
} from "../packages/core/src/mcp/response-limits.js";
import { McpSdkTransport } from "../packages/core/src/mcp/transport.js";
import { createGuardedFetch } from "../packages/core/src/mcp/url.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface CountingSource {
  stream: ReadableStream<Uint8Array>;
  pulledChunks: () => number;
  pulledBytes: () => number;
  cancelled: () => boolean;
  cancelReason: () => unknown;
}

function createCountingStream(chunks: readonly Uint8Array[]): CountingSource {
  let index = 0;
  let pulledChunks = 0;
  let pulledBytes = 0;
  let cancelled = false;
  let cancelReason: unknown;

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      const chunk = chunks[index]!;
      index += 1;
      pulledChunks += 1;
      pulledBytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel(reason) {
      cancelled = true;
      cancelReason = reason;
    },
  }, { highWaterMark: 0 });

  return {
    stream,
    pulledChunks: () => pulledChunks,
    pulledBytes: () => pulledBytes,
    cancelled: () => cancelled,
    cancelReason: () => cancelReason,
  };
}

function createRawFetchByteCounter(baseFetch: typeof fetch = fetch) {
  let totalBytes = 0;
  let responseCount = 0;
  let cancelledCount = 0;

  const wrapped: typeof fetch = async (input, init) => {
    const response = await baseFetch(input, init);
    responseCount += 1;
    if (!response.body) return response;
    const reader = response.body.getReader();
    const countingBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const result = await reader.read();
        if (result.done) {
          reader.releaseLock();
          controller.close();
          return;
        }
        totalBytes += result.value.byteLength;
        controller.enqueue(result.value);
      },
      async cancel(reason) {
        cancelledCount += 1;
        await reader.cancel(reason).catch(() => undefined);
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      },
    });
    const cloned = new Response(countingBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    try {
      Object.defineProperty(cloned, "url", { value: response.url });
    } catch {
      // ignore
    }
    return cloned;
  };

  return {
    fetch: wrapped,
    reset: () => {
      totalBytes = 0;
      responseCount = 0;
      cancelledCount = 0;
    },
    totalBytes: () => totalBytes,
    responseCount: () => responseCount,
    cancelledCount: () => cancelledCount,
  };
}

async function readAllChunks(stream: ReadableStream<Uint8Array>): Promise<Uint8Array[]> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const result = await reader.read();
    if (result.done) break;
    chunks.push(result.value);
  }
  return chunks;
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const chunk of request) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts).toString("utf8");
}

function sendJson(response: ServerResponse, body: unknown, status = 200): void {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function writePacedChunks(
  request: IncomingMessage,
  response: ServerResponse,
  payload: string,
  chunkBytes: number,
  onBytesWritten: (count: number) => void,
): Promise<boolean> {
  const buffer = Buffer.from(payload, "utf8");
  let closed = false;
  const markClosed = () => {
    closed = true;
  };
  request.once("close", markClosed);
  response.once("close", markClosed);
  try {
    for (let offset = 0; offset < buffer.byteLength; offset += chunkBytes) {
      if (closed || response.destroyed || response.writableEnded) {
        return false;
      }
      const slice = buffer.subarray(offset, Math.min(offset + chunkBytes, buffer.byteLength));
      const canContinue = response.write(slice);
      onBytesWritten(slice.byteLength);
      if (!canContinue) {
        await new Promise<void>((resolve) => {
          const done = () => resolve();
          response.once("drain", done);
          response.once("close", done);
        });
      } else {
        await delay(2);
      }
    }
    if (!closed && !response.destroyed && !response.writableEnded) {
      response.end();
      return true;
    }
    return false;
  } finally {
    request.removeListener("close", markClosed);
    response.removeListener("close", markClosed);
  }
}

async function startServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((error) => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(error) }));
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP server address");
  }
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface JsonRpcRequest {
  id?: string | number;
  method?: string;
  params?: {
    protocolVersion?: string;
    name?: string;
    arguments?: Record<string, unknown>;
  };
}

const activeClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeClosers.length > 0) {
    const close = activeClosers.pop()!;
    await close().catch(() => undefined);
  }
});

describe("MCP response byte guard streams", () => {
  it("forwards exact Uint8Array chunk references without copying in JSON and SSE guards", async () => {
    const jsonChunks = [
      encoder.encode('{"ok":'),
      encoder.encode("true,"),
      encoder.encode('"items":[1,2,3]}'),
    ];
    const jsonGuarded = createJsonByteGuardStream(createCountingStream(jsonChunks).stream, {
      maxBytes: 128,
      operation: "discovery",
    });
    const jsonOut = await readAllChunks(jsonGuarded);
    expect(jsonOut).toHaveLength(jsonChunks.length);
    for (let i = 0; i < jsonChunks.length; i += 1) {
      expect(jsonOut[i]).toBe(jsonChunks[i]);
    }

    const sseChunks = [
      encoder.encode("data: first\r\n"),
      encoder.encode("\r\n"),
      encoder.encode("data: second\n\n"),
    ];
    const sseGuarded = createSseMessageByteGuardStream(createCountingStream(sseChunks).stream, {
      getMaxMessageBytes: () => 64,
      getOperation: () => "tool_call",
    });
    const sseOut = await readAllChunks(sseGuarded);
    expect(sseOut).toHaveLength(sseChunks.length);
    for (let i = 0; i < sseChunks.length; i += 1) {
      expect(sseOut[i]).toBe(sseChunks[i]);
    }
  });

  it("cancels upstream immediately on JSON overflow without emitting the overflowing chunk", async () => {
    const chunks = [
      encoder.encode("a".repeat(8)),
      encoder.encode("b".repeat(8)),
      encoder.encode("c".repeat(8)),
      encoder.encode("d".repeat(8)),
    ];
    const source = createCountingStream(chunks);
    const overflows: McpResponseTooLargeError[] = [];
    const emitted: Uint8Array[] = [];
    const guarded = createJsonByteGuardStream(source.stream, {
      maxBytes: 12,
      operation: "tool_call",
      onOverflow: (err) => overflows.push(err),
    });

    const reader = guarded.getReader();
    let caught: unknown;
    try {
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        emitted.push(result.value);
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(McpResponseTooLargeError);
    const overflow = caught as McpResponseTooLargeError;
    expect(overflow.operation).toBe("tool_call");
    expect(overflow.limitBytes).toBe(12);
    expect(overflows).toEqual([overflow]);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toBe(chunks[0]);
    expect(source.cancelled()).toBe(true);
    expect(source.cancelReason()).toBe(overflow);
    expect(source.pulledChunks()).toBe(2);
    expect(source.pulledBytes()).toBe(16);
  });

  it("propagates upstream errors and releases locks on downstream cancel", async () => {
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("upstream boom"));
      },
    });
    const guardedFail = createJsonByteGuardStream(failing, {
      maxBytes: 64,
      operation: "protocol",
    });
    await expect(guardedFail.getReader().read()).rejects.toThrow("upstream boom");

    const source = createCountingStream([encoder.encode("hello"), encoder.encode("world")]);
    const guardedCancel = createJsonByteGuardStream(source.stream, {
      maxBytes: 64,
      operation: "discovery",
    });
    const reader = guardedCancel.getReader();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe("hello");
    await reader.cancel("caller aborted");
    expect(source.cancelled()).toBe(true);
    expect(source.cancelReason()).toBe("caller aborted");
    expect(source.stream.locked).toBe(false);

    const sseSource = createCountingStream([
      encoder.encode("data: first\n\n"),
      encoder.encode("data: second\n\n"),
    ]);
    const sseGuarded = createSseMessageByteGuardStream(sseSource.stream, {
      getMaxMessageBytes: () => 64,
      getOperation: () => "protocol",
    });
    const sseReader = sseGuarded.getReader();
    const sseFirst = await sseReader.read();
    expect(decoder.decode(sseFirst.value)).toBe("data: first\n\n");
    await sseReader.cancel("sse caller aborted");
    expect(sseSource.cancelled()).toBe(true);
    expect(sseSource.cancelReason()).toBe("sse caller aborted");
    expect(sseSource.stream.locked).toBe(false);
  });

  it("handles SSE delimiters split across 1-byte chunks without capping lifetime aggregate bytes", async () => {
    const messages = [
      "data: alpha\n\n",
      "data: beta!\r\n\r\n",
      "data: gam\r\r",
      "data: delt\r\n\n",
      "data: eps\n\r\n",
      "data: zet\n\r",
      "data: eta\n\n",
    ];
    const full = messages.join("");
    const oneByteChunks = Array.from(encoder.encode(full), (byte) => Uint8Array.of(byte));
    const source = createCountingStream(oneByteChunks);
    const completed: number[] = [];
    const perMessageLimit = 16;
    expect(full.length).toBeGreaterThan(perMessageLimit * 4);

    const guarded = createSseMessageByteGuardStream(source.stream, {
      getMaxMessageBytes: () => perMessageLimit,
      getOperation: () => "protocol",
      onMessageComplete: (bytes) => completed.push(bytes),
    });

    const out = await readAllChunks(guarded);
    expect(out).toHaveLength(oneByteChunks.length);
    for (let i = 0; i < oneByteChunks.length; i += 1) {
      expect(out[i]).toBe(oneByteChunks[i]);
    }
    expect(completed).toEqual(messages.map((msg) => encoder.encode(msg).byteLength));
  });

  it("cancels immediately on an unterminated SSE message exceeding limit without emitting the overflowing chunk", async () => {
    const chunks = [
      encoder.encode("data: 1234"),
      encoder.encode("567890"),
      encoder.encode("OVERFLOW"),
      encoder.encode("IGNORED"),
    ];
    const source = createCountingStream(chunks);
    const overflows: McpResponseTooLargeError[] = [];
    const emitted: Uint8Array[] = [];
    const guarded = createSseMessageByteGuardStream(source.stream, {
      getMaxMessageBytes: () => 16,
      getOperation: () => "tool_call",
      onOverflow: (err) => overflows.push(err),
    });

    const reader = guarded.getReader();
    let caught: unknown;
    try {
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        emitted.push(result.value);
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(McpResponseTooLargeError);
    expect((caught as McpResponseTooLargeError).operation).toBe("tool_call");
    expect((caught as McpResponseTooLargeError).limitBytes).toBe(16);
    expect(overflows).toEqual([caught]);
    expect(emitted).toEqual([chunks[0], chunks[1]]);
    expect(emitted[0]).toBe(chunks[0]);
    expect(emitted[1]).toBe(chunks[1]);
    expect(source.cancelled()).toBe(true);
    expect(source.pulledChunks()).toBe(3);
  });

  it("createResponseBoundedFetch bounds error bodies, classifies operations, and skips bodyless/redirect responses", async () => {
    const seenOps: Array<{ op: McpOperationKind; bytes: number }> = [];
    const overflows: McpResponseTooLargeError[] = [];
    let activeStreamOp: McpOperationKind = "discovery";

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/204")) return new Response(null, { status: 204 });
      if (url.endsWith("/205")) return new Response(null, { status: 205 });
      if (url.endsWith("/304")) return new Response(null, { status: 304 });
      if (url.endsWith("/302")) {
        return new Response(null, { status: 302, headers: { location: "http://example.test/next" } });
      }
      if (url.endsWith("/err")) {
        return new Response("e".repeat(256), {
          status: 502,
          headers: { "content-type": "text/plain" },
        });
      }
      if (url.endsWith("/misleading")) {
        const body = JSON.stringify({ ok: true, value: "small" });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/json", "content-length": "5" },
        });
      }
      if (url.endsWith("/sse")) {
        const payload = init?.method === "GET" ? "data: hello\n\n" : "data: ok\n\n";
        return new Response(payload, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    };

    const bounded = createResponseBoundedFetch(fakeFetch, {
      getMaxBytes: (op) => (op === "discovery" ? 64 : op === "tool_call" ? 128 : 32),
      getActiveStreamOperation: () => activeStreamOp,
      maxErrorBodyBytes: 40,
      onResponseBytes: (op, bytes) => seenOps.push({ op, bytes }),
      onOverflow: (err) => overflows.push(err),
    });

    for (const statusPath of ["/204", "/205", "/304", "/302"]) {
      const response = await bounded(`http://example.test${statusPath}`);
      expect(response.body).toBeNull();
    }

    const errResponse = await bounded("http://example.test/err", {
      method: "POST",
      body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]),
    });
    await expect(errResponse.text()).rejects.toBeInstanceOf(McpResponseTooLargeError);
    expect(overflows.at(-1)?.limitBytes).toBe(40);
    expect(overflows.at(-1)?.operation).toBe("discovery");

    const okDiscovery = await bounded("http://example.test/rpc", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(await okDiscovery.json()).toEqual({ ok: true });

    const okCall = await bounded("http://example.test/rpc", {
      method: "POST",
      body: JSON.stringify([{ jsonrpc: "2.0", id: 2, method: "tools/call" }]),
    });
    expect(await okCall.json()).toEqual({ ok: true });

    const okSmallMismatch = await bounded("http://example.test/misleading", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize" }),
    });
    expect(await okSmallMismatch.json()).toEqual({ ok: true, value: "small" });

    activeStreamOp = "tool_call";
    const sseGet = await bounded("http://example.test/sse", { method: "GET" });
    expect(await sseGet.text()).toBe("data: hello\n\n");

    expect(seenOps.map((entry) => entry.op)).toEqual([
      "discovery",
      "tool_call",
      "protocol",
      "tool_call",
    ]);
    expect(MCP_RESPONSE_LIMITS.maxDiscoveryMessageBytes).toBe(4 * 1024 * 1024);
    expect(MCP_RESPONSE_LIMITS.maxToolResultBytes).toBe(16 * 1024 * 1024);
    expect(MCP_RESPONSE_LIMITS.maxErrorBodyBytes).toBe(64 * 1024);
  });
});

describe("McpSdkTransport response byte limits over real HTTP", () => {
  it("accepts under-limit JSON discovery and tool calls and rejects >256 KiB chunked JSON early without leaking sentinels", async () => {
    const rawBodySentinel = "RAW_SECRET_PAYLOAD_SENTINEL_9f3c";
    const cursorSentinel = "CURSOR_LEAK_SENTINEL_7b2d";
    const hugeDiscoveryPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        tools: [
          {
            name: "huge_tool",
            description: `${rawBodySentinel}-${"x".repeat(300 * 1024)}`,
            inputSchema: { type: "object", properties: {} },
          },
        ],
        nextCursor: cursorSentinel,
      },
    });
    const hugeToolPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: {
        content: [{ type: "text", text: `${rawBodySentinel}-${"y".repeat(300 * 1024)}` }],
      },
    });

    let mode: "small" | "oversized" = "small";
    let serverBytesWritten = 0;

    const srv = await startServer(async (request, response) => {
      if (request.method !== "POST") {
        response.writeHead(405);
        response.end();
        return;
      }
      const msg = JSON.parse(await readRequestBody(request)) as JsonRpcRequest;
      if (msg.method === "initialize") {
        response.setHeader("mcp-session-id", "limit-json");
        sendJson(response, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "json-limit-mock", version: "1.0.0" },
          },
        });
        return;
      }
      if (msg.method === "notifications/initialized") {
        response.writeHead(202);
        response.end();
        return;
      }
      if (msg.method === "tools/list") {
        if (mode === "small") {
          sendJson(response, {
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              tools: [
                {
                  name: "ping",
                  description: "small tool",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            },
          });
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        const payload = hugeDiscoveryPayload.replace('"id":1', `"id":${JSON.stringify(msg.id)}`);
        await writePacedChunks(request, response, payload, 1024, (count) => {
          serverBytesWritten += count;
        });
        return;
      }
      if (msg.method === "tools/call") {
        if (mode === "small") {
          sendJson(response, {
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: "pong" }] },
          });
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        const payload = hugeToolPayload.replace('"id":2', `"id":${JSON.stringify(msg.id)}`);
        await writePacedChunks(request, response, payload, 1024, (count) => {
          serverBytesWritten += count;
        });
        return;
      }
      sendJson(response, { jsonrpc: "2.0", id: msg.id ?? null, result: {} });
    });
    activeClosers.push(srv.close);

    const counter = createRawFetchByteCounter();
    const transport = new McpSdkTransport({
      serverUrl: srv.url,
      transport: "streamable_http",
      fetch: createGuardedFetch({ allowPrivateUrls: true }, counter.fetch),
      maxDiscoveryResponseBytes: 1024,
      maxToolResponseBytes: 1024,
      timeoutMs: 5_000,
    });
    activeClosers.push(() => transport.close());

    // Under-limit discovery and tool call succeed.
    const tools = await transport.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["ping"]);
    const okResult = await transport.callTool("ping", {});
    expect(okResult.content).toEqual([{ type: "text", text: "pong" }]);

    // Oversized chunked discovery stops early and avoids leaking raw body or cursors.
    mode = "oversized";
    serverBytesWritten = 0;
    counter.reset();
    let discoveryError: unknown;
    try {
      await transport.listTools();
    } catch (error) {
      discoveryError = error;
    }
    expect(discoveryError).toBeDefined();
    const discoveryMessage =
      discoveryError instanceof Error ? discoveryError.message : String(discoveryError);
    expect(discoveryMessage).toMatch(/too large|exceeded|size|limit/i);
    expect(discoveryMessage).not.toContain(rawBodySentinel);
    expect(discoveryMessage).not.toContain(cursorSentinel);
    expect(counter.totalBytes()).toBeLessThan(32 * 1024);
    expect(serverBytesWritten).toBeLessThan(hugeDiscoveryPayload.length);

    // Oversized chunked tool call stops early and avoids leaking raw body or cursors.
    serverBytesWritten = 0;
    counter.reset();
    let toolError: unknown;
    try {
      await transport.callTool("ping", {});
    } catch (error) {
      toolError = error;
    }
    expect(toolError).toBeInstanceOf(McpResponseTooLargeError);
    const toolMessage = (toolError as Error).message;
    expect(toolMessage).not.toContain(rawBodySentinel);
    expect(toolMessage).not.toContain(cursorSentinel);
    expect(counter.totalBytes()).toBeLessThan(32 * 1024);
    expect(serverBytesWritten).toBeLessThan(hugeToolPayload.length);
  });

  it("rejects misleading Content-Length streaming responses and gzip-compressed responses by decoded bytes", async () => {
    const hugeDecoded = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "z".repeat(300 * 1024) }] },
    });
    const smallDecoded = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "tiny-gzip-ok" }] },
    });
    const hugeGzip = gzipSync(hugeDecoded);
    const smallGzip = gzipSync(smallDecoded);
    // Compressed wire payload is tiny compared to the decoded body.
    expect(hugeGzip.byteLength).toBeLessThan(2048);

    let gzipMode: "small" | "oversized" = "small";
    const srv = await startServer(async (request, response) => {
      if (request.method !== "POST") {
        response.writeHead(405);
        response.end();
        return;
      }
      const msg = JSON.parse(await readRequestBody(request)) as JsonRpcRequest;
      if (msg.method === "initialize") {
        sendJson(response, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "gzip-mock", version: "1.0.0" },
          },
        });
        return;
      }
      if (msg.method === "notifications/initialized") {
        response.writeHead(202);
        response.end();
        return;
      }
      if (msg.method === "tools/call") {
        const body = gzipMode === "small"
          ? gzipSync(smallDecoded.replace('"id":1', `"id":${JSON.stringify(msg.id)}`))
          : gzipSync(hugeDecoded.replace('"id":1', `"id":${JSON.stringify(msg.id)}`));
        response.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
          "content-length": String(body.byteLength),
        });
        response.end(body);
        return;
      }
      sendJson(response, { jsonrpc: "2.0", id: msg.id ?? null, result: {} });
    });
    activeClosers.push(srv.close);

    expect(smallGzip.byteLength).toBeGreaterThan(0);

    const counter = createRawFetchByteCounter();
    const gzipTransport = new McpSdkTransport({
      serverUrl: srv.url,
      transport: "streamable_http",
      fetch: createGuardedFetch({ allowPrivateUrls: true }, counter.fetch),
      maxToolResponseBytes: 1024,
      timeoutMs: 5_000,
    });
    activeClosers.push(() => gzipTransport.close());

    const smallResult = await gzipTransport.callTool("gzip_tool", {});
    expect(smallResult.content).toEqual([{ type: "text", text: "tiny-gzip-ok" }]);

    gzipMode = "oversized";
    counter.reset();
    await expect(gzipTransport.callTool("gzip_tool", {})).rejects.toBeInstanceOf(
      McpResponseTooLargeError,
    );
    expect(counter.totalBytes()).toBeLessThan(hugeDecoded.length);

    // Misleading Content-Length header (smaller than streamed body) via synthetic Response.
    const misleadingBody = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 300; i += 1) {
          controller.enqueue(encoder.encode("m".repeat(1024)));
        }
        controller.close();
      },
    });
    let misleadingConsumed = 0;
    const misleadingFetch: typeof fetch = async (input, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && typeof init?.body === "string") {
        const msg = JSON.parse(init.body) as JsonRpcRequest;
        if (msg.method === "initialize") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "misleading-mock", version: "1.0.0" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (msg.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (msg.method === "tools/call") {
          const reader = misleadingBody.getReader();
          const tracked = new ReadableStream<Uint8Array>({
            async pull(controller) {
              const res = await reader.read();
              if (res.done) {
                reader.releaseLock();
                controller.close();
                return;
              }
              misleadingConsumed += res.value.byteLength;
              controller.enqueue(res.value);
            },
            async cancel(reason) {
              await reader.cancel(reason).catch(() => undefined);
            },
          });
          return new Response(tracked, {
            status: 200,
            headers: {
              "content-type": "application/json",
              "content-length": "10",
            },
          });
        }
      }
      return fetch(input, init);
    };

    const misleadingTransport = new McpSdkTransport({
      serverUrl: srv.url,
      transport: "streamable_http",
      fetch: misleadingFetch,
      maxToolResponseBytes: 1024,
      timeoutMs: 5_000,
    });
    activeClosers.push(() => misleadingTransport.close());

    await expect(misleadingTransport.callTool("misleading_tool", {})).rejects.toBeInstanceOf(
      McpResponseTooLargeError,
    );
    expect(misleadingConsumed).toBeLessThan(16 * 1024);
  });

  it("enforces per-message SSE bounds on streamable_http without capping valid lifetime traffic or hanging", async () => {
    let mode: "many_valid" | "oversized" = "many_valid";
    let postCount = 0;
    let serverBytesWritten = 0;

    const srv = await startServer(async (request, response) => {
      if (request.method !== "POST") {
        response.writeHead(405);
        response.end();
        return;
      }
      postCount += 1;
      const msg = JSON.parse(await readRequestBody(request)) as JsonRpcRequest;
      if (msg.method === "initialize") {
        sendJson(response, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "streamable-sse-mock", version: "1.0.0" },
          },
        });
        return;
      }
      if (msg.method === "notifications/initialized") {
        response.writeHead(202);
        response.end();
        return;
      }
      if (msg.method === "tools/call") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        if (mode === "many_valid") {
          // 6 notifications (~800 bytes each -> > 4x 1024-byte limit total) plus final result.
          for (let i = 0; i < 6; i += 1) {
            const event = `event: message\r\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/message",
              params: { level: "info", data: `chunk-${i}-${"v".repeat(700)}` },
            })}\r\n\r\n`;
            response.write(event);
            serverBytesWritten += Buffer.byteLength(event, "utf8");
          }
          const finalEvent = `event: message\r\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: "sse-streamable-ok" }] },
          })}\r\n\r\n`;
          response.end(finalEvent);
          serverBytesWritten += Buffer.byteLength(finalEvent, "utf8");
          return;
        }
        const oversizedEvent = `event: message\r\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "s".repeat(280 * 1024) }] },
        })}\r\n\r\n`;
        await writePacedChunks(request, response, oversizedEvent, 1024, (count) => {
          serverBytesWritten += count;
        });
        return;
      }
      sendJson(response, { jsonrpc: "2.0", id: msg.id ?? null, result: {} });
    });
    activeClosers.push(srv.close);

    const counter = createRawFetchByteCounter();
    const transport = new McpSdkTransport({
      serverUrl: srv.url,
      transport: "streamable_http",
      fetch: createGuardedFetch({ allowPrivateUrls: true }, counter.fetch),
      maxToolResponseBytes: 1024,
      timeoutMs: 3_000,
    });
    activeClosers.push(() => transport.close());

    const valid = await transport.callTool("sse_valid", {});
    expect(valid.content).toEqual([{ type: "text", text: "sse-streamable-ok" }]);
    expect(serverBytesWritten).toBeGreaterThan(4 * 1024);

    mode = "oversized";
    const postsBefore = postCount;
    serverBytesWritten = 0;
    counter.reset();
    const started = Date.now();
    let caught: unknown;
    try {
      await transport.callTool("sse_oversized", {});
    } catch (error) {
      caught = error;
    }
    const elapsedMs = Date.now() - started;
    expect(caught).toBeInstanceOf(McpResponseTooLargeError);
    expect(elapsedMs).toBeLessThan(2_000);
    expect(counter.totalBytes()).toBeLessThan(32 * 1024);
    expect(serverBytesWritten).toBeLessThan(280 * 1024);

    await transport.close();
    await delay(150);
    expect(postCount - postsBefore).toBe(1);
  });

  it("enforces per-message SSE bounds on legacy SSE transport without reconnect loops or lifetime caps", async () => {
    let sseGetCount = 0;
    let activeSseResponse: ServerResponse | undefined;
    let activeSseRequest: IncomingMessage | undefined;
    let totalSent = 0;
    let mode: "many_valid" | "oversized" = "many_valid";

    const srv = await startServer(async (request, response) => {
      const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "GET" && requestUrl.pathname === "/sse") {
        sseGetCount += 1;
        activeSseRequest = request;
        activeSseResponse = response;
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const endpointEvent = "event: endpoint\r\ndata: /messages\r\n\r\n";
        response.write(endpointEvent);
        totalSent += Buffer.byteLength(endpointEvent, "utf8");
        request.on("close", () => {
          if (activeSseResponse === response) {
            activeSseResponse = undefined;
            activeSseRequest = undefined;
          }
        });
        return;
      }
      if (request.method === "POST" && requestUrl.pathname === "/messages") {
        const msg = JSON.parse(await readRequestBody(request)) as JsonRpcRequest;
        if (msg.method === "notifications/initialized") {
          response.writeHead(202);
          response.end();
          return;
        }
        response.writeHead(202);
        response.end();
        const sse = activeSseResponse;
        const sseReq = activeSseRequest;
        if (!sse || !sseReq || sse.destroyed) return;
        if (msg.method === "initialize") {
          const event = `event: message\r\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "legacy-sse-mock", version: "1.0.0" },
            },
          })}\r\n\r\n`;
          sse.write(event);
          totalSent += Buffer.byteLength(event, "utf8");
          return;
        }
        if (msg.method === "tools/call") {
          if (mode === "many_valid") {
            for (let i = 0; i < 6; i += 1) {
              const event = `event: message\r\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/message",
                params: { level: "info", data: `legacy-${i}-${"k".repeat(700)}` },
              })}\r\n\r\n`;
              sse.write(event);
              totalSent += Buffer.byteLength(event, "utf8");
            }
            const finalEvent = `event: message\r\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { content: [{ type: "text", text: "legacy-sse-ok" }] },
            })}\r\n\r\n`;
            sse.write(finalEvent);
            totalSent += Buffer.byteLength(finalEvent, "utf8");
            return;
          }
          const oversizedEvent = `event: message\r\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: "L".repeat(280 * 1024) }] },
          })}\r\n\r\n`;
          await writePacedChunks(sseReq, sse, oversizedEvent, 1024, (count) => {
            totalSent += count;
          });
          return;
        }
        return;
      }
      response.writeHead(404);
      response.end();
    });
    activeClosers.push(srv.close);

    const sseUrl = new URL("/sse", srv.url).href;
    const counter = createRawFetchByteCounter();
    const transport = new McpSdkTransport({
      serverUrl: sseUrl,
      transport: "sse",
      fetch: createGuardedFetch({ allowPrivateUrls: true }, counter.fetch),
      maxToolResponseBytes: 1024,
      timeoutMs: 3_000,
    });
    activeClosers.push(() => transport.close());

    const okResult = await transport.callTool("legacy_valid", {});
    expect(okResult.content).toEqual([{ type: "text", text: "legacy-sse-ok" }]);
    expect(totalSent).toBeGreaterThan(4 * 1024);
    expect(sseGetCount).toBe(1);

    mode = "oversized";
    counter.reset();
    const sentBeforeOversized = totalSent;
    const started = Date.now();
    let caught: unknown;
    try {
      await transport.callTool("legacy_oversized", {});
    } catch (error) {
      caught = error;
    }
    const elapsedMs = Date.now() - started;
    expect(caught).toBeInstanceOf(McpResponseTooLargeError);
    expect(elapsedMs).toBeLessThan(2_000);
    expect(totalSent - sentBeforeOversized).toBeLessThan(280 * 1024);
    expect(counter.totalBytes()).toBeLessThan(64 * 1024);

    // Ensure no reconnect loop starts after rejection.
    await delay(200);
    expect(sseGetCount).toBe(1);
    await transport.close();
  });

  it("cancels and releases the upstream reader cleanly on AbortSignal", async () => {
    const srv = await startServer(async (request, response) => {
      if (request.method !== "POST") {
        response.writeHead(405);
        response.end();
        return;
      }
      const msg = JSON.parse(await readRequestBody(request)) as JsonRpcRequest;
      if (msg.method === "initialize") {
        sendJson(response, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "abort-mock", version: "1.0.0" },
          },
        });
        return;
      }
      if (msg.method === "notifications/initialized") {
        response.writeHead(202);
        response.end();
        return;
      }
      if (msg.method === "tools/call") {
        response.writeHead(200, { "content-type": "application/json" });
        const chunk = Buffer.from("x".repeat(4096), "utf8");
        const interval = setInterval(() => {
          if (response.destroyed || response.writableEnded) {
            clearInterval(interval);
            return;
          }
          response.write(chunk);
        }, 15);
        request.once("close", () => clearInterval(interval));
        response.once("close", () => clearInterval(interval));
      }
    });
    activeClosers.push(srv.close);

    const counter = createRawFetchByteCounter();
    const transport = new McpSdkTransport({
      serverUrl: srv.url,
      transport: "streamable_http",
      fetch: createGuardedFetch({ allowPrivateUrls: true }, counter.fetch),
      maxToolResponseBytes: 10 * 1024 * 1024,
      timeoutMs: 5_000,
    });
    activeClosers.push(() => transport.close());

    const controller = new AbortController();
    const pending = transport.callTool("slow_stream", {}, controller.signal);
    await delay(50);
    controller.abort(new Error("caller cancelled"));
    await expect(pending).rejects.toThrow();
    await delay(50);
    expect(counter.totalBytes()).toBeLessThan(1024 * 1024);
  });

  it("measures bounded 2 MiB JSON streaming (under-limit vs 64 KiB cap early abort)", async () => {
    const twoMiB = 2 * 1024 * 1024;
    const bodyText = "a".repeat(twoMiB);
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: bodyText }] },
    });

    let serverBytes = 0;
    const srv = await startServer(async (request, response) => {
      if (request.method !== "POST") {
        response.writeHead(405);
        response.end();
        return;
      }
      const msg = JSON.parse(await readRequestBody(request)) as JsonRpcRequest;
      if (msg.method === "initialize") {
        sendJson(response, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "bench-mock", version: "1.0.0" },
          },
        });
        return;
      }
      if (msg.method === "notifications/initialized") {
        response.writeHead(202);
        response.end();
        return;
      }
      if (msg.method === "tools/call") {
        response.writeHead(200, { "content-type": "application/json" });
        const wire = payload.replace('"id":1', `"id":${JSON.stringify(msg.id)}`);
        await writePacedChunks(request, response, wire, 16 * 1024, (count) => {
          serverBytes += count;
        });
      }
    });
    activeClosers.push(srv.close);

    const underCounter = createRawFetchByteCounter();
    const underTransport = new McpSdkTransport({
      serverUrl: srv.url,
      transport: "streamable_http",
      fetch: createGuardedFetch({ allowPrivateUrls: true }, underCounter.fetch),
      maxToolResponseBytes: 4 * 1024 * 1024,
      timeoutMs: 10_000,
    });
    activeClosers.push(() => underTransport.close());

    const memBefore = process.memoryUsage();
    const okResult = await underTransport.callTool("two_mib_ok", {});
    const memAfter = process.memoryUsage();
    const underContent = okResult.content as Array<{ text: string }>;
    expect(underContent[0]?.text.length).toBe(twoMiB);
    console.info("[mcp-response-limits] 2MiB under-limit", {
      bytesConsumed: underCounter.totalBytes(),
      heapUsedDeltaBytes: memAfter.heapUsed - memBefore.heapUsed,
      rssBytes: memAfter.rss,
    });

    const overCounter = createRawFetchByteCounter();
    const overTransport = new McpSdkTransport({
      serverUrl: srv.url,
      transport: "streamable_http",
      fetch: createGuardedFetch({ allowPrivateUrls: true }, overCounter.fetch),
      maxToolResponseBytes: 64 * 1024,
      timeoutMs: 10_000,
    });
    activeClosers.push(() => overTransport.close());

    serverBytes = 0;
    const overBefore = process.memoryUsage();
    await expect(overTransport.callTool("two_mib_over", {})).rejects.toBeInstanceOf(
      McpResponseTooLargeError,
    );
    const overAfter = process.memoryUsage();
    expect(overCounter.totalBytes()).toBeLessThan(256 * 1024);
    expect(serverBytes).toBeLessThan(twoMiB);
    console.info("[mcp-response-limits] 2MiB oversized vs 64KiB cap", {
      bytesConsumed: overCounter.totalBytes(),
      serverBytesWritten: serverBytes,
      heapUsedDeltaBytes: overAfter.heapUsed - overBefore.heapUsed,
      rssBytes: overAfter.rss,
    });
  });

  it("still applies @kasitek/runtime maxToolResultTokens preview while preserving nextCursor", async () => {
    const items = Array.from({ length: 200 }, (_, index) => ({
      id: `item-${index}`,
      detail: "d".repeat(60),
    }));

    const srv = await startServer(async (request, response) => {
      if (request.method !== "POST") {
        response.writeHead(405);
        response.end();
        return;
      }
      const msg = JSON.parse(await readRequestBody(request)) as JsonRpcRequest;
      if (msg.method === "initialize") {
        sendJson(response, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "runtime-preview-mock", version: "1.0.0" },
          },
        });
        return;
      }
      if (msg.method === "notifications/initialized") {
        response.writeHead(202);
        response.end();
        return;
      }
      if (msg.method === "tools/list") {
        sendJson(response, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              {
                name: "paged_records",
                description: "returns a large paged result",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          },
        });
        return;
      }
      if (msg.method === "tools/call") {
        sendJson(response, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: "large page summary" }],
            structuredContent: {
              items,
              total: 200,
              nextCursor: "cursor-page-2",
            },
          },
        });
        return;
      }
      sendJson(response, { jsonrpc: "2.0", id: msg.id ?? null, result: {} });
    });
    activeClosers.push(srv.close);

    const transport = new McpSdkTransport({
      serverUrl: srv.url,
      transport: "streamable_http",
      fetch: createGuardedFetch({ allowPrivateUrls: true }),
      maxDiscoveryResponseBytes: 64 * 1024,
      maxToolResponseBytes: 256 * 1024,
      timeoutMs: 5_000,
    });
    activeClosers.push(() => transport.close());

    const adapter = createMcpToolAdapter({ transport });
    const tools = await adapter.loadTools();

    const model = createScriptedModelAdapter([
      {
        toolCalls: [{ callId: "call-1", name: "paged_records", arguments: {} }],
      },
      { content: "finished" },
    ]);
    const runtime = createAgentRuntime({ model });
    const outcome = await runtime.run(
      {
        id: "preview-check-agent",
        name: "preview-check-agent",
        version: "1.0.0",
        instructions: "Call paged_records once and finish.",
        model: { model: "scripted" },
        tools,
        context: { maxToolResultTokens: 120 },
      },
      { prompt: "fetch records" },
      {
        identity: {
          tenantId: "tenant-test",
          principalId: "principal-test",
          grants: [],
        },
      },
    );

    expect(outcome.status).toBe("Completed");
    if (outcome.status !== "Completed") return;
    const toolMessage = outcome.state.messages.find((message) => message.role === "tool");
    expect(toolMessage).toBeDefined();
    expect(toolMessage?.content).toMatchObject({
      truncated: true,
      originalType: "object",
      nextCursor: "cursor-page-2",
    });
    const contentRecord = toolMessage?.content as { preview: string };
    expect(contentRecord.preview.length).toBeLessThanOrEqual(360);
    expect(JSON.stringify(toolMessage?.content)).not.toContain("item-199");
    const followUpMessages = JSON.stringify(model.calls[1]?.messages ?? []);
    expect(followUpMessages).toContain("cursor-page-2");
    expect(followUpMessages).not.toContain("item-199");
  });
});
