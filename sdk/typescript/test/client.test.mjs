import test from "node:test";
import assert from "node:assert/strict";
import { AgentServerClient } from "../dist/index.js";
import { createBrowserClient } from "../dist/browser.js";

test("client sends auth and parses responses", async () => {
  const calls = [];
  const client = new AgentServerClient({
    baseUrl: "http://example.test",
    apiKey: "key",
    allowInsecureHttp: true,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const result = await client.listAgents();
  assert.deepEqual(result, { ok: true });
  assert.equal(calls[0].url, "http://example.test/v1/agents");
  assert.equal(calls[0].init.headers.authorization, "Bearer key");
});

test("token provider is resolved per request", async () => {
  let token = "first";
  const seen = [];
  const client = new AgentServerClient({
    baseUrl: "https://agent.example",
    tokenProvider: () => token,
    fetchImpl: async (_url, init) => {
      seen.push(init.headers.authorization);
      return new Response(JSON.stringify({ agents: [] }), { status: 200 });
    },
  });
  await client.listAgents();
  token = "second";
  await client.listAgents();
  assert.deepEqual(seen, ["Bearer first", "Bearer second"]);
});

test("fetches ATIF v2 run trajectories with scope headers", async () => {
  const calls = [];
  const client = new AgentServerClient({
    baseUrl: "https://agent.example",
    apiKey: "key",
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(
        [
          JSON.stringify({
            type: "meta",
            meta: { schema_version: "ATIF-v2.0", document_type: "events" },
          }),
          JSON.stringify({
            type: "event",
            trajectory_id: "run-1",
            event: { event_id: "ev-1", timestamp: "2026-01-01T00:00:00Z" },
          }),
        ].join("\n") + "\n",
        { status: 200, headers: { "content-type": "application/x-ndjson" } },
      );
    },
  });
  const result = await client.getRunTrajectory("run-1", {
    format: "atif-v2-events",
    projectId: "proj-1",
    environmentId: "env-1",
  });
  assert.equal(result.format, "atif-v2-events");
  assert.equal(result.schemaVersion, "ATIF-v2.0");
  assert.equal(result.records.length, 2);
  assert.equal(result.records[0].type, "meta");
  assert.match(result.ndjson, /ATIF-v2\.0/);
  assert.equal(
    calls[0].url,
    "https://agent.example/v1/runs/run-1/trajectory?format=atif-v2-events",
  );
  assert.equal(calls[0].init.headers.accept, "application/x-ndjson");
  assert.equal(calls[0].init.headers["x-project-id"], "proj-1");
  assert.equal(calls[0].init.headers["x-environment-id"], "env-1");
});

test("requires HTTPS outside localhost", () => {
  assert.throws(
    () => new AgentServerClient({ baseUrl: "http://agent.example", apiKey: "key" }),
    /requires HTTPS/,
  );
  assert.doesNotThrow(
    () => new AgentServerClient({ baseUrl: "http://127.0.0.1:3100", apiKey: "key" }),
  );
});

test("retries safe GET requests on 5xx", async () => {
  let calls = 0;
  const client = new AgentServerClient({
    baseUrl: "https://agent.example",
    apiKey: "key",
    maxRetries: 1,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? new Response("unavailable", { status: 503 })
        : new Response(JSON.stringify({ agents: [] }), { status: 200 });
    },
  });
  const result = await client.listAgents();
  assert.deepEqual(result, { agents: [] });
  assert.equal(calls, 2);
});

test("paginates session messages", async () => {
  let requested = "";
  const client = new AgentServerClient({
    baseUrl: "https://agent.example",
    apiKey: "key",
    fetchImpl: async (url) => {
      requested = String(url);
      return new Response(JSON.stringify({ session: { id: "s1", activeAgentId: "a1" }, messages: [] }), { status: 200 });
    },
  });
  await client.getSession("s1", { limit: 10, before: "5" });
  assert.equal(requested, "https://agent.example/v1/sessions/s1?limit=10&before=5");
});

test("streams SSE run events", async () => {
  const client = new AgentServerClient({
    baseUrl: "https://agent.example",
    apiKey: "key",
    fetchImpl: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'id: 1\nevent: run.completed\ndata: {"type":"run.completed"}\n\n',
              ),
            );
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  });
  const events = [];
  for await (const event of client.streamRunEvents("run-1")) events.push(event);
  assert.deepEqual(events, [{ id: "1", type: "run.completed", data: { type: "run.completed" } }]);
});

test("refuses browser construction by default", () => {
  globalThis.window = {};
  try {
    assert.throws(
      () => new AgentServerClient({ baseUrl: "https://agent.example", apiKey: "key" }),
      /server-only/,
    );
  } finally {
    delete globalThis.window;
  }
});

test("generated typed client calls a schema path", async () => {
  const { createOpenAPIClient } = await import("../dist/index.js");
  let auth = "";
  const client = createOpenAPIClient({
    baseUrl: "https://agent.example",
    apiKey: "typed-key",
    fetchImpl: async (request) => {
      auth = request.headers.get("authorization");
      return new Response(JSON.stringify({ agents: [] }), { status: 200 });
    },
  });
  const result = await client.GET("/v1/agents");
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.data, { agents: [] });
  assert.equal(auth, "Bearer typed-key");
});

test("exposes identity, tool, key, secret-ref and audit helpers", async () => {
  const calls = [];
  const client = new AgentServerClient({
    baseUrl: "https://agent.example",
    apiKey: "key",
    fetchImpl: async (url, init) => {
      calls.push([init.method, String(url).replace("https://agent.example", "")]);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  await client.getAuthMe();
  await client.getTool("tool 1");
  await client.createToolVersion("t1", { schema: { type: "object" } });
  await client.listApiKeys();
  await client.createApiKey({ label: "sdk" });
  await client.rotateApiKey("h1");
  await client.revokeApiKey("h1");
  await client.listSecretRefs();
  await client.createSecretRef({ name: "n", provider: "env", reference: "ENV_REF" });
  await client.listAudit();
  assert.deepEqual(calls, [
    ["GET", "/v1/auth/me"],
    ["GET", "/v1/tools/tool%201"],
    ["POST", "/v1/tools/t1/versions"],
    ["GET", "/v1/api-keys"],
    ["POST", "/v1/api-keys"],
    ["POST", "/v1/api-keys/h1/rotate"],
    ["DELETE", "/v1/api-keys/h1"],
    ["GET", "/v1/secret-refs"],
    ["POST", "/v1/secret-refs"],
    ["GET", "/v1/audit"],
  ]);
});

test("session event streams preserve error status, code and request id", async () => {
  const client = new AgentServerClient({
    baseUrl: "https://agent.example",
    apiKey: "key",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ error: { code: "NOT_FOUND", message: "session not found", requestId: "req-1" } }),
        { status: 404, headers: { "content-type": "application/json" } },
      ),
  });
  await assert.rejects(
    async () => {
      for await (const _event of client.streamSessionEvents("missing")) {
        // no events
      }
    },
    (error) => error.status === 404 && error.code === "NOT_FOUND" && error.requestId === "req-1",
  );
});

test("exposes scoped workspace operations with headers and pagination", async () => {
  const calls = [];
  const client = new AgentServerClient({
    baseUrl: "https://agent.example",
    apiKey: "key",
    fetchImpl: async (url, init) => {
      calls.push({
        method: init.method,
        path: String(url).replace("https://agent.example", ""),
        headers: init.headers,
        body: init.body ? JSON.parse(init.body) : undefined,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  await client.getCapabilities();
  await client.listProjects({ limit: 10, cursor: "next", workspaceTenantId: "ws-1" });
  await client.createProject({ name: "P" }, { idempotencyKey: "k1" });
  await client.getProject("p 1");
  await client.updateProject("p1", { name: "P2" }, { ifMatch: 2 });
  await client.listEnvironments({ projectId: "p1", limit: 5 });
  await client.createEnvironment({ name: "prod", projectId: "p1", isProduction: true });
  await client.getEnvironment("e1");
  await client.updateEnvironment("e1", { description: "d", revision: 3 });
  await client.listOperatorGrants({ workspaceTenantId: "ws-1", includeRevoked: true });
  await client.createOperatorGrant({
    operatorTenantId: "op",
    grants: ["agents:read"],
  });
  await client.revokeOperatorGrant("g1", { revision: 4 });
  await client.listTemplateReferences({ cursor: "c2" });
  await client.createTemplateReference({ sourceAgentId: "a1", targetTenantId: "t2" });
  await client.getTemplateReference("r1");
  await client.revokeTemplateReference("r1", { revision: 5 });
  await client.listAgents({ environmentId: "e1", projectId: "p1", limit: 2 });
  await client.createAgent("A", { instructions: "x" }, { environmentId: "e1" });
  await client.validateIntegrationPackage({ kind: "IntegrationPackage" });
  await client.exportIntegrationPackage({ applicationId: "app1", agentIds: ["a1"] });
  await client.previewIntegrationPackage({ kind: "IntegrationPackage" });
  await client.installIntegrationPackage({
    package: { kind: "IntegrationPackage" },
    connections: { backend: "conn-1" },
    acceptedTools: ["lookup"],
    acceptedPermissions: ["tools:lookup"],
  });
  await client.listIntegrationPackageInstalls({ limit: 5 });

  assert.equal(calls[0].path, "/v1/capabilities");
  assert.equal(calls[1].path, "/v1/projects?limit=10&cursor=next&workspaceTenantId=ws-1");
  assert.equal(calls[2].headers["idempotency-key"], "k1");
  assert.equal(calls[3].path, "/v1/projects/p%201");
  assert.equal(calls[4].headers["if-match"], "2");
  assert.equal(calls[5].path, "/v1/environments?limit=5&projectId=p1");
  assert.equal(calls[6].body.isProduction, true);
  assert.equal(calls[7].path, "/v1/environments/e1");
  assert.equal(calls[8].body.revision, 3);
  assert.equal(
    calls[9].path,
    "/v1/operator-grants?workspaceTenantId=ws-1&includeRevoked=true",
  );
  assert.equal(calls[11].path, "/v1/operator-grants/g1/revoke");
  assert.equal(calls[11].body.revision, 4);
  assert.equal(calls[12].path, "/v1/template-references?cursor=c2");
  assert.equal(calls[13].path, "/v1/template-references");
  assert.equal(calls[15].path, "/v1/template-references/r1/revoke");
  assert.equal(calls[16].path, "/v1/agents?limit=2");
  assert.equal(calls[16].headers["x-environment-id"], "e1");
  assert.equal(calls[16].headers["x-project-id"], "p1");
  assert.equal(calls[17].headers["x-environment-id"], "e1");
  assert.equal(calls[18].path, "/v1/integration-packages/validate");
  assert.equal(calls[19].path, "/v1/integration-packages/export");
  assert.equal(calls[20].path, "/v1/integration-packages/preview");
  assert.equal(calls[21].path, "/v1/integration-packages/install");
  assert.deepEqual(calls[21].body.connections, { backend: "conn-1" });
  assert.equal(calls[22].path, "/v1/integration-packages/installs?limit=5");
});

test("previews effective access with scope headers", async () => {
  const calls = [];
  const client = new AgentServerClient({
    baseUrl: "https://agent.example",
    apiKey: "key",
    fetchImpl: async (url, init) => {
      calls.push({ method: init.method, path: String(url).replace("https://agent.example", ""), headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ decision: "ask", reasonCode: "SUPERVISED_APPROVAL_REQUIRED" }), { status: 200 });
    },
  });
  const result = await client.previewAccess({
    toolName: "create_item",
    delegation: { mode: "supervised" },
    projectId: "p1",
    environmentId: "e1",
  });
  assert.equal(result.decision, "ask");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].path, "/v1/access/preview");
  assert.equal(calls[0].headers["x-project-id"], "p1");
  assert.equal(calls[0].headers["x-environment-id"], "e1");
  assert.equal(calls[0].body.toolName, "create_item");
});

test("browser stream stops processing buffered events after close from onEvent", async () => {
  const firstChunk = [
    'id: 1\nevent: run.started\ndata: {"id":"1","type":"run.started","data":{}}\n\n',
    'id: 2\nevent: message.completed\ndata: {"id":"2","type":"message.completed","data":{}}\n\n',
    'id: 3\nevent: run.completed\ndata: {"id":"3","type":"run.completed","data":{}}\n\n',
  ].join("");
  const resumeChunk =
    'id: 3\nevent: run.completed\ndata: {"id":"3","type":"run.completed","data":{}}\n\n';
  const cursors = [];
  const client = createBrowserClient({
    baseUrl: "https://agents.example.test",
    token: "scoped-token",
    fetchImpl: async (_url, init) => {
      const cursor = String(init.headers["last-event-id"] ?? "0");
      cursors.push(cursor);
      const body = cursor === "0" ? firstChunk : resumeChunk;
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });

  const first = [];
  let firstHandle;
  firstHandle = client.streamSessionEvents("s1", {
    onEvent: (event) => {
      first.push(event.id);
      if (first.length === 2) firstHandle.close();
    },
  });
  await firstHandle.done;
  assert.deepEqual(first, ["1", "2"]);
  assert.equal(firstHandle.lastEventId, "2");

  const resumed = [];
  const resumeHandle = client.streamSessionEvents("s1", {
    lastEventId: firstHandle.lastEventId,
    onEvent: (event) => {
      resumed.push(event.id);
      resumeHandle.close();
    },
  });
  await resumeHandle.done;
  assert.deepEqual(cursors, ["0", "2"]);
  assert.deepEqual(resumed, ["3"]);
});
