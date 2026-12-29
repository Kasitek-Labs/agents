import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ChannelError,
  PUBLIC_HISTORY_MAX_LIMIT,
  PUBLIC_RUN_EVENT_TYPES,
  PUBLIC_RUN_FAILED_MESSAGE,
  assertAllowedChannelOrigin,
  createChannelService,
  hashVisitorToken,
  insertChannelConversationRow,
  isAllowedChannelOrigin,
  isVisitorToken,
  issueVisitorToken,
  listPublicHistory,
  listPublicRunEvents,
  loadPublicWebsiteChannel,
  mintVisitorToken,
  normalizeRequestOrigin,
  parseVisitorBearerToken,
  projectPublicRunEvent,
  projectPublicTranscriptRow,
  revokeVisitorToken,
  verifyVisitorToken,
  type ChannelCaller,
  type ChannelService,
} from "../packages/core/src/channels/index.js";
import { createDatabase, resetDatabase, type Database } from "../packages/db/src/db.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for channel public tests");

const SECRETS_KEY = "channel-public-test-secrets-key";
const PUBLIC_BASE_URL = "https://agents.example.test";
const RAW_SECRET = "sk-live-secret_1234567890";
const TOOL_SENTINEL = "PRIVATE_TOOL_ARGUMENT_SENTINEL";

let db: Database;
let service: ChannelService;

const adminCaller: ChannelCaller = {
  tenantId: "tenant-a",
  principalId: "principal-admin",
  role: "admin",
  grants: ["*"],
};

async function seedWorkspace() {
  await db.query(`insert into tenants(id, name) values ('tenant-a', 'Tenant A'), ('tenant-b', 'Tenant B')`);
  await db.query(
    `insert into projects(id, tenant_id, name) values
       ('project-a', 'tenant-a', 'Project A'),
       ('project-b', 'tenant-b', 'Project B')`,
  );
  await db.query(
    `insert into environments(id, tenant_id, project_id, name) values
       ('env-a', 'tenant-a', 'project-a', 'Live'),
       ('env-b', 'tenant-b', 'project-b', 'Live')`,
  );
  await db.query(
    `insert into agents(id, tenant_id, name, project_id, environment_id) values
       ('agent-a', 'tenant-a', 'Support agent', 'project-a', 'env-a'),
       ('agent-b', 'tenant-b', 'Other tenant agent', 'project-b', 'env-b')`,
  );
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash, published)
     values ('version-a', 'agent-a', 1, '{"instructions":"help"}', 'hash-a', true)`,
  );
}

async function createSession(sessionId: string, tenantId = "tenant-a") {
  await db.query(
    `insert into sessions(
       session_id, tenant_id, kind, visibility, root_session_id, active_agent_id,
       origin, descriptor
     ) values ($1, $2, 'root', 'user', $1, 'agent-a', 'channel', '{}')`,
    [sessionId, tenantId],
  );
}

async function createWebsiteChannel(origins = ["https://example.com", "http://localhost:3000"]) {
  return service.createChannel(adminCaller, "agent-a", {
    kind: "website",
    name: "Support site",
    allowedOrigins: origins,
  });
}

async function createConversation(
  channelId: string,
  sessionId: string,
  token: { tokenHash: string; expiresAt: Date | null },
) {
  return insertChannelConversationRow(db, {
    tenantId: "tenant-a",
    channelId,
    sessionId,
    visitorTokenHash: token.tokenHash,
    visitorTokenExpiresAt: token.expiresAt,
  });
}

async function expectChannelError(
  promise: Promise<unknown>,
  expected: { statusCode: number; code: string },
) {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ChannelError);
  expect(caught).toMatchObject(expected);
  return caught as ChannelError;
}

function expectSyncChannelError(
  fn: () => unknown,
  expected: { statusCode: number; code: string },
) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ChannelError);
  expect(caught).toMatchObject(expected);
  return caught as ChannelError;
}

async function insertTranscriptRow(input: {
  sessionId?: string;
  sequence: number;
  messageId: string;
  payload: unknown;
  uiVisible?: boolean;
  runId?: string | null;
  createdAt?: string;
  role?: string;
}) {
  await db.query(
    `insert into session_transcript(
       session_id, sequence, message_id, run_id, role, payload, ui_visible, created_at
     ) values ($1, $2, $3, $4, $5, $6::jsonb, $7, coalesce($8::timestamptz, now()))`,
    [
      input.sessionId ?? "session-a",
      input.sequence,
      input.messageId,
      input.runId ?? null,
      input.role ?? "user",
      JSON.stringify(input.payload),
      input.uiVisible ?? true,
      input.createdAt ?? null,
    ],
  );
}

async function insertRunEvent(input: {
  tenantId?: string;
  sessionId?: string;
  runId: string;
  type: string;
  data: unknown;
  createdAt?: string;
}): Promise<string> {
  const row = await db.one<{ id: string }>(
    `insert into run_events(tenant_id, run_id, session_id, type, data, created_at)
     values ($1, $2, $3, $4, $5::jsonb, coalesce($6::timestamptz, now()))
     returning id::text as id`,
    [
      input.tenantId ?? "tenant-a",
      input.runId,
      input.sessionId ?? "session-a",
      input.type,
      JSON.stringify(input.data),
      input.createdAt ?? null,
    ],
  );
  return row!.id;
}

async function seedRun(sessionId = "session-a", runId = "run-1") {
  await db.query(
    `insert into runs(
       id, tenant_id, session_id, principal_id, agent_id, agent_version_id, status, input
     ) values ($1, 'tenant-a', $2, 'channel-principal', 'agent-a', 'version-a', 'completed', '{}'::jsonb)`,
    [runId, sessionId],
  );
}

beforeAll(() => {
  db = createDatabase(databaseUrl, 4);
});

beforeEach(async () => {
  await resetDatabase(db);
  await seedWorkspace();
  service = createChannelService(db, {
    publicBaseUrl: PUBLIC_BASE_URL,
    secretsKey: SECRETS_KEY,
  });
});

afterAll(async () => {
  await db?.pool.end();
});

describe("visitor tokens and exact origin enforcement", () => {
  it("mints opaque wvt tokens, stores only SHA-256 hashes and enforces expiry", async () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    const minted = mintVisitorToken({ ttlSeconds: 120, now });
    expect(minted.token).toMatch(/^wvt_[A-Za-z0-9_-]{43}$/);
    expect(isVisitorToken(minted.token)).toBe(true);
    expect(minted.tokenHash).toBe(createHash("sha256").update(minted.token, "utf8").digest("hex"));
    expect(minted.tokenHash).not.toContain(minted.token);
    expect(minted.expiresAtIso).toBe("2026-01-01T00:02:00.000Z");
    expect(mintVisitorToken().token).not.toBe(minted.token);

    expect(() => hashVisitorToken("wvt_short")).toThrowError(ChannelError);
    expect(() => mintVisitorToken({ ttlSeconds: 0 })).toThrowError(ChannelError);
    expect(parseVisitorBearerToken(`Bearer ${minted.token}`)).toBe(minted.token);
    expect(parseVisitorBearerToken(`bearer ${minted.token}`)).toBe(minted.token);
    expect(parseVisitorBearerToken(`Basic ${minted.token}`)).toBeUndefined();
    expect(parseVisitorBearerToken(`${minted.token} extra`)).toBeUndefined();
    expect(parseVisitorBearerToken(undefined)).toBeUndefined();

    const channel = await createWebsiteChannel();
    await createSession("session-a");
    const token = mintVisitorToken({ ttlSeconds: 3600, now });
    const conversation = await createConversation(channel.id, "session-a", {
      tokenHash: token.tokenHash,
      expiresAt: token.expiresAt,
    });

    // No plaintext token is present in the stored conversation row.
    const stored = await db.one<Record<string, unknown>>(
      `select * from channel_conversations where id = $1`,
      [conversation.id],
    );
    expect(JSON.stringify(stored)).not.toContain(token.token);
    expect(stored?.visitor_token_hash).toBe(token.tokenHash);

    const verified = await verifyVisitorToken(db, {
      token: token.token,
      publicKey: channel.publicKey,
      sessionId: "session-a",
      now,
    });
    expect(verified).toMatchObject({
      tenantId: "tenant-a",
      channelId: channel.id,
      conversationId: conversation.id,
      sessionId: "session-a",
      tokenHash: token.tokenHash,
    });
    expect(verified.config.allowedOrigins).toEqual([
      "https://example.com",
      "http://localhost:3000",
    ]);

    // Wrong, malformed, foreign-channel, foreign-session and foreign-conversation tokens fail closed.
    const otherToken = mintVisitorToken({ ttlSeconds: 3600, now });
    await expectChannelError(verifyVisitorToken(db, { token: otherToken.token, now }), {
      statusCode: 401,
      code: "INVALID_VISITOR_TOKEN",
    });
    await expectChannelError(verifyVisitorToken(db, { token: "wvt_invalid", now }), {
      statusCode: 401,
      code: "INVALID_VISITOR_TOKEN",
    });
    const otherChannel = await createWebsiteChannel();
    await expectChannelError(
      verifyVisitorToken(db, { token: token.token, publicKey: otherChannel.publicKey, now }),
      { statusCode: 401, code: "INVALID_VISITOR_TOKEN" },
    );
    await expectChannelError(
      verifyVisitorToken(db, { token: token.token, channelId: otherChannel.id, now }),
      { statusCode: 401, code: "INVALID_VISITOR_TOKEN" },
    );
    await expectChannelError(
      verifyVisitorToken(db, { token: token.token, sessionId: "session-other", now }),
      { statusCode: 401, code: "INVALID_VISITOR_TOKEN" },
    );

    // Expired tokens get a distinct safe error and never echo the token.
    const expired = mintVisitorToken({ ttlSeconds: 1, now });
    const expiredConversation = await createConversation(channel.id, "session-a", {
      tokenHash: expired.tokenHash,
      expiresAt: expired.expiresAt,
    });
    expect(expiredConversation.id).not.toBe(conversation.id);
    const expiredError = await expectChannelError(
      verifyVisitorToken(db, { token: expired.token, now: new Date(now.getTime() + 5000) }),
      { statusCode: 401, code: "VISITOR_TOKEN_EXPIRED" },
    );
    expect(JSON.stringify(expiredError)).not.toContain(expired.token);

    // A hash without a valid expiry fails closed.
    const noExpiry = mintVisitorToken({ ttlSeconds: 3600, now });
    await createConversation(channel.id, "session-a", {
      tokenHash: noExpiry.tokenHash,
      expiresAt: null,
    });
    await expectChannelError(verifyVisitorToken(db, { token: noExpiry.token, now }), {
      statusCode: 401,
      code: "INVALID_VISITOR_TOKEN",
    });

    // Rotation writes a new hash and invalidates the old token.
    const rotated = await issueVisitorToken(db, {
      tenantId: "tenant-a",
      conversationId: conversation.id,
      ttlSeconds: 300,
      now,
    });
    expect(rotated.token).not.toBe(token.token);
    await expectChannelError(verifyVisitorToken(db, { token: token.token, now }), {
      statusCode: 401,
      code: "INVALID_VISITOR_TOKEN",
    });
    await expect(
      verifyVisitorToken(db, { token: rotated.token, now }),
    ).resolves.toMatchObject({ conversationId: conversation.id });

    // Revocation clears both hash and expiry without deleting history.
    const revoked = await revokeVisitorToken(db, "tenant-a", conversation.id);
    expect(revoked.visitor_token_hash).toBeNull();
    expect(revoked.visitor_token_expires_at).toBeNull();
    await expectChannelError(verifyVisitorToken(db, { token: rotated.token, now }), {
      statusCode: 401,
      code: "INVALID_VISITOR_TOKEN",
    });

    // Channel deletion cascades conversations, revoking access immediately.
    const liveToken = await issueVisitorToken(db, {
      tenantId: "tenant-a",
      conversationId: conversation.id,
      ttlSeconds: 300,
      now,
    });
    await expect(
      verifyVisitorToken(db, { token: liveToken.token, now }),
    ).resolves.toMatchObject({ conversationId: conversation.id });
    await service.deleteChannel(adminCaller, channel.id);
    await expectChannelError(verifyVisitorToken(db, { token: liveToken.token, now }), {
      statusCode: 401,
      code: "INVALID_VISITOR_TOKEN",
    });
  });

  it("loads public website config and rejects corrupt stored configuration", async () => {
    const channel = await createWebsiteChannel();
    const loaded = await loadPublicWebsiteChannel(db, channel.publicKey);
    expect(loaded.channel.id).toBe(channel.id);
    expect(loaded.config.appearance?.title).toBe("Assistant");

    await service.updateChannel(adminCaller, channel.id, {
      expectedRevision: 1,
      status: "paused",
    });
    const paused = await loadPublicWebsiteChannel(db, channel.publicKey);
    expect(paused.channel.status).toBe("paused");

    await db.query(
      `update agent_channels set config_json = jsonb_set(config_json, '{allowedOrigins}', '"https://example.com"'::jsonb) where id = $1`,
      [channel.id],
    );
    await expectChannelError(loadPublicWebsiteChannel(db, channel.publicKey), {
      statusCode: 500,
      code: "CHANNEL_CONFIG_INVALID",
    });
    await expectChannelError(loadPublicWebsiteChannel(db, "wk_missing"), {
      statusCode: 404,
      code: "CHANNEL_NOT_FOUND",
    });
    await expectChannelError(loadPublicWebsiteChannel(db, "not-a-key"), {
      statusCode: 404,
      code: "CHANNEL_NOT_FOUND",
    });
  });

  it("accepts only exact normalized origins from the allowlist", () => {
    const allowed = [
      "https://example.com",
      "https://app.example.com:8443",
      "http://localhost:3000",
    ];
    expect(normalizeRequestOrigin("https://example.com")).toBe("https://example.com");
    expect(normalizeRequestOrigin("http://localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeRequestOrigin("https://app.example.com:8443")).toBe(
      "https://app.example.com:8443",
    );

    for (const raw of [
      "https://example.com/",
      "http://example.com",
      "https://example.com?x=1",
      "https://example.com#hash",
      "https://user:password@example.com",
      "HTTPS://example.com",
      " https://example.com ",
      "https://example.com, https://evil.test",
      "https://*.example.com",
      "*",
      "null",
      "",
      "ftp://example.com",
    ]) {
      expect(normalizeRequestOrigin(raw), raw).toBeUndefined();
      expect(isAllowedChannelOrigin(allowed, raw), raw).toBe(false);
    }

    for (const raw of [
      "https://example.com.evil.test",
      "https://sub.example.com",
      "https://example.com:444",
      "http://localhost:3001",
      "http://127.0.0.1:3000",
    ]) {
      expect(isAllowedChannelOrigin(allowed, raw), raw).toBe(false);
    }

    expect(isAllowedChannelOrigin(allowed, "https://example.com")).toBe(true);
    expect(assertAllowedChannelOrigin(allowed, "https://example.com")).toBe(
      "https://example.com",
    );
    expect(assertAllowedChannelOrigin(allowed, undefined, { allowMissing: true })).toBeNull();
    expectSyncChannelError(() => assertAllowedChannelOrigin(allowed, undefined), {
      statusCode: 403,
      code: "ORIGIN_REQUIRED",
    });
    expectSyncChannelError(() => assertAllowedChannelOrigin(allowed, "https://evil.test"), {
      statusCode: 403,
      code: "ORIGIN_NOT_ALLOWED",
    });
  });
});

describe("public history and event projections", () => {
  it("projects only plain user/final assistant transcript messages", () => {
    const base = {
      sequence: 7,
      message_id: "msg-7",
      created_at: new Date("2026-01-01T00:00:00.000Z"),
      run_id: "run-1",
    };
    expect(
      projectPublicTranscriptRow({
        ...base,
        payload: {
          id: "msg-7",
          role: "user",
          content: `Hello ${RAW_SECRET}`,
          parts: [{ type: "reasoning", text: TOOL_SENTINEL }],
          metadata: { secret: TOOL_SENTINEL },
        },
      }),
    ).toEqual({
      id: "msg-7",
      role: "user",
      content: "Hello sk-[REDACTED]",
      sequence: 7,
      createdAt: "2026-01-01T00:00:00.000Z",
      runId: "run-1",
    });

    const projectedAssistant = projectPublicTranscriptRow({
      ...base,
      payload: {
        role: "assistant",
        content: "Final answer",
        parts: [
          { type: "reasoning", text: TOOL_SENTINEL },
          { type: "tool-call", callId: "c1", name: "secret", arguments: { x: TOOL_SENTINEL } },
        ],
        toolCalls: [],
      },
    });
    expect(projectedAssistant).toMatchObject({ id: "msg-7", role: "assistant", content: "Final answer" });
    expect(JSON.stringify(projectedAssistant)).not.toContain(TOOL_SENTINEL);

    for (const payload of [
      { role: "assistant", content: "Calling tool", toolCalls: [{ callId: "c1" }] },
      { role: "tool", content: TOOL_SENTINEL },
      { role: "system", content: TOOL_SENTINEL },
      { role: "summary", content: TOOL_SENTINEL },
      { role: "assistant", content: { text: TOOL_SENTINEL } },
      { role: "user", content: 123 },
      null,
    ]) {
      expect(
        projectPublicTranscriptRow({ ...base, payload }),
        JSON.stringify(payload),
      ).toBeUndefined();
    }
    expect(
      projectPublicTranscriptRow({ ...base, payload: { role: "user", content: "x" }, sequence: "bad" }),
    ).toBeUndefined();
    expect(
      projectPublicTranscriptRow({
        ...base,
        payload: { role: "user", content: "x" },
        created_at: "not-a-date",
      }),
    ).toBeUndefined();
  });

  it("projects only safe text.delta, message.completed, run.completed and run.failed events", () => {
    expect(PUBLIC_RUN_EVENT_TYPES).toEqual([
      "text.delta",
      "message.completed",
      "run.completed",
      "run.failed",
    ]);
    const createdAt = new Date("2026-01-01T00:00:00.000Z");

    const delta = projectPublicRunEvent({
      id: 11,
      run_id: "run-1",
      type: "text.delta",
      created_at: createdAt,
      data: {
        type: "text.delta",
        runId: "run-1",
        turn: 2,
        messageId: "m1",
        delta: `Hi ${RAW_SECRET}`,
        secret: TOOL_SENTINEL,
      },
    });
    expect(delta).toEqual({
      id: "11",
      type: "text.delta",
      createdAt: "2026-01-01T00:00:00.000Z",
      data: {
        runId: "run-1",
        turn: 2,
        messageId: "m1",
        delta: "Hi sk-[REDACTED]",
      },
    });
    expect(JSON.stringify(delta)).not.toContain(TOOL_SENTINEL);

    const message = projectPublicRunEvent({
      id: "12",
      run_id: "run-1",
      type: "message.completed",
      created_at: createdAt,
      data: {
        type: "message.completed",
        runId: "run-1",
        turn: 2,
        messageId: "m1",
        role: "assistant",
        content: "Final answer",
        toolCalls: [],
        parts: [{ type: "reasoning", text: TOOL_SENTINEL }],
        reasoning: TOOL_SENTINEL,
        secret: TOOL_SENTINEL,
      },
    });
    expect(message).toEqual({
      id: "12",
      type: "message.completed",
      createdAt: "2026-01-01T00:00:00.000Z",
      data: { runId: "run-1", content: "Final answer", messageId: "m1", turn: 2 },
    });
    expect(JSON.stringify(message)).not.toContain(TOOL_SENTINEL);

    expect(
      projectPublicRunEvent({
        id: "13",
        run_id: "run-1",
        type: "message.completed",
        created_at: createdAt,
        data: {
          role: "assistant",
          content: "Calling tool",
          toolCalls: [{ callId: "c1", name: "secret", arguments: { x: TOOL_SENTINEL } }],
        },
      }),
    ).toBeUndefined();
    expect(
      projectPublicRunEvent({
        id: "14",
        run_id: "run-1",
        type: "message.completed",
        created_at: createdAt,
        data: { role: "user", content: TOOL_SENTINEL, toolCalls: [] },
      }),
    ).toBeUndefined();

    const completed = projectPublicRunEvent({
      id: "15",
      run_id: "run-1",
      type: "run.completed",
      created_at: createdAt,
      data: {
        type: "run.completed",
        runId: "run-1",
        output: TOOL_SENTINEL,
        finishReason: "stop",
        counters: { turns: 3, toolCalls: 2, inputTokens: 100 },
        citations: [{ id: "c1", source: "secret", title: TOOL_SENTINEL }],
        secret: TOOL_SENTINEL,
      },
    });
    expect(completed).toEqual({
      id: "15",
      type: "run.completed",
      createdAt: "2026-01-01T00:00:00.000Z",
      data: { runId: "run-1", finishReason: "stop" },
    });
    expect(JSON.stringify(completed)).not.toContain(TOOL_SENTINEL);

    const sensitiveCode = projectPublicRunEvent({
      id: "16",
      run_id: "run-1",
      type: "run.failed",
      created_at: createdAt,
      data: { code: "private_customer_identifier_123", message: "internal failure" },
    });
    expect(sensitiveCode).toMatchObject({
      data: { runId: "run-1", message: PUBLIC_RUN_FAILED_MESSAGE },
    });
    expect(sensitiveCode!.data).not.toHaveProperty("code");

    const failed = projectPublicRunEvent({
      id: "16",
      run_id: "run-1",
      type: "run.failed",
      created_at: createdAt,
      data: {
        type: "run.failed",
        runId: "run-1",
        code: "PROVIDER_ERROR",
        message: `provider failed with ${RAW_SECRET} and ${TOOL_SENTINEL}`,
        counters: { turns: 1 },
      },
    });
    expect(failed).toEqual({
      id: "16",
      type: "run.failed",
      createdAt: "2026-01-01T00:00:00.000Z",
      data: {
        runId: "run-1",
        code: "PROVIDER_ERROR",
        message: PUBLIC_RUN_FAILED_MESSAGE,
      },
    });
    expect(JSON.stringify(failed)).not.toContain(RAW_SECRET);
    expect(JSON.stringify(failed)).not.toContain(TOOL_SENTINEL);
    expect(
      projectPublicRunEvent({
        id: "17",
        run_id: "run-1",
        type: "run.failed",
        created_at: createdAt,
        data: { message: "raw only" },
      }),
    ).toMatchObject({ data: { runId: "run-1", message: PUBLIC_RUN_FAILED_MESSAGE } });
    expect(
      projectPublicRunEvent({
        id: "18",
        run_id: "run-1",
        type: "run.failed",
        created_at: createdAt,
        data: { code: "bad code with spaces", message: "raw" },
      })?.data,
    ).not.toHaveProperty("code");

    for (const type of [
      "reasoning.delta",
      "tool_call.delta",
      "tool.requested",
      "tool.started",
      "tool.completed",
      "message.started",
      "state.transition",
      "run.started",
      "provider.resolved",
      "future.event",
    ]) {
      expect(
        projectPublicRunEvent({
          id: "20",
          run_id: "run-1",
          type,
          created_at: createdAt,
          data: { delta: TOOL_SENTINEL, message: TOOL_SENTINEL, content: TOOL_SENTINEL },
        }),
        type,
      ).toBeUndefined();
    }
    expect(
      projectPublicRunEvent({
        id: "21",
        run_id: "run-1",
        type: "text.delta",
        created_at: createdAt,
        data: { delta: 123 },
      }),
    ).toBeUndefined();
    expect(
      projectPublicRunEvent({
        id: "22",
        type: "text.delta",
        created_at: createdAt,
        data: { delta: "no run id" },
      }),
    ).toBeUndefined();
  });

  it("pages visitor-visible history with stable cursors and tenant isolation", async () => {
    await createSession("session-a");
    await createSession("session-b");
    await createSession("session-other", "tenant-b");
    await seedRun("session-a", "run-1");

    await insertTranscriptRow({
      sequence: 1,
      messageId: "m1",
      runId: "run-1",
      payload: { id: "m1", role: "user", content: "one" },
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    await insertTranscriptRow({
      sequence: 2,
      messageId: "m2",
      runId: "run-1",
      role: "assistant",
      payload: { id: "m2", role: "assistant", content: "two" },
      createdAt: "2026-01-01T00:00:02.000Z",
    });
    await insertTranscriptRow({
      sequence: 3,
      messageId: "m3",
      payload: { role: "user", content: TOOL_SENTINEL },
      uiVisible: false,
    });
    await insertTranscriptRow({
      sequence: 4,
      messageId: "m4",
      payload: { role: "assistant", content: { nested: TOOL_SENTINEL } },
    });
    await insertTranscriptRow({
      sequence: 5,
      messageId: "m5",
      payload: { role: "user", content: "five" },
      createdAt: "2026-01-01T00:00:05.000Z",
    });
    await insertTranscriptRow({
      sequence: 6,
      messageId: "m6",
      role: "assistant",
      payload: {
        role: "assistant",
        content: "tool step",
        toolCalls: [{ callId: "c1", arguments: { secret: TOOL_SENTINEL } }],
      },
    });
    await insertTranscriptRow({
      sequence: 7,
      messageId: "m7",
      payload: { role: "user", content: "seven" },
      createdAt: "2026-01-01T00:00:07.000Z",
    });
    await insertTranscriptRow({
      sessionId: "session-b",
      sequence: 1,
      messageId: "b1",
      payload: { role: "user", content: "other session secret" },
    });
    await insertTranscriptRow({
      sessionId: "session-other",
      sequence: 1,
      messageId: "o1",
      payload: { role: "user", content: "other tenant secret" },
    });

    const first = await listPublicHistory(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      limit: 2,
    });
    // Latest two raw visible rows are seq 7 (projected) and seq 6 (tool call, dropped).
    expect(first.messages.map((message) => message.content)).toEqual(["seven"]);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBe("6");

    const second = await listPublicHistory(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      limit: 2,
      before: first.nextCursor!,
    });
    // Seq 5 (projected) and seq 4 (malformed payload, dropped).
    expect(second.messages.map((message) => message.content)).toEqual(["five"]);
    expect(second.hasMore).toBe(true);
    expect(second.nextCursor).toBe("4");

    const third = await listPublicHistory(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      limit: 2,
      before: second.nextCursor!,
    });
    expect(third.messages).toEqual([
      {
        id: "m1",
        role: "user",
        content: "one",
        sequence: 1,
        createdAt: "2026-01-01T00:00:01.000Z",
        runId: "run-1",
      },
      {
        id: "m2",
        role: "assistant",
        content: "two",
        sequence: 2,
        createdAt: "2026-01-01T00:00:02.000Z",
        runId: "run-1",
      },
    ]);
    expect(third.hasMore).toBe(false);
    expect(third.nextCursor).toBeNull();
    expect(JSON.stringify([first, second, third])).not.toContain(TOOL_SENTINEL);
    expect(JSON.stringify([first, second, third])).not.toContain("other session secret");
    expect(JSON.stringify([first, second, third])).not.toContain("other tenant secret");

    const otherTenant = await listPublicHistory(db, {
      tenantId: "tenant-b",
      sessionId: "session-a",
    });
    expect(otherTenant.messages).toEqual([]);
    const otherSession = await listPublicHistory(db, {
      tenantId: "tenant-a",
      sessionId: "session-b",
    });
    expect(otherSession.messages.map((message) => message.content)).toEqual(["other session secret"]);
    await expectChannelError(
      listPublicHistory(db, { tenantId: "tenant-a", sessionId: "session-a", before: "bad" }),
      { statusCode: 400, code: "INVALID_CURSOR" },
    );
    await expectChannelError(
      listPublicHistory(db, { tenantId: "tenant-a", sessionId: "session-a", limit: 0 }),
      { statusCode: 400, code: "INVALID_PAGINATION_LIMIT" },
    );
    expect(PUBLIC_HISTORY_MAX_LIMIT).toBe(100);
  });

  it("streams projected events in stable cursor pages and resets stale cursors", async () => {
    await createSession("session-a");
    await createSession("session-b");
    await createSession("session-other", "tenant-b");

    const textId = await insertRunEvent({
      runId: "run-1",
      type: "text.delta",
      data: {
        type: "text.delta",
        runId: "run-1",
        turn: 1,
        messageId: "m1",
        delta: "Hello",
        secret: TOOL_SENTINEL,
      },
    });
    // Non-public events are filtered before projection.
    await insertRunEvent({
      runId: "run-1",
      type: "reasoning.delta",
      data: { delta: TOOL_SENTINEL },
    });
    await insertRunEvent({
      runId: "run-1",
      type: "tool.requested",
      data: { arguments: { secret: TOOL_SENTINEL } },
    });
    const messageId = await insertRunEvent({
      runId: "run-1",
      type: "message.completed",
      data: {
        type: "message.completed",
        runId: "run-1",
        turn: 1,
        messageId: "m1",
        role: "assistant",
        content: "Final answer",
        toolCalls: [],
        reasoning: TOOL_SENTINEL,
      },
    });
    const completedId = await insertRunEvent({
      runId: "run-1",
      type: "run.completed",
      data: {
        type: "run.completed",
        runId: "run-1",
        output: TOOL_SENTINEL,
        finishReason: "stop",
        counters: { turns: 1, toolCalls: 0 },
      },
    });
    const failedId = await insertRunEvent({
      runId: "run-1",
      type: "run.failed",
      data: {
        type: "run.failed",
        runId: "run-1",
        code: "PROVIDER_ERROR",
        message: `raw provider failure ${RAW_SECRET}`,
      },
    });
    const toolMessageId = await insertRunEvent({
      runId: "run-1",
      type: "message.completed",
      data: {
        runId: "run-1",
        role: "assistant",
        content: "tool step",
        toolCalls: [{ callId: "c1", arguments: { secret: TOOL_SENTINEL } }],
      },
    });
    await insertRunEvent({
      runId: "run-2",
      type: "text.delta",
      data: { runId: "run-2", delta: "second run" },
    });
    await insertRunEvent({
      sessionId: "session-b",
      runId: "run-b",
      type: "text.delta",
      data: { runId: "run-b", delta: "other session secret" },
    });
    await insertRunEvent({
      sessionId: "session-other",
      tenantId: "tenant-b",
      runId: "run-o",
      type: "text.delta",
      data: { runId: "run-o", delta: "other tenant secret" },
    });

    const all = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      limit: 100,
    });
    expect(all.cursorReset).toBe(false);
    expect(all.hasMore).toBe(false);
    expect(all.events.map((event) => event.type)).toEqual([
      "text.delta",
      "message.completed",
      "run.completed",
      "run.failed",
      "text.delta",
    ]);
    expect(all.events[0]).toMatchObject({
      id: textId,
      type: "text.delta",
      data: { runId: "run-1", delta: "Hello", turn: 1, messageId: "m1" },
    });
    expect(all.events[1]).toMatchObject({
      id: messageId,
      type: "message.completed",
      data: { runId: "run-1", content: "Final answer" },
    });
    expect(all.events[2]).toMatchObject({
      id: completedId,
      type: "run.completed",
      data: { runId: "run-1", finishReason: "stop" },
    });
    expect(all.events[3]).toMatchObject({
      id: failedId,
      type: "run.failed",
      data: {
        runId: "run-1",
        code: "PROVIDER_ERROR",
        message: PUBLIC_RUN_FAILED_MESSAGE,
      },
    });
    const serialized = JSON.stringify(all);
    expect(serialized).not.toContain(TOOL_SENTINEL);
    expect(serialized).not.toContain(RAW_SECRET);
    expect(serialized).not.toContain("other session secret");
    expect(serialized).not.toContain("other tenant secret");
    expect(serialized).not.toContain("tool step");

    const pageOne = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      limit: 2,
    });
    expect(pageOne.events.map((event) => event.id)).toEqual([textId, messageId]);
    expect(pageOne.hasMore).toBe(true);
    expect(pageOne.nextCursor).toBe(messageId);

    const pageTwo = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      limit: 2,
      after: pageOne.nextCursor!,
    });
    expect(pageTwo.events.map((event) => event.id)).toEqual([completedId, failedId]);
    expect(pageTwo.hasMore).toBe(true);
    expect(pageTwo.nextCursor).toBe(failedId);

    // Next raw allowed row is a tool-call message that is dropped by projection;
    // the cursor still advances past it.
    const pageThree = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      limit: 1,
      after: pageTwo.nextCursor!,
    });
    expect(pageThree.events).toEqual([]);
    expect(pageThree.hasMore).toBe(true);
    expect(pageThree.nextCursor).toBe(toolMessageId);

    const quiet = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      limit: 1,
      after: pageThree.nextCursor!,
    });
    expect(quiet.events.map((event) => event.data)).toContainEqual({
      runId: "run-2",
      delta: "second run",
    });

    const filteredRun = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      runId: "run-2",
    });
    expect(filteredRun.events).toHaveLength(1);
    expect(filteredRun.events[0]?.data).toMatchObject({ runId: "run-2", delta: "second run" });

    // Stale/foreign/invalid cursors replay from the beginning with a reset flag.
    const stale = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      after: "999999",
      limit: 1,
    });
    expect(stale.cursorReset).toBe(true);
    expect(stale.events[0]?.id).toBe(textId);

    const foreignCursor = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: "session-b",
      after: textId,
      limit: 1,
    });
    expect(foreignCursor.cursorReset).toBe(true);
    expect(foreignCursor.events[0]?.data).toMatchObject({ delta: "other session secret" });

    const invalidCursor = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      after: "not-a-cursor",
      limit: 1,
    });
    expect(invalidCursor.cursorReset).toBe(true);
    expect(invalidCursor.events[0]?.id).toBe(textId);

    const missingSession = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: "session-other",
      limit: 10,
    });
    expect(missingSession.events).toEqual([]);
    await expectChannelError(
      listPublicRunEvents(db, { tenantId: "tenant-a", sessionId: "session-a", limit: 0 }),
      { statusCode: 400, code: "INVALID_PAGINATION_LIMIT" },
    );
  });

  it("gates channel run.completed on the durable transcript commit marker", async () => {
    await createSession("session-a");
    await db.query(
      `insert into runs(
         id, tenant_id, session_id, principal_id, agent_id, agent_version_id, status, input
       ) values
         ('run-channel', 'tenant-a', 'session-a', 'channel-execution:channel-1',
          'agent-a', 'version-a', 'completed', '{}'::jsonb),
         ('run-cancelled', 'tenant-a', 'session-a', 'channel-execution:channel-1',
          'agent-a', 'version-a', 'cancelled', '{}'::jsonb),
         ('run-nonchannel', 'tenant-a', 'session-a', 'channel-principal',
          'agent-a', 'version-a', 'completed', '{}'::jsonb)`,
    );

    const textId = await insertRunEvent({
      runId: "run-channel",
      type: "text.delta",
      data: { runId: "run-channel", delta: "partial" },
    });
    const completedId = await insertRunEvent({
      runId: "run-channel",
      type: "run.completed",
      data: { runId: "run-channel", finishReason: "stop" },
    });
    await insertRunEvent({
      runId: "run-cancelled",
      type: "run.completed",
      data: { runId: "run-cancelled", finishReason: "stop" },
    });
    const nonChannelCompletedId = await insertRunEvent({
      runId: "run-nonchannel",
      type: "run.completed",
      data: { runId: "run-nonchannel", finishReason: "stop" },
    });

    // The audited run.completed row exists immediately, but the channel
    // completion remains behind the durable transcript commit barrier.
    const channelBefore = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      runId: "run-channel",
    });
    expect(channelBefore.events.map((event) => event.type)).toEqual(["text.delta"]);
    const cursorBefore = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      runId: "run-channel",
      after: textId,
    });
    expect(cursorBefore.events).toEqual([]);
    expect(cursorBefore.nextCursor).toBe(textId);

    // Cancellation leaves committed_sequence null, so the stale terminal
    // completion can never surface after the run was cancelled.
    const cancelled = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      runId: "run-cancelled",
    });
    expect(cancelled.events).toEqual([]);

    // Non-channel public semantics are unchanged even without a transcript marker.
    const nonChannel = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      runId: "run-nonchannel",
    });
    expect(nonChannel.events.map((event) => event.id)).toEqual([nonChannelCompletedId]);

    // commitTranscript writes the final transcript and the run marker in one
    // transaction; only after both commit does the public completion appear.
    await db.tx(async (client) => {
      await client.query(
        `insert into session_transcript(
           session_id, sequence, message_id, run_id, role, payload, ui_visible
         ) values
           ('session-a', 1, 'm-user', 'run-channel', 'user',
            '{"id":"m-user","role":"user","content":"hello"}'::jsonb, true),
           ('session-a', 2, 'm-assistant', 'run-channel', 'assistant',
            '{"id":"m-assistant","role":"assistant","content":"answer"}'::jsonb, true)`,
      );
      await client.query(
        `update runs set committed_sequence = 2 where id = 'run-channel'`,
      );
    });

    const channelAfter = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: "session-a",
      runId: "run-channel",
      after: textId,
    });
    expect(channelAfter.events.map((event) => event.id)).toEqual([completedId]);
  });
});
