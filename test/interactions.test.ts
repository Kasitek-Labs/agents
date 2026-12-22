import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter, type ScriptedTurn } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for interaction tests");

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
  workerId: "interaction-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const agentConfig: AgentVersionConfig = {
  instructions: "Ask the user when needed.",
  model: { model: "scripted" },
  tools: [
    {
      name: "ask_user",
      description: "Ask the user a question and wait for a committed response",
      kind: "custom",
      interaction: true,
      inputSchema: {
        type: "object",
        properties: {
          prompt: { type: "string" },
          kind: { type: "string" },
          interactionId: { type: "string" },
          fields: { type: "array" },
        },
      },
    },
  ] as AgentVersionConfig["tools"],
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

async function startWith(turns: ScriptedTurn[]) {
  if (app) await app.close();
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter(turns) });
  await app.listen({ port: 0, host: "127.0.0.1" });
}

let agentId: string;
let deploymentId: string;
let sessionId: string;

async function seedAgent() {
  const created = await request("POST", "/v1/agents", { name: "ask-agent", config: agentConfig });
  expect(created.status).toBe(200);
  agentId = created.body.id;
  const activated = await request("POST", `/v1/agents/${agentId}/activate`, {
    versionId: created.body.versionId,
  });
  expect(activated.status).toBe(201);
  deploymentId = activated.body.pointer.deploymentId;
  const session = await request("POST", "/v1/sessions", { deploymentId }, "test-key-user");
  expect(session.status).toBe(200);
  sessionId = session.body.id;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor timed out");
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
    principalId: "user-b",
    role: "user",
    grants: [],
    apiKey: "test-key-user-b",
  });
  await db.query(
    `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
     values ('tenant-a', 'openai', 'http://127.0.0.1:9', 'scripted', 'dummy-encrypted')`,
  );
  await startWith(Array.from({ length: 10 }, () => ({ content: "ok" })));
  await seedAgent();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-29 persisted interactions", () => {
  it("commits a response once, returns identical retries, and conflicts on different answers", async () => {
    const created = await request("POST", "/v1/interactions", {
      sessionId,
      kind: "selection",
      prompt: "Pick one",
      fields: [{ name: "choice", required: true, options: ["a", "b"] }],
      responderPrincipalId: "user-a",
    });
    expect(created.status).toBe(201);
    const interactionId = created.body.interaction.id as string;
    expect(created.body.interaction).toMatchObject({ status: "pending", revision: 1, principalId: "user-a" });

    const pending = await request("GET", `/v1/interactions/pending?sessionId=${sessionId}`, undefined, "test-key-user");
    expect(pending.body.interactions).toHaveLength(1);
    expect(pending.body.interactions[0].deliveredAt).toBeTruthy();

    const otherUserView = await request("GET", `/v1/interactions/${interactionId}`, undefined, "test-key-user-b");
    expect(otherUserView.status).toBe(404);
    const otherUserRespond = await request(
      "POST",
      `/v1/interactions/${interactionId}/respond`,
      { revision: 1, response: { choice: "b" } },
      "test-key-user-b",
    );
    expect(otherUserRespond.status).toBe(404);

    const responded = await request(
      "POST",
      `/v1/interactions/${interactionId}/respond`,
      { revision: 1, response: { choice: "a" } },
      "test-key-user",
    );
    expect(responded.status).toBe(200);
    expect(responded.body.receipt).toMatchObject({ interactionId, status: "responded", revision: 2, response: { choice: "a" } });

    const retry = await request(
      "POST",
      `/v1/interactions/${interactionId}/respond`,
      { revision: 1, response: { choice: "a" } },
      "test-key-user",
    );
    expect(retry.status).toBe(200);
    expect(retry.body.receipt).toEqual(responded.body.receipt);

    const different = await request(
      "POST",
      `/v1/interactions/${interactionId}/respond`,
      { revision: 1, response: { choice: "b" } },
      "test-key-user",
    );
    expect(different.status).toBe(409);
  });

  it("rejects stale revisions, races two responders to exactly one commit, and expires by deadline", async () => {
    const created = await request("POST", "/v1/interactions", {
      sessionId,
      kind: "input",
      fields: [{ name: "answer", required: true }],
      responderPrincipalId: "user-a",
    });
    const interactionId = created.body.interaction.id as string;
    const stale = await request(
      "POST",
      `/v1/interactions/${interactionId}/respond`,
      { revision: 99, response: { answer: "x" } },
      "test-key-user",
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("REVISION_CONFLICT");

    const [first, second] = await Promise.all([
      request("POST", `/v1/interactions/${interactionId}/respond`, { revision: 1, response: { answer: "one" } }, "test-key-user"),
      request("POST", `/v1/interactions/${interactionId}/respond`, { revision: 1, response: { answer: "two" } }, "test-key-user"),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const stored = await db.one<{ response: Record<string, unknown> }>(
      `select response from interaction_requests where id = $1`,
      [interactionId],
    );
    expect(["one", "two"]).toContain(stored?.response.answer);

    const expiring = await request("POST", "/v1/interactions", {
      sessionId,
      kind: "input",
      fields: [{ name: "answer", required: true }],
      deadlineSeconds: 60,
      responderPrincipalId: "user-a",
    });
    const expiringId = expiring.body.interaction.id as string;
    await db.query(`update interaction_requests set deadline_at = now() - interval '1 second' where id = $1`, [expiringId]);
    const late = await request(
      "POST",
      `/v1/interactions/${expiringId}/respond`,
      { revision: 1, response: { answer: "late" } },
      "test-key-user",
    );
    expect(late.status).toBe(410);
    const view = await request("GET", `/v1/interactions/${expiringId}`, undefined, "test-key-user");
    expect(view.body.interaction.status).toBe("expired");
  });

  it("does not let a selection complete an approval, and cancels by revision", async () => {
    const selection = await request("POST", "/v1/interactions", {
      sessionId,
      kind: "selection",
      fields: [{ name: "choice", required: true, options: ["a"] }],
      responderPrincipalId: "user-a",
    });
    const selectionId = selection.body.interaction.id as string;
    const approvalAttempt = await request(
      "POST",
      `/v1/interactions/${selectionId}/respond`,
      { revision: 1, response: { choice: "a", decision: "approved" } },
      "test-key-user",
    );
    expect(approvalAttempt.status).toBe(400);
    expect(approvalAttempt.body.error.code).toBe("SELECTION_CANNOT_APPROVE");

    const approval = await request("POST", "/v1/interactions", {
      sessionId,
      kind: "approval",
      fields: [{ name: "decision", required: true }],
      responderPrincipalId: "user-a",
    });
    const approvalId = approval.body.interaction.id as string;
    const decided = await request(
      "POST",
      `/v1/interactions/${approvalId}/respond`,
      { revision: 1, response: { decision: "approved" } },
      "test-key-user",
    );
    expect(decided.status).toBe(200);

    const cancellable = await request("POST", "/v1/interactions", {
      sessionId,
      kind: "input",
      fields: [{ name: "answer" }],
      responderPrincipalId: "user-a",
    });
    const cancelId = cancellable.body.interaction.id as string;
    const cancelled = await request("POST", `/v1/interactions/${cancelId}/cancel`, { revision: 1 });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.receipt).toMatchObject({ status: "cancelled", revision: 2 });
    const afterCancel = await request(
      "POST",
      `/v1/interactions/${cancelId}/respond`,
      { revision: 1, response: { answer: "x" } },
      "test-key-user",
    );
    expect(afterCancel.status).toBe(409);
  });

  it("adopts a response committed before the worker begins waiting", async () => {
    const created = await request("POST", "/v1/interactions", {
      sessionId,
      kind: "input",
      prompt: "Your name?",
      fields: [{ name: "name", required: true }],
      responderPrincipalId: "user-a",
    });
    const interactionId = created.body.interaction.id as string;
    const preResponded = await request(
      "POST",
      `/v1/interactions/${interactionId}/respond`,
      { revision: 1, response: { name: "Ada" } },
      "test-key-user",
    );
    expect(preResponded.status).toBe(200);

    // Rebuild with the real interaction id baked into the script.
    await startWith([
      { toolCalls: [{ callId: "c1", name: "ask_user", arguments: { interactionId } }] },
      { content: "got it" },
    ]);
    const sent = await request(
      "POST",
      `/v1/sessions/${sessionId}/messages`,
      { content: "ask me" },
      "test-key-user",
    );
    expect(sent.status).toBe(200);
    const transcript = await request("GET", `/v1/sessions/${sessionId}/transcript`);
    expect(JSON.stringify(transcript.body)).toContain("Ada");
  }, 60_000);

  it("waits for a live response through the executor bridge", async () => {
    await startWith([
      {
        toolCalls: [
          {
            callId: "c1",
            name: "ask_user",
            arguments: {
              prompt: "Pick a colour",
              kind: "selection",
              fields: [{ name: "colour", required: true, options: ["red", "blue"] }],
            },
          },
        ],
      },
      { content: "thanks" },
    ]);
    const sending = request("POST", `/v1/sessions/${sessionId}/messages`, { content: "ask me" }, "test-key-user");
    await waitFor(async () => {
      const row = await db.one<{ id: string }>(
        `select id from interaction_requests where session_id = $1 and status = 'pending'`,
        [sessionId],
      );
      return Boolean(row);
    });
    const pending = await db.one<{ id: string; revision: number }>(
      `select id, revision from interaction_requests where session_id = $1 and status = 'pending'`,
      [sessionId],
    );
    const responded = await request(
      "POST",
      `/v1/interactions/${pending!.id}/respond`,
      { revision: pending!.revision, response: { colour: "blue" } },
      "test-key-user",
    );
    expect(responded.status).toBe(200);
    const sent = await sending;
    expect(sent.status).toBe(200);
    const transcript = await request("GET", `/v1/sessions/${sessionId}/transcript`);
    expect(JSON.stringify(transcript.body)).toContain("blue");
  }, 60_000);
});

describe("AGT-30 component descriptors on interactions", () => {
  it("validates builtin components, rejects unknown/outdated/executable payloads, and normalizes picker fields", async () => {
    const unknown = await request("POST", "/v1/interactions", {
      sessionId,
      kind: "input",
      fields: [{ name: "choice" }],
      component: { name: "mystery-widget", version: 1 },
      responderPrincipalId: "user-a",
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.code).toBe("COMPONENT_NOT_REGISTERED");

    const outdated = await request("POST", "/v1/interactions", {
      sessionId,
      kind: "input",
      fields: [{ name: "choice" }],
      component: { name: "selection", version: 99 },
      responderPrincipalId: "user-a",
    });
    expect(outdated.status).toBe(400);
    expect(outdated.body.error.code).toBe("COMPONENT_VERSION_UNSUPPORTED");

    const executable = await request("POST", "/v1/interactions", {
      sessionId,
      kind: "input",
      fields: [{ name: "choice" }],
      component: { name: "selection", version: 1, props: { onClick: "steal()" } },
      responderPrincipalId: "user-a",
    });
    expect(executable.status).toBe(400);
    expect(executable.body.error.code).toBe("COMPONENT_PAYLOAD_REJECTED");

    const custom = await request("POST", "/v1/interactions", {
      sessionId,
      kind: "input",
      fields: [{ name: "answer" }],
      component: { name: "host-widget", version: 1, custom: true, props: { label: "Hi" } },
      responderPrincipalId: "user-a",
    });
    expect(custom.status).toBe(201);
    expect(custom.body.interaction.schemaSnapshot.component).toMatchObject({ name: "host-widget", custom: true });

    const picker = await request("POST", "/v1/interactions", {
      sessionId,
      kind: "selection",
      component: {
        name: "technician-picker",
        version: 1,
        props: { technicians: [{ id: "tech-1", label: "Tech One" }, { id: "tech-2", label: "Tech Two" }] },
      },
      responderPrincipalId: "user-a",
    });
    expect(picker.status).toBe(201);
    expect(picker.body.interaction.schemaSnapshot.fields).toEqual([
      { name: "choice", required: true, options: ["tech-1", "tech-2"] },
    ]);
    const pickerId = picker.body.interaction.id as string;
    const badChoice = await request(
      "POST",
      `/v1/interactions/${pickerId}/respond`,
      { revision: 1, response: { choice: "mallory" } },
      "test-key-user",
    );
    expect(badChoice.status).toBe(400);
    const goodChoice = await request(
      "POST",
      `/v1/interactions/${pickerId}/respond`,
      { revision: 1, response: { choice: "tech-2" } },
      "test-key-user",
    );
    expect(goodChoice.status).toBe(200);
  });
});
