import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for playground model override tests");

const ADMIN_KEY = "override-admin";
const BUILDER_KEY = "override-builder";
const OTHER_KEY = "override-other";

const MANAGED_FREE_MODEL = "meta-llama/llama-3.3-70b-instruct:free";
const MANAGED_PAID_MODEL = "openrouter/auto";

let db: Database;
let app: FastifyInstance;
const seenConfigs: AgentVersionConfig[] = [];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: ADMIN_KEY,
  tenantId: "tenant-override-a",
  principalId: "principal-override-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "override-test-worker",
  rateLimitPerMinute: 100_000,
  registrationMode: "invite",
  secretsKey: "override-test-secrets-key-32-characters",
  providers: { allowLocalEndpoints: true },
  managedInference: { endpointUrl: "http://127.0.0.1:9/v1/inference" },
};

async function request(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  payload?: unknown,
  key = ADMIN_KEY,
) {
  const response = await app.inject({
    method,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function createConnection(
  name: string,
  presetId: string,
  model: string,
  apiKey = "provider-secret-test-key",
  key = ADMIN_KEY,
): Promise<string> {
  const created = await request(
    "POST",
    "/v1/provider-connections",
    { name, presetId, apiKey, model },
    key,
  );
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.connection.id as string;
}

async function createBoundDraft(connectionId: string | null, model: string) {
  const agentConfig: AgentVersionConfig = {
    instructions: "Answer with policy.",
    model: {
      model,
      ...(connectionId ? { connectionId } : {}),
      customModelOption: "preserved",
    },
    sessionPolicy: { maxDepth: 2, delivery: "next-turn" },
    limits: { maxTotalTokens: 5000 },
    tools: [
      {
        name: "http_tool",
        description: "Calls a backend",
        kind: "http",
        inputSchema: { type: "object", properties: { q: { type: "string" } } },
        url: "http://127.0.0.1:9/should-not-be-called-in-fixture",
        method: "GET",
        allowedHosts: ["127.0.0.1"],
      },
    ],
  };
  const createdAgent = await request("POST", "/v1/agents", { name: "override agent", config: agentConfig });
  expect(createdAgent.status, JSON.stringify(createdAgent.body)).toBe(200);
  const agentId = createdAgent.body.id as string;
  const deployed = await request("POST", `/v1/agents/${agentId}/deploy`, {});
  expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
  const draftConfig: AgentVersionConfig = {
    ...agentConfig,
    instructions: "Draft instructions for override testing.",
  };
  const createdDraft = await request("POST", "/v1/agent-drafts", { agentId, config: draftConfig });
  expect(createdDraft.status, JSON.stringify(createdDraft.body)).toBe(201);
  return {
    agentId,
    deploymentId: deployed.body.id as string,
    draft: createdDraft.body.draft as Record<string, any>,
    draftConfig,
  };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  seenConfigs.length = 0;
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-override-a",
    tenantName: "Override Alpha",
    principalId: "principal-override-a",
    role: "admin",
    grants: ["*"],
    apiKey: ADMIN_KEY,
  });
  await seedIdentity(db, {
    tenantId: "tenant-override-a",
    principalId: "builder-override-a",
    role: "user",
    grants: [],
    apiKey: BUILDER_KEY,
  });
  await seedIdentity(db, {
    tenantId: "tenant-override-b",
    tenantName: "Override Bravo",
    principalId: "principal-override-b",
    role: "admin",
    grants: ["*"],
    apiKey: OTHER_KEY,
  });
  const scripted = createScriptedModelAdapter(
    Array.from({ length: 30 }, (_, index) => ({ content: `reply ${index}` })),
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
  if (db) await db.pool.end();
});

describe("Playground draft sandbox model overrides", () => {
  it("applies a validated override only to the ephemeral run config and preserves the stored draft", async () => {
    const openaiId = await createConnection("OpenAI Primary", "openai", "gpt-4.1-mini");
    const openrouterId = await createConnection("OpenRouter Primary", "openrouter", "openai/gpt-4.1-mini");
    const managedId = await createConnection("Nexus Default", "kasitek-auto", "openrouter/free");
    const { agentId, draft, draftConfig } = await createBoundDraft(openaiId, "gpt-4.1-mini");
    const defaultBefore = await request("GET", "/v1/provider-connections/default");

    const selectedModel = "openai/gpt-4.1";
    const tested = await request("POST", `/v1/agent-drafts/${draft.id}/test-runs`, {
      mode: "fixture",
      content: "ping override",
      model: { connectionId: openrouterId, model: selectedModel },
    });
    expect(tested.status, JSON.stringify(tested.body)).toBe(201);
    expect(tested.body.testRun).toMatchObject({
      mode: "fixture",
      status: "completed",
      configHash: draft.configHash,
    });
    expect(tested.body.testRun.provider).toMatchObject({
      connectionId: openrouterId,
      model: selectedModel,
    });
    const runtimeConfig = seenConfigs.at(-1)!;
    expect(runtimeConfig.model).toMatchObject({
      connectionId: openrouterId,
      model: selectedModel,
      customModelOption: "preserved",
    });
    expect(runtimeConfig.instructions).toBe("Draft instructions for override testing.");
    expect(runtimeConfig.sessionPolicy).toEqual({ maxDepth: 2, delivery: "next-turn" });
    expect(runtimeConfig.limits).toEqual({ maxTotalTokens: 5000 });
    expect(runtimeConfig.tools).toHaveLength(1);
    expect(runtimeConfig.tools?.[0]).toMatchObject({ name: "http_tool", kind: "echo" });
    expect(tested.body.testRun.sideEffects).toEqual([{ tool: "http_tool", mode: "fixture" }]);

    // Stored draft, agent and workspace default are untouched by the transient selection.
    const draftAfter = await request("GET", `/v1/agent-drafts/${draft.id}`);
    expect(draftAfter.body.draft.configHash).toBe(draft.configHash);
    expect(draftAfter.body.draft.config).toEqual(draftConfig);
    const agentAfter = await request("GET", `/v1/agents/${agentId}`);
    expect(agentAfter.body.versions.find((entry: any) => entry.version === 1)?.config.model).toMatchObject({
      connectionId: openaiId,
      model: "gpt-4.1-mini",
    });
    const defaultAfter = await request("GET", "/v1/provider-connections/default");
    expect(defaultAfter.body.default).toEqual(defaultBefore.body.default);

    // No override keeps existing draft binding behavior.
    const compatibility = await request("POST", `/v1/agent-drafts/${draft.id}/test-runs`, {
      mode: "fixture",
      content: "ping default",
    });
    expect(compatibility.status, JSON.stringify(compatibility.body)).toBe(201);
    expect(seenConfigs.at(-1)!.model).toMatchObject({
      connectionId: openaiId,
      model: "gpt-4.1-mini",
    });

    // Managed connections only accept actual free OpenRouter models.
    const managedFree = await request("POST", `/v1/agent-drafts/${draft.id}/test-runs`, {
      mode: "fixture",
      content: "ping free",
      model: { connectionId: managedId, model: MANAGED_FREE_MODEL },
    });
    expect(managedFree.status, JSON.stringify(managedFree.body)).toBe(201);
    expect(seenConfigs.at(-1)!.model).toMatchObject({
      connectionId: managedId,
      model: MANAGED_FREE_MODEL,
    });
    const managedPaid = await request("POST", `/v1/agent-drafts/${draft.id}/test-runs`, {
      mode: "fixture",
      content: "ping paid",
      model: { connectionId: managedId, model: MANAGED_PAID_MODEL },
    });
    expect(managedPaid.status).toBe(400);
    expect(managedPaid.body.error.code).toBe("MODEL_NOT_ALLOWED");
  });

  it("rejects invalid, cross-tenant, disabled and unauthorized overrides without touching the draft", async () => {
    const openaiId = await createConnection("OpenAI Primary", "openai", "gpt-4.1-mini");
    const otherTenantId = await createConnection(
      "Other Tenant",
      "openai",
      "gpt-4.1-mini",
      "other-secret",
      OTHER_KEY,
    );
    const disabledId = await createConnection("Disabled Provider", "openai", "gpt-4.1-mini");
    const disabled = await request("POST", `/v1/provider-connections/${disabledId}/disable`, { version: 1 });
    expect(disabled.status).toBe(200);
    const { draft } = await createBoundDraft(openaiId, "gpt-4.1-mini");

    const malformed = await request("POST", `/v1/agent-drafts/${draft.id}/test-runs`, {
      mode: "fixture",
      content: "ping",
      model: { connectionId: openaiId },
    });
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe("INVALID_DRAFT_TEST");

    const notObject = await request("POST", `/v1/agent-drafts/${draft.id}/test-runs`, {
      mode: "fixture",
      content: "ping",
      model: "gpt-4.1",
    });
    expect(notObject.status).toBe(400);
    expect(notObject.body.error.code).toBe("INVALID_DRAFT_TEST");

    const unknown = await request("POST", `/v1/agent-drafts/${draft.id}/test-runs`, {
      mode: "fixture",
      content: "ping",
      model: { connectionId: "pc_missing", model: "gpt-4.1" },
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.code).toBe("UNKNOWN_PROVIDER_CONNECTION");

    const crossTenant = await request("POST", `/v1/agent-drafts/${draft.id}/test-runs`, {
      mode: "fixture",
      content: "ping",
      model: { connectionId: otherTenantId, model: "gpt-4.1" },
    });
    expect(crossTenant.status).toBe(400);
    expect(crossTenant.body.error.code).toBe("UNKNOWN_PROVIDER_CONNECTION");

    const disabledOverride = await request("POST", `/v1/agent-drafts/${draft.id}/test-runs`, {
      mode: "fixture",
      content: "ping",
      model: { connectionId: disabledId, model: "gpt-4.1" },
    });
    expect(disabledOverride.status).toBe(409);
    expect(disabledOverride.body.error.code).toBe("CONNECTION_DISABLED");

    const forbidden = await request(
      "POST",
      `/v1/agent-drafts/${draft.id}/test-runs`,
      { mode: "fixture", content: "ping", model: { connectionId: openaiId, model: "gpt-4.1" } },
      BUILDER_KEY,
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe("FORBIDDEN");

    const crossTenantDraft = await request(
      "POST",
      `/v1/agent-drafts/${draft.id}/test-runs`,
      { mode: "fixture", content: "ping", model: { connectionId: openaiId, model: "gpt-4.1" } },
      OTHER_KEY,
    );
    expect(crossTenantDraft.status).toBe(404);

    // Extra fields cannot inject endpoints, credentials or tool config.
    const injected = await request("POST", `/v1/agent-drafts/${draft.id}/test-runs`, {
      mode: "fixture",
      content: "ping",
      model: {
        connectionId: openaiId,
        model: "gpt-4.1",
        baseUrl: "http://127.0.0.1:9/evil",
        apiKey: "attacker-key",
        tools: [],
      },
      baseUrl: "http://127.0.0.1:9/evil",
      apiKey: "attacker-key",
    });
    expect(injected.status, JSON.stringify(injected.body)).toBe(201);
    const runtimeConfig = seenConfigs.at(-1)!;
    expect(runtimeConfig.model).toMatchObject({ connectionId: openaiId, model: "gpt-4.1" });
    expect(JSON.stringify(runtimeConfig)).not.toContain("http://127.0.0.1:9/evil");
    expect(JSON.stringify(runtimeConfig)).not.toContain("attacker-key");
    expect(runtimeConfig.tools).toHaveLength(1);

    const draftAfter = await request("GET", `/v1/agent-drafts/${draft.id}`);
    expect(draftAfter.body.draft.config.model).toMatchObject({
      connectionId: openaiId,
      model: "gpt-4.1-mini",
    });
    expect(seenConfigs).toHaveLength(1);
  });
});

describe("Live session model overrides respect the deployed binding", () => {
  it("accepts free models for a bound managed deployment and rejects paid overrides", async () => {
    const managedId = await createConnection("Nexus Default", "kasitek-auto", "openrouter/free");
    const { agentId, deploymentId } = await createBoundDraft(managedId, "openrouter/free");

    const rejectedSession = await request("POST", "/v1/sessions", {
      agentId,
      model: MANAGED_PAID_MODEL,
    });
    expect(rejectedSession.status).toBe(400);
    expect(rejectedSession.body.error.code).toBe("MODEL_NOT_ALLOWED");

    const created = await request("POST", "/v1/sessions", {
      deploymentId,
      model: MANAGED_FREE_MODEL,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.model).toBe(MANAGED_FREE_MODEL);
    const sessionId = created.body.sessionId as string;

    const rejectedMessage = await request("POST", `/v1/sessions/${sessionId}/messages`, {
      content: "hi",
      model: MANAGED_PAID_MODEL,
    });
    expect(rejectedMessage.status).toBe(400);
    expect(rejectedMessage.body.error.code).toBe("MODEL_NOT_ALLOWED");

    const rejectedPatch = await request("PATCH", `/v1/sessions/${sessionId}`, {
      model: MANAGED_PAID_MODEL,
    });
    expect(rejectedPatch.status).toBe(400);
    expect(rejectedPatch.body.error.code).toBe("MODEL_NOT_ALLOWED");

    const freeMessage = await request("POST", `/v1/sessions/${sessionId}/messages`, {
      content: "hi free",
      model: MANAGED_FREE_MODEL,
    });
    expect(freeMessage.status, JSON.stringify(freeMessage.body)).toBe(200);
    expect(freeMessage.body.model).toBe(MANAGED_FREE_MODEL);
    expect(seenConfigs.at(-1)!.model).toMatchObject({
      connectionId: managedId,
      model: MANAGED_FREE_MODEL,
    });

    const reset = await request("PATCH", `/v1/sessions/${sessionId}`, { model: null });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    expect(reset.body.session.model).toBeNull();
    const defaultMessage = await request("POST", `/v1/sessions/${sessionId}/messages`, {
      content: "hi default",
    });
    expect(defaultMessage.status, JSON.stringify(defaultMessage.body)).toBe(200);
    expect(defaultMessage.body.model).toBeNull();
    expect(seenConfigs.at(-1)!.model).toMatchObject({
      connectionId: managedId,
      model: "openrouter/free",
    });
  });

  it("rejects disabled, cross-tenant and invalid model overrides on bound sessions", async () => {
    const openaiId = await createConnection("OpenAI Primary", "openai", "gpt-4.1-mini");
    const disabledId = await createConnection("Disabled Provider", "openai", "gpt-4.1-mini");
    await createConnection("Other Tenant", "openai", "gpt-4.1-mini", "other-secret", OTHER_KEY);
    const disabled = await request("POST", `/v1/provider-connections/${disabledId}/disable`, { version: 1 });
    expect(disabled.status).toBe(200);
    const { deploymentId } = await createBoundDraft(openaiId, "gpt-4.1-mini");

    const crossTenant = await request(
      "POST",
      "/v1/sessions",
      { deploymentId, model: "gpt-4.1" },
      OTHER_KEY,
    );
    expect(crossTenant.status).toBe(404);

    const invalid = await request("POST", "/v1/sessions", {
      deploymentId,
      model: "   ",
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe("INVALID_MODEL");

    // Disabling the deployed connection stops new model-selected sessions.
    const disabledConnection = await request("POST", `/v1/provider-connections/${openaiId}/disable`, {
      version: 1,
    });
    expect(disabledConnection.status).toBe(200);
    const blocked = await request("POST", "/v1/sessions", {
      deploymentId,
      model: "gpt-4.1",
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("CONNECTION_DISABLED");
  });
});
