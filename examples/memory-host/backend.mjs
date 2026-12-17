// Standalone memory host backend. The only integration surface is the public
// @kasitek/agents-client SDK. It never imports the Memory library, a database
// driver, Agents internals or credentials. The Agents API key resolves only
// from the host process environment.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { AgentServerClient } from "@kasitek/agents-client";

const MAX_BODY_BYTES = 64 * 1024;

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("Body too large"), { status: 413 });
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { status: 400 });
  }
}

function safeFailure(error) {
  const status = typeof error?.status === "number" ? error.status : 502;
  const code = typeof error?.code === "string" ? error.code : "AGENTS_REQUEST_FAILED";
  if (status === 401 || status === 403) return { status: 403, code: "MEMORY_ACCESS_DENIED" };
  if (status === 404) return { status: 404, code: "MEMORY_NOT_VISIBLE" };
  if (status === 412 || status === 409) return { status: 409, code: "MEMORY_VERSION_CONFLICT" };
  if (status === 422) return { status: 422, code: "INVALID_MEMORY_REQUEST" };
  return { status: 502, code };
}

/**
 * @param {{
 *   apiKey: string,
 *   baseUrl: string,
 *   storeId: string,
 *   categoryId: string,
 *   agentId?: string,
 *   memoryPermission: (workspace: { tenantId: string, principalId: string }) => boolean,
 *   resolveSubject: (workspace: { tenantId: string, principalId: string }) => { type: string, id: string } | null
 * }} options
 */
export function startMemoryHost(options) {
  const client = new AgentServerClient({ baseUrl: options.baseUrl, apiKey: options.apiKey });

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        json(res, 200, { ok: true });
        return;
      }
      const workspace = {
        tenantId: String(req.headers["x-workspace-tenant"] ?? "").trim(),
        principalId: String(req.headers["x-workspace-principal"] ?? "").trim(),
      };
      if (!workspace.tenantId || !workspace.principalId) {
        json(res, 401, { error: { code: "WORKSPACE_SESSION_REQUIRED", message: "Sign in to a workspace first." } });
        return;
      }
      if (!options.memoryPermission(workspace)) {
        json(res, 403, { error: { code: "MEMORY_ACCESS_DENIED", message: "Memory controls are not enabled for this user." } });
        return;
      }
      const subject = options.resolveSubject(workspace);
      if (!subject) {
        json(res, 403, { error: { code: "SUBJECT_NOT_AUTHORIZED", message: "No authorized end-user subject for this session." } });
        return;
      }

      if (req.method === "GET" && url.pathname === "/memory") {
        const query = (url.searchParams.get("q") ?? "").trim();
        if (query) {
          const recall = await client.recallMemory(
            {
              storeId: options.storeId,
              subject,
              text: query,
              limit: 10,
              maxTokens: 600,
              ...(options.categoryId ? { categories: [options.categoryId] } : {}),
            },
            { workspaceTenantId: workspace.tenantId },
          );
          json(res, 200, { workspace, subject, mode: "recall", items: recall.items });
          return;
        }
        const page = await client.listMemoryRecords({
          storeId: options.storeId,
          subjectType: subject.type,
          subjectId: subject.id,
          ...(options.categoryId ? { categoryId: options.categoryId } : {}),
          limit: 25,
          workspaceTenantId: workspace.tenantId,
        });
        json(res, 200, { workspace, subject, mode: "list", records: page.records, truncated: page.truncated });
        return;
      }

      const correctionMatch = /^\/memory\/([^/]+)\/correct$/.exec(url.pathname);
      if (req.method === "PATCH" && correctionMatch) {
        const id = decodeURIComponent(correctionMatch[1]);
        const body = await readJson(req);
        if (!body.value || typeof body.expectedVersion !== "string") {
          json(res, 400, { error: { code: "INVALID_REQUEST", message: "value and expectedVersion are required." } });
          return;
        }
        const receipt = await client.correctMemoryRecord(
          id,
          {
            value: body.value,
            source: {
              type: typeof body.sourceType === "string" ? body.sourceType : "host-user-edit",
              id: typeof body.sourceId === "string" ? body.sourceId : `${workspace.principalId}:memory-edit`,
            },
          },
          {
            ifMatch: body.expectedVersion,
            idempotencyKey: String(req.headers["idempotency-key"] ?? `host-correct-${randomUUID()}`),
            workspaceTenantId: workspace.tenantId,
          },
        );
        json(res, 200, { workspace, receipt: receipt.receipt });
        return;
      }

      const forgetMatch = /^\/memory\/([^/]+)$/.exec(url.pathname);
      if (req.method === "DELETE" && forgetMatch) {
        const id = decodeURIComponent(forgetMatch[1]);
        const body = await readJson(req);
        if (typeof body.expectedVersion !== "string") {
          json(res, 400, { error: { code: "INVALID_REQUEST", message: "expectedVersion is required." } });
          return;
        }
        // Recheck the user's subject authorization immediately before deletion.
        const freshSubject = options.resolveSubject(workspace);
        if (!freshSubject) {
          json(res, 403, { error: { code: "SUBJECT_NOT_AUTHORIZED", message: "No authorized end-user subject." } });
          return;
        }
        const forgotten = await client.forgetMemoryRecord(id, {
          ifMatch: body.expectedVersion,
          idempotencyKey: String(req.headers["idempotency-key"] ?? `host-forget-${randomUUID()}`),
          workspaceTenantId: workspace.tenantId,
        });
        const status = await client.getMemoryDeletionStatus(id, { workspaceTenantId: workspace.tenantId });
        json(res, 202, { workspace, receipt: forgotten.receipt, deletion: status.deletion });
        return;
      }

      if (req.method === "POST" && url.pathname === "/session") {
        if (!options.agentId) {
          json(res, 503, { error: { code: "AGENT_NOT_CONFIGURED", message: "AGENT_MEMORY_AGENT_ID is not set." } });
          return;
        }
        const body = await readJson(req);
        const session = await client.createAgentSession(options.agentId, {
          title: "Memory host conversation",
          memorySubject: subject,
          ...(body.temporary === true ? { memoryTemporary: true } : {}),
          workspaceTenantId: workspace.tenantId,
        });
        json(res, 201, {
          sessionId: session.sessionId ?? session.id,
          temporary: body.temporary === true,
          subject,
        });
        return;
      }

      json(res, 404, { error: { code: "NOT_FOUND", message: "Route not found." } });
    } catch (error) {
      const failure = safeFailure(error);
      json(res, failure.status, { error: { code: failure.code, message: "The Agents memory request did not complete." } });
    }
  });
}
