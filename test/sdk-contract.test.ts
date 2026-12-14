import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { AgentServerClient, type AgentServerError } from "../sdk/typescript/src/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for SDK contract tests");

let db: Database;
let app: FastifyInstance;
let baseUrl: string;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-api",
  principalId: "principal-api",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "sdk-contract-worker",
  rateLimitPerMinute: 10_000,
};

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-api",
    principalId: "principal-api",
    role: "admin",
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-api",
    principalId: "principal-user",
    apiKey: "user-key",
  });
  app = buildApp({ db, config, modelFactory: () => { throw new Error("not used"); } });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = address;
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("SDK live contract (real server)", () => {
  it("creates and reads back an agent through the SDK", async () => {
    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const created = await client.createAgent("sdk-contract-agent", {
      instructions: "Be helpful.",
      model: { model: "scripted" },
    });
    expect(created.id).toBeTruthy();

    const listed = await client.listAgents();
    expect(listed.agents.map((a) => a.id)).toContain(created.id);

    const fetched = await client.getAgent(created.id);
    expect(fetched.agent.id).toBe(created.id);
  });

  it("surfaces enveloped errors with status/code/requestId", async () => {
    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const error = (await client.getAgent("no-such-agent").catch((e) => e)) as AgentServerError;
    expect(error.status).toBe(404);
    expect(error.code).toBe("NOT_FOUND");
    expect(error.requestId).toBeTruthy();
  });

  it("rejects unauthenticated calls with 401 UNAUTHORIZED", async () => {
    // The SDK client cannot be constructed without credentials (by
    // design), so exercise the server's unauthenticated shape directly.
    const response = await fetch(`${baseUrl}/v1/agents`);
    expect(response.status).toBe(401);
    const body = (await response.json()) as {
      error: { code: string; message: string; requestId: string };
    };
    expect(body.error.code).toBe("UNAUTHORIZED");
    expect(body.error.requestId).toBeTruthy();
  });

  it("reads the authenticated principal and tool versions through the SDK", async () => {
    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const me = await client.getAuthMe();
    expect(me).toMatchObject({
      tenantId: "tenant-api",
      principalId: "principal-api",
      role: "admin",
    });
    expect(Array.isArray(me.grants)).toBe(true);
    expect(me.serverVersion).toBeTypeOf("string");

    const created = await fetch(`${baseUrl}/v1/tools`, {
      method: "POST",
      headers: { authorization: "Bearer test-key", "content-type": "application/json" },
      body: JSON.stringify({
        name: "sdk-echo",
        kind: "echo",
        inputSchema: { type: "object", properties: { value: { type: "string" } } },
      }),
    });
    expect(created.status).toBe(200);
    const tool = (await created.json()) as { id: string };

    const detail = await client.getTool(tool.id);
    expect(detail.tool).toMatchObject({ id: tool.id, name: "sdk-echo" });
    expect(Array.isArray(detail.versions)).toBe(true);

    const version = await client.createToolVersion(tool.id, {
      schema: { type: "object", properties: { value: { type: "number" } } },
      config: { description: "v2" },
    });
    expect(version).toMatchObject({ toolId: tool.id, version: 2 });

    const invalid = await client.createToolVersion(tool.id, {} as never).catch((e) => e as AgentServerError);
    expect(invalid.status).toBe(400);
    expect(invalid.code).toBe("INVALID_TOOL");
  });

  it("manages API keys with one-time secrets, rotation, revocation and admin denial", async () => {
    const admin = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const created = await admin.createApiKey({ label: "sdk-key" });
    expect(created.key).toMatch(/^sk_/);
    expect(created.hash).toBeTruthy();

    const listed = await admin.listApiKeys();
    expect(JSON.stringify(listed)).not.toContain(created.key);
    expect(listed.keys).toContainEqual(expect.objectContaining({ key_hash: created.hash, label: "sdk-key" }));
    expect(listed.keys.every((entry) => !("key" in entry))).toBe(true);

    const createdClient = new AgentServerClient({ baseUrl, apiKey: created.key });
    expect((await createdClient.getAuthMe()).principalId).toBe("principal-api");

    const rotated = await admin.rotateApiKey(created.hash);
    expect(rotated.key).not.toBe(created.key);
    expect(rotated.rotatedFrom).toBe(created.hash);
    const oldKeyResponse = await fetch(`${baseUrl}/v1/auth/me`, {
      headers: { authorization: `Bearer ${created.key}` },
    });
    expect(oldKeyResponse.status).toBe(401);

    const revoked = await admin.revokeApiKey(rotated.hash);
    expect(revoked).toEqual({ revoked: true, hash: rotated.hash });
    const revokedResponse = await fetch(`${baseUrl}/v1/auth/me`, {
      headers: { authorization: `Bearer ${rotated.key}` },
    });
    expect(revokedResponse.status).toBe(401);
    const afterRotate = await admin.listApiKeys();
    expect(JSON.stringify(afterRotate)).not.toContain(rotated.key);

    const user = new AgentServerClient({ baseUrl, apiKey: "user-key" });
    const denied = await user.listApiKeys().catch((e) => e as AgentServerError);
    expect(denied.status).toBe(403);
    expect(denied.code).toBe("FORBIDDEN");
  });

  it("creates and lists secret references and audit entries without raw secrets", async () => {
    const admin = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const ref = await admin.createSecretRef({
      name: "sdk-secret",
      provider: "env",
      reference: "SDK_SECRET_ENV",
    });
    expect(ref).toMatchObject({ name: "sdk-secret", provider: "env" });

    const listed = await admin.listSecretRefs();
    expect(listed.secretRefs).toContainEqual(
      expect.objectContaining({ id: ref.id, name: "sdk-secret", provider: "env" }),
    );
    expect(JSON.stringify(listed)).not.toContain("secret-value");

    const audit = await admin.listAudit();
    expect(Array.isArray(audit.entries)).toBe(true);
    expect(audit.entries.some((entry) => entry.action === "api_key.create")).toBe(true);
    expect(JSON.stringify(audit)).not.toContain("sk_");

    const denied = await new AgentServerClient({ baseUrl, apiKey: "user-key" })
      .listAudit()
      .catch((e) => e as AgentServerError);
    expect(denied.status).toBe(403);
  });

  it("surfaces missing sessions on the typed session event stream", async () => {
    const client = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const error = await (async () => {
      try {
        for await (const _event of client.streamSessionEvents("missing-session")) {
          // no events expected
        }
        return undefined;
      } catch (caught) {
        return caught as AgentServerError;
      }
    })();
    expect(error?.status).toBe(404);
    expect(error?.code).toBe("NOT_FOUND");
  });
});
