import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  MANAGED_INFERENCE_MODEL,
  MANAGED_INFERENCE_PRESET_ID,
  providerCatalogue,
} from "../packages/core/src/provider-catalog.js";
import {
  clearManagedDiscoveryCache,
  createProviderAwareModelFactory,
} from "../packages/core/src/providers.js";
import { preflightAgentDefinition } from "../packages/core/src/preflight.js";
import type { PortableAgentDefinition } from "../packages/core/src/agent-definition.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for managed inference tests");

const API_KEY_A = "managed-key-a";
const API_KEY_B = "managed-key-b";
const SECRETS_KEY = "managed-inference-test-secrets-key-32ch";
const GRANT_TOKEN = "ksi_test_grant_sentinel_should_stay_secret";
const ACTUAL_MODEL = "meta-llama/actual-served-free-model";
const FREE_MODEL = "meta-llama/llama-3.3-70b-instruct:free";

let db: Database;
let app: FastifyInstance | null = null;

interface MockCloud {
  baseUrl: string;
  calls: Array<{
    path: string;
    method: string;
    authorization: string | null;
    body: Record<string, unknown>;
    aborted: boolean;
  }>;
  setMode: (mode: "json" | "stream" | "error429" | "error401" | "error413" | "hang") => void;
  close: () => Promise<void>;
}

async function startMockCloud(): Promise<MockCloud> {
  const calls: MockCloud["calls"] = [];
  let mode: "json" | "stream" | "error429" | "error401" | "error413" | "hang" = "json";
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown>;
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      body = {};
    }
    const call = {
      path: request.url ?? "",
      method: request.method ?? "",
      authorization: request.headers.authorization ?? null,
      body,
      aborted: false,
    };
    calls.push(call);
    request.on("aborted", () => {
      call.aborted = true;
    });
    response.on("close", () => {
      if (!response.writableEnded) call.aborted = true;
    });
    if (request.headers.authorization !== `Bearer ${GRANT_TOKEN}`) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "INVALID_GRANT", message: "invalid grant" } }));
      return;
    }
    if (request.method === "GET" && (request.url ?? "").split("?")[0] === "/v1/inference/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          defaultModel: MANAGED_INFERENCE_MODEL,
          constraints: { version: 1, accounting: "nexus-v1", limits: { maxInputTokens: 8192, maxTools: 42 } },
          models: [
            { id: MANAGED_INFERENCE_MODEL, name: "Free Models Router", free: true, contextLength: 200_000 },
            { id: FREE_MODEL, name: "Meta: Llama 3.3 70B Instruct (free)", free: true, contextLength: 131_072 },
          ],
        }),
      );
      return;
    }
    if (body.model !== MANAGED_INFERENCE_MODEL && body.model !== FREE_MODEL) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "MODEL_NOT_ALLOWED", message: "model not allowed" } }));
      return;
    }
    if (mode === "error429") {
      response.writeHead(429, { "content-type": "application/json", "retry-after": "2" });
      response.end(JSON.stringify({ error: { code: "DAILY_REQUEST_QUOTA_EXCEEDED", message: "Daily request allowance reached for this workspace" } }));
      return;
    }
    if (mode === "error401") {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "GRANT_REVOKED", message: "The inference grant has been revoked" } }));
      return;
    }
    if (mode === "error413") {
      response.writeHead(413, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "INPUT_TOO_LARGE", message: "too large", details: { limit: 8192, estimated: 9000 } } }));
      return;
    }
    if (mode === "hang") {
      const timer = setTimeout(() => {
        if (!response.destroyed) {
          response.writeHead(504, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { code: "UPSTREAM_TIMEOUT", message: "timeout" } }));
        }
      }, 5_000);
      request.on("close", () => clearTimeout(timer));
      return;
    }
    if (mode === "stream" || body.stream === true) {
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "x-kasitek-model": ACTUAL_MODEL,
        "x-kasitek-request-id": "req-test",
      });
      const send = (payload: unknown) => response.write(`data: ${JSON.stringify(payload)}\n\n`);
      send({
        id: "chatcmpl-stream",
        model: ACTUAL_MODEL,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [
                { index: 0, id: "call_1", function: { name: "orders_lookup", arguments: '{"id":' } },
              ],
            },
            finish_reason: null,
          },
        ],
      });
      send({
        id: "chatcmpl-stream",
        model: ACTUAL_MODEL,
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: '"123"}' } }] },
            finish_reason: "tool_calls",
          },
        ],
      });
      send({
        id: "chatcmpl-stream",
        model: ACTUAL_MODEL,
        choices: [],
        usage: { prompt_tokens: 14, completion_tokens: 8, total_tokens: 22 },
      });
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(200, {
      "content-type": "application/json",
      "x-kasitek-model": ACTUAL_MODEL,
      "x-kasitek-request-id": "req-test",
    });
    response.end(
      JSON.stringify({
        id: "chatcmpl-json",
        model: ACTUAL_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: "managed-ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1/inference`,
    calls,
    setMode: (next) => {
      mode = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function serverConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: API_KEY_A,
    tenantId: "tenant-managed-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { apiKey: "", model: "scripted" },
    workerId: "managed-inference-test",
    rateLimitPerMinute: 100_000,
    rateLimitStore: "memory",
    maxConcurrentRequests: 200,
    maxRequestsPerSocket: 1_000,
    requestTimeoutMs: 30_000,
    dbPoolMax: 10,
    registrationMode: "setup",
    publicBaseUrl: "http://localhost:3100",
    secretsKey: SECRETS_KEY,
    providers: { allowLocalEndpoints: true },
    ...overrides,
  };
}

async function buildTestApp(config: ServerConfig = serverConfig()): Promise<FastifyInstance> {
  if (app) await app.close();
  app = buildApp({
    db,
    config,
    modelFactory: () => createScriptedModelAdapter([]),
  });
  await app.ready();
  return app;
}

async function api(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  options: { key?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: Record<string, any>; text: string }> {
  const response = await app!.inject({
    method,
    url,
    headers: {
      authorization: `Bearer ${options.key ?? API_KEY_A}`,
      ...(options.headers ?? {}),
    },
    ...(options.body !== undefined ? { payload: options.body } : {}),
  });
  return { status: response.statusCode, json: response.json() as Record<string, any>, text: response.body };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  app = null;
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-managed-a",
    tenantName: "Managed Alpha",
    principalId: "principal-a",
    role: "admin",
    apiKey: API_KEY_A,
  });
  await seedIdentity(db, {
    tenantId: "tenant-managed-b",
    tenantName: "Managed Bravo",
    principalId: "principal-b",
    role: "admin",
    apiKey: API_KEY_B,
  });
});

afterEach(async () => {
  if (app) {
    await app.close();
    app = null;
  }
});

afterAll(async () => {
  if (db) await db.pool.end();
});

describe("managed inference provider opt-in and isolation", () => {
  it("requires explicit server configuration, fixes endpoint/model and never leaks the grant", async () => {
    const cloud = await startMockCloud();
    try {
      await buildTestApp(serverConfig());
      const catalog = providerCatalogue();
      const managedPreset = catalog.presets.find((preset) => preset.id === MANAGED_INFERENCE_PRESET_ID);
      expect(managedPreset).toMatchObject({
        managedInference: true,
        displayName: "Nexus Default",
        protocol: "openai-chat",
        apiKeyOptional: false,
      });
      const caps = await api("GET", "/v1/capabilities");
      expect(caps.json.providerConnections.managedInference).toMatchObject({
        configured: false,
        presetId: MANAGED_INFERENCE_PRESET_ID,
        model: MANAGED_INFERENCE_MODEL,
      });

      const missingConfig = await api("POST", "/v1/provider-connections", {
        body: {
          name: "Nexus Default",
          presetId: MANAGED_INFERENCE_PRESET_ID,
          baseUrl: cloud.baseUrl,
          apiKey: GRANT_TOKEN,
          model: MANAGED_INFERENCE_MODEL,
        },
      });
      expect(missingConfig.status).toBe(503);
      expect(missingConfig.json.error.code).toBe("MANAGED_INFERENCE_NOT_CONFIGURED");

      await buildTestApp(serverConfig({ managedInference: { endpointUrl: cloud.baseUrl } }));
      const capsConfigured = await api("GET", "/v1/capabilities");
      expect(capsConfigured.json.providerConnections.managedInference.configured).toBe(true);

      const wrongEndpoint = await api("POST", "/v1/provider-connections", {
        body: {
          name: "Wrong endpoint",
          presetId: MANAGED_INFERENCE_PRESET_ID,
          baseUrl: "https://attacker.example/v1/inference",
          apiKey: GRANT_TOKEN,
          model: MANAGED_INFERENCE_MODEL,
        },
      });
      expect(wrongEndpoint.status).toBe(400);
      expect(wrongEndpoint.json.error.code).toBe("ENDPOINT_NOT_ALLOWED");

      const paidModel = await api("POST", "/v1/provider-connections", {
        body: {
          name: "Paid model",
          presetId: MANAGED_INFERENCE_PRESET_ID,
          apiKey: GRANT_TOKEN,
          model: "openrouter/auto",
          setDefault: true,
        },
      });
      expect(paidModel.status).toBe(400);
      expect(paidModel.json.error.code).toBe("MODEL_NOT_ALLOWED");

      const noGrant = await api("POST", "/v1/provider-connections", {
        body: {
          name: "No grant",
          presetId: MANAGED_INFERENCE_PRESET_ID,
          model: MANAGED_INFERENCE_MODEL,
        },
      });
      expect(noGrant.status).toBe(400);
      expect(noGrant.json.error.code).toBe("CREDENTIAL_REQUIRED");

      const created = await api("POST", "/v1/provider-connections", {
        body: {
          name: "Nexus Default",
          presetId: MANAGED_INFERENCE_PRESET_ID,
          apiKey: GRANT_TOKEN,
          model: MANAGED_INFERENCE_MODEL,
          setDefault: true,
        },
      });
      expect(created.status).toBe(201);
      const connection = created.json.connection;
      expect(connection).toMatchObject({
        presetId: MANAGED_INFERENCE_PRESET_ID,
        baseUrl: cloud.baseUrl,
        isDefault: true,
        defaultModel: MANAGED_INFERENCE_MODEL,
        hasApiKey: true,
      });
      expect(JSON.stringify(created.json)).not.toContain(GRANT_TOKEN);
      const row = await db.one<{ encrypted_api_key: string; base_url: string }>(
        `select encrypted_api_key, base_url from provider_connections where id = $1`,
        [connection.id],
      );
      expect(row?.encrypted_api_key).toBeTruthy();
      expect(row?.encrypted_api_key).not.toContain(GRANT_TOKEN);
      expect(row?.base_url).toBe(cloud.baseUrl);

      const models = await api("GET", `/v1/provider-connections/${connection.id}/models`);
      expect(models.status).toBe(200);
      expect(models.json.models).toEqual([
        expect.objectContaining({ id: MANAGED_INFERENCE_MODEL, free: true, contextLength: 200_000 }),
        expect.objectContaining({ id: FREE_MODEL, free: true, contextLength: 131_072 }),
      ]);
      expect(models.json.manualModelEntry).toBe(false);
      expect(JSON.stringify(models.json)).not.toContain(GRANT_TOKEN);

      const test = await api("POST", `/v1/provider-connections/${connection.id}/test`, { body: {} });
      expect(test.status).toBe(200);
      expect(test.json).toMatchObject({ ok: true, models: 2, inferenceProbe: "not_run" });
      expect(cloud.calls.map((entry) => `${entry.method} ${entry.path}`)).toEqual([
        "GET /v1/inference/models?refresh=true",
        "GET /v1/inference/models",
        "GET /v1/inference/models",
      ]);

      const wrongDefaultModel = await api("PUT", "/v1/provider-connections/default", {
        body: { connectionId: connection.id, model: "openrouter/auto" },
      });
      expect(wrongDefaultModel.status).toBe(400);
      expect(wrongDefaultModel.json.error.code).toBe("MODEL_NOT_ALLOWED");

      const freeDefaultModel = await api("PUT", "/v1/provider-connections/default", {
        body: { connectionId: connection.id, model: FREE_MODEL },
      });
      expect(freeDefaultModel.status).toBe(200);
      expect(freeDefaultModel.json.default.model).toBe(FREE_MODEL);

      const list = await api("GET", "/v1/provider-connections");
      const detail = await api("GET", `/v1/provider-connections/${connection.id}`);
      const audit = await db.query<{ metadata: unknown }>(
        `select metadata from audit_log where tenant_id = $1`,
        ["tenant-managed-a"],
      );
      for (const text of [JSON.stringify(list.json), JSON.stringify(detail.json), JSON.stringify(audit)]) {
        expect(text).not.toContain(GRANT_TOKEN);
      }

      // Rotating replaces the stored grant without returning it.
      const rotated = await api("POST", `/v1/provider-connections/${connection.id}/rotate-key`, {
        body: { apiKey: "ksi_rotated_grant_secret" },
      });
      expect(rotated.status).toBe(200);
      expect(rotated.json.connection.credentialVersion).toBe(2);
      expect(JSON.stringify(rotated.json)).not.toContain("ksi_rotated_grant_secret");
    } finally {
      await cloud.close();
    }
  });

  it("never silently redirects an existing workspace default, agents or BYOK credentials", async () => {
    const cloud = await startMockCloud();
    const byokCalls: string[] = [];
    const byok = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "GET" && url.pathname.endsWith("/models")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "byok-model" }] }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { model?: string };
      byokCalls.push(String(body.model));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          model: "byok-model",
          choices: [{ index: 0, message: { role: "assistant", content: "byok-ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }),
      );
    });
    await new Promise<void>((resolve) => byok.listen(0, "127.0.0.1", resolve));
    const byokPort = (byok.address() as { port: number }).port;
    try {
      await buildTestApp(serverConfig({ managedInference: { endpointUrl: cloud.baseUrl } }));
      // Existing BYOK connection and agent/draft on tenant A.
      const byokConnection = await api("POST", "/v1/provider-connections", {
        body: {
          name: "BYOK",
          presetId: "openai",
          baseUrl: `http://127.0.0.1:${byokPort}/v1`,
          apiKey: "sk-byok-secret",
          model: "byok-model",
          setDefault: true,
        },
      });
      expect(byokConnection.status).toBe(201);
      const existingAgent = await api("POST", "/v1/workspace/agents", {
        body: { name: "Existing", config: { instructions: "Help.", model: { model: "placeholder" } } },
      });
      expect(existingAgent.status).toBe(201);

      const rejectedDefault = await api("POST", "/v1/provider-connections", {
        body: {
          name: "Nexus Default",
          presetId: MANAGED_INFERENCE_PRESET_ID,
          apiKey: GRANT_TOKEN,
          model: MANAGED_INFERENCE_MODEL,
          setDefault: true,
        },
      });
      expect(rejectedDefault.status).toBe(409);
      expect(rejectedDefault.json.error.code).toBe("DEFAULT_CHANGED");

      const added = await api("POST", "/v1/provider-connections", {
        body: {
          name: "Nexus Default",
          presetId: MANAGED_INFERENCE_PRESET_ID,
          apiKey: GRANT_TOKEN,
          model: MANAGED_INFERENCE_MODEL,
        },
      });
      expect(added.status).toBe(201);
      expect(added.json.connection.isDefault).toBe(false);
      expect(added.json.default.connectionId).toBe(byokConnection.json.connection.id);
      expect(added.json.default.model).toBe("byok-model");

      // Unbound legacy agent resolution still uses the existing BYOK default.
      const factory = createProviderAwareModelFactory(
        db,
        serverConfig({ managedInference: { endpointUrl: cloud.baseUrl } }),
      );
      const byokAdapter = await factory({ instructions: "Test", model: { model: "byok-model" } }, "tenant-managed-a");
      const byokResult = await byokAdapter.generate({
        model: "byok-model",
        systemInstructions: "Test",
        messages: [{ role: "user", content: "Hi" }],
        tools: [],
      });
      expect(byokResult.content).toBe("byok-ok");
      expect(byokCalls).toEqual(["byok-model"]);
      expect(cloud.calls).toHaveLength(0);

      // Explicit managed binding still works beside BYOK and reports the actual served model.
      const managedAdapter = await factory(
        { instructions: "Test", model: { model: MANAGED_INFERENCE_MODEL, connectionId: added.json.connection.id } },
        "tenant-managed-a",
      );
      const managedResult = await managedAdapter.generate({
        model: MANAGED_INFERENCE_MODEL,
        systemInstructions: "Test",
        messages: [{ role: "user", content: "Hi" }],
        tools: [],
      });
      expect(managedResult.content).toBe("managed-ok");
      expect((managedAdapter as { lastServedModel?: string }).lastServedModel).toBe(ACTUAL_MODEL);
      expect(cloud.calls.map(c => c.method)).toEqual(["GET", "POST"]);
      expect(byokCalls).toEqual(["byok-model"]);

      // A brand-new workspace can use Nexus Default as the working default without BYOK.
      const fresh = await api("POST", "/v1/provider-connections", {
        key: API_KEY_B,
        body: {
          name: "Nexus Default",
          presetId: MANAGED_INFERENCE_PRESET_ID,
          apiKey: GRANT_TOKEN,
          model: MANAGED_INFERENCE_MODEL,
          setDefault: true,
        },
      });
      expect(fresh.status).toBe(201);
      expect(fresh.json.connection.isDefault).toBe(true);
      const newAgent = await api("POST", "/v1/workspace/agents", {
        key: API_KEY_B,
        body: { name: "Fresh", config: { instructions: "Help.", model: { model: "placeholder" } } },
      });
      expect(newAgent.status).toBe(201);
      const detail = await api("GET", `/v1/workspace/agents/${newAgent.json.id}`, { key: API_KEY_B });
      const draft = detail.json.draft ?? detail.json.agent?.draft;
      expect(draft?.config?.model).toMatchObject({
        connectionId: fresh.json.connection.id,
        model: MANAGED_INFERENCE_MODEL,
      });

      const rejectedVersion = await api("POST", "/v1/workspace/agents", {
        key: API_KEY_B,
        body: {
          name: "Wrong model",
          config: {
            instructions: "Help.",
            model: { model: "openrouter/auto", connectionId: fresh.json.connection.id },
          },
        },
      });
      expect(rejectedVersion.status).toBe(400);
      expect(rejectedVersion.json.error.code).toBe("MODEL_NOT_ALLOWED");
    } finally {
      await cloud.close();
      await new Promise<void>((resolve) => byok.close(() => resolve()));
    }
  });

  it("executes streaming tool calls, reports the served model and handles cancellation and upstream errors", async () => {
    const cloud = await startMockCloud();
    try {
      const config = serverConfig({ managedInference: { endpointUrl: cloud.baseUrl } });
      await buildTestApp(config);
      const created = await api("POST", "/v1/provider-connections", {
        body: {
          name: "Nexus Default",
          presetId: MANAGED_INFERENCE_PRESET_ID,
          apiKey: GRANT_TOKEN,
          model: MANAGED_INFERENCE_MODEL,
          setDefault: true,
        },
      });
      expect(created.status).toBe(201);
      const connectionId = created.json.connection.id as string;
      const factory = createProviderAwareModelFactory(db, config);
      const adapter = await factory(
        { instructions: "Use tools.", model: { model: MANAGED_INFERENCE_MODEL, connectionId } },
        "tenant-managed-a",
      );
      const deltas: string[] = [];
      const toolDeltas: unknown[] = [];
      cloud.setMode("stream");
      const response = await adapter.generate(
        {
          model: MANAGED_INFERENCE_MODEL,
          systemInstructions: "Use tools.",
          messages: [{ role: "user", content: "Find order 123" }],
          tools: [
            {
              name: "orders_lookup",
              description: "Look up order",
              inputSchema: { type: "object", properties: { id: { type: "string" } } },
            },
          ],
          toolChoice: "auto",
        },
        {
          onDelta: (delta: { type: string; delta?: string }) => {
            if (delta.type === "text.delta" && delta.delta) deltas.push(delta.delta);
          },
          onToolCallDelta: (delta: unknown) => toolDeltas.push(delta),
        },
      );
      expect(response.toolCalls).toEqual([
        { callId: "call_1", name: "orders_lookup", arguments: { id: "123" } },
      ]);
      expect(response.usage.totalTokens).toBe(22);
      expect(toolDeltas.length).toBeGreaterThan(0);
      expect((adapter as { lastServedModel?: string }).lastServedModel).toBe(ACTUAL_MODEL);
      expect(cloud.calls.map(c => c.method)).toEqual(["GET", "POST"]);
      expect(adapter.capabilities).toMatchObject({
        contextWindow: 200_000, maxInputTokens: 8192, maxTools: 42, inputAccounting: "nexus-v1",
      });
      const call = cloud.calls[1]!;
      expect(call.path).toBe("/v1/inference/chat/completions");
      expect(call.authorization).toBe(`Bearer ${GRANT_TOKEN}`);
      expect(call.body.model).toBe(MANAGED_INFERENCE_MODEL);
      expect(call.body.stream).toBe(true);
      expect(Array.isArray(call.body.tools)).toBe(true);

      // Explicit free models are forwarded to hosted inference.
      cloud.setMode("json");
      const freeAdapter = await factory(
        { instructions: "Use tools.", model: { model: FREE_MODEL, connectionId } },
        "tenant-managed-a",
      );
      const freeResult = await freeAdapter.generate({
        model: FREE_MODEL,
        systemInstructions: "Use tools.",
        messages: [{ role: "user", content: "Hello free model" }],
        tools: [],
      });
      expect(freeResult.content).toBe("managed-ok");
      expect(cloud.calls.at(-1)?.body.model).toBe(FREE_MODEL);

      // Upstream errors surface safely without echoing the grant.
      cloud.setMode("error429");
      let failure: unknown;
      try {
        await adapter.generate({
          model: MANAGED_INFERENCE_MODEL,
          systemInstructions: "Use tools.",
          messages: [{ role: "user", content: "Hi" }],
          tools: [],
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      expect(String((failure as Error).message)).not.toContain(GRANT_TOKEN);
      cloud.setMode("error401");
      let revoked: unknown;
      try {
        await adapter.generate({
          model: MANAGED_INFERENCE_MODEL,
          systemInstructions: "Use tools.",
          messages: [{ role: "user", content: "Hi" }],
          tools: [],
        });
      } catch (error) {
        revoked = error;
      }
      expect(revoked).toBeInstanceOf(Error);
      expect(String((revoked as Error).message)).not.toContain(GRANT_TOKEN);

      // Cancellation aborts the in-flight cloud request promptly.
      cloud.setMode("hang");
      const before = cloud.calls.length;
      const controller = new AbortController();
      const pending = adapter.generate(
        {
          model: MANAGED_INFERENCE_MODEL,
          systemInstructions: "Use tools.",
          messages: [{ role: "user", content: "Hang" }],
          tools: [],
        },
        { signal: controller.signal },
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      controller.abort(new Error("client cancelled"));
      await expect(pending).rejects.toThrow();
      expect(cloud.calls.length).toBe(before + 1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(cloud.calls[cloud.calls.length - 1]?.aborted).toBe(true);
    } finally {
      await cloud.close();
    }
  });

  it("preflight resolves managed bindings and blocks missing configuration, model overrides and grants", async () => {
    const cloud = await startMockCloud();
    try {
      const config = serverConfig({ managedInference: { endpointUrl: cloud.baseUrl } });
      await buildTestApp(config);
      const created = await api("POST", "/v1/provider-connections", {
        body: {
          name: "Nexus Default",
          presetId: MANAGED_INFERENCE_PRESET_ID,
          apiKey: GRANT_TOKEN,
          model: MANAGED_INFERENCE_MODEL,
          setDefault: true,
        },
      });
      const connectionId = created.json.connection.id as string;
      const scope = { tenantId: "tenant-managed-a", projectId: null, environmentId: null, legacyDefault: true };
      const definition = (model: Record<string, unknown>): PortableAgentDefinition =>
        ({
          schemaVersion: "1.0",
          kind: "AgentDefinition",
          name: "managed-agent",
          declaredPermissions: [],
          config: { instructions: "Help.", model },
        }) as PortableAgentDefinition;
      const ok = await preflightAgentDefinition(db, config, {
        definition: definition({ model: MANAGED_INFERENCE_MODEL, connectionId }),
        scope,
        principalGrants: ["*"],
      });
      expect(ok.ready).toBe(true);
      expect(ok.bindings.providerConfigured).toBe(true);

      const freeModel = await preflightAgentDefinition(db, config, {
        definition: definition({ model: FREE_MODEL, connectionId }),
        scope,
        principalGrants: ["*"],
      });
      expect(freeModel.ready).toBe(true);

      const wrongModel = await preflightAgentDefinition(db, config, {
        definition: definition({ model: "openrouter/auto", connectionId }),
        scope,
        principalGrants: ["*"],
      });
      expect(wrongModel.ready).toBe(false);
      expect(wrongModel.blockers.map((blocker) => blocker.code)).toContain("MODEL_NOT_ALLOWED");

      const unconfigured = await preflightAgentDefinition(db, serverConfig(), {
        definition: definition({ model: MANAGED_INFERENCE_MODEL, connectionId }),
        scope,
        principalGrants: ["*"],
      });
      expect(unconfigured.blockers.map((blocker) => blocker.code)).toContain(
        "MANAGED_INFERENCE_NOT_CONFIGURED",
      );

      await db.query(
        `update provider_connections set encrypted_api_key = null, secret_ref_id = null where id = $1`,
        [connectionId],
      );
      const missingGrant = await preflightAgentDefinition(db, config, {
        definition: definition({ model: MANAGED_INFERENCE_MODEL, connectionId }),
        scope,
        principalGrants: ["*"],
      });
      expect(missingGrant.blockers.map((blocker) => blocker.code)).toContain("INFERENCE_GRANT_MISSING");
    } finally {
      await cloud.close();
    }
  });

  it("caches managed model discovery across runs and invalidates on HTTP 413", async () => {
    clearManagedDiscoveryCache();
    const cloud = await startMockCloud();
    try {
      const config = serverConfig({ managedInference: { endpointUrl: cloud.baseUrl } });
      await buildTestApp(config);
      const created = await api("POST", "/v1/provider-connections", {
        body: {
          name: "Nexus Default",
          presetId: MANAGED_INFERENCE_PRESET_ID,
          apiKey: GRANT_TOKEN,
          model: MANAGED_INFERENCE_MODEL,
          setDefault: true,
        },
      });
      const connectionId = created.json.connection.id as string;
      const factory = createProviderAwareModelFactory(
        db,
        config,
        async () => createScriptedModelAdapter([]),
      );
      const agentConfig = { model: { model: MANAGED_INFERENCE_MODEL, connectionId } };
      const req = {
        model: MANAGED_INFERENCE_MODEL,
        systemInstructions: "Sys",
        messages: [{ role: "user" as const, content: "hi" }],
        tools: [],
      };
      const first = await factory(agentConfig, "tenant-managed-a");
      expect(typeof first.prepareRequest).toBe("function");
      await first.generate(req);
      const second = await factory(agentConfig, "tenant-managed-a");
      await second.generate(req);
      const getsBefore413 = cloud.calls.filter((call) => call.method === "GET");
      const postsBefore413 = cloud.calls.filter((call) => call.method === "POST");
      expect(getsBefore413).toHaveLength(1);
      expect(postsBefore413).toHaveLength(2);

      // HTTP 413 invalidates the discovery cache so the next factory refreshes limits.
      cloud.setMode("error413");
      await expect(second.generate(req)).rejects.toThrow("413");
      cloud.setMode("json");
      await factory(agentConfig, "tenant-managed-a");
      expect(cloud.calls.filter((call) => call.method === "GET")).toHaveLength(2);
    } finally {
      clearManagedDiscoveryCache();
      await cloud.close();
    }
  });
});
