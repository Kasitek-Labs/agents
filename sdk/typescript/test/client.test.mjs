import test from "node:test";
import assert from "node:assert/strict";
import { AgentServerClient } from "../dist/index.js";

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
