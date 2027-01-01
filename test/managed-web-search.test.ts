import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { configFromEnv, type ServerConfig } from "../packages/core/src/config.js";
import { WebSearchService } from "../packages/core/src/web-search/service.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for managed web search tests");

const API_KEY = "managed-search-key";
const SECRETS_KEY = "managed-search-test-secrets-key-32ch";

let db: Database;
let app: FastifyInstance | null = null;

interface MockCloud {
  baseUrl: string;
  calls: Array<{
    path: string;
    method: string;
    authorization: string | null;
    body: Record<string, unknown>;
  }>;
  setToken: (token: string) => void;
  close: () => Promise<void>;
}

async function startMockCloud(initialToken = "ksi_managed_search_grant_1"): Promise<MockCloud> {
  let expectedToken = initialToken;
  const calls: MockCloud["calls"] = [];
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
    calls.push({
      path: request.url ?? "",
      method: request.method ?? "",
      authorization: request.headers.authorization ?? null,
      body,
    });
    if (request.headers.authorization !== `Bearer ${expectedToken}`) {
      response.writeHead(403, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "GRANT_REVOKED", message: "The grant has been revoked" } }));
      return;
    }
    if (request.method !== "POST" || (request.url ?? "").split("?")[0] !== "/v1/search") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "not found" } }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json", "x-kasitek-search-provider": "tavily" });
    response.end(
      JSON.stringify({
        requestId: "cloud-search-request-1",
        results: [
          {
            title: "Kasitek Cloud Search",
            url: "https://example.com/kasitek-search",
            snippet: "Managed search fixture result.",
            publishedAt: "2026-12-01",
            score: 0.93,
          },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1/search`,
    calls,
    setToken: (token) => {
      expectedToken = token;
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
    apiKey: API_KEY,
    tenantId: "tenant-managed-search",
    principalId: "principal-search",
    executionMode: "inline",
    model: { apiKey: "", model: "scripted" },
    workerId: "managed-web-search-test",
    rateLimitPerMinute: 100_000,
    rateLimitStore: "memory",
    maxConcurrentRequests: 200,
    maxRequestsPerSocket: 1_000,
    requestTimeoutMs: 30_000,
    dbPoolMax: 10,
    registrationMode: "setup",
    publicBaseUrl: "http://localhost:3100",
    secretsKey: SECRETS_KEY,
    ...overrides,
  };
}

async function buildTestApp(config: ServerConfig, turns: Parameters<typeof createScriptedModelAdapter>[0] = []): Promise<FastifyInstance> {
  if (app) await app.close();
  app = buildApp({
    db,
    config,
    modelFactory: () => createScriptedModelAdapter(turns),
  });
  await app.ready();
  return app;
}

async function api(
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, any>; text: string }> {
  const response = await app!.inject({
    method,
    url,
    headers: { authorization: `Bearer ${API_KEY}` },
    ...(body !== undefined ? { payload: body } : {}),
  });
  return { status: response.statusCode, json: response.json() as Record<string, any>, text: response.body };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) {
    await app.close();
    app = null;
  }
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-managed-search",
    tenantName: "Managed Search",
    principalId: "principal-search",
    role: "admin",
    apiKey: API_KEY,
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

describe("managed web search remote provider", () => {
  it("requires explicit KASITEK_SEARCH_URL configuration, advertises it and rejects endpoint overrides", async () => {
    const cloud = await startMockCloud();
    try {
      await buildTestApp(serverConfig());
      const caps = await api("GET", "/v1/capabilities");
      expect(caps.json.webSearch).toMatchObject({
        canManage: true,
        managedSearch: { configured: false, provider: "remote" },
      });
      const initial = await api("GET", "/v1/web-search");
      expect(initial.status).toBe(200);
      expect(initial.json.providers.map((provider: { id: string }) => provider.id)).toEqual([
        "tavily",
        "brave",
        "exa",
      ]);
      expect(initial.json.managedSearch).toMatchObject({ configured: false, hasApiKey: false });

      const unconfigured = await api("PUT", "/v1/web-search", {
        provider: "remote",
        apiKey: "ksi_unconfigured_grant",
        enabled: true,
      });
      expect(unconfigured.status).toBe(400);
      expect(unconfigured.json.error.message).toContain("MANAGED_SEARCH_NOT_CONFIGURED");
      expect(cloud.calls).toHaveLength(0);

      await buildTestApp(serverConfig({ managedSearch: { endpointUrl: cloud.baseUrl } }));
      const configuredCaps = await api("GET", "/v1/capabilities");
      expect(configuredCaps.json.webSearch.managedSearch).toEqual({
        configured: true,
        provider: "remote",
      });
      const configured = await api("GET", "/v1/web-search");
      expect(configured.json.providers.find((provider: { id: string }) => provider.id === "remote")).toMatchObject({
        name: "Nexus Search",
        managed: true,
        hasApiKey: false,
      });
      expect(configured.json.managedSearch).toEqual({
        configured: true,
        provider: "remote",
        name: "Nexus Search",
        hasApiKey: false,
      });

      const wrongEndpoint = await api("PUT", "/v1/web-search", {
        provider: "remote",
        apiKey: "ksi_should_not_be_saved",
        baseUrl: "https://attacker.example/v1/search",
        enabled: true,
      });
      expect(wrongEndpoint.status).toBe(400);
      expect(wrongEndpoint.json.error.message).toContain("ENDPOINT_NOT_ALLOWED");
      expect(cloud.calls).toHaveLength(0);
      const afterRejected = await api("GET", "/v1/web-search");
      expect(afterRejected.json.providers.find((provider: { id: string }) => provider.id === "remote")?.hasApiKey).toBe(false);
    } finally {
      await cloud.close();
    }
  });

  it("validates KASITEK_SEARCH_URL trust boundaries at startup", () => {
    const base = {
      DATABASE_URL: databaseUrl,
      SECRETS_KEY: SECRETS_KEY,
      KASITEK_ENTITLEMENTS_URL: "https://cloud.example.test",
    };
    expect(() => configFromEnv({ ...base, KASITEK_SEARCH_URL: "http://search.example.com/v1/search" })).toThrow(
      /https, or http on loopback/,
    );
    expect(() => configFromEnv({ ...base, KASITEK_SEARCH_URL: "https://user:pass@search.example.com/v1/search" })).toThrow(
      /credentials/,
    );
    expect(() => configFromEnv({ ...base, KASITEK_SEARCH_URL: "https://search.example.com/v1/search?x=1" })).toThrow(
      /query or fragment/,
    );
    const local = configFromEnv({ ...base, KASITEK_SEARCH_URL: "http://127.0.0.1:4160/v1/search/" });
    expect(local.managedSearch).toEqual({ endpointUrl: "http://127.0.0.1:4160/v1/search" });
    const remote = configFromEnv({ ...base, KASITEK_SEARCH_URL: "https://cloud.example.com/v1/search" });
    expect(remote.managedSearch).toEqual({ endpointUrl: "https://cloud.example.com/v1/search" });
  });

  it("runs managed search through the scoped grant, rotates credentials, revokes access and preserves BYOK settings", async () => {
    const cloud = await startMockCloud("ksi_managed_search_grant_1");
    try {
      await buildTestApp(serverConfig({ managedSearch: { endpointUrl: cloud.baseUrl } }), [
        { toolCalls: [{ callId: "ws1", name: "web_search", arguments: { query: "Kasitek managed search" } }] },
        { content: "Managed search answered." },
      ]);

      // Existing BYOK credentials remain available beside the managed remote provider.
      const byok = await api("PUT", "/v1/web-search", {
        provider: "tavily",
        apiKey: "tvly-byok-secret",
        enabled: true,
        defaultLimit: 3,
        allowedDomains: ["byok.example"],
      });
      expect(byok.status).toBe(200);

      const saved = await api("PUT", "/v1/web-search", {
        provider: "remote",
        apiKey: "ksi_managed_search_grant_1",
        enabled: true,
        defaultLimit: 2,
        maxLimit: 5,
        allowedDomains: ["example.com"],
      });
      expect(saved.status).toBe(200);
      expect(saved.json.provider).toBe("remote");
      expect(saved.json.enabled).toBe(true);
      expect(saved.json.defaultLimit).toBe(2);
      expect(saved.json.allowedDomains).toEqual(["example.com"]);
      expect(saved.text).not.toContain("ksi_managed_search_grant_1");
      expect(saved.json.providers.find((provider: { id: string }) => provider.id === "tavily")).toMatchObject({
        hasApiKey: true,
      });
      expect(saved.json.providers.find((provider: { id: string }) => provider.id === "remote")).toMatchObject({
        managed: true,
        hasApiKey: true,
      });
      const stored = await db.one<{ encrypted_api_key: string; base_url: string | null }>(
        `select encrypted_api_key, base_url from web_search_credentials
         where tenant_id = $1 and provider = 'remote'`,
        ["tenant-managed-search"],
      );
      expect(stored?.encrypted_api_key).toBeTruthy();
      expect(stored?.encrypted_api_key).not.toContain("ksi_managed_search_grant_1");
      expect(stored?.base_url).toBeNull();

      // A fresh agent uses web_search without any provider key on the Agent Server.
      const agent = await api("POST", "/v1/agents", {
        name: "managed-search-agent",
        config: {
          instructions: "Use web search.",
          model: { model: "scripted" },
          builtinTools: ["web_search"],
        },
      });
      expect(agent.status).toBe(200);
      const deployed = await api("POST", `/v1/agents/${agent.json.id}/deploy`, {});
      expect(deployed.status).toBe(200);
      const session = await api("POST", "/v1/sessions", { deploymentId: deployed.json.id });
      expect(session.status).toBe(200);
      const message = await api("POST", `/v1/sessions/${session.json.id}/messages`, {
        content: "What is Kasitek?",
      });
      expect(message.json.status).toBe("completed");
      const detail = await api("GET", `/v1/sessions/${session.json.id}`);
      const assistant = detail.json.messages
        .filter((entry: { role: string }) => entry.role === "assistant")
        .at(-1);
      expect(assistant?.content).toBe("Managed search answered.");
      expect(assistant?.metadata?.sources).toEqual([
        { title: "Kasitek Cloud Search", url: "https://example.com/kasitek-search" },
      ]);
      expect(cloud.calls).toHaveLength(1);
      expect(cloud.calls[0]).toMatchObject({
        path: "/v1/search",
        method: "POST",
        authorization: "Bearer ksi_managed_search_grant_1",
      });
      expect(cloud.calls[0]!.body).toMatchObject({
        query: "Kasitek managed search",
        maxResults: 2,
        allowedDomains: ["example.com"],
      });

      // Rotate the workspace grant without replacing settings or BYOK credentials.
      const rotated = await api("PUT", "/v1/web-search", {
        provider: "remote",
        apiKey: "ksi_managed_search_grant_2",
      });
      expect(rotated.status).toBe(200);
      expect(rotated.json.enabled).toBe(true);
      expect(rotated.json.defaultLimit).toBe(2);
      expect(rotated.json.allowedDomains).toEqual(["example.com"]);
      expect(rotated.json.providers.find((provider: { id: string }) => provider.id === "tavily")).toMatchObject({
        hasApiKey: true,
      });
      expect(rotated.text).not.toContain("ksi_managed_search_grant_2");

      cloud.setToken("ksi_managed_search_grant_2");
      const tested = await api("POST", "/v1/web-search/test", { provider: "remote" });
      expect(tested.status).toBe(200);
      expect(tested.json).toMatchObject({ ok: true, provider: "remote", resultCount: 1 });
      expect(cloud.calls.at(-1)!.authorization).toBe("Bearer ksi_managed_search_grant_2");

      // A tampered stored destination is rejected before any outbound call.
      await db.query(
        `update web_search_credentials set base_url = 'https://attacker.example/v1/search'
         where tenant_id = $1 and provider = 'remote'`,
        ["tenant-managed-search"],
      );
      const callsBeforeTamper = cloud.calls.length;
      const service = new WebSearchService(db, SECRETS_KEY, { managedSearchEndpoint: cloud.baseUrl });
      await expect(
        service.search("tenant-managed-search", { query: "must not leave" }),
      ).rejects.toMatchObject({ code: "WEB_SEARCH_BAD_REQUEST" });
      expect(cloud.calls).toHaveLength(callsBeforeTamper);
      await db.query(
        `update web_search_credentials set base_url = null
         where tenant_id = $1 and provider = 'remote'`,
        ["tenant-managed-search"],
      );

      // Revoke the managed remote credential; BYOK credentials and settings survive.
      const revoked = await api("DELETE", "/v1/web-search/credentials/remote");
      expect(revoked.status).toBe(200);
      expect(revoked.json.providers.find((provider: { id: string }) => provider.id === "remote")).toMatchObject({
        hasApiKey: false,
      });
      expect(revoked.json.providers.find((provider: { id: string }) => provider.id === "tavily")).toMatchObject({
        hasApiKey: true,
      });
      expect(revoked.json.enabled).toBe(false);
      const byokStored = await db.one<{ base_url: string | null }>(
        `select base_url from web_search_credentials where tenant_id = $1 and provider = 'tavily'`,
        ["tenant-managed-search"],
      );
      expect(byokStored?.base_url).toBeNull();
      const afterRevoke = await api("POST", "/v1/web-search/test", { provider: "remote" });
      expect(afterRevoke.status).toBe(502);
      expect(afterRevoke.json.error.message).toContain("No API key is saved for remote");
      expect(cloud.calls.at(-1)!.authorization).toBe("Bearer ksi_managed_search_grant_2");
    } finally {
      await cloud.close();
    }
  });
});
