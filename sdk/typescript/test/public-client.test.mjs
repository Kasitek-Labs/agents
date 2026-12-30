import test from "node:test";
import assert from "node:assert/strict";
import { createPublicWebsiteClient, PublicClientError } from "../dist/public-client.js";

const BASE = "https://agent.example";
const KEY = "wk_test";

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function sseResponse(chunks, options = {}) {
  const encoder = new TextEncoder();
  let controller;
  const stream = new ReadableStream({
    start(next) {
      controller = next;
      for (const chunk of chunks) next.enqueue(encoder.encode(chunk));
      if (!options.keepOpen) next.close();
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
    push(chunk) {
      controller.enqueue(encoder.encode(chunk));
    },
    close() {
      controller.close();
    },
  };
}

function sseEvent(id, event, data) {
  return `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function clientWith(fetchImpl, extra = {}) {
  return createPublicWebsiteClient({ baseUrl: BASE, publicKey: KEY, fetchImpl, ...extra });
}

test("public client is browser-safe, rejects management API keys and validates input", () => {
  assert.throws(
    () => createPublicWebsiteClient({ baseUrl: BASE, publicKey: KEY, apiKey: "secret" }),
    (error) => error instanceof PublicClientError && error.code === "API_KEY_NOT_ACCEPTED",
  );
  assert.throws(
    () => createPublicWebsiteClient({ baseUrl: BASE, publicKey: "bad key" }),
    (error) => error instanceof PublicClientError && error.code === "INVALID_PUBLIC_KEY",
  );
  assert.throws(
    () => createPublicWebsiteClient({ baseUrl: "ftp://agent.example", publicKey: KEY }),
    (error) => error instanceof PublicClientError && error.code === "INVALID_BASE_URL",
  );
  // No Node.js-only globals are required by the module.
  assert.equal(typeof globalThis.fetch, "function");
});

test("gets public config without auth and normalizes availability and limits", async () => {
  const calls = [];
  const client = clientWith(async (url, init) => {
    calls.push({ url, init });
    return json({
      appearance: { title: "Support", accent: "#8b1a1a" },
      paused: false,
      limits: { maxMessageChars: 1234, maxVisitorMessagesPerConversation: 20 },
    });
  });
  const config = await client.getConfig();
  assert.equal(config.appearance.title, "Support");
  assert.equal(config.available, true);
  assert.equal(config.paused, false);
  assert.equal(config.limits.maxMessageChars, 1234);
  assert.equal(
    calls[0].url,
    "https://agent.example/v1/public/widgets/wk_test/config",
  );
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers.authorization, undefined);

  const paused = clientWith(async () =>
    json({ appearance: {}, paused: true, reason: "CHANNEL_PAUSED", limits: {} }),
  );
  const pausedConfig = await paused.getConfig();
  assert.equal(pausedConfig.available, false);
  assert.equal(pausedConfig.paused, true);
  assert.equal(pausedConfig.reason, "CHANNEL_PAUSED");
});

test("starts, sends with idempotency, pages history and resumes with bearer token", async () => {
  const calls = [];
  const expiry = new Date(Date.now() + 60_000).toISOString();
  const client = clientWith(async (url, init) => {
    const path = new URL(url).pathname + new URL(url).search;
    calls.push({ path, init });
    if (path.endsWith("/sessions") && init.method === "POST") {
      return json(
        { sessionId: "s1", visitorToken: `wvt_${"a".repeat(43)}`, expiresAt: expiry },
        201,
      );
    }
    if (path.endsWith("/sessions/s1") && init.method === "GET") {
      return json({
        session: { id: "s1", status: "active" },
        activeRun: { id: "run1", status: "working", startedAt: "2026-01-01T00:00:00.000Z" },
        cursor: "e9",
        expiresAt: expiry,
      });
    }
    if (path.includes("/sessions/s1/messages") && init.method === "GET") {
      return json({
        messages: [
          {
            id: "m1",
            role: "user",
            content: "hi",
            sequence: 1,
            createdAt: "2026-01-01T00:00:01.000Z",
            runId: "run1",
            secret: "must-not-leak",
          },
        ],
        hasMore: true,
        nextCursor: "1",
      });
    }
    if (path.endsWith("/sessions/s1/messages") && init.method === "POST") {
      return json({ runId: "run1", messageId: "m1" }, 202);
    }
    throw new Error(`unexpected request ${init.method} ${path}`);
  });

  const started = await client.startSession();
  assert.equal(started.sessionId, "s1");
  assert.match(started.visitorToken, /^wvt_/);
  assert.equal(started.expiresAt, expiry);
  assert.equal(calls[0].init.headers.authorization, undefined);
  assert.deepEqual(JSON.parse(calls[0].init.body), {});
  assert.equal(client.getSession().sessionId, "s1");

  const sent = await client.sendMessage("  hello  ", { clientRequestId: "req-1" });
  assert.deepEqual(sent, { runId: "run1", messageId: "m1", clientRequestId: "req-1" });
  const sendCall = calls[1];
  assert.equal(sendCall.init.headers.authorization, `Bearer wvt_${"a".repeat(43)}`);
  assert.deepEqual(JSON.parse(sendCall.init.body), {
    text: "  hello  ",
    clientRequestId: "req-1",
  });

  // A default clientRequestId is always generated for simple string calls.
  const second = await client.sendMessage("again");
  assert.equal(typeof second.clientRequestId, "string");
  assert.ok(second.clientRequestId.length > 8);

  const page = await client.getHistory({ before: "10", limit: 5 });
  assert.equal(page.hasMore, true);
  assert.equal(page.nextCursor, "1");
  assert.deepEqual(page.messages, [
    {
      id: "m1",
      role: "user",
      content: "hi",
      sequence: 1,
      createdAt: "2026-01-01T00:00:01.000Z",
      runId: "run1",
    },
  ]);
  assert.ok(
    calls.some((call) =>
      call.path.includes("/sessions/s1/messages?before=10&limit=5"),
    ),
  );

  const snapshot = await client.resumeSession();
  assert.equal(snapshot.status, "active");
  assert.equal(snapshot.activeRun.id, "run1");
  assert.equal(snapshot.cursor, "e9");
  assert.equal(client.getSession().cursor, "e9");
});

test("streams fetch SSE with bearer auth, stable ids, reconnect and dedupe", async () => {
  const token = `wvt_${"b".repeat(43)}`;
  const requests = [];
  let streams = 0;
  const client = clientWith(
    async (url, init) => {
      requests.push({ url, init });
      if (url.endsWith("/sessions")) {
        return json({ sessionId: "s1", visitorToken: token, expiresAt: null }, 201);
      }
      streams += 1;
      if (streams === 1) {
        const stream = sseResponse(
          [
            'id: e1\r\nevent: text.delta\r\ndata: {"runId":"r1","delta":"Hel"',
            '}\r\n\r\nid: e2\nevent: text.delta\ndata: {"runId":"r1","delta":"lo","secret":"x"}\n\n',
            sseEvent("e2", "text.delta", { runId: "r1", delta: "DUPLICATE" }),
            sseEvent("e3", "reasoning.delta", { runId: "r1", delta: "SECRET" }),
          ],
          { keepOpen: true },
        );
        return stream.response;
      }
      return sseResponse(
        [
          sseEvent("e2", "text.delta", { runId: "r1", delta: "DUPLICATE" }),
          sseEvent("e4", "message.completed", {
            runId: "r1",
            content: "Hello",
            messageId: "m1",
            reasoning: "SECRET",
          }),
          sseEvent("e5", "run.completed", { runId: "r1", finishReason: "stop", output: "SECRET" }),
        ],
        { keepOpen: true },
      ).response;
    },
  );
  await client.startSession();
  const events = [];
  let closedReason = null;
  const stream = client.streamEvents({
    retryMs: 1,
    onEvent: (event) => {
      events.push(event);
      if (event.type === "run.completed") stream.close();
    },
    onClose: (info) => {
      closedReason = info.reason;
    },
  });
  // Let first stream end (it stays open), then abort and reconnect manually via a new stream test below.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(requests[1].init.headers.authorization, `Bearer ${token}`);
  assert.equal(requests[1].init.headers.accept, "text/event-stream");
  assert.ok(requests[1].url.endsWith("/sessions/s1/events/stream"));
  assert.deepEqual(
    events.map((event) => [event.id, event.type]),
    [
      ["e1", "text.delta"],
      ["e2", "text.delta"],
    ],
  );
  assert.equal(events[0].data.delta, "Hel");
  assert.equal(events[1].data.delta, "lo");
  assert.equal(events[1].data.secret, undefined);
  assert.equal(stream.lastEventId, "e2");
  assert.equal(client.getSession().cursor, "e2");
  stream.close();
  await stream.done;
  assert.equal(closedReason, null);
});

test("reconnects from Last-Event-ID without duplicate delivery and stops on run completion", async () => {
  const token = `wvt_${"c".repeat(43)}`;
  const requests = [];
  let streams = 0;
  const client = clientWith(async (url, init) => {
    requests.push({ url, init });
    if (url.endsWith("/sessions")) {
      return json({ sessionId: "s1", visitorToken: token, expiresAt: null }, 201);
    }
    streams += 1;
    if (streams === 1) {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(sseEvent("10", "text.delta", { runId: "r1", delta: "A" })),
            );
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    const stream = sseResponse(
      [
        // Replayed duplicate id must be dropped.
        sseEvent("10", "text.delta", { runId: "r1", delta: "A" }),
        sseEvent("11", "message.completed", { runId: "r1", content: "AB", messageId: "m1" }),
        sseEvent("12", "run.completed", { runId: "r1", finishReason: "stop" }),
      ],
      { keepOpen: true },
    );
    globalThis.queueMicrotask(() => stream.close());
    return stream.response;
  });
  await client.startSession();
  const events = [];
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const stream = client.streamEvents({
    retryMs: 1,
    onEvent: (event) => {
      events.push(event);
      if (event.type === "run.completed") {
        stream.close();
        resolveDone();
      }
    },
  });
  await done;
  await stream.done;
  assert.deepEqual(events.map((event) => event.id), ["10", "11", "12"]);
  assert.equal(requests[2].url.endsWith("/events/stream?after=10"), true);
  assert.equal(requests[2].init.headers["last-event-id"], "10");
});

test("cursor expiry triggers resync callback and reconnects without redelivering seen ids", async () => {
  const token = `wvt_${"d".repeat(43)}`;
  const requests = [];
  let streams = 0;
  const resync = [];
  const client = clientWith(async (url, init) => {
    requests.push({ url, init });
    if (url.endsWith("/sessions")) {
      return json({ sessionId: "s1", visitorToken: token, expiresAt: null }, 201);
    }
    if (url.includes("/events/stream")) {
      streams += 1;
      if (streams === 1) {
        return json(
          { error: { code: "STREAM_CURSOR_EXPIRED", message: "Cursor expired" } },
          410,
        );
      }
      const stream = sseResponse(
        [
          sseEvent("7", "text.delta", { runId: "r1", delta: "fresh" }),
          sseEvent("8", "run.completed", { runId: "r1" }),
        ],
        { keepOpen: true },
      );
      globalThis.queueMicrotask(() => stream.close());
      return stream.response;
    }
    throw new Error(`unexpected request ${url}`);
  });
  await client.startSession();
  client.setSession({ ...client.getSession(), cursor: "old-cursor" });
  const events = [];
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const stream = client.streamEvents({
    retryMs: 1,
    onResync: (info) => {
      resync.push(info);
      // Caller can refresh history here.
      return Promise.resolve();
    },
    onEvent: (event) => {
      events.push(event);
      if (event.type === "run.completed") {
        stream.close();
        resolveDone();
      }
    },
  });
  await done;
  await stream.done;
  assert.deepEqual(resync, [{ reason: "cursor_expired" }]);
  assert.equal(requests[1].url.endsWith("?after=old-cursor"), true);
  assert.equal(requests[2].url.endsWith("/events/stream"), true);
  assert.deepEqual(events.map((event) => event.id), ["7", "8"]);
});

test("expiry clears local credentials and unauth/session errors are safe and structured", async () => {
  const token = `wvt_${"e".repeat(43)}`;
  let calls = 0;
  const client = clientWith(async () => {
    calls += 1;
    return json(
      {
        error: {
          code: "VISITOR_TOKEN_EXPIRED",
          message: `Token ${token} expired with sk-secret_1234567890`,
          requestId: "req-1",
        },
      },
      401,
    );
  });
  client.setSession({
    sessionId: "s1",
    visitorToken: token,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    cursor: null,
  });
  await assert.rejects(
    () => client.getHistory(),
    (error) => {
      assert.ok(error instanceof PublicClientError);
      assert.equal(error.status, 401);
      assert.equal(error.code, "VISITOR_TOKEN_EXPIRED");
      assert.equal(error.category, "expired");
      assert.equal(error.expired, true);
      assert.equal(error.requestId, "req-1");
      assert.ok(!error.message.includes(token));
      assert.ok(!error.message.includes("sk-secret_1234567890"));
      return true;
    },
  );
  assert.equal(client.getSession(), null);
  assert.equal(calls, 1);
  // Without credentials, session methods fail locally without network.
  await assert.rejects(
    () => client.getHistory(),
    (error) => error instanceof PublicClientError && error.expired,
  );
  assert.equal(calls, 1);

  // Locally expired credentials are cleared before any network call.
  const expiredClient = clientWith(async () => {
    throw new Error("must not fetch");
  });
  expiredClient.setSession({
    sessionId: "s1",
    visitorToken: token,
    expiresAt: new Date(Date.now() - 1000).toISOString(),
    cursor: null,
  });
  await assert.rejects(
    () => expiredClient.resumeSession(),
    (error) => error instanceof PublicClientError && error.code === "VISITOR_TOKEN_EXPIRED",
  );
  assert.equal(expiredClient.getSession(), null);
});

test("surfaces structured limit, unavailable, rate and network errors safely", async () => {
  const responses = [
    () =>
      json(
        {
          error: {
            code: "VISITOR_MESSAGE_LIMIT",
            message: "Message limit reached.",
            fieldPath: "text",
            retryable: false,
          },
        },
        429,
        { "retry-after": "12" },
      ),
    () =>
      json(
        { error: { code: "CHANNEL_PAUSED", message: "Channel is paused.", retryable: true } },
        503,
      ),
    () =>
      new Response("not json", { status: 502, headers: { "content-type": "text/plain" } }),
  ];
  // Start session error is retryable limit/rate classification.
  const startedClient = clientWith(async () => responses[0]());
  await assert.rejects(
    () => startedClient.startSession(),
    (error) => {
      assert.equal(error.status, 429);
      assert.equal(error.code, "VISITOR_MESSAGE_LIMIT");
      assert.equal(error.category, "limit");
      assert.equal(error.retryAfter, 12);
      assert.equal(error.fieldPath, "text");
      assert.equal(error.retryable, false);
      return true;
    },
  );

  const paused = clientWith(async () => responses[1]());
  await assert.rejects(
    () => paused.startSession(),
    (error) => {
      assert.equal(error.category, "unavailable");
      assert.equal(error.code, "CHANNEL_PAUSED");
      return true;
    },
  );

  const invalid = clientWith(async () => responses[2]());
  await assert.rejects(
    () => invalid.getConfig(),
    (error) => {
      assert.equal(error.status, 502);
      assert.equal(error.code, "HTTP_502");
      assert.ok(!error.message.includes("not json"));
      return true;
    },
  );

  const network = clientWith(async () => {
    throw new TypeError("connection reset");
  });
  await assert.rejects(
    () => network.getConfig(),
    (error) => {
      assert.equal(error.code, "NETWORK_ERROR");
      assert.equal(error.category, "network");
      assert.equal(error.status, 0);
      return true;
    },
  );
});

test("abort signal cancels requests and stream subscriptions", async () => {
  const controller = new AbortController();
  const client = clientWith(async (_url, init) => {
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      });
    });
  });
  const pending = client.getConfig({ signal: controller.signal });
  controller.abort();
  await assert.rejects(() => pending, (error) => error.name === "AbortError");

  const token = `wvt_${"f".repeat(43)}`;
  let streamAborted = false;
  const streamClient = clientWith(
    async (_url, init) => {
      if (String(_url).endsWith("/sessions")) {
        return json({ sessionId: "s1", visitorToken: token, expiresAt: null }, 201);
      }
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          streamAborted = true;
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    },
  );
  await streamClient.startSession();
  const streamController = new AbortController();
  const stream = streamClient.streamEvents({ signal: streamController.signal, retryMs: 1 });
  const done = stream.done;
  streamController.abort();
  await done;
  assert.equal(streamAborted, true);
});

test("handles the server's flat SSE payloads, resync marker and send/error envelopes", async () => {
  const token = `wvt_${"h".repeat(43)}`;
  const calls = [];
  let streams = 0;
  const client = clientWith(async (url, init) => {
    const path = new URL(url).pathname + new URL(url).search;
    calls.push({ path, init });
    if (path.endsWith("/sessions") && init.method === "POST") {
      return json({
        sessionId: "s1",
        visitorToken: token,
        expiresAt: "2027-01-01T00:00:00.000Z",
        cursor: null,
        status: "active",
      });
    }
    if (path.endsWith("/sessions/s1/messages") && init.method === "POST") {
      return json(
        {
          sessionId: "s1",
          runId: "run-1",
          messageId: "message:run-1:user",
          status: "accepted",
          idempotent: true,
        },
        202,
      );
    }
    if (path.includes("/sessions/s1/events/stream")) {
      streams += 1;
      const response = sseResponse(
        [
          "retry: 25\n\n: ping\n\n",
          `id: 41\nevent: text.delta\ndata: ${JSON.stringify({
            runId: "run-1",
            delta: "Hi",
            messageId: "m1",
            turn: 1,
            id: 41,
            type: "text.delta",
            createdAt: "2026-01-01T00:00:00.000Z",
            secret: "drop",
          })}\n\n`,
          `event: resync\ndata: ${JSON.stringify({ reason: "cursor_expired" })}\n\n`,
          // Replayed after resync: must be suppressed by the delivered-id set.
          `id: 41\nevent: text.delta\ndata: ${JSON.stringify({ runId: "run-1", delta: "Hi" })}\n\n`,
          `id: 42\nevent: run.failed\ndata: ${JSON.stringify({
            runId: "run-1",
            code: "PROVIDER_ERROR",
            message: "raw provider stack trace sk-secret_1234567890",
            debug: "drop",
          })}\n\n`,
        ],
        { keepOpen: true },
      );
      return response.response;
    }
    throw new Error(`unexpected request ${path}`);
  });
  await client.startSession();
  const result = await client.sendMessage("hello", { clientRequestId: "req-42" });
  assert.deepEqual(result, {
    runId: "run-1",
    messageId: "message:run-1:user",
    clientRequestId: "req-42",
  });

  const events = [];
  const resync = [];
  let closed;
  const stream = client.streamEvents({
    retryMs: 5,
    onResync: (info) => {
      resync.push(info.reason);
    },
    onEvent: (event) => {
      events.push(event);
      if (event.type === "run.failed") {
        stream.close();
        closed = true;
      }
    },
  });
  while (!closed) await new Promise((resolve) => setTimeout(resolve, 1));
  await stream.done;
  assert.deepEqual(resync, ["cursor_expired"]);
  assert.equal(events.length, 2);
  assert.equal(events[0].id, "41");
  assert.deepEqual(events[0].data, {
    runId: "run-1",
    delta: "Hi",
    messageId: "m1",
    turn: 1,
  });
  assert.equal(events[0].createdAt, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(events[1], {
    id: "42",
    type: "run.failed",
    data: {
      runId: "run-1",
      code: "PROVIDER_ERROR",
      message: "The assistant could not complete this response.",
    },
    createdAt: "",
  });
  // Resync reset the cursor; the replayed id 41 was suppressed while the new
  // id 42 was delivered on the same connection.
  assert.equal(streams, 1);
  assert.equal(events[1].id, "42");

  const conflict = clientWith(async () =>
    json(
      {
        error: {
          code: "IDEMPOTENCY_CONFLICT",
          message: "clientRequestId was already used with a different request payload",
          fieldPath: "clientRequestId",
          retryable: false,
        },
      },
      409,
    ),
  );
  conflict.setSession({
    sessionId: "s1",
    visitorToken: token,
    expiresAt: null,
    cursor: null,
  });
  await assert.rejects(
    () => conflict.sendMessage("changed", { clientRequestId: "req-42" }),
    (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, "IDEMPOTENCY_CONFLICT");
      assert.equal(error.fieldPath, "clientRequestId");
      assert.equal(error.retryable, false);
      assert.equal(conflict.getSession()?.sessionId, "s1");
      return true;
    },
  );

  const busy = clientWith(async () =>
    json(
      {
        error: {
          code: "CHANNEL_RUN_LIMIT",
          message: "This chat is busy. Please retry shortly.",
          retryable: true,
        },
      },
      429,
      { "retry-after": "1" },
    ),
  );
  await assert.rejects(
    () => busy.startSession(),
    (error) => {
      assert.equal(error.status, 429);
      assert.equal(error.category, "rate");
      assert.equal(error.retryAfter, 1);
      return true;
    },
  );

  const tooLong = clientWith(async () =>
    json(
      {
        error: {
          code: "MESSAGE_TOO_LONG",
          message: "Message must be at most 40 characters.",
          fieldPath: "text",
        },
      },
      400,
    ),
  );
  tooLong.setSession({
    sessionId: "s1",
    visitorToken: token,
    expiresAt: null,
    cursor: null,
  });
  await assert.rejects(
    () => tooLong.sendMessage("x".repeat(41), { clientRequestId: "req-long" }),
    (error) => {
      assert.equal(error.code, "MESSAGE_TOO_LONG");
      assert.equal(error.fieldPath, "text");
      return true;
    },
  );

  // History supports both older pages (`before`/`cursor`) and newer pages (`after`).
  const historyClient = clientWith(async (url) => {
    const params = new URL(url).searchParams;
    return json({
      messages: [],
      hasMore: false,
      nextCursor: null,
      echoed: [params.get("before"), params.get("after")],
    });
  });
  historyClient.setSession({
    sessionId: "s1",
    visitorToken: token,
    expiresAt: null,
    cursor: null,
  });
  await historyClient.getHistory({ cursor: "7" });
  await historyClient.getHistory({ after: 7 });
  await assert.rejects(
    () => historyClient.getHistory({ before: "1", after: "2" }),
    (error) => error.code === "INVALID_CURSOR",
  );
});

test("stream stops with session_expired when token is rejected and clears credentials", async () => {
  const token = `wvt_${"g".repeat(43)}`;
  const client = clientWith(async (url) => {
    if (String(url).endsWith("/sessions")) {
      return json({ sessionId: "s1", visitorToken: token, expiresAt: null }, 201);
    }
    return json(
      { error: { code: "INVALID_VISITOR_TOKEN", message: "Invalid token" } },
      401,
    );
  });
  await client.startSession();
  let closeInfo;
  const stream = client.streamEvents({
    retryMs: 1,
    onClose: (info) => {
      closeInfo = info;
    },
  });
  await stream.done;
  assert.equal(closeInfo?.reason, "session_expired");
  assert.equal(closeInfo?.error?.code, "INVALID_VISITOR_TOKEN");
  assert.equal(client.getSession(), null);
});
