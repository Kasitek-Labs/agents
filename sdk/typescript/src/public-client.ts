/**
 * Browser-safe public website conversation client.
 *
 * Talks only to `/v1/public/widgets/:publicKey/*`. The public key (`wk_...`) is
 * a public asset, not a credential. Existing-conversation operations use the
 * opaque `wvt_...` visitor token returned by `startSession()`; management API
 * keys are never required, sent, or accepted by this module.
 *
 * Zero Node.js dependencies: uses `fetch`, `AbortController`, `TextDecoder`
 * and standard Web streams so it can run in a browser or a headless runtime.
 */

export const PUBLIC_RUN_EVENT_TYPES = [
  "text.delta",
  "message.completed",
  "run.completed",
  "run.failed",
] as const;
export type PublicRunEventType = (typeof PUBLIC_RUN_EVENT_TYPES)[number];

const PUBLIC_RUN_EVENT_TYPE_SET: ReadonlySet<string> = new Set(PUBLIC_RUN_EVENT_TYPES);
const PUBLIC_ERROR_MESSAGE = "The assistant could not complete this response.";
const MAX_PUBLIC_DELTA_CHARS = 32 * 1024;

export interface PublicWebsiteAppearance {
  accent: string;
  title: string;
  subtitle: string;
  theme: "light" | "dark";
  greeting: string;
  launcherLabel: string;
  position: "bottom-right" | "bottom-left";
  quickReplies: string[];
  avatarUrl: string;
  launcherSize: number;
  windowWidth: number;
  windowHeight: number;
  borderRadius: number;
  launcherOffset: number;
  showBranding: boolean;
}

export interface PublicWebsiteLimits {
  maxMessageChars?: number;
  maxVisitorMessagesPerConversation?: number;
  requestsPerMinutePerIp?: number;
  requestsPerMinutePerKey?: number;
  maxConcurrentRuns?: number;
  monthlySpendCapUsd?: number | null;
}

export interface PublicWebsiteConfig {
  /** Public appearance only; never includes secrets or configuration internals. */
  appearance: PublicWebsiteAppearance;
  available: boolean;
  paused: boolean;
  reason: string | null;
  limits: PublicWebsiteLimits;
}

export interface PublicHistoryMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  sequence: number;
  createdAt: string;
  runId: string | null;
}

export interface PublicHistoryPage {
  messages: PublicHistoryMessage[];
  hasMore: boolean;
  /** Pass as `before` to fetch older messages; null when no older page remains. */
  nextCursor: string | null;
}

export interface PublicHistoryOptions {
  /** Sequence cursor for older messages (strictly older than this sequence). */
  before?: string | number | null;
  /** Alias for `before` matching servers that name the page cursor `cursor`. */
  cursor?: string | number | null;
  /** Forward cursor for newer messages (strictly newer than this sequence). */
  after?: string | number | null;
  limit?: number;
  signal?: AbortSignal;
}

export interface PublicTextDeltaData {
  runId: string;
  delta: string;
  messageId?: string;
  turn?: number;
}

export interface PublicMessageCompletedData {
  runId: string;
  content: string;
  messageId?: string;
  turn?: number;
}

export interface PublicRunCompletedData {
  runId: string;
  finishReason?: string;
}

export interface PublicRunFailedData {
  runId: string;
  code?: string;
  message: string;
}

export type PublicRunEvent =
  | { id: string; type: "text.delta"; data: PublicTextDeltaData; createdAt: string }
  | { id: string; type: "message.completed"; data: PublicMessageCompletedData; createdAt: string }
  | { id: string; type: "run.completed"; data: PublicRunCompletedData; createdAt: string }
  | { id: string; type: "run.failed"; data: PublicRunFailedData; createdAt: string };

export interface PublicVisitorSession {
  sessionId: string;
  visitorToken: string;
  expiresAt: string | null;
  /** Last delivered stream cursor (durable event id). */
  cursor: string | null;
}

export interface PublicSessionOptions {
  /** Existing visitor session to resume when constructing a client. */
  session?: PublicVisitorSession | null;
}

export interface PublicClientOptions extends PublicSessionOptions {
  /** Agent Server base URL, e.g. https://agents.example.com */
  baseUrl: string;
  /** Website channel public key (`wk_...`). Public, not a secret. */
  publicKey: string;
  fetchImpl?: typeof fetch;
}

export interface PublicActiveRun {
  id: string | null;
  runId: string | null;
  status: string;
  startedAt: string | null;
}

export interface PublicSessionSnapshot {
  sessionId: string;
  status: string;
  activeRun: PublicActiveRun | null;
  cursor: string | null;
  expiresAt: string | null;
}

export interface PublicStartSessionResult {
  sessionId: string;
  visitorToken: string;
  expiresAt: string | null;
  cursor: string | null;
}

export interface PublicSendMessageInput {
  text: string;
  clientRequestId?: string;
}

export interface PublicSendMessageResult {
  runId: string;
  messageId: string | null;
  clientRequestId: string;
}

export interface PublicRequestOptions {
  signal?: AbortSignal;
}

export interface PublicSendMessageOptions extends PublicRequestOptions {
  /**
   * Reuse the same clientRequestId when retrying an uncertain send so the
   * server's request ledger returns the original run instead of a duplicate.
   */
  clientRequestId?: string;
}

export type PublicClientErrorCategory =
  | "expired"
  | "unavailable"
  | "limit"
  | "rate"
  | "network"
  | "aborted"
  | "error";

export class PublicClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly category: PublicClientErrorCategory;
  readonly retryAfter?: number;
  readonly requestId?: string;
  readonly fieldPath?: string;
  readonly retryable?: boolean;

  constructor(
    message: string,
    options: {
      status?: number;
      code?: string;
      category?: PublicClientErrorCategory;
      retryAfter?: number;
      requestId?: string;
      fieldPath?: string;
      retryable?: boolean;
    } = {},
  ) {
    const safeMessage = sanitizeErrorMessage(message);
    super(safeMessage || "Request failed.");
    this.name = "PublicClientError";
    this.status = options.status ?? 0;
    this.code = options.code ?? "REQUEST_FAILED";
    this.category = options.category ?? "error";
    if (options.retryAfter !== undefined) this.retryAfter = options.retryAfter;
    if (options.requestId !== undefined) this.requestId = options.requestId;
    if (options.fieldPath !== undefined) this.fieldPath = options.fieldPath;
    if (options.retryable !== undefined) this.retryable = options.retryable;
  }

  get expired(): boolean {
    return this.category === "expired";
  }
}

export interface PublicEventStreamHandlers {
  /** Called once per newly delivered visitor-safe event (duplicates skipped). */
  onEvent?: (event: PublicRunEvent) => void;
  /**
   * Called when the server reports an expired/unknown stream cursor (or sends
   * a resync marker). Refresh history with `client.getHistory()`; the stream
   * resets its cursor and reconnects without redelivering seen event IDs.
   */
  onResync?: (info: { reason: string }) => void | Promise<void>;
  /** Called before automatic reconnect after a transient failure. */
  onError?: (error: PublicClientError) => void;
  /** Called once when the subscription stops for a terminal reason. */
  onClose?: (info: { reason: string; error?: unknown }) => void;
  /** Cancels the subscription (same as calling `handle.close()`). */
  signal?: AbortSignal;
  /** Resume from this committed event id (Last-Event-ID / `after`). */
  lastEventId?: string | number | null;
  /** Base reconnect delay in ms (server `retry:` hints win when sent). */
  retryMs?: number;
  /** Stop reconnecting after this many consecutive failures (default 5). */
  maxReconnects?: number;
  /** Default true. When false, the stream closes after the first response ends. */
  autoReconnect?: boolean;
}

export interface PublicEventStreamHandle {
  close(): void;
  /** Resolves when the subscription has fully stopped. */
  done: Promise<void>;
  readonly lastEventId: string | null;
}

export interface PublicWebsiteClient {
  readonly baseUrl: string;
  readonly publicKey: string;
  /** Return a copy of the current session credentials, or null. */
  getSession(): PublicVisitorSession | null;
  /** Restore/persist a previously started session. */
  setSession(session: PublicVisitorSession | null): void;
  /** Clear local session credentials (e.g. after expiry or logout). */
  clearSession(): void;
  /** GET /config — public appearance and availability only. */
  getConfig(options?: PublicRequestOptions): Promise<PublicWebsiteConfig>;
  /** POST /sessions — always creates a fresh conversation and owner. */
  startSession(options?: PublicRequestOptions): Promise<PublicStartSessionResult>;
  /** GET /sessions/:sessionId — resume with the scoped visitor token. */
  resumeSession(options?: PublicRequestOptions): Promise<PublicSessionSnapshot>;
  /** GET /sessions/:sessionId/messages — page visitor-visible history. */
  getHistory(options?: PublicHistoryOptions): Promise<PublicHistoryPage>;
  /** POST /sessions/:sessionId/messages — send text and return accepted runId. */
  sendMessage(
    input: string | PublicSendMessageInput,
    options?: PublicSendMessageOptions,
  ): Promise<PublicSendMessageResult>;
  /**
   * GET /sessions/:sessionId/events/stream via fetch + Bearer visitor token.
   * Reconnects from the last delivered stable event id and deduplicates by id.
   */
  streamEvents(handlers?: PublicEventStreamHandlers): PublicEventStreamHandle;
}

const VISITOR_TOKEN_PATTERN = /^wvt_[A-Za-z0-9_-]{32,128}$/;
const PUBLIC_KEY_PATTERN = /^wk_[A-Za-z0-9_-]{1,256}$/;
const RUN_FINISH_REASONS = new Set([
  "stop",
  "budget",
  "max_tokens",
  "limit",
  "output_schema",
  "cancelled",
]);
const PUBLIC_ERROR_CODES = new Set([
  "PROVIDER_ERROR",
  "RUN_FAILED",
  "RUN_CANCELLED",
  "BUDGET_EXCEEDED",
  "RATE_LIMITED",
]);

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim() ? value : undefined;
}

function sanitizeErrorMessage(value: unknown): string {
  const raw = typeof value === "string" ? value : "";
  return raw
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|wvt_[A-Za-z0-9_-]{16,}|Bearer\s+\S+)/gi, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

function finitePositiveInt(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.ceil(parsed);
}

function parseRetryAfter(response: Response, payload: Record<string, any> | null): number | undefined {
  const source = isRecord(payload?.error) ? payload.error : payload;
  const direct =
    finitePositiveInt(source?.retryAfterSeconds) ??
    finitePositiveInt(source?.retryAfter) ??
    finitePositiveInt(response.headers?.get?.("retry-after"));
  if (direct !== undefined) return direct;
  const header = response.headers?.get?.("retry-after");
  if (header) {
    const date = Date.parse(header);
    if (Number.isFinite(date)) {
      const seconds = Math.ceil((date - Date.now()) / 1000);
      if (seconds > 0) return seconds;
    }
  }
  return undefined;
}

function classifyError(status: number, code: string): PublicClientErrorCategory {
  const normalized = code.toUpperCase();
  if (
    status === 401 ||
    normalized === "VISITOR_TOKEN_EXPIRED" ||
    normalized === "INVALID_VISITOR_TOKEN" ||
    normalized === "VISITOR_TOKEN_REVOKED"
  ) {
    return "expired";
  }
  if (
    status === 503 ||
    normalized === "CHANNEL_PAUSED" ||
    normalized === "AGENT_NOT_DEPLOYED" ||
    normalized === "CHANNEL_UNAVAILABLE" ||
    normalized === "AGENT_PAUSED" ||
    normalized === "WEBSITE_PAUSED" ||
    normalized === "CHANNEL_DISABLED" ||
    (normalized.includes("ORIGIN_") && (status === 403 || status === 0))
  ) {
    return "unavailable";
  }
  if (
    normalized.includes("SPEND") ||
    normalized.includes("QUOTA") ||
    normalized.includes("CREDIT") ||
    normalized.includes("BUDGET") ||
    normalized.includes("USAGE_LIMIT") ||
    normalized.includes("MESSAGE_LIMIT") ||
    normalized.includes("VISITOR_MESSAGE") ||
    normalized.includes("MAX_MESSAGES") ||
    normalized.includes("CONVERSATION_LIMIT") ||
    normalized.includes("MESSAGE_COUNT") ||
    normalized.includes("CONCURRENT_RUN")
  ) {
    return "limit";
  }
  if (status === 429 || normalized.includes("RATE_LIMIT") || normalized.includes("TOO_MANY")) {
    return "rate";
  }
  return "error";
}

function isCursorExpired(status: number, code: string): boolean {
  const normalized = code.toUpperCase();
  return (
    status === 410 ||
    normalized === "STREAM_CURSOR_EXPIRED" ||
    normalized === "CURSOR_EXPIRED" ||
    (normalized.includes("CURSOR") && normalized.includes("EXPIRED"))
  );
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (isRecord(error) && error.name === "AbortError")
  );
}

function createClientRequestId(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function requirePublicKey(value: unknown): string {
  if (typeof value !== "string" || !PUBLIC_KEY_PATTERN.test(value)) {
    throw new PublicClientError("A valid website public key is required.", {
      status: 0,
      code: "INVALID_PUBLIC_KEY",
      category: "error",
    });
  }
  return value;
}

function normalizeBaseUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new PublicClientError("A base URL is required.", {
      status: 0,
      code: "INVALID_BASE_URL",
      category: "error",
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new PublicClientError("The base URL is invalid.", {
      status: 0,
      code: "INVALID_BASE_URL",
      category: "error",
    });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new PublicClientError("The base URL must use HTTP or HTTPS.", {
      status: 0,
      code: "INVALID_BASE_URL",
      category: "error",
    });
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new PublicClientError("The base URL must not include credentials, query or fragment.", {
      status: 0,
      code: "INVALID_BASE_URL",
      category: "error",
    });
  }
  return parsed.href.replace(/\/+$/, "");
}

function normalizeSession(value: unknown): PublicVisitorSession | null {
  if (!isRecord(value)) return null;
  const sessionId = nonEmptyString(value.sessionId);
  const visitorToken = nonEmptyString(value.visitorToken);
  if (!sessionId || !visitorToken || !VISITOR_TOKEN_PATTERN.test(visitorToken)) {
    throw new PublicClientError("Stored visitor session credentials are invalid.", {
      status: 0,
      code: "INVALID_VISITOR_SESSION",
      category: "error",
    });
  }
  const expiresAt = nonEmptyString(value.expiresAt) ?? null;
  const cursor =
    nonEmptyString(value.cursor) ??
    (typeof value.cursor === "number" ? String(value.cursor) : null);
  return { sessionId, visitorToken, expiresAt, cursor };
}

function normalizeConfig(payload: unknown): PublicWebsiteConfig {
  const raw = isRecord(payload) ? payload : {};
  const nested = isRecord(raw.config) ? raw.config : {};
  const source = { ...nested, ...raw };
  const appearance = isRecord(source.appearance)
    ? (source.appearance as PublicWebsiteAppearance)
    : ({} as PublicWebsiteAppearance);
  const paused =
    source.paused === true ||
    source.status === "paused" ||
    source.state === "paused" ||
    source.reason === "CHANNEL_PAUSED";
  const reason = typeof source.reason === "string" ? source.reason : null;
  const available =
    typeof source.available === "boolean"
      ? source.available
      : typeof source.enabled === "boolean"
        ? source.enabled
        : !paused &&
          !["CHANNEL_PAUSED", "AGENT_NOT_DEPLOYED", "CHANNEL_UNAVAILABLE", "WEBSITE_PAUSED"].includes(
            reason ?? "",
          );
  const rawLimits = isRecord(source.limits) ? source.limits : {};
  const limits: PublicWebsiteLimits = {};
  for (const key of [
    "maxMessageChars",
    "maxVisitorMessagesPerConversation",
    "requestsPerMinutePerIp",
    "requestsPerMinutePerKey",
    "maxConcurrentRuns",
  ] as const) {
    const value = rawLimits[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      limits[key] = value;
    }
  }
  if (rawLimits.monthlySpendCapUsd === null || typeof rawLimits.monthlySpendCapUsd === "number") {
    limits.monthlySpendCapUsd = rawLimits.monthlySpendCapUsd;
  }
  return { appearance, available, paused, reason, limits };
}

function normalizeHistoryMessage(value: unknown): PublicHistoryMessage | undefined {
  if (!isRecord(value)) return undefined;
  const role = value.role === "user" || value.role === "assistant" ? value.role : undefined;
  if (!role) return undefined;
  const id = nonEmptyString(value.id) ?? nonEmptyString(value.messageId);
  if (!id || typeof value.content !== "string") return undefined;
  const rawSequence = value.sequence;
  const sequence =
    typeof rawSequence === "number" && Number.isFinite(rawSequence)
      ? rawSequence
      : typeof rawSequence === "string" && /^\d+$/.test(rawSequence)
        ? Number(rawSequence)
        : 0;
  const createdAt = typeof value.createdAt === "string" ? value.createdAt : "";
  const runId = nonEmptyString(value.runId) ?? null;
  return { id, role, content: value.content, sequence, createdAt, runId };
}

function normalizeHistoryPage(payload: unknown): PublicHistoryPage {
  const raw = isRecord(payload) ? payload : {};
  const list = Array.isArray(raw.messages)
    ? raw.messages
    : Array.isArray(raw.items)
      ? raw.items
      : [];
  const messages = list
    .map(normalizeHistoryMessage)
    .filter((message): message is PublicHistoryMessage => message !== undefined);
  const rawCursor = raw.nextCursor ?? raw.next ?? raw.cursor ?? null;
  const nextCursor =
    typeof rawCursor === "string" && rawCursor
      ? rawCursor
      : typeof rawCursor === "number"
        ? String(rawCursor)
        : null;
  return { messages, hasMore: raw.hasMore === true, nextCursor };
}

function normalizeActiveRun(value: unknown): PublicActiveRun | null {
  if (!isRecord(value)) return null;
  const id = nonEmptyString(value.id) ?? nonEmptyString(value.runId) ?? null;
  return {
    id,
    runId: nonEmptyString(value.runId) ?? id,
    status: nonEmptyString(value.status) ?? "working",
    startedAt:
      nonEmptyString(value.startedAt) ??
      nonEmptyString(value.createdAt) ??
      null,
  };
}

function normalizeSessionSnapshot(
  payload: unknown,
  sessionId: string,
): PublicSessionSnapshot {
  const raw = isRecord(payload) ? payload : {};
  const session = isRecord(raw.session) ? raw.session : {};
  const status =
    nonEmptyString(session.status) ??
    nonEmptyString(raw.status) ??
    nonEmptyString(raw.state) ??
    "active";
  const activeRun = normalizeActiveRun(raw.activeRun ?? session.activeRun);
  const rawCursor =
    raw.cursor ??
    raw.streamCursor ??
    raw.lastEventId ??
    session.cursor ??
    session.streamCursor ??
    null;
  const cursor =
    typeof rawCursor === "string" && rawCursor
      ? rawCursor
      : typeof rawCursor === "number"
        ? String(rawCursor)
        : null;
  const expiresAt =
    nonEmptyString(raw.expiresAt) ?? nonEmptyString(session.expiresAt) ?? null;
  return { sessionId, status, activeRun, cursor, expiresAt };
}

function normalizeStartResult(payload: unknown): PublicStartSessionResult {
  const raw = isRecord(payload) ? payload : {};
  const session = isRecord(raw.session) ? raw.session : {};
  const sessionId =
    nonEmptyString(raw.sessionId) ?? nonEmptyString(session.id) ?? nonEmptyString(raw.id);
  const visitorToken =
    nonEmptyString(raw.visitorToken) ?? nonEmptyString(session.visitorToken);
  if (!sessionId || !visitorToken || !VISITOR_TOKEN_PATTERN.test(visitorToken)) {
    throw new PublicClientError("Server returned invalid session credentials.", {
      status: 502,
      code: "INVALID_RESPONSE",
      category: "error",
      retryable: false,
    });
  }
  const expiresAt =
    nonEmptyString(raw.expiresAt) ?? nonEmptyString(session.expiresAt) ?? null;
  const rawCursor = raw.cursor ?? session.cursor ?? null;
  const cursor =
    typeof rawCursor === "string" && rawCursor
      ? rawCursor
      : typeof rawCursor === "number"
        ? String(rawCursor)
        : null;
  return { sessionId, visitorToken, expiresAt, cursor };
}

function normalizeSendResult(
  payload: unknown,
  clientRequestId: string,
): PublicSendMessageResult {
  const raw = isRecord(payload) ? payload : {};
  const runId =
    nonEmptyString(raw.runId) ??
    nonEmptyString(raw.run?.id) ??
    nonEmptyString(raw.run?.runId);
  if (!runId) {
    throw new PublicClientError("Server returned an invalid send response.", {
      status: 502,
      code: "INVALID_RESPONSE",
      category: "error",
      retryable: false,
    });
  }
  const messageId =
    nonEmptyString(raw.messageId) ??
    nonEmptyString(raw.message?.id) ??
    null;
  return { runId, messageId, clientRequestId };
}

function parseSseBlock(block: string): {
  id: string;
  event: string;
  data: string;
  retry?: number;
} | null {
  let id = "";
  let event = "";
  let retry: number | undefined;
  const dataLines: string[] = [];
  for (const line of block.split(/\r\n|\n|\r/)) {
    if (!line || line.startsWith(":")) continue;
    const separator = line.indexOf(":");
    const field = separator < 0 ? line : line.slice(0, separator);
    let value = separator < 0 ? "" : line.slice(separator + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "id") id = value.trim();
    else if (field === "event") event = value.trim();
    else if (field === "data") dataLines.push(value);
    else if (field === "retry") {
      const parsed = Number(value.trim());
      if (Number.isFinite(parsed) && parsed >= 0) retry = parsed;
    }
  }
  if (!id && !event && dataLines.length === 0) return null;
  return { id, event, data: dataLines.join("\n"), ...(retry !== undefined ? { retry } : {}) };
}

function normalizePublicEvent(
  sseId: string,
  sseEvent: string,
  rawData: string,
): PublicRunEvent | { resync: string } | undefined {
  let parsed: unknown;
  try {
    parsed = rawData ? JSON.parse(rawData) : {};
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const eventName = sseEvent || (typeof parsed.type === "string" ? parsed.type : "");
  if (eventName === "resync" || eventName === "cursor.reset") {
    return {
      resync:
        typeof parsed.reason === "string" && parsed.reason
          ? parsed.reason
          : eventName === "resync"
            ? "resync"
            : eventName,
    };
  }
  const type = PUBLIC_RUN_EVENT_TYPE_SET.has(eventName)
    ? (eventName as PublicRunEventType)
    : undefined;
  if (!type) return undefined;
  const data = isRecord(parsed.data) ? parsed.data : parsed;
  const id = nonEmptyString(sseId) ?? nonEmptyString(parsed.id) ?? nonEmptyString(data.id) ?? "";
  const createdAt =
    nonEmptyString(parsed.createdAt) ??
    nonEmptyString(data.createdAt) ??
    "";
  const runId = nonEmptyString(parsed.runId) ?? nonEmptyString(data.runId);
  if (!runId) return undefined;
  const turnValue = data.turn;
  const turn =
    typeof turnValue === "number" && Number.isFinite(turnValue) && turnValue >= 0
      ? Math.trunc(turnValue)
      : typeof turnValue === "string" && /^\d+$/.test(turnValue)
        ? Number(turnValue)
        : undefined;
  const messageId = nonEmptyString(data.messageId);

  switch (type) {
    case "text.delta": {
      if (typeof data.delta !== "string") return undefined;
      const delta =
        data.delta.length > MAX_PUBLIC_DELTA_CHARS
          ? data.delta.slice(0, MAX_PUBLIC_DELTA_CHARS)
          : data.delta;
      return {
        id,
        type,
        data: {
          runId,
          delta,
          ...(messageId ? { messageId } : {}),
          ...(turn !== undefined ? { turn } : {}),
        },
        createdAt,
      };
    }
    case "message.completed": {
      if (typeof data.content !== "string") return undefined;
      return {
        id,
        type,
        data: {
          runId,
          content: data.content,
          ...(messageId ? { messageId } : {}),
          ...(turn !== undefined ? { turn } : {}),
        },
        createdAt,
      };
    }
    case "run.completed": {
      const finishReason =
        typeof data.finishReason === "string" && RUN_FINISH_REASONS.has(data.finishReason)
          ? data.finishReason
          : undefined;
      return {
        id,
        type,
        data: { runId, ...(finishReason ? { finishReason } : {}) },
        createdAt,
      };
    }
    case "run.failed": {
      const code =
        typeof data.code === "string" && PUBLIC_ERROR_CODES.has(data.code)
          ? data.code
          : undefined;
      return {
        id,
        type,
        data: {
          runId,
          ...(code ? { code } : {}),
          message: PUBLIC_ERROR_MESSAGE,
        },
        createdAt,
      };
    }
  }
}

function isExpiredForSession(status: number, category: PublicClientErrorCategory): boolean {
  return category === "expired" || status === 401 || status === 404;
}

/**
 * Create a browser-safe public website conversation client.
 *
 * Management API keys are deliberately not part of the options and are
 * rejected if passed at runtime.
 */
export function createPublicWebsiteClient(
  options: PublicClientOptions,
): PublicWebsiteClient {
  if (!isRecord(options)) {
    throw new PublicClientError("Client options are required.", {
      code: "INVALID_OPTIONS",
    });
  }
  if ((options as unknown as Record<string, unknown>).apiKey !== undefined) {
    throw new PublicClientError(
      "Management API keys are not accepted by the public website client.",
      { code: "API_KEY_NOT_ACCEPTED", status: 0 },
    );
  }
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const publicKey = requirePublicKey(options.publicKey);
  const workspaceBase = `${baseUrl}/v1/public/widgets/${encodeURIComponent(publicKey)}`;
  const fetchImpl = options.fetchImpl ?? fetch;
  if (typeof fetchImpl !== "function") {
    throw new PublicClientError("A fetch implementation is required.", {
      code: "FETCH_UNAVAILABLE",
    });
  }
  let currentSession: PublicVisitorSession | null = options.session
    ? normalizeSession(options.session)
    : null;

  function clearSession(): void {
    currentSession = null;
  }

  function requireSession(): PublicVisitorSession {
    if (!currentSession) {
      throw new PublicClientError("Start or resume a chat session first.", {
        status: 401,
        code: "VISITOR_SESSION_REQUIRED",
        category: "expired",
      });
    }
    if (currentSession.expiresAt) {
      const expiresAt = Date.parse(currentSession.expiresAt);
      if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
        currentSession = null;
        throw new PublicClientError("The visitor session token has expired.", {
          status: 401,
          code: "VISITOR_TOKEN_EXPIRED",
          category: "expired",
        });
      }
    }
    return currentSession;
  }

  function updateSession(patch: Partial<PublicVisitorSession>): void {
    if (!currentSession) return;
    currentSession = { ...currentSession, ...patch };
  }

  async function readJson(response: Response): Promise<Record<string, any> | null> {
    try {
      const parsed = await response.json();
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function errorFromResponse(
    response: Response,
    payload: Record<string, any> | null,
  ): PublicClientError {
    const source = isRecord(payload?.error) ? payload!.error : payload ?? {};
    const code = nonEmptyString(source.code) ?? `HTTP_${response.status}`;
    const message =
      nonEmptyString(source.message) ??
      (response.status === 403
        ? "Request origin is not allowed."
        : response.status === 429
          ? "Too many requests. Please try again shortly."
          : `Request failed with status ${response.status}.`);
    const category = classifyError(response.status, code);
    return new PublicClientError(message, {
      status: response.status,
      code,
      category,
      retryAfter: parseRetryAfter(response, payload),
      requestId: nonEmptyString(source.requestId),
      fieldPath: nonEmptyString(source.fieldPath),
      retryable: typeof source.retryable === "boolean" ? source.retryable : undefined,
    });
  }

  function networkError(cause: unknown): PublicClientError {
    const message = "Network request failed. Check your connection and try again.";
    const error = new PublicClientError(message, {
      status: 0,
      code: "NETWORK_ERROR",
      category: "network",
      retryable: true,
    });
    (error as { cause?: unknown }).cause = cause;
    return error;
  }

  async function requestJson(
    method: string,
    path: string,
    options: {
      body?: unknown;
      auth?: boolean;
      signal?: AbortSignal;
      clearOnExpiry?: boolean;
    } = {},
  ): Promise<Record<string, any>> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (options.auth) {
      const session = requireSession();
      headers.authorization = `Bearer ${session.visitorToken}`;
    }
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    let response: Response;
    try {
      response = await fetchImpl(`${workspaceBase}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        credentials: "omit",
        cache: "no-store",
        signal: options.signal,
      });
    } catch (cause) {
      if (isAbortError(cause) || options.signal?.aborted) throw cause;
      throw networkError(cause);
    }
    const payload = await readJson(response);
    if (!response.ok) {
      const error = errorFromResponse(response, payload);
      if (
        options.auth &&
        options.clearOnExpiry !== false &&
        isExpiredForSession(error.status, error.category)
      ) {
        clearSession();
      }
      throw error;
    }
    if (!payload) {
      throw new PublicClientError("Server returned an invalid response.", {
        status: response.status,
        code: "INVALID_RESPONSE",
        category: "error",
        retryable: false,
      });
    }
    return payload;
  }

  async function getConfig(options: PublicRequestOptions = {}): Promise<PublicWebsiteConfig> {
    const payload = await requestJson("GET", "/config", { signal: options.signal });
    return normalizeConfig(payload);
  }

  async function startSession(
    options: PublicRequestOptions = {},
  ): Promise<PublicStartSessionResult> {
    const payload = await requestJson("POST", "/sessions", {
      body: {},
      signal: options.signal,
    });
    const started = normalizeStartResult(payload);
    currentSession = {
      sessionId: started.sessionId,
      visitorToken: started.visitorToken,
      expiresAt: started.expiresAt,
      cursor: started.cursor,
    };
    return { ...started };
  }

  async function resumeSession(
    options: PublicRequestOptions = {},
  ): Promise<PublicSessionSnapshot> {
    const session = requireSession();
    const payload = await requestJson(
      "GET",
      `/sessions/${encodeURIComponent(session.sessionId)}`,
      { auth: true, signal: options.signal },
    );
    const snapshot = normalizeSessionSnapshot(payload, session.sessionId);
    updateSession({
      ...(snapshot.expiresAt ? { expiresAt: snapshot.expiresAt } : {}),
      ...(snapshot.cursor ? { cursor: snapshot.cursor } : {}),
    });
    return snapshot;
  }

  async function getHistory(
    options: PublicHistoryOptions = {},
  ): Promise<PublicHistoryPage> {
    const session = requireSession();
    const params = new URLSearchParams();
    const before = options.before ?? options.cursor;
    const hasBefore = before !== undefined && before !== null && before !== "";
    const after = options.after;
    const hasAfter = after !== undefined && after !== null && after !== "";
    if (hasBefore && hasAfter) {
      throw new PublicClientError("Use either before/cursor or after, not both.", {
        status: 0,
        code: "INVALID_CURSOR",
        category: "error",
        fieldPath: "cursor",
      });
    }
    if (hasBefore) params.set("before", String(before));
    if (hasAfter) params.set("after", String(after));
    if (options.limit !== undefined) {
      if (!Number.isInteger(options.limit) || options.limit < 1) {
        throw new PublicClientError("limit must be a positive integer.", {
          status: 0,
          code: "INVALID_REQUEST",
          category: "error",
          fieldPath: "limit",
        });
      }
      params.set("limit", String(options.limit));
    }
    const query = params.toString();
    const payload = await requestJson(
      "GET",
      `/sessions/${encodeURIComponent(session.sessionId)}/messages${query ? `?${query}` : ""}`,
      { auth: true, signal: options.signal },
    );
    return normalizeHistoryPage(payload);
  }

  async function sendMessage(
    input: string | PublicSendMessageInput,
    options: PublicSendMessageOptions = {},
  ): Promise<PublicSendMessageResult> {
    const session = requireSession();
    const text = typeof input === "string" ? input : input?.text;
    if (typeof text !== "string" || !text.trim()) {
      throw new PublicClientError("Message text is required.", {
        status: 0,
        code: "INVALID_REQUEST",
        category: "error",
        fieldPath: "text",
      });
    }
    const clientRequestId =
      nonEmptyString(options.clientRequestId) ??
      (typeof input === "object" && input ? nonEmptyString(input.clientRequestId) : undefined) ??
      createClientRequestId();
    const payload = await requestJson(
      "POST",
      `/sessions/${encodeURIComponent(session.sessionId)}/messages`,
      {
        auth: true,
        body: { text, clientRequestId },
        signal: options.signal,
      },
    );
    return normalizeSendResult(payload, clientRequestId);
  }

  function streamEvents(handlers: PublicEventStreamHandlers = {}): PublicEventStreamHandle {
    const session = requireSession();
    const sessionId = session.sessionId;
    const visitorToken = session.visitorToken;
    let lastEventId: string | null =
      handlers.lastEventId !== undefined && handlers.lastEventId !== null
        ? String(handlers.lastEventId)
        : session.cursor ?? null;
    if (lastEventId === "") lastEventId = null;
    let closed = false;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const controller = new AbortController();
    const external = handlers.signal;
    const streamPath = `/sessions/${encodeURIComponent(sessionId)}/events/stream`;

    const close = (): void => {
      if (closed) return;
      closed = true;
      controller.abort();
      external?.removeEventListener("abort", close);
      if (activeReader) {
        void activeReader.cancel().catch(() => undefined);
      }
    };
    if (external) {
      if (external.aborted) close();
      else external.addEventListener("abort", close, { once: true });
    }

    const seen = new Set<string>();
    const seenOrder: string[] = [];
    let lastNumericId: number | null = null;
    let retryMs = handlers.retryMs !== undefined ? Math.max(0, handlers.retryMs) : 1000;

    const rememberId = (id: string): boolean => {
      if (!id) return false;
      if (seen.has(id)) return true;
      if (/^\d+$/.test(id)) {
        const numeric = Number(id);
        if (lastNumericId !== null && numeric <= lastNumericId) return true;
        if (lastNumericId === null || numeric > lastNumericId) lastNumericId = numeric;
      }
      seen.add(id);
      seenOrder.push(id);
      if (seenOrder.length > 1000) {
        const oldest = seenOrder.shift();
        if (oldest) seen.delete(oldest);
      }
      return false;
    };

    const resetCursor = (): void => {
      // Reconnect from the beginning after an expired cursor, but keep the
      // bounded delivered-id set so replayed events are never delivered twice.
      lastEventId = null;
      lastNumericId = null;
      updateSession({ cursor: null });
    };

    const setCursor = (id: string): void => {
      lastEventId = id;
      updateSession({ cursor: id });
    };

    const invokeResync = async (reason: string): Promise<void> => {
      try {
        await handlers.onResync?.({ reason });
      } catch {
        // Resync callbacks must not break reconnect.
      }
    };

    const abortableSleep = (ms: number): Promise<boolean> =>
      new Promise((resolve) => {
        if (closed || controller.signal.aborted) {
          resolve(false);
          return;
        }
        const timer = setTimeout(() => {
          controller.signal.removeEventListener("abort", onAbort);
          resolve(!closed);
        }, ms);
        const onAbort = (): void => {
          clearTimeout(timer);
          resolve(false);
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
      });

    async function consume(
      body: ReadableStream<Uint8Array>,
      state: { retryMs: number },
    ): Promise<void> {
      const reader = body.getReader();
      activeReader = reader;
      const decoder = new TextDecoder();
      let buffer = "";
      const boundaryPattern = /\r\n\r\n|\n\n|\r\r/;
      const handleBlock = async (block: string): Promise<void> => {
        if (closed) return;
        const parsedBlock = parseSseBlock(block);
        if (!parsedBlock) return;
        if (parsedBlock.retry !== undefined) {
          state.retryMs = parsedBlock.retry;
          retryMs = parsedBlock.retry;
        }
        if (!parsedBlock.data && !parsedBlock.event && !parsedBlock.id) return;
        const normalized = normalizePublicEvent(
          parsedBlock.id,
          parsedBlock.event,
          parsedBlock.data,
        );
        if (!normalized) return;
        if ("resync" in normalized) {
          resetCursor();
          await invokeResync(normalized.resync);
          return;
        }
        const id = normalized.id || parsedBlock.id;
        if (id && rememberId(id)) return;
        if (id) {
          setCursor(id);
        }
        handlers.onEvent?.(normalized);
      };
      try {
        for (;;) {
          if (closed) return;
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          for (;;) {
            const match = boundaryPattern.exec(buffer);
            if (!match || match.index === undefined) break;
            const block = buffer.slice(0, match.index);
            buffer = buffer.slice(match.index + match[0].length);
            await handleBlock(block);
            if (closed) return;
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) await handleBlock(buffer);
      } finally {
        if (activeReader === reader) activeReader = null;
        try {
          reader.releaseLock();
        } catch {
          // Ignore reader release errors on already-cancelled streams.
        }
      }
    }

    const done = (async () => {
      let failures = 0;
      const maxReconnects = handlers.maxReconnects ?? 5;
      const autoReconnect = handlers.autoReconnect !== false;
      while (!closed) {
        try {
          const headers: Record<string, string> = {
            accept: "text/event-stream",
            authorization: `Bearer ${visitorToken}`,
          };
          if (lastEventId) headers["last-event-id"] = lastEventId;
          const url = `${workspaceBase}${streamPath}${
            lastEventId ? `?after=${encodeURIComponent(lastEventId)}` : ""
          }`;
          const response = await fetchImpl(url, {
            method: "GET",
            headers,
            credentials: "omit",
            cache: "no-store",
            signal: controller.signal,
          });
          if (!response.ok) {
            const payload = await readJson(response);
            const error = errorFromResponse(response, payload);
            if (closed) return;
            if (isCursorExpired(error.status, error.code)) {
              resetCursor();
              await invokeResync("cursor_expired");
              if (closed) return;
              continue;
            }
            if (isExpiredForSession(error.status, error.category)) {
              clearSession();
              handlers.onClose?.({ reason: "session_expired", error });
              return;
            }
            if (error.category === "unavailable") {
              handlers.onClose?.({ reason: "unavailable", error });
              return;
            }
            throw error;
          }
          if (!response.body) {
            throw new PublicClientError("Stream response body is unavailable.", {
              status: 0,
              code: "NETWORK_ERROR",
              category: "network",
              retryable: true,
            });
          }
          failures = 0;
          const state = { retryMs };
          await consume(response.body, state);
          if (closed) return;
          if (!autoReconnect) {
            handlers.onClose?.({ reason: "ended" });
            return;
          }
        } catch (error) {
          if (closed || controller.signal.aborted) return;
          if (isAbortError(error)) return;
          if (error instanceof PublicClientError) {
            if (error.category === "expired") {
              clearSession();
              handlers.onClose?.({ reason: "session_expired", error });
              return;
            }
            if (error.category === "unavailable") {
              handlers.onClose?.({ reason: "unavailable", error });
              return;
            }
            handlers.onError?.(error);
          } else {
            handlers.onError?.(
              new PublicClientError("Stream connection failed.", {
                status: 0,
                code: "NETWORK_ERROR",
                category: "network",
                retryable: true,
              }),
            );
          }
          failures += 1;
          if (failures > maxReconnects) {
            handlers.onClose?.({ reason: "reconnect_exhausted", error });
            return;
          }
        }
        if (closed) return;
        const delay =
          failures > 0
            ? Math.min(retryMs * 2 ** (failures - 1), 30_000)
            : retryMs;
        if (!(await abortableSleep(delay))) return;
      }
    })();

    return {
      close,
      done,
      get lastEventId() {
        return lastEventId;
      },
    };
  }

  return {
    baseUrl,
    publicKey,
    getSession: () => (currentSession ? { ...currentSession } : null),
    setSession: (session) => {
      currentSession = session === null ? null : normalizeSession(session);
    },
    clearSession,
    getConfig,
    startSession,
    resumeSession,
    getHistory,
    sendMessage,
    streamEvents,
  };
}

/** Short alias for `createPublicWebsiteClient`. */
export const createPublicClient = createPublicWebsiteClient;
