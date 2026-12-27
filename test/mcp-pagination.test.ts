import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  MCP_DISCOVERY_LIMITS,
  McpSdkTransport,
  createGuardedFetch,
} from "../packages/core/src/mcp/index.js";

interface MockTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

interface ListPage {
  tools: MockTool[];
  nextCursor?: string;
}

let server: ReturnType<typeof createServer>;
let serverUrl = "";
let listHandler: (cursor: string | undefined) => ListPage | null | Promise<ListPage | null>;
let toolCallHandler: (
  name: string,
  args: Record<string, unknown>,
) => { content: unknown; structuredContent?: unknown; isError?: boolean };
const listRequests: Array<{ cursor?: string }> = [];

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function json(response: ServerResponse, body: unknown): void {
  if (response.writableEnded) return;
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function startMockMcp(): Promise<void> {
  server = createServer(async (request, response) => {
    if (request.method === "GET" || request.method === "DELETE") {
      response.writeHead(request.method === "GET" ? 405 : 200);
      response.end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405);
      response.end();
      return;
    }
    const raw = await readBody(request);
    let message: {
      id?: string | number;
      method?: string;
      params?: {
        protocolVersion?: string;
        cursor?: string;
        name?: string;
        arguments?: Record<string, unknown>;
      };
    };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      json(response, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      return;
    }
    if (message.method === "initialize") {
      response.setHeader("mcp-session-id", "pagination-session");
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-mcp-pagination", version: "1.0.0" },
        },
      });
      return;
    }
    if (message.method === "notifications/initialized") {
      response.writeHead(202);
      response.end();
      return;
    }
    if (message.method === "tools/list") {
      const cursor = message.params?.cursor;
      listRequests.push(cursor === undefined ? {} : { cursor });
      const page = await listHandler(cursor);
      if (!page) {
        json(response, {
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: -32603,
            message: `mock page failure cursor=${cursor ?? ""} auth=${String(request.headers.authorization ?? "")}`,
          },
        });
        return;
      }
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: page.tools.map((tool) => ({
            name: tool.name,
            ...(tool.title ? { title: tool.title } : {}),
            ...(tool.description ? { description: tool.description } : {}),
            inputSchema: tool.inputSchema,
            ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
            ...(tool.annotations ? { annotations: tool.annotations } : {}),
            ...(tool._meta ? { _meta: tool._meta } : {}),
          })),
          ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
        },
      });
      return;
    }
    if (message.method === "tools/call") {
      const name = String(message.params?.name ?? "");
      const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
      json(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: toolCallHandler(name, args),
      });
      return;
    }
    json(response, {
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `unknown method ${message.method}` },
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      serverUrl = `http://127.0.0.1:${address.port}/mcp`;
      resolve();
    });
  });
}

function makeTransport(options: Partial<ConstructorParameters<typeof McpSdkTransport>[0]> = {}) {
  return new McpSdkTransport({
    serverUrl,
    fetch: createGuardedFetch({ allowPrivateUrls: true }),
    timeoutMs: 5_000,
    ...options,
  });
}

const basicTool = (name: string, extra: Partial<MockTool> = {}): MockTool => ({
  name,
  description: `${name} tool`,
  inputSchema: { type: "object", properties: {} },
  ...extra,
});

const earlySchemaTool: MockTool = {
  name: "early",
  title: "Early Tool",
  description: "Tool from the first page",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
  },
  outputSchema: {
    type: "object",
    required: ["count"],
    properties: { count: { type: "number" } },
  },
  annotations: { readOnlyHint: true },
  _meta: { securitySchemes: [{ type: "apiKey" }] },
};

beforeAll(async () => {
  await startMockMcp();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  listRequests.length = 0;
  listHandler = () => ({ tools: [basicTool("default")] });
  toolCallHandler = () => ({ content: [{ type: "text", text: "ok" }], isError: false });
});

describe("MCP SDK transport pagination", () => {
  it("follows every cursor, preserves order and metadata, handles empty intermediate pages, and retains early-page output validation", async () => {
    const lateTool: MockTool = {
      name: "late",
      title: "Late Tool",
      description: "Tool from the last page",
      inputSchema: {
        type: "object",
        required: ["jobId"],
        properties: { jobId: { type: "string" } },
      },
      outputSchema: {
        type: "object",
        required: ["exported"],
        properties: { exported: { type: "boolean" } },
      },
      annotations: { destructiveHint: true },
      _meta: { securitySchemes: [{ type: "oauth2" }] },
    };
    listHandler = (cursor) => {
      if (cursor === undefined) return { tools: [earlySchemaTool], nextCursor: "opaque-alpha" };
      if (cursor === "opaque-alpha") return { tools: [], nextCursor: "opaque-beta" };
      if (cursor === "opaque-beta") return { tools: [lateTool] };
      return null;
    };
    toolCallHandler = () => ({
      content: [{ type: "text", text: "display summary" }],
      structuredContent: { count: "not-a-number" },
      isError: false,
    });

    const transport = makeTransport({ cacheTtlMs: 60_000 });
    try {
      const tools = await transport.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["early", "late"]);
      expect(tools[0]).toEqual({
        name: "early",
        title: "Early Tool",
        description: "Tool from the first page",
        inputSchema: earlySchemaTool.inputSchema,
        outputSchema: earlySchemaTool.outputSchema,
        annotations: { readOnlyHint: true },
        securitySchemes: [{ type: "apiKey" }],
      });
      expect(tools[1]).toEqual({
        name: "late",
        title: "Late Tool",
        description: "Tool from the last page",
        inputSchema: lateTool.inputSchema,
        outputSchema: lateTool.outputSchema,
        annotations: { destructiveHint: true },
        securitySchemes: [{ type: "oauth2" }],
      });
      expect(listRequests.map((entry) => entry.cursor)).toEqual([
        undefined,
        "opaque-alpha",
        "opaque-beta",
      ]);

      // A warm cache returns the complete snapshot without another page request.
      expect((await transport.listTools()).map((tool) => tool.name)).toEqual(["early", "late"]);
      expect(listRequests).toHaveLength(3);

      // The SDK clears its metadata cache on every page. Restoring all pages
      // must keep the early page's output validator active after the last page.
      await expect(transport.callTool("early", {})).rejects.toThrow(
        /Structured content does not match|output schema/i,
      );
    } finally {
      await transport.close();
    }
  });

  it("rejects repeated cursors without exposing cursor values or publishing a partial cache", async () => {
    let looping = true;
    listHandler = (cursor) => {
      if (!looping) return { tools: [basicTool("healthy")] };
      if (cursor === undefined) {
        return { tools: [basicTool("partial-one")], nextCursor: "opaque-loop-secret" };
      }
      return { tools: [basicTool("partial-two")], nextCursor: "opaque-loop-secret" };
    };
    const transport = makeTransport({ cacheTtlMs: 60_000 });
    try {
      const failure = await transport.listTools().then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(failure?.message).toMatch(/repeated pagination cursor/i);
      expect(failure?.message).not.toContain("opaque-loop-secret");
      looping = false;
      const tools = await transport.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["healthy"]);
    } finally {
      await transport.close();
    }
  });

  it("rejects conflicting duplicate tool names and de-duplicates identical duplicates in provider order", async () => {
    let mode: "conflict" | "identical" = "conflict";
    listHandler = (cursor) => {
      if (mode === "conflict") {
        return cursor === undefined
          ? {
              tools: [basicTool("duplicate", { description: "first description" })],
              nextCursor: "opaque-duplicate-cursor",
            }
          : { tools: [basicTool("duplicate", { description: "second description" })] };
      }
      if (cursor === undefined) {
        return {
          tools: [basicTool("duplicate", { description: "same description" }), basicTool("middle")],
          nextCursor: "opaque-identical-cursor",
        };
      }
      return {
        tools: [
          basicTool("duplicate", { description: "same description" }),
          basicTool("last"),
        ],
      };
    };
    const transport = makeTransport({ cacheTtlMs: 60_000 });
    try {
      const failure = await transport.listTools().then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(failure?.message).toContain('conflicting metadata for duplicate tool "duplicate"');
      expect(failure?.message).not.toContain("opaque-duplicate-cursor");
      mode = "identical";
      const tools = await transport.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["duplicate", "middle", "last"]);
    } finally {
      await transport.close();
    }
  });

  it("reports failed pages without cursor or credential leakage and publishes no partial cache", async () => {
    const secretHeader = "Bearer super-secret-token";
    listHandler = (cursor) =>
      cursor === undefined
        ? { tools: [basicTool("first")], nextCursor: "opaque-failure-secret" }
        : null;
    const transport = makeTransport({
      headers: { authorization: secretHeader },
      cacheTtlMs: 60_000,
    });
    try {
      const failure = await transport.listTools().then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(failure?.message).toMatch(/MCP tool discovery failed/);
      expect(failure?.message).not.toContain("opaque-failure-secret");
      expect(failure?.message).not.toContain(secretHeader);
      expect(failure?.message).not.toContain("super-secret-token");
      listHandler = () => ({ tools: [basicTool("first"), basicTool("second")] });
      const tools = await transport.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["first", "second"]);
    } finally {
      await transport.close();
    }
  });

  it("restores the last complete SDK metadata cache when a refresh fails", async () => {
    let failRefresh = false;
    listHandler = (cursor) => {
      if (!failRefresh) return { tools: [earlySchemaTool] };
      return cursor === undefined
        ? { tools: [basicTool("new-first")], nextCursor: "opaque-refresh-cursor" }
        : null;
    };
    toolCallHandler = () => ({
      content: [{ type: "text", text: "display summary" }],
      structuredContent: { count: "not-a-number" },
      isError: false,
    });
    const transport = makeTransport({ cacheTtlMs: 0 });
    try {
      expect((await transport.listTools()).map((tool) => tool.name)).toEqual(["early"]);
      failRefresh = true;
      await expect(transport.listTools()).rejects.toThrow(/MCP tool discovery failed/);
      await expect(transport.callTool("early", {})).rejects.toThrow(
        /Structured content does not match|output schema/i,
      );
    } finally {
      await transport.close();
    }
  });

  it("honors caller cancellation between pages without publishing partial tools", async () => {
    let releasePage!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    let pageTwoStarted!: () => void;
    const pageTwoReached = new Promise<void>((resolve) => {
      pageTwoStarted = resolve;
    });
    listHandler = async (cursor) => {
      if (cursor === undefined) {
        return { tools: [basicTool("first")], nextCursor: "opaque-cancel-cursor" };
      }
      pageTwoStarted();
      await gate;
      return { tools: [basicTool("second")] };
    };
    const transport = makeTransport({ cacheTtlMs: 60_000 });
    try {
      const controller = new AbortController();
      const pending = transport.listTools(controller.signal);
      await pageTwoReached;
      controller.abort();
      const failure = await pending.then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(failure?.message).toMatch(/cancelled/i);
      expect(failure?.message).not.toContain("opaque-cancel-cursor");
      releasePage();
      listHandler = () => ({ tools: [basicTool("first"), basicTool("second")] });
      const tools = await transport.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["first", "second"]);
    } finally {
      releasePage();
      await transport.close();
    }
  });

  it("enforces the total discovery deadline and publishes no partial tools", async () => {
    let releasePage!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    let pageTwoStarted!: () => void;
    const pageTwoReached = new Promise<void>((resolve) => {
      pageTwoStarted = resolve;
    });
    listHandler = async (cursor) => {
      if (cursor === undefined) {
        return { tools: [basicTool("first")], nextCursor: "opaque-deadline-cursor" };
      }
      pageTwoStarted();
      await gate;
      return { tools: [basicTool("second")] };
    };
    const transport = makeTransport({
      timeoutMs: 5_000,
      discoveryDeadlineMs: 80,
      cacheTtlMs: 60_000,
    });
    try {
      const startedAt = Date.now();
      const pending = transport.listTools();
      await pageTwoReached;
      const failure = await pending.then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(failure?.message).toMatch(/exceeded its 80ms total deadline/i);
      expect(failure?.message).not.toContain("opaque-deadline-cursor");
      releasePage();
      listHandler = () => ({ tools: [basicTool("first"), basicTool("second")] });
      const tools = await transport.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["first", "second"]);
    } finally {
      releasePage();
      await transport.close();
    }
  });

  it("enforces documented page, tool-count, and response-size limits", async () => {
    expect(MCP_DISCOVERY_LIMITS).toEqual({
      maxPages: 50,
      maxTools: 2_000,
      maxResponseBytes: 10 * 1024 * 1024,
      deadlineMs: 30_000,
    });

    listHandler = (cursor) =>
      cursor === undefined
        ? { tools: [], nextCursor: "opaque-page-limit-cursor" }
        : { tools: [basicTool("late")] };
    const pageLimited = makeTransport({ maxDiscoveryPages: 1 });
    try {
      const failure = await pageLimited.listTools().then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(failure?.message).toMatch(/maximum of 1 pages/i);
      expect(failure?.message).not.toContain("opaque-page-limit-cursor");
    } finally {
      await pageLimited.close();
    }

    listHandler = () => ({ tools: [basicTool("one"), basicTool("two")] });
    const toolLimited = makeTransport({ maxDiscoveryTools: 1 });
    try {
      await expect(toolLimited.listTools()).rejects.toThrow(/maximum of 1 tools/i);
    } finally {
      await toolLimited.close();
    }

    const sizeLimited = makeTransport({ maxDiscoveryResponseBytes: 20 });
    try {
      await expect(sizeLimited.listTools()).rejects.toThrow(/maximum response size of 20 bytes/i);
    } finally {
      await sizeLimited.close();
    }
  });
});
