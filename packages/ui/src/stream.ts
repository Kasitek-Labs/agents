import { resolveUiUrl } from "./api.js";

export interface ConsoleStreamEvent {
  id?: string;
  event?: string;
  data: string;
  parsed?: unknown;
}

export interface ConsoleStreamOptions {
  url: string;
  signal: AbortSignal;
  lastEventId?: string;
  onEvent: (event: ConsoleStreamEvent) => void;
  onStateChange?: (state: "connecting" | "open" | "reconnecting" | "closed") => void;
  onUnauthorized?: () => void;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  baseDelayMs?: number;
}

export interface ConsoleStreamHandle {
  close: () => void;
}

/**
 * Parse an incremental SSE buffer. Returns the unconsumed remainder.
 * Stable event IDs are tracked so reconnects never deliver a duplicate.
 */
export function createSseParser(onEvent: (event: ConsoleStreamEvent) => void): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let buffer = "";
  const seenIds = new Set<string>();
  const emit = (block: string) => {
    let id: string | undefined;
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const rawLine of block.split("\n")) {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("id:")) id = line.slice(3).trim();
      else if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return;
    if (id) {
      if (seenIds.has(id)) return;
      seenIds.add(id);
    }
    const data = dataLines.join("\n");
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      parsed = undefined;
    }
    onEvent({ ...(id ? { id } : {}), ...(event ? { event } : {}), data, ...(parsed !== undefined ? { parsed } : {}) });
  };
  return {
    push(chunk: string) {
      buffer += chunk.replace(/\r\n/g, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        emit(block);
        boundary = buffer.indexOf("\n\n");
      }
    },
    flush() {
      if (buffer.trim()) emit(buffer);
      buffer = "";
    },
  };
}

/**
 * Browser-safe shared stream abstraction over same-origin SSE endpoints:
 * cancellation, Last-Event-ID resume, dedupe, bounded retry backoff and 401 stop.
 */
export function openConsoleStream(options: ConsoleStreamOptions): ConsoleStreamHandle {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRetries = options.maxRetries ?? 4;
  const baseDelayMs = options.baseDelayMs ?? 500;
  let closed = false;
  let lastEventId = options.lastEventId;
  const deliveredIds = new Set<string>(options.lastEventId ? [options.lastEventId] : []);
  let attempt = 0;
  let currentAbort: AbortController | null = null;

  const close = () => {
    closed = true;
    options.onStateChange?.("closed");
    currentAbort?.abort();
  };

  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      if (closed || options.signal.aborted) return resolve();
      const timer = setTimeout(resolve, ms);
      const abort = () => {
        clearTimeout(timer);
        resolve();
      };
      options.signal.addEventListener("abort", abort, { once: true });
    });

  const connect = async (): Promise<void> => {
    if (closed || options.signal.aborted) return;
    options.onStateChange?.(attempt === 0 ? "connecting" : "reconnecting");
    currentAbort = new AbortController();
    const onOuterAbort = () => currentAbort?.abort();
    options.signal.addEventListener("abort", onOuterAbort, { once: true });
    try {
      const headers: Record<string, string> = { accept: "text/event-stream" };
      if (lastEventId) headers["last-event-id"] = lastEventId;
      const response = await fetchImpl(resolveUiUrl(options.url), {
        method: "GET",
        headers,
        credentials: "same-origin",
        signal: currentAbort.signal,
      });
      if (response.status === 401) {
        options.onUnauthorized?.();
        close();
        return;
      }
      if (!response.ok || !response.body) {
        throw new Error(`stream HTTP ${response.status}`);
      }
      options.onStateChange?.("open");
      attempt = 0;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = createSseParser((event) => {
        if (event.id) {
          if (deliveredIds.has(event.id)) return;
          deliveredIds.add(event.id);
          lastEventId = event.id;
        }
        options.onEvent(event);
      });
      while (!closed && !options.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) parser.push(decoder.decode(value, { stream: true }));
      }
      parser.flush();
      if (!closed && !options.signal.aborted) {
        await scheduleReconnect();
      }
    } catch (error) {
      if (closed || options.signal.aborted) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      await scheduleReconnect();
    } finally {
      options.signal.removeEventListener("abort", onOuterAbort);
    }
  };

  const scheduleReconnect = async () => {
    if (closed || options.signal.aborted) return;
    if (attempt >= maxRetries) {
      options.onStateChange?.("closed");
      return;
    }
    const delay = Math.min(baseDelayMs * 2 ** attempt, 15_000);
    attempt += 1;
    options.onStateChange?.("reconnecting");
    await wait(delay);
    await connect();
  };

  void connect();
  return { close };
}
