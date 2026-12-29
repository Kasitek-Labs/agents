import test from "node:test";
import assert from "node:assert/strict";
import { AgentServerClient } from "../dist/index.js";

function channelClient(responder) {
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
      return responder ? responder(url, init) : new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  return { client, calls };
}

test("exposes channel catalogue and agent channel collection routes", async () => {
  const { client, calls } = channelClient();
  await client.getChannelCatalogue({ projectId: "p1", environmentId: "e1" });
  await client.listAgentChannels("agent 1", { workspaceTenantId: "ws-1" });

  assert.deepEqual(calls[0], {
    method: "GET",
    path: "/v1/channels/catalogue",
    headers: {
      authorization: "Bearer key",
      "x-project-id": "p1",
      "x-environment-id": "e1",
    },
    body: undefined,
  });
  assert.deepEqual(calls[1], {
    method: "GET",
    path: "/v1/agents/agent%201/channels",
    headers: {
      authorization: "Bearer key",
      "x-workspace-tenant-id": "ws-1",
    },
    body: undefined,
  });
});

test("creates, reads, updates and deletes channels with scope and optimistic revision", async () => {
  const { client, calls } = channelClient();
  const createInput = {
    kind: "website",
    name: "Support widget",
    appearance: {
      accent: "#3730a3",
      title: "Support",
      quickReplies: ["Track my order"],
    },
    allowedOrigins: ["https://example.com"],
  };
  await client.createAgentChannel("agent-1", createInput, {
    projectId: "p1",
    environmentId: "e1",
    idempotencyKey: "create-1",
  });
  await client.getChannel("channel 1", { projectId: "p1" });
  await client.updateChannel(
    "channel-1",
    {
      name: "Renamed widget",
      status: "paused",
      appearance: { title: "Renamed" },
      allowedOrigins: ["https://example.com", "http://localhost:3000"],
      revision: 4,
    },
    {
      ifMatch: 4,
      projectId: "p1",
      environmentId: "e1",
      headers: { "x-trace": "trace-1" },
    },
  );
  await client.deleteChannel("channel-1", { projectId: "p1" });
  await client.rotateChannelWebhookSecret(
    "channel-1",
    { revision: 5 },
    { ifMatch: 5, projectId: "p1" },
  );

  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].path, "/v1/agents/agent-1/channels");
  assert.deepEqual(calls[0].body, createInput);
  assert.equal(calls[0].headers["idempotency-key"], "create-1");
  assert.equal(calls[0].headers["x-project-id"], "p1");
  assert.equal(calls[0].headers["x-environment-id"], "e1");

  assert.equal(calls[1].method, "GET");
  assert.equal(calls[1].path, "/v1/channels/channel%201");
  assert.equal(calls[1].headers["x-project-id"], "p1");

  assert.equal(calls[2].method, "PATCH");
  assert.equal(calls[2].path, "/v1/channels/channel-1");
  assert.equal(calls[2].headers["if-match"], "4");
  assert.equal(calls[2].headers["x-project-id"], "p1");
  assert.equal(calls[2].headers["x-environment-id"], "e1");
  assert.equal(calls[2].headers["x-trace"], "trace-1");
  assert.equal(calls[2].body.revision, 4);
  assert.equal(calls[2].body.status, "paused");

  assert.equal(calls[3].method, "DELETE");
  assert.equal(calls[3].path, "/v1/channels/channel-1");
  assert.equal(calls[3].headers["x-project-id"], "p1");

  assert.equal(calls[4].method, "POST");
  assert.equal(calls[4].path, "/v1/channels/channel-1/rotate-webhook-secret");
  assert.equal(calls[4].headers["if-match"], "5");
  assert.deepEqual(calls[4].body, { revision: 5 });
});

test("surfaces structured channel validation errors", async () => {
  const { client } = channelClient(
    () =>
      new Response(
        JSON.stringify({
          error: {
            code: "INVALID_CHANNEL_APPEARANCE",
            message: "Channel appearance is invalid.",
            requestId: "req-channel-1",
            fieldPath: "appearance.accent",
            retryable: false,
            details: { fieldErrors: [{ fieldPath: "appearance.accent", message: "Invalid colour" }] },
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      ),
  );

  await assert.rejects(
    () => client.updateChannel("channel-1", { appearance: { accent: "blue" } }, { ifMatch: 2 }),
    (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, "INVALID_CHANNEL_APPEARANCE");
      assert.equal(error.requestId, "req-channel-1");
      assert.equal(error.fieldPath, "appearance.accent");
      assert.equal(error.retryable, false);
      assert.deepEqual(error.fieldErrors, [
        { fieldPath: "appearance.accent", message: "Invalid colour" },
      ]);
      assert.deepEqual(error.details, {
        fieldErrors: [{ fieldPath: "appearance.accent", message: "Invalid colour" }],
      });
      return true;
    },
  );
});
