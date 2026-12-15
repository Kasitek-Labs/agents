import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  PortableDefinitionError,
  parsePortableDefinition,
  portableDefinitionDigest,
  serializePortableDefinition,
  toPortableDefinition,
  validatePortableDefinition,
} from "../packages/core/src/agent-definition.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for agent definition tests");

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
  workerId: "agent-definition-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const complexDefinition = {
  schemaVersion: "1.0",
  kind: "AgentDefinition",
  name: "support-agent",
  title: "Support agent",
  declaredPermissions: ["agents:delegate", "knowledge:read", "tools:search", "web:search"],
  sourcePackageRef: "pkg:field@1.0.0",
  config: {
    instructions: "Answer with sources.",
    model: { model: "gpt-4.1-mini", temperature: 0.2 },
    builtinTools: ["web_search"],
    tools: [
      {
        name: "search",
        description: "Search knowledge",
        kind: "echo",
        inputSchema: { type: "object", properties: { q: { type: "string" } } },
        requiredGrants: ["tools:search"],
      },
    ],
    toolRefs: ["refund_lookup"],
    knowledgeBaseIds: ["kb-1"],
    delegates: [{ agentId: "specialist" }],
    handoffs: [{ agentId: "specialist", description: "Escalate complex cases" }],
    limits: { maxTurns: 8 },
  },
};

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
    apiKey: "test-key",
  });
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter([]) });
  await app.listen({ port: 0, host: "127.0.0.1" });
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

async function request(method: string, url: string, payload?: unknown) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: "Bearer test-key" },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

describe("AGT-20 portable agent definitions", () => {
  it("round-trips a complex agent through JSON and safe YAML with one digest", () => {
    const fromJson = parsePortableDefinition(JSON.stringify(complexDefinition), "json");
    const yaml = serializePortableDefinition(fromJson, "yaml");
    expect(yaml).toContain("support-agent");
    const fromYaml = parsePortableDefinition(yaml, "yaml");
    expect(fromYaml).toEqual(fromJson);
    expect(portableDefinitionDigest(fromYaml)).toBe(portableDefinitionDigest(fromJson));

    // Equivalent inputs (key order + permission order shuffled) digest identically.
    const shuffled = {
      config: Object.fromEntries(Object.entries(complexDefinition.config).reverse()),
      declaredPermissions: [...complexDefinition.declaredPermissions].reverse(),
      name: complexDefinition.name,
      kind: complexDefinition.kind,
      schemaVersion: "1.0",
      title: complexDefinition.title,
      sourcePackageRef: complexDefinition.sourcePackageRef,
    };
    expect(portableDefinitionDigest(parsePortableDefinition(JSON.stringify(shuffled), "json"))).toBe(
      portableDefinitionDigest(fromJson),
    );
  });

  it("fails closed on secrets, unsupported kinds, unknown fields and undeclared permissions", () => {
    const withSecret = structuredClone(complexDefinition);
    (withSecret.config.tools[0] as Record<string, unknown>).authToken = "sk-live-secret-123456789";
    const secretResult = validatePortableDefinition(withSecret);
    expect(secretResult.valid).toBe(false);
    expect(secretResult.issues).toContainEqual(
      expect.objectContaining({ path: "/config/tools/0/authToken", code: "EMBEDDED_SECRET" }),
    );

    const wrongKind = validatePortableDefinition({ ...complexDefinition, kind: "Workflow" });
    expect(wrongKind.issues).toContainEqual(expect.objectContaining({ path: "/kind", code: "UNSUPPORTED_KIND" }));

    const unknownField = validatePortableDefinition({
      ...complexDefinition,
      config: { ...complexDefinition.config, teleport: true },
    });
    expect(unknownField.issues).toContainEqual(
      expect.objectContaining({ path: "/config/teleport", code: "UNSUPPORTED_FIELD" }),
    );

    const undeclared = validatePortableDefinition({
      ...complexDefinition,
      declaredPermissions: ["tools:search"],
    });
    expect(undeclared.issues.some((issue) => issue.code === "UNDECLARED_PERMISSION")).toBe(true);
    expect(undeclared.issues.map((issue) => issue.message).join(" ")).toContain("web:search");
  });

  it("rejects unsafe YAML tags", () => {
    expect(() =>
      parsePortableDefinition("schemaVersion: \"1.0\"\nkind: !evil AgentDefinition\n", "yaml"),
    ).toThrow(PortableDefinitionError);
    try {
      parsePortableDefinition("schemaVersion: \"1.0\"\nkind: !evil AgentDefinition\n", "yaml");
    } catch (error) {
      expect((error as PortableDefinitionError).issues).toContainEqual(
        expect.objectContaining({ code: "UNSAFE_YAML" }),
      );
    }
  });

  it("maps old tool ids through explicit aliases or yields a mapping request, excluding local ids on export", () => {
    const sourceConfig = {
      instructions: "Help.",
      model: { model: "gpt-4.1-mini" },
      toolIds: ["11111111-1111-1111-1111-111111111111"],
      delegates: [{ agentId: "22222222-2222-2222-2222-222222222222" }],
    };
    expect(() =>
      toPortableDefinition({
        name: "exported-agent",
        config: sourceConfig,
        options: { declaredPermissions: ["agents:delegate"] },
      }),
    ).toThrow(/UNMAPPED_TOOL_ID/);

    const exported = toPortableDefinition({
      name: "exported-agent",
      config: sourceConfig,
      options: {
        declaredPermissions: ["agents:delegate"],
        toolAliases: { "11111111-1111-1111-1111-111111111111": "search" },
        delegateAliases: { "22222222-2222-2222-2222-222222222222": "specialist" },
      },
    });
    expect(exported.config.toolIds).toBeUndefined();
    expect(exported.config.toolRefs).toEqual(["search"]);
    expect(exported.config.delegates).toEqual([{ agentId: "specialist" }]);
    const serialized = serializePortableDefinition(exported, "json");
    expect(serialized).not.toContain("11111111-1111");
    expect(parsePortableDefinition(serialized, "json")).toEqual(exported);
  });

  it("serves matching parse/serialize digests over the API", async () => {
    const parsed = await request("POST", "/v1/agent-definitions/parse", {
      text: JSON.stringify(complexDefinition),
      format: "json",
    });
    expect(parsed.status, JSON.stringify(parsed.body)).toBe(200);
    expect(parsed.body.digest).toBe(portableDefinitionDigest(parsed.body.definition));

    const serialized = await request("POST", "/v1/agent-definitions/serialize", {
      definition: complexDefinition,
      format: "yaml",
    });
    expect(serialized.status).toBe(200);
    expect(serialized.body.digest).toBe(parsed.body.digest);

    const rejected = await request("POST", "/v1/agent-definitions/parse", {
      text: JSON.stringify({ ...complexDefinition, kind: "Workflow" }),
      format: "json",
    });
    expect(rejected.status).toBe(400);
    expect(JSON.stringify(rejected.body)).toContain("UNSUPPORTED_KIND");
  });
});
