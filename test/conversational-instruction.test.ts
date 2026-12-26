import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type ModelProviderPort, type ModelRequest } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";
import { buildAgentDefinition } from "../packages/core/src/runtime.js";
import { LocalRunExecutor } from "../packages/core/src/executor.js";
import {
  CONVERSATIONAL_INSTRUCTION,
  CONVERSATIONAL_PRECEDENCE,
  isConversationalRun,
} from "../packages/core/src/agent-definition.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for conversational instruction tests");

let db: Database;
let app: FastifyInstance;

const baseConfig: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "conversational-instruction-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const agentConfig: AgentVersionConfig = {
  instructions: "You are Lina, a workspace assistant.",
  model: { model: "scripted" },
};

interface CapturedRequest {
  model: string;
  systemInstructions: string;
  messages: unknown[];
}

/** Capture the actual provider request payload for assertions. */
function captureModel(respond?: (request: ModelRequest, index: number) => Record<string, unknown>) {
  const requests: CapturedRequest[] = [];
  let index = 0;
  const model: ModelProviderPort = {
    id: "capture",
    async generate(request) {
      requests.push(
        JSON.parse(
          JSON.stringify({
            model: request.model,
            systemInstructions: request.systemInstructions,
            messages: request.messages,
          }),
        ) as CapturedRequest,
      );
      const turn = respond?.(request, index) ?? { content: "ok" };
      index += 1;
      const toolCalls = (turn.toolCalls as never) ?? [];
      return {
        content: (turn.content as string) ?? "",
        toolCalls,
        finishReason: (turn.finishReason as never) ?? (Array.isArray(toolCalls) && toolCalls.length > 0 ? "tool_calls" : "stop"),
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      };
    },
  };
  return { model, requests };
}

async function start(
  modelFactory: (config: AgentVersionConfig, tenantId: string) => ModelProviderPort,
  extra: { generateSessionTitles?: boolean } = {},
) {
  if (app) await app.close();
  app = buildApp({
    db,
    config: baseConfig,
    modelFactory,
    ...(extra.generateSessionTitles ? { generateSessionTitles: true } : {}),
  });
  await app.ready();
}

async function request(method: string, url: string, payload?: unknown) {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: "Bearer test-key" },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function createAgent(config: AgentVersionConfig = agentConfig) {
  const created = await request("POST", "/v1/agents", {
    name: `conversational-${randomUUID().slice(0, 8)}`,
    config,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {});
  expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
  return { agentId: created.body.id as string, deploymentId: deployed.body.id as string };
}

async function storedInstructions(agentId: string): Promise<string> {
  const row = await db.one<{ instructions: string }>(
    `select config->>'instructions' as instructions from agent_versions
     where agent_id = $1 order by version desc limit 1`,
    [agentId],
  );
  return row?.instructions ?? "";
}

/** Auxiliary calls (title generation, summaries) are not chat requests. */
function isAuxiliary(entry: CapturedRequest): boolean {
  return (
    entry.systemInstructions.startsWith("You name chat sessions") ||
    entry.systemInstructions.startsWith("You create a durable context checkpoint")
  );
}

function chatRequests(requests: readonly CapturedRequest[]): CapturedRequest[] {
  return requests.filter((entry) => !isAuxiliary(entry));
}

function copies(text: string): number {
  return text.split(CONVERSATIONAL_INSTRUCTION).length - 1;
}

async function waitForRunStatus(runId: string, statuses: readonly string[]): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const row = await db.one<{ status: string }>(`select status from runs where id = $1`, [runId]);
    if (row && statuses.includes(row.status)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`run ${runId} did not reach ${statuses.join("/")}`);
}

function expectChatInstructions(systemInstructions: string, author: string) {
  expect(systemInstructions.startsWith(author)).toBe(true);
  expect(systemInstructions).toContain(CONVERSATIONAL_PRECEDENCE);
  expect(copies(systemInstructions)).toBe(1);
  // The example's own backticks appear once, inside the single approved block.
  expect(systemInstructions.split("`mcp_linear__ListProjects`").length).toBe(2);
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  app = undefined as never;
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("conversational instruction eligibility (#159)", () => {
  it("admits only Live/Draft root and fork chats", () => {
    expect(isConversationalRun({ mode: "live", sessionKind: "root" })).toBe(true);
    expect(isConversationalRun({ mode: "live", sessionKind: "fork" })).toBe(true);
    expect(isConversationalRun({ mode: "draft", sessionKind: "root" })).toBe(true);
    expect(isConversationalRun({ mode: "draft", sessionKind: "fork" })).toBe(true);

    expect(isConversationalRun({ mode: null, sessionKind: "root" })).toBe(false);
    expect(isConversationalRun({ mode: "live", sessionKind: "child" })).toBe(false);
    expect(isConversationalRun({ mode: "live", sessionKind: null })).toBe(false);
    expect(isConversationalRun({ mode: "live", sessionKind: "root", parentRunId: "parent" })).toBe(false);
    expect(
      isConversationalRun({ mode: "live", sessionKind: "root", evaluationIsolated: true }),
    ).toBe(false);
    expect(
      isConversationalRun({ mode: "live", sessionKind: "root", input: { evaluationRunId: "eval-1" } }),
    ).toBe(false);
    expect(
      isConversationalRun({ mode: "live", sessionKind: "root", input: { draftTestRunId: "draft-1" } }),
    ).toBe(false);
  });

  it("sets conversationalToolResults only for an eligible definition", () => {
    const eligible = buildAgentDefinition(
      "chat-agent",
      agentConfig,
      [],
      [],
      undefined,
      undefined,
      undefined,
      [],
      undefined,
      true,
    );
    expect(eligible.conversationalToolResults).toBe(true);
    expect(copies(eligible.instructions)).toBe(1);

    const ineligible = buildAgentDefinition("chat-agent", agentConfig, [], []);
    expect(ineligible.conversationalToolResults).toBeUndefined();
    expect(ineligible.instructions).toBe(agentConfig.instructions);

    const optedOut = buildAgentDefinition(
      "strict-json-agent",
      { ...agentConfig, communicationRule: false },
      [],
      [],
      undefined,
      undefined,
      undefined,
      [],
      undefined,
      true,
    );
    expect(optedOut.conversationalToolResults).toBeUndefined();
    expect(optedOut.instructions).toBe(agentConfig.instructions);
  });
});

describe("conversational instruction request capture (#159)", () => {
  it("reaches every Live turn exactly once without rewriting the stored agent", async () => {
    const { model, requests } = captureModel();
    await start(() => model);
    const author = "Live author instructions: keep exact wording.";
    const { agentId } = await createAgent({ instructions: author, model: { model: "scripted" } });

    const first = await request("POST", "/v1/sessions", {
      agentId,
      message: "How many projects do I have in Linear?",
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const sessionId = first.body.sessionId as string;
    expectChatInstructions(requests[0]!.systemInstructions, author);
    expect(await storedInstructions(agentId)).toBe(author);

    const second = await request("POST", `/v1/sessions/${sessionId}/messages`, {
      content: "Can you check again?",
    });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(requests).toHaveLength(2);
    expectChatInstructions(requests[1]!.systemInstructions, author);
    expect(await storedInstructions(agentId)).toBe(author);
  });

  it("applies to a Draft chat while leaving the draft config untouched", async () => {
    const { model, requests } = captureModel();
    await start(() => model);
    const { agentId } = await createAgent();
    const draftAuthor = "Draft author instructions: preserve this text.";
    const draft = await request("POST", "/v1/agent-drafts", {
      agentId,
      config: { ...agentConfig, instructions: draftAuthor },
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const draftRun = await request("POST", "/v1/sessions", {
      agentId,
      draftId: draft.body.draft.id,
      mode: "draft",
      message: "Draft question",
    });
    expect(draftRun.status, JSON.stringify(draftRun.body)).toBe(200);
    expect(requests).toHaveLength(1);
    expectChatInstructions(requests[0]!.systemInstructions, draftAuthor);
    const storedDraft = await db.one<{ instructions: string }>(
      `select config->>'instructions' as instructions from agent_drafts where id = $1`,
      [draft.body.draft.id],
    );
    expect(storedDraft?.instructions).toBe(draftAuthor);
  });

  it("applies to a forked chat and to manual continuation", async () => {
    const { model, requests } = captureModel((request) => {
      const last = [...(request.messages ?? [])]
        .reverse()
        .find((message) => message.role === "user");
      const text = typeof last?.content === "string" ? last.content : "";
      return text.includes("write a long answer")
        ? { content: "Half an answer", finishReason: "length" }
        : { content: "done" };
    });
    await start(() => model);
    const author = "Fork author instructions.";
    const { agentId } = await createAgent({ instructions: author, model: { model: "scripted" } });
    const created = await request("POST", "/v1/sessions", { agentId, message: "first turn" });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const sessionId = created.body.sessionId as string;

    const fork = await request("POST", `/v1/sessions/${sessionId}/fork`, { atSequence: 1 });
    expect(fork.status, JSON.stringify(fork.body)).toBe(200);
    const forkId = (fork.body.sessionId ?? fork.body.id) as string;
    const forkTurn = await request("POST", `/v1/sessions/${forkId}/messages`, {
      content: "forked question",
    });
    expect(forkTurn.status, JSON.stringify(forkTurn.body)).toBe(200);
    expectChatInstructions(requests.at(-1)!.systemInstructions, author);

    // A length stop on the fork is resumable; the continuation keeps the rule.
    const truncated = await request("POST", `/v1/sessions/${forkId}/messages`, {
      content: "write a long answer",
    });
    expect(truncated.status, JSON.stringify(truncated.body)).toBe(200);
    const continued = await request("POST", `/v1/sessions/${forkId}/continue`, {});
    expect(continued.status, JSON.stringify(continued.body)).toBe(200);
    expectChatInstructions(requests.at(-1)!.systemInstructions, author);
  });

  it("keeps the rule on a retried chat turn", async () => {
    const { model, requests } = captureModel();
    await start(() => model);
    const author = "Retry author instructions.";
    const { agentId } = await createAgent({ instructions: author, model: { model: "scripted" } });
    const created = await request("POST", "/v1/sessions", { agentId, message: "first attempt" });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    await waitForRunStatus(created.body.runId as string, ["completed"]);

    const retried = await request("POST", `/v1/sessions/${created.body.sessionId}/retry`, {});
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    await waitForRunStatus(retried.body.runId as string, ["completed"]);
    const retryRequest = chatRequests(requests).at(-1)!;
    expectChatInstructions(retryRequest.systemInstructions, author);
  });

  it("keeps the rule through approval resume even after a rebuild", async () => {
    const { model, requests } = captureModel((_request, index) =>
      index === 0
        ? { toolCalls: [{ callId: "call-1", name: "danger", arguments: {} }] }
        : { content: "approved and done" },
    );
    await start(() => model);
    const author = "Use the dangerous tool.";
    const { agentId } = await createAgent({
      instructions: author,
      model: { model: "scripted" },
      tools: [
        {
          name: "danger",
          description: "Dangerous action",
          kind: "echo",
          inputSchema: { type: "object", properties: {} },
          requiresApproval: true,
        },
      ],
    });
    const waiting = await request("POST", "/v1/sessions", {
      agentId,
      message: "do the dangerous thing",
    });
    expect(waiting.status, JSON.stringify(waiting.body)).toBe(200);
    expect(waiting.body.status).toBe("waiting");
    expectChatInstructions(requests[0]!.systemInstructions, author);

    // Restart the app (fresh executor/definitions) before approving.
    await start(() => model);
    const approved = await request("POST", `/v1/runs/${waiting.body.runId}/approve`, {
      approved: true,
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.status).toBe("completed");
    expect(requests).toHaveLength(2);
    expectChatInstructions(requests[1]!.systemInstructions, author);
  });

  it("leaves title generation, draft test runs, delegated children and workflows alone", async () => {
    const { model, requests } = captureModel((request) =>
      request.systemInstructions.startsWith("You name chat sessions")
        ? { content: "Project Count Check" }
        : { content: "answer" },
    );
    await start(() => model, { generateSessionTitles: true });
    const author = "Chat author instructions.";
    const { agentId } = await createAgent({ instructions: author, model: { model: "scripted" } });

    const created = await request("POST", "/v1/sessions", { agentId, message: "Name this chat" });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const sessionId = created.body.sessionId as string;
    const titleRequests = requests.filter((entry) =>
      entry.systemInstructions.startsWith("You name chat sessions"),
    );
    expect(titleRequests).toHaveLength(1);
    expect(titleRequests[0]!.systemInstructions).not.toContain(CONVERSATIONAL_INSTRUCTION);

    // Draft test runs are sandbox consumers, not chat turns.
    const draft = await request("POST", "/v1/agent-drafts", {
      agentId,
      config: { ...agentConfig, instructions: author },
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const tested = await request("POST", `/v1/agent-drafts/${draft.body.draft.id}/test-runs`, {
      content: "ping",
    });
    expect(tested.status, JSON.stringify(tested.body)).toBe(201);
    const draftTestRequest = chatRequests(requests).at(-1)!;
    expect(draftTestRequest.systemInstructions).toBe(author);

    // Child/delegated sessions are machine consumers too.
    const child = await request("POST", `/v1/sessions/${sessionId}/sessions`, {
      agentId,
      message: "delegate this",
    });
    expect(child.status, JSON.stringify(child.body)).toBe(200);
    // The spawn response precedes the final mailbox write. Wait before resetting sessions.
    await expect.poll(async () => {
      const result = await db.one<{ message_id: string }>(
        `select message_id from session_messages where session_id = $1 and payload->>'type' = 'result' limit 1`,
        [child.body.sessionId],
      );
      return result?.message_id;
    }, { timeout: 5000 }).toBeDefined();
    const childRequest = chatRequests(requests).at(-1)!;
    expect(childRequest.systemInstructions).toBe(author);
  }, 20_000);

  it("omits the rule for evaluation-isolated and draft-test runs at the executor boundary", async () => {
    const author = "Machine consumer instructions.";
    const { model, requests } = captureModel();

    for (const input of [
      { prompt: "eval", evaluationRunId: "eval-1", evaluationIsolation: true },
      { prompt: "draft test", draftTestRunId: "draft-1" },
    ]) {
      const seeded = await seedRun({ instructions: author, input, kind: "root", mode: "live" });
      await new LocalRunExecutor({ db, config: baseConfig, modelFactory: () => model }).executeRun(
        seeded.runId,
      );
      const run = await db.one<{ status: string; error: unknown }>(
        `select status, error from runs where id = $1`,
        [seeded.runId],
      );
      expect(run?.status, JSON.stringify(run?.error)).toBe("completed");
      expect(requests.at(-1)!.systemInstructions).toBe(author);
    }
  });

  it("omits the rule for a child session even when the agent is the same", async () => {
    const author = "Child consumer instructions.";
    const { model, requests } = captureModel();
    const seeded = await seedRun({ instructions: author, input: { prompt: "child" }, kind: "child", mode: "live" });
    await new LocalRunExecutor({ db, config: baseConfig, modelFactory: () => model }).executeRun(
      seeded.runId,
    );
    expect(requests.at(-1)!.systemInstructions).toBe(author);
  });
});

async function seedRun(input: {
  instructions: string;
  input: Record<string, unknown>;
  kind: "root" | "child" | "fork";
  mode: "live" | "draft";
}): Promise<{ runId: string }> {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const sessionId = randomUUID();
  const runId = randomUUID();
  await db.query(`insert into agents(id, tenant_id, name) values ($1, 'tenant-a', $2)`, [
    agentId,
    `seeded-${agentId.slice(0, 8)}`,
  ]);
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash)
     values ($1, $2, 1, $3::jsonb, 'hash')`,
    [versionId, agentId, JSON.stringify({ instructions: input.instructions, model: { model: "scripted" } })],
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name)
     values ($1, 'tenant-a', $2, $3, 'default')`,
    [deploymentId, agentId, versionId],
  );
  await db.query(
    `insert into sessions(
       session_id, tenant_id, kind, visibility, root_session_id, deployment_id,
       active_agent_id, descriptor, mode
     ) values ($1, 'tenant-a', $2, $3, $1, $4, $5,
       jsonb_build_object('sessionId', $1::text, 'agentId', $5::text, 'status', 'idle'), $6)`,
    [sessionId, input.kind, input.kind === "child" ? "internal" : "user", deploymentId, agentId, input.mode],
  );
  await db.query(
    `insert into runs(
       id, tenant_id, principal_id, session_id, agent_id, agent_version_id,
       status, input, mode, deployment_id, version_source, parent_run_id
     ) values ($1, 'tenant-a', 'principal-a', $2, $3, $4, 'queued', $5::jsonb, $6, $7, 'pinned', $8)`,
    [
      runId,
      sessionId,
      agentId,
      versionId,
      JSON.stringify(input.input),
      input.mode,
      deploymentId,
      input.kind === "child" ? "parent-run" : null,
    ],
  );
  return { runId };
}
