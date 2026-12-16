import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";
import { createBrowserClient } from "../sdk/typescript/src/browser.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for embedded session tests");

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
  workerId: "embedded-session-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const v1Config: AgentVersionConfig = {
  instructions: "Version one.",
  model: { model: "scripted" },
};
const v2Config: AgentVersionConfig = {
  instructions: "Version two.",
  model: { model: "scripted" },
};

async function startApp() {
  const turns = Array.from({ length: 20 }, () => ({ content: "embedded reply" }));
  const scripted = createScriptedModelAdapter(turns);
  app = buildApp({ db, config, modelFactory: () => scripted });
  await app.listen({ port: 0, host: "127.0.0.1" });
}

async function request(
  method: string,
  url: string,
  payload?: unknown,
  options: { key?: string; origin?: string } = {},
) {
  const key = options.key ?? "test-key";
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: {
      authorization: `Bearer ${key}`,
      ...(options.origin ? { origin: options.origin } : {}),
    },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function createActivatedAgent(name: string) {
  const created = await request("POST", "/v1/agents", { name, config: v1Config });
  expect(created.status).toBe(200);
  const activated = await request("POST", `/v1/agents/${created.body.id}/activate`, {
    versionId: created.body.versionId,
  });
  expect(activated.status, JSON.stringify(activated.body)).toBe(201);
  return {
    agentId: created.body.id as string,
    versionId: created.body.versionId as string,
    deploymentId: activated.body.pointer.deploymentId as string,
  };
}

async function exchange(agentId: string, overrides: Record<string, unknown> = {}, key = "test-key") {
  return request(
    "POST",
    "/v1/embedded-sessions",
    {
      audience: "field-manager",
      allowedOrigins: ["https://app.example"],
      principalId: "user-a",
      agentId,
      ...overrides,
    },
    { key },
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
    principalId: "user-a",
    role: "user",
    grants: [],
    apiKey: "test-key-user",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "builder-a",
    role: "user",
    grants: [],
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
  await db.query(
    `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
     values ('tenant-a', 'openai', 'http://127.0.0.1:9', 'scripted', 'dummy-encrypted')`,
  );
  await startApp();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-26 deployment-scoped browser sessions", () => {
  it("mints a token on exchange and lets the browser interact only within its binding", async () => {
    const one = await createActivatedAgent("agent-one");
    const minted = await exchange(one.agentId);
    expect(minted.status).toBe(201);
    expect(minted.body.session).toMatchObject({
      audience: "field-manager",
      principalId: "user-a",
      agentId: one.agentId,
      deploymentId: one.deploymentId,
      allowedOrigins: ["https://app.example"],
    });
    const token = minted.body.session.token as string;
    expect(typeof token).toBe("string");
    expect(token.length).toBeGreaterThan(20);

    const created = await request("POST", "/v1/sessions", {}, { key: token, origin: "https://app.example" });
    expect(created.status).toBe(200);
    expect(created.body.deploymentId).toBe(one.deploymentId);

    const sent = await request(
      "POST",
      `/v1/sessions/${created.body.id}/messages`,
      { content: "hello from browser" },
      { key: token, origin: "https://app.example" },
    );
    expect(sent.status).toBe(200);

    const management = await request("GET", "/v1/agents", undefined, { key: token });
    expect(management.status).toBe(403);
    expect(management.body.error.code).toBe("EMBEDDED_TOKEN_FORBIDDEN");

    const me = await request("GET", "/v1/auth/me", undefined, { key: token });
    expect(me.status).toBe(200);
    expect(me.body.principalId).toBe("user-a");
  });

  it("denies cross-deployment, cross-agent and cross-origin use", async () => {
    const one = await createActivatedAgent("agent-one");
    const two = await createActivatedAgent("agent-two");
    const minted = await exchange(one.agentId);
    const token = minted.body.session.token as string;

    const wrongDeployment = await request(
      "POST",
      "/v1/sessions",
      { deploymentId: two.deploymentId },
      { key: token, origin: "https://app.example" },
    );
    expect(wrongDeployment.status).toBe(403);
    expect(wrongDeployment.body.error.code).toBe("EMBEDDED_DEPLOYMENT_MISMATCH");

    const wrongAgent = await request(
      "POST",
      "/v1/sessions",
      { agentId: two.agentId },
      { key: token, origin: "https://app.example" },
    );
    expect(wrongAgent.status).toBe(403);

    const evilOrigin = await request("POST", "/v1/sessions", {}, { key: token, origin: "https://evil.example" });
    expect(evilOrigin.status).toBe(403);
    expect(evilOrigin.body.error.code).toBe("EMBEDDED_ORIGIN_DENIED");

    // A session on the other deployment (created by an admin) is unreadable.
    const otherSession = await request("POST", "/v1/sessions", { deploymentId: two.deploymentId });
    expect(otherSession.status).toBe(200);
    const readOther = await request("GET", `/v1/sessions/${otherSession.body.id}`, undefined, {
      key: token,
      origin: "https://app.example",
    });
    expect(readOther.status).toBe(403);

    // Exchange for a deployment in another tenant is not found.
    const crossTenant = await exchange(one.agentId, {}, "test-key-b");
    expect(crossTenant.status).toBe(404);
  });

  it("honors expiry and revocation", async () => {
    const one = await createActivatedAgent("agent-one");
    const minted = await exchange(one.agentId, { ttlSeconds: 60 });
    const token = minted.body.session.token as string;
    const sessionId = minted.body.session.id as string;

    const ok = await request("POST", "/v1/sessions", {}, { key: token, origin: "https://app.example" });
    expect(ok.status).toBe(200);

    await db.query(`update browser_sessions set expires_at = now() - interval '1 second' where id = $1`, [sessionId]);
    const expired = await request("POST", "/v1/sessions", {}, { key: token, origin: "https://app.example" });
    expect(expired.status).toBe(401);

    const second = await exchange(one.agentId);
    const secondToken = second.body.session.token as string;
    const revoked = await request("DELETE", `/v1/embedded-sessions/${second.body.session.id}`);
    expect(revoked.status).toBe(200);
    const afterRevoke = await request("POST", "/v1/sessions", {}, { key: secondToken, origin: "https://app.example" });
    expect(afterRevoke.status).toBe(401);
  });

  it("rotates on renew and revalidates principal and pointer", async () => {
    const one = await createActivatedAgent("agent-one");
    const minted = await exchange(one.agentId);
    const oldToken = minted.body.session.token as string;
    const sessionId = minted.body.session.id as string;

    const renewed = await request("POST", `/v1/embedded-sessions/${sessionId}/renew`, {});
    expect(renewed.status).toBe(200);
    const newToken = renewed.body.session.token as string;
    expect(newToken).not.toBe(oldToken);

    const oldRejected = await request("POST", "/v1/sessions", {}, { key: oldToken, origin: "https://app.example" });
    expect(oldRejected.status).toBe(401);
    const newWorks = await request("POST", "/v1/sessions", {}, { key: newToken, origin: "https://app.example" });
    expect(newWorks.status).toBe(200);

    // Pointer moves to v2: renewing the v1-bound session is superseded.
    const v2 = await request("POST", `/v1/agents/${one.agentId}/versions`, { config: v2Config });
    expect(v2.status).toBe(200);
    const promoted = await request("POST", `/v1/agents/${one.agentId}/activate`, { versionId: v2.body.id });
    expect(promoted.status).toBe(201);
    const superseded = await request("POST", `/v1/embedded-sessions/${renewed.body.session.id}/renew`, {});
    expect(superseded.status).toBe(409);
    expect(superseded.body.error.code).toBe("EMBEDDED_DEPLOYMENT_SUPERSEDED");

    // Principal moved out of the tenant: renew is denied.
    const fresh = await exchange(one.agentId);
    expect(fresh.status).toBe(201);
    await db.query(`update principals set tenant_id = 'tenant-b' where id = 'user-a'`);
    const invalidPrincipal = await request("POST", `/v1/embedded-sessions/${fresh.body.session.id}/renew`, {});
    expect(invalidPrincipal.status).toBe(409);
    expect(invalidPrincipal.body.error.code).toBe("EMBEDDED_PRINCIPAL_INVALID");
  });

  it("refuses exchange without deploy authority and ships a browser-safe client", async () => {
    const one = await createActivatedAgent("agent-one");
    const denied = await exchange(one.agentId, {}, "builder-key");
    expect(denied.status).toBe(403);

    const source = await readFile(new URL("../sdk/typescript/src/browser.ts", import.meta.url), "utf8");
    expect(source).not.toContain("node:");
    expect(source).not.toContain("apiKey");
    expect(source).not.toContain("createHash");
    expect(source).not.toContain("process.");

    const seen: Array<{ url: string; authorization?: string }> = [];
    const client = createBrowserClient({
      baseUrl: "https://agents.example.test",
      token: "scoped-token-123",
      fetchImpl: (async (url: string, init?: RequestInit) => {
        seen.push({
          url: String(url),
          authorization: (init?.headers as Record<string, string>)?.authorization,
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: "sess-1", deploymentId: "dep-1" }),
        } as Response;
      }) as typeof fetch,
    });
    const session = await client.createSession();
    expect(session.id).toBe("sess-1");
    expect(seen[0]).toMatchObject({
      url: "https://agents.example.test/v1/sessions",
      authorization: "Bearer scoped-token-123",
    });
  });
});
