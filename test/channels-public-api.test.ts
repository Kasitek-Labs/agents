import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createScriptedModelAdapter, type ScriptedModelAdapter } from "@kasitek/runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { createPublicWebsiteClient } from "../sdk/typescript/src/public-client.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { channelExecutionGrants } from "../packages/core/src/executor.js";
import { listPublicRunEvents } from "../packages/core/src/channels/index.js";
import { PgSessionTranscriptStore } from "../packages/core/src/session-transcript.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for channel public API tests");

const PUBLIC_BASE_URL = "https://agents.example.test";
const ORIGIN = "https://example.com";
const SCOPE = { "x-project-id": "project-a", "x-environment-id": "env-a" };

let db: Database;
let app: FastifyInstance;
let model: ScriptedModelAdapter;

const baseConfig: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted", mode: "deterministic" },
  workerId: "channels-public-api-worker",
  rateLimitPerMinute: 20_000,
  registrationMode: "invite",
  secretsKey: "channels-public-api-test-secrets-key-32",
  publicBaseUrl: PUBLIC_BASE_URL,
  corsAllowedOrigins: ["https://global.example"],
};

function defaultTurns(count = 100) {
  return Array.from({ length: count }, (_, index) => ({ content: `reply ${index + 1}` }));
}

async function startApp(overrides: Partial<ServerConfig> = {}) {
  if (app) await app.close();
  app = buildApp({
    db,
    config: { ...baseConfig, ...overrides },
    modelFactory: () => model,
  });
  await app.ready();
}

async function adminRequest(
  method: string,
  url: string,
  payload?: unknown,
  headers: Record<string, string> = SCOPE,
) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: "Bearer test-key", ...headers },
  });
  const contentType = String(response.headers["content-type"] ?? "");
  const body =
    contentType.includes("json") && response.body
      ? (JSON.parse(response.body) as Record<string, any>)
      : null;
  return { status: response.statusCode, headers: response.headers, body, raw: response.body };
}

async function publicRequest(
  method: string,
  url: string,
  options: {
    body?: unknown;
    token?: string;
    origin?: string | null;
    headers?: Record<string, string>;
    remoteAddress?: string;
  } = {},
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.origin !== null) headers.origin = options.origin ?? ORIGIN;
  const response = await app.inject({
    method: method as never,
    url,
    ...(options.body !== undefined ? { payload: options.body as object } : {}),
    headers,
    ...(options.remoteAddress ? { remoteAddress: options.remoteAddress } : {}),
  });
  const contentType = String(response.headers["content-type"] ?? "");
  const body =
    contentType.includes("json") && response.body
      ? (JSON.parse(response.body) as Record<string, any>)
      : null;
  return { status: response.statusCode, headers: response.headers, body, raw: response.body };
}

function publicPath(publicKey: string, suffix: string) {
  return `/v1/public/widgets/${encodeURIComponent(publicKey)}${suffix}`;
}

async function seedWorkspace() {
  await db.query(
    `insert into projects(id, tenant_id, name, is_default) values
       ('project-a', 'tenant-a', 'Project A', true)`,
  );
  await db.query(
    `insert into environments(id, tenant_id, project_id, name, is_default, is_production) values
       ('env-a', 'tenant-a', 'project-a', 'Live', true, false)`,
  );
  await db.query(
    `insert into agents(id, tenant_id, name, project_id, environment_id) values
       ('agent-a', 'tenant-a', 'Support agent', 'project-a', 'env-a')`,
  );
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash, published)
     values ('version-a', 'agent-a', 1,
             '{"instructions":"help","model":{"model":"scripted"}}'::jsonb, 'hash-a', true)`,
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

async function createChannel(body: Record<string, unknown> = {}) {
  const response = await adminRequest("POST", "/v1/agents/agent-a/channels", {
    kind: "website",
    name: "Support site",
    allowedOrigins: [ORIGIN, "http://localhost:3000"],
    ...body,
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body!.channel as Record<string, any>;
}

async function updateChannelLimits(channelId: string, limits: Record<string, unknown>) {
  await db.query(
    `update agent_channels
     set config_json = jsonb_set(config_json, '{limits}', (config_json->'limits') || $2::jsonb),
         revision = revision + 1,
         updated_at = now()
     where id = $1 and tenant_id = 'tenant-a'`,
    [channelId, JSON.stringify(limits)],
  );
}

async function createVisitor(publicKey: string, origin: string = ORIGIN) {
  const created = await publicRequest("POST", publicPath(publicKey, "/sessions"), {
    body: {},
    origin,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  expect(created.body?.visitorToken).toMatch(/^wvt_/);
  return created.body as {
    sessionId: string;
    visitorToken: string;
    expiresAt: string;
    cursor: string | null;
  };
}

async function sendMessage(
  publicKey: string,
  sessionId: string,
  token: string,
  text: string,
  clientRequestId: string,
  origin: string = ORIGIN,
) {
  return publicRequest(
    "POST",
    publicPath(publicKey, `/sessions/${encodeURIComponent(sessionId)}/messages`),
    {
      token,
      origin,
      body: { text, clientRequestId },
    },
  );
}

async function readSseUntil(
  baseUrl: string,
  path: string,
  headers: Record<string, string>,
  predicate: (buffer: string) => boolean,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch(baseUrl + path, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    expect(response.status, `SSE status ${response.status}`).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (!predicate(buffer)) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    controller.abort();
    return buffer;
  } catch (error) {
    if (controller.signal.aborted && predicate("")) throw error;
    throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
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
  model = createScriptedModelAdapter(defaultTurns());
  await startApp();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("public website conversation API (Phase 1B)", () => {
  it("serves public config and widget.js with exact per-channel CORS before global CORS", async () => {
    const channel = await createChannel({
      appearance: { title: "Support", accent: "#065f46", quickReplies: ["Track order"] },
      allowedOrigins: [ORIGIN, "http://localhost:3000"],
    });
    const key = channel.publicKey as string;

    const config = await publicRequest("GET", publicPath(key, "/config"));
    expect(config.status).toBe(200);
    expect(config.body).toMatchObject({
      publicKey: key,
      available: true,
      paused: false,
      status: "active",
      reason: null,
      appearance: { title: "Support", accent: "#065f46", quickReplies: ["Track order"] },
      limits: { maxMessageChars: 4000, maxVisitorMessagesPerConversation: 100 },
    });
    expect(JSON.stringify(config.body)).not.toContain("tenant-a");
    expect(JSON.stringify(config.body)).not.toContain("agent-a");
    expect(config.body).not.toHaveProperty("allowedOrigins");
    expect(config.headers["cache-control"]).toBe("no-store");

    // Non-browser custom clients may omit Origin; browser hints without an
    // allowed Origin are still rejected.
    expect((await publicRequest("GET", publicPath(key, "/config"), { origin: null })).status).toBe(200);
    expect(
      (
        await publicRequest("GET", publicPath(key, "/config"), {
          origin: null,
          headers: { referer: "https://evil.example/page" },
        })
      ).status,
    ).toBe(403);

    const preflight = await publicRequest("OPTIONS", publicPath(key, "/config"), {
      origin: ORIGIN,
      headers: {
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization, last-event-id",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(preflight.headers["access-control-allow-methods"]).toContain("POST");
    expect(preflight.headers["access-control-allow-headers"]).toContain("authorization");
    expect(preflight.headers["access-control-allow-headers"]).toContain("last-event-id");

    // Exact origin matching only; the global CORS allowlist must not bypass it.
    for (const badOrigin of [
      "https://example.com.evil.test",
      "https://sub.example.com",
      "http://example.com",
      "https://example.com/",
      "https://global.example",
    ]) {
      const denied = await publicRequest("GET", publicPath(key, "/config"), {
        origin: badOrigin,
      });
      expect(denied.status, badOrigin).toBe(403);
      expect(denied.body?.error.code).toMatch(/ORIGIN/);
      expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
    }
    const localhostPortOk = await publicRequest("GET", publicPath(key, "/config"), {
      origin: "http://localhost:3000",
    });
    expect(localhostPortOk.status).toBe(200);
    expect(
      (
        await publicRequest("GET", publicPath(key, "/config"), {
          origin: "http://localhost:3001",
        })
      ).status,
    ).toBe(403);

    const script = await publicRequest("GET", publicPath(key, "/widget.js"), {
      origin: null,
    });
    expect(script.status).toBe(200);
    expect(String(script.headers["content-type"])).toContain("application/javascript");
    expect(script.headers["cache-control"]).toBe("public, max-age=60, stale-while-revalidate=300");
    expect(String(script.headers.etag)).toMatch(/^".+"$/);
    expect(script.raw).toContain("Support");
    expect(script.raw).not.toContain("tenant-a");
    const notModified = await publicRequest("GET", publicPath(key, "/widget.js"), {
      origin: null,
      headers: { "if-none-match": String(script.headers.etag) },
    });
    expect(notModified.status).toBe(304);

    // Only exact public routes are exempt from workspace authentication.
    const padded = await publicRequest("GET", `${publicPath(key, "/config")}/extra`, {
      origin: null,
    });
    expect(padded.status).toBe(401);
    const missing = await publicRequest("GET", "/v1/public/widgets/wk_missing/config", {
      origin: ORIGIN,
    });
    expect(missing.status).toBe(404);
    expect(missing.body?.error.code).toBe("CHANNEL_NOT_FOUND");
  });

  it("runs the public SDK over HTTP against the execution engine", async () => {
    const channel = await createChannel();
    model = createScriptedModelAdapter([{ content: "Hello from the live channel" }]);
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = createPublicWebsiteClient({
      baseUrl: address,
      publicKey: channel.publicKey,
      fetchImpl: (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set("origin", ORIGIN);
        return fetch(url, { ...init, headers });
      },
    });
    const config = await client.getConfig();
    expect(config.available).toBe(true);
    const session = await client.startSession();
    const accepted = await client.sendMessage("Hello", { clientRequestId: "sdk-http-smoke" });
    const events: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { stream.close(); reject(new Error("Public stream timed out")); }, 5000);
      const stream = client.streamEvents({
        onEvent: (event) => {
          events.push(event.type);
          if (event.type === "run.failed") {
            clearTimeout(timer); stream.close(); reject(new Error(event.data.message));
          }
          if (event.type === "run.completed") {
            clearTimeout(timer); stream.close(); resolve();
          }
        },
      });
    });
    expect(events).toContain("run.completed");
    const history = await client.getHistory();
    expect(history.messages.map((message) => message.content)).toEqual([
      "Hello", "Hello from the live channel",
    ]);
    expect((await client.resumeSession()).sessionId).toBe(session.sessionId);
    expect((await client.sendMessage("Hello", { clientRequestId: "sdk-http-smoke" })).runId).toBe(accepted.runId);
  });

  it("creates isolated sessions, resumes, pages history and exposes only safe public events", async () => {
    const channel = await createChannel();
    const key = channel.publicKey as string;
    model = createScriptedModelAdapter([{ content: "answer for visitor A" }, { content: "answer for visitor B" }]);

    const visitorA = await createVisitor(key);
    const visitorB = await createVisitor(key);
    expect(visitorA.sessionId).not.toBe(visitorB.sessionId);
    expect(visitorA.visitorToken).not.toBe(visitorB.visitorToken);

    const stored = await db.one<Record<string, any>>(
      `select cc.*, s.origin, s.owner_kind, s.owner_principal_id, s.deployment_pinned,
              s.memory_subject_type, s.memory_subject_id
       from channel_conversations cc
       join sessions s on s.session_id = cc.session_id and s.tenant_id = cc.tenant_id
       where cc.session_id = $1`,
      [visitorA.sessionId],
    );
    expect(stored?.visitor_token_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(visitorA.visitorToken);
    expect(stored).toMatchObject({
      origin: "channel",
      owner_kind: "channel-visitor",
      deployment_pinned: false,
      memory_subject_type: "channel-visitor",
    });
    expect(stored?.memory_subject_id).toBe(stored?.id);
    expect(stored?.owner_principal_id).toBe(
      `channel:${JSON.stringify(["tenant-a", channel.id, stored?.id])}`,
    );

    const principalCountBefore = await db.one<{ count: string }>(
      `select count(*)::text as count from principals`,
    );

    const sent = await sendMessage(key, visitorA.sessionId, visitorA.visitorToken, "hello A", "req-a-1");
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body).toMatchObject({
      sessionId: visitorA.sessionId,
      messageId: `message:${sent.body.runId}:user`,
    });
    expect(sent.body.runId).toBeTruthy();
    // Public responses never leak deployment/model provenance.
    expect(sent.body).not.toHaveProperty("deploymentId");
    expect(sent.body).not.toHaveProperty("version");
    expect(sent.body).not.toHaveProperty("model");

    const run = await db.one<Record<string, any>>(
      `select principal_id, agent_version, deployment_id, version_source, session_id
       from runs where id = $1`,
      [sent.body.runId],
    );
    expect(run).toMatchObject({
      principal_id: `channel-execution:${channel.id}`,
      agent_version: 1,
      deployment_id: "deployment-a",
      version_source: "active",
      session_id: visitorA.sessionId,
    });
    expect(run?.principal_id).not.toBe("principal-a");
    const principalCountAfter = await db.one<{ count: string }>(
      `select count(*)::text as count from principals`,
    );
    expect(principalCountAfter?.count).toBe(principalCountBefore?.count);

    // Durable idempotency: identical replay returns the original run; changed
    // payload under the same clientRequestId is rejected with no new run.
    const replay = await sendMessage(key, visitorA.sessionId, visitorA.visitorToken, "hello A", "req-a-1");
    expect(replay.status).toBe(200);
    expect(replay.body.runId).toBe(sent.body.runId);
    expect(replay.body.idempotent).toBe(true);
    const conflict = await sendMessage(key, visitorA.sessionId, visitorA.visitorToken, "different", "req-a-1");
    expect(conflict.status).toBe(409);
    expect(conflict.body?.error.code).toBe("IDEMPOTENCY_CONFLICT");
    const runCount = await db.one<{ count: string }>(
      `select count(*)::text as count from runs where session_id = $1`,
      [visitorA.sessionId],
    );
    expect(Number(runCount?.count)).toBe(1);
    const transcriptCount = await db.one<{ count: string }>(
      `select count(*)::text as count from session_transcript where session_id = $1 and ui_visible = true`,
      [visitorA.sessionId],
    );
    expect(Number(transcriptCount?.count)).toBe(2);

    // Visitor token scoping and workspace route rejection.
    const pathA = publicPath(key, `/sessions/${encodeURIComponent(visitorA.sessionId)}`);
    expect(
      (await publicRequest("GET", `${pathA}/messages`, { token: visitorB.visitorToken })).status,
    ).toBe(401);
    expect((await publicRequest("GET", `${pathA}/messages`)).status).toBe(401);
    const workspaceList = await publicRequest("GET", "/v1/sessions", {
      token: visitorA.visitorToken,
      origin: null,
    });
    expect(workspaceList.status).toBe(401);
    const workspaceSession = await publicRequest("GET", `/v1/sessions/${visitorA.sessionId}`, {
      token: visitorA.visitorToken,
      origin: null,
    });
    expect(workspaceSession.status).toBe(401);
    const otherSession = await publicRequest(
      "GET",
      publicPath(key, `/sessions/${encodeURIComponent(visitorB.sessionId)}/messages`),
      { token: visitorA.visitorToken },
    );
    expect(otherSession.status).toBe(401);

    const resume = await publicRequest("GET", pathA, { token: visitorA.visitorToken });
    expect(resume.status).toBe(200);
    expect(resume.body).toMatchObject({
      sessionId: visitorA.sessionId,
      status: "active",
      activeRun: null,
      expiresAt: visitorA.expiresAt,
    });
    expect(typeof resume.body.cursor).toBe("string");

    const history = await publicRequest("GET", `${pathA}/messages?limit=1`, {
      token: visitorA.visitorToken,
    });
    expect(history.status).toBe(200);
    expect(history.body.messages.map((m: any) => m.content)).toEqual(["answer for visitor A"]);
    expect(history.body.hasMore).toBe(true);
    expect(history.body.nextCursor).toBe("2");
    const older = await publicRequest(
      "GET",
      `${pathA}/messages?limit=1&before=${history.body.nextCursor}`,
      { token: visitorA.visitorToken },
    );
    expect(older.body.messages.map((m: any) => m.content)).toEqual(["hello A"]);
    expect(older.body.hasMore).toBe(false);
    // Widget-compatible forward cursor mode.
    const forward = await publicRequest("GET", `${pathA}/messages?after=1`, {
      token: visitorA.visitorToken,
    });
    expect(forward.body.messages.map((m: any) => m.content)).toEqual(["answer for visitor A"]);

    // Inject hostile/internal events and transcript rows; public reads and SSE
    // must drop them without leaking arguments, reasoning or errors.
    const sentinel = "TOOL_ARGUMENT_SECRET_123";
    await db.query(
      `insert into run_events(tenant_id, run_id, session_id, type, data)
       values
         ('tenant-a', $1, $2, 'reasoning.delta', $3::jsonb),
         ('tenant-a', $1, $2, 'tool.requested', $4::jsonb),
         ('tenant-a', $1, $2, 'tool.completed', $5::jsonb)`,
      [
        sent.body.runId,
        visitorA.sessionId,
        JSON.stringify({ delta: sentinel }),
        JSON.stringify({ toolName: "secret_tool", arguments: { token: sentinel } }),
        JSON.stringify({ toolName: "secret_tool", result: sentinel }),
      ],
    );
    await db.query(
      `update session_transcript set metadata = $2::jsonb
       where session_id = $1 and role = 'user'`,
      [visitorA.sessionId, JSON.stringify({ secret: sentinel })],
    );
    const historyAfter = await publicRequest("GET", `${pathA}/messages`, {
      token: visitorA.visitorToken,
    });
    expect(JSON.stringify(historyAfter.body)).not.toContain(sentinel);
    expect(historyAfter.body.messages.every((m: any) => Object.keys(m).sort().join(",") === "content,createdAt,id,role,runId,sequence")).toBe(true);

    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const sse = await readSseUntil(
      baseUrl,
      `${pathA}/events/stream`,
      { authorization: `Bearer ${visitorA.visitorToken}`, origin: ORIGIN },
      (buffer) => buffer.includes("event: run.completed"),
    );
    expect(sse).toContain("event: message.completed");
    expect(sse).toContain("event: run.completed");
    expect(sse).not.toContain("reasoning.delta");
    expect(sse).not.toContain("tool.requested");
    expect(sse).not.toContain("tool.completed");
    expect(sse).not.toContain(sentinel);
    const eventTypes = [...sse.matchAll(/^event: (.+)$/gm)].map((match) => match[1]);
    expect(eventTypes.every((type) => ["text.delta", "message.completed", "run.completed", "run.failed"].includes(type!))).toBe(true);
    expect(eventTypes.filter((type) => type === "run.completed")).toHaveLength(1);

    const stale = await publicRequest("GET", `${pathA}/events/stream?after=999999`, {
      token: visitorA.visitorToken,
    });
    expect(stale.status).toBe(410);
    expect(stale.body?.error.code).toBe("STREAM_CURSOR_EXPIRED");

    // Token expiry fails closed without revealing old history.
    await db.query(
      `update channel_conversations set visitor_token_expires_at = now() - interval '1 minute'
       where session_id = $1`,
      [visitorA.sessionId],
    );
    const expired = await publicRequest("GET", pathA, { token: visitorA.visitorToken });
    expect(expired.status).toBe(401);
    expect(expired.body?.error.code).toBe("VISITOR_TOKEN_EXPIRED");
    expect(await sendMessage(key, visitorA.sessionId, visitorA.visitorToken, "late", "req-late")).toMatchObject({
      status: 401,
      body: { error: { code: "VISITOR_TOKEN_EXPIRED" } },
    });

    // Channel deletion revokes access immediately.
    const deleted = await adminRequest("DELETE", `/v1/channels/${channel.id}`);
    expect(deleted.status).toBe(200);
    const revoked = await publicRequest("GET", pathA, { token: visitorB.visitorToken });
    expect(revoked.status).toBe(401);
    expect(revoked.body?.error.code).toBe("INVALID_VISITOR_TOKEN");
  });

  it("does not publish channel run.completed until the transcript commit is durable", async () => {
    const channel = await createChannel();
    const key = channel.publicKey as string;
    model = createScriptedModelAdapter([{ content: "committed answer" }]);
    const visitor = await createVisitor(key);
    const path = publicPath(key, `/sessions/${encodeURIComponent(visitor.sessionId)}`);

    const originalCommit = PgSessionTranscriptStore.prototype.commitMessages;
    let entered!: () => void;
    const enteredCommit = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    const patchedCommit: typeof originalCommit = async function (client, params) {
      if (!blocked && params.sessionId === visitor.sessionId) {
        blocked = true;
        entered();
        await gate;
      }
      return originalCommit.call(this, client, params);
    };
    PgSessionTranscriptStore.prototype.commitMessages = patchedCommit;

    let pending: ReturnType<typeof sendMessage> | undefined;
    let baseUrl: string | undefined;
    try {
      pending = sendMessage(key, visitor.sessionId, visitor.visitorToken, "hello", "req-barrier");
      await Promise.race([
        enteredCommit,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("transcript commit did not start")), 4000);
        }),
      ]);
      expect(blocked).toBe(true);

      const run = await db.one<{
        id: string;
        status: string;
        committed_sequence: string | null;
      }>(
        `select id, status, committed_sequence from runs where session_id = $1`,
        [visitor.sessionId],
      );
      expect(run?.status).toBe("completed");
      expect(run?.committed_sequence).toBeNull();

      // The internal execution audit event is already durable.
      const audit = await db.query<{ type: string }>(
        `select type from run_events where run_id = $1 order by id`,
        [run!.id],
      );
      expect(audit.map((row) => row.type)).toContain("run.completed");

      // Neither the read model behind SSE nor the public history exposes a
      // terminal completion before the assistant transcript is committed.
      const premature = await listPublicRunEvents(db, {
        tenantId: "tenant-a",
        sessionId: visitor.sessionId,
        limit: 100,
      });
      expect(premature.events.map((event) => event.type)).not.toContain("run.completed");
      const historyBefore = await publicRequest("GET", `${path}/messages`, {
        token: visitor.visitorToken,
      });
      expect(historyBefore.status).toBe(200);
      expect(historyBefore.body.messages.map((m: any) => m.content)).toEqual(["hello"]);

      baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
      const headers = { authorization: `Bearer ${visitor.visitorToken}`, origin: ORIGIN };
      const prematureSse = await readSseUntil(
        baseUrl,
        `${path}/events/stream`,
        headers,
        (buffer) => buffer.includes("event: message.completed"),
      );
      expect(prematureSse).toContain("event: message.completed");
      expect(prematureSse).not.toContain("event: run.completed");
    } finally {
      release();
      PgSessionTranscriptStore.prototype.commitMessages = originalCommit;
      await pending?.catch(() => undefined);
    }

    const completed = await pending!;
    expect(completed.status, JSON.stringify(completed.body)).toBe(200);
    const historyAfter = await publicRequest("GET", `${path}/messages`, {
      token: visitor.visitorToken,
    });
    expect(historyAfter.status).toBe(200);
    expect(historyAfter.body.messages.map((m: any) => m.content)).toEqual([
      "hello",
      "committed answer",
    ]);
    const eventsAfter = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId: visitor.sessionId,
      limit: 100,
    });
    expect(eventsAfter.events.map((event) => event.type)).toContain("run.completed");
    const completedSse = await readSseUntil(
      baseUrl!,
      `${path}/events/stream`,
      { authorization: `Bearer ${visitor.visitorToken}`, origin: ORIGIN },
      (buffer) => buffer.includes("event: run.completed"),
    );
    expect(completedSse).toContain("event: run.completed");
  });

  it("blocks paused/unpublished turns, preserves replays and follows deploys with rollback", async () => {
    const channel = await createChannel();
    const key = channel.publicKey as string;
    model = createScriptedModelAdapter([
      { content: "first reply" },
      { content: "v2 reply" },
      { content: "back on v1" },
    ]);
    const visitor = await createVisitor(key);
    const path = publicPath(key, `/sessions/${encodeURIComponent(visitor.sessionId)}`);
    const first = await sendMessage(key, visitor.sessionId, visitor.visitorToken, "first", "req-first");
    expect(first.status, JSON.stringify(first.body)).toBe(200);

    const paused = await adminRequest("PATCH", `/v1/channels/${channel.id}`, {
      expectedRevision: 1,
      status: "paused",
    });
    expect(paused.status).toBe(200);
    const pausedConfig = await publicRequest("GET", publicPath(key, "/config"));
    expect(pausedConfig.status).toBe(200);
    expect(pausedConfig.body).toMatchObject({
      available: false,
      paused: true,
      reason: "CHANNEL_PAUSED",
    });
    const pausedCreate = await publicRequest("POST", publicPath(key, "/sessions"), { body: {} });
    expect(pausedCreate.status).toBe(503);
    expect(pausedCreate.body?.error.code).toBe("CHANNEL_PAUSED");
    const pausedSend = await sendMessage(key, visitor.sessionId, visitor.visitorToken, "blocked", "req-blocked");
    expect(pausedSend.status).toBe(503);
    expect(pausedSend.body?.error.code).toBe("CHANNEL_PAUSED");
    // Replaying an already accepted turn returns the original run even though
    // new turns are blocked.
    const replayWhilePaused = await sendMessage(key, visitor.sessionId, visitor.visitorToken, "first", "req-first");
    expect(replayWhilePaused.status).toBe(200);
    expect(replayWhilePaused.body).toMatchObject({ runId: first.body.runId, idempotent: true });

    const resumed = await adminRequest("PATCH", `/v1/channels/${channel.id}`, {
      expectedRevision: 2,
      status: "active",
    });
    expect(resumed.status).toBe(200);

    await db.query(`update agent_versions set published = false where id = 'version-a'`);
    const unpublishedSend = await sendMessage(key, visitor.sessionId, visitor.visitorToken, "now?", "req-unpub");
    expect(unpublishedSend.status).toBe(409);
    expect(unpublishedSend.body?.error.code).toBe("AGENT_NOT_DEPLOYED");
    const unpublishedCreate = await publicRequest("POST", publicPath(key, "/sessions"), { body: {} });
    expect(unpublishedCreate.status).toBe(409);
    expect(unpublishedCreate.body?.error.code).toBe("AGENT_NOT_DEPLOYED");
    await db.query(`update agent_versions set published = true where id = 'version-a'`);

    await db.query(
      `insert into agent_versions(id, agent_id, version, config, config_hash, published)
       values ('version-b', 'agent-a', 2,
               '{"instructions":"v2","model":{"model":"scripted"}}'::jsonb, 'hash-b', true)`,
    );
    await db.query(
      `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
       values ('deployment-b', 'tenant-a', 'agent-a', 'version-b', 'Live v2', 'project-a', 'env-a')`,
    );
    await db.query(
      `update environment_pointers set deployment_id = 'deployment-b', revision = 2 where id = 'pointer-a'`,
    );
    const second = await sendMessage(key, visitor.sessionId, visitor.visitorToken, "second", "req-second");
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    const runV2 = await db.one<Record<string, any>>(
      `select agent_version, deployment_id, version_source from runs where id = $1`,
      [second.body.runId],
    );
    expect(runV2).toMatchObject({
      agent_version: 2,
      deployment_id: "deployment-b",
      version_source: "active",
    });

    await db.query(
      `update environment_pointers set deployment_id = 'deployment-a', revision = 3 where id = 'pointer-a'`,
    );
    const third = await sendMessage(key, visitor.sessionId, visitor.visitorToken, "third", "req-third");
    expect(third.status, JSON.stringify(third.body)).toBe(200);
    const runRolledBack = await db.one<Record<string, any>>(
      `select agent_version, deployment_id, version_source from runs where id = $1`,
      [third.body.runId],
    );
    expect(runRolledBack).toMatchObject({
      agent_version: 1,
      deployment_id: "deployment-a",
      version_source: "active",
    });
    const retryAfterRollback = await sendMessage(key, visitor.sessionId, visitor.visitorToken, "second", "req-second");
    expect(retryAfterRollback.status).toBe(200);
    expect(retryAfterRollback.body).toMatchObject({ runId: second.body.runId, idempotent: true });
    const history = await publicRequest("GET", `${path}/messages`, { token: visitor.visitorToken });
    expect(history.body.messages.map((m: any) => m.content)).toEqual([
      "first",
      "first reply",
      "second",
      "v2 reply",
      "third",
      "back on v1",
    ]);
  });

  it("keeps an in-flight run on its accepted version while deploy/rollback changes", async () => {
    const channel = await createChannel();
    const key = channel.publicKey as string;
    model = createScriptedModelAdapter([
      { content: "slow v1", delayMs: 250 },
      { content: "fast v2" },
    ]);
    const visitor = await createVisitor(key);
    const pending = sendMessage(key, visitor.sessionId, visitor.visitorToken, "slow", "req-slow");
    let activeRun: { id: string } | undefined;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      activeRun = await db.one<{ id: string }>(
        `select id from runs where session_id = $1 and status = any($2::text[]) limit 1`,
        [visitor.sessionId, ["accepted", "queued", "running"]],
      );
      if (activeRun) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(activeRun?.id).toBeTruthy();
    await db.query(
      `insert into agent_versions(id, agent_id, version, config, config_hash, published)
       values ('version-c', 'agent-a', 3,
               '{"instructions":"v3","model":{"model":"scripted"}}'::jsonb, 'hash-c', true)`,
    );
    await db.query(
      `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
       values ('deployment-c', 'tenant-a', 'agent-a', 'version-c', 'Live v3', 'project-a', 'env-a')`,
    );
    await db.query(
      `update environment_pointers set deployment_id = 'deployment-c', revision = 2 where id = 'pointer-a'`,
    );
    const completed = await pending;
    expect(completed.status, JSON.stringify(completed.body)).toBe(200);
    const acceptedRun = await db.one<Record<string, any>>(
      `select agent_version, deployment_id, version_source from runs where id = $1`,
      [activeRun!.id],
    );
    expect(acceptedRun).toMatchObject({
      agent_version: 1,
      deployment_id: "deployment-a",
      version_source: "active",
    });
    const next = await sendMessage(key, visitor.sessionId, visitor.visitorToken, "next", "req-next");
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    const nextRun = await db.one<Record<string, any>>(
      `select agent_version, deployment_id, version_source from runs where id = $1`,
      [next.body.runId],
    );
    expect(nextRun).toMatchObject({
      agent_version: 3,
      deployment_id: "deployment-c",
      version_source: "active",
    });
  });

  it("enforces message size, visitor messages, concurrency, spend cap and request rates", async () => {
    const channel = await createChannel({
      limits: {
        maxMessageChars: 10,
        maxVisitorMessagesPerConversation: 3,
        maxConcurrentRuns: 2,
        requestsPerMinutePerIp: 100,
        requestsPerMinutePerKey: 100,
      },
    });
    const key = channel.publicKey as string;
    const visitor = await createVisitor(key);

    const tooLong = await sendMessage(key, visitor.sessionId, visitor.visitorToken, "01234567890", "req-long");
    expect(tooLong.status).toBe(400);
    expect(tooLong.body?.error.code).toBe("MESSAGE_TOO_LONG");
    const zeroRuns = await db.one<{ count: string }>(
      `select count(*)::text as count from runs where session_id = $1`,
      [visitor.sessionId],
    );
    expect(Number(zeroRuns?.count)).toBe(0);

    // Message limit is checked atomically; idempotent replays do not count twice.
    await updateChannelLimits(channel.id, { maxMessageChars: 100, maxVisitorMessagesPerConversation: 1 });
    const accepted = await sendMessage(key, visitor.sessionId, visitor.visitorToken, "ok", "req-one");
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const replay = await sendMessage(key, visitor.sessionId, visitor.visitorToken, "ok", "req-one");
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ runId: accepted.body.runId, idempotent: true });
    const overLimit = await sendMessage(key, visitor.sessionId, visitor.visitorToken, "second", "req-two");
    expect(overLimit.status).toBe(429);
    expect(overLimit.body?.error.code).toBe("VISITOR_MESSAGE_LIMIT");
    const oneRun = await db.one<{ count: string }>(
      `select count(*)::text as count from runs where session_id = $1`,
      [visitor.sessionId],
    );
    expect(Number(oneRun?.count)).toBe(1);

    // Concurrency limit rejects a second channel run before dispatch.
    const concurrencyChannel = await createChannel({
      name: "Concurrent",
      limits: {
        maxConcurrentRuns: 1,
        maxVisitorMessagesPerConversation: 10,
        maxMessageChars: 100,
      },
    });
    const cKey = concurrencyChannel.publicKey as string;
    model = createScriptedModelAdapter([
      { content: "first slow", delayMs: 250 },
      { content: "second fast" },
    ]);
    const visitorOne = await createVisitor(cKey);
    const visitorTwo = await createVisitor(cKey);
    const firstPending = sendMessage(cKey, visitorOne.sessionId, visitorOne.visitorToken, "one", "c-one");
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const active = await db.one<{ id: string }>(
        `select id from runs where session_id = $1 and status = any($2::text[]) limit 1`,
        [visitorOne.sessionId, ["accepted", "queued", "running"]],
      );
      if (active) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const busy = await sendMessage(cKey, visitorTwo.sessionId, visitorTwo.visitorToken, "two", "c-two");
    expect(busy.status).toBe(429);
    expect(busy.body?.error.code).toBe("CHANNEL_RUN_LIMIT");
    expect(Number(busy.body?.error.retryAfterSeconds)).toBeGreaterThan(0);
    expect(busy.headers["retry-after"]).toBeTruthy();
    const firstDone = await firstPending;
    expect(firstDone.status, JSON.stringify(firstDone.body)).toBe(200);
    const secondAfter = await sendMessage(cKey, visitorTwo.sessionId, visitorTwo.visitorToken, "two", "c-two");
    expect(secondAfter.status, JSON.stringify(secondAfter.body)).toBe(200);

    // Spending cap checks existing usage accounting before dispatch; retries
    // never double-charge.
    const spendChannel = await createChannel({
      name: "Spend",
      limits: {
        monthlySpendCapUsd: 0.01,
        maxVisitorMessagesPerConversation: 10,
        maxMessageChars: 100,
      },
    });
    const sKey = spendChannel.publicKey as string;
    model = createScriptedModelAdapter([{ content: "spent reply" }]);
    const spendVisitor = await createVisitor(sKey);
    const spentRun = await sendMessage(sKey, spendVisitor.sessionId, spendVisitor.visitorToken, "spend", "spend-one");
    expect(spentRun.status, JSON.stringify(spentRun.body)).toBe(200);
    await db.query(
      `insert into usage_cost_records(
         id, tenant_id, run_id, agent_id, deployment_id, kind, model, provider,
         input_tokens, output_tokens, cost_usd, duration_ms
       ) values ('usage-1', 'tenant-a', $1, 'agent-a', 'deployment-a', 'model', 'scripted', 'test',
                 10, 5, 0.01, 50)`,
      [spentRun.body.runId],
    );
    const spendReplay = await sendMessage(sKey, spendVisitor.sessionId, spendVisitor.visitorToken, "spend", "spend-one");
    expect(spendReplay.status).toBe(200);
    expect(spendReplay.body).toMatchObject({ runId: spentRun.body.runId, idempotent: true });
    const spendBlocked = await sendMessage(sKey, spendVisitor.sessionId, spendVisitor.visitorToken, "more", "spend-two");
    expect(spendBlocked.status).toBe(429);
    expect(spendBlocked.body?.error.code).toBe("CHANNEL_USAGE_LIMIT");
    const spendRunCount = await db.one<{ count: string }>(
      `select count(*)::text as count from runs where session_id = $1`,
      [spendVisitor.sessionId],
    );
    expect(Number(spendRunCount?.count)).toBe(1);

    // Per-IP and per-key request rates return stable timing hints.
    const ipChannel = await createChannel({
      name: "Rate IP",
      limits: { requestsPerMinutePerIp: 1, requestsPerMinutePerKey: 100 },
    });
    const ipFirst = await publicRequest("GET", publicPath(ipChannel.publicKey, "/config"));
    expect(ipFirst.status).toBe(200);
    const ipSecond = await publicRequest("GET", publicPath(ipChannel.publicKey, "/config"));
    expect(ipSecond.status).toBe(429);
    expect(ipSecond.body?.error.code).toBe("RATE_LIMITED");
    expect(ipSecond.body?.error.details?.scope).toBe("ip");
    expect(Number(ipSecond.body?.error.retryAfterSeconds)).toBeGreaterThan(0);
    expect(ipSecond.headers["retry-after"]).toBeTruthy();

    const keyChannel = await createChannel({
      name: "Rate Key",
      limits: { requestsPerMinutePerIp: 100, requestsPerMinutePerKey: 1 },
    });
    const keyFirst = await publicRequest("GET", publicPath(keyChannel.publicKey, "/config"));
    expect(keyFirst.status).toBe(200);
    const keySecond = await publicRequest("GET", publicPath(keyChannel.publicKey, "/config"), {
      remoteAddress: "10.0.0.2",
    });
    expect(keySecond.status).toBe(429);
    expect(keySecond.body?.error.details?.scope).toBe("key");
  });

  it("rejects workspace messages to visitor-owned channel sessions", async () => {
    const channel = await createChannel({ limits: { maxVisitorMessagesPerConversation: 1 } });
    const visitor = await createVisitor(channel.publicKey);
    expect((await sendMessage(channel.publicKey, visitor.sessionId, visitor.visitorToken, "hello", "first")).status).toBe(200);
    const attempted = await adminRequest("POST", `/v1/sessions/${visitor.sessionId}/messages`, { content: "operator follow-up" });
    expect(attempted.status).toBe(404);
    expect(attempted.body?.error.code).toBe("NOT_FOUND");
  });

  it("derives restricted execution grants from the deployment and requires operator approval", async () => {
    const channel = await createChannel();
    const key = channel.publicKey as string;
    const agentConfig = {
      instructions: "use the deployed tool",
      model: { model: "scripted" },
      tools: [
        {
          name: "approval_tool",
          description: "Needs operator approval",
          kind: "echo",
          inputSchema: { type: "object", properties: { note: { type: "string" } } },
          requiredGrants: ["deployment:tool-use"],
          requiresApproval: true,
        },
      ],
    };
    await db.query(
      `insert into agent_versions(id, agent_id, version, config, config_hash, published)
       values ('version-tool', 'agent-a', 2, $1::jsonb, 'hash-tool', true)`,
      [JSON.stringify(agentConfig)],
    );
    await db.query(
      `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
       values ('deployment-tool', 'tenant-a', 'agent-a', 'version-tool', 'Tool Live', 'project-a', 'env-a')`,
    );
    await db.query(
      `update environment_pointers set deployment_id = 'deployment-tool', revision = 2 where id = 'pointer-a'`,
    );
    model = createScriptedModelAdapter([
      {
        toolCalls: [
          {
            callId: "call-1",
            name: "approval_tool",
            arguments: { note: "approved by operator" },
          },
        ],
      },
      { content: "finished after approval" },
    ]);
    const visitor = await createVisitor(key);
    const sent = await sendMessage(key, visitor.sessionId, visitor.visitorToken, "use tool", "req-tool");
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.status).toBe("waiting");

    const waitingRun = await db.one<Record<string, any>>(
      `select id, status, principal_id, pending_approvals from runs where id = $1`,
      [sent.body.runId],
    );
    expect(waitingRun?.status).toBe("waiting");
    expect(waitingRun?.principal_id).toBe(`channel-execution:${channel.id}`);
    const approval = await db.one<Record<string, any>>(
      `select request_id, status from approval_requests where run_id = $1`,
      [sent.body.runId],
    );
    expect(approval?.status).toBe("pending");

    // Visitors cannot approve runs or access the workspace approval route.
    const visitorApprove = await publicRequest("POST", `/v1/runs/${sent.body.runId}/approve`, {
      token: visitor.visitorToken,
      origin: null,
      body: { approved: true },
    });
    expect(visitorApprove.status).toBe(401);

    const operatorApprove = await adminRequest("POST", `/v1/runs/${sent.body.runId}/approve`, {
      approved: true,
      requestId: approval?.request_id,
    });
    expect(operatorApprove.status, JSON.stringify(operatorApprove.body)).toBe(200);
    // The restricted identity still has only the deployment tool grant on resume.
    const resumedRun = await db.one<Record<string, any>>(
      `select status, principal_id from runs where id = $1`,
      [sent.body.runId],
    );
    expect(resumedRun?.principal_id).toBe(`channel-execution:${channel.id}`);
    const history = await publicRequest(
      "GET",
      publicPath(key, `/sessions/${encodeURIComponent(visitor.sessionId)}/messages`),
      { token: visitor.visitorToken },
    );
    expect(history.status).toBe(200);
    expect(history.body.messages.map((m: any) => m.role)).toEqual(["user", "assistant"]);
    expect(history.body.messages[1].content).toBe("finished after approval");
  });

  it("atomically reserves channel spend, reconciles retries and handles month rollover", async () => {
    const channel = await createChannel({
      name: "Spend atomic",
      limits: {
        monthlySpendCapUsd: 0.01,
        maxConcurrentRuns: 5,
        maxVisitorMessagesPerConversation: 10,
        maxMessageChars: 100,
      },
    });
    const key = channel.publicKey as string;
    model = createScriptedModelAdapter([
      { content: "first", delayMs: 250, usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.004 } },
      { content: "second", usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.004 } },
      { content: "third", usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 } },
    ]);
    const visitorOne = await createVisitor(key);
    const visitorTwo = await createVisitor(key);
    const firstPending = sendMessage(key, visitorOne.sessionId, visitorOne.visitorToken, "one", "budget-c1");
    let activeRun: { id: string } | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      activeRun = await db.one<{ id: string }>(
        `select id from runs where session_id = $1 and status = any($2::text[]) limit 1`,
        [visitorOne.sessionId, ["accepted", "queued", "running"]],
      );
      if (activeRun) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(activeRun?.id).toBeTruthy();

    // An idempotent replay while the first run is active reuses the original
    // run and does not create a second reservation or consume capacity.
    const replayDuring = await sendMessage(key, visitorOne.sessionId, visitorOne.visitorToken, "one", "budget-c1");
    expect(replayDuring.status, JSON.stringify(replayDuring.body)).toBe(200);
    expect(replayDuring.body).toMatchObject({ runId: activeRun!.id, idempotent: true });
    const replayReservations = await db.one<{ count: number }>(
      `select count(*)::int as count from channel_spend_reservations where run_id = $1`,
      [activeRun!.id],
    );
    expect(replayReservations?.count).toBe(1);

    // Concurrent submission is blocked by the first run's active reservation.
    const blockedConcurrent = await sendMessage(
      key,
      visitorTwo.sessionId,
      visitorTwo.visitorToken,
      "two",
      "budget-c2",
    );
    expect(blockedConcurrent.status, JSON.stringify(blockedConcurrent.body)).toBe(429);
    expect(blockedConcurrent.body?.error.code).toBe("CHANNEL_USAGE_LIMIT");
    expect(blockedConcurrent.body?.error.details?.reservedUsd).toBeCloseTo(0.01, 6);

    const first = await firstPending;
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.status).toBe("completed");
    const settled = await db.one<Record<string, any>>(
      `select status, reserved_usd, actual_usd from channel_spend_reservations where run_id = $1`,
      [first.body.runId],
    );
    expect(settled?.status).toBe("settled");
    expect(Number(settled?.reserved_usd)).toBeCloseTo(0.01, 6);
    expect(Number(settled?.actual_usd)).toBeCloseTo(0.004, 6);

    // The released capacity allows the second visitor after reconciliation.
    const second = await sendMessage(
      key,
      visitorTwo.sessionId,
      visitorTwo.visitorToken,
      "two",
      "budget-c2",
    );
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.status).toBe("completed");

    // Prior-month usage is outside the current monthly cap window.
    await db.query(
      `insert into usage_cost_records(
         id, tenant_id, run_id, agent_id, deployment_id, kind, model, provider,
         input_tokens, output_tokens, cost_usd, duration_ms, created_at
       ) values ('usage-old-month', 'tenant-a', $1, 'agent-a', 'deployment-a', 'model', 'scripted',
                 'test', 10, 5, 0.01, 50, date_trunc('month', now()) - interval '1 day')`,
      [first.body.runId],
    );
    const third = await sendMessage(key, visitorOne.sessionId, visitorOne.visitorToken, "three", "budget-c3");
    expect(third.status, JSON.stringify(third.body)).toBe(200);
    expect(third.body.status).toBe("completed");

    // Current-month usage at the cap blocks further submissions.
    await db.query(
      `insert into usage_cost_records(
         id, tenant_id, run_id, agent_id, deployment_id, kind, model, provider,
         input_tokens, output_tokens, cost_usd, duration_ms
       ) values ('usage-current-month', 'tenant-a', $1, 'agent-a', 'deployment-a', 'model', 'scripted',
                 'test', 10, 5, 0.002, 50)`,
      [second.body.runId],
    );
    const overCap = await sendMessage(key, visitorTwo.sessionId, visitorTwo.visitorToken, "over", "budget-c4");
    expect(overCap.status).toBe(429);
    expect(overCap.body?.error.code).toBe("CHANNEL_USAGE_LIMIT");
  });

  it("releases channel spend reservations on terminal failure and bounds one run's cost", async () => {
    const failureChannel = await createChannel({
      name: "Spend failure",
      limits: {
        monthlySpendCapUsd: 0.001,
        maxConcurrentRuns: 2,
        maxVisitorMessagesPerConversation: 10,
        maxMessageChars: 100,
      },
    });
    const failureKey = failureChannel.publicKey as string;
    model = createScriptedModelAdapter([
      { error: new Error("scripted failure") },
      { content: "recovered" },
    ]);
    const failureVisitor = await createVisitor(failureKey);
    const failed = await sendMessage(failureKey, failureVisitor.sessionId, failureVisitor.visitorToken, "fail", "fail-1");
    expect(failed.status, JSON.stringify(failed.body)).toBe(200);
    const failedRun = await db.one<{ status: string }>(`select status from runs where id = $1`, [failed.body.runId]);
    expect(failedRun?.status).toBe("failed");
    const released = await db.one<{ status: string }>(
      `select status from channel_spend_reservations where run_id = $1`,
      [failed.body.runId],
    );
    expect(released?.status).toBe("released");
    const afterFailure = await sendMessage(
      failureKey,
      failureVisitor.sessionId,
      failureVisitor.visitorToken,
      "again",
      "fail-2",
    );
    expect(afterFailure.status, JSON.stringify(afterFailure.body)).toBe(200);
    expect(afterFailure.body.status).toBe("completed");

    const agentConfig = {
      instructions: "use the budgeted tool",
      model: { model: "scripted" },
      tools: [
        {
          name: "budget_tool",
          description: "echo tool",
          kind: "echo",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    };
    await db.query(
      `insert into agent_versions(id, agent_id, version, config, config_hash, published)
       values ('version-budget', 'agent-a', 2, $1::jsonb, 'hash-budget', true)`,
      [JSON.stringify(agentConfig)],
    );
    await db.query(
      `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
       values ('deployment-budget', 'tenant-a', 'agent-a', 'version-budget', 'Budget Live', 'project-a', 'env-a')`,
    );
    await db.query(
      `update environment_pointers set deployment_id = 'deployment-budget', revision = 2 where id = 'pointer-a'`,
    );
    const budgetChannel = await createChannel({
      name: "Spend single run",
      limits: {
        monthlySpendCapUsd: 0.004,
        maxConcurrentRuns: 2,
        maxVisitorMessagesPerConversation: 10,
        maxMessageChars: 100,
      },
    });
    const budgetKey = budgetChannel.publicKey as string;
    model = createScriptedModelAdapter([
      {
        content: "",
        toolCalls: [{ callId: "budget-call", name: "budget_tool", arguments: {} }],
        usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.004 },
      },
      { content: "must not be reached", usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.004 } },
    ]);
    const budgetVisitor = await createVisitor(budgetKey);
    const budgeted = await sendMessage(
      budgetKey,
      budgetVisitor.sessionId,
      budgetVisitor.visitorToken,
      "spend",
      "budget-single-1",
    );
    expect(budgeted.status, JSON.stringify(budgeted.body)).toBe(200);
    expect(budgeted.body.status).toBe("completed");
    expect(model.calls).toHaveLength(1);
    const runCost = await db.one<{ total: string | number }>(
      `select coalesce(sum(cost_usd), 0) as total from usage_cost_records where run_id = $1`,
      [budgeted.body.runId],
    );
    expect(Number(runCost?.total)).toBeCloseTo(0.004, 6);
    const overBudget = await sendMessage(
      budgetKey,
      budgetVisitor.sessionId,
      budgetVisitor.visitorToken,
      "more",
      "budget-single-2",
    );
    expect(overBudget.status).toBe(429);
    expect(overBudget.body?.error.code).toBe("CHANNEL_USAGE_LIMIT");
  });

  it("grants channel tool authority only from immutable deployment bindings", async () => {
    await db.query(
      `insert into tools(id, tenant_id, name, kind, schema, config)
       values ('grant-tool', 'tenant-a', 'grant_tool', 'echo', '{}'::jsonb, '{}'::jsonb)`,
    );
    await db.query(
      `insert into tool_versions(id, tool_id, version, schema, config, config_hash)
       values
         ('grant-tool-v1', 'grant-tool', 1, '{}'::jsonb, '{"requiredGrants":["deployment:bound"]}'::jsonb, 'grant-h1'),
         ('grant-tool-v2', 'grant-tool', 2, '{}'::jsonb, '{"requiredGrants":["deployment:mutable"]}'::jsonb, 'grant-h2')`,
    );
    await db.query(
      `insert into agent_versions(id, agent_id, version, config, config_hash, published)
       values ('version-grants', 'agent-a', 3,
               '{"instructions":"x","model":{"model":"scripted"},"toolIds":["grant-tool"]}'::jsonb,
               'hash-grants', true)`,
    );
    const unboundConfig = {
      instructions: "x",
      model: { model: "scripted" },
      toolIds: ["grant-tool"],
    };
    expect(
      await channelExecutionGrants(db, "tenant-a", "version-grants", unboundConfig as never),
    ).toEqual([]);
    await db.query(
      `insert into agent_version_tools(version_id, tool_id, tool_version_id, grants)
       values ('version-grants', 'grant-tool', 'grant-tool-v1', '["binding:fallback"]'::jsonb)`,
    );
    expect(
      await channelExecutionGrants(db, "tenant-a", "version-grants", unboundConfig as never),
    ).toEqual(["deployment:bound"]);
  });
});
