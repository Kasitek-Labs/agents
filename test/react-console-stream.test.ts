import { describe, expect, it } from "vitest";
import { createSseParser, openConsoleStream, type ConsoleStreamEvent } from "../apps/console/src/app/stream.js";

function readableFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe("React console shared stream abstraction", () => {
  it("parses chunked SSE frames and ignores duplicate event IDs", () => {
    const events: ConsoleStreamEvent[] = [];
    const parser = createSseParser((event) => events.push(event));
    parser.push(": keepalive\n\nid: 1\nevent: run.started\ndata: {\"type\":\"run.started\"}\n\nid: 2\ndata: {\"type\":");
    parser.push("\"run.delta\",\"text\":\"hello\"}\n\nid: 1\nevent: run.started\ndata: {\"type\":\"run.started\"}\n\n");
    parser.flush();
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ id: "1", event: "run.started", parsed: { type: "run.started" } });
    expect(events[1]).toMatchObject({ id: "2", parsed: { type: "run.delta", text: "hello" } });
  });

  it("resumes with Last-Event-ID, dedupes replayed events and stops on 401 revocation", async () => {
    const controller = new AbortController();
    const calls: Array<{ url: string; lastEventId: string | null }> = [];
    let requestCount = 0;
    const states: string[] = [];
    let unauthorized = 0;
    const events: ConsoleStreamEvent[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestCount += 1;
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), lastEventId: headers.get("last-event-id") });
      if (requestCount === 1) {
        return new Response(
          readableFromChunks([
            'id: evt-1\nevent: run.started\ndata: {"type":"run.started"}\n\n',
            'id: evt-2\nevent: run.delta\ndata: {"type":"run.delta"}\n\n',
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      if (requestCount === 2) {
        // Reconnect replays evt-2 then delivers evt-3; evt-2 must be deduped by the parser.
        return new Response(
          readableFromChunks([
            'id: evt-2\nevent: run.delta\ndata: {"type":"run.delta"}\n\n',
            'id: evt-3\nevent: run.completed\ndata: {"type":"run.completed"}\n\n',
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(JSON.stringify({ error: { code: "UNAUTHORIZED" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const handle = openConsoleStream({
      url: "/ui/api/v1/run-timelines/run_test/stream",
      signal: controller.signal,
      fetchImpl,
      baseDelayMs: 1,
      maxRetries: 3,
      onEvent: (event) => events.push(event),
      onStateChange: (state) => states.push(state),
      onUnauthorized: () => {
        unauthorized += 1;
      },
    });

    const deadline = Date.now() + 5_000;
    while (unauthorized === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    handle.close();

    expect(unauthorized).toBe(1);
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(calls[0]?.lastEventId).toBeNull();
    expect(calls[1]?.lastEventId).toBe("evt-2");
    expect(calls[2]?.lastEventId).toBe("evt-3");
    expect(events.map((event) => event.id)).toEqual(["evt-1", "evt-2", "evt-3"]);
    expect(states).toContain("open");
    expect(states).toContain("reconnecting");
    expect(states[states.length - 1]).toBe("closed");
  });

  it("stops cleanly when canceled by the caller", async () => {
    const controller = new AbortController();
    let fetched = 0;
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      fetched += 1;
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    }) as typeof fetch;
    const handle = openConsoleStream({
      url: "/ui/api/v1/run-timelines/run_cancel/stream",
      signal: controller.signal,
      fetchImpl,
      baseDelayMs: 1,
      onEvent: () => undefined,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    handle.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetched).toBe(1);
  });
});
