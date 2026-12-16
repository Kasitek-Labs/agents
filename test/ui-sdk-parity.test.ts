import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { AgentServerClient } from "../sdk/typescript/src/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for UI/SDK parity tests");
const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

let db: Database;
const browsers: Browser[] = [];

function parityConfig(): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { mode: "deterministic", apiKey: "", model: "deterministic" },
    workerId: "ui-sdk-parity",
    rateLimitPerMinute: 10_000,
    registrationMode: "invite",
    ui: {
      enabled: true,
      sessionSecret: "ui-sdk-parity-session-secret-32chars",
      sessionTtlSeconds: 28_800,
      secureCookies: false,
    },
  };
}

async function seedTenants() {
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "builder-a",
    role: "user",
    apiKey: "builder-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-operator",
    tenantName: "Operator Co",
    principalId: "operator-user",
    role: "user",
    apiKey: "operator-key",
  });
}

async function startApp() {
  const app: FastifyInstance = buildApp({
    db,
    config: parityConfig(),
    modelFactory: createDeterministicModelFactory(),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  return { app, baseUrl: `http://127.0.0.1:${address.port}` };
}

function recordingClient(baseUrl: string, apiKey: string, requests: Array<Record<string, unknown>>) {
  return new AgentServerClient({
    baseUrl,
    apiKey,
    fetchImpl: async (url, init = {}) => {
      const parsed = new URL(String(url));
      const response = await fetch(url, init);
      requests.push({
        method: String(init.method ?? "GET").toUpperCase(),
        path: parsed.pathname,
        status: response.status,
        cookie: Boolean(init.headers && "cookie" in (init.headers as Record<string, string>)),
      });
      return response;
    },
  });
}

async function waitForRun(client: AgentServerClient, runId: string) {
  const deadline = Date.now() + 15_000;
  let result = await client.getRun(runId);
  while (!["completed", "failed", "cancelled"].includes(result.run.status) && Date.now() < deadline) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    result = await client.getRun(runId);
  }
  return result;
}

async function collectSse(
  baseUrl: string,
  path: string,
  headers: Record<string, string>,
  stop: (events: Array<{ id: string; type: string }>, fresh: boolean) => boolean,
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4_000);
  const response = await fetch(`${baseUrl}${path}`, {
    headers: { accept: "text/event-stream", ...headers },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: Array<{ id: string; type: string }> = [];
  try {
    let stopped = false;
    while (!stopped) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        let id: string | undefined;
        let type: string | undefined;
        for (const line of block.split("\n")) {
          if (line.startsWith("id: ")) id = line.slice(4);
          else if (line.startsWith("event: ")) type = line.slice(7);
        }
        if (id && type) events.push({ id, type });
        index = buffer.indexOf("\n\n");
        if (stop(events, true)) {
          stopped = true;
          controller.abort();
          break;
        }
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
  }
  return events;
}

async function runSdkScenario(baseUrl: string) {
  const requests: Array<Record<string, unknown>> = [];
  const admin = recordingClient(baseUrl, "test-key", requests);
  const agent = await admin.createAgent("parity-agent", {
    instructions: "Parity scenario instructions.",
    model: { model: "deterministic" },
    tools: [],
  });
  const deployment = await admin.deploy(agent.id, { name: "parity" });
  const session = await admin.createSession(deployment.id, { title: "Parity chat" });
  const sent = await admin.sendSessionMessage(session.id, "parity-check");
  const run = await waitForRun(admin, sent.runId);
  expect(run.run.status).toBe("completed");
  const output = String((run.run.output as { output?: string } | null)?.output ?? "");
  expect(output).toBe("deterministic:parity-check");

  const first = await collectSse(
    baseUrl,
    `/v1/runs/${sent.runId}/events/stream`,
    { authorization: "Bearer test-key" },
    (events, fresh) => fresh && events.length >= 1,
  );
  const resumed = await collectSse(
    baseUrl,
    `/v1/runs/${sent.runId}/events/stream`,
    { authorization: "Bearer test-key", "last-event-id": first[0]!.id },
    (events) => events.some((event) => event.type === "run.completed" || event.type === "run.failed"),
  );
  const eventIds = [...first, ...resumed].map((event) => event.id);
  expect(new Set(eventIds).size).toBe(eventIds.length);
  expect([...first, ...resumed].some((event) => event.type === "run.completed")).toBe(true);

  const transcript = await admin.getSession(session.id);
  expect(transcript.messages.map((message) => `${message.role}:${message.content}`)).toEqual([
    "user:parity-check",
    "assistant:deterministic:parity-check",
  ]);

  const audit = await admin.listAudit();
  const coreActions = ["agent.create", "agent.deploy", "session.create", "run.submit"];
  const actions = audit.entries
    .map((entry) => String(entry.action))
    .filter((action) => coreActions.includes(action))
    .sort();

  // Unauthorized edit denial through the SDK: read-only operator grant.
  const grantResponse = await fetch(`${baseUrl}/v1/operator-grants`, {
    method: "POST",
    headers: { authorization: "Bearer test-key", "content-type": "application/json" },
    body: JSON.stringify({
      operatorTenantId: "tenant-operator",
      grants: ["projects:read"],
    }),
  });
  expect(grantResponse.status).toBe(201);
  const scope = await admin.getAuthMe();
  const operator = recordingClient(baseUrl, "operator-key", requests);
  // Unauthorized edit denial through the SDK/public API: read-only operator grant.
  const sdkEdit = await fetch(`${baseUrl}/v1/agents/${encodeURIComponent(agent.id)}`, {
    method: "PATCH",
    headers: {
      authorization: "Bearer operator-key",
      "content-type": "application/json",
      "x-project-id": scope.defaultScope!.projectId,
      "x-environment-id": scope.defaultScope!.environmentId,
    },
    body: JSON.stringify({ name: "unauthorized-edit" }),
  });
  const sdkEditBody = (await sdkEdit.json()) as { error: { code: string } };
  expect(operator).toBeTruthy();
  expect(sdkEdit.status).toBe(403);
  expect(sdkEditBody.error.code).toBe("FORBIDDEN");

  const unchanged = await admin.getAgent(agent.id);
  expect(unchanged.agent.name).toBe("parity-agent");

  return {
    outcome: {
      output,
      runStatus: run.run.status,
      transcript: transcript.messages.map((message) => `${message.role}:${message.content}`),
      auditActions: actions,
      unauthorizedEdit: { status: sdkEdit.status, code: sdkEditBody.error.code },
      streamReconnect: {
        uniqueEventIds: new Set(eventIds).size,
        includesCompletion: true,
      },
    },
    agentId: agent.id,
    runId: sent.runId,
    sessionId: session.id,
    requests,
  };
}

function scanConsoleCalls(source: string) {
  const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
  const calls = new Set<string>();
  for (const match of source.matchAll(
    /api\(\s*["'](GET|POST|PUT|PATCH|DELETE)["']\s*,\s*(`[^`]+`|"[^"]+"|'[^']+')/g,
  )) {
    const raw = match[2]!.slice(1, -1).replace(/\$\{[^}]+\}/g, "{}").split("?")[0]!;
    calls.add(`${match[1]} ${raw.replace(/:([A-Za-z0-9_]+)/g, "{}").replace(/\{[^}]+\}/g, "{}")}`);
  }
  expect([...calls].every((call) => methods.has(call.split(" ")[0]!))).toBe(true);
  return calls;
}

function openApiOperations(spec: { paths: Record<string, Record<string, unknown>> }) {
  const ops = new Set<string>();
  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const method of Object.keys(methods)) {
      if (["get", "post", "put", "patch", "delete"].includes(method)) {
        ops.add(`${method.toUpperCase()} ${path.replace(/\{[^}]+\}/g, "{}")}`);
      }
    }
  }
  return ops;
}

async function launch(): Promise<Browser> {
  const executablePath =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
  if (!existsSync(executablePath)) throw new Error(`Playwright chromium is unavailable at ${executablePath}`);
  const browser = await chromium.launch({ headless: true, executablePath });
  browsers.push(browser);
  return browser;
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

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

afterAll(async () => {
  for (const browser of browsers) await browser.close().catch(() => undefined);
  if (db) await db.pool.end();
});

beforeEach(async () => {
  await resetDatabase(db);
});

describe("AGT-04 UI and SDK parity release check", () => {
  it("compares normalized semantic outcomes, grants, audit and denial through both clients", async () => {
    await seedTenants();
    const { app, baseUrl } = await startApp();
    const browser = await launch();
    try {
      const sdk = await runSdkScenario(baseUrl);

      // Fresh database for the equivalent browser recording.
      await resetDatabase(db);
      await seedTenants();

      const page = await browser.newPage();
      const browserRequests: Array<{ method: string; path: string; status: number }> = [];
      page.on("response", (response) => {
        const url = new URL(response.url());
        if (!url.pathname.startsWith("/ui/api/v1/")) return;
        browserRequests.push({
          method: response.request().method(),
          path: url.pathname.slice("/ui/api".length),
          status: response.status(),
        });
      });
      await page.goto(`${baseUrl}/ui`);
      await signIn(page, "test-key");
      await page.waitForSelector("#homeView:not([hidden])");
      await page.click("#newAgent");
      await page.waitForSelector("#agentDialog[open]");
      await page.fill("#agentName", "parity-agent");
      await page.fill("#instructions", "Parity scenario instructions.");
      await page.waitForFunction(
        () => {
          const input = document.querySelector("#model");
          return Boolean(input && !input.hidden);
        },
        null,
        { timeout: 10_000 },
      );
      await page.fill("#model", "deterministic");
      await page.click("#createAgent");
      await page.waitForFunction(
        () => !document.querySelector("#agentDialog")?.hasAttribute("open"),
        null,
        { timeout: 15_000 },
      );
      await page.waitForSelector("#message", { state: "visible", timeout: 15_000 });
      await page.fill("#message", "parity-check");
      await page.click("#send");
      await page.waitForFunction(
        () => document.querySelector("#transcript")?.textContent?.includes("deterministic:parity-check"),
        null,
        { timeout: 15_000 },
      );
      await page.waitForFunction(
        () => !document.querySelector("#send")?.classList.contains("is-stop"),
        null,
        { timeout: 15_000 },
      );
      const uiState = await page.evaluate(() => ({
        runStatus: state.run?.status,
        runId: state.runId,
        conversationId: state.conversation?.id ?? state.session?.id,
        agentId: state.agent?.id,
        messages: [...document.querySelectorAll(".message")].map((element) => ({
          role: element.classList.contains("user") ? "user" : "assistant",
          content: element.querySelector(".message-body")?.textContent?.trim() ?? "",
        })),
      }));
      expect(uiState.runStatus).toBe("completed");
      expect(uiState.messages.map((entry) => `${entry.role}:${entry.content}`)).toEqual([
        "user:parity-check",
        "assistant:deterministic:parity-check",
      ]);

      // Interrupt and resume the browser cookie stream; committed message count must not change.
      const streamRecovery = await page.evaluate(async (runId) => {
        async function readEvents(lastEventId, stop) {
          const controller = new AbortController();
          const response = await fetch(`/ui/run-events/stream?runId=${encodeURIComponent(runId)}`, {
            credentials: "same-origin",
            headers: lastEventId ? { "last-event-id": lastEventId } : {},
            signal: controller.signal,
          });
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          const events = [];
          let finished = false;
          try {
            while (!finished) {
              const chunk = await reader.read();
              if (chunk.done) break;
              buffer += decoder.decode(chunk.value, { stream: true });
              let index;
              while ((index = buffer.indexOf("\n\n")) >= 0) {
                const block = buffer.slice(0, index);
                buffer = buffer.slice(index + 2);
                let id = null;
                let type = null;
                for (const line of block.split("\n")) {
                  if (line.startsWith("id: ")) id = line.slice(4);
                  else if (line.startsWith("event: ")) type = line.slice(7);
                }
                if (id && type) events.push({ id, type });
                if (stop(events)) {
                  finished = true;
                  controller.abort();
                  break;
                }
              }
            }
          } catch (error) {
            if (!controller.signal.aborted) throw error;
          }
          return events;
        }
        const first = await readEvents(null, (events) => events.length >= 1);
        const resumed = await readEvents(
          first[0]?.id ?? "0",
          (events) => events.some((event) => event.type === "run.completed" || event.type === "run.failed"),
        );
        await refreshConversation();
        await refreshConversation();
        const ids = [...first, ...resumed].map((event) => event.id);
        return {
          ids,
          unique: new Set(ids).size,
          completed: [...first, ...resumed].some((event) => event.type === "run.completed"),
          committedAssistantMessages: document.querySelectorAll(".message.assistant").length,
          committedUserMessages: document.querySelectorAll(".message.user").length,
        };
      }, uiState.runId);
      expect(streamRecovery.unique).toBe(streamRecovery.ids.length);
      expect(streamRecovery.completed).toBe(true);
      expect(streamRecovery.committedAssistantMessages).toBe(1);
      expect(streamRecovery.committedUserMessages).toBe(1);

      const admin = new AgentServerClient({ baseUrl, apiKey: "test-key" });
      const transcript = await admin.getSession(uiState.conversationId);
      expect(transcript.messages).toHaveLength(2);
      const audit = await admin.listAudit();
      const coreActions = ["agent.create", "agent.deploy", "session.create", "run.submit"];
      const actions = audit.entries
        .map((entry) => String(entry.action))
        .filter((action) => coreActions.includes(action))
        .sort();

      // Unauthorized edit through the browser cookie transport has the same denial.
      const grantResponse = await fetch(`${baseUrl}/v1/operator-grants`, {
        method: "POST",
        headers: { authorization: "Bearer test-key", "content-type": "application/json" },
        body: JSON.stringify({
          operatorTenantId: "tenant-operator",
          grants: ["projects:read"],
        }),
      });
      expect(grantResponse.status).toBe(201);
      const me = await admin.getAuthMe();
      const operatorContext = await browser.newContext();
      const operatorPage = await operatorContext.newPage();
      await operatorPage.goto(`${baseUrl}/ui`);
      await signIn(operatorPage, "operator-key");
      const uiDenial = await operatorPage.evaluate(
        async ({
          projectId,
          environmentId,
          agentId,
        }: {
          projectId: string;
          environmentId: string;
          agentId: string;
        }) => {
          const csrf = state.csrfToken;
          const response = await fetch(`/ui/api/v1/agents/${encodeURIComponent(agentId)}`, {
            method: "PATCH",
            credentials: "same-origin",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrf,
              "x-project-id": projectId,
              "x-environment-id": environmentId,
            },
            body: JSON.stringify({ name: "unauthorized-edit" }),
          });
          const body = await response.json();
          return { status: response.status, code: body?.error?.code };
        },
        {
          projectId: me.defaultScope!.projectId,
          environmentId: me.defaultScope!.environmentId,
          agentId: uiState.agentId,
        },
      );
      expect(uiDenial).toEqual({ status: 403, code: "FORBIDDEN" });
      const afterDenial = await admin.getAgent(uiState.agentId);
      expect(afterDenial.agent.name).toBe("parity-agent");
      await operatorContext.close();

      const uiOutcome = {
        output: uiState.messages.at(-1)?.content,
        runStatus: uiState.runStatus,
        transcript: uiState.messages.map((entry) => `${entry.role}:${entry.content}`),
        auditActions: actions,
        unauthorizedEdit: uiDenial,
        streamReconnect: {
          uniqueEventIds: streamRecovery.unique,
          includesCompletion: streamRecovery.completed,
        },
      };
      expect(uiOutcome).toEqual(sdk.outcome);

      // Every browser mutation maps to a documented public operation; fixture drift fails.
      const spec = JSON.parse(
        await readFile(join(repoRoot, "docs/openapi.json"), "utf8"),
      ) as { paths: Record<string, Record<string, unknown>> };
      const documented = openApiOperations(spec);
      const uiSource = await readFile(join(repoRoot, "ui/app.js"), "utf8");
      const actualCalls = scanConsoleCalls(uiSource);
      for (const call of actualCalls) expect(documented.has(call), `undocumented console call ${call}`).toBe(true);
      const fixtureCalls = scanConsoleCalls(`${uiSource}\napi("POST", "/v1/undocumented-mutation");\n`);
      expect([...fixtureCalls].filter((call) => !documented.has(call))).toEqual([
        "POST /v1/undocumented-mutation",
      ]);
      for (const request of browserRequests) {
        const key = `${request.method} ${request.path.replace(/\{[^}]+\}/g, "{}")}`;
        // All browser mutations in this scenario are documented public operations.
        if (request.path.startsWith("/v1/")) {
          expect(
            [...documented].some((op) => op.startsWith(`${request.method} ${request.path.replace(/\/[0-9a-f-]{8,}(?=\/|$)/g, "/{}")}`)),
            `browser request missing from OpenAPI: ${key}`,
          ).toBe(true);
        }
      }

      // The parity matrix requires an entry for each new management feature.
      const matrix = await readFile(join(repoRoot, "docs/verification/ui-parity.md"), "utf8");
      for (const path of [
        "/v1/projects",
        "/v1/projects/{id}",
        "/v1/environments",
        "/v1/environments/{id}",
        "/v1/operator-grants",
        "/v1/operator-grants/{id}/revoke",
        "/v1/template-references",
        "/v1/template-references/{id}",
        "/v1/template-references/{id}/revoke",
        "/v1/capabilities",
        "/v1/access/preview",
        "/v1/applications",
        "/v1/applications/validate",
        "/v1/applications/{id}",
        "/v1/applications/{id}/disable",
        "/v1/agent-definitions/preflight",
        "/v1/agent-definitions/parse",
        "/v1/agent-definitions/serialize",
        "/v1/agent-drafts",
        "/v1/agent-drafts/{id}",
        "/v1/agent-drafts/{id}/archive",
        "/v1/agent-drafts/{id}/test-runs",
        "/v1/agent-drafts/{id}/publish",
        "/v1/usage-costs",
        "/v1/embedded-sessions",
        "/v1/frontend-tools/registrations",
        "/v1/interactions",
        "/v1/principals",
        "/v1/evaluations/preview",
        "/v1/evaluations/runs",
        "/v1/evaluations/runs/{id}/events/stream",
        "/v1/evaluations/experiments",
        "/v1/evaluations/experiments/{id}",
        "/v1/evaluations/experiments/{id}/comparison",
        "/v1/evaluations/comparisons",
        "/v1/evaluations/baselines",
        "/v1/evaluations/runs/{id}/trials/{trialId}",
        "/v1/evaluations/runs/{id}",
        "/v1/evaluations/runs/{id}/trials",
        "/v1/evaluations/runs/{id}/evidence",
        "/v1/evaluations/runs/{id}/cancel",
        "/v1/evaluations/runs/{id}/repeat",
        "/v1/evaluations/suites",
        "/v1/evaluations/suites/{id}/export",
        "/v1/evaluations/imports/preview",
        "/v1/evaluations/imports",
        "/v1/evaluations/suites/{id}",
        "/v1/evaluations/suites/{id}/draft",
        "/v1/evaluations/suites/{id}/validate",
        "/v1/evaluations/suites/{id}/publish",
        "/v1/evaluations/suites/{id}/archive",
        "/v1/evaluations/suites/{id}/revisions/{revision}",
        "/v1/evaluations/datasets",
        "/v1/evaluations/datasets/{id}",
        "/v1/evaluations/datasets/{id}/draft",
        "/v1/evaluations/datasets/{id}/validate",
        "/v1/evaluations/datasets/{id}/publish",
        "/v1/evaluations/datasets/{id}/archive",
        "/v1/evaluations/datasets/{id}/revisions/{revision}",
        "/v1/evaluations/graders",
        "/v1/evaluations/graders/{id}",
        "/v1/evaluations/graders/{id}/draft",
        "/v1/evaluations/graders/{id}/validate",
        "/v1/evaluations/graders/{id}/publish",
        "/v1/evaluations/graders/{id}/archive",
        "/v1/evaluations/graders/{id}/revisions/{revision}",
        "/v1/api-keys/{hash}/preview",
        "/v1/interactions/pending",
        "/v1/interactions/{id}",
        "/v1/interactions/{id}/respond",
        "/v1/interactions/{id}/cancel",
        "/v1/interactions/expire",
        "/v1/workflow-approvals",
        "/v1/workflow-approvals/{id}",
        "/v1/workflow-approvals/{id}/decision",
        "/v1/workflow-approvals/{id}/revoke",
        "/v1/run-timelines/lookup",
        "/v1/run-timelines/{id}",
        "/v1/run-timelines/{id}/export",
        "/v1/run-timelines/{id}/stream",
        "/v1/tool-effects/{scope}/{key}/resolve",
        "/v1/webhook-endpoints",
        "/v1/webhook-endpoints/{id}",
        "/v1/webhook-endpoints/{id}/test",
        "/v1/webhook-endpoints/{id}/rotate-key",
        "/v1/webhook-endpoints/{id}/deactivate",
        "/v1/webhook-endpoints/{id}/activate",
        "/v1/webhook-deliveries",
        "/v1/webhook-deliveries/dispatch",
        "/v1/webhook-deliveries/{id}",
        "/v1/webhook-deliveries/{id}/replay",
        "/v1/frontend-tools/invocations",
        "/v1/frontend-tools/invocations/{id}/ack",
        "/v1/frontend-tools/invocations/{id}/result",
        "/v1/frontend-tools/state",
        "/v1/embedded-sessions/{id}",
        "/v1/embedded-sessions/{id}/renew",
        "/v1/knowledge/citations/access",
        "/v1/knowledge-bases/{id}/documents/{documentId}/retention",
        "/v1/release-evidence",
        "/v1/release-evidence/{id}",
        "/v1/release-policies",
        "/v1/agents/{id}/activate",
        "/v1/agents/{id}/rollback",
        "/v1/agents/{id}/activation",
        "/v1/workflows",
        "/v1/workflows/validate",
        "/v1/workflows/simulate",
        "/v1/workflows/{id}",
        "/v1/workflows/{id}/revisions/{revision}",
        "/v1/workflows/{id}/draft",
        "/v1/workflows/{id}/validate",
        "/v1/workflows/{id}/simulate",
        "/v1/workflows/{id}/publish",
        "/v1/workflow-triggers",
        "/v1/workflow-triggers/{id}",
        "/v1/workflow-triggers/{id}/versions",
        "/v1/workflow-triggers/{id}/activate",
        "/v1/workflow-triggers/{id}/stop",
        "/v1/workflow-triggers/tick",
        "/v1/deployments/{id}/pause",
        "/v1/deployments/{id}/resume",
        "/v1/mcp/connections/{id}/discovery",
        "/v1/mcp/connections/{id}/discovery/accept",
        "/v1/mcp/connections/{id}/discovery/reject",
        "/v1/connections",
        "/v1/connections/{id}",
        "/v1/connections/{id}/dependencies",
        "/v1/connections/{id}/test",
        "/v1/connections/{id}/rotations",
        "/v1/connections/{id}/rotate",
        "/v1/connections/{id}/revoke",
        "/v1/http-connections",
        "/v1/http-connections/{id}",
        "/v1/readiness",
        "/v1/agents",
        "/v1/sessions",
      ]) {
        expect(matrix, `missing parity matrix entry for ${path}`).toContain(path);
      }
    } finally {
      await app.close();
    }
  }, 90_000);
});
