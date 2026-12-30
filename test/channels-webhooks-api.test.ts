import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import {
  dispatchDueChannelOutboundDeliveries,
  enqueueChannelOutbound,
  processDueChannelInboundEvents,
} from "../packages/core/src/channels/index.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for channel webhook API tests");

const PUBLIC_BASE_URL = "https://agents.example.test";
const SCOPE = { "x-project-id": "project-a", "x-environment-id": "env-a" };
const APP_SECRET = "fixture-app-secret-value";
const ACCESS_TOKEN = "fixture-access-token-value";

let db: Database;
let app: FastifyInstance;

const baseConfig: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "deterministic", mode: "deterministic" },
  workerId: "channel-webhooks-api-worker",
  rateLimitPerMinute: 20_000,
  registrationMode: "invite",
  secretsKey: "channel-webhooks-api-test-secrets-key",
  publicBaseUrl: PUBLIC_BASE_URL,
};

function fixture<T = Record<string, any>>(name: string): T {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/channels/${name}.json`, import.meta.url), "utf8"),
  ) as T;
}

async function startApp() {
  if (app) await app.close();
  app = buildApp({
    db,
    config: baseConfig,
    modelFactory: createDeterministicModelFactory(),
  });
  await app.ready();
}

async function adminRequest(method: string, url: string, payload?: unknown) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: {
      authorization: "Bearer test-key",
      ...SCOPE,
      ...(method === "PATCH" || method === "POST" ? {} : {}),
    },
  });
  const contentType = String(response.headers["content-type"] ?? "");
  const body =
    contentType.includes("json") && response.body
      ? (JSON.parse(response.body) as Record<string, any>)
      : null;
  return { status: response.statusCode, headers: response.headers, body, raw: response.body };
}

async function webhookRequest(
  method: "GET" | "POST",
  channelId: string,
  options: { query?: string; rawBody?: string; headers?: Record<string, string> } = {},
) {
  const response = await app.inject({
    method,
    url: `/v1/webhooks/channels/${encodeURIComponent(channelId)}${options.query ?? ""}`,
    headers: {
      ...(options.rawBody !== undefined ? { "content-type": "application/json" } : {}),
      ...(options.headers ?? {}),
    },
    ...(options.rawBody !== undefined ? { payload: options.rawBody } : {}),
  });
  const contentType = String(response.headers["content-type"] ?? "");
  const body =
    contentType.includes("json") && response.body
      ? (JSON.parse(response.body) as Record<string, any>)
      : null;
  return { status: response.statusCode, headers: response.headers, body, raw: response.body };
}

function signedMeta(rawBody: string, secret = APP_SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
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
     values ('agent-a', 'tenant-a', 'Support agent', 'project-a', 'env-a')`,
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

async function createWhatsappChannel(): Promise<Record<string, any>> {
  const created = await adminRequest("POST", "/v1/agents/agent-a/channels", {
    kind: "whatsapp",
    name: "Support WhatsApp",
    config: {
      routing: { kind: "whatsapp", phoneNumberId: "123", apiVersion: "v24.0" },
    },
    credentials: { appSecret: APP_SECRET, accessToken: ACCESS_TOKEN },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body!.channel as Record<string, any>;
}

async function eventRows(channelId: string) {
  return db.query<{
    id: string;
    direction: string;
    event_kind: string;
    external_event_id: string | null;
    status: string;
    error_code: string | null;
  }>(
    `select id, direction, event_kind, external_event_id, status, error_code
     from channel_delivery_events
     where channel_id = $1
     order by created_at asc, id asc`,
    [channelId],
  );
}

beforeAll(() => {
  db = createDatabase(databaseUrl, 4);
});

beforeEach(async () => {
  if (app) await app.close();
  await migrate(db);
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
  await seedWorkspace();
  await startApp();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("channel messaging configuration and webhook API (Phase 2)", () => {
  it("configures BYO credentials write-only, rotates verify token and serves the Meta challenge", async () => {
    const created = await adminRequest("POST", "/v1/agents/agent-a/channels", {
      kind: "whatsapp",
      name: "Support WhatsApp",
      config: {
        routing: { kind: "whatsapp", phoneNumberId: "123", apiVersion: "v24.0" },
      },
      credentials: { appSecret: APP_SECRET, accessToken: ACCESS_TOKEN },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const channel = created.body!.channel;
    expect(created.body!.webhookVerifyToken).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(channel).toMatchObject({
      kind: "whatsapp",
      credentialsConfigured: true,
      webhookSecretConfigured: true,
      readiness: {
        ready: true,
        reason: null,
        credentialsConfigured: true,
      },
      credentialHints: {
        accessToken: "••••alue",
        appSecret: "••••alue",
      },
      webhookUrl: `${PUBLIC_BASE_URL}/v1/webhooks/channels/${channel.id}`,
      config: {
        allowedOrigins: [],
        routing: { kind: "whatsapp", phoneNumberId: "123", apiVersion: "v24.0" },
      },
    });
    expect(created.raw).not.toContain(APP_SECRET);
    expect(created.raw).not.toContain(ACCESS_TOKEN);

    const fetched = await adminRequest("GET", `/v1/channels/${channel.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body!.channel.webhookVerifyToken).toBeUndefined();
    expect(fetched.raw).not.toContain(APP_SECRET);
    expect(fetched.body!.channel.credentialHints).toEqual(channel.credentialHints);

    const firstToken = created.body!.webhookVerifyToken as string;
    const challenge = await webhookRequest(
      "GET",
      channel.id,
      {
        query:
          `?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(firstToken)}` +
          `&hub.challenge=${encodeURIComponent("challenge-one")}`,
      },
    );
    expect(challenge.status, challenge.raw).toBe(200);
    expect(String(challenge.headers["content-type"])).toContain("text/plain");
    expect(challenge.raw).toBe("challenge-one");

    const wrongChallenge = await webhookRequest(
      "GET",
      channel.id,
      {
        query:
          `?hub.mode=subscribe&hub.verify_token=wrong` +
          `&hub.challenge=challenge-one`,
      },
    );
    expect(wrongChallenge.status).toBe(403);

    const rotated = await adminRequest(
      "POST",
      `/v1/channels/${channel.id}/rotate-webhook-secret`,
      { revision: 1 },
    );
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
    expect(rotated.headers.etag).toBe('"2"');
    expect(rotated.body!.channel.revision).toBe(2);
    const secondToken = rotated.body!.webhookVerifyToken as string;
    expect(secondToken).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(secondToken).not.toBe(firstToken);
    expect(rotated.raw).not.toContain(APP_SECRET);
    expect(rotated.raw).not.toContain(ACCESS_TOKEN);

    const oldChallenge = await webhookRequest("GET", channel.id, {
      query:
        `?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(firstToken)}` +
        `&hub.challenge=old`,
    });
    expect(oldChallenge.status).toBe(403);
    const newChallenge = await webhookRequest("GET", channel.id, {
      query:
        `?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(secondToken)}` +
        `&hub.challenge=new`,
    });
    expect(newChallenge.status).toBe(200);
    expect(newChallenge.raw).toBe("new");

    // Telegram verifies the generated secret header and rejects Meta challenge GET.
    const telegram = await adminRequest("POST", "/v1/agents/agent-a/channels", {
      kind: "telegram",
      config: { routing: { kind: "telegram", botId: "123" } },
      credentials: { botToken: "123:fixture-bot-token" },
    });
    expect(telegram.status, JSON.stringify(telegram.body)).toBe(201);
    const telegramChannel = telegram.body!.channel;
    const telegramToken = telegram.body!.webhookVerifyToken as string;
    const telegramGet = await webhookRequest("GET", telegramChannel.id, {
      query: "?hub.mode=subscribe&hub.verify_token=x&hub.challenge=x",
    });
    expect(telegramGet.status).toBe(404);
    const telegramBody = JSON.stringify(fixture("telegram").update);
    const accepted = await webhookRequest("POST", telegramChannel.id, {
      rawBody: telegramBody,
      headers: { "x-telegram-bot-api-secret-token": telegramToken },
    });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body).toEqual({ received: true });
    const rejected = await webhookRequest("POST", telegramChannel.id, {
      rawBody: telegramBody,
      headers: { "x-telegram-bot-api-secret-token": "wrong-secret" },
    });
    expect(rejected.status).toBe(403);
    expect(await eventRows(telegramChannel.id)).toHaveLength(1);
  });

  it("verifies raw signatures before persistence, dedupes retries and handles echoes/receipts", async () => {
    const channel = await createWhatsappChannel();
    const { webhook } = fixture("whatsapp");
    const rawBody = JSON.stringify(webhook);

    const rejected = await webhookRequest("POST", channel.id, {
      rawBody,
      headers: { "x-hub-signature-256": signedMeta(rawBody, "wrong-secret") },
    });
    expect(rejected.status).toBe(403);
    expect(await eventRows(channel.id)).toHaveLength(0);
    const untouched = await adminRequest("GET", `/v1/channels/${channel.id}`);
    expect(untouched.body!.channel.lastEventAt).toBeNull();

    // A correctly signed payload whose provider asset does not match routing is rejected.
    const foreignRaw = rawBody.replaceAll('"123"', '"999"');
    const foreign = await webhookRequest("POST", channel.id, {
      rawBody: foreignRaw,
      headers: { "x-hub-signature-256": signedMeta(foreignRaw) },
    });
    expect(foreign.status).toBe(403);
    expect(await eventRows(channel.id)).toHaveLength(0);

    // A correctly signed but malformed JSON body is rejected before persistence.
    const malformedRaw = '{"object":';
    const malformed = await webhookRequest("POST", channel.id, {
      rawBody: malformedRaw,
      headers: { "x-hub-signature-256": signedMeta(malformedRaw) },
    });
    expect(malformed.status).toBe(400);
    expect(await eventRows(channel.id)).toHaveLength(0);

    const accepted = await webhookRequest("POST", channel.id, {
      rawBody,
      headers: { "x-hub-signature-256": signedMeta(rawBody) },
    });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body).toEqual({ received: true });
    const rows = await eventRows(channel.id);
    expect(rows).toHaveLength(7);
    expect(rows.filter((row) => row.event_kind === "message" && row.error_code === null)).toHaveLength(3);
    expect(rows.filter((row) => row.error_code === "ECHO")).toHaveLength(1);
    expect(rows.filter((row) => row.event_kind === "receipt")).toHaveLength(3);
    const afterFirst = await adminRequest("GET", `/v1/channels/${channel.id}`);
    expect(afterFirst.body!.channel.lastEventAt).toBeTruthy();

    // Provider retry of the exact same payload is acknowledged without new work.
    const duplicate = await webhookRequest("POST", channel.id, {
      rawBody,
      headers: { "x-hub-signature-256": signedMeta(rawBody) },
    });
    expect(duplicate.status).toBe(200);
    expect(await eventRows(channel.id)).toHaveLength(7);
  });

  it("processes acknowledged events after restart and recovers outbound sending with a fixture fetch", async () => {
    const channel = await createWhatsappChannel();
    const { webhook } = fixture("whatsapp");
    const rawBody = JSON.stringify(webhook);
    const accepted = await webhookRequest("POST", channel.id, {
      rawBody,
      headers: { "x-hub-signature-256": signedMeta(rawBody) },
    });
    expect(accepted.status).toBe(200);

    // Simulated restart: a new app instance still dedupes the provider retry.
    await startApp();
    const duplicate = await webhookRequest("POST", channel.id, {
      rawBody,
      headers: { "x-hub-signature-256": signedMeta(rawBody) },
    });
    expect(duplicate.status).toBe(200);
    expect(await eventRows(channel.id)).toHaveLength(7);

    // Acknowledging a webhook never executes the agent inline before the ACK.
    expect(
      await db.query(`select id from runs where tenant_id = 'tenant-a'`),
    ).toHaveLength(0);
    expect(
      await db.query(`select run_id from outbox_jobs where tenant_id = 'tenant-a'`),
    ).toHaveLength(0);

    // Durable pending inbound events survive acknowledgement and are queued later.
    const inbound = await processDueChannelInboundEvents(db, { limit: 10 });
    expect(inbound.queued).toBe(1);
    const runs = await db.query<{ id: string; status: string }>(
      `select id, status from runs where tenant_id = 'tenant-a'`,
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("queued");
    const jobs = await db.query<{ run_id: string }>(
      `select run_id from outbox_jobs where tenant_id = 'tenant-a'`,
    );
    expect(jobs).toEqual([{ run_id: runs[0]!.id }]);
    const queuedEvent = await db.one<{ status: string; run_id: string | null }>(
      `select status, run_id from channel_delivery_events
       where channel_id = $1 and direction = 'inbound' and status = 'queued'`,
      [channel.id],
    );
    expect(queuedEvent).toEqual({ status: "queued", run_id: runs[0]!.id });

    // Outbound delivery retries transient provider failures and recovers after restart.
    const enqueued = await enqueueChannelOutbound(db, {
      channelId: channel.id,
      tenantId: "tenant-a",
      deliveryKey: "webhook-api-test-reply-1",
      request: {
        assetId: "123",
        recipientId: "27820000001",
        text: "Fixture outbound reply",
      },
    });
    expect(enqueued.created).toBe(true);

    let sends = 0;
    const failingFetch: typeof fetch = async () => {
      sends += 1;
      return Response.json(
        { error: { code: 4, message: "rate limited" } },
        { status: 429, headers: { "retry-after": "1" } },
      );
    };
    const now = new Date(Date.now() + 60_000);
    const firstAttempt = await dispatchDueChannelOutboundDeliveries(db, {
      now,
      secretsKey: baseConfig.secretsKey,
      fetchImpl: failingFetch,
      baseBackoffMs: 10,
      maxBackoffMs: 1_000,
    });
    expect(sends).toBe(1);
    expect(firstAttempt.retrying).toBe(1);
    const retrying = await db.one<{ status: string; attempts: number }>(
      `select status, attempts from channel_delivery_events where id = $1`,
      [enqueued.event.id],
    );
    expect(retrying).toEqual({ status: "retrying", attempts: 1 });

    const successFetch: typeof fetch = async (input, init) => {
      sends += 1;
      expect(String(input)).toBe("https://graph.facebook.com/v24.0/123/messages");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toMatchObject({
        type: "text",
        text: { body: "Fixture outbound reply" },
        to: "27820000001",
      });
      return Response.json({ messages: [{ id: "wamid.fixture.out" }] });
    };
    const recovered = await dispatchDueChannelOutboundDeliveries(db, {
      now: new Date(now.getTime() + 5_000),
      secretsKey: baseConfig.secretsKey,
      fetchImpl: successFetch,
      baseBackoffMs: 10,
      maxBackoffMs: 1_000,
    });
    expect(sends).toBe(2);
    expect(recovered.sent).toBe(1);
    const sent = await db.one<{
      status: string;
      attempts: number;
      provider_message_id: string | null;
    }>(
      `select status, attempts, provider_message_id
       from channel_delivery_events where id = $1`,
      [enqueued.event.id],
    );
    expect(sent).toEqual({
      status: "sent",
      attempts: 2,
      provider_message_id: "wamid.fixture.out",
    });
    // A duplicate enqueue with the same stable key is a no-op.
    const duplicateEnqueue = await enqueueChannelOutbound(db, {
      channelId: channel.id,
      tenantId: "tenant-a",
      deliveryKey: "webhook-api-test-reply-1",
      request: {
        assetId: "123",
        recipientId: "27820000001",
        text: "Fixture outbound reply",
      },
    });
    expect(duplicateEnqueue).toMatchObject({ created: false, duplicate: true });
  });
});
