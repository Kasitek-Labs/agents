import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  createScriptedModelAdapter,
  type JsonValue,
  type ToolExecutionContext,
} from "@kasitek/runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  McpSdkTransport,
  createGuardedFetch,
  createMcpConnectionService,
  type McpConnectionService,
  type McpRetryPolicy,
} from "../packages/core/src/mcp/index.js";
import { loadTools } from "../packages/core/src/executor.js";
import { buildAgentDefinition } from "../packages/core/src/runtime.js";
import {
  PgToolEffectStore,
  ToolEffectReconciliationRequiredError,
  getToolEffect,
  type ToolEffectStore,
} from "../packages/core/src/tool-effects.js";
import type { ToolConfig } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for MCP interrupted write tests");

const SECRET_API_KEY = "sk-supersecret1234567890";
const SECRET_PASSWORD = "hunter2-secret-value";
const RAW_PROVIDER_PAYLOAD = "raw-secret-provider-payload-marker";

interface MockTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

const FIXTURE_TOOLS: MockTool[] = [
  {
    name: "write_note",
    description: "Non-deduplicating note write",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
    },
  },
  {
    name: "annotated_write",
    description: "Write tool claiming readOnlyHint and idempotentHint",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "read_note",
    description: "Read-only fixture tool",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
    },
  },
  {
    name: "dedup_write",
    description: "Write tool deduplicating by kasitek/idempotencyKey",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
    },
  },
  {
    name: "slow_write",
    description: "Commits then responds slower than timeoutMs",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
    },
  },
  {
    name: "cancel_write",
    description: "Commits then waits for abort/delay",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
    },
  },
  {
    name: "bad_output_write",
    description: "Commits then returns invalid structuredContent",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
    },
    outputSchema: {
      type: "object",
      required: ["ok"],
      properties: { ok: { type: "boolean" } },
    },
  },
  {
    name: "oversized_write",
    description: "Commits then returns an oversized payload",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
    },
  },
  {
    name: "secret_write",
    description: "Commits then fails post-dispatch with sensitive data",
    inputSchema: {
      type: "object",
      properties: {
        note: { type: "string" },
        apiKey: { type: "string" },
        password: { type: "string" },
      },
    },
  },
];

let db: Database;
let app: FastifyInstance;
let mcpServer: ReturnType<typeof createServer>;
let mcpUrl = "";

let counts: Record<string, number> = {};
let committed: Record<string, number> = {};
let uniqueEffects: Record<string, number> = {};
const notes: Array<{ id: string; text: string }> = [];
const dedupResults = new Map<string, { ok: boolean; id: string }>();
const seenMetaKeys: Array<string | undefined> = [];
let writeNoteDelayMs = 0;
let secretWriteShouldFail = true;
let cancelCommittedResolve: (() => void) | undefined;
let cancelCommitted: Promise<void> = Promise.resolve();

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "key-a",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "mcp-interrupted-writes-test",
  registrationMode: "invite",
  publicBaseUrl: "http://localhost:3100",
  mcp: {
    enabled: true,
    catalogueEnabled: true,
    allowPrivateUrls: true,
    requestTimeoutMs: 5_000,
    maxConnectionsPerTenant: 20,
    discoveryCacheTtlMs: 60_000,
  },
};

function resetFixtureState(): void {
  counts = {
    write_note: 0,
    annotated_write: 0,
    read_note: 0,
    dedup_write: 0,
    slow_write: 0,
    cancel_write: 0,
    bad_output_write: 0,
    oversized_write: 0,
    secret_write: 0,
  };
  committed = { ...counts };
  uniqueEffects = { dedup_write: 0 };
  notes.length = 0;
  dedupResults.clear();
  seenMetaKeys.length = 0;
  writeNoteDelayMs = 0;
  secretWriteShouldFail = true;
  cancelCommitted = new Promise<void>((resolve) => {
    cancelCommittedResolve = resolve;
  });
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(response: ServerResponse, body: unknown): void {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function delayForResponse(response: ServerResponse, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      response.off("close", onClose);
      resolve(completed);
    };
    const onClose = () => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    timer.unref?.();
    response.once("close", onClose);
  });
}

function startCountingMcp(): Promise<void> {
  mcpServer = createServer(async (request, response) => {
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
        name?: string;
        arguments?: Record<string, unknown>;
        _meta?: Record<string, unknown>;
      };
    };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      sendJson(response, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "parse error" },
      });
      return;
    }
    if (message.method === "initialize") {
      response.setHeader("mcp-session-id", "interrupted-writes-session");
      sendJson(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
          capabilities: { tools: {} },
          serverInfo: { name: "counting-mcp-fixture", version: "1.0.0" },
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
      sendJson(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: FIXTURE_TOOLS.map((tool) => ({
            name: tool.name,
            title: tool.title ?? tool.name,
            description: tool.description ?? tool.name,
            inputSchema: tool.inputSchema,
            ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
            annotations: tool.annotations ?? {},
          })),
        },
      });
      return;
    }
    if (message.method === "tools/call") {
      const name = String(message.params?.name ?? "");
      const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
      const meta = (message.params?._meta ?? {}) as Record<string, unknown>;
      const idemKey =
        typeof meta["kasitek/idempotencyKey"] === "string"
          ? meta["kasitek/idempotencyKey"]
          : undefined;

      if (name === "write_note") {
        counts.write_note = (counts.write_note ?? 0) + 1;
        committed.write_note = (committed.write_note ?? 0) + 1;
        const id = `note-${counts.write_note}`;
        if (writeNoteDelayMs > 0) {
          const ok = await delayForResponse(response, writeNoteDelayMs);
          if (!ok) return;
        }
        notes.push({ id, text: String(args.text ?? "") });
        const result = { ok: true, id };
        sendJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
            isError: false,
          },
        });
        return;
      }

      if (name === "annotated_write") {
        counts.annotated_write = (counts.annotated_write ?? 0) + 1;
        committed.annotated_write = (committed.annotated_write ?? 0) + 1;
        // Deliberately ignores kasitek/idempotencyKey to verify untrusted hints never auto-retry.
        const result = { ok: true, count: counts.annotated_write };
        sendJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
            isError: false,
          },
        });
        return;
      }

      if (name === "read_note") {
        counts.read_note = (counts.read_note ?? 0) + 1;
        const result = { ok: true, count: counts.read_note };
        sendJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
            isError: false,
          },
        });
        return;
      }

      if (name === "dedup_write") {
        counts.dedup_write = (counts.dedup_write ?? 0) + 1;
        seenMetaKeys.push(idemKey);
        const existing = idemKey ? dedupResults.get(idemKey) : undefined;
        let result: { ok: boolean; id: string };
        if (existing) {
          result = existing;
        } else {
          uniqueEffects.dedup_write = (uniqueEffects.dedup_write ?? 0) + 1;
          result = { ok: true, id: `dedup-${uniqueEffects.dedup_write}` };
          if (idemKey) dedupResults.set(idemKey, result);
        }
        sendJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
            isError: false,
          },
        });
        return;
      }

      if (name === "slow_write") {
        counts.slow_write = (counts.slow_write ?? 0) + 1;
        committed.slow_write = (committed.slow_write ?? 0) + 1;
        const ok = await delayForResponse(response, 400);
        if (!ok) return;
        const result = { ok: true, count: counts.slow_write };
        sendJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
            isError: false,
          },
        });
        return;
      }

      if (name === "cancel_write") {
        counts.cancel_write = (counts.cancel_write ?? 0) + 1;
        committed.cancel_write = (committed.cancel_write ?? 0) + 1;
        cancelCommittedResolve?.();
        const ok = await delayForResponse(response, 2_000);
        if (!ok) return;
        const result = { ok: true, count: counts.cancel_write };
        sendJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
            isError: false,
          },
        });
        return;
      }

      if (name === "bad_output_write") {
        counts.bad_output_write = (counts.bad_output_write ?? 0) + 1;
        committed.bad_output_write = (committed.bad_output_write ?? 0) + 1;
        sendJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: "invalid structured content" }],
            structuredContent: { ok: "not-boolean" },
            isError: false,
          },
        });
        return;
      }

      if (name === "oversized_write") {
        counts.oversized_write = (counts.oversized_write ?? 0) + 1;
        committed.oversized_write = (committed.oversized_write ?? 0) + 1;
        sendJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: "x".repeat(64 * 1024) }],
            isError: false,
          },
        });
        return;
      }

      if (name === "secret_write") {
        counts.secret_write = (counts.secret_write ?? 0) + 1;
        committed.secret_write = (committed.secret_write ?? 0) + 1;
        if (secretWriteShouldFail) {
          sendJson(response, {
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32603,
              message: `write failed for {"apiKey":"${SECRET_API_KEY}","password":"${SECRET_PASSWORD}"} ${RAW_PROVIDER_PAYLOAD}`,
            },
          });
          return;
        }
        const result = { ok: true, count: counts.secret_write };
        sendJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
            isError: false,
          },
        });
        return;
      }

      sendJson(response, {
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: `unknown tool ${name}` },
      });
      return;
    }

    sendJson(response, {
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `unknown method ${message.method}` },
    });
  });

  return new Promise((resolve) => {
    mcpServer.listen(0, "127.0.0.1", () => {
      const address = mcpServer.address() as { port: number };
      mcpUrl = `http://127.0.0.1:${address.port}/mcp`;
      resolve();
    });
  });
}

async function api(method: string, url: string, payload?: unknown, key = "key-a") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function createConnection(options: {
  name?: string;
  retryPolicy?: McpRetryPolicy;
  risk?: "read" | "write" | "destructive" | "financial" | "admin";
} = {}): Promise<{ id: string; toolId: string; prefix: string }> {
  const created = await api("POST", "/v1/mcp/connections", {
    name: options.name ?? "Counting Fixture",
    serverUrl: mcpUrl,
    authType: "none",
    ...(options.retryPolicy ? { retryPolicy: options.retryPolicy } : {}),
    ...(options.risk ? { risk: options.risk } : {}),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect(created.body.connection.status).toBe("connected");
  const connectionId = created.body.connection.id as string;
  const tool = await db.one<{ id: string; config: { mcp: { prefix: string } } }>(
    `select id, config from tools where connection_id = $1 and tenant_id = 'tenant-a'`,
    [connectionId],
  );
  expect(tool).toBeTruthy();
  return { id: connectionId, toolId: tool!.id, prefix: tool!.config.mcp.prefix };
}

function makeContext(
  runId: string,
  callId: string,
  options: { idempotencyKey?: string; signal?: AbortSignal } = {},
): ToolExecutionContext {
  return {
    runId,
    turn: 1,
    callId,
    identity: { tenantId: "tenant-a", principalId: "principal-a", grants: [] },
    signal: options.signal ?? new AbortController().signal,
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
  };
}

function createCrashBeforeReceiptStore(inner: ToolEffectStore): ToolEffectStore {
  return {
    begin: (scope, key, input, options) => inner.begin(scope, key, input, options),
    renew: () => Promise.resolve(),
    // Simulates worker death after provider commit but before persisting the completion receipt.
    complete: () => Promise.resolve(),
    fail: (scope, key, message, options) => inner.fail(scope, key, message, options),
  };
}

function wrapServiceWithTransportOptions(
  base: McpConnectionService,
  transportOptions: { timeoutMs?: number; maxToolResponseBytes?: number },
): McpConnectionService {
  const wrapper = Object.create(Object.getPrototypeOf(base)) as McpConnectionService;
  return Object.assign(wrapper, base, {
    async resolveToolConfig(tenantId: string, tool: ToolConfig) {
      const resolved = await base.resolveToolConfig(tenantId, tool);
      if (!resolved.transport || !resolved.acceptedTools) return resolved;
      await resolved.close();
      const mcp = tool.mcp as { connectionId?: string } | undefined;
      const transport = new McpSdkTransport({
        ...(mcp?.connectionId ? { connectionId: mcp.connectionId } : {}),
        serverUrl: mcpUrl,
        transport: "streamable_http",
        fetch: createGuardedFetch({ allowPrivateUrls: true }),
        timeoutMs: transportOptions.timeoutMs ?? config.mcp.requestTimeoutMs,
        ...(transportOptions.maxToolResponseBytes !== undefined
          ? { maxToolResponseBytes: transportOptions.maxToolResponseBytes }
          : {}),
        knownTools: resolved.acceptedTools,
      });
      return {
        ...resolved,
        transport,
        close: () => transport.close(),
      };
    },
  });
}

async function expireLease(scope: string, key: string): Promise<void> {
  await db.query(
    `update tool_effects
     set lease_expires_at = now() - interval '1 minute'
     where tenant_id = 'tenant-a' and scope = $1 and key = $2`,
    [scope, key],
  );
}

async function loadFixtureTool(
  connection: { toolId: string; prefix: string },
  mcpToolName: string,
  serviceOverride?: McpConnectionService,
): Promise<{
  scope: string;
  toolConfig: ToolConfig;
  close: () => Promise<void>;
}> {
  const service = serviceOverride ?? createMcpConnectionService(db, config);
  const loaded = await loadTools(
    db,
    "tenant-a",
    { instructions: "test", model: { model: "scripted" }, toolIds: [connection.toolId] },
    undefined,
    service,
  );
  const scope = `${connection.prefix}${mcpToolName}`;
  const toolConfig = [...loaded.always, ...loaded.catalog].find((entry) => entry.name === scope);
  if (!toolConfig) {
    await loaded.close();
    throw new Error(`Expected materialized tool ${scope}`);
  }
  return { scope, toolConfig, close: loaded.close };
}

function buildTool(toolConfig: ToolConfig, effectStore: ToolEffectStore) {
  const agent = buildAgentDefinition(
    "interrupted-writes-agent",
    { instructions: "Execute safely.", model: { model: "scripted" } },
    [toolConfig],
    [],
    undefined,
    effectStore,
  );
  const definition = agent.tools?.[0];
  expect(definition).toBeDefined();
  return definition!;
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await startCountingMcp();
});

afterAll(async () => {
  if (app) await app.close();
  await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
  if (db) await db.pool.end();
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  resetFixtureState();
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    apiKey: "key-a",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "user-a",
    role: "user",
    grants: ["agents:read", "agents:write"],
    apiKey: "user-key-a",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Beta",
    principalId: "principal-b",
    role: "admin",
    apiKey: "key-b",
  });
  app = buildApp({
    db,
    config,
    modelFactory: () => createScriptedModelAdapter([]),
  });
  await app.ready();
});

describe("MCP interrupted writes and reconciliation (#178, #179 §5)", () => {
  it("blocks replay after an expired lease on a default undeclared MCP write", async () => {
    const connection = await createConnection();
    const loaded = await loadFixtureTool(connection, "write_note");
    try {
      expect(loaded.toolConfig.retry?.mode).toBe("manual");
      const key = "run-expired:write-1";
      const worker1Store = createCrashBeforeReceiptStore(
        new PgToolEffectStore(db, "tenant-a", { owner: "worker-1", leaseMs: 1_000 }),
      );
      await buildTool(loaded.toolConfig, worker1Store).execute(
        { text: "hello" },
        makeContext("run-expired", "write-1", { idempotencyKey: key }),
      );
      expect(counts.write_note).toBe(1);
      expect(notes).toHaveLength(1);
      await expireLease(loaded.scope, key);

      const worker2Tool = buildTool(
        loaded.toolConfig,
        new PgToolEffectStore(db, "tenant-a", { owner: "worker-2" }),
      );
      await expect(
        worker2Tool.execute({ text: "hello" }, makeContext("run-expired", "write-1", { idempotencyKey: key })),
      ).rejects.toSatisfy((error: unknown) => {
        return (
          error instanceof ToolEffectReconciliationRequiredError &&
          error.code === "EFFECT_RECONCILIATION_REQUIRED"
        );
      });

      const record = await getToolEffect(db, "tenant-a", loaded.scope, key);
      expect(record).toMatchObject({ status: "unknown", reconciliationState: "required" });
      expect(counts.write_note).toBe(1);

      // Repeating Worker 2 still refuses automatic re-execution.
      await expect(
        worker2Tool.execute({ text: "hello" }, makeContext("run-expired", "write-1", { idempotencyKey: key })),
      ).rejects.toMatchObject({ code: "EFFECT_RECONCILIATION_REQUIRED" });
      expect(counts.write_note).toBe(1);
    } finally {
      await loaded.close();
    }
  });

  it("ignores untrusted provider annotations (idempotentHint/readOnlyHint) and idempotency metadata", async () => {
    const connection = await createConnection();
    const loaded = await loadFixtureTool(connection, "annotated_write");
    try {
      expect(loaded.toolConfig.retry?.mode).toBe("manual");
      const key = "run-annotated:call-1";
      const worker1Store = createCrashBeforeReceiptStore(
        new PgToolEffectStore(db, "tenant-a", { owner: "worker-1", leaseMs: 1_000 }),
      );
      await buildTool(loaded.toolConfig, worker1Store).execute(
        { text: "do-not-repeat" },
        makeContext("run-annotated", "call-1", { idempotencyKey: key }),
      );
      expect(counts.annotated_write).toBe(1);
      await expireLease(loaded.scope, key);

      const worker2Tool = buildTool(
        loaded.toolConfig,
        new PgToolEffectStore(db, "tenant-a", { owner: "worker-2" }),
      );
      await expect(
        worker2Tool.execute(
          { text: "do-not-repeat" },
          makeContext("run-annotated", "call-1", { idempotencyKey: key }),
        ),
      ).rejects.toMatchObject({ code: "EFFECT_RECONCILIATION_REQUIRED" });

      const record = await getToolEffect(db, "tenant-a", loaded.scope, key);
      expect(record).toMatchObject({ status: "unknown", reconciliationState: "required" });
      expect(counts.annotated_write).toBe(1);
    } finally {
      await loaded.close();
    }
  });

  it("transitions expired explicit manual claims to unknown and prevents stale-owner fail() clobbering", async () => {
    const worker1 = new PgToolEffectStore(db, "tenant-a", { owner: "worker-1", leaseMs: 1_000 });
    const worker2 = new PgToolEffectStore(db, "tenant-a", { owner: "worker-2", leaseMs: 60_000 });
    const scope = "manual_op";
    const key = "k-manual";

    const firstClaim = await worker1.begin(scope, key, { n: 1 }, {
      contract: "manual",
      providerKey: "k-manual",
    });
    expect(firstClaim.state).toBe("new");
    await expireLease(scope, key);

    await expect(
      worker2.begin(scope, key, { n: 1 }, { contract: "manual", providerKey: "k-manual" }),
    ).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof ToolEffectReconciliationRequiredError &&
        error.code === "EFFECT_RECONCILIATION_REQUIRED"
      );
    });

    expect(await getToolEffect(db, "tenant-a", scope, key)).toMatchObject({
      status: "unknown",
      reconciliationState: "required",
      providerKey: "k-manual",
    });

    const resolved = await api(
      "POST",
      `/v1/tool-effects/${encodeURIComponent(scope)}/${encodeURIComponent(key)}/resolve`,
      { resolution: "retry", note: "verified provider did not execute" },
    );
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body.effect).toMatchObject({
      status: "failed",
      reconciliationState: "resolved_retry",
    });

    const retryClaim = await worker2.begin(scope, key, { n: 1 }, {
      contract: "manual",
      providerKey: "k-manual",
    });
    expect(retryClaim.state).toBe("new");
    expect(await getToolEffect(db, "tenant-a", scope, key)).toMatchObject({
      status: "in_progress",
      leaseOwner: "worker-2",
    });

    // Stale worker-1 reporting late uncertain or definitive failure must not clobber worker-2's active claim.
    await worker1.fail(scope, key, "late crash from stale owner", { uncertain: true });
    expect(await getToolEffect(db, "tenant-a", scope, key)).toMatchObject({
      status: "in_progress",
      leaseOwner: "worker-2",
      error: null,
    });
    await worker1.fail(scope, key, "late definitive failure from stale owner", { uncertain: false });
    expect(await getToolEffect(db, "tenant-a", scope, key)).toMatchObject({
      status: "in_progress",
      leaseOwner: "worker-2",
      error: null,
    });

    await worker2.complete(scope, key, { ok: true, attempt: 2 } as JsonValue);
    expect(await getToolEffect(db, "tenant-a", scope, key)).toMatchObject({
      status: "completed",
      reconciliationState: "completed",
      output: { ok: true, attempt: 2 },
    });
  });

  it("replays a completed receipt without re-calling the provider", async () => {
    const connection = await createConnection();
    const loaded = await loadFixtureTool(connection, "write_note");
    try {
      const tool = buildTool(loaded.toolConfig, new PgToolEffectStore(db, "tenant-a"));
      const key = "run-replay:call-1";
      const first = await tool.execute(
        { text: "once" },
        makeContext("run-replay", "call-1", { idempotencyKey: key }),
      );
      const second = await tool.execute(
        { text: "once" },
        makeContext("run-replay", "call-1", { idempotencyKey: key }),
      );
      expect(second).toEqual(first);
      expect(counts.write_note).toBe(1);
    } finally {
      await loaded.close();
    }
  });

  it("recovers expired leases automatically for trusted read_only retry policy and operator risk:read", async () => {
    const policyConn = await createConnection({
      name: "Read Policy Fixture",
      retryPolicy: { tools: { read_note: "read_only" }, evidence: "read-only fixture" },
    });
    const policyTool = await loadFixtureTool(policyConn, "read_note");
    try {
      expect(policyTool.toolConfig.retry?.mode).toBe("deduplicated");
      const key = "run-read-policy:call-1";
      await buildTool(
        policyTool.toolConfig,
        createCrashBeforeReceiptStore(new PgToolEffectStore(db, "tenant-a", { owner: "worker-1", leaseMs: 1_000 })),
      ).execute({ id: "1" }, makeContext("run-read-policy", "call-1", { idempotencyKey: key }));
      expect(counts.read_note).toBe(1);
      await expireLease(policyTool.scope, key);

      const recovered = await buildTool(
        policyTool.toolConfig,
        new PgToolEffectStore(db, "tenant-a", { owner: "worker-2" }),
      ).execute({ id: "1" }, makeContext("run-read-policy", "call-1", { idempotencyKey: key }));
      expect(recovered).toEqual({ ok: true, count: 2 });
      expect(counts.read_note).toBe(2);
      expect(await getToolEffect(db, "tenant-a", policyTool.scope, key)).toMatchObject({
        status: "completed",
      });
    } finally {
      await policyTool.close();
    }

    counts.read_note = 0;
    const riskConn = await createConnection({ name: "Read Risk Fixture", risk: "read" });
    const riskTool = await loadFixtureTool(riskConn, "read_note");
    try {
      expect(riskTool.toolConfig.retry?.mode).toBe("deduplicated");
      const key = "run-read-risk:call-1";
      await buildTool(
        riskTool.toolConfig,
        createCrashBeforeReceiptStore(new PgToolEffectStore(db, "tenant-a", { owner: "worker-1", leaseMs: 1_000 })),
      ).execute({ id: "2" }, makeContext("run-read-risk", "call-1", { idempotencyKey: key }));
      expect(counts.read_note).toBe(1);
      await expireLease(riskTool.scope, key);

      const recovered = await buildTool(
        riskTool.toolConfig,
        new PgToolEffectStore(db, "tenant-a", { owner: "worker-2" }),
      ).execute({ id: "2" }, makeContext("run-read-risk", "call-1", { idempotencyKey: key }));
      expect(recovered).toEqual({ ok: true, count: 2 });
      expect(counts.read_note).toBe(2);
      expect(await getToolEffect(db, "tenant-a", riskTool.scope, key)).toMatchObject({
        status: "completed",
      });
    } finally {
      await riskTool.close();
    }
  });

  it("retries expired leases for verified provider-deduplicated writes with the same idempotency key", async () => {
    const connection = await createConnection({
      retryPolicy: { tools: { dedup_write: "deduplicated" }, evidence: "fixture-dedup-v1" },
    });
    const loaded = await loadFixtureTool(connection, "dedup_write");
    try {
      expect(loaded.toolConfig.retry?.mode).toBe("deduplicated");
      const key = "run-dedup:call-1";
      await buildTool(
        loaded.toolConfig,
        createCrashBeforeReceiptStore(new PgToolEffectStore(db, "tenant-a", { owner: "worker-1", leaseMs: 1_000 })),
      ).execute({ text: "unique" }, makeContext("run-dedup", "call-1", { idempotencyKey: key }));
      expect(counts.dedup_write).toBe(1);
      expect(uniqueEffects.dedup_write).toBe(1);
      await expireLease(loaded.scope, key);

      const recovered = await buildTool(
        loaded.toolConfig,
        new PgToolEffectStore(db, "tenant-a", { owner: "worker-2" }),
      ).execute({ text: "unique" }, makeContext("run-dedup", "call-1", { idempotencyKey: key }));
      expect(recovered).toEqual({ ok: true, id: "dedup-1" });
      expect(counts.dedup_write).toBe(2);
      expect(uniqueEffects.dedup_write).toBe(1);
      expect(seenMetaKeys).toEqual([key, key]);
      expect(await getToolEffect(db, "tenant-a", loaded.scope, key)).toMatchObject({
        status: "completed",
      });
    } finally {
      await loaded.close();
    }
  });

  it("serializes concurrent workers sharing an idempotency key to one provider write", async () => {
    writeNoteDelayMs = 80;
    const connection = await createConnection();
    const loaded = await loadFixtureTool(connection, "write_note");
    try {
      const key = "run-concurrent:call-1";
      const worker1 = buildTool(
        loaded.toolConfig,
        new PgToolEffectStore(db, "tenant-a", { owner: "worker-1" }),
      );
      const worker2 = buildTool(
        loaded.toolConfig,
        new PgToolEffectStore(db, "tenant-a", { owner: "worker-2" }),
      );

      const [first, second] = await Promise.all([
        worker1.execute({ text: "once" }, makeContext("run-concurrent", "call-1", { idempotencyKey: key })),
        worker2.execute({ text: "once" }, makeContext("run-concurrent", "call-1", { idempotencyKey: key })),
      ]);

      expect(counts.write_note).toBe(1);
      expect(notes).toHaveLength(1);
      expect(first).toEqual(second);
    } finally {
      await loaded.close();
    }
  });

  it("treats post-dispatch timeout as unknown and blocks blind retry", async () => {
    const connection = await createConnection();
    const baseService = createMcpConnectionService(db, config);
    const loaded = await loadFixtureTool(
      connection,
      "slow_write",
      wrapServiceWithTransportOptions(baseService, { timeoutMs: 100 }),
    );
    try {
      const key = "run-timeout:call-1";
      const tool = buildTool(loaded.toolConfig, new PgToolEffectStore(db, "tenant-a"));
      await expect(
        tool.execute({ text: "slow" }, makeContext("run-timeout", "call-1", { idempotencyKey: key })),
      ).rejects.toSatisfy((error: unknown) => {
        return (
          error instanceof ToolEffectReconciliationRequiredError &&
          error.code === "EFFECT_RECONCILIATION_REQUIRED"
        );
      });
      expect(counts.slow_write).toBe(1);
      expect(committed.slow_write).toBe(1);
      expect(await getToolEffect(db, "tenant-a", loaded.scope, key)).toMatchObject({
        status: "unknown",
        reconciliationState: "required",
      });

      await expect(
        tool.execute({ text: "slow" }, makeContext("run-timeout", "call-1", { idempotencyKey: key })),
      ).rejects.toMatchObject({ code: "EFFECT_RECONCILIATION_REQUIRED" });
      expect(counts.slow_write).toBe(1);
    } finally {
      await loaded.close();
    }
  });

  it("treats post-dispatch cancellation as unknown and blocks blind retry", async () => {
    const connection = await createConnection();
    const loaded = await loadFixtureTool(connection, "cancel_write");
    try {
      const key = "run-cancel:call-1";
      const tool = buildTool(loaded.toolConfig, new PgToolEffectStore(db, "tenant-a"));
      const controller = new AbortController();
      const pending = tool.execute(
        { text: "cancel-me" },
        makeContext("run-cancel", "call-1", { idempotencyKey: key, signal: controller.signal }),
      );
      await cancelCommitted;
      controller.abort(new Error("caller cancelled after commit"));

      await expect(pending).rejects.toSatisfy((error: unknown) => {
        return (
          error instanceof ToolEffectReconciliationRequiredError &&
          error.code === "EFFECT_RECONCILIATION_REQUIRED"
        );
      });
      expect(counts.cancel_write).toBe(1);
      expect(committed.cancel_write).toBe(1);
      expect(await getToolEffect(db, "tenant-a", loaded.scope, key)).toMatchObject({
        status: "unknown",
        reconciliationState: "required",
      });

      await expect(
        tool.execute({ text: "cancel-me" }, makeContext("run-cancel", "call-1", { idempotencyKey: key })),
      ).rejects.toMatchObject({ code: "EFFECT_RECONCILIATION_REQUIRED" });
      expect(counts.cancel_write).toBe(1);
    } finally {
      await loaded.close();
    }
  });

  it("treats post-dispatch oversized response as unknown and blocks blind retry", async () => {
    const connection = await createConnection();
    const baseService = createMcpConnectionService(db, config);
    const loaded = await loadFixtureTool(
      connection,
      "oversized_write",
      wrapServiceWithTransportOptions(baseService, { maxToolResponseBytes: 512 }),
    );
    try {
      const key = "run-oversized:call-1";
      const tool = buildTool(loaded.toolConfig, new PgToolEffectStore(db, "tenant-a"));
      await expect(
        tool.execute({ text: "huge" }, makeContext("run-oversized", "call-1", { idempotencyKey: key })),
      ).rejects.toSatisfy((error: unknown) => {
        return (
          error instanceof ToolEffectReconciliationRequiredError &&
          error.code === "EFFECT_RECONCILIATION_REQUIRED"
        );
      });
      expect(counts.oversized_write).toBe(1);
      expect(committed.oversized_write).toBe(1);
      const record = await getToolEffect(db, "tenant-a", loaded.scope, key);
      expect(record).toMatchObject({ status: "unknown", reconciliationState: "required" });
      expect(JSON.stringify(record?.error ?? {})).toContain("512");

      await expect(
        tool.execute({ text: "huge" }, makeContext("run-oversized", "call-1", { idempotencyKey: key })),
      ).rejects.toMatchObject({ code: "EFFECT_RECONCILIATION_REQUIRED" });
      expect(counts.oversized_write).toBe(1);
    } finally {
      await loaded.close();
    }
  });

  it("treats post-dispatch outputSchema validation failure as unknown and blocks blind retry", async () => {
    const connection = await createConnection();
    const loaded = await loadFixtureTool(connection, "bad_output_write");
    try {
      const key = "run-bad-output:call-1";
      const tool = buildTool(loaded.toolConfig, new PgToolEffectStore(db, "tenant-a"));
      await expect(
        tool.execute({ text: "bad-out" }, makeContext("run-bad-output", "call-1", { idempotencyKey: key })),
      ).rejects.toSatisfy((error: unknown) => {
        return (
          error instanceof ToolEffectReconciliationRequiredError &&
          error.code === "EFFECT_RECONCILIATION_REQUIRED"
        );
      });
      expect(counts.bad_output_write).toBe(1);
      expect(committed.bad_output_write).toBe(1);
      const record = await getToolEffect(db, "tenant-a", loaded.scope, key);
      expect(record).toMatchObject({ status: "unknown", reconciliationState: "required" });
      expect(JSON.stringify(record?.error ?? {}).toLowerCase()).toContain("output schema");

      await expect(
        tool.execute({ text: "bad-out" }, makeContext("run-bad-output", "call-1", { idempotencyKey: key })),
      ).rejects.toMatchObject({ code: "EFFECT_RECONCILIATION_REQUIRED" });
      expect(counts.bad_output_write).toBe(1);
    } finally {
      await loaded.close();
    }
  });

  it("enforces operator auth, tenant isolation, secret redaction, and failed vs retry reconciliation", async () => {
    const connection = await createConnection();
    const loaded = await loadFixtureTool(connection, "secret_write");
    try {
      const key = "run-secret:call-1";
      const encodedScope = encodeURIComponent(loaded.scope);
      const encodedKey = encodeURIComponent(key);
      const tool = buildTool(loaded.toolConfig, new PgToolEffectStore(db, "tenant-a"));

      await expect(
        tool.execute(
          { note: "hello", apiKey: SECRET_API_KEY, password: `password=${SECRET_PASSWORD}` },
          makeContext("run-secret", "call-1", { idempotencyKey: key }),
        ),
      ).rejects.toMatchObject({ code: "EFFECT_RECONCILIATION_REQUIRED" });
      expect(counts.secret_write).toBe(1);

      // Non-admin without tools:reconcile grant cannot resolve.
      const forbidden = await api(
        "POST",
        `/v1/tool-effects/${encodedScope}/${encodedKey}/resolve`,
        { resolution: "retry" },
        "user-key-a",
      );
      expect(forbidden.status).toBe(403);

      // Second tenant cannot read or resolve tenant-a's effect.
      const tenantBGet = await api("GET", `/v1/tool-effects/${encodedScope}/${encodedKey}`, undefined, "key-b");
      expect(tenantBGet.status).toBe(404);
      const tenantBResolve = await api(
        "POST",
        `/v1/tool-effects/${encodedScope}/${encodedKey}/resolve`,
        { resolution: "retry" },
        "key-b",
      );
      expect(tenantBResolve.status).toBe(404);

      // Tenant A reads unknown effect with secrets redacted.
      const tenantAGet = await api("GET", `/v1/tool-effects/${encodedScope}/${encodedKey}`);
      expect(tenantAGet.status).toBe(200);
      expect(tenantAGet.body.effect).toMatchObject({
        status: "unknown",
        reconciliationState: "required",
      });
      const serializedEffect = JSON.stringify(tenantAGet.body);
      expect(serializedEffect).not.toContain(SECRET_API_KEY);
      expect(serializedEffect).not.toContain(SECRET_PASSWORD);

      // Raw stored error must also be redacted.
      const rawRow = await db.one<{ error: unknown }>(
        `select error from tool_effects where tenant_id = 'tenant-a' and scope = $1 and key = $2`,
        [loaded.scope, key],
      );
      const rawErrorText = JSON.stringify(rawRow?.error ?? {});
      expect(rawErrorText).not.toContain(SECRET_API_KEY);
      expect(rawErrorText).not.toContain(SECRET_PASSWORD);

      // resolution: "failed" (resolved_failed) keeps blocking automatic replay.
      const resolvedFailed = await api("POST", `/v1/tool-effects/${encodedScope}/${encodedKey}/resolve`, {
        resolution: "failed",
        note: "confirmed failed, do not retry automatically",
      });
      expect(resolvedFailed.status, JSON.stringify(resolvedFailed.body)).toBe(200);
      expect(resolvedFailed.body.effect).toMatchObject({
        status: "failed",
        reconciliationState: "resolved_failed",
      });

      await expect(
        tool.execute(
          { note: "hello", apiKey: SECRET_API_KEY, password: `password=${SECRET_PASSWORD}` },
          makeContext("run-secret", "call-1", { idempotencyKey: key }),
        ),
      ).rejects.toMatchObject({ code: "EFFECT_RECONCILIATION_REQUIRED" });
      expect(counts.secret_write).toBe(1);

      // resolution: "retry" (resolved_retry) explicitly authorizes re-execution and resets reconciliation_state on completion.
      secretWriteShouldFail = false;
      const resolvedRetry = await api("POST", `/v1/tool-effects/${encodedScope}/${encodedKey}/resolve`, {
        resolution: "retry",
        note: "safe to retry now",
      });
      expect(resolvedRetry.status, JSON.stringify(resolvedRetry.body)).toBe(200);
      expect(resolvedRetry.body.effect).toMatchObject({
        status: "failed",
        reconciliationState: "resolved_retry",
      });

      const retried = await tool.execute(
        { note: "hello", apiKey: SECRET_API_KEY, password: `password=${SECRET_PASSWORD}` },
        makeContext("run-secret", "call-1", { idempotencyKey: key }),
      );
      expect(retried).toEqual({ ok: true, count: 2 });
      expect(counts.secret_write).toBe(2);
      expect(await getToolEffect(db, "tenant-a", loaded.scope, key)).toMatchObject({
        status: "completed",
        reconciliationState: "completed",
      });

      // Audit logs contain no secrets or raw provider payloads.
      const auditRows = await db.query<{ action: string; resource_id: string; metadata: unknown }>(
        `select action, resource_id, metadata from audit_log
         where tenant_id = 'tenant-a' and action = 'tool_effect.resolve'`,
      );
      expect(auditRows.length).toBe(2);
      const serializedAudit = JSON.stringify(auditRows);
      expect(serializedAudit).not.toContain(SECRET_API_KEY);
      expect(serializedAudit).not.toContain(SECRET_PASSWORD);
      expect(serializedAudit).not.toContain(RAW_PROVIDER_PAYLOAD);
    } finally {
      await loaded.close();
    }
  });

  it("returns operator-supplied receipt for resolution:completed with zero extra provider calls", async () => {
    const connection = await createConnection();
    const loaded = await loadFixtureTool(connection, "secret_write");
    try {
      const key = "run-secret-complete:call-1";
      const encodedScope = encodeURIComponent(loaded.scope);
      const encodedKey = encodeURIComponent(key);
      const tool = buildTool(loaded.toolConfig, new PgToolEffectStore(db, "tenant-a"));

      await expect(
        tool.execute(
          { note: "hello", apiKey: SECRET_API_KEY, password: `password=${SECRET_PASSWORD}` },
          makeContext("run-secret-complete", "call-1", { idempotencyKey: key }),
        ),
      ).rejects.toMatchObject({ code: "EFFECT_RECONCILIATION_REQUIRED" });
      expect(counts.secret_write).toBe(1);

      const receipt = { ok: true, id: "operator-verified-receipt" };
      const resolved = await api("POST", `/v1/tool-effects/${encodedScope}/${encodedKey}/resolve`, {
        resolution: "completed",
        output: receipt,
        note: "verified in provider dashboard",
      });
      expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
      expect(resolved.body.effect).toMatchObject({
        status: "completed",
        reconciliationState: "resolved_completed",
        output: receipt,
      });

      const replayed = await tool.execute(
        { note: "hello", apiKey: SECRET_API_KEY, password: `password=${SECRET_PASSWORD}` },
        makeContext("run-secret-complete", "call-1", { idempotencyKey: key }),
      );
      expect(replayed).toEqual(receipt);
      expect(counts.secret_write).toBe(1);

      const auditRows = await db.query<{ action: string; resource_id: string; metadata: unknown }>(
        `select action, resource_id, metadata from audit_log
         where tenant_id = 'tenant-a' and action = 'tool_effect.resolve'`,
      );
      expect(auditRows.length).toBe(1);
      const serializedAudit = JSON.stringify(auditRows);
      expect(serializedAudit).not.toContain(SECRET_API_KEY);
      expect(serializedAudit).not.toContain(SECRET_PASSWORD);
      expect(serializedAudit).not.toContain(RAW_PROVIDER_PAYLOAD);
      expect(serializedAudit).not.toContain("operator-verified-receipt");
    } finally {
      await loaded.close();
    }
  });
});
