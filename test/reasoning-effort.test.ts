import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";
import { cataloguePreset, resolveRuntimePreset } from "../packages/core/src/provider-catalog.js";
import {
  fetchManagedInferenceModels,
  fetchProviderModelsForPreset,
} from "../packages/core/src/provider-connections.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for reasoning effort tests");

const ADMIN_KEY = "reasoning-admin";
let db: Database;
let app: FastifyInstance;
let provider: { baseUrl: string; close: () => Promise<void> };
const seenConfigs: AgentVersionConfig[] = [];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: ADMIN_KEY,
  tenantId: "tenant-reasoning",
  principalId: "principal-reasoning",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "reasoning-test-worker",
  rateLimitPerMinute: 100_000,
  registrationMode: "invite",
  secretsKey: "reasoning-test-secrets-key-32-characters",
  providers: { allowLocalEndpoints: true, modelDiscoveryCacheTtlMs: 60_000 },
};

async function request(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  payload?: unknown,
) {
  const response = await app.inject({
    method,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function startMockProvider(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.method === "GET" && (req.url === "/v1/models" || req.url === "/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "reasoner",
              name: "Reasoner",
              supported_parameters: ["tools"],
              reasoning: {
                mandatory: false,
                supported_efforts: ["xhigh", "high", "low", "none"],
              },
            },
            {
              id: "plain",
              name: "Plain",
              supported_parameters: ["tools"],
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function createConnection(): Promise<string> {
  const created = await request("POST", "/v1/provider-connections", {
    name: "OpenRouter Reasoning",
    presetId: "openrouter",
    baseUrl: `${provider.baseUrl}/v1`,
    apiKey: "sk-reasoning-test-key-123456",
    model: "reasoner",
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.connection.id as string;
}

async function createAgentAndDraft(connectionId: string) {
  const agentConfig: AgentVersionConfig = {
    instructions: "Answer concisely.",
    model: { model: "reasoner", connectionId },
  };
  const created = await request("POST", "/v1/agents", {
    name: "Reasoning Agent",
    config: agentConfig,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const agentId = created.body.id as string;
  const deployed = await request("POST", `/v1/agents/${agentId}/deploy`, {});
  expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
  const draft = await request("POST", "/v1/agent-drafts", {
    agentId,
    config: { ...agentConfig, instructions: "Draft instructions." },
  });
  expect(draft.status, JSON.stringify(draft.body)).toBe(201);
  return {
    agentId,
    deploymentId: deployed.body.id as string,
    draftId: draft.body.draft.id as string,
  };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  provider = await startMockProvider();
});

beforeEach(async () => {
  if (app) await app.close();
  seenConfigs.length = 0;
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-reasoning",
    tenantName: "Reasoning",
    principalId: "principal-reasoning",
    role: "admin",
    grants: ["*"],
    apiKey: ADMIN_KEY,
  });
  const scripted = createScriptedModelAdapter(
    Array.from({ length: 20 }, (_, index) => ({ content: `reply ${index}` })),
  );
  app = buildApp({
    db,
    config,
    modelFactory: (agentConfig) => {
      seenConfigs.push(structuredClone(agentConfig));
      return scripted;
    },
  });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
  if (provider) await provider.close();
  if (db) await db.pool.end();
});

describe("provider discovery reasoning effort metadata", () => {
  it("maps only advertised provider metadata and omits it elsewhere", async () => {
    const jsonFetch = (payload: unknown): typeof fetch =>
      (async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;

    const openrouter = await fetchProviderModelsForPreset({
      preset: resolveRuntimePreset("openrouter")!,
      catalogue: cataloguePreset("openrouter")!,
      baseUrl: "https://openrouter.example/api/v1",
      apiKey: "k",
      settings: {},
      policy: { allowLocalEndpoints: true },
      fetchImpl: jsonFetch({
        data: [
          {
            id: "reasoner",
            supported_parameters: ["tools"],
            reasoning: {
              mandatory: false,
              supported_efforts: ["xhigh", "high", "low", "none"],
            },
          },
          {
            id: "mandatory",
            supported_parameters: ["tools"],
            reasoning: { mandatory: true, supported_efforts: ["high", "none"] },
          },
          {
            id: "plain",
            supported_parameters: ["tools"],
            reasoning: { mandatory: false },
          },
          { id: "no-metadata", supported_parameters: ["tools"] },
        ],
      }),
    });
    expect(openrouter.models.find((model) => model.id === "reasoner")?.reasoningEfforts).toEqual([
      "xhigh",
      "high",
      "low",
      "none",
    ]);
    expect(openrouter.models.find((model) => model.id === "mandatory")?.reasoningEfforts).toEqual([
      "high",
    ]);
    expect(openrouter.models.find((model) => model.id === "plain")).not.toHaveProperty(
      "reasoningEfforts",
    );
    expect(openrouter.models.find((model) => model.id === "no-metadata")).not.toHaveProperty(
      "reasoningEfforts",
    );

    const deepseek = await fetchProviderModelsForPreset({
      preset: resolveRuntimePreset("deepseek")!,
      catalogue: cataloguePreset("deepseek")!,
      baseUrl: "https://deepseek.example",
      apiKey: "k",
      settings: {},
      policy: { allowLocalEndpoints: true },
      fetchImpl: jsonFetch({
        data: [
          {
            id: "deepseek-flash",
            effort: { supported_levels: ["low", "high", "max"] },
          },
          { id: "deepseek-plain" },
        ],
      }),
    });
    expect(deepseek.models[0]?.reasoningEfforts).toEqual(["low", "high", "max"]);
    expect(deepseek.models[1]).not.toHaveProperty("reasoningEfforts");

    const anthropic = await fetchProviderModelsForPreset({
      preset: resolveRuntimePreset("anthropic")!,
      catalogue: cataloguePreset("anthropic")!,
      baseUrl: "https://anthropic.example",
      apiKey: "k",
      settings: {},
      policy: { allowLocalEndpoints: true },
      fetchImpl: jsonFetch({
        data: [
          {
            id: "claude-reasoner",
            capabilities: {
              effort: {
                supported: true,
                low: { supported: true },
                medium: { supported: true },
                high: { supported: true },
                xhigh: null,
                max: { supported: false },
              },
              thinking: {
                supported: true,
                types: {
                  adaptive: { supported: true },
                  between_tools: { supported: true },
                  disabled: { supported: true },
                  enabled: { supported: true },
                },
              },
            },
          },
          { id: "claude-plain" },
        ],
      }),
    });
    expect(anthropic.models[0]?.reasoningEfforts).toEqual(["low", "medium", "high"]);
    expect(anthropic.models[1]).not.toHaveProperty("reasoningEfforts");

    const google = await fetchProviderModelsForPreset({
      preset: resolveRuntimePreset("google")!,
      catalogue: cataloguePreset("google")!,
      baseUrl: "https://google.example/v1beta",
      apiKey: "k",
      settings: {},
      policy: { allowLocalEndpoints: true },
      fetchImpl: jsonFetch({
        models: [
          {
            name: "models/gemini-test",
            supportedGenerationMethods: ["generateContent"],
            thinking: true,
          },
        ],
      }),
    });
    expect(google.models[0]).not.toHaveProperty("reasoningEfforts");

    const openai = await fetchProviderModelsForPreset({
      preset: resolveRuntimePreset("openai")!,
      catalogue: cataloguePreset("openai")!,
      baseUrl: "https://openai.example/v1",
      apiKey: "k",
      settings: {},
      policy: { allowLocalEndpoints: true },
      fetchImpl: jsonFetch({ data: [{ id: "gpt-test" }] }),
    });
    expect(openai.models[0]).not.toHaveProperty("reasoningEfforts");
  });

  it("preserves managed inference reasoningEfforts from the Cloud catalogue", async () => {
    const result = await fetchManagedInferenceModels({
      baseUrl: "http://127.0.0.1:4160/v1/inference",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            models: [
              { id: "managed-reasoner", free: true, reasoningEfforts: ["low", "high"] },
              { id: "managed-plain", free: true },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as typeof fetch,
    });
    expect(result.models.find((model) => model.id === "managed-reasoner")?.reasoningEfforts).toEqual([
      "low",
      "high",
    ]);
    expect(result.models.find((model) => model.id === "managed-plain")).not.toHaveProperty(
      "reasoningEfforts",
    );
  });
});

describe("chat and draft reasoning effort selection", () => {
  it("persists, reads, patches, clears and resolves selected effort into runtime config", async () => {
    const connectionId = await createConnection();
    const { agentId, deploymentId } = await createAgentAndDraft(connectionId);

    const modelsPage = await request("GET", `/v1/provider-connections/${connectionId}/models`);
    expect(modelsPage.status).toBe(200);
    expect(modelsPage.body.models.find((model: any) => model.id === "reasoner")?.reasoningEfforts).toEqual([
      "xhigh",
      "high",
      "low",
      "none",
    ]);
    expect(modelsPage.body.models.find((model: any) => model.id === "plain")).not.toHaveProperty(
      "reasoningEfforts",
    );

    const created = await request("POST", "/v1/sessions", {
      deploymentId,
      model: { connectionId, model: "reasoner", reasoningEffort: "high" },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.model).toBe("reasoner");
    expect(created.body.reasoningEffort).toBe("high");
    const sessionId = created.body.sessionId as string;

    const sent = await request("POST", `/v1/sessions/${sessionId}/messages`, { content: "hello" });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.reasoningEffort).toBe("high");
    expect(seenConfigs.at(-1)!.model).toMatchObject({
      connectionId,
      model: "reasoner",
      reasoningEffort: "high",
    });

    const patched = await request("PATCH", `/v1/sessions/${sessionId}`, {
      model: { connectionId, model: "reasoner", reasoningEffort: "low" },
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.session.reasoningEffort).toBe("low");

    const detail = await request("GET", `/v1/sessions/${sessionId}`);
    expect(detail.body.session.reasoningEffort).toBe("low");

    const cleared = await request("PATCH", `/v1/sessions/${sessionId}`, {
      model: { connectionId, model: "reasoner" },
    });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.session.reasoningEffort).toBeNull();
    expect((await request("GET", `/v1/sessions/${sessionId}`)).body.session.reasoningEffort).toBeNull();

    const sentAuto = await request("POST", `/v1/sessions/${sessionId}/messages`, { content: "auto" });
    expect(sentAuto.status, JSON.stringify(sentAuto.body)).toBe(200);
    expect(sentAuto.body.reasoningEffort).toBeNull();
    expect(seenConfigs.at(-1)!.model.reasoningEffort).toBeUndefined();

    const unsupported = await request("PATCH", `/v1/sessions/${sessionId}`, {
      model: { connectionId, model: "reasoner", reasoningEffort: "medium" },
    });
    expect(unsupported.status).toBe(400);
    expect(unsupported.body.error.code).toBe("INVALID_REASONING_EFFORT");

    const noEffortModel = await request("PATCH", `/v1/sessions/${sessionId}`, {
      model: { connectionId, model: "plain", reasoningEffort: "low" },
    });
    expect(noEffortModel.status).toBe(400);
    expect(noEffortModel.body.error.code).toBe("INVALID_REASONING_EFFORT");

    const createdRejected = await request("POST", "/v1/sessions", {
      deploymentId,
      model: { connectionId, model: "plain", reasoningEffort: "low" },
    });
    expect(createdRejected.status).toBe(400);
    expect(createdRejected.body.error.code).toBe("INVALID_REASONING_EFFORT");

    const plain = await request("PATCH", `/v1/sessions/${sessionId}`, {
      model: { connectionId, model: "plain" },
    });
    expect(plain.status, JSON.stringify(plain.body)).toBe(200);
    expect(plain.body.session.reasoningEffort).toBeNull();

    const sentPlain = await request("POST", `/v1/sessions/${sessionId}/messages`, { content: "plain" });
    expect(sentPlain.status, JSON.stringify(sentPlain.body)).toBe(200);
    expect(seenConfigs.at(-1)!.model).toMatchObject({ connectionId, model: "plain" });
    expect(seenConfigs.at(-1)!.model.reasoningEffort).toBeUndefined();
  });

  it("applies validated effort on draft test runs and durable draft chats", async () => {
    const connectionId = await createConnection();
    const { draftId } = await createAgentAndDraft(connectionId);

    const tested = await request("POST", `/v1/agent-drafts/${draftId}/test-runs`, {
      mode: "fixture",
      content: "ping",
      model: { connectionId, model: "reasoner", reasoningEffort: "xhigh" },
    });
    expect(tested.status, JSON.stringify(tested.body)).toBe(201);
    expect(seenConfigs.at(-1)!.model).toMatchObject({
      connectionId,
      model: "reasoner",
      reasoningEffort: "xhigh",
    });

    const auto = await request("POST", `/v1/agent-drafts/${draftId}/test-runs`, {
      mode: "fixture",
      content: "ping",
      model: { connectionId, model: "reasoner" },
    });
    expect(auto.status, JSON.stringify(auto.body)).toBe(201);
    expect(seenConfigs.at(-1)!.model.reasoningEffort).toBeUndefined();

    const unsupported = await request("POST", `/v1/agent-drafts/${draftId}/test-runs`, {
      mode: "fixture",
      content: "ping",
      model: { connectionId, model: "reasoner", reasoningEffort: "medium" },
    });
    expect(unsupported.status).toBe(400);
    expect(unsupported.body.error.code).toBe("INVALID_REASONING_EFFORT");

    const draftChat = await request("POST", "/v1/sessions", {
      mode: "draft",
      draftId,
      message: "hello draft",
      model: { connectionId, model: "reasoner", reasoningEffort: "low" },
    });
    expect(draftChat.status, JSON.stringify(draftChat.body)).toBe(200);
    expect(draftChat.body.reasoningEffort).toBe("low");
    expect(seenConfigs.at(-1)!.model).toMatchObject({
      connectionId,
      model: "reasoner",
      reasoningEffort: "low",
    });
  });
});
