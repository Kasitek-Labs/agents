import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter, type ScriptedTurn } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { AgentServerClient } from "../sdk/typescript/src/index.js";
import { createBrowserClient } from "../sdk/typescript/src/browser.js";
import {
  AG_UI_ADAPTER_VERSION,
  A2UI_DECLARATIVE_VERSION,
  PROTOCOL_COMPATIBILITY_MATRIX,
  createAgUiReferenceClient,
  replayCanonicalEvents,
  resolveDeclarativeInteraction,
  type AgUiReferenceClient,
} from "../sdk/typescript/src/ag-ui.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for protocol adapter tests");

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-p8",
  principalId: "admin-p8",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "protocol-adapter-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

let db: Database;
let app: FastifyInstance;
let baseUrl: string;
let agentId: string;
let deploymentId: string;

const openClients: AgUiReferenceClient[] = [];
const opened: string[] = [];

function currentTools(request: any): Array<{ toolName: string; content: string }> {
  const messages = (request?.messages ?? []) as Array<Record<string, unknown>>;
  const lastUserIndex = messages.map((message) => message.role).lastIndexOf("user");
  return messages
    .slice(lastUserIndex + 1)
    .filter((message) => message.role === "tool")
    .map((message) => ({
      toolName: String(message.toolName ?? ""),
      content: JSON.stringify(message.content ?? ""),
    }));
}

function protocolTurn(request: any): ScriptedTurn {
  const tools = currentTools(request);
  const last = tools.at(-1);
  if (!last) {
    return {
      toolCalls: [
        {
          callId: "select-1",
          name: "ask_user",
          arguments: {
            prompt: "Pick an item",
            kind: "selection",
            fields: [{ name: "choice", required: true, options: ["item-a", "item-b"] }],
            component: {
              name: "legacy-widget",
              version: 1,
              custom: true,
              props: {
                options: [
                  { value: "item-a", label: "Widget A" },
                  { value: "item-b", label: "Widget B" },
                ],
              },
            },
          },
        },
      ],
    };
  }
  if (last.toolName === "ask_user") {
    const match = last.content.match(/\\?"choice\\?"\s*:\s*\\?"([^"\\]+)\\?"/);
    const choice = match?.[1] ?? "item-a";
    return {
      toolCalls: [{ callId: "open-1", name: "open_item", arguments: { itemId: choice } }],
    };
  }
  if (last.toolName === "open_item") {
    return { chunks: ["opened ", "item"], content: "opened item" };
  }
  return { content: "done" };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor timed out");
}

async function seedDeployment() {
  const turns = Array.from({ length: 60 }, () => protocolTurn as never);
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter(turns) });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
  const admin = new AgentServerClient({ baseUrl, apiKey: "test-key" });
  const created = await admin.createAgent("Protocol Agent", {
    instructions: "Ask the user to select an item, then open it in the host app.",
    model: { model: "deterministic" },
    tools: [
      {
        name: "ask_user",
        description: "Ask the user to select an item",
        kind: "custom",
        interaction: true,
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            kind: { type: "string" },
            fields: { type: "array" },
            component: { type: "object" },
          },
        },
      },
      {
        name: "open_item",
        description: "Open an item in the host app",
        kind: "custom",
        frontend: true,
        inputSchema: {
          type: "object",
          required: ["itemId"],
          properties: { itemId: { type: "string" } },
        },
      },
    ],
  });
  agentId = created.id;
  const activated = await admin.activateAgent(agentId, { versionId: created.versionId });
  deploymentId = activated.pointer.deploymentId;
}

async function mintToken(principalId = "user-a") {
  const admin = new AgentServerClient({ baseUrl, apiKey: "test-key" });
  const minted = await admin.createEmbeddedSession({
    audience: "ag-ui",
    allowedOrigins: ["https://ag-ui.example"],
    principalId,
    deploymentId,
  });
  return minted.session.token!;
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  opened.length = 0;
  await seedIdentity(db, {
    tenantId: "tenant-p8",
    tenantName: "Protocol Org",
    principalId: "admin-p8",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-p8",
    principalId: "user-a",
    role: "user",
    grants: [],
    apiKey: "user-a-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-p8",
    principalId: "user-b",
    role: "user",
    grants: [],
    apiKey: "user-b-key",
  });
  await seedDeployment();
});

afterEach(async () => {
  for (const client of openClients.splice(0)) {
    await client.close().catch(() => undefined);
  }
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-56 protocol adapters and AG-UI reference client", () => {
  it("trains the allowlisted declarative subset and falls back explicitly for unsupported components", () => {
    const unknown = resolveDeclarativeInteraction({
      id: "i-unknown",
      kind: "selection",
      prompt: "Pick",
      revision: 1,
      schemaSnapshot: {
        fields: [{ name: "choice", required: true, options: ["a", "b"] }],
        component: {
          name: "legacy-widget",
          version: 1,
          custom: true,
          props: { options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
        },
      },
    });
    expect(unknown.a2ui.supported).toBe(false);
    expect(unknown.a2ui.protocol).toBe(A2UI_DECLARATIVE_VERSION);
    expect(unknown.fallback).toMatchObject({
      type: "selection",
      fields: [{ name: "choice", required: true, options: ["a", "b"] }],
    });

    const allowed = resolveDeclarativeInteraction({
      id: "i-allowed",
      kind: "selection",
      prompt: "Pick",
      revision: 1,
      schemaSnapshot: {
        fields: [{ name: "choice", required: true, options: ["a", "b"] }],
        component: {
          name: "selection",
          version: 1,
          props: { options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
        },
      },
    });
    expect(allowed.a2ui).toMatchObject({ supported: true, component: { name: "selection", version: 1 } });
    expect(allowed.fallback).toBeNull();

    const unsafe = resolveDeclarativeInteraction({
      id: "i-unsafe",
      kind: "input",
      prompt: "Say something",
      revision: 1,
      schemaSnapshot: {
        fields: [{ name: "answer", required: true }],
        component: { name: "form", version: 1, props: { handler: "not-allowed" } },
      },
    });
    expect(unsafe.a2ui.supported).toBe(false);
    expect(unsafe.fallback?.type).toBe("form");

    const approvalFallback = resolveDeclarativeInteraction({
      id: "i-approval",
      kind: "approval",
      prompt: "Approve?",
      revision: 1,
      schemaSnapshot: {
        fields: [{ name: "decision", required: true, options: ["approved", "rejected"] }],
        component: { name: "unknown-approval-widget", version: 1, custom: true },
      },
    });
    expect(approvalFallback.fallback?.type).toBe("confirmation");
    expect(approvalFallback.fallback?.fields).toEqual([
      { name: "decision", required: true, options: ["approved", "rejected"] },
    ]);
  });

  it("maps lifecycle, stream, wait, frontend action and result events, reconnects on the same server state and blocks approval conversion", async () => {
    const token = await mintToken("user-a");
    const browser = createBrowserClient({ baseUrl, token });
    await browser.registerFrontendTools({
      audience: "ag-ui",
      tools: [
        {
          name: "open_item",
          description: "Open an item",
          inputSchema: {
            type: "object",
            required: ["itemId"],
            properties: { itemId: { type: "string" } },
          },
        },
      ],
    });
    const session = await browser.createSession();
    const sessionId = session.id as string;

    const mapped: string[] = [];
    const interactions: any[] = [];
    const first = createAgUiReferenceClient({
      browser,
      sessionId,
      handlers: {
        open_item: (args: any) => ({ opened: args.itemId }),
      },
      onEvent: (event) => mapped.push(event.type),
      onInteraction: (interaction) => interactions.push(interaction),
    });
    openClients.push(first);
    await first.connect();

    const sending = fetch(`${baseUrl}/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ content: "select and open an item" }),
    });
    await waitFor(
      async () =>
        (await first.syncPending()).length === 1 &&
        first.events().some((event) => event.type === "CUSTOM" && event.name === "kasitek.interaction.requested"),
    );
    await waitFor(() => first.pendingInteractions().length === 1);
    const pending = first.pendingInteractions()[0]!;
    expect(pending.kind).toBe("selection");
    expect(pending.a2ui.supported).toBe(false);
    expect(pending.fallback?.type).toBe("selection");
    expect(pending.fallback?.fields[0]).toMatchObject({
      name: "choice",
      required: true,
      options: ["item-a", "item-b"],
    });
    expect(mapped).toContain("CUSTOM");
    expect(first.events().some((event) => event.type === "CUSTOM" && event.name === "kasitek.interaction.requested")).toBe(true);

    // A different user cannot see the interaction or answer it through the adapter.
    const otherToken = await mintToken("user-b");
    const otherBrowser = createBrowserClient({ baseUrl, token: otherToken });
    const other = createAgUiReferenceClient({ browser: otherBrowser, sessionId });
    openClients.push(other);
    await other.connect();
    expect(await other.syncPending()).toEqual([]);
    await expect(other.getInteraction(pending.interactionId)).rejects.toMatchObject({ status: 404 });

    // An input/selection response can never become an approval; raw server and
    // adapter both reject conversion attempts without consuming the request.
    await expect(first.respond(pending.interactionId, { choice: "item-a", decision: "approved" })).rejects.toMatchObject({
      code: "PROTOCOL_APPROVAL_CONVERSION_BLOCKED",
    });
    await expect(first.approve(pending.interactionId, "approved")).rejects.toMatchObject({
      code: "PROTOCOL_APPROVAL_REQUIRED",
    });
    const rawConversion = await browser
      .respondToInteraction(pending.interactionId, pending.revision, {
        choice: "item-a",
        decision: "approved",
      })
      .catch((error) => error as { status: number; code?: string });
    expect(rawConversion).toMatchObject({ status: 400, code: "SELECTION_CANNOT_APPROVE" });

    // Close the first client before submitting. A new reference client resumes
    // from the committed cursor and recovers the same pending request/revision
    // from server state.
    const resumeCursor = first.cursor;
    await first.disconnect();
    const second = createAgUiReferenceClient({
      browser,
      sessionId,
      lastEventId: resumeCursor,
      handlers: {
        open_item: (args: any) => {
          opened.push(String(args.itemId));
          return { opened: args.itemId };
        },
      },
      onEvent: (event) => mapped.push(event.type),
      onInteraction: (interaction) => interactions.push(interaction),
    });
    openClients.push(second);
    await second.connect();
    const recovered = await second.syncPending();
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      interactionId: pending.interactionId,
      revision: pending.revision,
      status: "pending",
      fallback: { type: "selection" },
    });

    const receipt = await second.choose(pending.interactionId, "item-a");
    expect(receipt).toMatchObject({
      interactionId: pending.interactionId,
      status: "responded",
      revision: pending.revision + 1,
      response: { choice: "item-a" },
    });
    const localReceiptEvent = second
      .events()
      .find((event) => event.type === "CUSTOM" && event.name === "kasitek.interaction.receipt");
    expect(localReceiptEvent?.value).toEqual(receipt);

    const sent = await sending;
    expect(sent.status).toBe(200);
    const body = (await sent.json()) as { runId: string };
    await waitFor(() => second.events().some((event) => event.type === "RUN_FINISHED"));
    await waitFor(() => opened.length === 1);
    expect(opened).toEqual(["item-a"]);

    const combinedEvents = [...first.events(), ...second.events()];
    const types = new Set(combinedEvents.map((event) => event.type));
    expect(types.has("RUN_STARTED")).toBe(true);
    expect(types.has("RUN_FINISHED")).toBe(true);
    expect(types.has("TEXT_MESSAGE_CONTENT")).toBe(true);
    expect(types.has("TOOL_CALL_START")).toBe(true);
    expect(types.has("TOOL_CALL_ARGS")).toBe(true);
    expect(types.has("TOOL_CALL_END")).toBe(true);
    expect(types.has("TOOL_CALL_RESULT")).toBe(true);
    expect(combinedEvents.some((event) => event.type === "CUSTOM" && event.name === "kasitek.interaction.requested")).toBe(true);
    const toolResult = combinedEvents.find((event) => event.type === "TOOL_CALL_RESULT" && event.authoritative === false);
    expect(toolResult?.content).toContain("opened");

    const serverInteraction = (await second.getInteraction(pending.interactionId)) as any;
    expect(serverInteraction).toMatchObject({
      status: "responded",
      revision: receipt.revision,
      response: { choice: "item-a" },
    });
    const invocation = await db.one<{ status: string; result: Record<string, unknown> }>(
      `select status, result from frontend_tool_invocations where session_id = $1 and tool_name = 'open_item'`,
      [sessionId],
    );
    expect(invocation?.status).toBe("completed");
    expect(invocation?.result).toMatchObject({ output: { opened: "item-a" }, authoritative: false });

    // Replay committed canonical events out of order; receipts match the
    // ordered replay and the canonical server interaction receipt.
    const rows = await db.query<{ id: string; type: string; data: unknown }>(
      `select id, type, data from run_events where session_id = $1 order by id asc`,
      [sessionId],
    );
    const canonical = rows.map((row) => ({ id: row.id, type: row.type, data: row.data }));
    const ordered = replayCanonicalEvents(canonical);
    const shuffled = replayCanonicalEvents([...canonical].reverse());
    expect(shuffled.outOfOrder).toBe(true);
    expect(shuffled.receipts).toEqual(ordered.receipts);
    expect(shuffled.receipts.runFinished.length).toBeGreaterThanOrEqual(1);
    expect(shuffled.receipts.messages.join("")).toContain("opened item");
    expect(shuffled.receipts.toolResults.length).toBeGreaterThanOrEqual(1);
    expect(ordered.events.some((event) => event.type === "RUN_FINISHED" && event.runId === body.runId)).toBe(true);
  }, 90_000);

  it("replays the versioned out-of-order fixture deterministically and records the compatibility matrix", async () => {
    const fixture = JSON.parse(
      await readFile(join(new URL(".", import.meta.url).pathname, "fixtures/plan8/agui-out-of-order.json"), "utf8"),
    ) as { events: Array<Record<string, unknown>> };
    const replay = replayCanonicalEvents(fixture.events as never);
    expect(replay.outOfOrder).toBe(true);
    expect(replay.duplicateIds).toEqual(["4"]);
    expect(replay.ordered.map((event) => event.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(replay.events.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        "RUN_STARTED",
        "TEXT_MESSAGE_START",
        "TEXT_MESSAGE_CONTENT",
        "TEXT_MESSAGE_END",
        "RUN_FINISHED",
        "TOOL_CALL_START",
        "TOOL_CALL_ARGS",
        "TOOL_CALL_END",
        "TOOL_CALL_RESULT",
        "CUSTOM",
      ]),
    );
    expect(replay.receipts.messages).toEqual(["Hello world"]);
    expect(replay.receipts.runFinished[0]).toMatchObject({
      runId: "run-fixture",
      result: { status: "completed", output: "done", finishReason: "stop" },
    });
    expect(replay.receipts.interactionReceipts).toEqual([
      { interactionId: "i-1", status: "responded", revision: 2, response: { choice: "a" } },
    ]);
    expect(replay.receipts.toolResults).toContainEqual({
      toolCallId: "inv-1",
      authoritative: false,
      content: expect.stringContaining("opened"),
    });
    expect(replay.receipts.toolResults).toContainEqual({
      toolCallId: "c1",
      authoritative: true,
      content: JSON.stringify({ items: 2 }),
    });

    expect(AG_UI_ADAPTER_VERSION).toBe("1.0");
    expect(A2UI_DECLARATIVE_VERSION).toBe("1.0");
    expect(PROTOCOL_COMPATIBILITY_MATRIX.adapters["ag-ui-reference"].version).toBe("1.0");
    expect(PROTOCOL_COMPATIBILITY_MATRIX.mappings.map((entry) => entry.canonical)).toEqual(
      expect.arrayContaining([
        "run.started",
        "run.completed",
        "text.delta",
        "frontend.tool.invocation",
        "interaction.requested",
        "tool.completed",
      ]),
    );
    expect(PROTOCOL_COMPATIBILITY_MATRIX.unsupported.join("\n")).toContain("AG-UI shared mutable state");
    expect(PROTOCOL_COMPATIBILITY_MATRIX.unsupported.join("\n")).toContain("Arbitrary A2UI components");
    expect(PROTOCOL_COMPATIBILITY_MATRIX.unsupported.join("\n")).toContain("human-in-the-loop");
    const docs = await readFile(join(new URL(".", import.meta.url).pathname, "../docs/protocol-adapters.md"), "utf8");
    expect(docs).toContain("ag-ui-reference/1.0");
    expect(docs).toContain("a2ui-declarative/1.0");
    expect(docs).toContain("Unsupported mappings and non-claims");
    for (const unsupported of PROTOCOL_COMPATIBILITY_MATRIX.unsupported) {
      expect(docs.toLowerCase()).toContain(unsupported.split(" ").slice(0, 3).join(" ").toLowerCase());
    }
  });
});
