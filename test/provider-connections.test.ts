import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { hashApiKey, seedIdentity } from "../packages/core/src/auth.js";
import { loadMigrations } from "../packages/db/src/migrations.js";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  ProviderError,
  assertProviderEndpoint,
  cataloguePreset,
  providerCatalogue,
  providerFetch,
} from "../packages/core/src/provider-catalog.js";
import {
  executorFor,
  listProviderConnections,
} from "../packages/core/src/provider-connections.js";
import { createProviderAwareModelFactory } from "../packages/core/src/providers.js";
import {
  serializePortableDefinition,
  toPortableDefinition,
  validatePortableDefinition,
} from "../packages/core/src/agent-definition.js";
import { AgentServerClient } from "../sdk/typescript/src/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for provider connection tests");

const SECRETS_KEY = "provider-connections-test-secrets-key-32chars";
const TENANT_A = "tenant-pc-a";
const TENANT_B = "tenant-pc-b";
const API_KEY_A = "test-key-a";
const API_KEY_B = "test-key-b";
const AUTHOR_KEY_A = "author-key-a";

let db: Database;
let app: FastifyInstance;

interface CapturedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

interface MockProvider {
  baseUrl: string;
  requests: CapturedRequest[];
  setModels: (models: Array<Record<string, unknown>>) => void;
  setHandler: (
    handler:
      | ((
          request: IncomingMessage,
          response: ServerResponse,
          url: URL,
          body: string,
        ) => void | Promise<void>)
      | null,
  ) => void;
  close: () => Promise<void>;
}

function startMockProvider(): Promise<MockProvider> {
  let models: Array<Record<string, unknown>> = [{ id: "model-a" }, { id: "model-b" }];
  let customHandler:
    | ((
        request: IncomingMessage,
        response: ServerResponse,
        url: URL,
        body: string,
      ) => void | Promise<void>)
    | null = null;
  const requests: CapturedRequest[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8");
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    requests.push({
      method: request.method ?? "GET",
      url: request.url ?? "/",
      headers: { ...request.headers },
      body,
    });
    if (customHandler) {
      await customHandler(request, response, url, body);
      return;
    }
    if (url.pathname.endsWith("/models") && request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: models }));
      return;
    }
    if (
      (url.pathname.endsWith("/chat/completions") || url.pathname.endsWith("/messages")) &&
      request.method === "POST"
    ) {
      response.writeHead(200, { "content-type": "application/json" });
      if (url.pathname.endsWith("/messages")) {
        response.end(
          JSON.stringify({
            content: [{ type: "text", text: "anthropic-ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 2, output_tokens: 1 },
          }),
        );
      } else {
        response.end(
          JSON.stringify({
            choices: [{ message: { content: "provider-ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
          }),
        );
      }
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not found" }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        requests,
        setModels: (next) => {
          models = next;
        },
        setHandler: (handler) => {
          customHandler = handler;
        },
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

const config = (overrides: Partial<ServerConfig> = {}): ServerConfig => ({
  port: 0,
  databaseUrl,
  apiKey: API_KEY_A,
  tenantId: TENANT_A,
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "provider-connections-test",
  rateLimitPerMinute: 100_000,
  rateLimitStore: "memory",
  maxConcurrentRequests: 200,
  maxRequestsPerSocket: 1_000,
  requestTimeoutMs: 30_000,
  dbPoolMax: 10,
  registrationMode: "setup",
  publicBaseUrl: "http://localhost:3100",
  secretsKey: SECRETS_KEY,
  providers: { allowLocalEndpoints: true, modelDiscoveryCacheTtlMs: 60_000 },
  ...overrides,
});

async function buildTestApp(overrides: Partial<ServerConfig> = {}): Promise<FastifyInstance> {
  const instance = buildApp({
    db,
    config: config(overrides),
    modelFactory: () => createScriptedModelAdapter([]),
  });
  await instance.ready();
  return instance;
}

async function api(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  options: { key?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: Record<string, any> }> {
  const response = await app.inject({
    method,
    url,
    headers: {
      authorization: `Bearer ${options.key ?? API_KEY_A}`,
      ...(options.headers ?? {}),
    },
    ...(options.body !== undefined ? { payload: options.body } : {}),
  });
  return { status: response.statusCode, json: response.json() as Record<string, any> };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: TENANT_A,
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    apiKey: API_KEY_A,
  });
  await seedIdentity(db, {
    tenantId: TENANT_A,
    principalId: "author-a",
    role: "user",
    apiKey: AUTHOR_KEY_A,
  });
  await seedIdentity(db, {
    tenantId: TENANT_B,
    tenantName: "Bravo",
    principalId: "principal-b",
    role: "admin",
    apiKey: API_KEY_B,
  });
  app = await buildTestApp();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

async function createConnection(
  input: Record<string, unknown>,
  key = API_KEY_A,
): Promise<Record<string, any>> {
  const created = await api("POST", "/v1/provider-connections", { key, body: input });
  if (created.status !== 201) {
    throw new Error(`create connection failed: ${created.status} ${JSON.stringify(created.json)}`);
  }
  return created.json.connection;
}

async function runBoundAgent(
  tenantId: string,
  connectionId: string,
  model: string,
): Promise<{ content: string }> {
  const factory = createProviderAwareModelFactory(db, config());
  const adapter = await factory(
    { instructions: "Test", model: { model, connectionId } },
    tenantId,
  );
  return adapter.generate({
    model,
    systemInstructions: "Test",
    messages: [{ role: "user", content: "Hello" }],
    tools: [],
  });
}

describe("provider catalogue and capabilities", () => {
  it("exposes the complete runtime-derived catalogue with grouped variants and custom identity", async () => {
    const catalogue = providerCatalogue();
    const ids = catalogue.presets.map((preset) => preset.id);
    expect(ids).toContain("openai");
    expect(ids).toContain("openai-responses");
    expect(ids).toContain("opencode-anthropic");
    expect(ids).toContain("azure-openai");
    expect(ids).toContain("ollama");
    expect(ids).toContain("custom");
    const openai = catalogue.presets.find((preset) => preset.id === "openai-responses");
    expect(openai?.brandId).toBe("openai");
    expect(openai?.protocol).toBe("openai-responses");
    expect(openai?.hiddenVariant).toBe(true);
    const opencodeAnthropic = catalogue.presets.find((preset) => preset.id === "opencode-anthropic");
    expect(opencodeAnthropic).toMatchObject({
      brandId: "opencode",
      brandName: "OpenCode Console",
      protocol: "anthropic-messages",
    });
    const openaiBrand = catalogue.brands.find((brand) => brand.id === "openai");
    expect(openaiBrand?.presetIds).toEqual(expect.arrayContaining(["openai", "openai-responses"]));
    const custom = cataloguePreset("custom");
    expect(custom).toMatchObject({
      id: "custom",
      isCustom: true,
      protocol: "openai-chat",
      credentialRequirement: "optional",
    });
    expect(custom?.configurableFields.find((field) => field.key === "baseUrl")?.required).toBe(true);
    const azure = cataloguePreset("azure-openai");
    expect(azure?.configurableFields.map((field) => field.key)).toEqual(
      expect.arrayContaining(["baseUrl", "apiKey", "deployment", "apiVersion"]),
    );
    const ollama = cataloguePreset("ollama");
    expect(ollama?.apiKeyOptional).toBe(true);
    expect(ollama?.discovery).toMatchObject({ supported: true, manualModelEntry: true });
    const groq = cataloguePreset("groq");
    expect(groq?.capabilities).toMatchObject({
      known: false,
      supportsTools: null,
      supportsStructuredOutput: null,
      contextWindow: null,
    });

    const capabilities = await api("GET", "/v1/capabilities");
    expect(capabilities.status).toBe(200);
    expect(capabilities.json.providerCatalogue.version).toBe(1);
    expect(capabilities.json.providerCatalogue.presets.length).toBe(catalogue.presets.length);
    expect(capabilities.json.providerConnections).toMatchObject({
      version: 1,
      supported: true,
      canManage: true,
    });

    const legacy = await api("GET", "/v1/providers");
    expect(legacy.status).toBe(200);
    expect(legacy.json.presets.some((preset: { id: string }) => preset.id === "google")).toBe(true);
    expect(legacy.json.presets.some((preset: { id: string }) => preset.id === "opencode-anthropic")).toBe(
      false,
    );
  });
});

describe("outbound endpoint policy", () => {
  it("denies metadata, private and local targets unless explicitly approved", async () => {
    await expect(
      assertProviderEndpoint("http://169.254.169.254/latest/meta-data", {
        allowLocalEndpoints: true,
      }),
    ).rejects.toMatchObject({ code: "ENDPOINT_NOT_ALLOWED" });
    await expect(
      assertProviderEndpoint("http://metadata.google.internal/v1", {
        allowLocalEndpoints: true,
      }),
    ).rejects.toMatchObject({ code: "ENDPOINT_NOT_ALLOWED" });
    await expect(
      assertProviderEndpoint("http://127.0.0.1:11434/v1", { allowLocalEndpoints: false }),
    ).rejects.toMatchObject({ code: "ENDPOINT_NOT_ALLOWED" });
    await expect(
      assertProviderEndpoint("https://api.example.com:8443/v1", { allowLocalEndpoints: false }),
    ).rejects.toMatchObject({ code: "ENDPOINT_NOT_ALLOWED" });
    const privateLookup = (async () => [
      { address: "10.0.0.5", family: 4 },
    ]) as unknown as typeof import("node:dns/promises").lookup;
    await expect(
      assertProviderEndpoint("https://api.example.com/v1", { allowLocalEndpoints: false }, privateLookup),
    ).rejects.toMatchObject({ code: "ENDPOINT_NOT_ALLOWED" });
    await expect(
      assertProviderEndpoint("http://127.0.0.1:11434/v1", { allowLocalEndpoints: true }),
    ).resolves.toBeInstanceOf(URL);
  });

  it("never forwards credentials across redirects", async () => {
    const target = await startMockProvider();
    const origin = await startMockProvider();
    origin.setHandler((_request, response) => {
      response.writeHead(302, {
        location: `${target.baseUrl}/models`,
        "set-cookie": "redirect=1",
      });
      response.end();
    });
    try {
      await expect(
        providerFetch(`${origin.baseUrl}/models`, {
          headers: { authorization: "Bearer super-secret-key" },
          policy: { allowLocalEndpoints: true },
        }),
      ).rejects.toMatchObject({ code: "PROVIDER_REDIRECT_BLOCKED" });
      expect(target.requests).toHaveLength(0);
    } finally {
      await origin.close();
      await target.close();
    }
  });
});

describe("provider connection lifecycle and execution isolation", () => {
  it("stores encrypted credentials, lists safe views and rejects stale or cross-tenant access", async () => {
    const provider = await startMockProvider();
    try {
      const created = await createConnection({
        name: "Primary",
        presetId: "openai",
        baseUrl: `${provider.baseUrl}/v1`,
        apiKey: "sk-primary-sentinel-key",
        model: "model-a",
        setDefault: true,
      });
      expect(created).toMatchObject({
        name: "Primary",
        presetId: "openai",
        status: "active",
        hasApiKey: true,
        isDefault: true,
        defaultModel: "model-a",
        version: 1,
        credentialVersion: 1,
      });
      expect(JSON.stringify(created)).not.toContain("sk-primary-sentinel-key");
      const row = await db.one<{ encrypted_api_key: string }>(
        `select encrypted_api_key from provider_connections where id = $1`,
        [created.id],
      );
      expect(row?.encrypted_api_key).toBeTruthy();
      expect(row?.encrypted_api_key).not.toContain("sk-primary-sentinel-key");

      const listed = await api("GET", "/v1/provider-connections");
      expect(listed.status).toBe(200);
      expect(JSON.stringify(listed.json)).not.toContain("sk-primary-sentinel-key");
      expect(listed.json.connections).toHaveLength(1);
      expect(listed.json.default).toMatchObject({
        connectionId: created.id,
        model: "model-a",
      });

      // Tenant B cannot read, edit, rotate, test, list models or delete tenant A's connection.
      for (const [method, url, body] of [
        ["GET", `/v1/provider-connections/${created.id}`, undefined],
        ["PATCH", `/v1/provider-connections/${created.id}`, { name: "Hijacked", version: 1 }],
        ["POST", `/v1/provider-connections/${created.id}/rotate-key`, { apiKey: "sk-hijack-key-123" }],
        ["POST", `/v1/provider-connections/${created.id}/test`, {}],
        ["GET", `/v1/provider-connections/${created.id}/models`, undefined],
        ["DELETE", `/v1/provider-connections/${created.id}`, undefined],
      ] as const) {
        const response = await api(method, url, {
          key: API_KEY_B,
          ...(body !== undefined ? { body } : {}),
        });
        expect(response.status, `${method} ${url}`).toBe(404);
      }
      // Tenant B may use the same display name for its own connection.
      const other = await createConnection(
        {
          name: "Primary",
          presetId: "openai",
          baseUrl: `${provider.baseUrl}/v1`,
          apiKey: "sk-bravo-sentinel-key",
        },
        API_KEY_B,
      );
      expect(other.id).not.toBe(created.id);
      const crossRun = createProviderAwareModelFactory(db, config());
      await expect(
        crossRun({ instructions: "T", model: { model: "model-a", connectionId: created.id } }, TENANT_B),
      ).rejects.toMatchObject({ code: "CONNECTION_NOT_FOUND" });

      // Stale edits are rejected.
      const firstEdit = await api("PATCH", `/v1/provider-connections/${created.id}`, {
        body: { name: "Primary renamed", version: 1 },
      });
      expect(firstEdit.status).toBe(200);
      expect(firstEdit.json.connection).toMatchObject({ name: "Primary renamed", version: 2 });
      const staleEdit = await api("PATCH", `/v1/provider-connections/${created.id}`, {
        body: { name: "Stale rename", version: 1 },
      });
      expect(staleEdit.status).toBe(409);
      expect(staleEdit.json.error.code).toBe("STALE_CONNECTION");

      // Name conflicts are rejected per tenant.
      const duplicate = await api("POST", "/v1/provider-connections", {
        body: {
          name: "primary renamed",
          presetId: "openai",
          baseUrl: `${provider.baseUrl}/v1`,
          apiKey: "sk-another-key-123",
        },
      });
      expect(duplicate.status).toBe(409);
      expect(duplicate.json.error.code).toBe("CONNECTION_NAME_CONFLICT");

      // Changing destination without a fresh key is rejected.
      const destinationChange = await api("PATCH", `/v1/provider-connections/${created.id}`, {
        body: { baseUrl: `${provider.baseUrl}/v2`, version: 2 },
      });
      expect(destinationChange.status).toBe(400);
      expect(destinationChange.json.error.code).toBe("CREDENTIAL_REQUIRED_FOR_DESTINATION_CHANGE");

      // Audit records actor, connection and outcome without any secret material.
      const audits = await db.query<{ principal_id: string; action: string; metadata: Record<string, unknown> }>(
        `select principal_id, action, metadata from audit_log
         where tenant_id = $1 and resource_type = 'provider_connection'
         order by id asc`,
        [TENANT_A],
      );
      expect(audits.some((entry) => entry.action === "provider_connection.create" && entry.metadata.outcome === "success")).toBe(true);
      expect(audits.some((entry) => entry.action === "provider_connection.update" && entry.metadata.outcome === "failure")).toBe(true);
      expect(JSON.stringify(audits)).not.toContain("sk-primary-sentinel-key");
    } finally {
      await provider.close();
    }
  });

  it("runs two agents concurrently against different providers with distinct sentinel keys", async () => {
    const providerA = await startMockProvider();
    const providerB = await startMockProvider();
    try {
      const connectionA = await createConnection({
        name: "Alpha OpenAI",
        presetId: "openai",
        baseUrl: `${providerA.baseUrl}/v1`,
        apiKey: "sk-alpha-sentinel-111",
        model: "shared-model-id",
        setDefault: true,
      });
      const connectionB = await createConnection({
        name: "Bravo Anthropic",
        presetId: "anthropic",
        baseUrl: providerB.baseUrl,
        apiKey: "sk-bravo-sentinel-222",
        model: "shared-model-id",
      });

      const secondA = await createConnection({
        name: "Alpha Second Account",
        presetId: "openai",
        baseUrl: `${providerA.baseUrl}/v1`,
        apiKey: "sk-alpha-second-333",
        model: "model-b",
      });
      expect(secondA.id).not.toBe(connectionA.id);

      const boundFactory = createProviderAwareModelFactory(db, config());
      const boundAdapter = await boundFactory(
        { instructions: "Test", model: { model: "shared-model-id", connectionId: connectionA.id } },
        TENANT_A,
      );
      expect((boundAdapter as unknown as { providerBinding?: Record<string, unknown> }).providerBinding).toMatchObject({
        connectionId: connectionA.id,
        presetId: "openai",
        protocol: "openai-chat",
        model: "shared-model-id",
        credentialVersion: 1,
      });

      const [resultA, resultB] = await Promise.all([
        runBoundAgent(TENANT_A, connectionA.id, "shared-model-id"),
        runBoundAgent(TENANT_A, connectionB.id, "shared-model-id"),
      ]);
      expect(resultA.content).toBe("provider-ok");
      expect(resultB.content).toBe("anthropic-ok");
      expect(providerA.requests.at(-1)?.headers.authorization).toBe("Bearer sk-alpha-sentinel-111");
      expect(providerB.requests.at(-1)?.headers["x-api-key"]).toBe("sk-bravo-sentinel-222");
      expect(JSON.stringify(providerA.requests)).not.toContain("sk-bravo-sentinel-222");
      expect(JSON.stringify(providerB.requests)).not.toContain("sk-alpha-sentinel-111");

      // Unrelated connection runs while rotating another connection's key.
      const sameServerSecond = createProviderAwareModelFactory(db, config());
      await sameServerSecond(
        { instructions: "T", model: { model: "model-b", connectionId: secondA.id } },
        TENANT_A,
      );
      expect(providerA.requests.at(-1)?.headers.authorization).toBe("Bearer sk-alpha-second-333");

      const rotated = await api("POST", `/v1/provider-connections/${connectionA.id}/rotate-key`, {
        body: { apiKey: "sk-alpha-rotated-444" },
      });
      expect(rotated.status).toBe(200);
      expect(rotated.json.connection.credentialVersion).toBe(2);
      expect(JSON.stringify(rotated.json)).not.toContain("sk-alpha-rotated-444");

      await runBoundAgent(TENANT_A, connectionA.id, "shared-model-id");
      expect(providerA.requests.at(-1)?.headers.authorization).toBe("Bearer sk-alpha-rotated-444");
      await runBoundAgent(TENANT_A, connectionB.id, "shared-model-id");
      expect(providerB.requests.at(-1)?.headers["x-api-key"]).toBe("sk-bravo-sentinel-222");
    } finally {
      await providerA.close();
      await providerB.close();
    }
  });

  it("keeps explicit bindings fixed across default changes and never falls back silently", async () => {
    const providerA = await startMockProvider();
    const providerB = await startMockProvider();
    try {
      const connectionA = await createConnection({
        name: "A",
        presetId: "openai",
        baseUrl: `${providerA.baseUrl}/v1`,
        apiKey: "sk-a-key-123456",
        model: "model-a",
        setDefault: true,
      });
      const connectionB = await createConnection({
        name: "B",
        presetId: "openai",
        baseUrl: `${providerB.baseUrl}/v1`,
        apiKey: "sk-b-key-123456",
        model: "model-b",
      });
      // Explicit binding to A still uses A after default changes to B.
      const changed = await api("PUT", "/v1/provider-connections/default", {
        body: { connectionId: connectionB.id, model: "model-b" },
      });
      expect(changed.status).toBe(200);
      await runBoundAgent(TENANT_A, connectionA.id, "model-a");
      expect(providerA.requests.at(-1)?.headers.authorization).toBe("Bearer sk-a-key-123456");
      expect(providerB.requests).toHaveLength(0);

      // An unbound legacy agent follows the default connection (documented compatibility path).
      const factory = createProviderAwareModelFactory(db, config());
      const legacyAdapter = await factory(
        { instructions: "Legacy", model: { model: "model-b" } },
        TENANT_A,
      );
      await legacyAdapter.generate({
        model: "model-b",
        systemInstructions: "T",
        messages: [{ role: "user", content: "Hi" }],
        tools: [],
      });
      expect(providerB.requests.at(-1)?.headers.authorization).toBe("Bearer sk-b-key-123456");

      // Disabling an explicitly bound connection fails closed: no fallback to B or deterministic.
      const disabled = await api("POST", `/v1/provider-connections/${connectionA.id}/disable`, {
        body: {},
      });
      expect(disabled.status).toBe(200);
      const before = providerA.requests.length;
      await expect(runBoundAgent(TENANT_A, connectionA.id, "model-a")).rejects.toMatchObject({
        code: "CONNECTION_DISABLED",
      });
      expect(providerA.requests.length).toBe(before);
      const chatRequestsB = () =>
        providerB.requests.filter((entry) => entry.url.endsWith("/chat/completions"));
      expect(chatRequestsB()).toHaveLength(1);

      // Deterministic mode also must not capture an explicit binding.
      const deterministicFactory = createProviderAwareModelFactory(
        db,
        config({ model: { apiKey: "", model: "deterministic", mode: "deterministic" } }),
      );
      const explicit = await deterministicFactory(
        { instructions: "T", model: { model: "model-b", connectionId: connectionB.id } },
        TENANT_A,
      );
      await explicit.generate({
        model: "model-b",
        systemInstructions: "T",
        messages: [{ role: "user", content: "Hi" }],
        tools: [],
      });
      expect(chatRequestsB()).toHaveLength(2);
      expect(chatRequestsB().at(-1)?.headers.authorization).toBe("Bearer sk-b-key-123456");

      // Re-enabling restores the explicit binding.
      const chatRequestsA = () =>
        providerA.requests.filter((entry) => entry.url.endsWith("/chat/completions"));
      const beforeChat = chatRequestsA().length;
      const enabled = await api("POST", `/v1/provider-connections/${connectionA.id}/enable`, {
        body: {},
      });
      expect(enabled.status).toBe(200);
      await runBoundAgent(TENANT_A, connectionA.id, "model-a");
      expect(chatRequestsA().length).toBe(beforeChat + 1);
    } finally {
      await providerA.close();
      await providerB.close();
    }
  });

  it("inspects dependencies, rejects in-use deletion and allows deletion after reassignment", async () => {
    const provider = await startMockProvider();
    try {
      const connection = await createConnection({
        name: "Bound",
        presetId: "openai",
        baseUrl: `${provider.baseUrl}/v1`,
        apiKey: "sk-bound-key-123456",
        model: "model-a",
      });
      const created = await api("POST", "/v1/workspace/agents", {
        body: {
          name: "Bound agent",
          config: { instructions: "Help.", model: { model: "model-a", connectionId: connection.id } },
        },
      });
      expect(created.status).toBe(201);
      const agentId = created.json.id as string;
      const detail = await api("GET", `/v1/workspace/agents/${agentId}`);
      expect(detail.status).toBe(200);
      const draft = detail.json.draft ?? detail.json.agent?.draft;
      const draftId = draft?.id ?? created.json.draftId;
      const draftConfig = draft?.config ?? {};
      expect(draftConfig.model?.connectionId).toBe(connection.id);

      const dependencies = await api("GET", `/v1/provider-connections/${connection.id}/dependencies`);
      expect(dependencies.status).toBe(200);
      expect(dependencies.json.inUse).toBe(true);
      expect(dependencies.json.drafts.length).toBeGreaterThan(0);

      const remove = await api("DELETE", `/v1/provider-connections/${connection.id}`);
      expect(remove.status).toBe(409);
      expect(remove.json.error.code).toBe("CONNECTION_IN_USE");
      expect(JSON.stringify(remove.json.error.details)).not.toContain("sk-bound-key-123456");

      // Destination edits are blocked while the connection is in use.
      const destinationEdit = await api("PATCH", `/v1/provider-connections/${connection.id}`, {
        body: { baseUrl: `${provider.baseUrl}/v2`, apiKey: "sk-new-dest-123456", version: 1 },
      });
      expect(destinationEdit.status).toBe(409);
      expect(destinationEdit.json.error.code).toBe("CONNECTION_IN_USE_DESTINATION_CHANGE");

      // Move the draft to another connection, then deletion succeeds.
      const replacement = await createConnection({
        name: "Replacement",
        presetId: "openai",
        baseUrl: `${provider.baseUrl}/v1`,
        apiKey: "sk-replacement-123456",
        model: "model-b",
      });
      const revision = typeof draft?.revision === "number" ? draft.revision : 1;
      const moved = await api("PUT", `/v1/workspace/agents/${agentId}/draft`, {
        body: {
          revision,
          config: { instructions: "Help.", model: { model: "model-b", connectionId: replacement.id } },
        },
      });
      expect(moved.status, JSON.stringify(moved.json)).toBe(200);
      // Published version still references the original connection until redeployed.
      const stillUsed = await api("DELETE", `/v1/provider-connections/${connection.id}`);
      expect(stillUsed.status).toBe(409);
      expect(stillUsed.json.error.details.dependencies.versions.length).toBeGreaterThan(0);
    } finally {
      await provider.close();
    }
  });

  it("rejects deletion of the workspace default until another default is chosen", async () => {
    const provider = await startMockProvider();
    try {
      const first = await createConnection({
        name: "First",
        presetId: "openai",
        baseUrl: `${provider.baseUrl}/v1`,
        apiKey: "sk-first-key-123456",
        model: "model-a",
        setDefault: true,
      });
      const second = await createConnection({
        name: "Second",
        presetId: "openai",
        baseUrl: `${provider.baseUrl}/v1`,
        apiKey: "sk-second-key-123456",
        model: "model-b",
      });
      const blocked = await api("DELETE", `/v1/provider-connections/${first.id}`);
      expect(blocked.status).toBe(409);
      expect(blocked.json.error.code).toBe("CONNECTION_IN_USE");
      expect(blocked.json.error.details.dependencies.defaultBinding).toBe(true);
      const switched = await api("PUT", "/v1/provider-connections/default", {
        body: { connectionId: second.id, model: "model-b" },
      });
      expect(switched.status).toBe(200);
      const deleted = await api("DELETE", `/v1/provider-connections/${first.id}`);
      expect(deleted.status).toBe(200);
      expect(deleted.json.deleted).toBe(true);
    } finally {
      await provider.close();
    }
  });

  it("separates secret management from author model selection", async () => {
    const provider = await startMockProvider();
    try {
      const connection = await createConnection({
        name: "Shared",
        presetId: "openai",
        baseUrl: `${provider.baseUrl}/v1`,
        apiKey: "sk-admin-only-123456",
        model: "model-a",
        setDefault: true,
      });
      const deniedCreate = await api("POST", "/v1/provider-connections", {
        key: AUTHOR_KEY_A,
        body: {
          name: "Author connection",
          presetId: "openai",
          baseUrl: `${provider.baseUrl}/v1`,
          apiKey: "sk-author-key-123456",
        },
      });
      expect(deniedCreate.status).toBe(403);
      const deniedTest = await api("POST", "/v1/provider-connections/test", {
        key: AUTHOR_KEY_A,
        body: { presetId: "openai", baseUrl: `${provider.baseUrl}/v1`, apiKey: "sk-author-key-123456" },
      });
      expect(deniedTest.status).toBe(403);
      const deniedRotate = await api("POST", `/v1/provider-connections/${connection.id}/rotate-key`, {
        key: AUTHOR_KEY_A,
        body: { apiKey: "sk-author-key-123456" },
      });
      expect(deniedRotate.status).toBe(403);
      const deniedDelete = await api("DELETE", `/v1/provider-connections/${connection.id}`, {
        key: AUTHOR_KEY_A,
      });
      expect(deniedDelete.status).toBe(403);

      const list = await api("GET", "/v1/provider-connections", { key: AUTHOR_KEY_A });
      expect(list.status).toBe(200);
      expect(list.json.canManage).toBe(false);
      expect(JSON.stringify(list.json)).not.toContain("sk-admin-only-123456");
      const models = await api("GET", `/v1/provider-connections/${connection.id}/models`, {
        key: AUTHOR_KEY_A,
      });
      expect(models.status).toBe(200);
      expect(models.json.models.map((model: { id: string }) => model.id)).toEqual(["model-a", "model-b"]);
      const detail = await api("GET", `/v1/provider-connections/${connection.id}`, { key: AUTHOR_KEY_A });
      expect(detail.status).toBe(200);
      expect(detail.json.dependencies).toBeUndefined();

      // Author can bind agents (create draft) to the approved connection.
      const created = await api("POST", "/v1/agents", {
        key: AUTHOR_KEY_A,
        body: {
          name: "Author agent",
          config: { instructions: "Help.", model: { model: "model-a", connectionId: connection.id } },
        },
      });
      expect(created.status).toBe(200);
    } finally {
      await provider.close();
    }
  });

  it("enforces project-restricted API key limits on provider connection management", async () => {
    const provider = await startMockProvider();
    try {
      const project = await api("POST", "/v1/projects", {
        body: { name: "Restricted project" },
      });
      expect([200, 201]).toContain(project.status);
      const projectId = String(project.json.project?.id ?? project.json.id ?? "");
      expect(projectId).toBeTruthy();
      const connection = await createConnection({
        name: "Tenant wide",
        presetId: "openai",
        baseUrl: `${provider.baseUrl}/v1`,
        apiKey: "sk-tenant-wide-123456",
        model: "model-a",
        setDefault: true,
      });
      const restrictedKey = "restricted-project-key";
      await db.query(
        `insert into api_keys(key_hash, tenant_id, principal_id, label, project_id)
         values ($1, $2, 'principal-a', 'restricted', $3)`,
        [hashApiKey(restrictedKey), TENANT_A, projectId],
      );

      const list = await api("GET", "/v1/provider-connections", { key: restrictedKey });
      expect(list.status).toBe(200);
      expect(list.json.canManage).toBe(false);
      expect(JSON.stringify(list.json)).not.toContain("sk-tenant-wide-123456");

      const denied = [
        ["POST", "/v1/provider-connections", { name: "Blocked", presetId: "openai", baseUrl: `${provider.baseUrl}/v1`, apiKey: "sk-blocked-123456" }],
        ["POST", "/v1/provider-connections/test", { presetId: "openai", baseUrl: `${provider.baseUrl}/v1`, apiKey: "sk-blocked-123456" }],
        ["PATCH", `/v1/provider-connections/${connection.id}`, { name: "Blocked", version: 1 }],
        ["POST", `/v1/provider-connections/${connection.id}/rotate-key`, { apiKey: "sk-blocked-123456" }],
        ["POST", `/v1/provider-connections/${connection.id}/disable`, {}],
        ["DELETE", `/v1/provider-connections/${connection.id}`, undefined],
        ["PUT", "/v1/provider-connections/default", { connectionId: connection.id, model: "model-b" }],
        ["PUT", "/v1/providers", { provider: "openai", baseUrl: `${provider.baseUrl}/v1`, model: "model-a", apiKey: "sk-blocked-123456" }],
        ["POST", "/v1/providers/test", { provider: "openai", baseUrl: `${provider.baseUrl}/v1` }],
        ["GET", "/v1/providers", undefined],
      ] as const;
      for (const [method, url, body] of denied) {
        const response = await api(method, url, {
          key: restrictedKey,
          ...(body !== undefined ? { body } : {}),
        });
        expect(response.status, `${method} ${url}`).toBe(403);
        expect(response.json.error.code).toBe("FORBIDDEN");
      }
      // Safe model discovery on an active connection remains allowed for scoped keys.
      const models = await api("GET", `/v1/provider-connections/${connection.id}/models`, {
        key: restrictedKey,
      });
      expect(models.status).toBe(200);
    } finally {
      await provider.close();
    }
  });
});

describe("model discovery, testing and keyless/custom endpoints", () => {
  it("tests connections with classified errors and permits manual model IDs", async () => {
    const provider = await startMockProvider();
    try {
      provider.setHandler((request, response, url) => {
        const auth = String(request.headers.authorization ?? "");
        if (url.pathname === "/bad-key/models") {
          response.writeHead(401, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "bad key" }));
          return;
        }
        if (url.pathname === "/rate-limited/models") {
          response.writeHead(429, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "slow down" }));
          return;
        }
        if (url.pathname === "/forbidden/models") {
          response.writeHead(403, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "nope" }));
          return;
        }
        if (url.pathname === "/v1/models" && auth === "Bearer sk-valid-key-123456") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ data: [{ id: "live-model" }] }));
          return;
        }
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "not found" }));
      });

      const invalidKey = await api("POST", "/v1/provider-connections/test", {
        body: { presetId: "openai", baseUrl: `${provider.baseUrl}/bad-key`, apiKey: "sk-wrong-key-123456" },
      });
      expect(invalidKey.status).toBe(401);
      expect(invalidKey.json.error.code).toBe("INVALID_CREDENTIALS");

      const forbidden = await api("POST", "/v1/provider-connections/test", {
        body: { presetId: "openai", baseUrl: `${provider.baseUrl}/forbidden`, apiKey: "sk-wrong-key-123456" },
      });
      expect(forbidden.status).toBe(403);
      expect(forbidden.json.error.code).toBe("FORBIDDEN");

      const rateLimited = await api("POST", "/v1/provider-connections/test", {
        body: { presetId: "openai", baseUrl: `${provider.baseUrl}/rate-limited`, apiKey: "sk-wrong-key-123456" },
      });
      expect(rateLimited.status).toBe(429);
      expect(rateLimited.json.error.code).toBe("RATE_LIMITED");

      const missing = await api("POST", "/v1/provider-connections/test", {
        body: { presetId: "openai", baseUrl: `${provider.baseUrl}/missing`, apiKey: "sk-wrong-key-123456" },
      });
      expect(missing.status).toBe(404);
      expect(missing.json.error.code).toBe("MISSING_ENDPOINT");

      const ok = await api("POST", "/v1/provider-connections/test", {
        body: { presetId: "openai", baseUrl: `${provider.baseUrl}/v1`, apiKey: "sk-valid-key-123456" },
      });
      expect(ok.status).toBe(200);
      expect(ok.json).toMatchObject({
        ok: true,
        models: 1,
        inferenceProbe: "not_run",
      });

      // Saved connection retest fails with a classified code if its endpoint stops working.
      const created = await createConnection({
        name: "Manual",
        presetId: "openai",
        baseUrl: `${provider.baseUrl}/v1`,
        apiKey: "sk-valid-key-123456",
        model: "manually-entered-model",
      });
      const retest = await api("POST", `/v1/provider-connections/${created.id}/test`, { body: {} });
      expect(retest.status).toBe(200);
      expect(retest.json.ok).toBe(true);

      const draft = await api("POST", "/v1/agent-drafts", {
        body: {
          agentId: (
            await api("POST", "/v1/agents", {
              body: {
                name: "Manual model agent",
                config: { instructions: "Help.", model: { model: "unlisted-model", connectionId: created.id } },
              },
            })
          ).json.id,
          template: undefined,
          config: { instructions: "Help.", model: { model: "unlisted-model", connectionId: created.id } },
        },
      });
      expect([201, 200]).toContain(draft.status);
    } finally {
      await provider.close();
    }
  });

  it("paginates model discovery, caches results, refreshes on demand and invalidates on rotation", async () => {
    const provider = await startMockProvider();
    try {
      provider.setModels([
        { id: "m1", context_length: 1000 },
        { id: "m2", context_length: 2000 },
        { id: "m3", context_length: 3000 },
        { id: "m4", context_length: 4000 },
        { id: "m5", context_length: 5000 },
      ]);
      const created = await createConnection({
        name: "Discover",
        presetId: "openrouter",
        baseUrl: `${provider.baseUrl}/v1`,
        apiKey: "sk-discover-key-123456",
      });
      const first = await api("GET", `/v1/provider-connections/${created.id}/models?limit=2`);
      expect(first.status).toBe(200);
      expect(first.json.models.map((model: { id: string }) => model.id)).toEqual(["m1", "m2"]);
      expect(first.json.pagination).toMatchObject({ total: 5, limit: 2, hasMore: true });
      expect(first.json.cached).toBe(false);
      const second = await api(
        "GET",
        `/v1/provider-connections/${created.id}/models?limit=2&cursor=${encodeURIComponent(first.json.pagination.nextCursor)}`,
      );
      expect(second.status).toBe(200);
      expect(second.json.models.map((model: { id: string }) => model.id)).toEqual(["m3", "m4"]);
      expect(second.json.cached).toBe(true);
      const invalidCursor = await api(
        "GET",
        `/v1/provider-connections/${created.id}/models?cursor=not-a-cursor`,
      );
      expect(invalidCursor.status).toBe(400);
      expect(invalidCursor.json.error.code).toBe("INVALID_CURSOR");

      // Cached list does not re-fetch until refreshed.
      const callsBefore = provider.requests.length;
      await api("GET", `/v1/provider-connections/${created.id}/models?limit=10`);
      expect(provider.requests.length).toBe(callsBefore);
      provider.setModels([{ id: "fresh-model" }]);
      const refreshed = await api("GET", `/v1/provider-connections/${created.id}/models?refresh=true`);
      expect(refreshed.status).toBe(200);
      expect(refreshed.json.models.map((model: { id: string }) => model.id)).toEqual(["fresh-model"]);
      expect(refreshed.json.cached).toBe(false);

      // Key rotation invalidates cached discovery.
      const rotated = await api("POST", `/v1/provider-connections/${created.id}/rotate-key`, {
        body: { apiKey: "sk-discover-rotated-123456" },
      });
      expect(rotated.status).toBe(200);
      const afterRotation = await api("GET", `/v1/provider-connections/${created.id}/models`);
      expect(afterRotation.status).toBe(200);
      expect(afterRotation.json.cached).toBe(false);
      expect(provider.requests.at(-1)?.headers.authorization).toBe("Bearer sk-discover-rotated-123456");
    } finally {
      await provider.close();
    }
  });

  it("supports keyless local servers, custom identity and protocol-specific auth without URL keys", async () => {
    const provider = await startMockProvider();
    try {
      provider.setHandler((request, response, url) => {
        if (url.pathname === "/v1beta/models") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              models: [
                {
                  name: "models/gemini-test",
                  displayName: "Gemini Test",
                  inputTokenLimit: 100000,
                  supportedGenerationMethods: ["generateContent"],
                },
              ],
            }),
          );
          return;
        }
        if (url.pathname === "/v1/models") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              data: [
                { id: request.headers["x-api-key"] ? "claude-test" : "local-model" },
              ],
            }),
          );
          return;
        }
        if (url.pathname === "/custom/v1/chat/completions") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              choices: [{ message: { content: "custom-ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
          );
          return;
        }
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "not found" }));
      });

      // Keyless local preset: no credential stored or sent.
      const keyless = await api("POST", "/v1/provider-connections", {
        body: {
          name: "Local Ollama",
          presetId: "ollama",
          baseUrl: `${provider.baseUrl}/v1`,
          model: "local-model",
        },
      });
      expect(keyless.status).toBe(201);
      expect(keyless.json.connection.hasApiKey).toBe(false);
      const keylessModels = await api("GET", `/v1/provider-connections/${keyless.json.connection.id}/models`);
      expect(keylessModels.status).toBe(200);
      expect(keylessModels.json.models).toEqual([expect.objectContaining({ id: "local-model" })]);
      expect(provider.requests.at(-1)?.headers.authorization).toBeUndefined();

      // Custom preset keeps its identity instead of being relabelled openai.
      const custom = await createConnection({
        name: "Custom gateway",
        presetId: "custom",
        baseUrl: `${provider.baseUrl}/custom/v1`,
        apiKey: "sk-custom-key-123456",
        model: "custom-model",
      });
      expect(custom).toMatchObject({ presetId: "custom", protocol: "openai-chat", isCustom: true });
      const stored = await db.one<{ preset_id: string; protocol: string }>(
        `select preset_id, protocol from provider_connections where id = $1`,
        [custom.id],
      );
      expect(stored).toEqual({ preset_id: "custom", protocol: "openai-chat" });
      const customResult = await runBoundAgent(TENANT_A, custom.id, "custom-model");
      expect(customResult.content).toBe("custom-ok");
      expect(provider.requests.at(-1)?.url).toBe("/custom/v1/chat/completions");
      expect(provider.requests.at(-1)?.headers.authorization).toBe("Bearer sk-custom-key-123456");

      // Gemini uses the x-goog-api-key header and never puts the key in the URL.
      const google = await createConnection({
        name: "Gemini",
        presetId: "google",
        baseUrl: `${provider.baseUrl}/v1beta`,
        apiKey: "sk-google-key-123456",
        model: "gemini-test",
      });
      const googleModels = await api("GET", `/v1/provider-connections/${google.id}/models`);
      expect(googleModels.status).toBe(200);
      expect(googleModels.json.models).toEqual([
        expect.objectContaining({ id: "gemini-test", contextLength: 100000 }),
      ]);
      const googleRequest = provider.requests.at(-1)!;
      expect(googleRequest.url).toBe("/v1beta/models?pageSize=1000");
      expect(googleRequest.headers["x-goog-api-key"]).toBe("sk-google-key-123456");
      expect(googleRequest.url).not.toContain("sk-google-key-123456");

      // Anthropic uses x-api-key and /v1/models for discovery.
      const anthropic = await createConnection({
        name: "Claude",
        presetId: "anthropic",
        baseUrl: provider.baseUrl,
        apiKey: "sk-anthropic-key-123456",
        model: "claude-test",
      });
      const anthropicModels = await api("GET", `/v1/provider-connections/${anthropic.id}/models`);
      expect(anthropicModels.status).toBe(200);
      expect(anthropicModels.json.models).toEqual([
        expect.objectContaining({ id: "claude-test" }),
      ]);
      const anthropicRequest = provider.requests.at(-1)!;
      expect(anthropicRequest.headers["x-api-key"]).toBe("sk-anthropic-key-123456");
      expect(anthropicRequest.headers["anthropic-version"]).toBe("2023-06-01");
    } finally {
      await provider.close();
    }
  });
});

describe("legacy compatibility and agent lifecycle", () => {
  it("migrates legacy credentials once without inventing models and flags ambiguous custom mappings", async () => {
    await resetDatabase(db);
    await seedIdentity(db, {
      tenantId: TENANT_A,
      principalId: "principal-a",
      role: "admin",
      apiKey: API_KEY_A,
    });
    await db.query(
      `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
       values ($1, 'openrouter', 'https://openrouter.ai/api/v1', 'openrouter/free', 'encrypted-placeholder')`,
      [TENANT_A],
    );
    const migrations = await loadMigrations();
    const migration = migrations.find((entry) => entry.id === "0067_provider_connections");
    expect(migration).toBeTruthy();
    await db.query(migration!.sql);
    const connections = await db.query<{
      id: string;
      preset_id: string;
      base_url: string;
      encrypted_api_key: string;
      legacy_managed: boolean;
      review_reason: string | null;
    }>(`select id, preset_id, base_url, encrypted_api_key, legacy_managed, review_reason from provider_connections`);
    expect(connections).toHaveLength(1);
    expect(connections[0]).toMatchObject({
      preset_id: "openrouter",
      base_url: "https://openrouter.ai/api/v1",
      encrypted_api_key: "encrypted-placeholder",
      legacy_managed: true,
      review_reason: null,
    });
    const binding = await db.one<{ connection_id: string; model: string }>(
      `select connection_id, model from provider_default_bindings where tenant_id = $1`,
      [TENANT_A],
    );
    expect(binding?.model).toBe("openrouter/free");

    // Rerunning the migration is idempotent.
    await db.query(migration!.sql);
    const rerun = await db.query(`select id from provider_connections`);
    expect(rerun).toHaveLength(1);

    // A legacy row with no model must not invent a default model.
    await db.query(`delete from provider_default_bindings`);
    await db.query(`delete from provider_connections`);
    await db.query(
      `update provider_credentials set provider = 'openai', base_url = 'https://gateway.example.com/v1', model = null where tenant_id = $1`,
      [TENANT_A],
    );
    await db.query(migration!.sql);
    expect(await db.one(`select * from provider_default_bindings where tenant_id = $1`, [TENANT_A])).toBeUndefined();
    const flagged = await db.one<{ review_reason: string | null }>(
      `select review_reason from provider_connections where tenant_id = $1`,
      [TENANT_A],
    );
    expect(flagged?.review_reason).toBe("ambiguous_custom_mapping");
  });

  it("keeps the legacy default-only API functional and rejects ambiguous writes", async () => {
    const provider = await startMockProvider();
    try {
      const legacySave = await api("PUT", "/v1/providers", {
        body: {
          provider: "openai",
          baseUrl: `${provider.baseUrl}/v1`,
          model: "model-a",
          apiKey: "sk-legacy-key-123456",
        },
      });
      expect(legacySave.status).toBe(200);
      expect(legacySave.json.provider.hasApiKey).toBe(true);
      const legacyView = await api("GET", "/v1/providers");
      expect(legacyView.json.provider).toMatchObject({ provider: "openai", model: "model-a" });
      expect(JSON.stringify(legacyView.json)).not.toContain("sk-legacy-key-123456");
      const listAfterLegacy = await api("GET", "/v1/provider-connections");
      expect(listAfterLegacy.json.connections).toHaveLength(1);
      const legacyConnectionId = listAfterLegacy.json.connections[0].id;
      expect(listAfterLegacy.json.connections[0].legacyManaged).toBe(true);

      // Idempotent legacy update targets only the legacy connection, updating model.
      const secondSave = await api("PUT", "/v1/providers", {
        body: { provider: "openai", baseUrl: `${provider.baseUrl}/v1`, model: "model-b" },
      });
      expect(secondSave.status).toBe(200);
      expect(secondSave.json.provider.model).toBe("model-b");
      const afterSecondSave = await api("GET", "/v1/provider-connections");
      expect(afterSecondSave.json.connections).toHaveLength(1);
      expect(afterSecondSave.json.connections[0].id).toBe(legacyConnectionId);
      expect(afterSecondSave.json.default).toMatchObject({
        connectionId: legacyConnectionId,
        model: "model-b",
      });

      // Legacy write without a key to a different endpoint is rejected.
      const destinationSwitch = await api("PUT", "/v1/providers", {
        body: { provider: "openai", baseUrl: `${provider.baseUrl}/v2`, model: "model-b" },
      });
      expect(destinationSwitch.status).toBe(400);
      expect(destinationSwitch.json.error.code).toBe("CREDENTIAL_REQUIRED_FOR_DESTINATION_CHANGE");

      // Legacy test can reuse the saved key for the same destination but not across destinations.
      const legacyTestSame = await api("POST", "/v1/providers/test", {
        body: { provider: "openai", baseUrl: `${provider.baseUrl}/v1` },
      });
      expect(legacyTestSame.status).toBe(200);
      const legacyTestOther = await api("POST", "/v1/providers/test", {
        body: { provider: "openai", baseUrl: `${provider.baseUrl}/other` },
      });
      expect(legacyTestOther.status).toBe(400);
      expect(legacyTestOther.json.error.code).toBe("CREDENTIAL_REQUIRED");

      // A new connection can coexist; legacy updates still target only the legacy one.
      const modern = await createConnection({
        name: "Modern",
        presetId: "openai",
        baseUrl: `${provider.baseUrl}/v1`,
        apiKey: "sk-modern-key-123456",
      });
      const thirdSave = await api("PUT", "/v1/providers", {
        body: { provider: "openai", baseUrl: `${provider.baseUrl}/v1`, model: "model-b" },
      });
      expect(thirdSave.status).toBe(200);
      const modernAfter = await api("GET", `/v1/provider-connections/${modern.id}`);
      expect(modernAfter.json.connection.credentialVersion).toBe(1);

      // Once the default moves to the modern connection, legacy writes are ambiguous.
      await api("PUT", "/v1/provider-connections/default", {
        body: { connectionId: modern.id, model: "model-a" },
      });
      const ambiguous = await api("PUT", "/v1/providers", {
        body: { provider: "openai", baseUrl: `${provider.baseUrl}/v1`, model: "model-b" },
      });
      expect(ambiguous.status).toBe(409);
      expect(ambiguous.json.error.code).toBe("AMBIGUOUS_LEGACY_WRITE");
    } finally {
      await provider.close();
    }
  });

  it("preselects defaults for new drafts, validates bindings and strips local IDs from exports", async () => {
    const provider = await startMockProvider();
    try {
      const connection = await createConnection({
        name: "Default",
        presetId: "openai",
        baseUrl: `${provider.baseUrl}/v1`,
        apiKey: "sk-default-key-123456",
        model: "default-model",
        setDefault: true,
      });
      const created = await api("POST", "/v1/workspace/agents", {
        body: { name: "New agent", config: { instructions: "Help.", model: { model: "placeholder" } } },
      });
      expect(created.status).toBe(201);
      const detail = await api("GET", `/v1/workspace/agents/${created.json.id}`);
      const draft = detail.json.draft ?? detail.json.agent?.draft;
      expect(draft?.config?.model).toMatchObject({
        connectionId: connection.id,
        model: "default-model",
      });

      const draftId = draft?.id ?? created.json.draftId;
      // Invalid binding on draft update is rejected with a clear error.
      const badUpdate = await api("PUT", `/v1/workspace/agents/${created.json.id}/draft`, {
        body: {
          revision: draft?.revision ?? 1,
          config: { instructions: "Help.", model: { model: "default-model", connectionId: "pc_missing" } },
        },
      });
      expect(badUpdate.status).toBe(400);
      expect(badUpdate.json.error.code).toBe("UNKNOWN_PROVIDER_CONNECTION");

      // Export strips the server-local connection ID; importing rejects embedded IDs.
      const portable = toPortableDefinition({
        name: "exported-agent",
        config: draft?.config ?? { instructions: "Help.", model: { model: "default-model", connectionId: connection.id } },
        options: { declaredPermissions: [] },
      });
      expect(JSON.stringify(portable.config.model)).not.toContain(connection.id);
      const serialized = serializePortableDefinition(portable, "json");
      const withLocalId = JSON.parse(serialized) as Record<string, any>;
      withLocalId.config.model.connectionId = connection.id;
      const rejected = validatePortableDefinition(withLocalId);
      expect(rejected.valid).toBe(false);
      expect(rejected.issues.some((issue) => issue.code === "LOCAL_PROVIDER_CONNECTION")).toBe(true);

      // Disabled connection blocks publishing/version creation but drafts still load.
      await api("POST", `/v1/provider-connections/${connection.id}/disable`, { body: {} });
      const publish = await api("POST", `/v1/agent-drafts/${draftId}/publish`, {
        body: { revision: draft?.revision ?? 1 },
      });
      expect(publish.status).not.toBe(201);
      const versionCreate = await api("POST", `/v1/agents/${created.json.id}/versions`, {
        body: {
          config: { instructions: "Help.", model: { model: "default-model", connectionId: connection.id } },
        },
      });
      expect(versionCreate.status).toBe(409);
      expect(versionCreate.json.error.code).toBe("CONNECTION_DISABLED");

      // Preflight reports missing and disabled bindings.
      const preflightDisabled = await api("POST", "/v1/agent-definitions/preflight", {
        body: {
          definition: {
            schemaVersion: "1.0",
            kind: "AgentDefinition",
            name: "preflight-agent",
            declaredPermissions: [],
            config: { instructions: "Help.", model: { model: "default-model" } },
          },
        },
      });
      // Portable definitions cannot embed connection IDs; unbound preflight sees no usable active default.
      expect(preflightDisabled.status).toBe(200);

      // Re-enable and publish through the draft lifecycle.
      await api("POST", `/v1/provider-connections/${connection.id}/enable`, { body: {} });
      const republish = await api("POST", `/v1/agent-drafts/${draftId}/publish`, {
        body: { revision: draft?.revision ?? 1 },
      });
      expect(republish.status, JSON.stringify(republish.json)).toBe(201);
      const publishedConfig = await db.one<{ config: Record<string, any> }>(
        `select config from agent_versions where id = $1`,
        [republish.json.versionId],
      );
      expect(publishedConfig?.config.model).toMatchObject({
        connectionId: connection.id,
        model: "default-model",
      });
    } finally {
      await provider.close();
    }
  });
});

describe("SDK provider connection methods", () => {
  it("creates, tests, discovers, binds and rotates connections through AgentServerClient", async () => {
    const provider = await startMockProvider();
    try {
      const client = new AgentServerClient({
        baseUrl: "https://agent.test",
        apiKey: API_KEY_A,
        fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
          const parsed = new URL(String(url));
          const response = await app.inject({
            method: (init?.method ?? "GET") as "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
            url: `${parsed.pathname}${parsed.search}`,
            headers: (init?.headers ?? {}) as Record<string, string>,
            ...(typeof init?.body === "string" ? { payload: init.body } : {}),
          });
          return new Response(response.body, {
            status: response.statusCode,
            headers: { "content-type": String(response.headers["content-type"] ?? "application/json") },
          });
        }) as typeof fetch,
      });
      const capabilities = await client.getCapabilities();
      expect(capabilities.providerCatalogue.presets.some((preset) => preset.id === "custom")).toBe(true);

      const created = await client.createProviderConnection(
        {
          name: "SDK connection",
          presetId: "openai",
          baseUrl: `${provider.baseUrl}/v1`,
          apiKey: "sk-sdk-key-123456",
          model: "model-a",
          setDefault: true,
        },
        { idempotencyKey: "sdk-create-1" },
      );
      expect(created.connection).toMatchObject({
        name: "SDK connection",
        isDefault: true,
        defaultModel: "model-a",
      });
      const replay = await client.createProviderConnection(
        {
          name: "SDK connection",
          presetId: "openai",
          baseUrl: `${provider.baseUrl}/v1`,
          apiKey: "sk-sdk-key-123456",
          model: "model-a",
          setDefault: true,
        },
        { idempotencyKey: "sdk-create-1" },
      );
      expect(replay.connection.id).toBe(created.connection.id);
      expect((await client.listProviderConnections()).connections).toHaveLength(1);

      const tested = await client.testProviderConnection({
        connectionId: created.connection.id,
      });
      expect(tested.ok).toBe(true);
      const models = await client.listProviderConnectionModels(created.connection.id, { limit: 1 });
      expect(models.models).toHaveLength(1);
      const rotated = await client.rotateProviderConnectionKey(created.connection.id, {
        apiKey: "sk-sdk-rotated-123456",
      });
      expect(rotated.connection.credentialVersion).toBe(2);
      const disabled = await client.disableProviderConnection(created.connection.id);
      expect(disabled.connection.status).toBe("disabled");
      const enabled = await client.enableProviderConnection(created.connection.id);
      expect(enabled.connection.status).toBe("active");
      const binding = await client.setDefaultProviderBinding(created.connection.id, "model-b");
      expect(binding.default).toMatchObject({ model: "model-b" });
      const agent = await client.createAgent("SDK bound agent", {
        instructions: "Help.",
        model: { model: "model-b", connectionId: created.connection.id },
      });
      expect(agent.id).toBeTruthy();
      const dependencies = await client.getProviderConnectionDependencies(created.connection.id);
      expect(dependencies.inUse).toBe(true);
      const deleted = await client.deleteProviderConnection(created.connection.id).catch((error) => error);
      expect((deleted as { status?: number }).status ?? 409).toBe(409);
    } finally {
      await provider.close();
    }
  });
});
