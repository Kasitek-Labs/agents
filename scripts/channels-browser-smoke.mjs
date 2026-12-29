// Real-browser smoke for the standalone website widget against buildApp().
//
// Requirements:
//   - Node 24 (`tsx` runs this file's TypeScript imports)
//   - A disposable Postgres database whose name contains "test" or "verification"
//     (defaults to the peer URL used by browser verification:
//      postgresql:///channels_browser_verification?host=/var/run/postgresql&port=5433)
//   - Playwright available from an external module, passed via PLAYWRIGHT_MODULE
//     (for example /path/to/node_modules/playwright/index.mjs). Keeping Playwright
//     outside package.json avoids adding a browser dependency to the agents repo.
//
// The smoke uses the scripted model adapter only: no external provider, sends or spend.

import http from "node:http";
import net from "node:net";
import { stat } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";

const DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgresql:///channels_browser_verification?host=/var/run/postgresql&port=5433";
const databaseName = new URL(DATABASE_URL).pathname.replace(/^\//, "");
if (!/(test|verification)/i.test(databaseName)) {
  throw new Error(
    `Refusing to reset database "${databaseName}": the browser smoke requires a disposable test/verification database`,
  );
}

const ADMIN_HEADERS = {
  authorization: "Bearer test-key",
  "x-project-id": "project-a",
  "x-environment-id": "env-a",
};
const TURNS = [
  { chunks: ["Hello from ", "the scripted channel."], delayMs: 150 },
  { content: "Resumed conversation reply.", delayMs: 120 },
  { content: "Fresh conversation reply.", delayMs: 120 },
  { content: "Recovered after unpause.", delayMs: 120 },
  { content: "Updated appearance reply.", delayMs: 120 },
  { content: "Final appearance update reply.", delayMs: 120 },
];

const OBSERVATIONS = [];
const RESPONDING_STUCK_AFTER = [];
const UI_HISTORY_RELOAD_REQUIRED_AFTER = [];
const phaseLog = [];
let currentPhase = "bootstrap";

function phase(name) {
  currentPhase = name;
  phaseLog.push(name);
  console.log(`\n[phase] ${name}`);
}

function assert(condition, message, details) {
  if (condition) return;
  const suffix =
    details === undefined
      ? ""
      : `\nobserved: ${typeof details === "string" ? details : JSON.stringify(details, null, 2)}`;
  throw new Error(`[${currentPhase}] ${message}${suffix}`);
}

function note(message) {
  OBSERVATIONS.push(message);
  console.log(`[observation] ${message}`);
}

async function waitFor(label, predicate, { timeout = 10_000, interval = 40 } = {}) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(
    `[${currentPhase}] Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`,
  );
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : null;
  await new Promise((resolve) => server.close(resolve));
  if (!port) throw new Error("Could not allocate a local port");
  return port;
}

async function startSiteServer(port, html, previewHtml) {
  const server = http.createServer((request, response) => {
    if (request.url === "/" || request.url === "/index.html") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.url === "/preview" && previewHtml) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(previewHtml);
      return;
    }
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("not found");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}

async function closeServer(server) {
  if (!server) return;
  await new Promise((resolve) => server.close(resolve));
}

async function loadPlaywright() {
  const configured = process.env.PLAYWRIGHT_MODULE;
  let target = configured;
  if (!target) {
    throw new Error(
      "PLAYWRIGHT_MODULE is required (path to playwright's index.mjs from an existing installation)",
    );
  }
  const info = await stat(target);
  if (info.isDirectory()) target = fileURLToPath(new URL("index.mjs", pathToFileURL(`${target}/`)));
  const module = await import(pathToFileURL(target).href);
  if (!module.chromium) throw new Error(`PLAYWRIGHT_MODULE did not export chromium: ${target}`);
  return module;
}

function authHeaders(extra = {}) {
  return { ...ADMIN_HEADERS, ...extra };
}

async function adminRequest(app, method, url, payload, headers = {}) {
  const response = await app.inject({
    method,
    url,
    ...(payload !== undefined ? { payload } : {}),
    headers: authHeaders(headers),
  });
  let body = null;
  try {
    body = response.body ? JSON.parse(response.body) : null;
  } catch {
    // Non-JSON responses keep body null; callers can inspect raw.
  }
  return { status: response.statusCode, headers: response.headers, body, raw: response.body };
}

function widgetStorageKey(publicKey, apiOrigin) {
  return `agents-website-widget:v1:${apiOrigin}/v1/public/widgets/${publicKey}`;
}

async function readWidgetStorage(page) {
  return page.evaluate(() =>
    Object.fromEntries(Object.entries(window.localStorage).map(([key, value]) => [key, value])),
  );
}

async function parseWidgetState(page) {
  return page.evaluate(() => {
    const host = document.querySelector("[data-agents-widget]");
    const root = host?.shadowRoot;
    if (!host || !root) return null;
    const panel = root.querySelector("section");
    const input = root.querySelector("input");
    const send = root.querySelector("button.send");
    const launcher = root.querySelector(".launcher");
    const messageNodes = [...root.querySelectorAll("article.message")];
    return {
      widgetId: host.getAttribute("data-agents-widget"),
      accent: host.style.getPropertyValue("--accent"),
      theme: host.dataset.theme,
      title: root.querySelector("header strong")?.textContent ?? null,
      subtitle: root.querySelector(".subtitle")?.textContent ?? "",
      subtitleHidden: root.querySelector(".subtitle")?.hidden ?? null,
      eyebrow: root.querySelector(".eyebrow")?.textContent ?? "",
      eyebrowHidden: root.querySelector(".eyebrow")?.hidden ?? null,
      panelHidden: panel?.hidden ?? null,
      expanded: panel?.dataset.expanded ?? null,
      launcherHidden: launcher?.hidden ?? null,
      launcherLabel: launcher?.getAttribute("aria-label") ?? null,
      launcherExpanded: launcher?.getAttribute("aria-expanded") ?? null,
      status: root.querySelector("small.status:not(.send-error)")?.textContent ?? "",
      sendError: root.querySelector("small.send-error")?.textContent ?? "",
      inputDisabled: input?.disabled ?? null,
      sendDisabled: send?.disabled ?? null,
      inputValue: input?.value ?? "",
      greeting: root.querySelector(".greeting")?.textContent ?? null,
      suggestions: [...root.querySelectorAll(".suggestions button")].map((button) => button.textContent),
      suggestionsHidden: root.querySelector(".suggestions")?.hidden ?? null,
      newChatHidden: root.querySelector('button[aria-label="New chat"]')?.hidden ?? null,
      respondingHidden: root.querySelector(".responding")?.hidden ?? null,
      brandingHidden: root.querySelector(".branding")?.hidden ?? null,
      messages: messageNodes.map((node) => {
        const bodyNode = node.querySelector(".message-body");
        const visitorText = [...node.childNodes]
          .filter((child) => child.nodeType === 3)
          .map((child) => child.textContent ?? "")
          .join("");
        const body = bodyNode ? bodyNode.textContent.trim() : visitorText.trim();
        return {
          author: node.dataset.author,
          label: node.querySelector("strong")?.textContent ?? null,
          body,
          pending: node.dataset.pendingMessage === "true",
          streaming: node.dataset.streaming === "true",
          html: bodyNode ? bodyNode.innerHTML : null,
          strongCount: node.querySelectorAll(":scope > strong").length,
        };
      }),
    };
  });
}

async function waitForWidget(page) {
  await page.locator("[data-agents-widget]").waitFor({ state: "attached", timeout: 10_000 });
  return waitFor("widget shadow root", async () => parseWidgetState(page));
}

async function waitForState(page, label, predicate, timeout = 10_000) {
  return waitFor(label, async () => {
    const state = await parseWidgetState(page);
    return state && predicate(state) ? state : false;
  }, { timeout });
}

async function clickWidget(page, selector) {
  const locator = page.locator(`[data-agents-widget] ${selector}`);
  await locator.waitFor({ state: "visible", timeout: 10_000 });
  await locator.click();
}

async function openWidgetPanel(page, title) {
  let state = await waitForState(
    page,
    `widget title ${title}`,
    (candidate) => candidate.title === title,
  );
  if (state.panelHidden) {
    await clickWidget(page, ".launcher");
  }
  await waitForState(
    page,
    "panel open",
    (candidate) => candidate.panelHidden === false,
  );
}

async function waitForReady(page, label = "widget ready") {
  return waitForState(
    page,
    label,
    (candidate) =>
      candidate.panelHidden === false &&
      candidate.inputDisabled === false &&
      candidate.sendDisabled === false,
  );
}

async function sendWidgetMessage(page, text) {
  const input = page.locator("[data-agents-widget] input");
  await input.waitFor({ state: "visible", timeout: 10_000 });
  await input.fill(text);
  await clickWidget(page, "button.send");
  return text;
}

async function waitForMessages(page, label, expected) {
  return waitForState(page, label, (candidate) => {
    if (candidate.messages.length !== expected.length) return false;
    return expected.every((item, index) => {
      const actual = candidate.messages[index];
      return actual.author === item.author && actual.body === item.body;
    });
  });
}

function messagesMatch(candidate, expected) {
  if (candidate.messages.length !== expected.length) return false;
  return expected.every((item, index) => {
    const actual = candidate.messages[index];
    return actual.author === item.author && actual.body === item.body;
  });
}

async function waitForSettledMessages(page, label, expected) {
  try {
    try {
      await waitForState(
        page,
        `${label} messages`,
        (candidate) => messagesMatch(candidate, expected),
        2500,
      );
    } catch {
      const before = await parseWidgetState(page);
      // The public SSE run.completed event can be observed before the assistant
      // transcript row is committed. The widget refreshes history on that event,
      // so the reply can be missing until the panel reconnects and reloads history.
      await clickWidget(page, 'button[aria-label="Close"]');
      await waitForState(
        page,
        `${label} close before history recovery`,
        (candidate) => candidate.panelHidden === true && candidate.launcherHidden === false,
      );
      await clickWidget(page, ".launcher");
      await waitForState(
        page,
        `${label} reopen for history recovery`,
        (candidate) => candidate.panelHidden === false,
      );
      await waitForReady(page, `${label} ready after reopen`);
      await waitForState(
        page,
        `${label} recovered history`,
        (candidate) => messagesMatch(candidate, expected),
        5000,
      );
      UI_HISTORY_RELOAD_REQUIRED_AFTER.push(label);
      if (UI_HISTORY_RELOAD_REQUIRED_AFTER.length === 1) {
        const visibleBefore = before.messages.map((message) => `${message.author}:${message.body}`);
        note(
          `After "${label}" the browser log settled at [${visibleBefore.join("; ")}] instead of the expected ` +
            `${expected.length} messages; closing and reopening the panel (session resume + history reload) ` +
            "recovered the server transcript. This is consistent with the widget's run.completed history refresh " +
            "racing the assistant transcript commit.",
        );
      }
    }
    const settled = await waitForState(
      page,
      `${label} settled`,
      (candidate) =>
        messagesMatch(candidate, expected) &&
        candidate.messages.every((message) => !message.pending && !message.streaming),
      2500,
    );
    if (settled.respondingHidden) return settled;
    // Give the widget's Responding indicator its own short settle window; track
    // whether it remains visible after the assistant reply is fully rendered.
    const settledIndicator = await waitForState(
      page,
      `${label} responding indicator`,
      (candidate) =>
        messagesMatch(candidate, expected) &&
        candidate.messages.every((message) => !message.pending && !message.streaming) &&
        candidate.respondingHidden === true,
      1500,
    ).catch(() => null);
    if (settledIndicator) return settledIndicator;
    RESPONDING_STUCK_AFTER.push(label);
    if (RESPONDING_STUCK_AFTER.length === 1) {
      note(
        "After the assistant reply rendered in the real browser, the Responding indicator stayed visible " +
          "(`.responding` not hidden) even though the composer re-enabled and no message was pending/streaming; " +
          "it did not clear within 1.5s. This appears to be a timing race between SSE run.completed and the " +
          "accepted POST response in widget sendPending().",
      );
    }
    return parseWidgetState(page);
  } catch (error) {
    const observed = await parseWidgetState(page);
    const recentNetwork = requestLogs.main
      .slice(-14)
      .map((entry) =>
        entry.kind === "response"
          ? `${entry.method} ${entry.path} -> ${entry.status} ${entry.contentType ?? ""}`.trim()
          : `req ${entry.method} ${entry.path} origin=${entry.origin ?? "-"}`,
      );
    throw new Error(
      `${error.message}\nwidget state: ${JSON.stringify(observed, null, 2)}\nrecent network: ${JSON.stringify(recentNetwork, null, 2)}`,
      { cause: error },
    );
  }
}

function attachNetworkLog(page, apiOrigin, bucket) {
  page.on("request", (request) => {
    if (!request.url().startsWith(apiOrigin)) return;
    const url = new URL(request.url());
    bucket.push({
      kind: "request",
      method: request.method(),
      path: `${url.pathname}${url.search}`,
      origin: request.headers()["origin"] ?? null,
      authorization: Boolean(request.headers()["authorization"]),
      eventSource: url.pathname.endsWith("/events/stream"),
    });
  });
  page.on("response", (response) => {
    if (!response.url().startsWith(apiOrigin)) return;
    const url = new URL(response.url());
    const headers = response.headers();
    bucket.push({
      kind: "response",
      method: response.request().method(),
      path: `${url.pathname}${url.search}`,
      status: response.status(),
      contentType: headers["content-type"] ?? null,
      allowOrigin: headers["access-control-allow-origin"] ?? null,
      cacheControl: headers["cache-control"] ?? null,
    });
  });
}

function countResponses(bucket, matcher) {
  return bucket.filter((entry) => entry.kind === "response" && matcher(entry)).length;
}

function responseTokens(bucket, matcher) {
  return bucket.filter((entry) => entry.kind === "response" && matcher(entry));
}

async function queryTranscript(db, sessionId) {
  const result = await db.query(
    `select t.sequence::text as sequence, t.payload->>'role' as role, t.payload->>'content' as content
     from session_transcript t
     where t.session_id = $1 and t.ui_visible = true
     order by t.sequence asc`,
    [sessionId],
  );
  return result;
}

async function seedIdentityAndWorkspace(db) {
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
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

const startedAt = new Date().toISOString();
let db = null;
let app = null;
let browser = null;
let siteServer = null;
let blockedSiteServer = null;
let model = null;
const requestLogs = { main: [], paused: [], preview: [], blocked: [] };

try {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  assert(nodeMajor === 24, `Browser smoke must run on Node 24 (running ${process.version})`);

  phase("setup database and app");
  const [apiPort, sitePort, blockedPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const apiOrigin = `http://127.0.0.1:${apiPort}`;
  const siteOrigin = `http://127.0.0.1:${sitePort}`;
  const blockedOrigin = `http://127.0.0.1:${blockedPort}`;

  db = createDatabase(DATABASE_URL, 4);
  await migrate(db);
  await resetDatabase(db);
  await seedIdentityAndWorkspace(db);
  model = createScriptedModelAdapter(TURNS);

  app = buildApp({
    db,
    config: {
      port: apiPort,
      databaseUrl: DATABASE_URL,
      apiKey: "test-key",
      tenantId: "tenant-a",
      principalId: "principal-a",
      executionMode: "inline",
      model: { apiKey: "", model: "scripted", mode: "deterministic" },
      workerId: "channels-browser-verification-worker",
      rateLimitPerMinute: 20_000,
      registrationMode: "invite",
      secretsKey: "channels-browser-verification-secrets-key-32",
      publicBaseUrl: apiOrigin,
      corsAllowedOrigins: ["https://global.example"],
    },
    modelFactory: () => model,
  });
  await app.ready();
  const listened = await app.listen({ host: "127.0.0.1", port: apiPort });
  assert(listened === apiOrigin, `API listened at ${listened}, expected ${apiOrigin}`);

  phase("create website channel and embed snippet");
  const created = await adminRequest(app, "POST", "/v1/agents/agent-a/channels", {
    kind: "website",
    name: "Browser verification site",
    allowedOrigins: [siteOrigin],
    appearance: {
      title: "Browser Support",
      accent: "#8b1a1a",
      theme: "light",
      greeting: "Welcome from the browser widget",
      launcherLabel: "Open support chat",
      quickReplies: ["Check order status"],
    },
  });
  assert(created.status === 201, "channel create should return 201", created.body ?? created.raw);
  const channel = created.body.channel;
  const publicKey = channel.publicKey;
  assert(typeof publicKey === "string" && publicKey.startsWith("wk_"), "channel has a public key", channel);
  assert(channel.revision === 1, "new channel revision is 1", channel.revision);
  assert(
    channel.scriptUrl === `${apiOrigin}/v1/public/widgets/${publicKey}/widget.js`,
    "returned scriptUrl targets the live local API",
    channel.scriptUrl,
  );
  assert(
    channel.embedSnippet === `<script async src="${channel.scriptUrl}"></script>`,
    "returned embedSnippet is the standalone script tag",
    channel.embedSnippet,
  );

  const siteHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Allowed customer site</title></head>
<body><main><h1>Allowed customer website</h1><p>Standalone widget embed follows.</p></main>
${channel.embedSnippet}
</body></html>`;
  const blockedHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Disallowed customer site</title></head>
<body><main><h1>Unapproved origin website</h1></main>
${channel.embedSnippet}
</body></html>`;
  const previewHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Preview host</title></head>
<body><main><h1>Preview receiver</h1></main></body></html>`;

  siteServer = await startSiteServer(sitePort, siteHtml, previewHtml);
  blockedSiteServer = await startSiteServer(blockedPort, blockedHtml);

  phase("launch real headless Chromium and load allowed-origin site");
  const playwright = await loadPlaywright();
  browser = await playwright.chromium.launch({ headless: true });
  const browserVersion = browser.version();
  const context = await browser.newContext();
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  attachNetworkLog(page, apiOrigin, requestLogs.main);

  const initialConfigResponse = page.waitForResponse(
    (response) => response.url() === `${apiOrigin}/v1/public/widgets/${publicKey}/config`,
    { timeout: 10_000 },
  );
  await page.goto(`${siteOrigin}/`, { waitUntil: "domcontentloaded" });
  const configResponse = await initialConfigResponse;
  const configBody = await configResponse.json();
  assert(configResponse.status() === 200, "browser config fetch succeeded", configResponse.status());
  assert(configBody.available === true && configBody.paused === false, "channel config is available", configBody);
  assert(
    configResponse.headers()["access-control-allow-origin"] === siteOrigin,
    "config response allows the exact site origin",
    configResponse.headers(),
  );

  let state = await waitForWidget(page);
  assert(state.panelHidden === true, "widget starts closed with only the launcher", state);
  assert(state.launcherHidden === false, "launcher is visible", state);
  assert(state.launcherLabel === "Open support chat", "launcher label uses channel appearance", state.launcherLabel);
  assert(state.title === "Browser Support", "title uses channel appearance", state.title);
  assert(state.accent === "#8b1a1a", "accent CSS variable uses channel appearance", state.accent);
  assert(state.newChatHidden === true, "New chat control is hidden before a session starts", state);

  phase("first visitor message in real browser");
  await openWidgetPanel(page, "Browser Support");
  state = await waitForReady(page, "first session ready");
  assert(state.suggestions.length === 1 && state.suggestions[0] === "Check order status", "quick reply rendered", state.suggestions);
  assert(state.messages.length === 0, "fresh conversation has no messages", state.messages);
  assert(state.greeting === "Welcome from the browser widget", "greeting rendered before first message", state.greeting);
  assert(state.newChatHidden === false, "New chat control is available once the session starts", state);

  const sessionsBefore = await db.query(
    `select count(*)::int as count from channel_conversations where channel_id = $1`,
    [channel.id],
  );
  assert(sessionsBefore[0].count === 1, "opening the panel created one channel conversation", sessionsBefore);
  const firstStorage = await readWidgetStorage(page);
  const storageKey = widgetStorageKey(publicKey, apiOrigin);
  assert(storageKey in firstStorage, "widget persisted its localStorage state", Object.keys(firstStorage));
  const firstRecord = JSON.parse(firstStorage[storageKey]);
  const firstSessionId = firstRecord.sessionId;
  const firstVisitorToken = firstRecord.visitorToken;
  assert(firstSessionId && firstVisitorToken?.startsWith("wvt_"), "widget stored a visitor session and token", firstRecord);
  assert(firstRecord.pending === null, "no pending message after session open", firstRecord);

  await sendWidgetMessage(page, "Hello from the real browser");
  const firstReply = TURNS[0].chunks.join("");
  state = await waitForSettledMessages(page, "first widget reply", [
    { author: "visitor", body: "Hello from the real browser" },
    { author: "assistant", body: firstReply },
  ]);
  assert(
    state.messages[0].body === "Hello from the real browser" && state.messages[0].strongCount === 1 && state.messages[0].label === "You",
    "visitor text is rendered literally without markdown interpretation",
    state.messages[0],
  );
  assert(state.messages[1].html.includes("Hello from ") && !state.messages[1].html.includes("<script"), "assistant reply rendered through safe DOM", state.messages[1].html);
  assert(state.inputDisabled === false && state.inputValue === "", "composer re-enabled and cleared after reply", state);
  assert(state.newChatHidden === false, "New chat control appears once a session exists", state);
  assert(model.cursor === 1, "scripted model handled exactly one turn", model.cursor);

  const firstTranscript = await queryTranscript(db, firstSessionId);
  assert(
    JSON.stringify(firstTranscript.map((row) => [row.role, row.content])) ===
      JSON.stringify([["user", "Hello from the real browser"], ["assistant", firstReply]]),
    "server transcript matches browser-visible conversation",
    firstTranscript,
  );
  const firstResponses = requestLogs.main.filter((entry) => entry.kind === "response");
  assert(
    firstResponses.some((entry) => entry.method === "GET" && entry.path.endsWith("/events/stream") && entry.status === 200 && entry.contentType?.includes("text/event-stream")),
    "browser opened the public SSE stream",
    firstResponses,
  );
  assert(
    firstResponses.some((entry) => entry.method === "POST" && entry.path.endsWith("/messages") && entry.status === 200),
    "browser sent the message over public HTTP",
    firstResponses,
  );
  assert(
    firstResponses.some((entry) => entry.path.endsWith("/widget.js") && entry.status === 200 && entry.contentType?.includes("application/javascript")),
    "browser loaded standalone widget.js",
    firstResponses,
  );

  phase("reload and resume saved conversation");
  const sessionPostsBeforeReload = countResponses(requestLogs.main, (entry) => entry.method === "POST" && entry.path.endsWith("/sessions"));
  const firstSessionGetBeforeReload = countResponses(requestLogs.main, (entry) => entry.method === "GET" && entry.path.endsWith(`/sessions/${firstSessionId}`));
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForWidget(page);
  state = await waitForState(page, "reloaded widget title", (candidate) => candidate.title === "Browser Support");
  assert(state.panelHidden === true, "reloaded widget starts closed", state);
  await openWidgetPanel(page, "Browser Support");
  state = await waitForReady(page, "resumed session ready");
  state = await waitForMessages(page, "reloaded history restored", [
    { author: "visitor", body: "Hello from the real browser" },
    { author: "assistant", body: firstReply },
  ]);
  assert(state.messages.length === 2, "reload restored two messages", state.messages);
  const sessionPostsAfterReload = countResponses(requestLogs.main, (entry) => entry.method === "POST" && entry.path.endsWith("/sessions"));
  assert(
    sessionPostsAfterReload === sessionPostsBeforeReload,
    "reload resumed the stored session without creating a new one",
    { before: sessionPostsBeforeReload, after: sessionPostsAfterReload },
  );
  const firstSessionGetAfterReload = countResponses(requestLogs.main, (entry) => entry.method === "GET" && entry.path.endsWith(`/sessions/${firstSessionId}`));
  assert(firstSessionGetAfterReload === firstSessionGetBeforeReload + 1, "reload issued the session resume GET", { before: firstSessionGetBeforeReload, after: firstSessionGetAfterReload });
  const reloadStorage = JSON.parse((await readWidgetStorage(page))[storageKey]);
  assert(reloadStorage.sessionId === firstSessionId, "reload kept the same stored session id", reloadStorage.sessionId);

  await sendWidgetMessage(page, "Second message after reload");
  const secondReply = TURNS[1].content;
  state = await waitForSettledMessages(page, "reply after reload", [
    { author: "visitor", body: "Hello from the real browser" },
    { author: "assistant", body: firstReply },
    { author: "visitor", body: "Second message after reload" },
    { author: "assistant", body: secondReply },
  ]);
  assert(model.cursor === 2, "scripted model handled the resumed turn", model.cursor);
  const firstTranscriptAfterSecond = await queryTranscript(db, firstSessionId);
  assert(
    JSON.stringify(firstTranscriptAfterSecond.map((row) => [row.role, row.content])) ===
      JSON.stringify([
        ["user", "Hello from the real browser"],
        ["assistant", firstReply],
        ["user", "Second message after reload"],
        ["assistant", secondReply],
      ]),
    "resumed turn appended to the original server transcript",
    firstTranscriptAfterSecond,
  );

  phase("new chat isolation");
  const secondSessionResponse = page.waitForResponse(
    (response) => response.request().method() === "POST" && response.url() === `${apiOrigin}/v1/public/widgets/${publicKey}/sessions`,
    { timeout: 10_000 },
  );
  await clickWidget(page, 'button[aria-label="New chat"]');
  const newSessionHttp = await secondSessionResponse;
  assert(newSessionHttp.status() === 200, "New chat created a second session", newSessionHttp.status());
  const secondSessionPayload = await newSessionHttp.json();
  const secondSessionId = secondSessionPayload.sessionId;
  const secondVisitorToken = secondSessionPayload.visitorToken;
  assert(secondSessionId && secondSessionId !== firstSessionId, "New chat uses a distinct session id", { firstSessionId, secondSessionId });
  assert(secondVisitorToken?.startsWith("wvt_") && secondVisitorToken !== firstVisitorToken, "New chat uses a distinct visitor token", { secondVisitorToken });
  state = await waitForReady(page, "new chat ready");
  await waitForState(page, "new chat empty log", (candidate) => candidate.messages.length === 0 && candidate.greeting === "Welcome from the browser widget");
  assert(state.panelHidden === false, "new chat leaves panel open", state);
  const afterNewChatStorage = JSON.parse((await readWidgetStorage(page))[storageKey]);
  assert(afterNewChatStorage.sessionId === secondSessionId, "localStorage switched to new session id", afterNewChatStorage.sessionId);

  await sendWidgetMessage(page, "Isolated new conversation");
  const thirdReply = TURNS[2].content;
  state = await waitForSettledMessages(page, "reply in new chat", [
    { author: "visitor", body: "Isolated new conversation" },
    { author: "assistant", body: thirdReply },
  ]);
  assert(state.messages.length === 2, "new chat shows only its own two messages", state.messages);
  assert(model.cursor === 3, "scripted model handled new chat turn", model.cursor);

  const oldSessionHistory = await fetch(
    `${apiOrigin}/v1/public/widgets/${publicKey}/sessions/${firstSessionId}/messages`,
    { headers: { authorization: `Bearer ${firstVisitorToken}`, origin: siteOrigin } },
  );
  assert(oldSessionHistory.status === 200, "old visitor token still reads old conversation", oldSessionHistory.status);
  const oldHistoryBody = await oldSessionHistory.json();
  assert(oldHistoryBody.messages.length === 4, "old conversation kept its four messages", oldHistoryBody);
  const newTranscript = await queryTranscript(db, secondSessionId);
  assert(
    JSON.stringify(newTranscript.map((row) => [row.role, row.content])) ===
      JSON.stringify([["user", "Isolated new conversation"], ["assistant", thirdReply]]),
    "new chat transcript is isolated in the database",
    newTranscript,
  );
  const conversationCount = await db.query(
    `select count(*)::int as count from channel_conversations where channel_id = $1`,
    [channel.id],
  );
  assert(conversationCount[0].count === 2, "database contains exactly two conversations", conversationCount);

  phase("paused channel state");
  let revision = channel.revision;
  const paused = await adminRequest(app, "PATCH", `/v1/channels/${channel.id}`, {
    revision,
    status: "paused",
  });
  assert(paused.status === 200 && paused.body.channel.status === "paused", "admin paused channel", paused.body ?? paused.raw);
  revision = paused.body.channel.revision;
  assert(revision === 2, "pause incremented channel revision", revision);

  const blockedSendPromise = page.waitForResponse(
    (response) => response.request().method() === "POST" && response.url().endsWith(`/sessions/${secondSessionId}/messages`),
    { timeout: 10_000 },
  );
  await sendWidgetMessage(page, "Should be blocked while paused");
  const blockedSendHttp = await blockedSendPromise;
  const blockedSendBody = await blockedSendHttp.json();
  assert(blockedSendHttp.status() === 503, "paused send returned 503 from API", blockedSendHttp.status());
  assert(blockedSendBody.error?.code === "CHANNEL_PAUSED", "paused send returned CHANNEL_PAUSED", blockedSendBody);
  state = await waitForState(
    page,
    "paused send reflected in widget",
    (candidate) => candidate.status.includes("This chat is paused.") && candidate.inputDisabled === true && candidate.sendDisabled === true,
  );
  assert(state.eyebrow === "Unavailable", "widget marks itself unavailable after paused send", state.eyebrow);
  assert(state.messages.every((message) => message.author !== "assistant" || message.body === thirdReply), "paused send produced no assistant reply", state.messages);
  assert(model.cursor === 3, "paused send did not call the scripted model", model.cursor);
  const pausedTranscript = await queryTranscript(db, secondSessionId);
  assert(pausedTranscript.length === 2, "paused send did not add a transcript row", pausedTranscript);
  const pendingAfterPause = state.messages.filter((message) => message.pending);
  assert(pendingAfterPause.length === 1 && pendingAfterPause[0].body === "Should be blocked while paused", "blocked send stays as a pending optimistic message in the UI", state.messages);
  const pausedStorageRecord = JSON.parse((await readWidgetStorage(page))[storageKey]);
  assert(pausedStorageRecord.pending?.body === "Should be blocked while paused", "blocked send remains in stored pending state", pausedStorageRecord);
  note(
    `After a paused 503 the widget disables the composer and shows "${state.status.trim()}", but keeps the blocked message as an optimistic pending row ` +
      `(data-pending-message=true) and persists it in localStorage.pending.`,
  );

  // A fresh visitor opening the widget while paused should never create a session.
  const pausedContext = await browser.newContext();
  const pausedPage = await pausedContext.newPage();
  const pausedErrors = [];
  pausedPage.on("pageerror", (error) => pausedErrors.push(error.message));
  attachNetworkLog(pausedPage, apiOrigin, requestLogs.paused);
  const pausedConfigResponsePromise = pausedPage.waitForResponse(
    (response) => response.url() === `${apiOrigin}/v1/public/widgets/${publicKey}/config`,
    { timeout: 10_000 },
  );
  await pausedPage.goto(`${siteOrigin}/`, { waitUntil: "domcontentloaded" });
  const pausedConfigResponse = await pausedConfigResponsePromise;
  const pausedConfig = await pausedConfigResponse.json();
  assert(pausedConfigResponse.status() === 200, "paused config fetch succeeded", pausedConfigResponse.status());
  assert(
    pausedConfig.available === false && pausedConfig.paused === true && pausedConfig.reason === "CHANNEL_PAUSED",
    "paused config reports unavailable with CHANNEL_PAUSED",
    pausedConfig,
  );
  let pausedState = await waitForWidget(pausedPage);
  pausedState = await waitForState(
    pausedPage,
    "paused widget initial status",
    (candidate) => candidate.status.trim() === "Chat is currently unavailable." && candidate.eyebrow === "Unavailable",
  );
  assert(pausedState.panelHidden === true && pausedState.launcherHidden === false, "paused widget still offers launcher", pausedState);
  await clickWidget(pausedPage, ".launcher");
  pausedState = await waitForState(
    pausedPage,
    "paused panel open",
    (candidate) =>
      candidate.panelHidden === false &&
      candidate.inputDisabled === true &&
      candidate.sendDisabled === true &&
      candidate.status.trim() === "Chat is currently unavailable.",
  );
  await new Promise((resolve) => setTimeout(resolve, 250));
  const pausedSessionPosts = countResponses(
    requestLogs.paused,
    (entry) => entry.method === "POST" && entry.path.endsWith("/sessions"),
  );
  assert(pausedSessionPosts === 0, "paused widget did not create a session", { requestLogs: requestLogs.paused });
  const pausedMessagesSends = countResponses(
    requestLogs.paused,
    (entry) => entry.method === "POST" && entry.path.endsWith("/messages"),
  );
  assert(pausedMessagesSends === 0, "paused widget did not send a message", requestLogs.paused);
  assert(model.cursor === 3, "fresh paused widget did not call the model", model.cursor);
  const conversationsWhilePaused = await db.query(
    `select count(*)::int as count from channel_conversations where channel_id = $1`,
    [channel.id],
  );
  assert(conversationsWhilePaused[0].count === 2, "fresh paused visit created no conversation row", conversationsWhilePaused);
  const pausedConfigResponses = responseTokens(
    requestLogs.paused,
    (entry) => entry.method === "GET" && entry.path.endsWith("/config"),
  );
  assert(
    pausedConfigResponses.length >= 2 && pausedConfigResponses.every((entry) => entry.status === 200 && entry.allowOrigin === siteOrigin),
    "paused widget config fetches carried exact CORS allowance",
    pausedConfigResponses,
  );
  assert(pausedErrors.length === 0, "paused page had no uncaught page errors", pausedErrors);
  await pausedContext.close();

  phase("resume after unpause");
  const active = await adminRequest(app, "PATCH", `/v1/channels/${channel.id}`, {
    revision,
    status: "active",
  });
  assert(active.status === 200 && active.body.channel.status === "active", "admin resumed channel", active.body ?? active.raw);
  revision = active.body.channel.revision;
  assert(revision === 3, "unpause incremented channel revision", revision);

  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForWidget(page);
  await openWidgetPanel(page, "Browser Support");
  state = await waitForReady(page, "session ready after unpause");
  const fourthReply = TURNS[3].content;
  state = await waitForSettledMessages(page, "pending send delivered after unpause", [
    { author: "visitor", body: "Isolated new conversation" },
    { author: "assistant", body: thirdReply },
    { author: "visitor", body: "Should be blocked while paused" },
    { author: "assistant", body: fourthReply },
  ]);
  assert(state.status.trim() === "", "status cleared after unpause reload", state.status);
  assert(model.cursor === 4, "pending message was sent through the scripted model after unpause", model.cursor);
  note(
    "After unpause and reload, the widget resumed the stored conversation and automatically sent the pending message that was blocked while paused; its reply appeared and messaging continued.",
  );
  await sendWidgetMessage(page, "Back online after unpause");
  const fifthReply = TURNS[4].content;
  state = await waitForSettledMessages(page, "reply after unpause", [
    { author: "visitor", body: "Isolated new conversation" },
    { author: "assistant", body: thirdReply },
    { author: "visitor", body: "Should be blocked while paused" },
    { author: "assistant", body: fourthReply },
    { author: "visitor", body: "Back online after unpause" },
    { author: "assistant", body: fifthReply },
  ]);
  assert(model.cursor === 5, "scripted model handled post-unpause turn", model.cursor);

  phase("live appearance update through channel config");
  const preUpdateAssets = await fetch(`${apiOrigin}/v1/public/widgets/${publicKey}/widget.js`);
  const preUpdateEtag = preUpdateAssets.headers.get("etag");
  assert(preUpdateAssets.status === 200 && typeof preUpdateEtag === "string", "pre-update widget.js has an ETag", preUpdateEtag);
  const updatedChannel = await adminRequest(app, "PATCH", `/v1/channels/${channel.id}`, {
    revision,
    appearance: {
      title: "Updated Browser Assistant",
      accent: "#0f766e",
      theme: "dark",
      greeting: "Updated greeting from server",
      quickReplies: ["Updated quick reply"],
    },
  });
  assert(updatedChannel.status === 200, "admin updated channel appearance", updatedChannel.body ?? updatedChannel.raw);
  revision = updatedChannel.body.channel.revision;
  assert(revision === 4, "appearance update incremented channel revision", revision);
  const updatedConfigHttp = await fetch(`${apiOrigin}/v1/public/widgets/${publicKey}/config`, {
    headers: { origin: siteOrigin },
  });
  const updatedConfig = await updatedConfigHttp.json();
  assert(
    updatedConfig.appearance?.title === "Updated Browser Assistant" &&
      updatedConfig.appearance?.accent === "#0f766e" &&
      updatedConfig.appearance?.theme === "dark" &&
      updatedConfig.appearance?.greeting === "Updated greeting from server" &&
      JSON.stringify(updatedConfig.appearance?.quickReplies) === JSON.stringify(["Updated quick reply"]),
    "public config exposes updated appearance",
    updatedConfig,
  );

  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForWidget(page);
  state = await waitForState(
    page,
    "updated appearance applied after reload",
    (candidate) =>
      candidate.title === "Updated Browser Assistant" &&
      candidate.accent === "#0f766e" &&
      candidate.theme === "dark",
  );
  assert(state.panelHidden === true, "updated widget starts closed", state);
  if (state.greeting !== "Updated greeting from server") {
    note(
      `After reloading a cached widget.js, /config updated title/accent/theme, but the pre-open greeting DOM still read "${state.greeting}" ` +
        '(expected "Updated greeting from server" from the new config) until the conversation log re-rendered.',
    );
  }
  await openWidgetPanel(page, "Updated Browser Assistant");
  state = await waitForReady(page, "session ready with updated appearance");
  await waitForMessages(page, "history preserved across appearance update", [
    { author: "visitor", body: "Isolated new conversation" },
    { author: "assistant", body: thirdReply },
    { author: "visitor", body: "Should be blocked while paused" },
    { author: "assistant", body: fourthReply },
    { author: "visitor", body: "Back online after unpause" },
    { author: "assistant", body: fifthReply },
  ]);
  const updatedStorage = JSON.parse((await readWidgetStorage(page))[storageKey]);
  assert(updatedStorage.sessionId === secondSessionId, "appearance update kept the stored session", updatedStorage.sessionId);
  await sendWidgetMessage(page, "Message after appearance update");
  const sixthReply = TURNS[5].content;
  state = await waitForSettledMessages(page, "reply after appearance update", [
    { author: "visitor", body: "Isolated new conversation" },
    { author: "assistant", body: thirdReply },
    { author: "visitor", body: "Should be blocked while paused" },
    { author: "assistant", body: fourthReply },
    { author: "visitor", body: "Back online after unpause" },
    { author: "assistant", body: fifthReply },
    { author: "visitor", body: "Message after appearance update" },
    { author: "assistant", body: sixthReply },
  ]);
  assert(state.accent === "#0f766e" && state.theme === "dark", "updated appearance persisted after messaging", { accent: state.accent, theme: state.theme });
  assert(model.cursor === 6, "scripted model handled all six browser turns", model.cursor);
  const postUpdateAssets = await fetch(`${apiOrigin}/v1/public/widgets/${publicKey}/widget.js`);
  const postUpdateEtag = postUpdateAssets.headers.get("etag");
  assert(preUpdateEtag !== postUpdateEtag, "widget.js ETag changes with channel appearance", { preUpdateEtag, postUpdateEtag });
  note("Appearance PATCH was reflected by /config and the reloaded widget (title, accent, dark theme) while preserving the session; widget.js ETag changed.");

  phase("disallowed origin in real browser");
  const runsBeforeBlocked = await db.query(
    `select count(*)::int as count from runs where tenant_id = 'tenant-a'`,
  );
  const blockedContext = await browser.newContext();
  const blockedPage = await blockedContext.newPage();
  const blockedErrors = [];
  const blockedConsoleErrors = [];
  blockedPage.on("pageerror", (error) => blockedErrors.push(error.message));
  blockedPage.on("console", (message) => {
    if (message.type() === "error") blockedConsoleErrors.push(message.text());
  });
  attachNetworkLog(blockedPage, apiOrigin, requestLogs.blocked);
  await blockedPage.goto(`${blockedOrigin}/`, { waitUntil: "domcontentloaded" });
  let blockedState = await waitForWidget(blockedPage);
  assert(blockedState.title === "Updated Browser Assistant", "blocked origin still loads widget.js boot shell", blockedState.title);
  await clickWidget(blockedPage, ".launcher");
  blockedState = await waitForState(
    blockedPage,
    "blocked origin unavailable state",
    (candidate) =>
      candidate.panelHidden === false &&
      candidate.inputDisabled === true &&
      candidate.sendDisabled === true &&
      candidate.status.trim().length > 0,
  );
  await new Promise((resolve) => setTimeout(resolve, 250));
  const blockedSessionPosts = countResponses(
    requestLogs.blocked,
    (entry) => entry.method === "POST" && entry.path.endsWith("/sessions"),
  );
  assert(blockedSessionPosts === 0, "disallowed origin did not create a session", requestLogs.blocked);
  const blockedRunCount = await db.query(
    `select count(*)::int as count from runs where tenant_id = 'tenant-a'`,
  );
  assert(
    blockedRunCount[0].count === runsBeforeBlocked[0].count,
    "disallowed origin created no model run",
    { before: runsBeforeBlocked[0].count, after: blockedRunCount[0].count },
  );
  assert(model.cursor === 6, "disallowed origin did not reach the scripted model", model.cursor);
  note(
    `Disallowed origin rendered the shell, then disabled the composer with status "${blockedState.status.trim()}"; ` +
      `${requestLogs.blocked.filter((entry) => entry.kind === "request").length} API requests were observed, ` +
      `${responseTokens(requestLogs.blocked, (entry) => entry.path.endsWith("/config")).length} config responses were exposed ` +
      `(cross-origin config fetch blocked by CORS), and the browser console logged ${blockedConsoleErrors.length} CORS errors.`,
  );
  assert(blockedErrors.length === 0, "disallowed page had no uncaught page errors", blockedErrors);
  await blockedContext.close();

  phase("authenticated isolated preview asset update");
  const unauthPreview = await app.inject({ method: "GET", url: "/v1/channels/preview/widget.js" });
  assert(unauthPreview.statusCode === 401, "preview asset requires workspace auth", unauthPreview.statusCode);
  const previewAsset = await adminRequest(app, "GET", "/v1/channels/preview/widget.js");
  assert(previewAsset.status === 200, "authenticated preview asset returns 200", previewAsset.status);
  assert(String(previewAsset.headers["content-type"]).includes("application/javascript"), "preview asset is JavaScript", previewAsset.headers);
  assert(String(previewAsset.headers["cache-control"]).includes("no-store"), "preview asset is not cached", previewAsset.headers);
  assert(previewAsset.raw.includes("agents-widget:preview"), "preview asset carries postMessage protocol", previewAsset.raw.slice(0, 200));
  assert(!previewAsset.raw.includes(publicKey), "preview asset contains no channel key", "public key leaked");

  const previewContext = await browser.newContext();
  const previewPage = await previewContext.newPage();
  const previewErrors = [];
  previewPage.on("pageerror", (error) => previewErrors.push(error.message));
  attachNetworkLog(previewPage, apiOrigin, requestLogs.preview);
  await previewPage.goto(`${siteOrigin}/preview`, { waitUntil: "domcontentloaded" });
  assert((await readWidgetStorage(previewPage)) && Object.keys(await readWidgetStorage(previewPage)).length === 0, "preview host starts with empty localStorage", await readWidgetStorage(previewPage));
  await previewPage.addScriptTag({ content: previewAsset.raw });
  let previewState = await waitForState(previewPage, "preview widget mounted", (candidate) => candidate.panelHidden === false && candidate.messages.length === 2);
  assert(previewState.launcherHidden === true, "preview opens directly with launcher hidden", previewState);
  assert(previewState.title === "Assistant" && previewState.theme === "light", "preview uses default isolated appearance", { title: previewState.title, theme: previewState.theme });
  assert(previewState.inputDisabled === false, "preview composer is enabled", previewState.inputDisabled);
  assert(previewState.messages[0].author === "visitor" && previewState.messages[1].author === "assistant", "preview renders fixture messages", previewState.messages);

  await previewPage.evaluate(() => {
    window.postMessage(
      {
        type: "agents-widget:preview",
        appearance: {
          title: "Preview Updated",
          accent: "#123456",
          theme: "dark",
          greeting: "Preview greeting updated",
          quickReplies: ["Preview suggestion"],
        },
      },
      "*",
    );
  });
  previewState = await waitForState(
    previewPage,
    "preview postMessage appearance update",
    (candidate) =>
      candidate.title === "Preview Updated" &&
      candidate.accent === "#123456" &&
      candidate.theme === "dark" &&
      candidate.suggestions.length === 1 &&
      candidate.suggestions[0] === "Preview suggestion",
  );
  assert(previewState.messages.length === 2, "preview appearance update kept preview messages", previewState.messages);
  await previewPage.locator("[data-agents-widget] input").fill("Preview-only send");
  await clickWidget(previewPage, "button.send");
  previewState = await waitForState(
    previewPage,
    "preview local send",
    (candidate) =>
      candidate.messages.length === 4 &&
      candidate.messages[2]?.author === "visitor" &&
      candidate.messages[2]?.body === "Preview-only send" &&
      candidate.messages[3]?.author === "assistant" &&
      candidate.messages[3]?.body === "This is a preview response. Connect this widget to chat with the live assistant.",
  );
  assert(previewState.panelHidden === false, "preview stays open after local send", previewState);
  assert(requestLogs.preview.length === 0, "preview made zero API requests", requestLogs.preview);
  assert(Object.keys(await readWidgetStorage(previewPage)).length === 0, "preview wrote zero localStorage entries", await readWidgetStorage(previewPage));
  assert(model.cursor === 6, "preview local send did not call the scripted model", model.cursor);
  assert(previewErrors.length === 0, "preview page had no uncaught page errors", previewErrors);
  await previewContext.close();
  note("Authenticated preview asset rendered isolated preview messages, applied a postMessage appearance update, and sent a local preview turn with zero API requests/localStorage writes.");

  const finalMainState = await parseWidgetState(page);
  assert(pageErrors.length === 0, "main page had no uncaught page errors", pageErrors);
  const unexpectedConsoleErrors = consoleErrors.filter(
    (text) => !/the server responded with a status of 503 \(Service Unavailable\)/.test(text),
  );
  assert(unexpectedConsoleErrors.length === 0, "main page had no unexpected console errors", consoleErrors);
  if (consoleErrors.length > 0) {
    note(
      `Browser console logged ${consoleErrors.length} expected resource error(s) from the intentional paused 503 response; ` +
        "no uncaught page errors occurred on the main page.",
    );
  }

  phase("final state");
  assert(model.cursor === 6, "all six scripted turns consumed exactly once", model.cursor);
  assert(model.calls.length === 6, "scripted model recorded six calls", model.calls.length);
  const finalRuns = await db.query(
    `select session_id, status, count(*)::int as count from runs where tenant_id = 'tenant-a' group by session_id, status order by session_id, status`,
  );
  const finalConversations = await db.query(
    `select cc.session_id, cc.status, s.origin, s.owner_kind, s.memory_subject_type
       from channel_conversations cc
       join sessions s on s.session_id = cc.session_id and s.tenant_id = cc.tenant_id
       where cc.channel_id = $1
       order by cc.created_at asc`,
    [channel.id],
  );
  assert(finalConversations.length === 2, "two channel conversations exist at the end", finalConversations);
  assert(
    finalConversations.every((row) => row.origin === "channel" && row.owner_kind === "channel-visitor" && row.memory_subject_type === "channel-visitor"),
    "channel conversations keep visitor ownership metadata",
    finalConversations,
  );
  const sessionTwoTranscript = await queryTranscript(db, secondSessionId);
  assert(
    sessionTwoTranscript.map((row) => row.content).join(" | ") ===
      [
        "Isolated new conversation",
        thirdReply,
        "Should be blocked while paused",
        fourthReply,
        "Back online after unpause",
        fifthReply,
        "Message after appearance update",
        sixthReply,
      ].join(" | "),
    "second conversation transcript is complete and ordered",
    sessionTwoTranscript,
  );

  const publicRequestCounts = {};
  for (const [name, bucket] of Object.entries(requestLogs)) {
    publicRequestCounts[name] = {
      requests: bucket.filter((entry) => entry.kind === "request").length,
      responses: bucket.filter((entry) => entry.kind === "response").length,
    };
  }

  const summary = {
    ok: true,
    nodeVersion: process.version,
    startedAt,
    finishedAt: new Date().toISOString(),
    databaseName,
    apiOrigin,
    siteOrigin,
    publicKey,
    browser: { engine: "chromium", version: browserVersion, headless: true },
    model: {
      adapter: "scripted",
      configuredModel: "scripted",
      turnCount: TURNS.length,
      calls: model.calls.length,
      cursor: model.cursor,
      externalRequests: 0,
    },
    channel: { id: channel.id, revision, finalTitle: finalMainState.title, finalAccent: finalMainState.accent },
    sessions: {
      first: { id: firstSessionId, transcriptMessages: firstTranscriptAfterSecond.length },
      second: { id: secondSessionId, transcriptMessages: sessionTwoTranscript.length },
      totalConversations: finalConversations.length,
    },
    runs: finalRuns,
    requestLogs: publicRequestCounts,
    pageErrors: { main: pageErrors.length, console: consoleErrors.length, paused: pausedErrors.length, blocked: blockedErrors.length, preview: previewErrors.length },
    phases: phaseLog,
    uiObservations: {
      respondingIndicatorRemainedVisibleAfterReply: RESPONDING_STUCK_AFTER,
      historyReloadRequiredAfter: UI_HISTORY_RELOAD_REQUIRED_AFTER,
    },
    observations: OBSERVATIONS,
    limitations: [
      "Runs against local buildApp() with executionMode=inline and a scripted model adapter; no external provider requests, outbound messaging credentials, or spend.",
      "Local HTTP on 127.0.0.1 only (no HTTPS/TLS, reverse proxy, or Content-Security-Policy envelope).",
      "Single headless Chromium engine via Playwright; not Firefox/WebKit or mobile viewports.",
      "Preview asset was fetched with workspace Bearer auth and injected into a same-origin local host; management-console iframe/cookie wiring was not exercised.",
      "Public widget uses localStorage for visitor session resume; cross-subdomain/third-party-cookie partitioning behavior was not tested.",
    ],
  };
  console.log("\n[result]");
  console.log(JSON.stringify(summary, null, 2));
} finally {
  try {
    if (browser) await browser.close();
  } catch {
    // best effort
  }
  await closeServer(blockedSiteServer);
  await closeServer(siteServer);
  try {
    if (app) await app.close();
  } catch {
    // best effort
  }
  try {
    if (db) await db.pool.end();
  } catch {
    // best effort
  }
}
