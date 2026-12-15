import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createDefaultModelFactory } from "../packages/core/src/runtime.js";
import { preflightAgentDefinition } from "../packages/core/src/preflight.js";
import { recordUsageCosts } from "../packages/core/src/usage.js";
import type { PortableAgentDefinition } from "../packages/core/src/agent-definition.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for model routing tests");

let db: Database;
let app: FastifyInstance;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "model-routing-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

function definition(model: Record<string, unknown>, extraConfig: Record<string, unknown> = {}): PortableAgentDefinition {
  return {
    schemaVersion: "1.0",
    kind: "AgentDefinition",
    name: "routing-agent",
    declaredPermissions: [],
    config: {
      instructions: "Help.",
      model,
      ...extraConfig,
    },
  } as PortableAgentDefinition;
}

const scope = { tenantId: "tenant-a", projectId: null, environmentId: null, legacyDefault: true };

async function preflight(def: PortableAgentDefinition, serverConfig: Partial<ServerConfig["model"]> = {}) {
  const fullConfig = {
    ...config,
    model: { ...config.model, ...serverConfig },
  } as ServerConfig;
  return preflightAgentDefinition(db, fullConfig, { definition: def, scope, principalGrants: ["*"] });
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-58 model fallback chain", () => {
  it("falls back once per chain entry and records the served model", async () => {
    const seenModels: string[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      seenModels.push(String(body.model));
      response.setHeader("content-type", "application/json");
      if (body.model === "fallback-model") {
        response.end(JSON.stringify({
          choices: [{ message: { content: "from fallback" } }],
          usage: { prompt_tokens: 5, completion_tokens: 3 },
        }));
      } else {
        response.statusCode = 500;
        response.end(JSON.stringify({ error: { message: "primary down" } }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as { port: number };
      const factory = createDefaultModelFactory({
        ...config,
        model: { mode: "provider", apiKey: "test", baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "primary-model", maxRetries: 0 },
      } as ServerConfig);
      const provider = await factory(
        { model: { model: "primary-model", fallbacks: [{ model: "fallback-model" }] } } as never,
        "tenant-a",
      );
      const response = await provider.generate({
        model: "primary-model",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
      } as never);
      expect(response.content).toContain("from fallback");
      expect((provider as unknown as { lastServedModel?: string }).lastServedModel).toBe("fallback-model");
      expect(seenModels).toEqual(["primary-model", "fallback-model"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("AGT-58 preflight model routing", () => {
  it("bounds fallback chains", async () => {
    const plan = await preflight(
      definition({
        model: "deterministic",
        fallbacks: [{ model: "a" }, { model: "b" }, { model: "c" }, { model: "d" }],
      }),
    );
    expect(plan.blockers).toContainEqual(expect.objectContaining({ code: "FALLBACK_BOUNDS" }));
  });

  it("rejects incompatible structured-output and tool-support routing", async () => {
    const structured = await preflight(definition({ model: "deterministic", structuredOutput: true }));
    expect(structured.blockers).toContainEqual(expect.objectContaining({ code: "INCOMPATIBLE_MODEL" }));

    const noTools = await preflight(
      definition(
        { model: "gpt-4.1-mini", toolSupport: false },
        { tools: [{ name: "echo", description: "Echo", kind: "echo", inputSchema: { type: "object" } }] },
      ),
      { apiKey: "test-key" },
    );
    expect(noTools.blockers.some((b) => b.code === "INCOMPATIBLE_MODEL")).toBe(true);

    const wantsTools = await preflight(
      definition(
        { model: "deterministic", toolSupport: true },
        { tools: [{ name: "echo", description: "Echo", kind: "echo", inputSchema: { type: "object" } }] },
      ),
    );
    expect(wantsTools.blockers.some((b) => b.code === "INCOMPATIBLE_MODEL")).toBe(true);
  });

  it("enforces data-location policy and workspace budgets", async () => {
    const denied = await preflight(definition({ model: "deterministic", dataLocation: "us" }), {
      allowedDataLocations: ["eu"],
    });
    expect(denied.blockers).toContainEqual(expect.objectContaining({ code: "DATA_LOCATION_DENIED" }));
    const allowed = await preflight(definition({ model: "deterministic", dataLocation: "eu" }), {
      allowedDataLocations: ["eu"],
    });
    expect(allowed.blockers.map((b) => b.code)).not.toContain("DATA_LOCATION_DENIED");

    await recordUsageCosts(db, [
      { tenantId: "tenant-a", kind: "model", model: "scripted", costUsd: 5 },
    ]);
    const exhausted = await preflight(definition({ model: "deterministic" }), { workspaceBudgetUsd: 1 });
    expect(exhausted.blockers).toContainEqual(expect.objectContaining({ code: "BUDGET_EXHAUSTED" }));
  });
});

describe("AGT-58 usage cost breakdown", () => {
  it("records model, execution and external costs separately per run", async () => {
    const scripted = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "echo", arguments: { text: "hi" } }] },
      { content: "done" },
    ]);
    app = buildApp({ db, config, modelFactory: () => scripted });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const request = async (method: string, url: string, payload?: unknown) => {
      const response = await app.inject({
        method: method as never,
        url,
        ...(payload !== undefined ? { payload: payload as object } : {}),
        headers: { authorization: "Bearer test-key" },
      });
      return { status: response.statusCode, body: response.json() as Record<string, any> };
    };
    const created = await request("POST", "/v1/agents", {
      name: "cost-agent",
      config: {
        instructions: "Help.",
        model: { model: "scripted" },
        tools: [
          {
            name: "echo",
            description: "Echo",
            kind: "echo",
            inputSchema: { type: "object", properties: { text: { type: "string" } } },
            costPerCallUsd: 0.01,
          },
        ],
      },
    });
    expect(created.status).toBe(200);
    const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {});
    const session = await request("POST", "/v1/sessions", { deploymentId: deployed.body.id });
    const sent = await request("POST", `/v1/sessions/${session.body.id}/messages`, { content: "echo hi" });
    expect(sent.status).toBe(200);

    const costs = await request("GET", `/v1/usage-costs?runId=${sent.body.runId}`);
    expect(costs.status).toBe(200);
    const kinds = costs.body.records.map((r: any) => r.kind).sort();
    expect(kinds).toEqual(["execution", "external", "model"]);
    const external = costs.body.records.find((r: any) => r.kind === "external");
    expect(external).toMatchObject({ channel: "echo", costUsd: 0.01 });
    const model = costs.body.records.find((r: any) => r.kind === "model");
    expect(model.model).toBeTruthy();
  });
});
