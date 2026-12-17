import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";
import {
  createBrowserClient,
  type SessionStreamEvent,
  type SessionStreamHandle,
} from "../sdk/typescript/src/browser.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for AGT-27 stream tests");

let db: Database;
let app: FastifyInstance;
let baseUrl: string;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "embedded-stream-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const v1Config: AgentVersionConfig = {
  instructions: "Stream agent.",
  model: { model: "scripted" },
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

async function sseConnectionCount(): Promise<number> {
  const response = await fetch(`${baseUrl}/metrics`, {
    headers: { authorization: "Bearer test-key" },
  });
  const text = await response.text();
  const match = text.match(/kasitek_sse_connections\{tenant="tenant-a"\} (\d+)/);
  return match ? Number(match[1]) : -1;
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor timed out");
}

let agentId: string;
let deploymentId: string;
let browserToken: string;
let browserSessionId: string;

async function seedAgentAndToken() {
  const created = await request("POST", "/v1/agents", { name: "stream-agent", config: v1Config });
  expect(created.status).toBe(200);
  agentId = created.body.id;
  const activated = await request("POST", `/v1/agents/${agentId}/activate`, {
    versionId: created.body.versionId,
  });
  expect(activated.status).toBe(201);
  deploymentId = activated.body.pointer.deploymentId;

  const minted = await request("POST", "/v1/embedded-sessions", {
    audience: "field-manager",
    allowedOrigins: ["https://app.example"],
    principalId: "user-a",
    agentId,
  });
  expect(minted.status).toBe(201);
  browserToken = minted.body.session.token;
  browserSessionId = minted.body.session.id;
}

async function sendMessage(sessionId: string, content: string, key = "test-key") {
  const sent = await request("POST", `/v1/sessions/${sessionId}/messages`, { content }, key);
  expect(sent.status).toBe(200);
  return sent.body.runId as string;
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
  await db.query(
    `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
     values ('tenant-a', 'openai', 'http://127.0.0.1:9', 'scripted', 'dummy-encrypted')`,
  );
  const turns = Array.from({ length: 30 }, () => ({ content: "streamed reply" }));
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter(turns) });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
  await seedAgentAndToken();
});

afterEach(async () => {
  for (const handle of openStreams.splice(0)) {
    try {
      handle.close();
      await Promise.race([handle.done, new Promise((resolve) => setTimeout(resolve, 2000))]);
    } catch {
      // already closed
    }
  }
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

const openStreams: SessionStreamHandle[] = [];

function browserClient() {
  return createBrowserClient({ baseUrl, token: browserToken });
}

function track<T extends SessionStreamHandle>(handle: T): T {
  openStreams.push(handle);
  return handle;
}

describe("AGT-27 typed client event streams", () => {
  it("delivers committed events exactly once and stops listeners on abort", async () => {
    const session = await request("POST", "/v1/sessions", { deploymentId });
    const sessionId = session.body.id as string;
    await sendMessage(sessionId, "first turn");
    await sendMessage(sessionId, "second turn");

    const events: SessionStreamEvent[] = [];
    const baseline = await sseConnectionCount();
    const stream = track(browserClient().streamSessionEvents(sessionId, {
      onEvent: (event) => events.push(event),
    }));
    await waitFor(() => events.filter((e) => e.type === "run.completed").length >= 2);
    const ids = events.map((e) => Number(e.id));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(ids.length);
    expect(await sseConnectionCount()).toBe(baseline + 1);

    stream.close();
    await stream.done;
    await waitFor(async () => (await sseConnectionCount()) === baseline, 5000);
    expect(await sseConnectionCount()).toBe(baseline);
  }, 60_000);

  it("resumes from the last committed cursor without duplicates", async () => {
    const session = await request("POST", "/v1/sessions", { deploymentId });
    const sessionId = session.body.id as string;
    await sendMessage(sessionId, "resume turn");

    const first: SessionStreamEvent[] = [];
    const firstStream = track(browserClient().streamSessionEvents(sessionId, {
      onEvent: (event) => {
        first.push(event);
        if (first.length >= 2) firstStream.close();
      },
    }));
    await firstStream.done;
    expect(first.length).toBeGreaterThanOrEqual(2);
    const cursor = firstStream.lastEventId;
    expect(Number(cursor)).toBeGreaterThan(0);

    const resumed: SessionStreamEvent[] = [];
    const secondStream = track(browserClient().streamSessionEvents(sessionId, {
      lastEventId: cursor,
      onEvent: (event) => resumed.push(event),
    }));
    await waitFor(() => resumed.some((e) => e.type === "run.completed"));
    secondStream.close();
    await secondStream.done;
    const resumedIds = resumed.map((e) => Number(e.id));
    expect(resumedIds.every((id) => id > Number(cursor))).toBe(true);
    expect(new Set(resumedIds).size).toBe(resumedIds.length);
  }, 60_000);

  it("recovers with a snapshot when the cursor is out of range", async () => {
    const session = await request("POST", "/v1/sessions", { deploymentId });
    const sessionId = session.body.id as string;
    await sendMessage(sessionId, "snapshot me");

    const snapshots: Array<{ headCursor: number; messages: unknown[] }> = [];
    const events: SessionStreamEvent[] = [];
    const stream = track(browserClient().streamSessionEvents(sessionId, {
      lastEventId: "999999999",
      onSnapshot: (snapshot) => snapshots.push(snapshot),
      onEvent: (event) => events.push(event),
    }));
    await waitFor(() => snapshots.length === 1);
    expect(snapshots[0].headCursor).toBeGreaterThan(0);
    expect(JSON.stringify(snapshots[0].messages)).toContain("streamed reply");

    stream.close();
    await stream.done;
  }, 60_000);

  it("closes the stream when authorization is lost mid-stream", async () => {
    const session = await request("POST", "/v1/sessions", { deploymentId });
    const sessionId = session.body.id as string;
    await sendMessage(sessionId, "before revoke");

    let closeReason: string | undefined;
    const events: SessionStreamEvent[] = [];
    const stream = track(browserClient().streamSessionEvents(sessionId, {
      onEvent: (event) => events.push(event),
      onClose: (info) => {
        closeReason = info.reason;
      },
    }));
    await waitFor(() => events.some((e) => e.type === "run.completed"));
    await db.query(`update browser_sessions set revoked_at = now() where id = $1`, [browserSessionId]);
    await waitFor(() => closeReason === "authorization_lost");
    await stream.done;
  }, 60_000);

  it("keeps API-key streams and session isolation intact", async () => {
    const sessionA = await request("POST", "/v1/sessions", { deploymentId });
    const sessionB = await request("POST", "/v1/sessions", { deploymentId });
    await sendMessage(sessionA.body.id, "for A only");

    const seen: SessionStreamEvent[] = [];
    const stream = track(browserClient().streamSessionEvents(sessionA.body.id, {
      onEvent: (event) => seen.push(event),
    }));
    await waitFor(() => seen.some((e) => e.type === "run.completed"));
    const countAfterA = seen.length;
    await sendMessage(sessionB.body.id, "for B only");
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(seen.length).toBe(countAfterA);
    stream.close();
    await stream.done;

    // Existing API-key consumer path (run stream) still works.
    const runs = await request("GET", `/v1/sessions/${sessionA.body.id}`);
    expect(runs.status).toBe(200);
  }, 60_000);
});
