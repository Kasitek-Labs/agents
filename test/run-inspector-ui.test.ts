import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for run inspector UI tests");

let db: Database;
let app: FastifyInstance;
let baseUrl = "";
const browsers: Browser[] = [];
let mockServer: ReturnType<typeof createServer>;
let mockUrl = "";
let jobHits = 0;
let jobCount = 0;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { mode: "deterministic", apiKey: "", model: "deterministic" },
  workerId: "run-inspector-ui-worker",
  rateLimitPerMinute: 20_000,
  registrationMode: "invite",
  secretsKey: "run-inspector-ui-secrets-key-32chars",
};

async function launch(): Promise<Browser> {
  const executablePath =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
  if (!existsSync(executablePath)) throw new Error(`Playwright chromium is unavailable at ${executablePath}`);
  const browser = await chromium.launch({ headless: true, executablePath });
  browsers.push(browser);
  return browser;
}

async function call(method: string, path: string, body?: unknown, key = "test-key") {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, body: payload as Record<string, any> };
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 15_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function signIn(page: Page, key: string) {
  await page.click("#useApiKey");
  await page.fill("#apiKey", key);
  await page.click("#saveKey");
  await page.waitForFunction(
    () => document.querySelector("#status")?.textContent?.includes("signed in"),
    null,
    { timeout: 15_000 },
  );
  await page.waitForFunction(() => document.body.dataset.workspaceReady === "true", null, {
    timeout: 15_000,
  });
}

async function waitForText(page: Page, selector: string, text: string, timeout = 15_000) {
  await page.waitForFunction(
    ({ selector: sel, text: expected }) => {
      const node = document.querySelector(sel);
      return Boolean(node && (node.textContent || "").includes(expected));
    },
    { selector, text },
    { timeout },
  );
}

async function createUnsafeTool() {
  const created = await call("POST", "/v1/tools", {
    name: "unsafe_job",
    kind: "http",
    inputSchema: { type: "object", properties: { caseId: { type: "string" } } },
    url: `${mockUrl}/unsafe_job`,
    method: "POST",
    risk: "write",
    allowedHosts: ["127.0.0.1"],
    retry: { mode: "manual" },
    config: { timeoutMs: 120 },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
}

async function createCrashAfterWriteRun() {
  await createUnsafeTool();
  const definition = {
    schemaVersion: "1.0",
    id: "unsafe-booking",
    title: "Unsafe booking",
    entry: "record",
    steps: [
      { id: "record", kind: "tool", tool: "unsafe_job", operation: "book_job" },
      { id: "done", kind: "complete", result: { done: true } },
    ],
    edges: [{ from: "record", to: "done", on: "success" }],
  };
  const created = await call("POST", "/v1/workflows", { name: "unsafe-booking", definition });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const workflowId = created.body.workflow.id as string;
  const published = await call("POST", `/v1/workflows/${workflowId}/publish`, { expectedRevision: 1 });
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  const started = await call("POST", "/v1/workflow-runs", {
    workflowId,
    input: { caseId: "case-crash-1" },
    facts: { requestId: "host-request-1" },
  });
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  const runId = started.body.run.id as string;
  await waitFor(async () => {
    const current = await call("GET", `/v1/workflow-runs/${runId}`);
    return ["failed", "completed", "cancelled"].includes(String(current.body.run?.status));
  }, 15_000, "workflow run terminal");
  const failed = await call("GET", `/v1/workflow-runs/${runId}`);
  expect(failed.body.run.status).toBe("failed");
  expect(failed.body.run.error.code).toBe("EFFECT_RECONCILIATION_REQUIRED");
  const effectKey = `${runId}:record#1`;
  const effect = await call("GET", `/v1/tool-effects/unsafe_job/${encodeURIComponent(effectKey)}`);
  expect(effect.status, JSON.stringify(effect.body)).toBe(200);
  expect(effect.body.effect).toMatchObject({
    status: "unknown",
    contract: "manual",
    reconciliationState: "required",
    providerKey: effectKey,
  });
  return { runId, effectKey, workflowId };
}

async function createAgentRunWithHiddenOutput() {
  const agent = await call("POST", "/v1/agents", {
    name: "inspect-agent",
    config: { instructions: "Reply briefly.", model: { model: "deterministic" } },
  });
  expect(agent.status, JSON.stringify(agent.body)).toBe(200);
  const activated = await call("POST", `/v1/agents/${agent.body.id}/activate`, {
    versionId: agent.body.versionId,
  });
  expect(activated.status, JSON.stringify(activated.body)).toBe(201);
  const session = await call("POST", "/v1/sessions", {
    deploymentId: activated.body.pointer.deploymentId,
  });
  expect(session.status, JSON.stringify(session.body)).toBe(200);
  const sessionId = session.body.id as string;
  const sent = await call("POST", `/v1/sessions/${sessionId}/messages`, {
    content: "Hello inspector",
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  const runId = String(sent.body.runId ?? sent.body.id);
  await waitFor(async () => {
    const current = await call("GET", `/v1/runs/${runId}`);
    return current.body.run?.status === "completed";
  }, 15_000, "agent run completed");
  const sequenceRow = await db.one<{ seq: number }>(
    `select coalesce(max(sequence), 0)::int + 1 as seq from session_transcript where session_id = $1`,
    [sessionId],
  );
  const hiddenSecret = "HIDDEN_TOOL_OUTPUT_SECRET_xyz";
  await db.query(
    `insert into session_transcript(
       session_id, sequence, message_id, run_id, agent_id, role, payload,
       ui_visible, include_in_context
     ) values ($1, $2, $3, $4, $5, 'tool', $6::jsonb, false, true)`,
    [
      sessionId,
      sequenceRow!.seq,
      `hidden-tool-${runId}`,
      runId,
      agent.body.id,
      JSON.stringify({ id: `hidden-tool-${runId}`, role: "tool", content: hiddenSecret }),
    ],
  );
  await db.query(
    `insert into run_events(tenant_id, run_id, session_id, type, data)
     values ('tenant-a', $1, $2, 'tool.completed', $3::jsonb)`,
    [
      runId,
      sessionId,
      JSON.stringify({
        type: "tool.completed",
        runId,
        turn: 1,
        callId: "call-hidden",
        toolName: "secret_lookup",
        result: hiddenSecret,
        isError: false,
      }),
    ],
  );
  return { runId, sessionId, hiddenSecret, agentId: agent.body.id };
}

async function readSseEntries(
  path: string,
  key: string,
  options: { lastEventId?: string; stopAfter?: number; timeoutMs?: number } = {},
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 700);
  const entries: Array<Record<string, any>> = [];
  let error: unknown;
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: {
        authorization: `Bearer ${key}`,
        accept: "text/event-stream",
        ...(options.lastEventId ? { "last-event-id": options.lastEventId } : {}),
      },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        let id = "";
        let type = "message";
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("id:")) id = line.slice(3).trim();
          else if (line.startsWith("event:")) type = line.slice(6).trim();
          else if (line.startsWith("data:")) data += line.slice(5).trim();
        }
        if (type === "timeline" && data) {
          entries.push({ id, type, data: JSON.parse(data) });
          if (options.stopAfter && entries.length >= options.stopAfter) {
            controller.abort();
            break;
          }
        }
        index = buffer.indexOf("\n\n");
      }
      if (options.stopAfter && entries.length >= options.stopAfter) break;
    }
  } catch (caught) {
    if (!controller.signal.aborted) error = caught;
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
  if (error) throw error;
  return entries;
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  mockServer = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      if (request.url === "/unsafe_job") {
        jobHits += 1;
        jobCount += 1;
        const jobId = `job-${jobCount}`;
        void body;
        // The provider commits the write, then replies after the client timeout,
        // leaving the caller with an uncertain outcome.
        setTimeout(() => {
          try {
            if (!response.writableEnded && !response.destroyed) {
              response.writeHead(200, { "content-type": "application/json" });
              response.end(JSON.stringify({ jobId, providerReceipt: "receipt-1" }));
            }
          } catch {
            // client already disconnected
          }
        }, 350);
        return;
      }
      response.writeHead(404);
      response.end();
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const address = mockServer.address() as { port: number };
  mockUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  jobHits = 0;
  jobCount = 0;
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
    principalId: "support-operator",
    role: "user",
    grants: ["runs:read", "tools:reconcile"],
    apiKey: "operator-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "viewer-user",
    role: "user",
    grants: ["runs:read"],
    apiKey: "viewer-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Beta",
    principalId: "principal-b",
    role: "admin",
    grants: ["*"],
    apiKey: "tenant-b-key",
  });
  app = buildApp({ db, config, modelFactory: createDeterministicModelFactory() });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  for (const browser of browsers) await browser.close().catch(() => undefined);
  if (app) await app.close();
  if (mockServer) await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  if (db) await db.pool.end();
});

describe("AGT-48 run timelines and controlled reconciliation", () => {
  it("locates a crashed-after-write uncertain effect by request ID, reconciles it with an authorized operator in the console without a second job, and offers no actions to a read-only viewer", async () => {
    const { runId, effectKey } = await createCrashAfterWriteRun();
    expect(jobHits).toBe(1);
    expect(jobCount).toBe(1);

    // Lookup by request ID (workflow run) and by effect key both resolve the timeline.
    const lookupByRun = await call(
      "GET",
      `/v1/run-timelines/lookup?requestId=${encodeURIComponent(runId)}`,
      undefined,
      "operator-key",
    );
    expect(lookupByRun.status, JSON.stringify(lookupByRun.body)).toBe(200);
    expect(lookupByRun.body.resolved).toBe(runId);
    expect(lookupByRun.body.matches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "workflow_run", timelineId: runId }),
        expect.objectContaining({ type: "tool_effect", timelineId: runId }),
      ]),
    );
    const lookupByEffect = await call(
      "GET",
      `/v1/run-timelines/lookup?requestId=${encodeURIComponent(effectKey)}`,
      undefined,
      "operator-key",
    );
    expect(lookupByEffect.body.resolved).toBe(runId);
    expect(lookupByEffect.body.matches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tool_effect",
          timelineId: runId,
          effect: expect.objectContaining({ scope: "unsafe_job", key: effectKey, status: "unknown" }),
        }),
      ]),
    );

    // Provider/host request IDs stored inside receipt or input JSON are also searchable.
    const lookupByPayloadRequestId = await call(
      "GET",
      `/v1/run-timelines/lookup?requestId=${encodeURIComponent("host-request-1")}`,
      undefined,
      "operator-key",
    );
    expect(lookupByPayloadRequestId.status).toBe(200);
    expect(lookupByPayloadRequestId.body.resolved).toBe(runId);
    expect(lookupByPayloadRequestId.body.matches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tool_effect",
          timelineId: runId,
          effect: expect.objectContaining({ scope: "unsafe_job", status: "unknown" }),
        }),
      ]),
    );

    const timeline = await call("GET", `/v1/run-timelines/${runId}`, undefined, "operator-key");
    expect(timeline.status, JSON.stringify(timeline.body)).toBe(200);
    const detail = timeline.body.timeline;
    expect(detail.kind).toBe("workflow");
    expect(detail.workflowRun).toMatchObject({ id: runId, status: "failed" });
    expect(detail.waits).toEqual([]);
    expect(detail.permissions).toMatchObject({ canReconcile: true, canCancel: false });
    expect(detail.effects).toHaveLength(1);
    expect(detail.effects[0]).toMatchObject({
      scope: "unsafe_job",
      key: effectKey,
      status: "unknown",
      contract: "manual",
      providerKey: effectKey,
      recovery: expect.objectContaining({ reconcile: true, confirmCompleted: true, markFailed: true, retry: false }),
    });
    expect(detail.grantedTools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "unsafe_job", invoked: true, effectCount: 1 }),
      ]),
    );
    expect(detail.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: "workflow_run", code: "EFFECT_RECONCILIATION_REQUIRED" }),
        expect.objectContaining({ source: "tool_effect", effectKey }),
      ]),
    );
    expect(detail.cost).toMatchObject({ currency: "USD", toolCalls: 1 });
    expect(detail.timing.durationMs).toBeGreaterThanOrEqual(0);
    expect(detail.redactions).toMatchObject({ secretsRedacted: true, hiddenToolOutputOmitted: true });
    const groups = detail.entries.map((entry: any) => entry.group);
    expect(new Set(groups).size).toBe(groups.length);

    const browser = await launch();
    const operatorContext = await browser.newContext();
    const page = await operatorContext.newPage();
    await page.goto(`${baseUrl}/ui`);
    await signIn(page, "operator-key");
    await page.goto(
      `${baseUrl}/ui?view=workflows&workflowTab=inspector&runId=${encodeURIComponent(runId)}`,
    );
    await waitForText(page, "#inspectorStatus", "Loaded workflow timeline");
    await waitForText(page, "#inspectorSummary", "status failed");
    expect(await page.textContent("#inspectorSummary")).toContain("reconcile permitted");
    await page.waitForSelector(
      `[data-effect-scope="unsafe_job"][data-effect-key="${effectKey}"][data-effect-status="unknown"]`,
      { timeout: 10_000 },
    );
    const effectCard = page.locator(
      `[data-effect-scope="unsafe_job"][data-effect-key="${effectKey}"]`,
    );
    const effectText = await effectCard.textContent();
    expect(effectText).toContain("reconcile the receipt before any retry");
    expect(effectText).toContain("Provider key");
    expect(effectText).toContain(effectKey);
    expect(effectText).toContain("case-crash-1");
    expect(await effectCard.locator('[data-effect-resolve="retry"]').count()).toBe(0);
    expect(await effectCard.locator('[data-effect-resolve="completed"]').count()).toBe(1);

    // Client merge dedupes replayed stream entries by group/id.
    const dedupe = await page.evaluate(() => {
      const beforeDom = document.querySelectorAll("#inspectorTimeline .inspector-entry").length;
      const beforeEntries = state.inspector.entries.length;
      const first = state.inspector.entries[0];
      mergeInspectorStreamEntry({ ...first });
      const afterDom = document.querySelectorAll("#inspectorTimeline .inspector-entry").length;
      return {
        beforeDom,
        afterDom,
        beforeEntries,
        afterEntries: state.inspector.entries.length,
      };
    });
    expect(dedupe.afterDom).toBe(dedupe.beforeDom);
    expect(dedupe.afterEntries).toBe(dedupe.beforeEntries);

    // A read-only viewer sees the uncertain effect but gets no permitted recovery actions.
    const viewerContext = await browser.newContext();
    const viewerPage = await viewerContext.newPage();
    await viewerPage.goto(`${baseUrl}/ui`);
    await signIn(viewerPage, "viewer-key");
    await viewerPage.goto(
      `${baseUrl}/ui?view=workflows&workflowTab=inspector&runId=${encodeURIComponent(runId)}`,
    );
    await waitForText(viewerPage, "#inspectorStatus", "Loaded workflow timeline");
    await viewerPage.waitForSelector(
      `[data-effect-scope="unsafe_job"][data-effect-key="${effectKey}"][data-effect-status="unknown"]`,
      { timeout: 10_000 },
    );
    expect(await viewerPage.locator("[data-effect-resolve]").count()).toBe(0);
    expect(await viewerPage.textContent("#inspectorEffects")).toContain(
      "Recovery requires an admin or tools:reconcile grant",
    );
    expect(await viewerPage.locator("#inspectorCancelRun").count()).toBe(0);
    const viewerTimeline = await call("GET", `/v1/run-timelines/${runId}`, undefined, "viewer-key");
    expect(viewerTimeline.status).toBe(200);
    expect(viewerTimeline.body.timeline.permissions).toMatchObject({
      canReconcile: false,
      canCancel: false,
      reconcileEffects: 0,
    });
    expect(viewerTimeline.body.timeline.effects[0].recovery.reconcile).toBe(false);
    // Close the viewer stream before reconciling; the operator page keeps its own stream.
    await viewerContext.close();

    // Reconcile the uncertain effect through the inspector with the provider receipt.
    await effectCard
      .locator("textarea[data-effect-output]")
      .fill(JSON.stringify({ jobId: "job-1", providerReceipt: "receipt-1" }, null, 2));
    await effectCard.locator('[data-effect-resolve="completed"]').click();
    await waitForText(page, "#inspectorStatus", `resolved as completed`);
    await page.waitForSelector(
      `[data-effect-scope="unsafe_job"][data-effect-key="${effectKey}"][data-effect-status="completed"]`,
      { timeout: 15_000 },
    );
    const completedText = await page
      .locator(`[data-effect-scope="unsafe_job"][data-effect-key="${effectKey}"]`)
      .textContent();
    expect(completedText).toContain("receipt-1");
    expect(completedText).toContain("job-1");
    expect(completedText).toContain("Resolved in the run inspector");
    // No second provider job or provider call happened.
    expect(jobHits).toBe(1);
    expect(jobCount).toBe(1);
    const resolvedEffect = await call(
      "GET",
      `/v1/tool-effects/unsafe_job/${encodeURIComponent(effectKey)}`,
      undefined,
      "operator-key",
    );
    expect(resolvedEffect.body.effect).toMatchObject({
      status: "completed",
      reconciliationState: "resolved_completed",
      resolvedBy: "support-operator",
      receipt: { jobId: "job-1", providerReceipt: "receipt-1" },
    });
    const auditRows = await db.query<{ count: number }>(
      `select count(*)::int as count from audit_log
       where action = 'tool_effect.resolve' and resource_id = $1`,
      [`unsafe_job/${effectKey}`],
    );
    expect(Number(auditRows[0]?.count ?? 0)).toBe(1);

    // Export from the console produces a redacted JSON record with the receipt.
    await page.click("#inspectorExport");
    await page.waitForSelector("#inspectorExportOutput:not([hidden])", { timeout: 10_000 });
    const exportedText = await page.textContent("#inspectorExportOutput");
    const exportedJson = JSON.parse(exportedText || "{}");
    expect(exportedJson.redactions.hiddenToolOutputOmitted).toBe(true);
    expect(exportedJson.effects[0]).toMatchObject({
      status: "completed",
      providerKey: effectKey,
      receipt: { jobId: "job-1", providerReceipt: "receipt-1" },
    });

    // Out-of-scope tenant callers cannot read the timeline or export.
    const denied = await call("GET", `/v1/run-timelines/${runId}`, undefined, "tenant-b-key");
    expect(denied.status).toBe(404);
    const deniedExport = await call(
      "GET",
      `/v1/run-timelines/${runId}/export`,
      undefined,
      "tenant-b-key",
    );
    expect(deniedExport.status).toBe(404);
    await operatorContext.close();
  }, 120_000);

  it("redacts hidden tool output in timeline exports, joins sessions/runs/events/cost/timing, and resumes the stream without duplicate entries", async () => {
    const { runId, sessionId, hiddenSecret } = await createAgentRunWithHiddenOutput();
    const timelineResponse = await call("GET", `/v1/run-timelines/${runId}`, undefined, "operator-key");
    expect(timelineResponse.status, JSON.stringify(timelineResponse.body)).toBe(200);
    const timeline = timelineResponse.body.timeline;
    expect(timeline.kind).toBe("agent");
    expect(timeline.run).toMatchObject({ runId, status: "completed", sessionId });
    expect(timeline.sessions).toEqual(
      expect.arrayContaining([expect.objectContaining({ sessionId, kind: "root" })]),
    );
    expect(timeline.runs).toEqual(expect.arrayContaining([expect.objectContaining({ runId })]));
    expect(timeline.cost.currency).toBe("USD");
    expect(typeof timeline.cost.totalUsd).toBe("number");
    expect(timeline.cost.tokens.total).toBeGreaterThan(0);
    expect(timeline.timing.createdAt).toBeTruthy();
    expect(timeline.timing.durationMs).toBeGreaterThanOrEqual(0);
    expect(timeline.redactions).toMatchObject({
      secretsRedacted: true,
      hiddenToolOutputOmitted: true,
    });
    expect(timeline.redactions.hiddenTranscriptEntries).toBeGreaterThanOrEqual(1);
    const toolEvent = timeline.entries.find(
      (entry: any) => entry.kind === "run.event" && entry.title === "tool.completed",
    );
    expect(toolEvent).toBeTruthy();
    expect(toolEvent.data.toolOutputOmitted).toBe(true);
    expect(toolEvent.data.result).toBeUndefined();
    expect(JSON.stringify(timeline)).not.toContain(hiddenSecret);
    expect(
      timeline.entries.some((entry: any) => entry.kind === "message" && entry.data?.role === "user"),
    ).toBe(true);
    expect(
      timeline.entries.some(
        (entry: any) => entry.kind === "message" && entry.data?.role === "assistant",
      ),
    ).toBe(true);

    const exportResponse = await fetch(`${baseUrl}/v1/run-timelines/${runId}/export`, {
      headers: { authorization: "Bearer operator-key" },
    });
    expect(exportResponse.status).toBe(200);
    expect(exportResponse.headers.get("content-disposition")).toContain(
      `run-timeline-${runId}.json`,
    );
    const exportText = await exportResponse.text();
    expect(exportText).not.toContain(hiddenSecret);
    const exported = JSON.parse(exportText).export;
    expect(exported.redactions.hiddenToolOutputOmitted).toBe(true);
    expect(exported.kind).toBe("agent");

    const lookup = await call(
      "GET",
      `/v1/run-timelines/lookup?requestId=${encodeURIComponent(runId)}`,
      undefined,
      "operator-key",
    );
    expect(lookup.body.matches).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "agent_run", timelineId: runId })]),
    );

    // Stream resume: read the first entry, disconnect, reconnect with that
    // Last-Event-ID and receive only later entries. Combined IDs stay unique.
    const firstBatch = await readSseEntries(
      `/v1/run-timelines/${runId}/stream`,
      "operator-key",
      { stopAfter: 1, timeoutMs: 2_000 },
    );
    expect(firstBatch.length).toBeGreaterThanOrEqual(1);
    const firstId = firstBatch[0]!.id as string;
    expect(firstId).toBeTruthy();
    const resumed = await readSseEntries(
      `/v1/run-timelines/${runId}/stream`,
      "operator-key",
      { lastEventId: firstId, timeoutMs: 800 },
    );
    expect(resumed.length).toBeGreaterThan(0);
    expect(resumed.some((entry) => entry.id === firstId)).toBe(false);
    const allIds = [...firstBatch, ...resumed].map((entry) => entry.id);
    expect(new Set(allIds).size).toBe(allIds.length);
    const allGroups = [...firstBatch, ...resumed].map((entry) => entry.data.group);
    expect(new Set(allGroups).size).toBe(allGroups.length);
    expect(resumed.some((entry) => entry.data.kind === "run" || entry.data.kind === "run.event")).toBe(
      true,
    );
    // The resumed stream also carries no hidden tool output.
    expect(JSON.stringify(resumed)).not.toContain(hiddenSecret);
  }, 90_000);
});
