import vm from "node:vm";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import {
  WEBSITE_WIDGET_CACHE_CONTROL,
  WEBSITE_WIDGET_CONTENT_TYPE,
  safeWidgetJson,
  websiteWidgetAsset,
  websiteWidgetPreviewScript,
  websiteWidgetScript,
} from "../packages/core/src/channels/website/widget.js";

type JsonRecord = Record<string, any>;

interface FakeTimer {
  fn: () => unknown;
  ms: number;
  interval: boolean;
}

interface MountOptions {
  script: string;
  key?: string;
  origin?: string;
  fetch?: typeof fetch;
  storage?: Map<string, string>;
  storageThrows?: boolean;
  currentScript?: boolean;
}

function storageKey(key = "wk_test", origin = "http://localhost") {
  return `agents-website-widget:v1:${origin}/v1/public/widgets/${key}`;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function errorResponse(status: number, code: string, message: string, extra: JsonRecord = {}) {
  return jsonResponse({ error: { code, message, ...extra } }, status);
}

function sseResponse(chunks: string[], options: { keepOpen?: boolean } = {}) {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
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
    push(chunk: string) {
      controller.enqueue(encoder.encode(chunk));
    },
    close() {
      controller.close();
    },
  };
}

function sseEvent(id: string, event: string, data: unknown) {
  return `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function settle(rounds = 8) {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function mountWidget(options: MountOptions) {
  const key = options.key ?? "wk_test";
  const origin = options.origin ?? "http://localhost";
  const { window } = parseHTML("<html><body><h1>Host page</h1></body></html>");
  const document = window.document;
  if (options.currentScript !== false) {
    Object.defineProperty(document, "currentScript", {
      configurable: true,
      value: { src: `${origin}/v1/public/widgets/${key}/widget.js` },
    });
  }
  const storage = options.storage ?? new Map<string, string>();
  const localStorage = options.storageThrows
    ? {
        getItem() {
          throw new Error("storage blocked");
        },
        setItem() {
          throw new Error("storage blocked");
        },
        removeItem() {
          throw new Error("storage blocked");
        },
      }
    : {
        getItem: (name: string) => (storage.has(name) ? storage.get(name)! : null),
        setItem: (name: string, value: string) => storage.set(name, String(value)),
        removeItem: (name: string) => storage.delete(name),
      };
  const timers = new Map<number, FakeTimer>();
  let timerId = 0;
  const setTimeoutFake = (fn: () => unknown, ms = 0) => {
    const id = ++timerId;
    timers.set(id, { fn, ms, interval: false });
    return id;
  };
  const clearTimeoutFake = (id: number) => timers.delete(id);
  const setIntervalFake = (fn: () => unknown, ms = 0) => {
    const id = ++timerId;
    timers.set(id, { fn, ms, interval: true });
    return id;
  };
  const clearIntervalFake = (id: number) => timers.delete(id);
  const fetchImpl = options.fetch ?? (async () => jsonResponse({}));
  (window as any).fetch = fetchImpl;
  (window as any).parent = window;
  const context: any = {
    window,
    document,
    localStorage,
    fetch: fetchImpl,
    Response,
    ReadableStream,
    TextEncoder,
    TextDecoder,
    AbortController,
    URL,
    crypto: globalThis.crypto,
    console,
    location: { href: `${origin}/page` },
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    setInterval: setIntervalFake,
    clearInterval: clearIntervalFake,
  };
  vm.createContext(context);
  vm.runInContext(options.script, context, { filename: `${origin}/widget.js` });
  const host = document.querySelector("[data-agents-widget]") as any;
  const shadow = host.shadowRoot as any;
  return {
    window,
    document,
    host,
    shadow,
    storage,
    timers,
    context,
    launcher: shadow.querySelector(".launcher") as any,
    panel: shadow.querySelector("section") as any,
    input: shadow.querySelector("input") as any,
    form: shadow.querySelector("form") as any,
    status: () => shadow.querySelector(".status:not(.send-error)")?.textContent ?? "",
    sendError: () => shadow.querySelector(".send-error")?.textContent ?? "",
    log: () => shadow.querySelector("main") as any,
    suggestions: () => shadow.querySelector(".suggestions") as any,
    responding: () => shadow.querySelector(".responding") as any,
    startNewButton: () => shadow.querySelector(".session-action") as any,
    retryButton: () => shadow.querySelector(".retry") as any,
    newChatButton: () => shadow.querySelector('header button[aria-label="New chat"]') as any,
    runTimeouts: async () => {
      const entries = [...timers.entries()].filter(([, timer]) => !timer.interval);
      for (const [id, timer] of entries) {
        if (!timers.has(id)) continue;
        timers.delete(id);
        await timer.fn();
      }
      await settle();
    },
  };
}

describe("website widget asset and serialization", () => {
  it("builds a cacheable, safely serialized script asset without legacy code", () => {
    const asset = websiteWidgetAsset("wk_site", { accent: "#8b1a1a", title: "Support" });
    expect(asset.contentType).toBe(WEBSITE_WIDGET_CONTENT_TYPE);
    expect(asset.cacheControl).toBe(WEBSITE_WIDGET_CACHE_CONTROL);
    expect(asset.cacheControl).toBe("public, max-age=60, stale-while-revalidate=300");
    expect(asset.etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
    expect(websiteWidgetAsset("wk_site", { accent: "#8b1a1a", title: "Support" }).etag).toBe(asset.etag);
    expect(websiteWidgetAsset("wk_site", { accent: "#000000" }).etag).not.toBe(asset.etag);
    expect(() => new Function(asset.body)).not.toThrow();
    expect(asset.body).not.toContain("innerHTML");
    expect(asset.body).not.toContain("EventSource");
    expect(asset.body).not.toContain("/api/website/");
    expect(asset.body).not.toMatch(/booking|intake|followup|follow-up|enquir/i);
    expect(() => websiteWidgetAsset("bad key", {})).toThrow(/Invalid website widget public key/);
  });

  it("escapes inline script terminators in embedded appearance and preview data", () => {
    const title = "</script><img src=x onerror=alert(1)>";
    const script = websiteWidgetScript("wk_site", { title });
    expect(script).not.toContain("</script>");
    expect(script).toContain("\\u003c/script\\u003e");
    expect(() => new Function(script)).not.toThrow();

    const preview = websiteWidgetPreviewScript(
      { title },
      { messages: [{ authorKind: "assistant", body: "</script><svg onload=alert(1)>" }] },
    );
    expect(preview).not.toContain("</script>");
    expect(preview).not.toContain("<svg onload");
    expect(() => new Function(preview)).not.toThrow();
    expect(safeWidgetJson({ value: "<>&\u2028\u2029" })).toBe(
      '{"value":"\\u003c\\u003e\\u0026\\u2028\\u2029"}',
    );
  });
});

describe("website widget preview mode", () => {
  it("renders markdown safely through the production shell without network or storage", async () => {
    let fetchCalls = 0;
    const fetch = async () => {
      fetchCalls += 1;
      throw new Error("preview must not call fetch");
    };
    const markdown = [
      "## Available tools",
      "",
      "Support hours:",
      "",
      "| Day | Open from | Close at |",
      "| :--- | :---: | ---: |",
      "| Sunday | 01:00 am | 02:00 am |",
      "| Notes | Left \\| right | `open|close` <img src=x onerror=alert(1)> |",
      "",
      "- **[knowledge_search]** — Search *approved* sources.",
      "",
      "1. First step",
      "2. Second **bold and *italic*** step",
      "   - Nested item",
      "",
      "[Safe link](https://example.com/path?q=1)",
      "[Bad link](javascript:alert(1))",
      "[Data link](data:text/html,hello)",
      "",
      "\\*literal stars\\* and <img src=x onerror=alert(1)>",
      "",
      "The finding is supported [E" + "a".repeat(32) + "].",
      "",
      "```js",
      "<script>alert(1)</script>",
      "```",
    ].join("\n");
    const widget = mountWidget({
      script: websiteWidgetPreviewScript(
        {
          accent: "#8b1a1a",
          title: "Preview Assistant",
          subtitle: "Local only",
          theme: "dark",
          greeting: "Welcome to preview",
          launcherLabel: "Ask",
          showBranding: false,
          quickReplies: ["Pricing", "Book a demo"],
        },
        {
          messages: [
            { authorKind: "visitor", body: "**Keep visitor text literal** <img src=x onerror=alert(1)>" },
            { authorKind: "assistant", body: markdown, responseDurationMs: 2000 },
          ],
        },
      ),
      fetch: fetch as any,
      currentScript: false,
    });
    await settle();
    expect(widget.host.dataset.theme).toBe("dark");
    expect(widget.host.style.getPropertyValue("--accent")).toBe("#8b1a1a");
    expect(widget.panel.hidden).toBe(false);
    expect(widget.launcher.hidden).toBe(true);
    expect(widget.shadow.querySelector("header strong").textContent).toBe("Preview Assistant");
    expect(widget.shadow.querySelector(".subtitle").textContent).toBe("Local only");
    expect(widget.shadow.querySelector(".branding").hidden).toBe(true);
    expect(widget.storage.size).toBe(0);

    const reply = widget.shadow.querySelector(".message-body");
    expect(reply).toBeTruthy();
    expect(reply.querySelector("h2").textContent).toBe("Available tools");
    expect(reply.querySelector("strong").textContent).toContain("[knowledge_search]");
    expect(reply.querySelector("em").textContent).toBe("approved");
    expect(reply.querySelector("strong em").textContent).toBe("italic");
    expect(reply.querySelectorAll("ol > li")).toHaveLength(2);
    expect(reply.querySelector("ol ul > li").textContent).toBe("Nested item");
    expect(reply.querySelectorAll("table").length).toBe(1);
    expect([...reply.querySelectorAll("th")].map((node: any) => node.textContent)).toEqual([
      "Day",
      "Open from",
      "Close at",
    ]);
    expect(reply.querySelector("td code").textContent).toBe("open|close");
    expect(reply.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(reply.querySelectorAll("img,script,iframe").length).toBe(0);
    expect(reply.querySelector('[role="region"][aria-label="Table"]').getAttribute("tabindex")).toBe("0");
    expect(reply.querySelector("pre code").textContent).toContain("<script>alert(1)</script>");
    expect(reply.querySelectorAll("a").length).toBe(1);
    expect(reply.querySelector("a").getAttribute("href")).toBe("https://example.com/path?q=1");
    expect(reply.querySelector("a").getAttribute("rel")).toBe("noopener noreferrer");
    expect(reply.textContent).toContain("*literal stars*");
    expect(reply.textContent).toContain("The finding is supported.");
    expect(reply.textContent).not.toContain("[E");
    const visitor = widget.shadow.querySelector('.message[data-author="visitor"]');
    expect(visitor.textContent).toContain("**Keep visitor text literal**");
    expect(visitor.querySelectorAll("strong").length).toBe(1);

    const suggestions = [...widget.suggestions().children] as any[];
    expect(suggestions.map((button) => button.textContent)).toEqual(["Pricing", "Book a demo"]);
    suggestions[0].onclick();
    await settle();
    expect(widget.log().textContent).toContain("This is a preview response.");
    expect(fetchCalls).toBe(0);

    const event = new (widget.window as any).Event("message");
    Object.defineProperty(event, "data", {
      value: { type: "agents-widget:preview", appearance: { accent: "#123456", title: "Updated" } },
    });
    (widget.window as any).dispatchEvent(event);
    expect(widget.host.style.getPropertyValue("--accent")).toBe("#123456");
    expect(widget.shadow.querySelector("header strong").textContent).toBe("Updated");
    expect(widget.storage.size).toBe(0);
  });
});

describe("website widget public contract", () => {
  it("creates, streams, sends, persists isolated resume state, and resumes on reload", async () => {
    const storage = new Map<string, string>();
    const expiry = new Date(Date.now() + 15 * 60_000).toISOString();
    const requests: Array<{ url: string; method: string; headers: Record<string, string>; body?: any }> = [];
    let sessionCreates = 0;
    const history = new Map<string, JsonRecord[]>();
    let stream: ReturnType<typeof sseResponse> | null = null;
    let lastSendBody: JsonRecord | null = null;

    const fetch = async (url: string, init: RequestInit = {}) => {
      const headers = { ...(init.headers as Record<string, string>) };
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, method: init.method ?? "GET", headers, body });
      if (url.endsWith("/config")) {
        return jsonResponse({
          appearance: {
            title: "Support",
            accent: "#8b1a1a",
            greeting: "Welcome to support",
            quickReplies: ["Pricing"],
          },
          available: true,
          limits: { maxMessageChars: 1234 },
        });
      }
      if (url.endsWith("/sessions") && (init.method ?? "GET") === "POST") {
        sessionCreates += 1;
        const id = `s${sessionCreates}`;
        history.set(id, []);
        return jsonResponse(
          { sessionId: id, visitorToken: `wvt_token_${sessionCreates}`, expiresAt: expiry },
          201,
        );
      }
      if (url.endsWith("/sessions/s1") && (init.method ?? "GET") === "GET") {
        return jsonResponse({
          session: { id: "s1", status: "active" },
          activeRun: null,
          cursor: "e3",
          expiresAt: expiry,
        });
      }
      if (url.includes("/sessions/s1/messages") && (init.method ?? "GET") === "GET") {
        return jsonResponse({ messages: history.get("s1") ?? [], hasMore: false });
      }
      if (url.endsWith("/sessions/s1/messages") && init.method === "POST") {
        lastSendBody = body ?? null;
        history.get("s1")?.push({ id: "m1", authorKind: "visitor", body: body.text });
        return jsonResponse({ runId: "run1" }, 202);
      }
      if (url.includes("/sessions/s1/events/stream")) {
        stream = sseResponse([], { keepOpen: true });
        return stream.response;
      }
      throw new Error(`Unexpected request ${url}`);
    };

    const widget = mountWidget({ script: websiteWidgetScript("wk_test", { title: "Boot" }), fetch: fetch as any, storage });
    await settle();
    expect(widget.host.style.getPropertyValue("--accent")).toBe("#8b1a1a");
    expect(widget.shadow.querySelector("header strong").textContent).toBe("Support");
    widget.launcher.onclick();
    await settle();
    expect(requests.map((entry) => `${entry.method} ${new URL(entry.url).pathname}`)).toEqual([
      "GET /v1/public/widgets/wk_test/config",
      "GET /v1/public/widgets/wk_test/config",
      "POST /v1/public/widgets/wk_test/sessions",
      "GET /v1/public/widgets/wk_test/sessions/s1/messages",
      "GET /v1/public/widgets/wk_test/sessions/s1/events/stream",
    ]);
    expect(requests[0]!.headers.authorization).toBeUndefined();
    expect(requests[2]!.headers.authorization).toBeUndefined();
    expect(requests[3]!.headers.authorization).toBe("Bearer wvt_token_1");
    expect(requests[4]!.headers.authorization).toBe("Bearer wvt_token_1");
    expect(requests[4]!.headers.accept).toBe("text/event-stream");
    expect(widget.input.maxLength).toBe(1234);
    expect(widget.log().textContent).toContain("Welcome to support");
    expect([...widget.suggestions().children].map((node: any) => node.textContent)).toEqual(["Pricing"]);

    const stored = JSON.parse(storage.get(storageKey())!);
    expect(Object.keys(stored).sort()).toEqual([
      "cursor",
      "expiresAt",
      "pending",
      "sendFailure",
      "sessionId",
      "visitorToken",
    ]);
    expect(stored.sessionId).toBe("s1");
    expect(stored.visitorToken).toBe("wvt_token_1");
    expect(stored.expiresAt).toBe(expiry);

    widget.input.value = "  Pricing please  ";
    widget.form.onsubmit({ preventDefault() {} });
    await settle();
    expect(lastSendBody?.text).toBe("Pricing please");
    expect(typeof lastSendBody?.clientRequestId).toBe("string");
    expect(lastSendBody!.clientRequestId.length).toBeGreaterThan(8);
    const sendRequest = requests.find((entry) => entry.method === "POST" && entry.url.endsWith("/messages"));
    expect(sendRequest?.headers.authorization).toBe("Bearer wvt_token_1");
    expect(widget.log().textContent).toContain("Pricing please");
    expect(widget.responding().hidden).toBe(false);

    stream!.push('id: e1\r\nevent: text.delta\r\ndata: {"delta":"**Hi** "');
    stream!.push("\r\n\r\nid: e2\nevent: text.delta\ndata: {\"delta\":\"there\"}\n\n");
    await settle();
    expect(widget.log().textContent).toContain("Hi");
    history.get("s1")!.push({ id: "m2", authorKind: "assistant", body: "**Hi** there" });
    stream!.push(sseEvent("e3", "message.completed", { message: { id: "m2", authorKind: "assistant", body: "**Hi** there" } }));
    stream!.push(sseEvent("e4", "run.completed", { runId: "run1" }));
    stream!.close();
    await settle();
    const assistantMessages = widget.log().querySelectorAll('.message[data-author="assistant"]');
    expect(assistantMessages.length).toBe(1);
    expect(assistantMessages[0].querySelector(".message-body strong").textContent).toBe("Hi");
    expect(assistantMessages[0].textContent).not.toContain("Pricing please");
    expect(JSON.parse(storage.get(storageKey())!).cursor).toBe("e4");
    expect(JSON.parse(storage.get(storageKey())!).pending).toBeNull();

    const reloadRequests: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const reloadFetch = async (url: string, init: RequestInit = {}) => {
      const headers = { ...(init.headers as Record<string, string>) };
      reloadRequests.push({ url, method: init.method ?? "GET", headers });
      if (url.endsWith("/config")) return jsonResponse({ appearance: { title: "Support" }, available: true });
      if (url.endsWith("/sessions/s1") && (init.method ?? "GET") === "GET") {
        return jsonResponse({ session: { id: "s1", status: "active" }, activeRun: null, cursor: "e4", expiresAt: expiry });
      }
      if (url.includes("/sessions/s1/messages")) return jsonResponse({ messages: history.get("s1") ?? [], hasMore: false });
      if (url.includes("/sessions/s1/events/stream")) {
        return sseResponse([], { keepOpen: true }).response;
      }
      throw new Error(`Unexpected reload request ${url}`);
    };
    const resumed = mountWidget({ script: websiteWidgetScript("wk_test"), fetch: reloadFetch as any, storage });
    await settle();
    resumed.launcher.onclick();
    await settle();
    expect(reloadRequests.some((entry) => entry.method === "POST" && entry.url.endsWith("/sessions"))).toBe(false);
    const resumeRequest = reloadRequests.find((entry) => entry.url.endsWith("/sessions/s1"));
    expect(resumeRequest?.headers.authorization).toBe("Bearer wvt_token_1");
    const streamRequest = reloadRequests.find((entry) => entry.url.includes("/events/stream"));
    expect(streamRequest?.url).toContain("after=e4");
    expect(streamRequest?.headers["last-event-id"]).toBe("e4");
    expect(streamRequest?.headers.authorization).toBe("Bearer wvt_token_1");
    expect(resumed.log().textContent).toContain("Pricing please");
    expect(resumed.log().textContent).toContain("Hi there");
    expect(resumed.panel.hidden).toBe(false);

    const otherRequests: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const otherFetch = async (url: string, init: RequestInit = {}) => {
      const headers = { ...(init.headers as Record<string, string>) };
      otherRequests.push({ url, method: init.method ?? "GET", headers });
      if (url.endsWith("/config")) return jsonResponse({ appearance: { title: "Other" }, available: true });
      if (url.endsWith("/sessions") && init.method === "POST") {
        return jsonResponse({ sessionId: "other-s", visitorToken: "wvt_other", expiresAt: expiry }, 201);
      }
      if (url.includes("/sessions/other-s/messages")) return jsonResponse({ messages: [], hasMore: false });
      if (url.includes("/events/stream")) return sseResponse([], { keepOpen: true }).response;
      throw new Error(`Unexpected other request ${url}`);
    };
    const other = mountWidget({
      script: websiteWidgetScript("wk_other"),
      key: "wk_other",
      fetch: otherFetch as any,
      storage,
    });
    await settle();
    other.launcher.onclick();
    await settle();
    expect(otherRequests.some((entry) => entry.method === "POST" && entry.url.endsWith("/sessions"))).toBe(true);
    expect(otherRequests.some((entry) => entry.headers.authorization === "Bearer wvt_token_1")).toBe(false);
    expect(storage.has(storageKey("wk_test"))).toBe(true);
    expect(storage.has(storageKey("wk_other"))).toBe(true);
    expect(JSON.parse(storage.get(storageKey("wk_other"))!).visitorToken).toBe("wvt_other");
  });

  it("isolates resume state by server origin as well as widget key", async () => {
    const storage = new Map<string, string>();
    const expiry = new Date(Date.now() + 60_000).toISOString();
    storage.set(
      storageKey("wk_test", "http://server-a.test"),
      JSON.stringify({
        sessionId: "session-a",
        visitorToken: "wvt_a",
        expiresAt: expiry,
        cursor: "cursor-a",
        pending: null,
        sendFailure: null,
      }),
    );
    const requests: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const fetch = async (url: string, init: RequestInit = {}) => {
      const headers = { ...(init.headers as Record<string, string>) };
      requests.push({ url, method: init.method ?? "GET", headers });
      if (url.endsWith("/config")) return jsonResponse({ appearance: { title: "Server B" }, available: true });
      if (url.endsWith("/sessions") && init.method === "POST") {
        return jsonResponse({ sessionId: "session-b", visitorToken: "wvt_b", expiresAt: expiry }, 201);
      }
      if (url.includes("/sessions/session-b/messages")) return jsonResponse({ messages: [], hasMore: false });
      if (url.includes("/events/stream")) return sseResponse([], { keepOpen: true }).response;
      throw new Error(`Unexpected request ${url}`);
    };
    const widget = mountWidget({
      script: websiteWidgetScript("wk_test"),
      key: "wk_test",
      origin: "http://server-b.test",
      fetch: fetch as any,
      storage,
    });
    await settle();
    widget.launcher.onclick();
    await settle();
    expect(requests.some((entry) => entry.url.includes("server-a.test"))).toBe(false);
    expect(requests.some((entry) => entry.method === "POST" && entry.url.endsWith("/sessions"))).toBe(true);
    expect(requests.some((entry) => entry.headers.authorization === "Bearer wvt_a")).toBe(false);
    expect(storage.has(storageKey("wk_test", "http://server-a.test"))).toBe(true);
    expect(JSON.parse(storage.get(storageKey("wk_test", "http://server-b.test"))!).visitorToken).toBe("wvt_b");
  });

  it("clears credentials and offers a fresh chat when a stored session expires", async () => {
    const storage = new Map<string, string>();
    const expiry = new Date(Date.now() + 60_000).toISOString();
    storage.set(
      storageKey(),
      JSON.stringify({
        sessionId: "old-session",
        visitorToken: "wvt_old",
        expiresAt: expiry,
        cursor: "old-cursor",
        pending: null,
        sendFailure: null,
      }),
    );
    const requests: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const fetch = async (url: string, init: RequestInit = {}) => {
      const headers = { ...(init.headers as Record<string, string>) };
      requests.push({ url, method: init.method ?? "GET", headers });
      if (url.endsWith("/config")) return jsonResponse({ appearance: { title: "Support" }, available: true });
      if (url.endsWith("/sessions/old-session")) {
        return errorResponse(401, "VISITOR_TOKEN_EXPIRED", "Website session expired");
      }
      if (url.endsWith("/sessions") && init.method === "POST") {
        return jsonResponse({ sessionId: "new-session", visitorToken: "wvt_new", expiresAt: expiry }, 201);
      }
      if (url.includes("/sessions/new-session/messages")) {
        return jsonResponse({
          messages: [{ id: "new-1", authorKind: "assistant", body: "New conversation" }],
          hasMore: false,
        });
      }
      if (url.includes("/events/stream")) return sseResponse([], { keepOpen: true }).response;
      throw new Error(`Unexpected request ${url}`);
    };
    const widget = mountWidget({ script: websiteWidgetScript("wk_test"), fetch: fetch as any, storage });
    await settle();
    widget.launcher.onclick();
    await settle();
    expect(widget.status()).toContain("expired");
    expect(widget.startNewButton().hidden).toBe(false);
    expect(widget.log().textContent).not.toContain("Old conversation");
    expect(requests.some((entry) => entry.url.includes("/messages"))).toBe(false);
    expect(storage.has(storageKey())).toBe(false);

    widget.startNewButton().onclick();
    await settle();
    expect(requests.some((entry) => entry.method === "POST" && entry.url.endsWith("/sessions"))).toBe(true);
    expect(widget.log().textContent).toContain("New conversation");
    expect(widget.log().textContent).not.toContain("Old conversation");
    expect(JSON.parse(storage.get(storageKey())!).visitorToken).toBe("wvt_new");
    expect(JSON.parse(storage.get(storageKey())!).sessionId).toBe("new-session");
  });

  it("loads older history using backward cursors in chronological order", async () => {
    const fetch = async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/config")) return jsonResponse({ appearance: {}, available: true });
      if (url.endsWith("/sessions") && init.method === "POST") {
        return jsonResponse({ sessionId: "s1", visitorToken: "wvt_1" }, 201);
      }
      if (url.includes("/events/stream")) return sseResponse([], { keepOpen: true }).response;
      if (url.endsWith("/messages?before=2")) {
        return jsonResponse({
          messages: [{ id: "old", role: "user", content: "Earlier question" }],
          hasMore: false,
        });
      }
      if (url.endsWith("/messages")) {
        return jsonResponse({
          messages: [{ id: "new", role: "assistant", content: "Later answer" }],
          hasMore: true, nextCursor: "2",
        });
      }
      throw new Error(`Unexpected request ${url}`);
    };
    const widget = mountWidget({ script: websiteWidgetScript("wk_test"), fetch: fetch as any });
    await settle();
    widget.launcher.onclick();
    await settle();
    const text = widget.log().textContent;
    expect(text).toContain("Earlier question");
    expect(text).toContain("Later answer");
    expect(text.indexOf("Earlier question")).toBeLessThan(text.indexOf("Later answer"));
  });

  it("honors paused/unavailable state and blocks session creation", async () => {
    const requests: string[] = [];
    const fetch = async (url: string) => {
      requests.push(url);
      if (url.endsWith("/config")) {
        return jsonResponse({
          appearance: { title: "Paused" },
          available: false,
          paused: true,
          reason: "CHANNEL_PAUSED",
        });
      }
      throw new Error(`Unexpected request ${url}`);
    };
    const widget = mountWidget({ script: websiteWidgetScript("wk_test"), fetch: fetch as any });
    await settle();
    widget.launcher.onclick();
    await settle();
    expect(widget.input.disabled).toBe(true);
    expect(widget.shadow.querySelector(".send").disabled).toBe(true);
    expect(widget.status()).toBe("Chat is currently unavailable.");
    expect(widget.shadow.querySelector(".eyebrow").textContent).toBe("Unavailable");
    expect(requests.some((url) => url.includes("/sessions"))).toBe(false);
  });

  it("surfaces rate limits with retry timing, keeps the request id, and handles message caps", async () => {
    const storage = new Map<string, string>();
    const sends: JsonRecord[] = [];
    let attempt = 0;
    const fetch = async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/config")) return jsonResponse({ appearance: { title: "Support" }, available: true });
      if (url.endsWith("/sessions") && init.method === "POST") {
        return jsonResponse({ sessionId: "s1", visitorToken: "wvt_1", expiresAt: new Date(Date.now() + 60_000).toISOString() }, 201);
      }
      if (url.includes("/sessions/s1/messages") && (!init.method || init.method === "GET")) {
        return jsonResponse({ messages: [], hasMore: false });
      }
      if (url.endsWith("/sessions/s1/messages") && init.method === "POST") {
        attempt += 1;
        sends.push(JSON.parse(String(init.body)));
        if (attempt === 1) {
          return errorResponse(429, "RATE_LIMIT", "Too many requests", { retryAfterSeconds: 7 });
        }
        return errorResponse(429, "VISITOR_MESSAGE_LIMIT", "Message limit reached");
      }
      if (url.includes("/events/stream")) return sseResponse([], { keepOpen: true }).response;
      throw new Error(`Unexpected request ${url}`);
    };
    const widget = mountWidget({ script: websiteWidgetScript("wk_test"), fetch: fetch as any, storage });
    await settle();
    widget.launcher.onclick();
    await settle();
    widget.input.value = "Hello";
    widget.form.onsubmit({ preventDefault() {} });
    await settle();
    expect(widget.sendError()).toContain("Try again in 7 seconds.");
    expect(widget.retryButton().hidden).toBe(false);
    expect(JSON.parse(storage.get(storageKey())!).pending.body).toBe("Hello");

    widget.retryButton().onclick();
    await settle();
    expect(sends).toHaveLength(2);
    expect(sends[1]!.clientRequestId).toBe(sends[0]!.clientRequestId);
    expect(widget.status()).toBe("Message limit reached for this chat. Start a new chat to continue.");
    expect(widget.input.disabled).toBe(true);
    expect(widget.startNewButton().hidden).toBe(false);
    expect(widget.retryButton().hidden).toBe(true);
  });

  it("reconnects fetch SSE with Last-Event-ID and deduplicates event IDs", async () => {
    const streamRequests: Array<{ url: string; headers: Record<string, string> }> = [];
    let streamNumber = 0;
    const fetch = async (url: string, init: RequestInit = {}) => {
      const headers = { ...(init.headers as Record<string, string>) };
      if (url.endsWith("/config")) return jsonResponse({ appearance: { title: "Support" }, available: true });
      if (url.endsWith("/sessions") && init.method === "POST") {
        return jsonResponse({ sessionId: "s1", visitorToken: "wvt_1", expiresAt: new Date(Date.now() + 60_000).toISOString() }, 201);
      }
      if (url.includes("/sessions/s1/messages")) {
        return jsonResponse({
          messages: streamNumber >= 2 ? [{ id: "m1", authorKind: "assistant", body: "Hello" }] : [],
          hasMore: false,
        });
      }
      if (url.includes("/events/stream")) {
        streamRequests.push({ url, headers });
        streamNumber += 1;
        if (streamNumber === 1) {
          return sseResponse([sseEvent("evt-1", "text.delta", { delta: "Hel" })]).response;
        }
        return sseResponse([
          sseEvent("evt-1", "text.delta", { delta: "SHOULD-NOT-DUPLICATE" }),
          sseEvent("evt-2", "text.delta", { delta: "lo" }),
          sseEvent("evt-3", "message.completed", { message: { id: "m1", authorKind: "assistant", body: "Hello" } }),
          sseEvent("evt-4", "run.completed", { runId: "run1" }),
        ]).response;
      }
      throw new Error(`Unexpected request ${url}`);
    };
    const widget = mountWidget({ script: websiteWidgetScript("wk_test"), fetch: fetch as any });
    await settle();
    widget.launcher.onclick();
    await settle();
    expect(streamRequests).toHaveLength(1);
    expect(widget.log().textContent).toContain("Hel");
    await widget.runTimeouts();
    expect(streamRequests).toHaveLength(2);
    expect(streamRequests[1]!.url).toContain("after=evt-1");
    expect(streamRequests[1]!.headers["last-event-id"]).toBe("evt-1");
    expect(streamRequests[1]!.headers.authorization).toBe("Bearer wvt_1");
    expect(widget.log().textContent).toContain("Hello");
    expect(widget.log().textContent).not.toContain("SHOULD-NOT-DUPLICATE");
    expect(widget.log().querySelectorAll(".message-body")).toHaveLength(1);
  });

  it("keeps working in memory when browser storage is unavailable", async () => {
    let stream: ReturnType<typeof sseResponse> | null = null;
    const fetch = async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/config")) return jsonResponse({ appearance: { title: "Support" }, available: true });
      if (url.endsWith("/sessions") && init.method === "POST") {
        return jsonResponse({ sessionId: "s1", visitorToken: "wvt_1", expiresAt: new Date(Date.now() + 60_000).toISOString() }, 201);
      }
      if (url.includes("/sessions/s1/messages") && (!init.method || init.method === "GET")) {
        return jsonResponse({ messages: [], hasMore: false });
      }
      if (url.endsWith("/sessions/s1/messages") && init.method === "POST") {
        return jsonResponse({ runId: "run1" }, 202);
      }
      if (url.includes("/events/stream")) {
        stream = sseResponse([], { keepOpen: true });
        return stream.response;
      }
      throw new Error(`Unexpected request ${url}`);
    };
    const widget = mountWidget({
      script: websiteWidgetScript("wk_test"),
      fetch: fetch as any,
      storageThrows: true,
    });
    await settle();
    widget.launcher.onclick();
    await settle();
    widget.input.value = "In memory";
    widget.form.onsubmit({ preventDefault() {} });
    await settle();
    stream!.push(sseEvent("evt-1", "message.completed", { message: { id: "m1", authorKind: "assistant", body: "Reply" } }));
    await settle();
    expect(widget.log().textContent).toContain("In memory");
    expect(widget.log().textContent).toContain("Reply");
    expect(widget.input.disabled).toBe(false);
  });

  it("marks a paused channel unavailable when a send is rejected", async () => {
    const fetch = async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/config")) return jsonResponse({ appearance: { title: "Support" }, available: true });
      if (url.endsWith("/sessions") && init.method === "POST") {
        return jsonResponse({ sessionId: "s1", visitorToken: "wvt_1", expiresAt: new Date(Date.now() + 60_000).toISOString() }, 201);
      }
      if (url.includes("/sessions/s1/messages") && (!init.method || init.method === "GET")) {
        return jsonResponse({ messages: [], hasMore: false });
      }
      if (url.endsWith("/sessions/s1/messages") && init.method === "POST") {
        return errorResponse(503, "CHANNEL_PAUSED", "Chat is paused");
      }
      if (url.includes("/events/stream")) return sseResponse([], { keepOpen: true }).response;
      throw new Error(`Unexpected request ${url}`);
    };
    const widget = mountWidget({ script: websiteWidgetScript("wk_test"), fetch: fetch as any });
    await settle();
    widget.launcher.onclick();
    await settle();
    widget.input.value = "Hello";
    widget.form.onsubmit({ preventDefault() {} });
    await settle();
    expect(widget.input.disabled).toBe(true);
    expect(widget.shadow.querySelector(".send").disabled).toBe(true);
    expect(widget.status()).toBe("Chat is paused");
  });
});

describe("website widget race regressions", () => {
  it("keeps a completed assistant reply when run.completed refreshes stale visitor-only history", async () => {
    const storage = new Map<string, string>();
    const history: JsonRecord[] = [];
    let stream: ReturnType<typeof sseResponse> | null = null;
    let historyReads = 0;
    let includeAssistant = false;
    const fetch = async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/config")) {
        return jsonResponse({ appearance: { title: "Support", greeting: "Hello" }, available: true });
      }
      if (url.endsWith("/sessions") && init.method === "POST") {
        return jsonResponse(
          { sessionId: "s1", visitorToken: "wvt_1", expiresAt: new Date(Date.now() + 60_000).toISOString() },
          201,
        );
      }
      if (url.includes("/sessions/s1/messages") && (!init.method || init.method === "GET")) {
        historyReads += 1;
        return jsonResponse({
          messages: includeAssistant
            ? [...history, { id: "m2", authorKind: "assistant", body: "Completed reply" }]
            : history.slice(),
          hasMore: false,
        });
      }
      if (url.endsWith("/sessions/s1/messages") && init.method === "POST") {
        const body = JSON.parse(String(init.body));
        history.push({ id: "m-user", authorKind: "visitor", body: body.text });
        return jsonResponse({ runId: "run1", messageId: "m-user" }, 202);
      }
      if (url.includes("/events/stream")) {
        stream = sseResponse([], { keepOpen: true });
        return stream.response;
      }
      throw new Error(`Unexpected request ${url}`);
    };

    const widget = mountWidget({
      script: websiteWidgetScript("wk_test", { title: "Boot" }),
      fetch: fetch as any,
      storage,
    });
    await settle();
    widget.launcher.onclick();
    await settle();
    widget.input.value = "Hello";
    widget.form.onsubmit({ preventDefault() {} });
    await settle();
    expect(stream).toBeTruthy();
    const readsBeforeTerminal = historyReads;
    stream!.push(sseEvent("evt-1", "text.delta", { runId: "run1", messageId: "m2", delta: "Completed " }));
    stream!.push(sseEvent("evt-2", "message.completed", { runId: "run1", messageId: "m2", content: "Completed reply" }));
    stream!.push(sseEvent("evt-3", "run.completed", { runId: "run1" }));
    await settle(16);

    expect(historyReads).toBeGreaterThan(readsBeforeTerminal);
    expect(widget.log().textContent).toContain("Completed reply");
    expect(widget.log().querySelectorAll('.message[data-author="assistant"]')).toHaveLength(1);
    expect(widget.responding().hidden).toBe(true);

    includeAssistant = true;
    stream!.push(sseEvent("evt-4", "resync", {}));
    await settle(16);
    expect(widget.log().querySelectorAll('.message[data-author="assistant"]')).toHaveLength(1);
    expect(widget.log().querySelectorAll('.message[data-author="visitor"]')).toHaveLength(1);
    expect(widget.log().textContent).toContain("Completed reply");
  });

  it("does not resurrect responding state when run.completed arrives before the POST response", async () => {
    const storage = new Map<string, string>();
    const history: JsonRecord[] = [];
    let stream: ReturnType<typeof sseResponse> | null = null;
    let resolveSend: (response: Response) => void = () => {};
    const pendingSend = new Promise<Response>((resolve) => {
      resolveSend = resolve;
    });
    const fetch = async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/config")) {
        return jsonResponse({ appearance: { title: "Support" }, available: true });
      }
      if (url.endsWith("/sessions") && init.method === "POST") {
        return jsonResponse(
          { sessionId: "s1", visitorToken: "wvt_1", expiresAt: new Date(Date.now() + 60_000).toISOString() },
          201,
        );
      }
      if (url.includes("/sessions/s1/messages") && (!init.method || init.method === "GET")) {
        return jsonResponse({ messages: history.slice(), hasMore: false });
      }
      if (url.endsWith("/sessions/s1/messages") && init.method === "POST") {
        history.push({ id: "m-user", authorKind: "visitor", body: "Race" });
        return pendingSend;
      }
      if (url.includes("/events/stream")) {
        stream = sseResponse([], { keepOpen: true });
        return stream.response;
      }
      throw new Error(`Unexpected request ${url}`);
    };

    const widget = mountWidget({
      script: websiteWidgetScript("wk_test", { title: "Boot" }),
      fetch: fetch as any,
      storage,
    });
    await settle();
    widget.launcher.onclick();
    await settle();
    widget.input.value = "Race";
    widget.form.onsubmit({ preventDefault() {} });
    await settle();
    expect(stream).toBeTruthy();

    history.push({ id: "m-reply", authorKind: "assistant", body: "Fast reply" });
    stream!.push(sseEvent("evt-1", "text.delta", { runId: "run1", messageId: "m-reply", delta: "Fast reply" }));
    stream!.push(sseEvent("evt-2", "message.completed", { runId: "run1", messageId: "m-reply", content: "Fast reply" }));
    stream!.push(sseEvent("evt-3", "run.completed", { runId: "run1" }));
    await settle(16);
    resolveSend(jsonResponse({ runId: "run1", messageId: "m-user" }, 202));
    await settle(16);

    expect(widget.responding().hidden).toBe(true);
    expect(widget.log().textContent).toContain("Race");
    expect(widget.log().textContent).toContain("Fast reply");
    expect(widget.log().querySelectorAll('.message[data-author="visitor"]')).toHaveLength(1);
    expect(widget.input.disabled).toBe(false);
    expect(JSON.parse(storage.get(storageKey())!).pending).toBeNull();
  });

  it("clears a paused 503 rejection from pending state and requires explicit resubmit after unpause", async () => {
    const storage = new Map<string, string>();
    const sends: JsonRecord[] = [];
    let paused = false;
    let stream: ReturnType<typeof sseResponse> | null = null;
    const history: JsonRecord[] = [];
    const fetch = async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/config")) {
        return jsonResponse({
          appearance: { title: "Support" },
          available: !paused,
          paused,
          ...(paused ? { reason: "CHANNEL_PAUSED" } : {}),
        });
      }
      if (url.endsWith("/sessions") && init.method === "POST") {
        return jsonResponse(
          { sessionId: "s1", visitorToken: "wvt_1", expiresAt: new Date(Date.now() + 60_000).toISOString() },
          201,
        );
      }
      if (url.endsWith("/sessions/s1") && (!init.method || init.method === "GET")) {
        return jsonResponse({ session: { id: "s1", status: "active" }, activeRun: null, cursor: "e0" });
      }
      if (url.includes("/sessions/s1/messages") && (!init.method || init.method === "GET")) {
        return jsonResponse({ messages: history.slice(), hasMore: false });
      }
      if (url.endsWith("/sessions/s1/messages") && init.method === "POST") {
        sends.push(JSON.parse(String(init.body)));
        if (paused) return errorResponse(503, "CHANNEL_PAUSED", "This chat is paused.");
        history.push({ id: "m-user", authorKind: "visitor", body: "Blocked" });
        return jsonResponse({ runId: "run2", messageId: "m-user" }, 202);
      }
      if (url.includes("/events/stream")) {
        stream = sseResponse([], { keepOpen: true });
        return stream.response;
      }
      throw new Error(`Unexpected request ${url}`);
    };

    const widget = mountWidget({
      script: websiteWidgetScript("wk_test", { title: "Boot" }),
      fetch: fetch as any,
      storage,
    });
    await settle();
    widget.launcher.onclick();
    await settle();
    widget.input.value = "Blocked";
    paused = true;
    widget.form.onsubmit({ preventDefault() {} });
    await settle(16);

    expect(sends).toHaveLength(1);
    expect(widget.status()).toBe("This chat is paused.");
    expect(widget.input.disabled).toBe(true);
    expect(widget.input.value).toBe("Blocked");
    expect(widget.log().querySelectorAll('[data-pending-message="true"]')).toHaveLength(0);
    expect(widget.log().textContent).not.toContain("Blocked");
    const rejectedStorage = JSON.parse(storage.get(storageKey())!);
    expect(rejectedStorage.pending).toBeNull();
    expect(rejectedStorage.sendFailure.body).toBe("Blocked");
    const rejectedRequestId = sends[0]!.clientRequestId;

    paused = false;
    const reloadSends: JsonRecord[] = [];
    const reloadFetch = async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/config")) {
        return jsonResponse({ appearance: { title: "Support" }, available: true });
      }
      if (url.endsWith("/sessions/s1") && (!init.method || init.method === "GET")) {
        return jsonResponse({ session: { id: "s1", status: "active" }, activeRun: null, cursor: "e0" });
      }
      if (url.includes("/sessions/s1/messages") && (!init.method || init.method === "GET")) {
        return jsonResponse({ messages: history.slice(), hasMore: false });
      }
      if (url.endsWith("/sessions/s1/messages") && init.method === "POST") {
        reloadSends.push(JSON.parse(String(init.body)));
        return jsonResponse({ runId: "run3" }, 202);
      }
      if (url.includes("/events/stream")) {
        return sseResponse([], { keepOpen: true }).response;
      }
      throw new Error(`Unexpected reload request ${url}`);
    };
    const reloaded = mountWidget({
      script: websiteWidgetScript("wk_test", { title: "Boot" }),
      fetch: reloadFetch as any,
      storage,
    });
    await settle();
    reloaded.launcher.onclick();
    await settle(16);
    expect(reloadSends).toHaveLength(0);
    expect(reloaded.input.value).toBe("Blocked");
    expect(JSON.parse(storage.get(storageKey())!).pending).toBeNull();

    reloaded.form.onsubmit({ preventDefault() {} });
    await settle(16);
    expect(reloadSends).toHaveLength(1);
    expect(reloadSends[0]!.text).toBe("Blocked");
    expect(reloadSends[0]!.clientRequestId).not.toBe(rejectedRequestId);
    expect(JSON.parse(storage.get(storageKey())!).pending).toBeNull();
  });

  it("retains pending state and reuses the request id after an unknown network outcome", async () => {
    const storage = new Map<string, string>();
    const sends: JsonRecord[] = [];
    const history: JsonRecord[] = [];
    let attempts = 0;
    const fetch = async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/config")) {
        return jsonResponse({ appearance: { title: "Support" }, available: true });
      }
      if (url.endsWith("/sessions") && init.method === "POST") {
        return jsonResponse(
          { sessionId: "s1", visitorToken: "wvt_1", expiresAt: new Date(Date.now() + 60_000).toISOString() },
          201,
        );
      }
      if (url.includes("/sessions/s1/messages") && (!init.method || init.method === "GET")) {
        return jsonResponse({ messages: history.slice(), hasMore: false });
      }
      if (url.endsWith("/sessions/s1/messages") && init.method === "POST") {
        attempts += 1;
        sends.push(JSON.parse(String(init.body)));
        if (attempts === 1) throw new TypeError("network down");
        history.push({ id: "m-user", authorKind: "visitor", body: "Retry me" });
        return jsonResponse({ runId: "run1", messageId: "m-user" }, 202);
      }
      if (url.includes("/events/stream")) {
        return sseResponse([], { keepOpen: true }).response;
      }
      throw new Error(`Unexpected request ${url}`);
    };

    const widget = mountWidget({
      script: websiteWidgetScript("wk_test", { title: "Boot" }),
      fetch: fetch as any,
      storage,
    });
    await settle();
    widget.launcher.onclick();
    await settle();
    widget.input.value = "Retry me";
    widget.form.onsubmit({ preventDefault() {} });
    await settle(16);

    expect(attempts).toBe(1);
    expect(widget.sendError()).toBe("Could not send your message. Check your connection and try again.");
    expect(widget.retryButton().hidden).toBe(false);
    const stored = JSON.parse(storage.get(storageKey())!);
    expect(stored.pending.body).toBe("Retry me");
    expect(typeof stored.pending.clientRequestId).toBe("string");
    const requestId = stored.pending.clientRequestId;

    widget.retryButton().onclick();
    await settle(16);
    expect(attempts).toBe(2);
    expect(sends).toHaveLength(2);
    expect(sends[1]!.text).toBe("Retry me");
    expect(sends[1]!.clientRequestId).toBe(requestId);
    expect(JSON.parse(storage.get(storageKey())!).pending).toBeNull();
  });

  it("rerenders the greeting when /config supplies updated appearance before any conversation render", async () => {
    let configCalls = 0;
    const fetch = async (url: string) => {
      if (url.endsWith("/config")) {
        configCalls += 1;
        return jsonResponse({
          appearance: { title: "Fresh", greeting: "Updated greeting from config" },
          available: true,
        });
      }
      throw new Error(`Unexpected request ${url}`);
    };
    const widget = mountWidget({
      script: websiteWidgetScript("wk_test", { title: "Boot", greeting: "Stale boot greeting" }),
      fetch: fetch as any,
    });
    await settle(16);
    expect(configCalls).toBe(1);
    expect(widget.shadow.querySelector(".greeting")?.textContent).toBe("Updated greeting from config");
  });

  it("keeps the visitor bubble above streaming replies and avoids duplicates when history refreshes before POST resolves", async () => {
    let streamController!: ReturnType<typeof sseResponse>;
    let releasePost!: () => void;
    const postGate = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    const history: JsonRecord[] = [];
    const fetch = async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/config")) {
        return jsonResponse({ appearance: { title: "Support" }, available: true });
      }
      if (url.endsWith("/sessions") && init.method === "POST") {
        return jsonResponse(
          { sessionId: "s1", visitorToken: "wvt_1", expiresAt: new Date(Date.now() + 60_000).toISOString() },
          201,
        );
      }
      if (url.includes("/sessions/s1/messages") && (!init.method || init.method === "GET")) {
        return jsonResponse({ messages: history.slice(), hasMore: false });
      }
      if (url.endsWith("/sessions/s1/messages") && init.method === "POST") {
        await postGate;
        return jsonResponse({ sessionId: "s1", runId: "run1", messageId: "m-user-1", status: "completed" }, 200);
      }
      if (url.includes("/events/stream")) {
        streamController = sseResponse([], { keepOpen: true });
        return streamController.response;
      }
      throw new Error(`Unexpected request ${url}`);
    };

    const widget = mountWidget({ script: websiteWidgetScript("wk_test"), fetch: fetch as any });
    await settle();
    widget.launcher.onclick();
    await settle(16);

    widget.input.value = "What time is it in Johannesburg?";
    widget.form.onsubmit({ preventDefault() {} });
    await settle(8);

    streamController.push(
      sseEvent("1", "text.delta", { runId: "run1", messageId: "m-asst-1", delta: "It is 19:09." }),
    );
    await settle(8);
    let nodes = [...widget.log().querySelectorAll(".message")] as any[];
    expect(nodes.map((node) => node.dataset.author)).toEqual(["visitor", "assistant"]);

    history.push(
      { id: "m-user-1", authorKind: "visitor", body: "What time is it in Johannesburg?" },
      { id: "m-asst-1", authorKind: "assistant", body: "It is 19:09." },
    );
    streamController.push(
      sseEvent("2", "message.completed", {
        runId: "run1",
        id: "m-asst-1",
        role: "assistant",
        content: "It is 19:09.",
      }),
    );
    streamController.push(sseEvent("3", "run.completed", { runId: "run1" }));
    await settle(16);

    nodes = [...widget.log().querySelectorAll(".message")] as any[];
    expect(nodes.map((node) => node.dataset.author)).toEqual(["visitor", "assistant"]);
    expect(nodes[0].textContent).toContain("What time is it in Johannesburg?");
    expect(nodes[1].textContent).toContain("It is 19:09.");

    releasePost();
    await settle(16);

    nodes = [...widget.log().querySelectorAll(".message")] as any[];
    expect(nodes.map((node) => node.dataset.author)).toEqual(["visitor", "assistant"]);
    expect(nodes).toHaveLength(2);
    streamController.close();
  });

  it("still renders a repeated identical visitor message optimistically above the second turn's streaming reply", async () => {
    let streamController!: ReturnType<typeof sseResponse>;
    let releasePost!: () => void;
    const postGate = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    const history: JsonRecord[] = [
      { id: "m-user-1", authorKind: "visitor", body: "Hi" },
      { id: "m-asst-1", authorKind: "assistant", body: "Hello!" },
    ];
    const fetch = async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/config")) {
        return jsonResponse({ appearance: { title: "Support" }, available: true });
      }
      if (url.endsWith("/sessions") && init.method === "POST") {
        return jsonResponse(
          { sessionId: "s1", visitorToken: "wvt_1", expiresAt: new Date(Date.now() + 60_000).toISOString() },
          201,
        );
      }
      if (url.includes("/sessions/s1/messages") && (!init.method || init.method === "GET")) {
        return jsonResponse({ messages: history.slice(), hasMore: false });
      }
      if (url.endsWith("/sessions/s1/messages") && init.method === "POST") {
        await postGate;
        return jsonResponse({ sessionId: "s1", runId: "run2", messageId: "m-user-2", status: "completed" }, 200);
      }
      if (url.includes("/events/stream")) {
        streamController = sseResponse([], { keepOpen: true });
        return streamController.response;
      }
      throw new Error(`Unexpected request ${url}`);
    };

    const widget = mountWidget({ script: websiteWidgetScript("wk_test"), fetch: fetch as any });
    await settle();
    widget.launcher.onclick();
    await settle(16);

    widget.input.value = "Hi";
    widget.form.onsubmit({ preventDefault() {} });
    await settle(8);

    streamController.push(
      sseEvent("1", "text.delta", { runId: "run2", messageId: "m-asst-2", delta: "Second reply" }),
    );
    await settle(8);

    const nodes = [...widget.log().querySelectorAll(".message")] as any[];
    expect(nodes.map((node) => node.dataset.author)).toEqual([
      "visitor",
      "assistant",
      "visitor",
      "assistant",
    ]);
    expect(nodes[0].textContent).toContain("Hi");
    expect(nodes[1].textContent).toContain("Hello!");
    expect(nodes[2].textContent).toContain("Hi");
    expect(nodes[3].textContent).toContain("Second reply");

    releasePost();
    await settle(16);
    streamController.close();
  });
});
