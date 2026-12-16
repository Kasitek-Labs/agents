import { randomUUID } from "node:crypto";
import type { JsonValue } from "@kasitek/runtime";
import type { Database } from "../../db/src/db.js";

/**
 * Frontend tool registrations, invocations and application state (AGT-28).
 *
 * Host clients register tool *schemas* (data only — code can never be
 * registered through the API) and publish versioned, allowlisted state.
 * Invocations are delivered to the client over the session stream, must be
 * acknowledged by invocation ID, and complete with a result receipt that is
 * explicitly non-authoritative: a client result is never a write receipt
 * for the system of record.
 */

export interface FrontendToolRegistrationInput {
  tenantId: string;
  principalId: string;
  audience: string;
  deploymentId: string | null;
  tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
  stateKeys: Array<{ key: string; versions?: number[] }>;
}

export class FrontendToolError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const TOOL_FIELDS = new Set(["name", "description", "inputSchema"]);
const STATE_KEY_FIELDS = new Set(["key", "versions"]);
const REGISTRATION_FIELDS = new Set(["audience", "deploymentId", "tools", "stateKeys"]);
const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

export interface ValidatedFrontendRegistration {
  audience: string;
  deploymentId: string | null;
  tools: FrontendToolRegistrationInput["tools"];
  stateKeys: FrontendToolRegistrationInput["stateKeys"];
}

/** Strict registration validation: unknown properties (incl. code) fail closed. */
export function validateFrontendRegistration(raw: unknown): ValidatedFrontendRegistration {
  const fail = (message: string, fieldPath?: string): never => {
    throw Object.assign(new FrontendToolError(400, "INVALID_FRONTEND_REGISTRATION", message), { fieldPath });
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("registration must be an object");
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (!REGISTRATION_FIELDS.has(key)) fail(`unsupported registration property "${key}"`, key);
  }
  const audience = typeof body.audience === "string" ? body.audience.trim() : "";
  if (!audience) fail("audience is required", "audience");
  if (body.deploymentId !== undefined && body.deploymentId !== null && typeof body.deploymentId !== "string") {
    fail("deploymentId must be a string or null", "deploymentId");
  }
  const toolsRaw: unknown[] = Array.isArray(body.tools) ? body.tools : body.tools === undefined ? [] : fail("tools must be an array", "tools");
  const tools: FrontendToolRegistrationInput["tools"] = [];
  const seenNames = new Set<string>();
  toolsRaw.forEach((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail(`tools[${index}] must be an object`, `tools/${index}`);
    const tool = entry as Record<string, unknown>;
    for (const key of Object.keys(tool)) {
      if (!TOOL_FIELDS.has(key)) {
        fail(`unsupported tool property "${key}" — clients register schemas, not code`, `tools/${index}/${key}`);
      }
    }
    const name: unknown = tool.name;
    if (typeof name !== "string" || !NAME_PATTERN.test(name)) fail(`tools[${index}].name must be a logical slug`, `tools/${index}/name`);
    const toolName = name as string;
    if (seenNames.has(toolName)) fail(`duplicate tool name "${toolName}"`, `tools/${index}/name`);
    seenNames.add(toolName);
    if (tool.description !== undefined && typeof tool.description !== "string") fail(`tools[${index}].description must be a string`, `tools/${index}/description`);
    if (
      tool.inputSchema !== undefined &&
      (typeof tool.inputSchema !== "object" || tool.inputSchema === null || Array.isArray(tool.inputSchema))
    ) {
      fail(`tools[${index}].inputSchema must be an object`, `tools/${index}/inputSchema`);
    }
    tools.push({
      name: toolName,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      ...(tool.inputSchema ? { inputSchema: tool.inputSchema as Record<string, unknown> } : {}),
    });
  });
  const stateKeysRaw: unknown[] = Array.isArray(body.stateKeys)
    ? body.stateKeys
    : body.stateKeys === undefined
      ? []
      : fail("stateKeys must be an array", "stateKeys");
  const stateKeys: FrontendToolRegistrationInput["stateKeys"] = [];
  stateKeysRaw.forEach((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail(`stateKeys[${index}] must be an object`, `stateKeys/${index}`);
    const item = entry as Record<string, unknown>;
    for (const key of Object.keys(item)) {
      if (!STATE_KEY_FIELDS.has(key)) fail(`unsupported state key property "${key}"`, `stateKeys/${index}/${key}`);
    }
    const keyValue: unknown = item.key;
    if (typeof keyValue !== "string" || !keyValue.trim()) fail(`stateKeys[${index}].key is required`, `stateKeys/${index}/key`);
    const stateKey = keyValue as string;
    let versions: number[] | undefined;
    if (item.versions !== undefined) {
      if (
        !Array.isArray(item.versions) ||
        item.versions.length === 0 ||
        item.versions.some((v) => typeof v !== "number" || !Number.isInteger(v) || v < 1)
      ) {
        fail(`stateKeys[${index}].versions must be a non-empty array of positive integers`, `stateKeys/${index}/versions`);
      }
      versions = [...new Set(item.versions as number[])].sort((a, b) => a - b);
    }
    stateKeys.push({ key: stateKey, ...(versions ? { versions } : {}) });
  });
  return {
    audience,
    deploymentId: typeof body.deploymentId === "string" ? body.deploymentId : null,
    tools,
    stateKeys,
  };
}

export async function upsertFrontendRegistration(
  db: Database,
  input: FrontendToolRegistrationInput,
): Promise<Record<string, unknown>> {
  const existing = await db.one<{ id: string }>(
    `select id from frontend_tool_registrations
     where tenant_id = $1 and principal_id = $2 and audience = $3 and deployment_id is not distinct from $4`,
    [input.tenantId, input.principalId, input.audience, input.deploymentId],
  );
  if (existing) {
    const updated = await db.one<Record<string, unknown>>(
      `update frontend_tool_registrations set tools = $2::jsonb, state_keys = $3::jsonb, updated_at = now()
       where id = $1 returning *`,
      [existing.id, JSON.stringify(input.tools), JSON.stringify(input.stateKeys)],
    );
    return updated!;
  }
  const inserted = await db.one<Record<string, unknown>>(
    `insert into frontend_tool_registrations(id, tenant_id, principal_id, audience, deployment_id, tools, state_keys)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb) returning *`,
    [
      randomUUID(),
      input.tenantId,
      input.principalId,
      input.audience,
      input.deploymentId,
      JSON.stringify(input.tools),
      JSON.stringify(input.stateKeys),
    ],
  );
  return inserted!;
}

export async function findFrontendRegistration(
  db: Database,
  input: { tenantId: string; principalId: string; deploymentId: string | null },
): Promise<Record<string, unknown> | undefined> {
  const row = await db.one<Record<string, unknown>>(
    `select * from frontend_tool_registrations
     where tenant_id = $1 and principal_id = $2
       and (deployment_id is null or deployment_id = $3)
     order by (deployment_id is not null) desc, updated_at desc limit 1`,
    [input.tenantId, input.principalId, input.deploymentId],
  );
  return row ?? undefined;
}

export async function createFrontendInvocation(
  db: Database,
  input: {
    tenantId: string;
    principalId: string;
    audience: string | null;
    sessionId: string | null;
    runId: string | null;
    deploymentId: string | null;
    toolName: string;
    arguments: unknown;
  },
): Promise<Record<string, unknown>> {
  const id = randomUUID();
  const inserted = await db.one<Record<string, unknown>>(
    `insert into frontend_tool_invocations(
       id, tenant_id, principal_id, audience, session_id, run_id, deployment_id, tool_name, arguments
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb) returning *`,
    [
      id,
      input.tenantId,
      input.principalId,
      input.audience,
      input.sessionId,
      input.runId,
      input.deploymentId,
      input.toolName,
      JSON.stringify(input.arguments ?? {}),
    ],
  );
  if (input.sessionId && input.runId) {
    await db.query(
      `insert into run_events(tenant_id, run_id, session_id, type, data)
       values ($1, $2, $3, 'frontend.tool.invocation', $4::jsonb)`,
      [
        input.tenantId,
        input.runId,
        input.sessionId,
        JSON.stringify({ invocationId: id, toolName: input.toolName, arguments: input.arguments ?? {} }),
      ],
    );
  }
  return inserted!;
}

export function invocationReceipt(row: Record<string, unknown>): Record<string, unknown> {
  return {
    invocationId: row.id,
    toolName: row.tool_name,
    status: row.status,
    // A client result is never an authoritative write receipt (AGT-28).
    authoritative: false,
    result: row.result ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    ackedAt: row.acked_at instanceof Date ? row.acked_at.toISOString() : (row.acked_at ?? null),
    completedAt: row.completed_at instanceof Date ? row.completed_at.toISOString() : (row.completed_at ?? null),
  };
}

export async function ackFrontendInvocation(
  db: Database,
  input: { tenantId: string; invocationId: string },
): Promise<Record<string, unknown>> {
  const row = await db.one<Record<string, unknown>>(
    `select * from frontend_tool_invocations where id = $1 and tenant_id = $2`,
    [input.invocationId, input.tenantId],
  );
  if (!row) throw new FrontendToolError(404, "NOT_FOUND", "frontend tool invocation not found");
  if (row.status === "pending") {
    const updated = await db.one<Record<string, unknown>>(
      `update frontend_tool_invocations set status = 'acked', acked_at = now() where id = $1 returning *`,
      [input.invocationId],
    );
    return updated!;
  }
  return row;
}

export async function completeFrontendInvocation(
  db: Database,
  input: {
    tenantId: string;
    invocationId: string;
    status: "completed" | "unsupported" | "error";
    output?: unknown;
    error?: string;
  },
): Promise<Record<string, unknown>> {
  const row = await db.one<Record<string, unknown>>(
    `select * from frontend_tool_invocations where id = $1 and tenant_id = $2`,
    [input.invocationId, input.tenantId],
  );
  if (!row) throw new FrontendToolError(404, "NOT_FOUND", "frontend tool invocation not found");
  // Idempotent completion: a duplicate result returns the stored receipt
  // without changing state or re-executing anything client-side.
  if (["completed", "unsupported", "error"].includes(String(row.status))) return row;
  if (row.status === "pending") {
    throw new FrontendToolError(409, "INVOCATION_NOT_ACKNOWLEDGED", "invocation must be acknowledged by invocation ID before posting a result");
  }
  if (row.status === "expired") {
    throw new FrontendToolError(409, "INVOCATION_EXPIRED", "invocation has expired");
  }
  const updated = await db.one<Record<string, unknown>>(
    `update frontend_tool_invocations
     set status = $2, result = $3::jsonb, completed_at = now()
     where id = $1 and status = 'acked' returning *`,
    [
      input.invocationId,
      input.status,
      JSON.stringify({
        ...(input.output !== undefined ? { output: input.output } : {}),
        ...(input.error ? { error: input.error } : {}),
        authoritative: false,
      }),
    ],
  );
  return updated ?? row;
}

export async function publishAppState(
  db: Database,
  input: { tenantId: string; principalId: string; audience: string; key: string; value: unknown; version: number },
): Promise<Record<string, unknown>> {
  const registration = await db.one<{ state_keys: Array<{ key: string; versions?: number[] }> }>(
    `select state_keys from frontend_tool_registrations
     where tenant_id = $1 and principal_id = $2 and audience = $3
     order by updated_at desc limit 1`,
    [input.tenantId, input.principalId, input.audience],
  );
  const declared = (registration?.state_keys ?? []).find((entry) => entry.key === input.key);
  if (!declared) {
    throw new FrontendToolError(400, "STATE_KEY_NOT_ALLOWLISTED", `state key "${input.key}" is not allowlisted for audience "${input.audience}"`);
  }
  if (declared.versions && !declared.versions.includes(input.version)) {
    throw new FrontendToolError(400, "STATE_VERSION_NOT_ALLOWLISTED", `state version ${input.version} is not allowlisted for key "${input.key}"`);
  }
  const existing = await db.one<{ version: number }>(
    `select version from app_state_values where tenant_id = $1 and principal_id = $2 and audience = $3 and state_key = $4`,
    [input.tenantId, input.principalId, input.audience, input.key],
  );
  if (existing && input.version <= existing.version) {
    throw new FrontendToolError(409, "STALE_STATE_VERSION", `state version ${input.version} is not newer than current version ${existing.version}`);
  }
  const saved = await db.one<Record<string, unknown>>(
    `insert into app_state_values(tenant_id, principal_id, audience, state_key, value, version)
     values ($1, $2, $3, $4, $5::jsonb, $6)
     on conflict (tenant_id, principal_id, audience, state_key)
     do update set value = excluded.value, version = excluded.version, updated_at = now()
     returning *`,
    [input.tenantId, input.principalId, input.audience, input.key, JSON.stringify(input.value ?? null), input.version],
  );
  return saved!;
}

export async function readAppState(
  db: Database,
  input: { tenantId: string; principalId: string; audience: string },
): Promise<Array<{ key: string; value: unknown; version: number }>> {
  const rows = await db.query<{ state_key: string; value: unknown; version: number }>(
    `select state_key, value, version from app_state_values
     where tenant_id = $1 and principal_id = $2 and audience = $3 order by state_key`,
    [input.tenantId, input.principalId, input.audience],
  );
  return rows.map((row) => ({ key: row.state_key, value: row.value, version: Number(row.version) }));
}

/**
 * Executor bridge: resolve the live registration for this run's principal,
 * emit the invocation over the session stream, and wait (bounded poll) for
 * the client's acknowledged result. Every outcome is a typed, explicitly
 * non-authoritative tool result.
 */
export async function invokeFrontendToolViaDb(
  db: Database,
  input: {
    tenantId: string;
    principalId: string;
    sessionId: string | null;
    runId: string;
    toolName: string;
    args: unknown;
    timeoutMs?: number;
  },
): Promise<JsonValue> {
  const typed = (value: Record<string, unknown>): JsonValue => ({ frontend: value, authoritative: false }) as JsonValue;
  if (!input.sessionId) {
    return typed({ error: "frontend tools require a session", code: "FRONTEND_NO_SESSION" });
  }
  const session = await db.one<{ deployment_id: string | null }>(
    `select deployment_id from sessions where session_id = $1 and tenant_id = $2`,
    [input.sessionId, input.tenantId],
  );
  const deploymentId = session?.deployment_id ?? null;
  const registration = await findFrontendRegistration(db, {
    tenantId: input.tenantId,
    principalId: input.principalId,
    deploymentId,
  });
  const tools = (registration?.tools as Array<{ name: string; inputSchema?: { required?: string[] } }> | undefined) ?? [];
  const declared = tools.find((tool) => tool.name === input.toolName);
  if (!declared) {
    return typed({
      error: `frontend tool "${input.toolName}" is not registered by the active client`,
      code: "FRONTEND_TOOL_NOT_REGISTERED",
    });
  }
  const required = declared.inputSchema?.required ?? [];
  const argsRecord = input.args && typeof input.args === "object" && !Array.isArray(input.args)
    ? (input.args as Record<string, unknown>)
    : {};
  const missing = required.filter((key) => !(key in argsRecord));
  if (missing.length > 0) {
    return typed({
      error: `frontend tool "${input.toolName}" missing required arguments: ${missing.join(", ")}`,
      code: "FRONTEND_TOOL_ARGUMENTS_INVALID",
    });
  }
  const invocation = await createFrontendInvocation(db, {
    tenantId: input.tenantId,
    principalId: input.principalId,
    audience: registration ? String(registration.audience) : null,
    sessionId: input.sessionId,
    runId: input.runId,
    deploymentId,
    toolName: input.toolName,
    arguments: input.args,
  });
  const invocationId = String(invocation.id);
  const deadline = Date.now() + (input.timeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    const row = await db.one<{ status: string; result: Record<string, unknown> | null }>(
      `select status, result from frontend_tool_invocations where id = $1`,
      [invocationId],
    );
    if (row?.status === "completed") {
      return typed({ invocationId, status: "completed", output: row.result?.output ?? null });
    }
    if (row?.status === "unsupported") {
      return typed({ invocationId, error: "frontend handler not available for this tool", code: "FRONTEND_HANDLER_UNSUPPORTED" });
    }
    if (row?.status === "error") {
      return typed({ invocationId, error: String(row.result?.error ?? "frontend handler failed"), code: "FRONTEND_HANDLER_ERROR" });
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await db.query(
    `update frontend_tool_invocations set status = 'expired', completed_at = now()
     where id = $1 and status in ('pending', 'acked')`,
    [invocationId],
  ).catch(() => undefined);
  return typed({ invocationId, error: "frontend tool timed out waiting for the client result", code: "FRONTEND_TOOL_TIMEOUT" });
}
