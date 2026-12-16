import { randomUUID } from "node:crypto";
import type { JsonValue } from "@kasitek/runtime";
import type { Database } from "../../db/src/db.js";

/**
 * Persisted interaction requests (AGT-29): scoped rows a run can wait on,
 * with responder, schema snapshot, deadline and revision. A valid response
 * commits exactly once (identical retries return the stored receipt);
 * different answers, stale revisions and expired requests conflict. Only
 * the responder can see or answer a request, and a selection response can
 * never complete an approval.
 */

export type InteractionKind = "input" | "selection" | "approval";
export type InteractionStatus = "pending" | "responded" | "cancelled" | "expired";

export interface InteractionField {
  name: string;
  type?: string;
  required?: boolean;
  options?: string[];
}

export class InteractionError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fieldPath?: string;
  constructor(status: number, code: string, message: string, fieldPath?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.fieldPath = fieldPath;
  }
}

export interface InteractionRecord {
  id: string;
  tenantId: string;
  sessionId: string | null;
  runId: string | null;
  principalId: string;
  createdByPrincipalId: string | null;
  kind: InteractionKind;
  prompt: string | null;
  schemaSnapshot: {
    fields: InteractionField[];
    component?: { name: string; version: number; custom?: boolean; props?: Record<string, unknown> };
  };
  status: InteractionStatus;
  response: Record<string, unknown> | null;
  revision: number;
  deadlineAt: string | null;
  deliveredAt: string | null;
  respondedByPrincipalId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  respondedAt: string | null;
}

const iso = (value: unknown): string | null =>
  value instanceof Date ? value.toISOString() : value ? String(value) : null;

export function serializeInteraction(row: Record<string, unknown>): InteractionRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    sessionId: (row.session_id as string | null) ?? null,
    runId: (row.run_id as string | null) ?? null,
    principalId: String(row.principal_id),
    createdByPrincipalId: (row.created_by_principal_id as string | null) ?? null,
    kind: row.kind as InteractionKind,
    prompt: (row.prompt as string | null) ?? null,
    schemaSnapshot: (row.schema_snapshot as InteractionRecord["schemaSnapshot"]) ?? { fields: [] },
    status: row.status as InteractionStatus,
    response: (row.response as Record<string, unknown> | null) ?? null,
    revision: Number(row.revision),
    deadlineAt: iso(row.deadline_at),
    deliveredAt: iso(row.delivered_at),
    respondedByPrincipalId: (row.responded_by_principal_id as string | null) ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    respondedAt: iso(row.responded_at),
  };
}

export function interactionReceipt(row: Record<string, unknown>): Record<string, unknown> {
  const record = serializeInteraction(row);
  return {
    interactionId: record.id,
    status: record.status,
    revision: record.revision,
    response: record.response,
    respondedByPrincipalId: record.respondedByPrincipalId,
    respondedAt: record.respondedAt,
  };
}

function validateFields(fields: unknown): InteractionField[] {
  if (fields === undefined) return [];
  if (!Array.isArray(fields)) {
    throw new InteractionError(400, "INVALID_INTERACTION", "fields must be an array", "fields");
  }
  const seen = new Set<string>();
  return fields.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new InteractionError(400, "INVALID_INTERACTION", `fields[${index}] must be an object`, `fields/${index}`);
    }
    const field = entry as Record<string, unknown>;
    const name = field.name;
    if (typeof name !== "string" || !name.trim()) {
      throw new InteractionError(400, "INVALID_INTERACTION", `fields[${index}].name is required`, `fields/${index}/name`);
    }
    if (seen.has(name)) {
      throw new InteractionError(400, "INVALID_INTERACTION", `duplicate field "${name}"`, `fields/${index}/name`);
    }
    seen.add(name);
    if (field.options !== undefined && (!Array.isArray(field.options) || field.options.some((o) => typeof o !== "string"))) {
      throw new InteractionError(400, "INVALID_INTERACTION", `fields[${index}].options must be string[]`, `fields/${index}/options`);
    }
    return {
      name,
      ...(typeof field.type === "string" ? { type: field.type } : {}),
      ...(field.required === true ? { required: true } : {}),
      ...(Array.isArray(field.options) ? { options: field.options as string[] } : {}),
    };
  });
}

export const BUILTIN_COMPONENT_VERSIONS: Record<string, number> = {
  form: 1,
  selection: 1,
  "technician-picker": 1,
  table: 1,
  chart: 1,
  confirmation: 1,
};

export interface InteractionComponentDescriptor {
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

function assertPlainComponentProps(value: unknown, path: string): void {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertPlainComponentProps(entry, `${path}/${index}`));
    return;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const lower = key.toLowerCase();
      if (EXECUTABLE_PROP_KEYS.has(lower) || key.startsWith("__") || /^on[A-Z]/.test(key)) {
        throw new InteractionError(
          400,
          "COMPONENT_PAYLOAD_REJECTED",
          `executable component prop "${key}" is not allowed`,
          path,
        );
      }
      assertPlainComponentProps(entry, `${path}/${key}`);
    }
    return;
  }
  throw new InteractionError(400, "COMPONENT_PAYLOAD_REJECTED", "component props must be plain JSON data", path);
}

/**
 * Validate a component descriptor server-side (AGT-30): builtins must match
 * a known name+current version; custom components must be explicitly flagged
 * by the host; executable payloads are always rejected.
 */
export function validateComponentDescriptor(raw: unknown): InteractionComponentDescriptor {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InteractionError(400, "INVALID_COMPONENT", "component must be an object", "component");
  }
  const component = raw as Record<string, unknown>;
  const name = component.name;
  if (typeof name !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(name)) {
    throw new InteractionError(400, "INVALID_COMPONENT", "component.name must be a logical slug", "component/name");
  }
  const version = component.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new InteractionError(400, "INVALID_COMPONENT", "component.version must be a positive integer", "component/version");
  }
  const custom = component.custom === true;
  const current = BUILTIN_COMPONENT_VERSIONS[name];
  if (!custom) {
    if (current === undefined) {
      throw new InteractionError(400, "COMPONENT_NOT_REGISTERED", `unknown component "${name}"; flag custom components explicitly`, "component/name");
    }
    if (version !== current) {
      throw new InteractionError(
        400,
        "COMPONENT_VERSION_UNSUPPORTED",
        `component "${name}" version ${version} is outdated; current version is ${current}`,
        "component/version",
      );
    }
  }
  let props: Record<string, unknown> | undefined;
  if (component.props !== undefined) {
    if (typeof component.props !== "object" || component.props === null || Array.isArray(component.props)) {
      throw new InteractionError(400, "INVALID_COMPONENT", "component.props must be an object", "component/props");
    }
    assertPlainComponentProps(component.props, "component/props");
    props = component.props as Record<string, unknown>;
  }
  return { name, version, ...(custom ? { custom: true } : {}), ...(props ? { props } : {}) };
}

function choiceOptionsForComponent(component: InteractionComponentDescriptor): string[] | undefined {
  const props = component.props ?? {};
  if (Array.isArray(props.options)) {
    const values = (props.options as Array<Record<string, unknown>>)
      .map((option) => (typeof option?.value === "string" ? option.value : undefined))
      .filter((value): value is string => typeof value === "string");
    return values.length ? values : undefined;
  }
  if (Array.isArray(props.technicians)) {
    const values = (props.technicians as Array<Record<string, unknown>>)
      .map((tech) => (typeof tech?.id === "string" ? tech.id : undefined))
      .filter((value): value is string => typeof value === "string");
    return values.length ? values : undefined;
  }
  return undefined;
}

export async function createInteraction(
  db: Database,
  input: {
    tenantId: string;
    principalId: string;
    createdByPrincipalId: string;
    sessionId: string | null;
    runId: string | null;
    kind: InteractionKind;
    prompt?: string | null;
    fields?: unknown;
    component?: unknown;
    deadlineSeconds?: number | null;
  },
): Promise<Record<string, unknown>> {
  if (!["input", "selection", "approval"].includes(input.kind)) {
    throw new InteractionError(400, "INVALID_INTERACTION", "kind must be input, selection, or approval", "kind");
  }
  const component = input.component !== undefined ? validateComponentDescriptor(input.component) : undefined;
  let fields = validateFields(input.fields);
  if (component && (component.name === "selection" || component.name === "technician-picker") && !component.custom) {
    // Both pickers return the same choice schema (AGT-30).
    if (fields.length > 0 && !(fields.length === 1 && fields[0]?.name === "choice")) {
      throw new InteractionError(400, "INVALID_INTERACTION", `${component.name} interactions must use the shared choice field`, "fields");
    }
    const options = choiceOptionsForComponent(component) ?? fields[0]?.options;
    fields = [{ name: "choice", required: true, ...(options ? { options } : {}) }];
  }
  const deadlineAt =
    input.deadlineSeconds === null || input.deadlineSeconds === undefined
      ? null
      : new Date(Date.now() + Math.max(1, Math.trunc(input.deadlineSeconds)) * 1000);
  const row = await db.one<Record<string, unknown>>(
    `insert into interaction_requests(
       id, tenant_id, session_id, run_id, principal_id, created_by_principal_id,
       kind, prompt, schema_snapshot, deadline_at
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10) returning *`,
    [
      randomUUID(),
      input.tenantId,
      input.sessionId,
      input.runId,
      input.principalId,
      input.createdByPrincipalId,
      input.kind,
      input.prompt ?? null,
      JSON.stringify({ fields, ...(component ? { component } : {}) }),
      deadlineAt?.toISOString() ?? null,
    ],
  );
  return row!;
}

type QueryRunner = {
  query(text: string, values?: unknown[]): Promise<any>;
};

async function updateReturning(
  runner: QueryRunner,
  text: string,
  values: unknown[],
): Promise<Record<string, unknown> | undefined> {
  const result = await runner.query(text, values);
  const rows = (Array.isArray(result) ? result : result.rows) as Array<Record<string, unknown>>;
  return rows[0];
}

/** Lazy expiry: pending rows past deadline transition to expired on touch. */
async function expireIfDue(runner: QueryRunner, row: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (row.status !== "pending" || !row.deadline_at) return row;
  const deadline = row.deadline_at instanceof Date ? row.deadline_at.getTime() : new Date(String(row.deadline_at)).getTime();
  if (Number.isFinite(deadline) && deadline <= Date.now()) {
    const updated = await updateReturning(
      runner,
      `update interaction_requests set status = 'expired', updated_at = now()
       where id = $1 and status = 'pending' returning *`,
      [row.id],
    );
    return updated ?? { ...row, status: "expired" };
  }
  return row;
}

export async function loadInteractionForResponder(
  db: Database,
  input: { tenantId: string; interactionId: string; principalId: string; markDelivered?: boolean },
): Promise<Record<string, unknown>> {
  const row = await db.one<Record<string, unknown>>(
    `select * from interaction_requests where id = $1 and tenant_id = $2 and principal_id = $3`,
    [input.interactionId, input.tenantId, input.principalId],
  );
  if (!row) throw new InteractionError(404, "NOT_FOUND", "interaction not found");
  let current = await expireIfDue(db, row);
  if (input.markDelivered && current.status === "pending" && !current.delivered_at) {
    const updated = await db.one<Record<string, unknown>>(
      `update interaction_requests set delivered_at = now(), updated_at = now()
       where id = $1 and delivered_at is null returning *`,
      [input.interactionId],
    );
    if (updated) current = updated;
  }
  return current;
}

export async function listPendingInteractions(
  db: Database,
  input: { tenantId: string; principalId: string; sessionId?: string | null },
): Promise<Array<Record<string, unknown>>> {
  await expireOverdueInteractions(db, input.tenantId, input.sessionId ?? null);
  const rows = await db.query<Record<string, unknown>>(
    `select * from interaction_requests
     where tenant_id = $1 and principal_id = $2 and status = 'pending'
       and ($3::text is null or session_id = $3)
     order by created_at asc`,
    [input.tenantId, input.principalId, input.sessionId ?? null],
  );
  if (rows.length > 0) {
    await db.query(
      `update interaction_requests set delivered_at = coalesce(delivered_at, now()), updated_at = now()
       where tenant_id = $1 and principal_id = $2 and status = 'pending'
         and ($3::text is null or session_id = $3)`,
      [input.tenantId, input.principalId, input.sessionId ?? null],
    );
    return rows.map((row) => ({ ...row, delivered_at: row.delivered_at ?? new Date() }));
  }
  return rows;
}

export async function expireOverdueInteractions(
  db: Database,
  tenantId: string,
  sessionId?: string | null,
): Promise<number> {
  const rows = await db.query<{ id: string }>(
    `update interaction_requests set status = 'expired', updated_at = now()
     where tenant_id = $1 and status = 'pending' and deadline_at is not null and deadline_at <= now()
       and ($2::text is null or session_id = $2)
     returning id`,
    [tenantId, sessionId ?? null],
  );
  return rows.length;
}

function validateResponse(
  kind: InteractionKind,
  fields: InteractionField[],
  response: Record<string, unknown>,
): void {
  if (kind !== "approval" && "decision" in response) {
    throw new InteractionError(400, "SELECTION_CANNOT_APPROVE", "a selection response cannot complete an approval", "response/decision");
  }
  const declared = new Map(fields.map((field) => [field.name, field]));
  for (const key of Object.keys(response)) {
    if (!declared.has(key)) {
      throw new InteractionError(400, "INVALID_INTERACTION_RESPONSE", `undeclared response field "${key}"`, `response/${key}`);
    }
  }
  for (const field of fields) {
    if (field.required && !(field.name in response)) {
      throw new InteractionError(400, "INVALID_INTERACTION_RESPONSE", `required field "${field.name}" is missing`, `response/${field.name}`);
    }
    if (field.options && field.name in response && !field.options.includes(String(response[field.name]))) {
      throw new InteractionError(400, "INVALID_INTERACTION_RESPONSE", `field "${field.name}" must be one of: ${field.options.join(", ")}`, `response/${field.name}`);
    }
  }
  if (kind === "approval") {
    const decision = response.decision;
    if (decision !== undefined && decision !== "approved" && decision !== "rejected") {
      throw new InteractionError(400, "INVALID_INTERACTION_RESPONSE", "approval decision must be approved or rejected", "response/decision");
    }
  }
}

const sameResponse = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Commit a response exactly once under the expected revision. Identical
 * retries return the stored receipt; different answers, stale revisions
 * and expired requests conflict.
 */
export async function respondToInteraction(
  db: Database,
  input: {
    tenantId: string;
    interactionId: string;
    principalId: string;
    revision: number;
    response: Record<string, unknown>;
  },
): Promise<Record<string, unknown>> {
  return db.tx(async (client) => {
    const locked = await client.query<Record<string, unknown>>(
      `select * from interaction_requests where id = $1 and tenant_id = $2 and principal_id = $3 for update`,
      [input.interactionId, input.tenantId, input.principalId],
    );
    const row = locked.rows[0];
    if (!row) throw new InteractionError(404, "NOT_FOUND", "interaction not found");
    const current = await expireIfDue(client, row);
    if (current.status === "responded") {
      if (input.revision === Number(row.revision) - 1 && sameResponse(current.response, input.response)) {
        return current;
      }
      if (input.revision === Number(current.revision) && sameResponse(current.response, input.response)) {
        return current;
      }
      throw new InteractionError(409, "INTERACTION_ALREADY_RESPONDED", "interaction already has a different response");
    }
    if (current.status === "expired") {
      throw new InteractionError(410, "INTERACTION_EXPIRED", "interaction deadline has passed");
    }
    if (current.status !== "pending") {
      throw new InteractionError(409, "INTERACTION_NOT_PENDING", `interaction is ${current.status}`);
    }
    if (input.revision !== Number(current.revision)) {
      throw new InteractionError(409, "REVISION_CONFLICT", "interaction revision is stale; reload and retry", "revision");
    }
    const snapshot = (current.schema_snapshot as { fields?: InteractionField[] }) ?? { fields: [] };
    validateResponse(current.kind as InteractionKind, snapshot.fields ?? [], input.response);
    const updated = await client.query<Record<string, unknown>>(
      `update interaction_requests
       set status = 'responded', response = $2::jsonb, revision = revision + 1,
           responded_by_principal_id = $3, responded_at = now(), updated_at = now()
       where id = $1 and status = 'pending' returning *`,
      [input.interactionId, JSON.stringify(input.response), input.principalId],
    );
    if (!updated.rows.length) {
      throw new InteractionError(409, "REVISION_CONFLICT", "interaction changed concurrently");
    }
    return updated.rows[0]!;
  });
}

export async function cancelInteraction(
  db: Database,
  input: { tenantId: string; interactionId: string; revision?: number },
): Promise<Record<string, unknown>> {
  const row = await db.one<Record<string, unknown>>(
    `select * from interaction_requests where id = $1 and tenant_id = $2`,
    [input.interactionId, input.tenantId],
  );
  if (!row) throw new InteractionError(404, "NOT_FOUND", "interaction not found");
  const current = await expireIfDue(db, row);
  if (current.status !== "pending") {
    throw new InteractionError(409, "INTERACTION_NOT_PENDING", `interaction is ${current.status}`);
  }
  if (input.revision !== undefined && input.revision !== Number(current.revision)) {
    throw new InteractionError(409, "REVISION_CONFLICT", "interaction revision is stale", "revision");
  }
  const updated = await db.one<Record<string, unknown>>(
    `update interaction_requests set status = 'cancelled', revision = revision + 1, updated_at = now()
     where id = $1 and status = 'pending' returning *`,
    [input.interactionId],
  );
  return updated!;
}

/**
 * Executor bridge (AGT-29): create (or adopt a pre-created) interaction for
 * the run principal, emit it on the session stream, and wait bounded for a
 * committed response. Responding before the worker waits works: the bridge
 * observes the already-committed response on its first poll.
 */
export async function requestInteractionViaDb(
  db: Database,
  input: {
    tenantId: string;
    principalId: string;
    sessionId: string | null;
    runId: string;
    args: Record<string, unknown>;
    timeoutMs?: number;
  },
): Promise<JsonValue> {
  const typedError = (code: string, message: string, interactionId?: string): JsonValue =>
    ({ interaction: { error: message, code, ...(interactionId ? { interactionId } : {}) } }) as JsonValue;
  if (!input.sessionId) return typedError("INTERACTION_NO_SESSION", "interactions require a session");
  const args = input.args ?? {};
  const kind = (typeof args.kind === "string" ? args.kind : "input") as InteractionKind;
  const adoptId = typeof args.interactionId === "string" ? args.interactionId : null;
  let row: Record<string, unknown>;
  if (adoptId) {
    const existing = await db.one<Record<string, unknown>>(
      `select * from interaction_requests where id = $1 and tenant_id = $2 and principal_id = $3`,
      [adoptId, input.tenantId, input.principalId],
    );
    if (!existing) return typedError("INTERACTION_NOT_FOUND", "interaction not found for this responder", adoptId);
    row = await expireIfDue(db, existing);
  } else {
    try {
      row = await createInteraction(db, {
        tenantId: input.tenantId,
        principalId: input.principalId,
        createdByPrincipalId: input.principalId,
        sessionId: input.sessionId,
        runId: input.runId,
        kind,
        prompt: typeof args.prompt === "string" ? args.prompt : null,
        fields: args.fields,
        component: args.component,
        deadlineSeconds: typeof args.deadlineSeconds === "number" ? args.deadlineSeconds : 300,
      });
    } catch (error) {
      if (error instanceof InteractionError) return typedError(error.code, error.message);
      throw error;
    }
    await db.query(
      `insert into run_events(tenant_id, run_id, session_id, type, data)
       values ($1, $2, $3, 'interaction.requested', $4::jsonb)`,
      [
        input.tenantId,
        input.runId,
        input.sessionId,
        JSON.stringify({ interactionId: row.id, kind, prompt: row.prompt ?? null }),
      ],
    );
  }
  const interactionId = String(row.id);
  if (row.status === "responded") {
    return { interaction: { interactionId, response: row.response ?? null } } as JsonValue;
  }
  if (row.status === "expired") return typedError("INTERACTION_EXPIRED", "interaction deadline has passed", interactionId);
  if (row.status === "cancelled") return typedError("INTERACTION_CANCELLED", "interaction was cancelled", interactionId);
  const deadline = Date.now() + (input.timeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    const current = await db.one<Record<string, unknown>>(
      `select * from interaction_requests where id = $1`,
      [interactionId],
    );
    if (!current) return typedError("INTERACTION_NOT_FOUND", "interaction disappeared", interactionId);
    const live = await expireIfDue(db, current);
    if (live.status === "responded") {
      return { interaction: { interactionId, response: live.response ?? null } } as JsonValue;
    }
    if (live.status === "expired") return typedError("INTERACTION_EXPIRED", "interaction deadline has passed", interactionId);
    if (live.status === "cancelled") return typedError("INTERACTION_CANCELLED", "interaction was cancelled", interactionId);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return typedError("INTERACTION_TIMEOUT", "timed out waiting for the interaction response", interactionId);
}
