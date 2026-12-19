export interface ApiErrorPayload {
  code?: string;
  message?: string;
  details?: Record<string, unknown>;
  requestId?: string;
}

export class ApiError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;
  requestId?: string;
  retryAfterSeconds?: number;

  constructor(
    status: number,
    code: string,
    message: string,
    options: {
      details?: Record<string, unknown>;
      requestId?: string;
      retryAfterSeconds?: number;
    } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = options.details;
    this.requestId = options.requestId;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

let csrfToken = "";
let unauthorizedHandler: (() => void) | null = null;

export function setCsrfToken(token: string): void {
  csrfToken = token;
}

export function getCsrfToken(): string {
  return csrfToken;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

/** Called by long-lived stream transports when a session is revoked mid-stream. */
export function notifyUnauthorized(): void {
  unauthorizedHandler?.();
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 0) return error.message;
    // Request IDs help support diagnose server failures; client errors (auth,
    // validation, rate limits) should stay readable and action-oriented.
    const suffix = error.requestId && error.status >= 500 ? ` (request ${error.requestId})` : "";
    return `${error.message}${suffix}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
  skipUnauthorizedHandler?: boolean;
  headers?: Record<string, string>;
}

export async function uiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { accept: "application/json", ...(options.headers ?? {}) };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (!["GET", "HEAD"].includes(method) && csrfToken) headers["x-csrf-token"] = csrfToken;
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers,
      credentials: "same-origin",
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
    throw new ApiError(0, "NETWORK_ERROR", "Unable to reach the KasiTek Agents server. Check your connection and retry.");
  }
  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
  }
  if (!response.ok) {
    const envelope =
      payload && typeof payload === "object" && "error" in payload
        ? (payload as { error?: ApiErrorPayload }).error
        : undefined;
    const retryAfter = Number(response.headers.get("retry-after"));
    const error = new ApiError(response.status, envelope?.code ?? `HTTP_${response.status}`, envelope?.message ?? `Request failed with HTTP ${response.status}`, {
      ...(envelope?.details ? { details: envelope.details } : {}),
      ...(envelope?.requestId ? { requestId: envelope.requestId } : {}),
      ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
    });
    if (response.status === 401 && !options.skipUnauthorizedHandler) unauthorizedHandler?.();
    throw error;
  }
  return payload as T;
}

/** Calls the public /v1 API through the same-origin cookie-session adapter. */
export function apiV1<T>(
  method: RequestOptions["method"],
  path: string,
  body?: unknown,
  options: {
    signal?: AbortSignal;
    skipUnauthorizedHandler?: boolean;
    headers?: Record<string, string>;
  } = {},
): Promise<T> {
  const normalized = path.startsWith("/v1/") ? path : `/v1${path.startsWith("/") ? path : `/${path}`}`;
  return uiRequest<T>(`/ui/api${normalized}`, {
    method,
    ...(body !== undefined ? { body } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.skipUnauthorizedHandler ? { skipUnauthorizedHandler: true } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
  });
}

/** Binary uploads through the /ui/api adapter (knowledge upload parts). */
export async function apiV1Binary(
  method: "PUT" | "POST",
  path: string,
  body: Blob | ArrayBuffer | string,
  contentType = "application/octet-stream",
): Promise<unknown> {
  const normalized = path.startsWith("/v1/") ? path : `/v1${path.startsWith("/") ? path : `/${path}`}`;
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": contentType,
  };
  if (csrfToken) headers["x-csrf-token"] = csrfToken;
  let response: Response;
  try {
    response = await fetch(`/ui/api${normalized}`, {
      method,
      headers,
      credentials: "same-origin",
      body,
    });
  } catch {
    throw new ApiError(0, "NETWORK_ERROR", "Unable to reach the KasiTek Agents server. Check your connection and retry.");
  }
  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
  }
  if (!response.ok) {
    const envelope =
      payload && typeof payload === "object" && "error" in payload
        ? (payload as { error?: ApiErrorPayload }).error
        : undefined;
    throw new ApiError(response.status, envelope?.code ?? `HTTP_${response.status}`, envelope?.message ?? `Request failed with HTTP ${response.status}`, {
      ...(envelope?.details ? { details: envelope.details } : {}),
      ...(envelope?.requestId ? { requestId: envelope.requestId } : {}),
    });
  }
  return payload;
}

export function uiEndpoint<T>(
  method: RequestOptions["method"],
  path: string,
  body?: unknown,
  options: { signal?: AbortSignal; skipUnauthorizedHandler?: boolean } = {},
): Promise<T> {
  return uiRequest<T>(path, {
    method,
    ...(body !== undefined ? { body } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.skipUnauthorizedHandler ? { skipUnauthorizedHandler: true } : {}),
  });
}
