import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for preflight tests");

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
  workerId: "preflight-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

async function request(method: string, url: string, payload?: unknown, key = "test-key") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function createTool(name: string, key = "test-key") {
  const created = await request(
    "POST",
    "/v1/tools",
    {
      name,
      kind: "echo",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
      config: { description: `${name} tool` },
    },
    key,
  );
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return created.body.id as string;
}

async function createAgent(name: string, key = "test-key") {
  const created = await request(
    "POST",
    "/v1/agents",
    { name, config: { instructions: "Help.", model: { model: "scripted" } } },
    key,
  );
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return created.body.id as string;
}

async function seedKb(id: string, tenantId = "tenant-a") {
  await db.query(
    `insert into knowledge_bases(id, tenant_id, name, status) values ($1, $2, $3, 'ready')`,
    [id, tenantId, `kb-${id}`],
  );
}

function definition(overrides: Record<string, unknown> = {}) {
  const base = {
    schemaVersion: "1.0",
    kind: "AgentDefinition",
    name: "support-agent",
    declaredPermissions: ["agents:delegate", "knowledge:read", "tools:echo", "web:search"],
    config: {
      instructions: "Answer.",
      model: { model: "deterministic" },
      builtinTools: ["web_search"],
      tools: [
        {
          name: "echo",
          description: "Echo",
          kind: "echo",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
          requiredGrants: ["tools:echo"],
        },
      ],
      toolRefs: ["echo"],
      knowledgeBaseIds: ["kb-1"],
      delegates: [{ agentId: "specialist" }],
    },
  };
  return { ...base, ...overrides, config: { ...base.config, ...((overrides.config as object | undefined) ?? {}) } };
}

async function preflight(def: unknown, key = "test-key") {
  return request("POST", "/v1/agent-definitions/preflight", { definition: def }, key);
}

async function seedReadyWorkspace() {
  await createTool("echo");
  await createAgent("specialist");
  await seedKb("kb-1");
  await db.query(
    `insert into web_search_settings(tenant_id, provider, enabled) values ('tenant-a', 'tavily', true)`,
  );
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
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "builder-a",
    role: "user",
    apiKey: "builder-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Bravo",
    principalId: "principal-b",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key-b",
  });
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter([]) });
  await app.listen({ port: 0, host: "127.0.0.1" });
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-21 preflight resolver", () => {
  it("resolves a ready destination plan with bindings, expected revisions and a stable digest", async () => {
    await seedReadyWorkspace();
    const countsBefore = await db.one<{ tools: number; versions: number }>(
      `select (select count(*)::int from tools) as tools, (select count(*)::int from agent_versions) as versions`,
    );
    const result = await preflight(definition());
    expect(result.status).toBe(200);
    const plan = result.body.plan;
    expect(plan.ready).toBe(true);
    expect(plan.blockers).toEqual([]);
    expect(plan.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.definitionDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.digest).not.toBe(plan.definitionDigest);
    expect(plan.expectedRevisions.tools.echo.version).toBe(1);
    expect(plan.bindings.delegates[0].logical).toBe("specialist");
    expect(plan.bindings.knowledgeBases.map((kb: any) => kb.id)).toEqual(["kb-1"]);
    expect(plan.requiredCapabilities).toEqual(expect.arrayContaining(["tools", "web-search", "delegation", "knowledge"]));

    const again = await preflight(definition());
    expect(again.body.plan.digest).toBe(plan.digest);
    const countsAfter = await db.one<{ tools: number; versions: number }>(
      `select (select count(*)::int from tools) as tools, (select count(*)::int from agent_versions) as versions`,
    );
    expect(countsAfter).toEqual(countsBefore);
  });

  it("produces destination-specific digests for equal aliases in two tenants", async () => {
    await seedReadyWorkspace();
    const tenantA = (await preflight(definition())).body.plan;
    await createTool("echo", "test-key-b");
    await createAgent("specialist", "test-key-b");
    await seedKb("kb-b", "tenant-b");
    await db.query(
      `insert into web_search_settings(tenant_id, provider, enabled) values ('tenant-b', 'tavily', true)`,
    );
    const tenantB = (await preflight(definition({ config: { knowledgeBaseIds: ["kb-b"] } }), "test-key-b")).body.plan;
    expect(tenantB.ready).toBe(true);
    expect(tenantB.digest).not.toBe(tenantA.digest);
    expect(tenantB.bindings.tools[0].toolId).not.toBe(tenantA.bindings.tools[0].toolId);
  });

  it("blocks disabled connections, unknown delegates and unavailable recovery modes with remedies", async () => {
    await seedReadyWorkspace();
    const conn = await request("POST", "/v1/http-connections", {
      name: "Backend",
      baseUrl: "http://127.0.0.1:9",
      healthPath: "/health",
    });
    expect(conn.status).toBe(201);
    await db.query(`update http_connections set status = 'disabled' where id = $1`, [conn.body.connection.id]);

    const disabled = definition({
      config: {
        tools: [
          {
            name: "echo",
            description: "Echo",
            kind: "http",
            url: "/items",
            method: "GET",
            inputSchema: { type: "object", properties: {} },
            connectionId: conn.body.connection.id,
            risk: "read",
          },
        ],
        toolRefs: undefined,
      },
    });
    const disabledResult = await preflight(disabled);
    expect(disabledResult.body.plan.ready).toBe(false);
    expect(disabledResult.body.plan.blockers).toContainEqual(
      expect.objectContaining({ code: "CONNECTION_DISABLED", path: "/config/tools/0/connectionId" }),
    );
    expect(disabledResult.body.plan.blockers[0].remedy).toBeTruthy();

    const ghost = definition({ config: { delegates: [{ agentId: "ghost-agent" }] } });
    const ghostResult = await preflight(ghost);
    expect(ghostResult.body.plan.blockers).toContainEqual(
      expect.objectContaining({ code: "DELEGATE_NOT_FOUND", path: "/config/delegates/0/agentId" }),
    );

    const recovery = definition({
      config: { delegates: [{ agentId: "specialist", recoveryMode: "resume" }] },
    });
    const recoveryResult = await preflight(recovery);
    expect(recoveryResult.body.plan.blockers).toContainEqual(
      expect.objectContaining({ code: "RECOVERY_MODE_UNAVAILABLE" }),
    );
  });

  it("never treats unsupported memory contracts as ready", async () => {
    await seedReadyWorkspace();
    const withMemory = definition({
      config: { metadata: { memory: { enabled: true } } },
    });
    const result = await preflight(withMemory);
    expect(result.body.plan.ready).toBe(false);
    expect(result.body.plan.blockers).toContainEqual(
      expect.objectContaining({ code: "UNSUPPORTED_CAPABILITY", path: "/config/metadata/memory" }),
    );
    expect(result.body.plan.requiredCapabilities).toContain("memory");
  });

  it("blocks missing permissions for the caller and stale schemas at the door", async () => {
    await seedReadyWorkspace();
    const denied = await preflight(definition(), "builder-key");
    expect(denied.body.plan.blockers).toContainEqual(
      expect.objectContaining({ code: "MISSING_PERMISSION" }),
    );
    const stale = await preflight({ ...definition(), schemaVersion: "2.0" });
    expect(stale.status).toBe(400);
    expect(JSON.stringify(stale.body)).toContain("UNSUPPORTED_SCHEMA_VERSION");
  });

  it("does not let one tenant enumerate another tenant's tool names", async () => {
    await createTool("secret-only-tool");
    const def = definition({
      declaredPermissions: ["tools:echo"],
      config: {
        builtinTools: undefined,
        tools: undefined,
        toolRefs: ["secret-only-tool"],
        knowledgeBaseIds: undefined,
        delegates: undefined,
      },
    });
    const crossTenant = await preflight(def, "test-key-b");
    const trulyMissing = await preflight(
      { ...def, config: { ...def.config, toolRefs: ["never-existed"] } },
      "test-key-b",
    );
    const codes = (r: any) => r.body.plan.blockers.map((b: any) => b.code);
    expect(codes(crossTenant)).toContain("TOOL_NOT_FOUND");
    expect(codes(trulyMissing)).toEqual(codes(crossTenant));
  });

  it("warns on unavailable HTTP connections without reading their secrets", async () => {
    await seedReadyWorkspace();
    const secretRef = await request("POST", "/v1/secret-refs", {
      name: "backend-token",
      provider: "env",
      reference: "DEFINITELY_UNSET_PREFLIGHT_SECRET",
    });
    const conn = await request("POST", "/v1/http-connections", {
      name: "Secret backend",
      baseUrl: "http://127.0.0.1:9",
      secretRefId: secretRef.body.id,
    });
    expect(conn.status).toBe(201);
    const def = definition({
      config: {
        tools: [
          {
            name: "echo",
            description: "Echo",
            kind: "http",
            url: "/items",
            method: "GET",
            inputSchema: { type: "object", properties: {} },
            connectionId: conn.body.connection.id,
            risk: "read",
          },
        ],
        toolRefs: undefined,
      },
    });
    const result = await preflight(def);
    expect(result.status).toBe(200);
    expect(result.body.plan.warnings).toContainEqual(
      expect.objectContaining({ code: "CONNECTION_UNAVAILABLE" }),
    );
    expect(result.body.plan.blockers.map((b: any) => b.code)).not.toContain("CONNECTION_NOT_FOUND");
  });

  it("accepts utility built-ins without requiring web search configuration", async () => {
    const def = definition({
      declaredPermissions: [],
      config: {
        builtinTools: ["current_time", "calculate", "json_extract"],
        tools: undefined,
        toolRefs: undefined,
        knowledgeBaseIds: undefined,
        delegates: undefined,
        handoffs: undefined,
      },
    });
    const result = await preflight(def);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.plan.blockers).toEqual([]);
    expect(result.body.plan.ready).toBe(true);
    expect(result.body.plan.bindings.webSearchEnabled).toBe(false);
    expect(result.body.plan.requiredCapabilities).not.toContain("web-search");
  });
});
