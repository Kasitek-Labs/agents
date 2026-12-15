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

export interface EmbeddedBrowserClient {
  /** Create a session on the token's bound deployment (no ids needed). */
  createSession(options?: { model?: string; title?: string }): Promise<BrowserSession>;
  /** Send a user message and await the completed run payload. */
  sendMessage(sessionId: string, content: string): Promise<Record<string, unknown>>;
  getSession(sessionId: string): Promise<Record<string, unknown>>;
  getTranscript(sessionId: string): Promise<Record<string, unknown>>;
  getMe(): Promise<Record<string, unknown>>;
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
  };
}
