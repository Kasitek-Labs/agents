/**
 * Browser-safe embedded client (AGT-26/27).
 *
 * Constructed with a short-lived, deployment-scoped browser session token
 * minted by the host backend (see `createEmbeddedSession` on the server
 * SDK). This module intentionally has no Node.js dependencies and never
 * sees an admin/API key: it only attaches the scoped bearer token.
 */

export interface BrowserSessionInfo {
  id: string;
  tenantId: string;
  principalId: string;
  businessSubject: string | null;
  audience: string;
  allowedOrigins: string[];
  projectId: string | null;
  environmentId: string | null;
  agentId: string;
  deploymentId: string;
  expiresAt: string | null;
  revokedAt?: string | null;
  createdAt: string | null;
  token?: string;
}

export interface BrowserClientOptions {
  /** Base URL of the Agents API, e.g. https://agents.example.com */
  baseUrl: string;
  /** Deployment-scoped browser session token from the host backend. */
  token: string;
  fetchImpl?: typeof fetch;
}

export interface BrowserSession {
  id: string;
  [key: string]: unknown;
}

export class BrowserClientError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "BrowserClientError";
    this.status = status;
    this.code = code;
  }
}

export interface SessionStreamEvent {
  /** Committed run-event id (monotonic per session stream). */
  id: string;
  type: string;
  data: any;
}

export interface SessionStreamSnapshot {
  headCursor: number;
  messages: unknown[];
}

export interface SessionStreamHandlers {
  onEvent?: (event: SessionStreamEvent) => void;
  onSnapshot?: (snapshot: SessionStreamSnapshot) => void;
  onClose?: (info: { reason: string; error?: unknown }) => void;
  /** AbortSignal that stops the subscription (cancellation). */
  signal?: AbortSignal;
  /** Resume from this committed event id (Last-Event-ID). */
  lastEventId?: string | number;
  /** Base reconnect delay in ms (server retry hint wins when sent). */
  retryMs?: number;
  /** Stop reconnecting after this many consecutive failures (default 5). */
  maxReconnects?: number;
}

export interface SessionStreamHandle {
  close(): void;
  /** Resolves when the subscription has fully stopped. */
  done: Promise<void>;
  readonly lastEventId: string;
}

export interface FrontendToolDefinitionInput {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface FrontendStateKeyInput {
  key: string;
  versions?: number[];
}

export interface FrontendInvocationHandle {
  close(): void;
  done: Promise<void>;
  /** Invocation IDs this client has executed or answered (dedupe evidence). */
  processedInvocations(): string[];
}

export const BUILTIN_COMPONENT_VERSIONS: Record<string, number> = {
  form: 1,
  selection: 1,
  "technician-picker": 1,
  table: 1,
  chart: 1,
  confirmation: 1,
};

export interface ComponentDescriptorInput {
  name: string;
  version: number;
  custom?: boolean;
  props?: Record<string, unknown>;
}

const EXECUTABLE_PROP_KEYS = new Set([
  "code",
  "handler",
  "script",
  "html",
  "__html",
  "dangerouslysetinnerhtml",
  "eval",
  "function",
]);

/**
 * Client-side mirror of the server component validation (AGT-30): unknown
 * non-custom components and outdated versions are rejected, executable
 * props are refused, and picker props are shape-checked before render.
 */
export function validateComponentProps(
  component: ComponentDescriptorInput,
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(component.name)) {
    errors.push(`component name "${component.name}" must be a logical slug`);
  }
  if (!Number.isInteger(component.version) || component.version < 1) {
    errors.push("component.version must be a positive integer");
  }
  const current = BUILTIN_COMPONENT_VERSIONS[component.name];
  if (!component.custom) {
    if (current === undefined) {
      errors.push(`unknown component "${component.name}"; flag custom components explicitly`);
    } else if (component.version !== current) {
      errors.push(`component "${component.name}" version ${component.version} is outdated; current version is ${current}`);
    }
  }
  const walk = (value: unknown, path: string): void => {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return;
    if (Array.isArray(value)) {
      value.forEach((entry, index) => walk(entry, `${path}/${index}`));
      return;
    }
    if (typeof value === "object") {
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (EXECUTABLE_PROP_KEYS.has(key.toLowerCase()) || key.startsWith("__") || /^on[A-Z]/.test(key)) {
          errors.push(`executable component prop "${key}" is not allowed`);
        }
        walk(entry, `${path}/${key}`);
      }
      return;
    }
    errors.push(`component props must be plain JSON data at ${path}`);
  };
  if (component.props !== undefined) walk(component.props, "props");
  const props = (component.props ?? {}) as Record<string, unknown>;
  if (component.name === "selection" && props.options !== undefined) {
    if (!Array.isArray(props.options) || props.options.some((o) => !o || typeof o !== "object" || typeof (o as any).value !== "string")) {
      errors.push("selection props.options must be an array of {value,label}");
    }
  }
  if (component.name === "technician-picker" && props.technicians !== undefined) {
    if (!Array.isArray(props.technicians) || props.technicians.some((t) => !t || typeof t !== "object" || typeof (t as any).id !== "string")) {
      errors.push("technician-picker props.technicians must be an array of {id,label}");
    }
  }
  return { valid: errors.length === 0, errors };
}

export interface EmbeddedBrowserClient {
  /** Create a session on the token's bound deployment (no ids needed). */
  createSession(options?: { model?: string; title?: string }): Promise<BrowserSession>;
  /** Send a user message and await the completed run payload. */
  sendMessage(sessionId: string, content: string): Promise<Record<string, unknown>>;
  getSession(sessionId: string): Promise<Record<string, unknown>>;
  getTranscript(sessionId: string): Promise<Record<string, unknown>>;
  getMe(): Promise<Record<string, unknown>>;
  /**
   * Subscribe to committed session events with cursor resume, snapshot
   * recovery and dedupe. Reconnects automatically unless aborted/closed
   * or authorization is lost.
   */
  streamSessionEvents(sessionId: string, handlers: SessionStreamHandlers): SessionStreamHandle;
  /** Declare tool schemas + allowlisted state keys for this audience. Schemas only — never code. */
  registerFrontendTools(input: {
    audience: string;
    tools: FrontendToolDefinitionInput[];
    stateKeys?: FrontendStateKeyInput[];
  }): Promise<Record<string, unknown>>;
  /** Publish one allowlisted state value at a newer allowlisted version. */
  publishState(input: { audience: string; key: string; value: unknown; version: number }): Promise<Record<string, unknown>>;
  getState(audience: string): Promise<Array<{ key: string; value: unknown; version: number }>>;
  /** List this browser user's pending interactions (marks them delivered). */
  listPendingInteractions(sessionId?: string): Promise<Array<Record<string, unknown>>>;
  getInteraction(interactionId: string): Promise<Record<string, unknown>>;
  /** Commit a response under revision control; identical retries return the stored receipt. */
  respondToInteraction(
    interactionId: string,
    revision: number,
    response: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  /**
   * Execute frontend tool invocations delivered over the session stream.
   * Each invocation is acknowledged by ID exactly once; duplicate delivery
   * re-acknowledges without re-executing the handler.
   */
  handleFrontendInvocations(
    sessionId: string,
    handlers: Record<string, (args: any) => unknown | Promise<unknown>>,
    options?: { signal?: AbortSignal },
  ): Promise<FrontendInvocationHandle>;
  /** Acknowledge a frontend tool invocation by id (AGT-28). */
  ackFrontendInvocation(invocationId: string): Promise<Record<string, unknown>>;
  /** Complete a frontend invocation with a non-authoritative result receipt (AGT-28). */
  completeFrontendInvocation(
    invocationId: string,
    result: { status: "completed" | "unsupported" | "error"; output?: unknown; error?: string },
  ): Promise<Record<string, unknown>>;
}

export function createBrowserClient(options: BrowserClientOptions): EmbeddedBrowserClient {
  const baseUrl = options.baseUrl.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request(method: string, path: string, body?: unknown): Promise<any> {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${options.token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new BrowserClientError(
        payload?.error?.message || `HTTP ${response.status}`,
        response.status,
        payload?.error?.code,
      );
    }
    return payload;
  }

  return {
    async createSession(sessionOptions = {}) {
      const payload = await request("POST", "/v1/sessions", {
        ...(sessionOptions.model ? { model: sessionOptions.model } : {}),
        ...(sessionOptions.title ? { title: sessionOptions.title } : {}),
      });
      return { ...payload, id: payload.id ?? payload.sessionId };
    },
    async sendMessage(sessionId, content) {
      return request("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/messages`, { content });
    },
    async getSession(sessionId) {
      return request("GET", `/v1/sessions/${encodeURIComponent(sessionId)}`);
    },
    async getTranscript(sessionId) {
      return request("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/transcript`);
    },
    async getMe() {
      return request("GET", "/v1/auth/me");
    },
    async registerFrontendTools(input) {
      return request("POST", "/v1/frontend-tools/registrations", input);
    },
    async publishState(input) {
      return request("PUT", "/v1/frontend-tools/state", input);
    },
    async listPendingInteractions(sessionId) {
      const suffix = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
      const payload = await request("GET", `/v1/interactions/pending${suffix}`);
      return payload.interactions ?? [];
    },
    async getInteraction(interactionId) {
      const payload = await request("GET", `/v1/interactions/${encodeURIComponent(interactionId)}`);
      return payload.interaction;
    },
    async respondToInteraction(interactionId, revision, response) {
      const payload = await request("POST", `/v1/interactions/${encodeURIComponent(interactionId)}/respond`, {
        revision,
        response,
      });
      return payload.receipt;
    },
    async getState(audience) {
      const payload = await request("GET", `/v1/frontend-tools/state?audience=${encodeURIComponent(audience)}`);
      return payload.state ?? [];
    },
    async handleFrontendInvocations(sessionId, handlers, invocationOptions = {}) {
      const processed = new Set<string>();
      const client = this as unknown as EmbeddedBrowserClient;
      const stream = client.streamSessionEvents(sessionId, {
        signal: invocationOptions.signal,
        onEvent: (event) => {
          if (event.type !== "frontend.tool.invocation") return;
          // Stream rows wrap the payload: data = { id, type, data: { invocationId, ... } }.
          const payload = (event.data as any)?.data ?? event.data ?? {};
          const invocationId = String(payload.invocationId ?? "");
          const toolName = String(payload.toolName ?? "");
          const args = payload.arguments ?? {};
          if (!invocationId) return;
          void (async () => {
            await request("POST", `/v1/frontend-tools/invocations/${encodeURIComponent(invocationId)}/ack`, {});
            if (processed.has(invocationId)) return;
            processed.add(invocationId);
            const handler = handlers[toolName];
            if (!handler) {
              await request("POST", `/v1/frontend-tools/invocations/${encodeURIComponent(invocationId)}/result`, {
                status: "unsupported",
              });
              return;
            }
            try {
              const output = await handler(args);
              await request("POST", `/v1/frontend-tools/invocations/${encodeURIComponent(invocationId)}/result`, {
                status: "completed",
                output: output ?? null,
              });
            } catch (error) {
              await request("POST", `/v1/frontend-tools/invocations/${encodeURIComponent(invocationId)}/result`, {
                status: "error",
                error: error instanceof Error ? error.message : String(error),
              });
            }
          })();
        },
      });
      return {
        close: () => stream.close(),
        done: stream.done,
        processedInvocations: () => [...processed],
      };
    },
    async ackFrontendInvocation(invocationId) {
      const payload = await request(
        "POST",
        `/v1/frontend-tools/invocations/${encodeURIComponent(invocationId)}/ack`,
        {},
      );
      return payload.receipt;
    },
    async completeFrontendInvocation(invocationId, result) {
      const payload = await request(
        "POST",
        `/v1/frontend-tools/invocations/${encodeURIComponent(invocationId)}/result`,
        result,
      );
      return payload.receipt;
    },
    streamSessionEvents(sessionId, handlers = {}) {
      let lastEventId = String(handlers.lastEventId ?? "0");
      let closed = false;
      const controller = new AbortController();
      const external = handlers.signal;
      const closeStream = () => {
        if (closed) return;
        closed = true;
        controller.abort();
        external?.removeEventListener("abort", closeStream);
      };
      if (external) {
        if (external.aborted) closeStream();
        else external.addEventListener("abort", closeStream, { once: true });
      }
      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

      async function consume(body: ReadableStream<Uint8Array>, state: { retryMs: number }): Promise<void> {
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        try {
          for (;;) {
            if (closed) return;
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let boundary = buffer.indexOf("\n\n");
            while (boundary >= 0) {
              // close() may be called from onEvent/onSnapshot while a chunk
              // still contains more buffered events; stop before advancing
              // lastEventId or delivering callbacks after close.
              if (closed) return;
              const block = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              boundary = buffer.indexOf("\n\n");
              let id = "";
              let type = "message";
              const dataLines: string[] = [];
              for (const line of block.split("\n")) {
                if (line.startsWith("id:")) id = line.slice(3).trim();
                else if (line.startsWith("event:")) type = line.slice(6).trim();
                else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
                else if (line.startsWith("retry:")) {
                  const parsed = Number(line.slice(6).trim());
                  if (Number.isFinite(parsed) && parsed >= 0) state.retryMs = parsed;
                }
              }
              if (!id && dataLines.length === 0) continue;
              let data: any;
              try {
                data = JSON.parse(dataLines.join("\n"));
              } catch {
                data = dataLines.join("\n");
              }
              if (type === "snapshot") {
                const headCursor = Number(data?.headCursor ?? id ?? 0);
                lastEventId = String(headCursor);
                handlers.onSnapshot?.({ headCursor, messages: Array.isArray(data?.messages) ? data.messages : [] });
                continue;
              }
              if (id) {
                const numericId = Number(id);
                if (Number.isFinite(numericId) && numericId <= Number(lastEventId || 0)) continue;
                lastEventId = id;
              }
              if (type === "closed") {
                closed = true;
                handlers.onClose?.({ reason: String(data?.reason ?? "closed") });
                return;
              }
              handlers.onEvent?.({ id, type, data });
            }
          }
        } finally {
          reader.releaseLock();
        }
      }

      const done = (async () => {
        let failures = 0;
        let attemptRetryMs = handlers.retryMs ?? 1000;
        while (!closed) {
          try {
            const response = await fetchImpl(
              `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/events/stream`,
              {
                headers: {
                  authorization: `Bearer ${options.token}`,
                  "last-event-id": lastEventId,
                },
                signal: controller.signal,
              },
            );
            if (response.status === 401 || response.status === 403) {
              handlers.onClose?.({ reason: "authorization_lost" });
              return;
            }
            if (!response.ok || !response.body) {
              throw new Error(`stream failed: HTTP ${response.status}`);
            }
            failures = 0;
            const state = { retryMs: attemptRetryMs };
            await consume(response.body, state);
            attemptRetryMs = state.retryMs;
            if (closed) return;
          } catch (error) {
            if (closed || controller.signal.aborted) return;
            failures += 1;
            const maxReconnects = handlers.maxReconnects ?? 5;
            if (failures > maxReconnects) {
              handlers.onClose?.({ reason: "reconnect_exhausted", error });
              return;
            }
          }
          if (closed) return;
          await sleep(attemptRetryMs);
        }
      })();

      const handle: SessionStreamHandle = {
        close: closeStream,
        done,
        get lastEventId() {
          return lastEventId;
        },
      };
      return handle;
    },
  };
}
