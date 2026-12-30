import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for channel Meta OAuth tests");

const PUBLIC_BASE_URL = "https://agents.example.test";
const DEPLOY_APP_ID = "deploy-meta-app-1";
const DEPLOY_APP_SECRET = "deploy-meta-secret-1";
const DEPLOY_CONFIG_ID = "deploy-signup-cfg-1";
const DEPLOY_VERIFY_TOKEN = "deploy-verify-token-1";

const WS_APP_ID = "ws-meta-app-2";
const WS_APP_SECRET = "ws-meta-secret-2";
const WS_CONFIG_ID = "ws-signup-cfg-2";

const SCOPE_A = { "x-project-id": "project-a", "x-environment-id": "env-a" };

let db: Database;
let app: FastifyInstance | undefined;

function signedMeta(rawBody: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

function makeMockMetaFetch(options: {
  exchangeToken?: string;
  wabaId?: string;
  phoneNumberId?: string;
  displayPhone?: string;
  verifiedName?: string;
  calls?: string[];
}): typeof fetch {
  const token = options.exchangeToken ?? "meta-user-token-xyz";
  const wabaId = options.wabaId ?? "waba-1001";
  const phoneNumberId = options.phoneNumberId ?? "999888777";
  const displayPhone = options.displayPhone ?? "+1 555-0100";
  const verifiedName = options.verifiedName ?? "Acme Support";
  return (async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    options.calls?.push(`${init?.method ?? "GET"} ${url.split("?")[0]}`);
    const respond = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (url.includes("/oauth/access_token")) {
      return respond({ access_token: token, token_type: "bearer" });
    }
    if (url.includes("/debug_token")) {
      return respond({
        data: {
          granular_scopes: [
            { scope: "whatsapp_business_management", target_ids: [wabaId] },
          ],
        },
      });
    }
    if (url.includes(`/${wabaId}/phone_numbers`)) {
      return respond({
        data: [{ id: phoneNumberId, display_phone_number: displayPhone, verified_name: verifiedName }],
      });
    }
    if (url.includes(`/${wabaId}/subscribed_apps`)) {
      return respond({ success: true });
    }
    if (url.includes(`/${phoneNumberId}`)) {
      return respond({
        id: phoneNumberId,
        display_phone_number: displayPhone,
        verified_name: verifiedName,
      });
    }
    return respond({ error: { message: `Unexpected Graph request: ${url}` } }, 404);
  }) as typeof fetch;
}

function makeConfig(meta?: {
  clientId: string;
  clientSecret: string;
  embeddedSignupConfigId?: string;
  webhookVerifyToken?: string;
}): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { apiKey: "", model: "deterministic", mode: "deterministic" },
    workerId: "channels-meta-oauth-worker",
    rateLimitPerMinute: 20_000,
    registrationMode: "invite",
    secretsKey: "channels-meta-oauth-secrets-key",
    publicBaseUrl: PUBLIC_BASE_URL,
    mcp: {
      enabled: true,
      catalogueEnabled: true,
      allowPrivateUrls: true,
      requestTimeoutMs: 5_000,
      maxConnectionsPerTenant: 20,
      discoveryCacheTtlMs: 60_000,
      ...(meta ? { oauthApps: { meta } } : {}),
    },
  };
}

async function seedWorkspace() {
  await db.query(
    `insert into projects(id, tenant_id, name) values ('project-a', 'tenant-a', 'Project A')`,
  );
  await db.query(
    `insert into environments(id, tenant_id, project_id, name)
     values ('env-a', 'tenant-a', 'project-a', 'Live')`,
  );
  await db.query(
    `insert into agents(id, tenant_id, name, project_id, environment_id)
     values ('agent-a', 'tenant-a', 'Support Agent', 'project-a', 'env-a')`,
  );
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash, published)
     values ('version-a', 'agent-a', 1, '{"instructions":"help"}', 'hash-a', true)`,
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
     values ('deployment-a', 'tenant-a', 'agent-a', 'version-a', 'Live', 'project-a', 'env-a')`,
  );
  await db.query(
    `insert into environment_pointers(
       id, tenant_id, project_id, environment_id, agent_id, deployment_id, revision
     ) values ('pointer-a', 'tenant-a', 'project-a', 'env-a', 'agent-a', 'deployment-a', 1)`,
  );
}

async function api(
  method: string,
  url: string,
  options: { payload?: unknown; key?: string; headers?: Record<string, string> } = {},
) {
  const response = await app!.inject({
    method: method as never,
    url,
    ...(options.payload !== undefined ? { payload: options.payload as object } : {}),
    headers: {
      authorization: `Bearer ${options.key ?? "test-key"}`,
      ...SCOPE_A,
      ...(options.headers ?? {}),
    },
  });
  const ct = String(response.headers["content-type"] ?? "");
  const body =
    ct.includes("json") && response.body ? (JSON.parse(response.body) as Record<string, any>) : null;
  return { status: response.statusCode, body, raw: response.body };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) {
    await app.close();
    app = undefined;
  }
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-a",
    apiKey: "test-key",
    role: "admin",
  });
  await seedWorkspace();
});

afterAll(async () => {
  if (app) await app.close();
  await db.pool.end();
});

describe("Meta OAuth app, Embedded Signup, workspace channels and app-level webhooks", () => {
  it("lists workspace channels with agentName and enforces tenant/project scoping", async () => {
    app = buildApp({
      db,
      config: makeConfig(),
      modelFactory: createDeterministicModelFactory(),
    });
    await app.ready();

    await seedIdentity(db, {
      tenantId: "tenant-b",
      principalId: "principal-b",
      apiKey: "key-b",
      role: "admin",
    });
    await db.query(
      `insert into projects(id, tenant_id, name) values ('project-b', 'tenant-a', 'Project B')`,
    );
    await db.query(
      `insert into environments(id, tenant_id, project_id, name)
       values ('env-b', 'tenant-a', 'project-b', 'Live')`,
    );
    await db.query(
      `insert into agents(id, tenant_id, name, project_id, environment_id)
       values ('agent-b', 'tenant-a', 'Sales Agent', 'project-b', 'env-b')`,
    );

    const createdA = await api("POST", "/v1/agents/agent-a/channels", {
      payload: {
        kind: "website",
        name: "Site A",
        allowedOrigins: ["https://example.com"],
      },
    });
    expect(createdA.status, JSON.stringify(createdA.body)).toBe(201);

    const createdB = await app.inject({
      method: "POST",
      url: "/v1/agents/agent-b/channels",
      payload: { kind: "website", name: "Site B", allowedOrigins: ["https://sales.example.com"] },
      headers: {
        authorization: "Bearer test-key",
        "x-project-id": "project-b",
        "x-environment-id": "env-b",
      },
    });
    expect(createdB.statusCode, createdB.body).toBe(201);

    const listA = await api("GET", "/v1/channels");
    expect(listA.status).toBe(200);
    expect(listA.body!.channels).toHaveLength(2);
    expect(
      listA.body!.channels.map((ch: Record<string, any>) => ({
        name: ch.name,
        agentName: ch.agentName,
      })),
    ).toEqual([
      { name: "Site A", agentName: "Support Agent" },
      { name: "Site B", agentName: "Sales Agent" },
    ]);

    const tenantB = await app.inject({
      method: "GET",
      url: "/v1/channels",
      headers: { authorization: "Bearer key-b" },
    });
    expect(tenantB.statusCode).toBe(200);
    expect(JSON.parse(tenantB.body).channels).toEqual([]);
  });

  it("exposes Meta OAuth status in catalogue without leaking secrets and returns 409 when unconfigured", async () => {
    app = buildApp({
      db,
      config: makeConfig(),
      modelFactory: createDeterministicModelFactory(),
      metaFetch: makeMockMetaFetch({}),
    });
    await app.ready();

    const unconfigured = await api("GET", "/v1/channels/catalogue");
    expect(unconfigured.status).toBe(200);
    expect(unconfigured.body!.oauthApps.meta).toMatchObject({
      configured: false,
      source: "none",
      appId: null,
      embeddedSignupConfigId: null,
      embeddedSignupReady: false,
      webhookUrl: `${PUBLIC_BASE_URL}/v1/webhooks/meta/workspaces/tenant-a`,
    });

    const missingSignup = await api("POST", "/v1/agents/agent-a/channels/whatsapp/embedded-signup", {
      payload: { code: "oauth-code-1" },
    });
    expect(missingSignup.status).toBe(409);
    expect(missingSignup.body!.error.code).toBe("META_OAUTH_APP_NOT_CONFIGURED");
  });

  it("supports deployment Meta app signup, routing conflict checks, and app-level webhook dispatch", async () => {
    const calls: string[] = [];
    app = buildApp({
      db,
      config: makeConfig({
        clientId: DEPLOY_APP_ID,
        clientSecret: DEPLOY_APP_SECRET,
        embeddedSignupConfigId: DEPLOY_CONFIG_ID,
        webhookVerifyToken: DEPLOY_VERIFY_TOKEN,
      }),
      modelFactory: createDeterministicModelFactory(),
      metaFetch: makeMockMetaFetch({ phoneNumberId: "5551234", calls }),
    });
    await app.ready();

    const catalogue = await api("GET", "/v1/channels/catalogue");
    expect(catalogue.status).toBe(200);
    expect(catalogue.body!.oauthApps.meta).toMatchObject({
      configured: true,
      source: "deployment",
      appId: DEPLOY_APP_ID,
      embeddedSignupConfigId: DEPLOY_CONFIG_ID,
      embeddedSignupReady: true,
      webhookUrl: `${PUBLIC_BASE_URL}/v1/webhooks/meta`,
    });
    expect(JSON.stringify(catalogue.body)).not.toContain(DEPLOY_APP_SECRET);
    expect(JSON.stringify(catalogue.body)).not.toContain(DEPLOY_VERIFY_TOKEN);

    const signup = await api("POST", "/v1/agents/agent-a/channels/whatsapp/embedded-signup", {
      payload: { code: "code-123" },
    });
    expect(signup.status, JSON.stringify(signup.body)).toBe(201);
    const channel = signup.body!.channel as Record<string, any>;
    expect(channel).toMatchObject({
      kind: "whatsapp",
      name: "Acme Support",
      oauthAppSource: "deployment",
      credentialsConfigured: true,
      webhookSecretConfigured: true,
      webhookUrl: `${PUBLIC_BASE_URL}/v1/webhooks/meta`,
      config: {
        routing: { kind: "whatsapp", phoneNumberId: "5551234", apiVersion: "v24.0" },
      },
      readiness: { ready: true, reason: null },
    });
    expect(JSON.stringify(signup.body)).not.toContain("meta-user-token-xyz");
    expect(JSON.stringify(signup.body)).not.toContain(DEPLOY_APP_SECRET);
    expect(calls.some((c) => c.endsWith("/waba-1001/subscribed_apps"))).toBe(true);

    // Duplicate phone number on the same deployment Meta app returns 409 CHANNEL_ROUTING_CONFLICT.
    const conflict = await api("POST", "/v1/agents/agent-a/channels/whatsapp/embedded-signup", {
      payload: { code: "code-456", wabaId: "waba-1001", phoneNumberId: "5551234" },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body!.error.code).toBe("CHANNEL_ROUTING_CONFLICT");

    // Per-channel webhook secret rotation is rejected while bound to a Meta OAuth app.
    const rotate = await api("POST", `/v1/channels/${channel.id}/rotate-webhook-secret`, {
      payload: { revision: channel.revision },
    });
    expect(rotate.status).toBe(400);
    expect(rotate.body!.error.code).toBe("WEBHOOK_SECRET_MANAGED_BY_OAUTH_APP");

    // Hub challenge verification succeeds with deployment token and fails with wrong token.
    const badChallenge = await app.inject({
      method: "GET",
      url: "/v1/webhooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc123",
    });
    expect(badChallenge.statusCode).toBe(403);

    const okChallenge = await app.inject({
      method: "GET",
      url: `/v1/webhooks/meta?hub.mode=subscribe&hub.verify_token=${DEPLOY_VERIFY_TOKEN}&hub.challenge=abc123`,
    });
    expect(okChallenge.statusCode).toBe(200);
    expect(okChallenge.body).toBe("abc123");

    // Invalid signature rejected before parsing.
    const rawWebhook = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "waba-1001",
          changes: [
            {
              field: "messages",
              value: {
                metadata: { phone_number_id: "5551234" },
                messages: [
                  {
                    id: "wamid.1",
                    from: "15559990001",
                    timestamp: "1760000000",
                    type: "text",
                    text: { body: "Hello from Embedded Signup" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const badSig = await app.inject({
      method: "POST",
      url: "/v1/webhooks/meta",
      headers: { "content-type": "application/json", "x-hub-signature-256": signedMeta(rawWebhook, "wrong") },
      payload: rawWebhook,
    });
    expect(badSig.statusCode).toBe(403);

    // Valid signature routes inbound event to the matching channel durably.
    const okPost = await app.inject({
      method: "POST",
      url: "/v1/webhooks/meta",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signedMeta(rawWebhook, DEPLOY_APP_SECRET),
      },
      payload: rawWebhook,
    });
    expect(okPost.statusCode).toBe(200);
    const events = await db.query<{ external_event_id: string; direction: string }>(
      `select external_event_id, direction from channel_delivery_events where channel_id = $1`,
      [channel.id],
    );
    expect(events).toEqual([{ external_event_id: "wamid.1", direction: "inbound" }]);

    // Unmatched phone number IDs are acknowledged without recording events.
    const unmatchedRaw = rawWebhook.replace("5551234", "0000000").replace("wamid.1", "wamid.2");
    const unmatched = await app.inject({
      method: "POST",
      url: "/v1/webhooks/meta",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signedMeta(unmatchedRaw, DEPLOY_APP_SECRET),
      },
      payload: unmatchedRaw,
    });
    expect(unmatched.statusCode).toBe(200);
    const afterUnmatched = await db.query(`select id from channel_delivery_events`);
    expect(afterUnmatched).toHaveLength(1);
  });

  it("prefers workspace Meta override and routes workspace webhook URL independently", async () => {
    app = buildApp({
      db,
      config: makeConfig({
        clientId: DEPLOY_APP_ID,
        clientSecret: DEPLOY_APP_SECRET,
        embeddedSignupConfigId: DEPLOY_CONFIG_ID,
        webhookVerifyToken: DEPLOY_VERIFY_TOKEN,
      }),
      modelFactory: createDeterministicModelFactory(),
      metaFetch: makeMockMetaFetch({ phoneNumberId: "7776665", verifiedName: "Workspace WA" }),
    });
    await app.ready();

    const override = await api("PUT", "/v1/mcp/oauth-apps/meta", {
      payload: {
        clientId: WS_APP_ID,
        clientSecret: WS_APP_SECRET,
        embeddedSignupConfigId: WS_CONFIG_ID,
      },
    });
    expect(override.status).toBe(200);
    expect(override.body!.webhookVerifyToken).toBeTruthy();
    const initialVerifyToken = override.body!.webhookVerifyToken as string;
    expect(override.body!.app).toMatchObject({
      family: "meta",
      category: "channels",
      source: "workspace",
      clientId: WS_APP_ID,
      embeddedSignupConfigId: WS_CONFIG_ID,
      webhookSecretConfigured: true,
      webhookUrl: `${PUBLIC_BASE_URL}/v1/webhooks/meta/workspaces/tenant-a`,
    });
    expect(JSON.stringify(override.body!.app)).not.toContain(WS_APP_SECRET);
    expect(JSON.stringify(override.body!.app)).not.toContain(initialVerifyToken);

    const signup = await api("POST", "/v1/agents/agent-a/channels/whatsapp/embedded-signup", {
      payload: { code: "ws-code-1" },
    });
    expect(signup.status).toBe(201);
    const channel = signup.body!.channel as Record<string, any>;
    expect(channel.oauthAppSource).toBe("workspace");
    expect(channel.webhookUrl).toBe(`${PUBLIC_BASE_URL}/v1/webhooks/meta/workspaces/tenant-a`);

    // Rotating verify token invalidates the previous token.
    const rotated = await api("POST", "/v1/mcp/oauth-apps/meta/rotate-webhook-secret");
    expect(rotated.status).toBe(200);
    const nextVerifyToken = rotated.body!.webhookVerifyToken as string;
    expect(nextVerifyToken).not.toBe(initialVerifyToken);

    const oldChallenge = await app.inject({
      method: "GET",
      url: `/v1/webhooks/meta/workspaces/tenant-a?hub.mode=subscribe&hub.verify_token=${initialVerifyToken}&hub.challenge=ch1`,
    });
    expect(oldChallenge.statusCode).toBe(403);

    const newChallenge = await app.inject({
      method: "GET",
      url: `/v1/webhooks/meta/workspaces/tenant-a?hub.mode=subscribe&hub.verify_token=${nextVerifyToken}&hub.challenge=ch1`,
    });
    expect(newChallenge.statusCode).toBe(200);
    expect(newChallenge.body).toBe("ch1");

    const rawWebhook = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "waba-1001",
          changes: [
            {
              field: "messages",
              value: {
                metadata: { phone_number_id: "7776665" },
                messages: [
                  {
                    id: "wamid.ws.1",
                    from: "15559990002",
                    timestamp: "1760000001",
                    type: "text",
                    text: { body: "Workspace webhook message" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const okPost = await app.inject({
      method: "POST",
      url: "/v1/webhooks/meta/workspaces/tenant-a",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signedMeta(rawWebhook, WS_APP_SECRET),
      },
      payload: rawWebhook,
    });
    expect(okPost.statusCode).toBe(200);
    const events = await db.query<{ external_event_id: string }>(
      `select external_event_id from channel_delivery_events where channel_id = $1`,
      [channel.id],
    );
    expect(events).toEqual([{ external_event_id: "wamid.ws.1" }]);
  });

  it("supports Facebook Messenger and Instagram DM 1-click OAuth, asset selection and webhook routing", async () => {
    const subscribedPaths: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/oauth/access_token")) {
        return new Response(JSON.stringify({ access_token: "fb-user-tok-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/me/accounts")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "page-101",
                name: "Acme Page",
                access_token: "page-secret-token-101",
                instagram_business_account: {
                  id: "ig-202",
                  username: "acme_hq",
                  name: "Acme IG",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/page-101/subscribed_apps") && init?.method === "POST") {
        subscribedPaths.push(url.split("?")[0]!);
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { message: `Unexpected: ${url}` } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    };

    app = buildApp({
      db,
      config: makeConfig({
        clientId: DEPLOY_APP_ID,
        clientSecret: DEPLOY_APP_SECRET,
        embeddedSignupConfigId: DEPLOY_CONFIG_ID,
        webhookVerifyToken: DEPLOY_VERIFY_TOKEN,
      }),
      modelFactory: createDeterministicModelFactory(),
      metaFetch: mockFetch,
    });
    await app.ready();

    const catalogue = await api("GET", "/v1/channels/catalogue");
    expect(catalogue.body!.oauthApps.meta).toMatchObject({
      oauthReady: true,
      oauthCallbackUrl: `${PUBLIC_BASE_URL}/v1/channels/meta/oauth/callback`,
    });

    // Facebook Messenger flow
    const fbStart = await api("POST", "/v1/agents/agent-a/channels/meta/oauth/start", {
      payload: { kind: "facebook" },
    });
    expect(fbStart.status).toBe(200);
    expect(fbStart.body!.authorizationUrl).toContain("https://www.facebook.com/v24.0/dialog/oauth");
    expect(fbStart.body!.authorizationUrl).toContain(encodeURIComponent(`${PUBLIC_BASE_URL}/v1/channels/meta/oauth/callback`));
    const fbState = fbStart.body!.state as string;

    const fbCallback = await app.inject({
      method: "GET",
      url: `/v1/channels/meta/oauth/callback?state=${encodeURIComponent(fbState)}&code=fb-code-1`,
    });
    expect(fbCallback.statusCode).toBe(200);
    expect(fbCallback.body).toContain("Facebook connected");

    const fbSession = await api("GET", `/v1/channels/meta/oauth/sessions/${encodeURIComponent(fbState)}`);
    expect(fbSession.status).toBe(200);
    expect(fbSession.body).toMatchObject({
      status: "ready",
      kind: "facebook",
      assets: [{ assetId: "page-101", pageId: "page-101", name: "Acme Page", alreadyConnected: false }],
    });
    expect(JSON.stringify(fbSession.body)).not.toContain("page-secret-token-101");
    expect(JSON.stringify(fbSession.body)).not.toContain("fb-user-tok-1");

    const fbSelected = await api("POST", `/v1/channels/meta/oauth/sessions/${encodeURIComponent(fbState)}/select`, {
      payload: { assetId: "page-101" },
    });
    expect(fbSelected.status).toBe(201);
    const fbChannel = fbSelected.body!.channel as Record<string, any>;
    expect(fbChannel).toMatchObject({
      kind: "facebook",
      name: "Acme Page",
      oauthAppSource: "deployment",
      credentialsConfigured: true,
      webhookUrl: `${PUBLIC_BASE_URL}/v1/webhooks/meta`,
    });

    // Instagram DM flow
    const igStart = await api("POST", "/v1/agents/agent-a/channels/meta/oauth/start", {
      payload: { kind: "instagram" },
    });
    const igState = igStart.body!.state as string;
    const igCallback = await app.inject({
      method: "GET",
      url: `/v1/channels/meta/oauth/callback?state=${encodeURIComponent(igState)}&code=ig-code-1`,
    });
    expect(igCallback.statusCode).toBe(200);

    const igSession = await api("GET", `/v1/channels/meta/oauth/sessions/${encodeURIComponent(igState)}`);
    expect(igSession.body!.assets).toEqual([
      {
        assetId: "ig-202",
        pageId: "page-101",
        name: "@acme_hq",
        subtitle: "Acme Page",
        alreadyConnected: false,
      },
    ]);
    expect(JSON.stringify(igSession.body)).not.toContain("page-secret-token-101");

    const igSelected = await api("POST", `/v1/channels/meta/oauth/sessions/${encodeURIComponent(igState)}/select`, {
      payload: { assetId: "ig-202" },
    });
    expect(igSelected.status).toBe(201);
    const igChannel = igSelected.body!.channel as Record<string, any>;
    expect(igChannel).toMatchObject({
      kind: "instagram",
      name: "@acme_hq",
      oauthAppSource: "deployment",
      credentialsConfigured: true,
    });
    expect(subscribedPaths).toHaveLength(2);

    // Duplicate Page on same Meta app returns 409 CHANNEL_ROUTING_CONFLICT
    const dupStart = await api("POST", "/v1/agents/agent-a/channels/meta/oauth/start", {
      payload: { kind: "facebook" },
    });
    const dupState = dupStart.body!.state as string;
    await app.inject({
      method: "GET",
      url: `/v1/channels/meta/oauth/callback?state=${encodeURIComponent(dupState)}&code=fb-code-2`,
    });
    const dupSession = await api("GET", `/v1/channels/meta/oauth/sessions/${encodeURIComponent(dupState)}`);
    expect(dupSession.body!.assets[0].alreadyConnected).toBe(true);
    const dupSelect = await api("POST", `/v1/channels/meta/oauth/sessions/${encodeURIComponent(dupState)}/select`, {
      payload: { assetId: "page-101" },
    });
    expect(dupSelect.status).toBe(409);
    expect(dupSelect.body!.error.code).toBe("CHANNEL_ROUTING_CONFLICT");

    // App-level webhook dispatches both Messenger and Instagram payloads to the right channel
    const pageWebhook = JSON.stringify({
      object: "page",
      entry: [
        {
          id: "page-101",
          messaging: [
            {
              sender: { id: "psid-1" },
              recipient: { id: "page-101" },
              timestamp: 1760000000000,
              message: { mid: "mid.fb.1", text: "Hi Messenger" },
            },
          ],
        },
      ],
    });
    const fbHookRes = await app.inject({
      method: "POST",
      url: "/v1/webhooks/meta",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signedMeta(pageWebhook, DEPLOY_APP_SECRET),
      },
      payload: pageWebhook,
    });
    expect(fbHookRes.statusCode).toBe(200);

    const igWebhook = JSON.stringify({
      object: "instagram",
      entry: [
        {
          id: "ig-202",
          messaging: [
            {
              sender: { id: "igsid-1" },
              recipient: { id: "ig-202" },
              timestamp: 1760000001000,
              message: { mid: "mid.ig.1", text: "Hi Instagram" },
            },
          ],
        },
      ],
    });
    const igHookRes = await app.inject({
      method: "POST",
      url: "/v1/webhooks/meta",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signedMeta(igWebhook, DEPLOY_APP_SECRET),
      },
      payload: igWebhook,
    });
    expect(igHookRes.statusCode).toBe(200);

    const fbEvents = await db.query(
      `select channel_id from channel_delivery_events where channel_id = $1`,
      [fbChannel.id],
    );
    const igEvents = await db.query(
      `select channel_id from channel_delivery_events where channel_id = $1`,
      [igChannel.id],
    );
    expect(fbEvents).toHaveLength(1);
    expect(igEvents).toHaveLength(1);
  });
});
