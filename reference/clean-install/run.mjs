#!/usr/bin/env node
// Clean-install reference client.
//
// This file intentionally depends only on the public TypeScript SDK
// (`@kasitek/agents-client`) and Node built-ins. It never imports server
// packages, opens a database connection, or calls `/ui` browser routes.
import { AgentServerClient } from "@kasitek/agents-client";

const baseUrl = process.env.AGENT_BASE_URL ?? "http://127.0.0.1:3100";
const apiKey = process.env.AGENT_API_KEY;
if (!apiKey) {
  throw new Error("AGENT_API_KEY is required (bootstrap via server configuration)");
}

const outputPath = process.env.REFERENCE_OUTPUT;
const message = process.env.REFERENCE_MESSAGE ?? "clean-install-check";
const expectedOutput = process.env.REFERENCE_EXPECTED_OUTPUT ?? `deterministic:${message}`;

function redactString(value) {
  return String(value)
    .replace(/\bsk_[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
}

const SECRET_KEY = /^(?:key|api_?key|secret|password|token|access_?token|refresh_?token|authorization|cookie|client_?secret|private_?key)$/i;

function redact(value) {
  if (typeof value === "string") return redactString(value);
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(redact);
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SECRET_KEY.test(key) || /secret|credential|authorization/i.test(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = redact(entry);
    }
  }
  return out;
}

const requests = [];

function recordingFetch() {
  return async (url, init = {}) => {
    const parsed = new URL(String(url));
    const method = String(init.method ?? "GET").toUpperCase();
    const path = `${parsed.pathname}${parsed.search}`;
    let requestBody;
    if (typeof init.body === "string") {
      try {
        requestBody = redact(JSON.parse(init.body));
      } catch {
        requestBody = redactString(init.body);
      }
    }
    const response = await fetch(url, init);
    requests.push({
      method,
      path,
      authorization: "Bearer [REDACTED]",
      ...(requestBody !== undefined ? { body: requestBody } : {}),
      status: response.status,
    });
    return response;
  };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function collectEvents(client, runId, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 4_000);
  const events = [];
  try {
    for await (const event of client.streamRunEvents(runId, {
      ...(options.signal ? { signal: AbortSignal.any([options.signal, controller.signal]) } : { signal: controller.signal }),
      ...(options.lastEventId ? { lastEventId: options.lastEventId } : {}),
    })) {
      events.push(event);
      if (options.stopAfter !== undefined && events.length >= options.stopAfter) {
        controller.abort();
        break;
      }
      if (options.stopWhen && options.stopWhen(event)) {
        controller.abort();
        break;
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
  }
  return events;
}

const client = new AgentServerClient({
  baseUrl,
  apiKey,
  fetchImpl: recordingFetch(),
  maxRetries: 1,
});

// 1. Verify the supported bootstrap identity and discover capabilities.
const me = await client.getAuthMe();
const capabilities = await client.getCapabilities();
assert(me.tenantId && me.principalId, "bootstrap identity is missing");
assert(Array.isArray(capabilities.resourceKinds), "capabilities missing resource kinds");
assert(capabilities.execution.enabledModes.length > 0, "capabilities missing enabled execution modes");

// 2. Insufficient credentials fail explicitly with safe fields.
const deniedClient = new AgentServerClient({
  baseUrl,
  apiKey: "sk_insufficient_reference_key",
  fetchImpl: recordingFetch(),
  maxRetries: 0,
});
let denied;
try {
  await deniedClient.getAuthMe();
  throw new Error("insufficient key unexpectedly authenticated");
} catch (error) {
  if (error?.status !== 401 || error?.code !== "UNAUTHORIZED" || !error?.requestId) {
    throw new Error(`insufficient key did not fail explicitly: ${JSON.stringify({ status: error?.status, code: error?.code })}`, { cause: error });
  }
  denied = { status: error.status, code: error.code, requestId: error.requestId };
}

// 3. Provision a read-only agent, deploy it, start a session and run one turn.
const agent = await client.createAgent("clean-install-readonly", {
  instructions: "You are a read-only installation check. Reply with the deterministic acknowledgement.",
  model: { model: "deterministic" },
  tools: [],
  metadata: { readOnly: true, purpose: "clean-install-reference" },
});
const deployment = await client.deploy(agent.id, { name: "clean-install" });
const session = await client.createSession(deployment.id, {
  title: "clean-install session",
  model: "deterministic",
});
const submitted = await client.sendSessionMessage(session.id, message, {
  idempotencyKey: "clean-install-message-1",
});

let run = await client.getRun(submitted.runId);
const deadline = Date.now() + 15_000;
while (!["completed", "failed", "cancelled"].includes(run.run.status) && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 100));
  run = await client.getRun(submitted.runId);
}
assert(run.run.status === "completed", `run did not complete: ${run.run.status} ${JSON.stringify(run.run.error)}`);
const finalOutput = typeof run.run.output === "object" && run.run.output !== null
  ? (run.run.output.output ?? run.run.output.content ?? "")
  : "";
assert(String(finalOutput).includes(expectedOutput), `unexpected final output: ${JSON.stringify(finalOutput)}`);

const sessionResult = await client.getSession(session.id);
const lastAssistant = [...(sessionResult.messages ?? [])].reverse().find((entry) => entry.role === "assistant");
assert(lastAssistant?.content === expectedOutput, `unexpected assistant transcript: ${JSON.stringify(lastAssistant?.content)}`);

// 4. Stream, disconnect, and resume from the opaque event cursor without duplicates.
const firstEvents = await collectEvents(client, submitted.runId, { stopAfter: 1, timeoutMs: 4_000 });
assert(firstEvents.length >= 1, "SSE stream returned no events");
const firstEvent = firstEvents[0];
const resumed = await collectEvents(client, submitted.runId, {
  lastEventId: String(firstEvent.id),
  stopWhen: (event) => event.type === "run.completed" || event.type === "run.failed",
  timeoutMs: 4_000,
});
const combined = [...firstEvents, ...resumed];
const eventIds = combined.map((event) => String(event.id));
assert(new Set(eventIds).size === eventIds.length, "stream reconnect duplicated an event");
assert(
  combined.some((event) => event.type === "run.completed"),
  "stream reconnect did not observe run completion",
);
const afterReconnect = await client.getRun(submitted.runId);
assert(afterReconnect.run.status === "completed", "run status changed after reconnect");
assert(
  JSON.stringify(afterReconnect.run.output) === JSON.stringify(run.run.output),
  "run output changed after reconnect",
);

// 5. Correlated audit evidence is visible through the public admin API.
const audit = await client.listAudit();
const entries = audit.entries;
const findAudit = (action, resourceId) =>
  entries.find((entry) => entry.action === action && entry.resource_id === resourceId);
const agentAudit = findAudit("agent.create", agent.id);
const deployAudit = findAudit("agent.deploy", deployment.id);
const sessionAudit = findAudit("session.create", session.id);
const runAudit = findAudit("run.submit", submitted.runId);
assert(agentAudit?.metadata?.versionId === agent.versionId, "agent.create audit is not correlated");
assert(deployAudit?.metadata?.agentId === agent.id, "agent.deploy audit is not correlated");
assert(deployAudit?.metadata?.versionId === agent.versionId, "agent.deploy version audit is not correlated");
assert(sessionAudit?.metadata?.deploymentId === deployment.id, "session.create audit is not correlated");
assert(sessionAudit?.metadata?.agentId === agent.id, "session.create agent audit is not correlated");
assert(runAudit?.metadata?.sessionId === session.id, "run.submit audit is not correlated");

assert(
  requests.every((entry) => !entry.path.startsWith("/ui")),
  "reference client made a /ui request",
);
const serializedRequests = JSON.stringify(requests);
assert(!serializedRequests.includes(apiKey), "bootstrap key leaked into recorded requests");
assert(!serializedRequests.includes("sk_insufficient_reference_key"), "invalid key leaked into recorded requests");
assert(!serializedRequests.includes("/ui"), "recorded request contains /ui");

const evidence = {
  ok: true,
  baseUrl,
  identity: { tenantId: me.tenantId, principalId: me.principalId, role: me.role },
  capabilities: {
    executionMode: capabilities.execution.mode,
    enabledModes: capabilities.execution.enabledModes,
    resourceKinds: capabilities.resourceKinds,
  },
  denied,
  resources: {
    agentId: agent.id,
    versionId: agent.versionId,
    deploymentId: deployment.id,
    sessionId: session.id,
    runId: submitted.runId,
  },
  finalOutput,
  runStatus: run.run.status,
  streamRecovery: {
    firstEventId: String(firstEvent.id),
    firstEventType: firstEvent.type,
    resumedEvents: resumed.length,
    uniqueEvents: new Set(eventIds).size,
    includesCompletion: true,
  },
  audit: {
    correlated: [
      { action: "agent.create", resourceId: agent.id },
      { action: "agent.deploy", resourceId: deployment.id },
      { action: "session.create", resourceId: session.id },
      { action: "run.submit", resourceId: submitted.runId },
    ],
    totalEntries: entries.length,
  },
  requests: requests.map((entry) => ({
    ...entry,
    body: entry.body === undefined ? undefined : redact(entry.body),
  })),
};

const serializedEvidence = JSON.stringify(evidence, null, 2);
assert(!serializedEvidence.includes(apiKey), "bootstrap key leaked into evidence");
if (outputPath) {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(outputPath, `${serializedEvidence}\n`, "utf8");
}
console.log(serializedEvidence);
