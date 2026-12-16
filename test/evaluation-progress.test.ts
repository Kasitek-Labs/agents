import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for evaluation progress tests");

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
  workerId: "evaluation-progress-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const suitePayload = {
  schemaVersion: "1.0",
  id: "progress-suite",
  title: "Progress suite",
  suiteKind: "regression",
  tasks: [
    {
      id: "tone",
      title: "Tone",
      turns: [{ content: "Technician is late" }],
      graders: [{ type: "text", op: "contains", value: "sorry" }],
    },
  ],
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

interface StreamEvent {
  id: string;
  type: string;
  data: any;
}

async function collectStream(
  runId: string,
  token: string,
  options: { lastEventId?: string; until?: (events: StreamEvent[]) => boolean; timeoutMs?: number } = {},
): Promise<{ events: StreamEvent[]; controller: AbortController }> {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/v1/evaluations/runs/${runId}/events/stream`, {
    headers: {
      authorization: `Bearer ${token}`,
      ...(options.lastEventId ? { "last-event-id": options.lastEventId } : {}),
    },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  const events: StreamEvent[] = [];
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  let pendingRead: Promise<{ done: boolean; value?: Uint8Array }> | null = null;
  while (Date.now() < deadline) {
    if (options.until?.(events)) break;
    pendingRead ??= reader.read();
    const chunk = await Promise.race([
      pendingRead,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
    ]);
    if (chunk === null) continue;
    pendingRead = null;
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf("\n\n");
      let id = "";
      let type = "message";
      const dataLines: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("id:")) id = line.slice(3).trim();
        else if (line.startsWith("event:")) type = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      if (!id && dataLines.length === 0) continue;
      let data: any;
      try {
        data = JSON.parse(dataLines.join("\n"));
      } catch {
        data = dataLines.join("\n");
      }
      events.push({ id, type, data });
    }
  }
  return { events, controller };
}

let agentId: string;
let suiteId: string;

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
  const turns = Array.from({ length: 30 }, () => ({ content: "sorry, checking now", delayMs: 300 }));
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter(turns) });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;

  const suite = await request("POST", "/v1/evaluations/suites", { name: "progress-suite", payload: suitePayload });
  expect(suite.status).toBe(201);
  suiteId = suite.body.resource.id;
  await request("POST", `/v1/evaluations/suites/${suiteId}/publish`, { expectedRevision: 1 });

  const created = await request("POST", "/v1/agents", {
    name: "candidate-agent",
    config: { instructions: "Coordinate jobs.", model: { model: "scripted" } },
  });
  expect(created.status).toBe(200);
  agentId = created.body.id;
  const activated = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: created.body.versionId });
  expect(activated.status).toBe(201);
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

async function startRun(repeat = 2) {
  const started = await request("POST", "/v1/evaluations/runs", {
    suiteId,
    mode: "sandbox",
    target: { versionId: (await request("GET", `/v1/agents/${agentId}`)).body.versions[0].id },
    repeat,
    maxConcurrent: 1,
  });
  expect(started.status).toBe(202);
  return started.body.run.id as string;
}

describe("AGT-65 evaluation progress streams and trace gating", () => {
  it("streams queued→terminal with reconnect, duplicate suppression and snapshot recovery", async () => {
    const runId = await startRun(2);

    // First subscription: interrupt after the first event burst.
    const first = await collectStream(runId, "test-key", {
      until: (events) => events.length >= 2,
      timeoutMs: 10_000,
    });
    first.controller.abort();
    expect(first.events.length).toBeGreaterThanOrEqual(2);
    const firstIds = first.events.map((e) => Number(e.id)).filter((n) => Number.isFinite(n));
    expect(firstIds).toEqual([...firstIds].sort((a, b) => a - b));
    const cursor = first.events[first.events.length - 1].id;

    // Reconnect from cursor: only later events, no duplicates.
    const second = await collectStream(runId, "test-key", {
      lastEventId: cursor,
      until: (events) => events.some((e) => e.type === "run.completed"),
      timeoutMs: 20_000,
    });
    second.controller.abort();
    const secondIds = second.events.map((e) => Number(e.id)).filter((n) => Number.isFinite(n));
    expect(secondIds.every((id) => id > Number(cursor))).toBe(true);
    expect(new Set(secondIds).size).toBe(secondIds.length);
    expect(second.events.some((e) => e.type === "trial.completed")).toBe(true);

    // Interrupt a second time and recover via an out-of-range cursor snapshot.
    const third = await collectStream(runId, "test-key", {
      lastEventId: "999999999",
      until: (events) => events.some((e) => e.type === "snapshot"),
      timeoutMs: 10_000,
    });
    third.controller.abort();
    const snapshot = third.events.find((e) => e.type === "snapshot");
    expect(snapshot).toBeTruthy();
    expect(snapshot!.data.run.status).toBe("completed");
    expect(snapshot!.data.trials).toHaveLength(2);
  }, 90_000);

  it("closes live subscriptions when browser-session access is revoked", async () => {
    const runId = await startRun(3);
    const minted = await request("POST", "/v1/embedded-sessions", {
      audience: "field-manager",
      allowedOrigins: ["https://app.example"],
      principalId: "user-a",
      agentId,
    });
    expect(minted.status).toBe(201);
    const token = minted.body.session.token as string;
    const sessionRowId = minted.body.session.id as string;

    const response = await fetch(`${baseUrl}/v1/evaluations/runs/${runId}/events/stream`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let collected = "";
    let revoked = false;
    const deadline = Date.now() + 20_000;
    let pendingRead: Promise<{ done: boolean; value?: Uint8Array }> | null = null;
    while (Date.now() < deadline) {
      pendingRead ??= reader.read();
      const chunk = await Promise.race([
        pendingRead,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 200)),
      ]);
      if (chunk === null) continue;
      pendingRead = null;
      if (chunk.done) break;
      collected += decoder.decode(chunk.value, { stream: true });
      if (!revoked && collected.includes("event: trial.completed")) {
        revoked = true;
        await db.query(`update browser_sessions set revoked_at = now() where id = $1`, [sessionRowId]);
      }
      if (collected.includes("event: closed")) break;
    }
    await reader.cancel().catch(() => undefined);
    expect(revoked).toBe(true);
    expect(collected).toContain("event: trial.completed");
    expect(collected).toContain("event: closed");
    expect(collected).toContain("authorization_lost");
  }, 90_000);

  it("gates full diagnostics behind the trace permission and filters trials", async () => {
    const runId = await startRun(1);
    const deadline = Date.now() + 20_000;
    for (;;) {
      const current = await request("GET", `/v1/evaluations/runs/${runId}`);
      if (current.body.run.status === "completed") break;
      if (Date.now() > deadline) throw new Error("run did not complete");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const safe = await request("GET", `/v1/evaluations/runs/${runId}/trials`, undefined, "test-key-user");
    expect(safe.body.traceVisible).toBe(false);
    expect(safe.body.trials[0].executionSummary.finalOutput).toBeUndefined();
    expect(safe.body.trials[0].grades[0].message).toBeUndefined();

    const full = await request("GET", `/v1/evaluations/runs/${runId}/trials`, undefined, "test-key");
    expect(full.body.traceVisible).toBe(true);
    expect(full.body.trials[0].executionSummary.finalOutput).toContain("sorry");

    const filtered = await request("GET", `/v1/evaluations/runs/${runId}/trials?status=completed&passed=true`, undefined, "test-key");
    expect(filtered.body.trials).toHaveLength(1);
    const noneMatching = await request("GET", `/v1/evaluations/runs/${runId}/trials?status=failed`, undefined, "test-key");
    expect(noneMatching.body.trials).toHaveLength(0);

    const detail = await request("GET", `/v1/evaluations/runs/${runId}/trials/tone:1`, undefined, "test-key-user");
    expect(detail.body.traceVisible).toBe(false);
    expect(detail.body.trial.executionSummary.finalOutput).toBeUndefined();

    const evidence = await request("GET", `/v1/evaluations/runs/${runId}/evidence`, undefined, "test-key-user");
    expect(evidence.body.evidence.links.stream).toBe(`/v1/evaluations/runs/${runId}/events/stream`);
    expect(evidence.body.evidence.passedTrials).toBe(1);

    // Granting the trace permission reveals full diagnostics to user-a.
    await db.query(`update principals set grants = '["evaluations:trace"]'::jsonb where id = 'user-a'`);
    const granted = await request("GET", `/v1/evaluations/runs/${runId}/trials`, undefined, "test-key-user");
    expect(granted.body.traceVisible).toBe(true);
    expect(granted.body.trials[0].executionSummary.finalOutput).toContain("sorry");
  }, 90_000);
});
