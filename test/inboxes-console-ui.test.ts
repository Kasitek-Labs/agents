import { existsSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for inbox UI tests");

let db: Database;
let app: FastifyInstance;
let baseUrl = "";
const browsers: Browser[] = [];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "engine",
  engine: { baseUrl: "http://127.0.0.1:9", token: "engine-token", tenantId: "tenant-a" },
  model: { mode: "deterministic", apiKey: "", model: "deterministic" },
  workerId: "inboxes-ui-worker",
  rateLimitPerMinute: 20_000,
  registrationMode: "invite",
  secretsKey: "inboxes-ui-secrets-key-32chars",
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

async function openInboxes(page: Page, tab = "inputs") {
  await page.click("#openInboxes");
  await page.waitForFunction(() => {
    const view = document.querySelector("#inboxesView") as HTMLElement | null;
    return Boolean(view && !view.hidden);
  });
  if (tab !== "inputs") {
    await page.click(`[data-inbox-tab="${tab}"]`);
    await page.waitForSelector(`[data-inbox-panel="${tab}"]:not([hidden])`);
  }
}

async function createTool() {
  const created = await call("POST", "/v1/tools", {
    name: "record_tool",
    kind: "echo",
    inputSchema: { type: "object", properties: {} },
    config: { description: "record_tool echo" },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
}

async function createTargetSession(): Promise<string> {
  const agent = await call("POST", "/v1/agents", {
    name: "inbox-agent",
    config: { instructions: "Inbox test agent.", model: { model: "deterministic" } },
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
  return session.body.id as string;
}

async function createInteraction(input: {
  kind?: "input" | "selection";
  prompt: string;
  fields: Array<Record<string, unknown>>;
  deadlineSeconds?: number;
  component?: Record<string, unknown>;
  sessionId?: string | null;
  responderPrincipalId?: string;
}) {
  const created = await call("POST", "/v1/interactions", {
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    kind: input.kind ?? "input",
    prompt: input.prompt,
    fields: input.fields,
    ...(input.component ? { component: input.component } : {}),
    ...(input.deadlineSeconds !== undefined ? { deadlineSeconds: input.deadlineSeconds } : {}),
    responderPrincipalId: input.responderPrincipalId ?? "slot-user",
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.interaction as Record<string, any>;
}

function approvalWorkflowDefinition() {
  return {
    schemaVersion: "1.0",
    id: "approval-inbox",
    title: "Approval inbox workflow",
    entry: "select",
    inputSchema: {
      type: "object",
      required: ["caseId"],
      properties: { caseId: { type: "string" } },
    },
    steps: [
      { id: "select", kind: "wait", waitFor: "input", prompt: "Pick a slot", timeoutMs: 600_000 },
      {
        id: "approve",
        kind: "approval",
        operation: "book_job",
        approvers: ["supervisor"],
        separationOfDuty: true,
        actionFields: ["slot", "price", "destination", "clientId"],
        timeoutMs: 600_000,
      },
      { id: "hold", kind: "wait", waitFor: "input", prompt: "Hold before record", timeoutMs: 600_000 },
      { id: "record", kind: "tool", tool: "record_tool" },
      { id: "done", kind: "complete", result: { booked: true } },
      { id: "denied", kind: "complete", result: { denied: true } },
      { id: "expired", kind: "complete", result: { expired: true } },
    ],
    edges: [
      { from: "select", to: "approve", on: "success" },
      { from: "select", to: "expired", on: "timeout" },
      { from: "approve", to: "hold", on: "approved" },
      { from: "approve", to: "denied", on: "denied" },
      { from: "approve", to: "expired", on: "expired" },
      { from: "hold", to: "record", on: "success" },
      { from: "hold", to: "expired", on: "timeout" },
      { from: "record", to: "done", on: "success" },
    ],
  };
}

let workflowId = "";

async function ensureApprovalWorkflow() {
  if (workflowId) return workflowId;
  const created = await call("POST", "/v1/workflows", {
    name: "approval-inbox",
    definition: approvalWorkflowDefinition(),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  workflowId = created.body.workflow.id as string;
  const published = await call("POST", `/v1/workflows/${workflowId}/publish`, { expectedRevision: 1 });
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  return workflowId;
}

const defaultFacts = {
  slot: "2026-01-05T10:00",
  price: 120,
  destination: "12 Confidential Road",
  clientId: "client-secret",
};

async function runToApproval(facts: Record<string, unknown> = defaultFacts) {
  const id = await ensureApprovalWorkflow();
  const started = await call("POST", "/v1/workflow-runs", {
    workflowId: id,
    input: { caseId: `case-${Date.now()}-${Math.random()}` },
    facts,
  });
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  const runId = started.body.run.id as string;
  await waitFor(async () => {
    const current = await call("GET", `/v1/workflow-runs/${runId}`);
    return current.body.run?.status === "waiting" && current.body.run?.currentStep === "select";
  }, 15_000, "select wait");
  const selectRun = await call("GET", `/v1/workflow-runs/${runId}`);
  const selected = await call("POST", `/v1/workflow-runs/${runId}/signal`, {
    waitId: selectRun.body.run.wait.id,
    response: { selected: true },
    idempotencyKey: `select-${runId}`,
  });
  expect(selected.status, JSON.stringify(selected.body)).toBe(202);
  await waitFor(async () => {
    const current = await call("GET", `/v1/workflow-runs/${runId}`);
    return current.body.run?.status === "waiting" && current.body.run?.currentStep === "approve";
  }, 15_000, "approval wait");
  const approvalList = await call("GET", `/v1/workflow-approvals?runId=${runId}`, undefined, "supervisor-key");
  expect(approvalList.status).toBe(200);
  const approval = approvalList.body.approvals[0] as Record<string, any>;
  expect(approval.status).toBe("pending");
  return { runId, approval };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  workflowId = "";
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
    principalId: "slot-user",
    role: "user",
    grants: ["agents:read", "sessions:read", "sessions:write"],
    apiKey: "slot-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "supervisor-a",
    role: "user",
    grants: ["agents:read", "agents:write", "sessions:read", "supervisor"],
    apiKey: "supervisor-key",
  });
  app = buildApp({ db, config });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
  await createTool();
});

afterAll(async () => {
  for (const browser of browsers) await browser.close().catch(() => undefined);
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-47 input and approval inboxes", () => {
  it("lets a user without approval rights answer slot and custom host tasks, guards double submit, handles a headless responder and form expiry as stale", async () => {
    const sessionId = await createTargetSession();
    const slotInteraction = await createInteraction({
      kind: "selection",
      prompt: "Choose a service slot",
      fields: [{ name: "slot", required: true, options: ["morning", "afternoon"] }],
      deadlineSeconds: 300,
      sessionId,
    });
    const customInteraction = await createInteraction({
      prompt: "Confirm host widget data",
      fields: [{ name: "note", required: true }],
      deadlineSeconds: 300,
      component: {
        name: "host-widget",
        version: 1,
        custom: true,
        props: { deepLink: "https://host.example/tasks/42" },
      },
    });

    const browser = await launch();
    const contextA = await browser.newContext();
    const pageA = await contextA.newPage();
    await pageA.goto(`${baseUrl}/ui`);
    await signIn(pageA, "slot-key");
    await openInboxes(pageA, "inputs");
    await pageA.waitForFunction(
      () => document.querySelectorAll("#inboxInputList .inbox-card").length === 2,
      null,
      { timeout: 15_000 },
    );
    const slotCard = pageA.locator(`[data-interaction-id="${slotInteraction.id}"]`);
    const slotText = await slotCard.textContent();
    expect(slotText).toContain("Choose a service slot");
    expect(slotText).toContain("Requester");
    expect(slotText).toContain("principal-a");
    expect(slotText).toContain(`session ${sessionId}`);
    expect(slotText).toContain("Responder-only visibility");
    expect(slotText).toContain(slotInteraction.deadlineAt);
    expect(await slotCard.locator('select[name="slot"] option').count()).toBe(3);

    // Keyboard-compatible form submit with double submit attempt: one committed response.
    await slotCard.locator('select[name="slot"]').selectOption("morning");
    await pageA.evaluate((id) => {
      const card = document.querySelector(`[data-interaction-id="${id}"]`);
      const form = card?.querySelector("form");
      form?.requestSubmit();
      form?.requestSubmit();
    }, slotInteraction.id);
    await waitForText(pageA, "#inboxStatus", `Response committed for interaction ${slotInteraction.id}`);
    await pageA.waitForFunction(
      (id) => !document.querySelector(`[data-interaction-id="${id}"]`),
      slotInteraction.id,
      { timeout: 10_000 },
    );
    const slotAfter = await call("GET", `/v1/interactions/${slotInteraction.id}`, undefined, "slot-key");
    expect(slotAfter.status).toBe(200);
    expect(slotAfter.body.interaction).toMatchObject({
      status: "responded",
      revision: 2,
      response: { slot: "morning" },
      respondedByPrincipalId: "slot-user",
    });

    // Custom host task: deep link plus generic fallback controls; Enter submits.
    const customCard = pageA.locator(`[data-interaction-id="${customInteraction.id}"]`);
    const customText = await customCard.textContent();
    expect(customText).toContain('Custom task for host component "host-widget" v1');
    expect(customText).toContain("approved generic fallback controls");
    const link = customCard.locator('a[data-host-deep-link="true"]');
    expect(await link.getAttribute("href")).toBe("https://host.example/tasks/42");
    expect(await link.getAttribute("rel")).toContain("noopener");
    await customCard.locator('input[name="note"]').fill("host note");
    await customCard.locator('input[name="note"]').press("Enter");
    await waitForText(pageA, "#inboxStatus", `Response committed for interaction ${customInteraction.id}`);
    const customAfter = await call("GET", `/v1/interactions/${customInteraction.id}`, undefined, "slot-key");
    expect(customAfter.body.interaction.response).toEqual({ note: "host note" });

    // Race two browser sessions: both load the same pending input; the second becomes stale.
    const raceInteraction = await createInteraction({
      kind: "selection",
      prompt: "Race slot choice",
      fields: [{ name: "choice", required: true, options: ["a", "b"] }],
      deadlineSeconds: 300,
    });
    await pageA.click("#inboxesRefresh");
    await pageA.waitForSelector(`[data-interaction-id="${raceInteraction.id}"]`, { timeout: 10_000 });
    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();
    await pageB.goto(`${baseUrl}/ui`);
    await signIn(pageB, "slot-key");
    await openInboxes(pageB, "inputs");
    await pageB.waitForSelector(`[data-interaction-id="${raceInteraction.id}"]`, { timeout: 10_000 });
    const raceCardA = pageA.locator(`[data-interaction-id="${raceInteraction.id}"]`);
    await raceCardA.locator('select[name="choice"]').selectOption("a");
    await raceCardA.locator("[data-inbox-submit]").click();
    await waitForText(pageA, "#inboxStatus", `Response committed for interaction ${raceInteraction.id}`);
    const raceCardB = pageB.locator(`[data-interaction-id="${raceInteraction.id}"]`);
    await raceCardB.locator('select[name="choice"]').selectOption("b");
    await raceCardB.locator("[data-inbox-submit]").click();
    await waitForText(pageB, "#inboxStatus", "Task is stale (INTERACTION_ALREADY_RESPONDED");
    await pageB.waitForFunction(
      (id) => !document.querySelector(`[data-interaction-id="${id}"]`),
      raceInteraction.id,
      { timeout: 10_000 },
    );
    const raceAfter = await call("GET", `/v1/interactions/${raceInteraction.id}`, undefined, "slot-key");
    expect(raceAfter.body.interaction.response).toEqual({ choice: "a" });
    expect(raceAfter.body.interaction.revision).toBe(2);

    // Headless responder wins while a browser form is open.
    const headlessInteraction = await createInteraction({
      prompt: "Headless race question",
      fields: [{ name: "answer", required: true }],
      deadlineSeconds: 300,
    });
    await pageA.click("#inboxesRefresh");
    await pageA.waitForSelector(`[data-interaction-id="${headlessInteraction.id}"]`, { timeout: 10_000 });
    const headlessCard = pageA.locator(`[data-interaction-id="${headlessInteraction.id}"]`);
    await headlessCard.locator('input[name="answer"]').fill("browser answer");
    const headlessResponse = await call(
      "POST",
      `/v1/interactions/${headlessInteraction.id}/respond`,
      { revision: 1, response: { answer: "headless answer" } },
      "slot-key",
    );
    expect(headlessResponse.status, JSON.stringify(headlessResponse.body)).toBe(200);
    await headlessCard.locator("[data-inbox-submit]").click();
    await waitForText(pageA, "#inboxStatus", "Task is stale (INTERACTION_ALREADY_RESPONDED");
    await pageA.waitForFunction(
      (id) => !document.querySelector(`[data-interaction-id="${id}"]`),
      headlessInteraction.id,
      { timeout: 10_000 },
    );
    const headlessAfter = await call("GET", `/v1/interactions/${headlessInteraction.id}`, undefined, "slot-key");
    expect(headlessAfter.body.interaction.response).toEqual({ answer: "headless answer" });

    // Expiry while the form is open: submission returns INTERACTION_EXPIRED and task becomes stale.
    const expiringInteraction = await createInteraction({
      prompt: "Expires during form",
      fields: [{ name: "answer", required: true }],
      deadlineSeconds: 2,
    });
    await pageA.click("#inboxesRefresh");
    const expiryCard = pageA.locator(`[data-interaction-id="${expiringInteraction.id}"]`);
    await expiryCard.waitFor({ timeout: 10_000 });
    await expiryCard.locator('input[name="answer"]').fill("too late");
    await new Promise((resolve) => setTimeout(resolve, 2300));
    await expiryCard.locator("[data-inbox-submit]").click();
    await waitForText(pageA, "#inboxStatus", "Task is stale (INTERACTION_EXPIRED");
    await pageA.waitForFunction(
      (id) => !document.querySelector(`[data-interaction-id="${id}"]`),
      expiringInteraction.id,
      { timeout: 10_000 },
    );
    const expiryAfter = await call("GET", `/v1/interactions/${expiringInteraction.id}`, undefined, "slot-key");
    expect(expiryAfter.body.interaction.status).toBe("expired");
    const pendingInputs = await call("GET", "/v1/interactions/pending", undefined, "slot-key");
    expect(pendingInputs.body.interactions).toHaveLength(0);
  }, 120_000);

  it("hides confidential proposed values from ineligible users and lets an eligible supervisor decide on mobile, with stale handling for edited and raced approvals", async () => {
    // Ineligible user has no supervisor grant and receives no confidential payload.
    const first = await runToApproval();
    const deniedList = await call("GET", "/v1/workflow-approvals?status=pending", undefined, "slot-key");
    expect(deniedList.status).toBe(200);
    const deniedApproval = deniedList.body.approvals.find((entry: any) => entry.id === first.approval.id);
    expect(deniedApproval).toMatchObject({
      eligible: false,
      confidentialWithheld: true,
      actionSummary: null,
      requestedByPrincipalId: "principal-a",
      operation: "book_job",
    });
    expect(JSON.stringify(deniedList.body)).not.toContain("12 Confidential Road");
    expect(JSON.stringify(deniedList.body)).not.toContain("client-secret");

    const browser = await launch();
    const deniedContext = await browser.newContext();
    const deniedPage = await deniedContext.newPage();
    await deniedPage.goto(`${baseUrl}/ui`);
    await signIn(deniedPage, "slot-key");
    await openInboxes(deniedPage, "approvals");
    await deniedPage.waitForSelector(`[data-approval-id="${first.approval.id}"]`, { timeout: 10_000 });
    const deniedCardText = await deniedPage.locator(`[data-approval-id="${first.approval.id}"]`).textContent();
    expect(deniedCardText).toContain("Proposed values withheld");
    expect(deniedCardText).toContain("Not eligible to decide this approval.");
    expect(deniedCardText).toContain("principal-a");
    expect(deniedCardText).toContain(`run ${first.runId}`);
    expect(deniedCardText).not.toContain("12 Confidential Road");
    expect(deniedCardText).not.toContain("client-secret");
    expect(await deniedPage.locator(`[data-approval-id="${first.approval.id}"] [data-inbox-approval-decision]`).count()).toBe(0);

    // Mobile supervisor deep-link loads the exact approval, shows proposed values, policy and deadline, and approves with keyboard.
    const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mobilePage = await mobileContext.newPage();
    await mobilePage.goto(
      `${baseUrl}/ui?view=inboxes&inboxTab=approvals&approval=${first.approval.id}`,
    );
    await signIn(mobilePage, "supervisor-key");
    await mobilePage.waitForSelector(`[data-approval-id="${first.approval.id}"].inbox-focus`, { timeout: 15_000 });
    const mobileCard = mobilePage.locator(`[data-approval-id="${first.approval.id}"]`);
    const mobileText = await mobileCard.textContent();
    expect(mobileText).toContain("book_job");
    expect(mobileText).toContain("Requester");
    expect(mobileText).toContain("principal-a");
    expect(mobileText).toContain(`run ${first.runId}`);
    expect(mobileText).toContain("step approve");
    expect(mobileText).toContain("Separation of duty — requester cannot approve");
    expect(mobileText).toContain("eligible: supervisor");
    expect(mobileText).toContain("slot");
    expect(mobileText).toContain("2026-01-05T10:00");
    expect(mobileText).toContain("12 Confidential Road");
    expect(mobileText).toContain(String(first.approval.expiresAt));
    expect(mobileText).toContain(String(first.approval.actionDigest).slice(0, 16));
    const overflow = await mobilePage.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
    await mobileCard.locator(`[data-approval-reason="${first.approval.id}"]`).fill("supervisor mobile approval");
    const approveButton = mobileCard.locator('[data-inbox-approval-decision="approved"]');
    const buttonBox = await approveButton.boundingBox();
    expect(buttonBox?.height ?? 0).toBeGreaterThanOrEqual(40);
    await approveButton.focus();
    await mobilePage.keyboard.press("Enter");
    await waitForText(mobilePage, "#inboxStatus", `Approval approved: book_job (${first.approval.id})`);
    const decided = await call("GET", `/v1/workflow-approvals/${first.approval.id}`, undefined, "supervisor-key");
    expect(decided.body.approval).toMatchObject({
      status: "approved",
      decisionReason: "supervisor mobile approval",
      decidedByPrincipalId: "supervisor-a",
      decisionDigest: first.approval.actionDigest,
    });
    await waitFor(async () => {
      const current = await call("GET", `/v1/workflow-runs/${first.runId}`);
      return current.body.run?.status === "waiting" && current.body.run?.currentStep === "hold";
    }, 15_000, "run moved to hold after approval");

    // Two browser sessions race the same approval with a double-submit attempt; exactly one decision is recorded.
    const raced = await runToApproval({ ...defaultFacts, slot: "2026-01-06T11:00" });
    const raceContext1 = await browser.newContext();
    const racePage1 = await raceContext1.newPage();
    await racePage1.goto(`${baseUrl}/ui`);
    await signIn(racePage1, "supervisor-key");
    await openInboxes(racePage1, "approvals");
    await racePage1.waitForSelector(`[data-approval-id="${raced.approval.id}"]`, { timeout: 10_000 });
    const raceContext2 = await browser.newContext();
    const racePage2 = await raceContext2.newPage();
    await racePage2.goto(`${baseUrl}/ui`);
    await signIn(racePage2, "supervisor-key");
    await openInboxes(racePage2, "approvals");
    await racePage2.waitForSelector(`[data-approval-id="${raced.approval.id}"]`, { timeout: 10_000 });
    await racePage1.evaluate((id) => {
      const card = document.querySelector(`[data-approval-id="${id}"]`);
      const button = card?.querySelector('[data-inbox-approval-decision="approved"]');
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    }, raced.approval.id);
    await waitForText(racePage1, "#inboxStatus", `Approval approved: book_job (${raced.approval.id})`);
    await racePage1.waitForFunction(
      (id) => !document.querySelector(`[data-approval-id="${id}"]`),
      raced.approval.id,
      { timeout: 10_000 },
    );
    const staleCard = racePage2.locator(`[data-approval-id="${raced.approval.id}"]`);
    await staleCard.locator('[data-inbox-approval-decision="approved"]').click();
    await waitForText(racePage2, "#inboxStatus", "Task is stale (APPROVAL_ALREADY_DECIDED");
    await racePage2.waitForFunction(
      (id) => !document.querySelector(`[data-approval-id="${id}"]`),
      raced.approval.id,
      { timeout: 10_000 },
    );
    const raceDecision = await call("GET", `/v1/workflow-approvals/${raced.approval.id}`, undefined, "supervisor-key");
    expect(raceDecision.body.approval.status).toBe("approved");
    const auditCount = await db.one<{ count: number }>(
      `select count(*)::int as count from audit_log
       where action = 'workflow_approval.decide' and resource_id = $1`,
      [raced.approval.id],
    );
    expect(Number(auditCount?.count ?? 0)).toBe(1);

    // Edited action details invalidate the approval; the stale browser card is refused and reloads.
    const edited = await runToApproval({ ...defaultFacts, slot: "2026-01-07T09:00" });
    const staleContext = await browser.newContext();
    const stalePage = await staleContext.newPage();
    await stalePage.goto(`${baseUrl}/ui`);
    await signIn(stalePage, "supervisor-key");
    await openInboxes(stalePage, "approvals");
    await stalePage.waitForSelector(`[data-approval-id="${edited.approval.id}"]`, { timeout: 10_000 });
    const changed = await call(
      "POST",
      `/v1/workflow-runs/${edited.runId}/changes`,
      { changes: { price: 150 }, reason: "client edited price" },
    );
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.invalidatedApprovals).toHaveLength(1);
    const staleApprovalCard = stalePage.locator(`[data-approval-id="${edited.approval.id}"]`);
    await staleApprovalCard.locator('[data-inbox-approval-decision="approved"]').click();
    await waitForText(stalePage, "#inboxStatus", "Task is stale (APPROVAL_INVALIDATED");
    await stalePage.waitForFunction(
      (id) => !document.querySelector(`[data-approval-id="${id}"]`),
      edited.approval.id,
      { timeout: 10_000 },
    );
    const invalidated = await call("GET", `/v1/workflow-approvals/${edited.approval.id}`, undefined, "supervisor-key");
    expect(invalidated.body.approval).toMatchObject({
      status: "invalidated",
      invalidationReason: "action_changed",
    });
  }, 150_000);
});
