import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for conversation API tests");

const baseConfig: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "admin-key",
  tenantId: "tenant-a",
  principalId: "principal-admin",
  executionMode: "inline",
  model: { apiKey: "", model: "deterministic", mode: "deterministic" },
  workerId: "conversations-api-worker",
  rateLimitPerMinute: 20_000,
  registrationMode: "invite",
  secretsKey: "conversations-api-test-secrets-key-32chars",
  publicBaseUrl: "https://agents.example.test",
};

const scopeA = { "x-project-id": "project-a", "x-environment-id": "env-a" };
const scopeB = { "x-project-id": "project-b", "x-environment-id": "env-b" };
const scopeOtherTenant = { "x-project-id": "project-other", "x-environment-id": "env-other" };

let db: Database;
let app: FastifyInstance;
let baseNow: Date;

async function request(
  method: string,
  url: string,
  payload?: unknown,
  options: { key?: string | null; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.key !== null) headers.authorization = `Bearer ${options.key ?? "admin-key"}`;
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers,
  });
  const contentType = String(response.headers["content-type"] ?? "");
  const body =
    contentType.includes("json") && response.body
      ? (JSON.parse(response.body) as Record<string, any>)
      : null;
  return { status: response.statusCode, body, raw: response.body };
}

function minutesAgo(minutes: number): string {
  return new Date(baseNow.getTime() - minutes * 60_000).toISOString();
}

function secondsAfter(iso: string, seconds: number): string {
  return new Date(new Date(iso).getTime() + seconds * 1000).toISOString();
}

async function seedWorkspace() {
  await db.query(
    `insert into projects(id, tenant_id, name) values
       ('project-a', 'tenant-a', 'Project A'),
       ('project-b', 'tenant-a', 'Project B'),
       ('project-other', 'tenant-b', 'Tenant B Project')`,
  );
  await db.query(
    `insert into environments(id, tenant_id, project_id, name) values
       ('env-a', 'tenant-a', 'project-a', 'Live'),
       ('env-b', 'tenant-a', 'project-b', 'Live'),
       ('env-other', 'tenant-b', 'project-other', 'Live')`,
  );
  await db.query(
    `insert into agents(id, tenant_id, name, project_id, environment_id) values
       ('agent-a', 'tenant-a', 'Support agent', 'project-a', 'env-a'),
       ('agent-b', 'tenant-a', 'Sales agent', 'project-b', 'env-b'),
       ('agent-other', 'tenant-b', 'Other tenant agent', 'project-other', 'env-other')`,
  );
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash, published) values
       ('version-a', 'agent-a', 1, '{"instructions":"help"}', 'hash-a', true),
       ('version-b', 'agent-b', 1, '{"instructions":"sell"}', 'hash-b', true),
       ('version-other', 'agent-other', 1, '{"instructions":"other"}', 'hash-other', true)`,
  );
  await db.query(
    `insert into agent_channels(
       id, tenant_id, project_id, environment_id, agent_id, kind, name, status,
       public_key, revision, config_json
     ) values
       ('chan-web', 'tenant-a', 'project-a', 'env-a', 'agent-a', 'website', 'Website widget', 'active', 'wk_web', 1, '{}'::jsonb),
       ('chan-tg', 'tenant-a', 'project-a', 'env-a', 'agent-a', 'telegram', 'Support Telegram', 'active', 'wk_tg', 1, '{}'::jsonb),
       ('chan-fb', 'tenant-a', 'project-b', 'env-b', 'agent-b', 'facebook', 'Sales Messenger', 'active', 'wk_fb', 1, '{}'::jsonb),
       ('chan-other', 'tenant-b', 'project-other', 'env-other', 'agent-other', 'website', 'Other widget', 'active', 'wk_other', 1, '{}'::jsonb)`,
  );
}

async function seedConversation(input: {
  id: string;
  sessionId: string;
  channelId: string;
  agentId: string;
  tenantId?: string;
  peer: string;
  createdAt: string;
  lastMessageAt: string;
  status?: "active" | "paused_handoff";
}) {
  const tenantId = input.tenantId ?? "tenant-a";
  await db.query(
    `insert into sessions(
       session_id, tenant_id, kind, visibility, root_session_id, active_agent_id,
       origin, descriptor, created_at, updated_at, last_activity_at, head_sequence
     ) values ($1, $2, 'root', 'user', $1, $3, 'channel', '{}'::jsonb, $4, $4, $4, 0)`,
    [input.sessionId, tenantId, input.agentId, input.createdAt],
  );
  await db.query(
    `insert into channel_conversations(
       id, tenant_id, channel_id, external_peer_id, session_id, status,
       last_message_at, created_at, updated_at
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
    [
      input.id,
      tenantId,
      input.channelId,
      input.peer,
      input.sessionId,
      input.status ?? "active",
      input.lastMessageAt,
      input.createdAt,
    ],
  );
}

async function seedMessage(input: {
  sessionId: string;
  sequence: number;
  messageId: string;
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  createdAt: string;
  runId?: string | null;
  uiVisible?: boolean;
  toolCalls?: unknown[];
  agentId?: string;
  metadata?: Record<string, unknown>;
}) {
  const payload: Record<string, unknown> = {
    id: input.messageId,
    role: input.role,
    content: input.content,
  };
  if (input.toolCalls) payload.toolCalls = input.toolCalls;
  await db.query(
    `insert into session_transcript(
       session_id, sequence, message_id, run_id, agent_id, role, payload,
       ui_visible, include_in_context, metadata, created_at
     ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, true, $9::jsonb, $10)`,
    [
      input.sessionId,
      input.sequence,
      input.messageId,
      input.runId ?? null,
      input.agentId ?? null,
      input.role,
      JSON.stringify(payload),
      input.uiVisible !== false,
      JSON.stringify(input.metadata ?? {}),
      input.createdAt,
    ],
  );
}

async function seedRun(input: {
  id: string;
  sessionId: string;
  agentId: string;
  versionId: string;
  status: string;
  createdAt: string;
  agentVersion?: number;
  versionSource?: string;
  principalId?: string;
}) {
  await db.query(
    `insert into runs(
       id, tenant_id, principal_id, session_id, agent_id, agent_version_id,
       status, input, created_at, updated_at, agent_version, version_source
     ) values ($1, 'tenant-a', $2, $3, $4, $5, $6, '{}'::jsonb, $7, $7, $8, $9)`,
    [
      input.id,
      input.principalId ?? "channel-execution:chan-web",
      input.sessionId,
      input.agentId,
      input.versionId,
      input.status,
      input.createdAt,
      input.agentVersion ?? 1,
      input.versionSource ?? "active",
    ],
  );
}

async function seedCost(runId: string, agentId: string, costUsd: number, createdAt: string) {
  await db.query(
    `insert into usage_cost_records(
       id, tenant_id, run_id, agent_id, kind, model, provider, cost_usd, created_at
     ) values ($1, 'tenant-a', $2, $3, 'model', 'test-model', 'test-provider', $4, $5)`,
    [`cost_${runId}`, runId, agentId, costUsd, createdAt],
  );
}

async function seedDeliveryEvent(input: {
  id: string;
  tenantId?: string;
  channelId: string;
  conversationId: string;
  sessionId: string;
  runId?: string | null;
  direction: "inbound" | "outbound";
  eventKind?: "message" | "receipt";
  externalEventId?: string | null;
  deliveryKey?: string | null;
  payload: Record<string, unknown>;
  status: string;
  attempts?: number;
  createdAt: string;
  completedAt?: string | null;
  sentAt?: string | null;
  deliveredAt?: string | null;
  failedAt?: string | null;
  errorCode?: string | null;
  replyPart?: number;
}) {
  await db.query(
    `insert into channel_delivery_events(
       id, tenant_id, channel_id, conversation_id, session_id, run_id,
       direction, event_kind, external_event_id, delivery_key, reply_part,
       payload, status, attempts, max_attempts, next_attempt_at,
       error_code, completed_at, sent_at, delivered_at, failed_at, created_at, updated_at
     ) values (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10, $11,
       $12::jsonb, $13, $14, 5, $15,
       $16, $17, $18, $19, $20, $15, $15
     )`,
    [
      input.id,
      input.tenantId ?? "tenant-a",
      input.channelId,
      input.conversationId,
      input.sessionId,
      input.runId ?? null,
      input.direction,
      input.eventKind ?? "message",
      input.externalEventId ?? null,
      input.deliveryKey ?? null,
      input.replyPart ?? 0,
      JSON.stringify(input.payload),
      input.status,
      input.attempts ?? 0,
      input.createdAt,
      input.errorCode ?? null,
      input.completedAt ?? input.createdAt,
      input.sentAt ?? null,
      input.deliveredAt ?? null,
      input.failedAt ?? null,
    ],
  );
}

async function seedConversations() {
  const t20 = minutesAgo(20);
  const t15 = minutesAgo(15);
  const t10 = minutesAgo(10);
  const t5 = minutesAgo(5);
  const t1 = minutesAgo(1);

  // Website conversation on agent-a, successfully generated reply.
  await seedConversation({
    id: "cc_web",
    sessionId: "sess-web",
    channelId: "chan-web",
    agentId: "agent-a",
    peer: "peer-web-secret-123456",
    createdAt: t20,
    lastMessageAt: secondsAfter(t20, 5),
  });
  await seedRun({
    id: "run-web-1",
    sessionId: "sess-web",
    agentId: "agent-a",
    versionId: "version-a",
    status: "completed",
    createdAt: secondsAfter(t20, 1),
  });
  await seedMessage({
    sessionId: "sess-web",
    sequence: 1,
    messageId: "msg-web-1",
    role: "user",
    content: "Hi, do you ship internationally?",
    createdAt: t20,
    runId: "run-web-1",
    agentId: "agent-a",
  });
  await seedMessage({
    sessionId: "sess-web",
    sequence: 2,
    messageId: "msg-web-hidden",
    role: "tool",
    content: "internal tool output should never appear",
    createdAt: secondsAfter(t20, 1),
    runId: "run-web-1",
    uiVisible: false,
    agentId: "agent-a",
  });
  await seedMessage({
    sessionId: "sess-web",
    sequence: 3,
    messageId: "msg-web-2",
    role: "assistant",
    content: "Yes, we ship worldwide.",
    createdAt: secondsAfter(t20, 5),
    runId: "run-web-1",
    agentId: "agent-a",
  });
  await seedCost("run-web-1", "agent-a", 0.02, secondsAfter(t20, 5));

  // Telegram conversation on agent-a: generated reply failed to deliver.
  await seedConversation({
    id: "cc_tg_failed",
    sessionId: "sess-tg-1",
    channelId: "chan-tg",
    agentId: "agent-a",
    peer: "777",
    createdAt: t15,
    lastMessageAt: secondsAfter(t15, 4),
  });
  await seedRun({
    id: "run-tg-1",
    sessionId: "sess-tg-1",
    agentId: "agent-a",
    versionId: "version-a",
    status: "completed",
    createdAt: secondsAfter(t15, 1),
    principalId: "channel-execution:chan-tg",
  });
  await seedMessage({
    sessionId: "sess-tg-1",
    sequence: 1,
    messageId: "msg-tg1-1",
    role: "user",
    content: "My order is broken",
    createdAt: t15,
    runId: "run-tg-1",
    agentId: "agent-a",
  });
  await seedMessage({
    sessionId: "sess-tg-1",
    sequence: 2,
    messageId: "msg-tg1-2",
    role: "assistant",
    content: "Let me help.",
    createdAt: secondsAfter(t15, 4),
    runId: "run-tg-1",
    agentId: "agent-a",
  });
  await seedCost("run-tg-1", "agent-a", 0.03, secondsAfter(t15, 4));
  await seedDeliveryEvent({
    id: "cde_in_tg1",
    channelId: "chan-tg",
    conversationId: "cc_tg_failed",
    sessionId: "sess-tg-1",
    runId: "run-tg-1",
    direction: "inbound",
    externalEventId: "tg-evt-1",
    payload: {
      kind: "message",
      assetId: "12345",
      eventId: "tg-evt-1",
      externalConversationId: "777",
      senderId: "777",
      senderLabel: "Secret Customer Name",
      text: "My order is broken",
      attachments: [
        {
          kind: "image",
          mimeType: "image/png",
          fileName: "photo.png",
          url: "https://cdn.example/photo.png",
        },
        {
          kind: "document",
          fileName: "unsafe.html",
          url: "javascript:alert(1)",
        },
      ],
    },
    status: "completed",
    createdAt: t15,
  });
  await seedDeliveryEvent({
    id: "cde_out_tg1",
    channelId: "chan-tg",
    conversationId: "cc_tg_failed",
    sessionId: "sess-tg-1",
    runId: "run-tg-1",
    direction: "outbound",
    deliveryKey: "channel:chan-tg:run:run-tg-1:part:0",
    payload: { assetId: "12345", recipientId: "777", text: "Let me help." },
    status: "failed",
    attempts: 2,
    errorCode: "SEND_FAILED",
    createdAt: secondsAfter(t15, 4),
    failedAt: secondsAfter(t15, 5),
  });

  // Telegram conversation on agent-a: delivered reply.
  await seedConversation({
    id: "cc_tg_delivered",
    sessionId: "sess-tg-2",
    channelId: "chan-tg",
    agentId: "agent-a",
    peer: "888",
    createdAt: t10,
    lastMessageAt: secondsAfter(t10, 4),
  });
  await seedRun({
    id: "run-tg-2",
    sessionId: "sess-tg-2",
    agentId: "agent-a",
    versionId: "version-a",
    status: "completed",
    createdAt: secondsAfter(t10, 1),
    principalId: "channel-execution:chan-tg",
  });
  await seedMessage({
    sessionId: "sess-tg-2",
    sequence: 1,
    messageId: "msg-tg2-1",
    role: "user",
    content: "Thanks",
    createdAt: t10,
    runId: "run-tg-2",
    agentId: "agent-a",
  });
  await seedMessage({
    sessionId: "sess-tg-2",
    sequence: 2,
    messageId: "msg-tg2-2",
    role: "assistant",
    content: "You're welcome!",
    createdAt: secondsAfter(t10, 3),
    runId: "run-tg-2",
    agentId: "agent-a",
  });
  await seedCost("run-tg-2", "agent-a", 0.01, secondsAfter(t10, 3));
  await seedDeliveryEvent({
    id: "cde_out_tg2",
    channelId: "chan-tg",
    conversationId: "cc_tg_delivered",
    sessionId: "sess-tg-2",
    runId: "run-tg-2",
    direction: "outbound",
    deliveryKey: "channel:chan-tg:run:run-tg-2:part:0",
    payload: { assetId: "12345", recipientId: "888", text: "You're welcome!" },
    status: "delivered",
    attempts: 2,
    createdAt: secondsAfter(t10, 3),
    sentAt: secondsAfter(t10, 3),
    deliveredAt: secondsAfter(t10, 4),
    failedAt: secondsAfter(t10, 2),
  });
  // Duplicate provider receipt event must not create another transcript message.
  await seedDeliveryEvent({
    id: "cde_receipt_tg2",
    channelId: "chan-tg",
    conversationId: "cc_tg_delivered",
    sessionId: "sess-tg-2",
    runId: "run-tg-2",
    direction: "inbound",
    eventKind: "receipt",
    externalEventId: "tg-receipt-2",
    payload: { kind: "receipt", providerMessageId: "provider-msg-2", status: "delivered" },
    status: "completed",
    createdAt: secondsAfter(t10, 4),
  });

  // Facebook conversation in project-b on agent-b.
  await seedConversation({
    id: "cc_fb",
    sessionId: "sess-fb",
    channelId: "chan-fb",
    agentId: "agent-b",
    peer: "fb-peer-1",
    createdAt: t5,
    lastMessageAt: secondsAfter(t5, 2),
  });
  await seedRun({
    id: "run-fb-1",
    sessionId: "sess-fb",
    agentId: "agent-b",
    versionId: "version-b",
    status: "completed",
    createdAt: secondsAfter(t5, 1),
    principalId: "channel-execution:chan-fb",
  });
  await seedMessage({
    sessionId: "sess-fb",
    sequence: 1,
    messageId: "msg-fb-1",
    role: "user",
    content: "Pricing?",
    createdAt: t5,
    runId: "run-fb-1",
    agentId: "agent-b",
  });
  await seedMessage({
    sessionId: "sess-fb",
    sequence: 2,
    messageId: "msg-fb-2",
    role: "assistant",
    content: "Here are our prices.",
    createdAt: secondsAfter(t5, 2),
    runId: "run-fb-1",
    agentId: "agent-b",
  });
  await seedCost("run-fb-1", "agent-b", 0.04, secondsAfter(t5, 2));
  await seedDeliveryEvent({
    id: "cde_out_fb1",
    channelId: "chan-fb",
    conversationId: "cc_fb",
    sessionId: "sess-fb",
    runId: "run-fb-1",
    direction: "outbound",
    deliveryKey: "channel:chan-fb:run:run-fb-1:part:0",
    payload: { assetId: "fb-asset", recipientId: "fb-peer-1", text: "Here are our prices." },
    status: "sent",
    attempts: 1,
    createdAt: secondsAfter(t5, 2),
    sentAt: secondsAfter(t5, 2),
  });

  // Tenant-b conversation.
  await seedConversation({
    id: "cc_other",
    sessionId: "sess-other",
    channelId: "chan-other",
    agentId: "agent-other",
    tenantId: "tenant-b",
    peer: "other-peer",
    createdAt: t5,
    lastMessageAt: secondsAfter(t5, 2),
  });
  await seedRun({
    id: "run-other-1",
    sessionId: "sess-other",
    agentId: "agent-other",
    versionId: "version-other",
    status: "completed",
    createdAt: secondsAfter(t5, 1),
  });
  await seedMessage({
    sessionId: "sess-other",
    sequence: 1,
    messageId: "msg-other-1",
    role: "user",
    content: "Tenant B secret question",
    createdAt: t5,
    runId: "run-other-1",
    agentId: "agent-other",
  });

  // Website conversation on agent-a awaiting a response for less than five minutes,
  // with a failed run and no cost record to exercise incomplete cost coverage.
  await seedConversation({
    id: "cc_web_awaiting",
    sessionId: "sess-web-2",
    channelId: "chan-web",
    agentId: "agent-a",
    peer: "peer-web-awaiting",
    createdAt: t1,
    lastMessageAt: t1,
  });
  await seedRun({
    id: "run-web-2",
    sessionId: "sess-web-2",
    agentId: "agent-a",
    versionId: "version-a",
    status: "failed",
    createdAt: secondsAfter(t1, 1),
  });
  await seedMessage({
    sessionId: "sess-web-2",
    sequence: 1,
    messageId: "msg-web2-1",
    role: "user",
    content: "Anyone there?",
    createdAt: t1,
    runId: "run-web-2",
    agentId: "agent-a",
  });

  // A playground/internal session that must never appear in conversations.
  await db.query(
    `insert into sessions(
       session_id, tenant_id, kind, visibility, root_session_id, active_agent_id,
       origin, descriptor, created_at, updated_at
     ) values ('sess-playground', 'tenant-a', 'root', 'user', 'sess-playground', 'agent-a', 'api', '{}'::jsonb, $1, $1)`,
    [t1],
  );
  await seedMessage({
    sessionId: "sess-playground",
    sequence: 1,
    messageId: "msg-playground-1",
    role: "user",
    content: "Playground should not appear",
    createdAt: t1,
  });
}

beforeAll(() => {
  db = createDatabase(databaseUrl, 4);
});

beforeEach(async () => {
  if (app) await app.close();
  baseNow = new Date();
  await migrate(db);
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-admin",
    role: "admin",
    grants: ["*"],
    apiKey: "admin-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-reader",
    role: "user",
    grants: ["sessions:read"],
    apiKey: "reader-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-manager",
    role: "user",
    grants: ["sessions:read", "sessions:write", "runs:read"],
    apiKey: "manager-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-agents-only",
    role: "user",
    grants: ["agents:read", "agents:write"],
    apiKey: "agents-only-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Beta",
    principalId: "principal-b",
    role: "admin",
    grants: ["*"],
    apiKey: "tenant-b-key",
  });
  await seedWorkspace();
  await seedConversations();
  app = buildApp({
    db,
    config: baseConfig,
    modelFactory: createDeterministicModelFactory(),
  });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

function windowQuery(extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({
    from: new Date(baseNow.getTime() - 60 * 60_000).toISOString(),
    to: new Date(baseNow.getTime() + 60_000).toISOString(),
    ...extra,
  });
  return params.toString();
}

describe("conversation list and detail API", () => {
  it("lists only authorized channel conversations in scope with safe labels and filters", async () => {
    const response = await request("GET", `/v1/conversations?${windowQuery()}`, undefined, {
      key: "reader-key",
      headers: scopeA,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const ids = response.body!.conversations.map((item: any) => item.id);
    expect(ids).toEqual([
      "cc_web_awaiting",
      "cc_tg_delivered",
      "cc_tg_failed",
      "cc_web",
    ]);
    expect(ids).not.toContain("cc_fb");
    expect(ids).not.toContain("cc_other");
    const web = response.body!.conversations.find((item: any) => item.id === "cc_web");
    expect(web).toMatchObject({
      agentId: "agent-a",
      agentName: "Support agent",
      channelId: "chan-web",
      channelKind: "website",
      channelName: "Website widget",
      awaitingResponse: false,
      unanswered: false,
      flagged: false,
      reviewed: false,
      needsReview: true,
      archived: false,
      messageCount: 2,
    });
    expect(web.participantLabel).toMatch(/^Website visitor #[0-9a-f]{4}$/);
    expect(web.participantLabel).not.toContain("peer-web-secret-123456");
    expect(web.lastMessagePreview).toBe("Yes, we ship worldwide.");
    expect(response.body!.capabilities).toMatchObject({
      canRead: true,
      canManage: false,
      canInspectRuns: false,
    });

    const failed = response.body!.conversations.find((item: any) => item.id === "cc_tg_failed");
    expect(failed).toMatchObject({
      awaitingResponse: true,
      unanswered: true,
      failedDeliveryCount: 1,
      hasFailedDelivery: true,
    });
    const awaiting = response.body!.conversations.find(
      (item: any) => item.id === "cc_web_awaiting",
    );
    expect(awaiting).toMatchObject({ awaitingResponse: true, unanswered: false });

    const unanswered = await request(
      "GET",
      `/v1/conversations?${windowQuery({ unanswered: "true" })}`,
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(unanswered.body!.conversations.map((item: any) => item.id)).toEqual(["cc_tg_failed"]);

    const awaitingOnly = await request(
      "GET",
      `/v1/conversations?${windowQuery({ awaitingResponse: "true" })}`,
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(awaitingOnly.body!.conversations.map((item: any) => item.id)).toEqual([
      "cc_web_awaiting",
      "cc_tg_failed",
    ]);

    const failedOnly = await request(
      "GET",
      `/v1/conversations?${windowQuery({ deliveryFailed: "true" })}`,
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(failedOnly.body!.conversations.map((item: any) => item.id)).toEqual(["cc_tg_failed"]);

    const search = await request(
      "GET",
      `/v1/conversations?${windowQuery({ q: "ship internationally" })}`,
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(search.body!.conversations.map((item: any) => item.id)).toEqual(["cc_web"]);

    const hiddenSearch = await request(
      "GET",
      `/v1/conversations?${windowQuery({ q: "internal tool output" })}`,
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(hiddenSearch.body!.conversations).toEqual([]);

    const otherAgent = await request(
      "GET",
      `/v1/conversations?${windowQuery({ agentId: "agent-b" })}`,
      undefined,
      { key: "admin-key", headers: scopeB },
    );
    expect(otherAgent.body!.conversations.map((item: any) => item.id)).toEqual(["cc_fb"]);

    const otherChannel = await request(
      "GET",
      `/v1/conversations?${windowQuery({ channelKind: "telegram" })}`,
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(otherChannel.body!.conversations.map((item: any) => item.id)).toEqual([
      "cc_tg_delivered",
      "cc_tg_failed",
    ]);
  });

  it("paginates conversations without duplicates and rejects invalid cursors or ranges", async () => {
    const first = await request(
      "GET",
      `/v1/conversations?${windowQuery({ limit: "2" })}`,
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(first.status).toBe(200);
    expect(first.body!.conversations).toHaveLength(2);
    expect(first.body!.nextCursor).toEqual(expect.any(String));
    const second = await request(
      "GET",
      `/v1/conversations?${windowQuery({ limit: "2", cursor: first.body!.nextCursor })}`,
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(second.status).toBe(200);
    expect(second.body!.conversations).toHaveLength(2);
    expect(second.body!.nextCursor).toBeNull();
    const ids = [
      ...first.body!.conversations.map((item: any) => item.id),
      ...second.body!.conversations.map((item: any) => item.id),
    ];
    expect(new Set(ids).size).toBe(4);

    const invalidCursor = await request(
      "GET",
      `/v1/conversations?${windowQuery({ cursor: "not-a-cursor" })}`,
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(invalidCursor.status).toBe(400);
    expect(invalidCursor.body!.error.code).toBe("INVALID_CURSOR");

    const invalidRange = await request(
      "GET",
      `/v1/conversations?from=${encodeURIComponent(minutesAgo(1))}&to=${encodeURIComponent(minutesAgo(10))}`,
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(invalidRange.status).toBe(400);
    expect(invalidRange.body!.error.code).toBe("INVALID_DATE_RANGE");
  });

  it("enforces transcript permissions, tenant/project scope and run-link permission", async () => {
    const agentsOnly = await request("GET", `/v1/conversations?${windowQuery()}`, undefined, {
      key: "agents-only-key",
      headers: scopeA,
    });
    expect(agentsOnly.status).toBe(403);

    const detailAsReader = await request("GET", "/v1/conversations/cc_tg_failed", undefined, {
      key: "reader-key",
      headers: scopeA,
    });
    expect(detailAsReader.status).toBe(200);
    expect(detailAsReader.body!.conversation).toMatchObject({
      id: "cc_tg_failed",
      sessionId: "sess-tg-1",
      latestRunId: null,
      cost: {
        recordedUsd: 0.03,
        complete: true,
        runCount: 1,
        runsWithCost: 1,
      },
    });
    expect(detailAsReader.body!.conversation.capabilities).toMatchObject({
      canRead: true,
      canManage: false,
      canInspectRuns: false,
    });

    const detailAsManager = await request("GET", "/v1/conversations/cc_tg_failed", undefined, {
      key: "manager-key",
      headers: scopeA,
    });
    expect(detailAsManager.body!.conversation.latestRunId).toBe("run-tg-1");
    expect(detailAsManager.body!.conversation.capabilities).toMatchObject({
      canRead: true,
      canManage: true,
      canInspectRuns: true,
    });

    const crossProject = await request("GET", "/v1/conversations/cc_fb", undefined, {
      key: "admin-key",
      headers: scopeA,
    });
    expect(crossProject.status).toBe(404);
    const crossTenant = await request("GET", "/v1/conversations/cc_other", undefined, {
      key: "admin-key",
      headers: scopeA,
    });
    expect(crossTenant.status).toBe(404);
    const tenantBOwn = await request("GET", "/v1/conversations/cc_other", undefined, {
      key: "tenant-b-key",
      headers: scopeOtherTenant,
    });
    expect(tenantBOwn.status).toBe(200);
    expect(tenantBOwn.body!.conversation.id).toBe("cc_other");

    const readerPatch = await request(
      "PATCH",
      "/v1/conversations/cc_tg_failed/review",
      { flagged: true },
      { key: "reader-key", headers: scopeA },
    );
    expect(readerPatch.status).toBe(403);
    const readerArchive = await request(
      "POST",
      "/v1/conversations/cc_tg_failed/archive",
      {},
      { key: "reader-key", headers: scopeA },
    );
    expect(readerArchive.status).toBe(403);
  });

  it("returns customer-visible transcripts with delivery evidence, attachments and cursors", async () => {
    const messages = await request(
      "GET",
      "/v1/conversations/cc_tg_failed/messages",
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(messages.status, JSON.stringify(messages.body)).toBe(200);
    expect(messages.body!.messages).toHaveLength(2);
    const [userMessage, assistantMessage] = messages.body!.messages;
    expect(userMessage).toMatchObject({
      id: "msg-tg1-1",
      role: "user",
      content: "My order is broken",
      runId: null,
      delivery: null,
    });
    expect(userMessage.attachments).toEqual([
      {
        kind: "image",
        mimeType: "image/png",
        fileName: "photo.png",
        url: "https://cdn.example/photo.png",
        supported: true,
      },
      {
        kind: "document",
        mimeType: null,
        fileName: "unsafe.html",
        url: null,
        supported: true,
      },
    ]);
    expect(assistantMessage).toMatchObject({
      id: "msg-tg1-2",
      role: "assistant",
      content: "Let me help.",
      runId: null,
      agentVersion: 1,
      versionSource: "active",
      delivery: {
        status: "failed",
        evidence: "delivery_events",
        attempts: 2,
        errorCode: "SEND_FAILED",
      },
    });
    expect(JSON.stringify(messages.body)).not.toContain("internal tool output");
    expect(JSON.stringify(messages.body)).not.toContain("Secret Customer Name");

    const managerMessages = await request(
      "GET",
      "/v1/conversations/cc_tg_failed/messages",
      undefined,
      { key: "manager-key", headers: scopeA },
    );
    expect(managerMessages.body!.messages[1].runId).toBe("run-tg-1");

    const websiteMessages = await request(
      "GET",
      "/v1/conversations/cc_web/messages",
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(websiteMessages.body!.messages).toHaveLength(2);
    expect(websiteMessages.body!.messages[1].delivery).toMatchObject({
      status: "generated",
      evidence: "run_state",
    });
    expect(JSON.stringify(websiteMessages.body)).not.toContain("internal tool output");

    const deliveredMessages = await request(
      "GET",
      "/v1/conversations/cc_tg_delivered/messages",
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(deliveredMessages.body!.messages).toHaveLength(2);
    expect(deliveredMessages.body!.messages[1].delivery).toMatchObject({
      status: "delivered",
      evidence: "delivery_events",
      attempts: 2,
      failedAt: expect.any(String),
    });

    const firstPage = await request(
      "GET",
      "/v1/conversations/cc_tg_delivered/messages?limit=1",
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(firstPage.body!.messages.map((message: any) => message.id)).toEqual(["msg-tg2-2"]);
    expect(firstPage.body!.hasMore).toBe(true);
    expect(firstPage.body!.nextCursor).toBe("2");
    const olderPage = await request(
      "GET",
      "/v1/conversations/cc_tg_delivered/messages?limit=1&before=2",
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(olderPage.body!.messages.map((message: any) => message.id)).toEqual(["msg-tg2-1"]);
    expect(olderPage.body!.hasMore).toBe(false);
    const newerPage = await request(
      "GET",
      "/v1/conversations/cc_tg_delivered/messages?after=1",
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(newerPage.body!.messages.map((message: any) => message.id)).toEqual(["msg-tg2-2"]);
    const invalidCursor = await request(
      "GET",
      "/v1/conversations/cc_tg_delivered/messages?before=bad",
      undefined,
      { key: "reader-key", headers: scopeA },
    );
    expect(invalidCursor.status).toBe(400);

    const denied = await request(
      "GET",
      "/v1/conversations/cc_tg_failed/messages",
      undefined,
      { key: "agents-only-key", headers: scopeA },
    );
    expect(denied.status).toBe(403);
  });

  it("reports scoped analytics with shared filters, honest coverage and drill-down links", async () => {
    const response = await request(
      "GET",
      `/v1/conversations/analytics?${windowQuery({ groupBy: "hour" })}`,
      undefined,
      { key: "manager-key", headers: scopeA },
    );
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const body = response.body!;
    expect(body.metrics).toMatchObject({
      conversations: 4,
      newConversations: 4,
      messages: { total: 7, inbound: 4, outbound: 3 },
      knownChannelParticipants: 4,
      medianFirstResponseMs: 4000,
      firstResponseSamples: 2,
      awaitingResponse: 2,
      unanswered: 1,
      failedDeliveries: 1,
      flagged: 0,
      needsReview: 4,
    });
    expect(body.metrics.cost).toMatchObject({
      recordedUsd: 0.06,
      applicableConversations: 4,
      conversationsWithCost: 3,
      runsInWindow: 4,
      runsWithCostRecords: 3,
      complete: false,
    });
    expect(body.metrics.cost.averageUsd).toBeCloseTo(0.015, 6);
    expect(body.range).toMatchObject({ timezone: "UTC", groupBy: "hour" });
    expect(body.unansweredThresholdMs).toBe(300000);
    expect(body.coverage.cost.complete).toBe(false);
    expect(body.coverage.firstResponse.samples).toBe(2);
    expect(body.coverage.receipts).toContain("Website replies");

    const trendNew = body.trend.reduce((sum: number, item: any) => sum + item.newConversations, 0);
    const trendMessages = body.trend.reduce((sum: number, item: any) => sum + item.messages, 0);
    expect(trendNew).toBe(4);
    expect(trendMessages).toBe(7);
    const channelConversations = body.channels.reduce(
      (sum: number, item: any) => sum + item.conversations,
      0,
    );
    const channelMessages = body.channels.reduce((sum: number, item: any) => sum + item.messages, 0);
    expect(channelConversations).toBe(4);
    expect(channelMessages).toBe(7);
    expect(body.channels.find((item: any) => item.channelKind === "telegram")).toMatchObject({
      conversations: 2,
      messages: 4,
      awaitingResponse: 1,
      unanswered: 1,
    });
    expect(body.agents).toEqual([
      {
        agentId: "agent-a",
        agentName: "Support agent",
        conversations: 4,
        messages: 7,
        awaitingResponse: 2,
        unanswered: 1,
        failedDeliveries: 1,
      },
    ]);
    expect(body.busyPeriods.byWeekday.reduce((sum: number, item: any) => sum + item.messages, 0)).toBe(7);
    expect(body.busyPeriods.byHour.reduce((sum: number, item: any) => sum + item.messages, 0)).toBe(7);
    expect(body.attentionConversations.map((item: any) => item.id)).toEqual([
      "cc_web_awaiting",
      "cc_tg_failed",
    ]);

    const filtered = await request(
      "GET",
      `/v1/conversations/analytics?${windowQuery({ channelKind: "telegram" })}`,
      undefined,
      { key: "manager-key", headers: scopeA },
    );
    expect(filtered.body!.metrics.conversations).toBe(2);
    expect(filtered.body!.metrics.messages.total).toBe(4);
    expect(filtered.body!.metrics.failedDeliveries).toBe(1);

    const narrower = await request(
      "GET",
      `/v1/conversations/analytics?${new URLSearchParams({
        from: minutesAgo(12),
        to: new Date(baseNow.getTime() + 60_000).toISOString(),
      })}`,
      undefined,
      { key: "manager-key", headers: scopeA },
    );
    expect(narrower.body!.metrics.conversations).toBe(2);
    expect(narrower.body!.metrics.messages.total).toBe(3);
    expect(narrower.body!.metrics.cost.recordedUsd).toBe(0.01);

    const denied = await request("GET", `/v1/conversations/analytics?${windowQuery()}`, undefined, {
      key: "agents-only-key",
      headers: scopeA,
    });
    expect(denied.status).toBe(403);
  });

  it("flags, reviews, archives and reopens conversations with audit and activity semantics", async () => {
    const eventsBefore = await db.one<{ count: string }>(
      `select count(*)::text as count from channel_delivery_events where conversation_id = 'cc_tg_delivered'`,
    );
    const review = await request(
      "PATCH",
      "/v1/conversations/cc_tg_delivered/review",
      { flagged: true, reviewed: true },
      { key: "manager-key", headers: scopeA },
    );
    expect(review.status, JSON.stringify(review.body)).toBe(200);
    expect(review.body!.conversation).toMatchObject({
      id: "cc_tg_delivered",
      flagged: true,
      flaggedBy: "principal-manager",
      reviewed: true,
      reviewedBy: "principal-manager",
      needsReview: false,
      archived: false,
    });
    expect(review.body!.conversation.reviewedAt).toEqual(expect.any(String));
    expect(review.body!.conversation.flaggedAt).toEqual(expect.any(String));

    const flaggedList = await request(
      "GET",
      `/v1/conversations?${windowQuery({ flagged: "true" })}`,
      undefined,
      { key: "manager-key", headers: scopeA },
    );
    expect(flaggedList.body!.conversations.map((item: any) => item.id)).toEqual([
      "cc_tg_delivered",
    ]);
    const reviewedList = await request(
      "GET",
      `/v1/conversations?${windowQuery({ review: "reviewed" })}`,
      undefined,
      { key: "manager-key", headers: scopeA },
    );
    expect(reviewedList.body!.conversations.map((item: any) => item.id)).toEqual([
      "cc_tg_delivered",
    ]);
    const needsReviewList = await request(
      "GET",
      `/v1/conversations?${windowQuery({ review: "needs_review" })}`,
      undefined,
      { key: "manager-key", headers: scopeA },
    );
    expect(needsReviewList.body!.conversations.map((item: any) => item.id)).not.toContain(
      "cc_tg_delivered",
    );

    const archive = await request(
      "POST",
      "/v1/conversations/cc_tg_delivered/archive",
      {},
      { key: "manager-key", headers: scopeA },
    );
    expect(archive.status).toBe(200);
    expect(archive.body!.conversation).toMatchObject({
      archived: true,
      archivedBy: "principal-manager",
    });
    const sessionRow = await db.one<{ archived_at: Date | null }>(
      `select archived_at from sessions where session_id = 'sess-tg-2'`,
    );
    expect(sessionRow?.archived_at).toBeNull();
    const statusRow = await db.one<{ status: string }>(
      `select status from channel_conversations where id = 'cc_tg_delivered'`,
    );
    expect(statusRow?.status).toBe("active");
    const eventsAfter = await db.one<{ count: string }>(
      `select count(*)::text as count from channel_delivery_events where conversation_id = 'cc_tg_delivered'`,
    );
    expect(eventsAfter?.count).toBe(eventsBefore?.count);

    const activeList = await request(
      "GET",
      `/v1/conversations?${windowQuery()}`,
      undefined,
      { key: "manager-key", headers: scopeA },
    );
    expect(activeList.body!.conversations.map((item: any) => item.id)).not.toContain(
      "cc_tg_delivered",
    );
    const archivedList = await request(
      "GET",
      `/v1/conversations?${windowQuery({ archived: "archived" })}`,
      undefined,
      { key: "manager-key", headers: scopeA },
    );
    expect(archivedList.body!.conversations.map((item: any) => item.id)).toEqual([
      "cc_tg_delivered",
    ]);

    // A newer customer message invalidates review freshness and reopens the archive.
    const archivedAtMs = Date.parse(archive.body!.conversation.archivedAt);
    const newCustomerAt = new Date(archivedAtMs + 1000).toISOString();
    await seedMessage({
      sessionId: "sess-tg-2",
      sequence: 3,
      messageId: "msg-tg2-3",
      role: "user",
      content: "One more question",
      createdAt: newCustomerAt,
      runId: "run-tg-2",
      agentId: "agent-a",
    });
    const afterActivity = await request("GET", "/v1/conversations/cc_tg_delivered", undefined, {
      key: "manager-key",
      headers: scopeA,
    });
    expect(afterActivity.body!.conversation).toMatchObject({
      flagged: true,
      reviewed: false,
      needsReview: true,
      awaitingResponse: true,
      archived: false,
      archivedAt: null,
    });

    const reopenedList = await request(
      "GET",
      `/v1/conversations?${windowQuery()}`,
      undefined,
      { key: "manager-key", headers: scopeA },
    );
    expect(reopenedList.body!.conversations.map((item: any) => item.id)).toContain(
      "cc_tg_delivered",
    );

    // Mark reviewed again through the newest customer message, then archive/restore.
    const rereduce = await request(
      "PATCH",
      "/v1/conversations/cc_tg_delivered/review",
      { flagged: false, reviewed: true },
      { key: "manager-key", headers: scopeA },
    );
    expect(rereduce.body!.conversation).toMatchObject({
      flagged: false,
      reviewed: true,
      needsReview: false,
      awaitingResponse: true,
    });
    const restore = await request(
      "POST",
      "/v1/conversations/cc_tg_delivered/restore",
      {},
      { key: "manager-key", headers: scopeA },
    );
    expect(restore.body!.conversation.archived).toBe(false);

    const audits = await db.query<{ action: string; principal_id: string; resource_id: string }>(
      `select action, principal_id, resource_id from audit_log
       where resource_type = 'channel_conversation' and resource_id = 'cc_tg_delivered'
       order by created_at asc, action asc`,
    );
    expect(audits.map((entry) => entry.action)).toEqual(
      expect.arrayContaining([
        "conversation.flag",
        "conversation.review",
        "conversation.archive",
        "conversation.restore",
      ]),
    );
    expect(audits.every((entry) => entry.principal_id === "principal-manager")).toBe(true);
  });

  it("validates review mutations and rejects unknown fields", async () => {
    const empty = await request(
      "PATCH",
      "/v1/conversations/cc_tg_delivered/review",
      {},
      { key: "manager-key", headers: scopeA },
    );
    expect(empty.status).toBe(400);
    const unknown = await request(
      "PATCH",
      "/v1/conversations/cc_tg_delivered/review",
      { flagged: true, extra: true },
      { key: "manager-key", headers: scopeA },
    );
    expect(unknown.status).toBe(400);
    const wrongType = await request(
      "PATCH",
      "/v1/conversations/cc_tg_delivered/review",
      { reviewed: "yes" },
      { key: "manager-key", headers: scopeA },
    );
    expect(wrongType.status).toBe(400);
    const missing = await request(
      "PATCH",
      "/v1/conversations/does-not-exist/review",
      { flagged: true },
      { key: "manager-key", headers: scopeA },
    );
    expect(missing.status).toBe(404);
  });
});
