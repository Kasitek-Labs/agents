import { createHash, randomUUID } from "node:crypto";
import type { Database } from "../../../db/src/db.js";
import { redactSecrets } from "../security.js";
import {
  evaluationPayloadDigest,
  suiteDependencies,
  type CatalogScope,
} from "./catalog.js";
import { gradeLocalTrial, type LocalGrade } from "./runs.js";

/**
 * Permissioned production capture (AGT-71) and failure-to-regression
 * destination (AGT-72).
 *
 * Raw source rows are fetched through scope-filtered queries, transformed in
 * memory into a sanitized capture payload (secrets redacted, stable identifiers
 * replaced with synthetic tokens, hidden transcript rows and raw tool outputs
 * omitted), and only the sanitized payload is persisted on a proposal.
 * Reviewing a proposal requires an independently authored expected behavior
 * plus a failing control and a passing corrected fixture validated through the
 * local grader; approval creates an immutable capture case and can append a
 * regression task to a destination suite draft without ever publishing it.
 */

export type CaptureSourceKind =
  | "agent_run"
  | "workflow_run"
  | "evaluation_run"
  | "evaluation_trial"
  | "session"
  | "draft_test_run";

const CAPTURE_SOURCE_KINDS: readonly CaptureSourceKind[] = [
  "agent_run",
  "workflow_run",
  "evaluation_run",
  "evaluation_trial",
  "session",
  "draft_test_run",
];

export type CaptureStatus = "pending_review" | "approved" | "rejected" | "expired" | "withdrawn";

export type CaptureScope = CatalogScope;

export class CaptureError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fieldPath?: string;
  readonly details?: Record<string, unknown>;
  constructor(
    status: number,
    code: string,
    message: string,
    options: { fieldPath?: string; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = "CaptureError";
    this.status = status;
    this.code = code;
    this.fieldPath = options.fieldPath;
    this.details = options.details;
  }
}

export function captureForbidden(
  message = "you do not have permission to capture this source",
  options: { fieldPath?: string; details?: Record<string, unknown> } = {},
): CaptureError {
  return new CaptureError(403, "CAPTURE_FORBIDDEN", message, options);
}

// ---------------------------------------------------------------------------
// Pure sanitized capture transform
// ---------------------------------------------------------------------------

export interface CaptureMaskingEntry {
  path: string;
  kind: string;
  action: string;
  reason: string;
}

export interface CaptureMaskingReport {
  entries: CaptureMaskingEntry[];
  omittedPaths: string[];
}

export interface CaptureObservedToolCall {
  id: string;
  name: string;
  arguments?: unknown;
  status?: string;
}

export interface CapturePayload {
  schemaVersion: "1.0";
  kind: "EvaluationCapture";
  sourceKind: CaptureSourceKind;
  provenanceRef: string;
  turns: Array<{ content: string }>;
  observed: {
    finalOutput?: string;
    assistantTranscript?: string;
    toolCalls?: CaptureObservedToolCall[];
    outcomeState?: Record<string, unknown>;
    failures?: unknown[];
  };
  defaults: { mode: "mock"; expectedBehavior: null };
  omitted: string[];
}

export interface TransformCaptureSourceResult {
  payload: CapturePayload;
  maskingReport: CaptureMaskingReport;
}

export interface CaptureTransformInput {
  sourceKind: CaptureSourceKind;
  provenanceRef?: string;
  selection?: unknown;
  source?: Record<string, unknown>;
  sourceId?: string;
  turns?: unknown;
  messages?: unknown[];
  transcript?: unknown[];
  events?: unknown[];
  finalOutput?: unknown;
  assistantTranscript?: unknown;
  toolCalls?: unknown[];
  outcomeState?: unknown;
  failures?: unknown[];
  input?: unknown;
  output?: unknown;
  error?: unknown;
  status?: string;
  attachments?: unknown;
  hiddenTranscript?: unknown[];
  rawToolOutputs?: unknown[];
  omitted?: string[];
  [key: string]: unknown;
}

interface SanitizeContext {
  entries: CaptureMaskingEntry[];
  omittedPaths: string[];
  entryKeys: Set<string>;
}

function createSanitizeContext(): SanitizeContext {
  return { entries: [], omittedPaths: [], entryKeys: new Set() };
}

function addEntry(ctx: SanitizeContext, path: string, kind: string, action: string, reason: string): void {
  const key = `${path}\u0000${kind}\u0000${action}\u0000${reason}`;
  if (ctx.entryKeys.has(key)) return;
  ctx.entryKeys.add(key);
  ctx.entries.push({ path, kind, action, reason });
}

function addOmitted(ctx: SanitizeContext, path: string, kind: string, reason: string): void {
  if (!ctx.omittedPaths.includes(path)) ctx.omittedPaths.push(path);
  addEntry(ctx, path, kind, "omitted", reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return undefined;
}

function asText(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return String(value);
}

function syntheticIdentifier(kind: string, raw: string): string {
  const digest = createHash("sha256").update(`${kind}:${raw}`).digest("hex").slice(0, 12);
  return `synthetic_${kind}_${digest}`;
}

function isSecretKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return (
    normalized.includes("secret") ||
    normalized.includes("password") ||
    normalized.includes("passwd") ||
    normalized.includes("apikey") ||
    normalized.includes("authorization") ||
    normalized.includes("credential") ||
    normalized.includes("cookie") ||
    normalized.includes("privatekey") ||
    normalized === "token" ||
    normalized.endsWith("token")
  );
}

function identifierCategoryForKey(key: string): string | undefined {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  switch (normalized) {
    case "customer":
    case "customerid":
      return "customer";
    case "order":
    case "orderid":
      return "order";
    case "job":
    case "jobid":
      return "job";
    case "file":
    case "fileid":
      return "file";
    default:
      return undefined;
  }
}

function identifierCategoryFromLabel(label: string): string {
  const normalized = label.toLowerCase();
  if (normalized.startsWith("cust")) return "customer";
  if (normalized.startsWith("ord")) return "order";
  if (normalized.startsWith("job")) return "job";
  return "file";
}

function hasSecretValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed !== "[REDACTED]" && trimmed !== "[redacted]";
  }
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return typeof value === "number" || typeof value === "boolean";
}

const ATTACHMENT_KEY = /attachment|file[_-]?data|blob/i;

function hasAttachmentValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function findUnredactableAttachments(value: unknown, path: string, paths: string[]): void {
  if (typeof value === "string") {
    if (/^\s*data:/i.test(value)) paths.push(path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => findUnredactableAttachments(entry, `${path}/${index}`, paths));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    const childPath = `${path}/${key}`;
    if (ATTACHMENT_KEY.test(key) && hasAttachmentValue(entry)) {
      paths.push(childPath);
      continue;
    }
    findUnredactableAttachments(entry, childPath, paths);
  }
}

function assertNoUnredactableAttachments(value: unknown, basePath = ""): void {
  const paths: string[] = [];
  findUnredactableAttachments(value, basePath, paths);
  if (paths.length > 0) {
    const unique = [...new Set(paths)];
    throw new CaptureError(400, "UNREDACTABLE_ATTACHMENT", "capture contains an unredactable attachment", {
      fieldPath: unique[0],
      details: { paths: unique },
    });
  }
}

const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const SK_TOKEN = /\b(?:sk|rk|pk)[-_][A-Za-z0-9_-]{8,}\b/gi;
const BEARER_TOKEN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi;
const BASIC_TOKEN = /\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi;
const QUOTED_SECRET_ASSIGNMENT =
  /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|token|secret|password|passwd|authorization|cookie|credential)\b["']?\s*[:=]\s*)(["'])([^"']*)\2/gi;
const UNQUOTED_SECRET_ASSIGNMENT =
  /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|token|secret|password|passwd|authorization|cookie|credential|key)\b\s*[:=]\s*)([^\s,;}&"']+)/gi;
const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const LABELED_ID_PATTERN =
  /(\b(customer|order|job|file)(?:[\s_-]?id)?\s*[:=#]\s*)([A-Za-z0-9][A-Za-z0-9._-]{1,})/gi;
const LABELED_SPACE_ID_PATTERN =
  /(\b(customer|order|job|file)\s+id\s+)([A-Z0-9][A-Z0-9_-]{2,})\b/gi;
const PREFIXED_ID_PATTERN = /\b((?:cust|customer|ord|order|job|file)[_-](?!id\b)[A-Za-z0-9][A-Za-z0-9_-]{2,})\b/gi;
const COMPACT_ID_PATTERN = /\b((?:CUST|CUSTOMER|ORD|ORDER|JOB|FILE)[0-9]{2,})\b/gi;

function sanitizeStringValue(value: string, path: string, ctx: SanitizeContext): string {
  let output = value;
  const apply = (pattern: RegExp, replacer: (...args: string[]) => string, kind: string, reason: string) => {
    const before = output;
    output = output.replace(pattern, replacer as never);
    if (output !== before) addEntry(ctx, path, kind, "redacted", reason);
  };

  apply(PRIVATE_KEY_BLOCK, () => "[REDACTED_PRIVATE_KEY]", "secret", "private key block");
  apply(SK_TOKEN, () => "[REDACTED]", "secret", "api key pattern");
  apply(BEARER_TOKEN, (_match, prefix) => `${prefix ?? "Bearer "}[REDACTED]`, "secret", "bearer token");
  apply(BASIC_TOKEN, (_match, prefix) => `${prefix ?? "Basic "}[REDACTED]`, "secret", "basic authorization");
  apply(QUOTED_SECRET_ASSIGNMENT, (_match, prefix, quote) => `${prefix ?? ""}${quote ?? '"'}[REDACTED]${quote ?? '"'}`, "secret", "secret assignment");
  apply(UNQUOTED_SECRET_ASSIGNMENT, (_match, prefix) => `${prefix ?? ""}[REDACTED]`, "secret", "secret assignment");

  const beforeIdentifiers = output;
  output = output.replace(EMAIL_PATTERN, (match) => syntheticIdentifier("email", match));
  if (output !== beforeIdentifiers) addEntry(ctx, path, "identifier", "replaced", "email identifier");

  const beforeLabeled = output;
  output = output.replace(LABELED_ID_PATTERN, (match, prefix, label, raw) => {
    if (raw.startsWith("synthetic_")) return match;
    return `${prefix}${syntheticIdentifier(identifierCategoryFromLabel(label), raw)}`;
  });
  output = output.replace(LABELED_SPACE_ID_PATTERN, (match, prefix, label, raw) => {
    if (raw.startsWith("synthetic_") || !/\d/.test(raw)) return match;
    return `${prefix}${syntheticIdentifier(identifierCategoryFromLabel(label), raw)}`;
  });
  if (output !== beforeLabeled) addEntry(ctx, path, "identifier", "replaced", "labeled stable identifier");

  const beforePrefixed = output;
  output = output.replace(PREFIXED_ID_PATTERN, (match, raw) => {
    if (raw.startsWith("synthetic_")) return match;
    // Require a digit so tool names such as "order_create" are not mistaken
    // for identifiers; labeled values are still replaced above.
    if (!/\d/.test(raw)) return match;
    const category = identifierCategoryFromLabel(raw.split(/[_-]/)[0] ?? "file");
    return syntheticIdentifier(category, raw);
  });
  output = output.replace(COMPACT_ID_PATTERN, (match, raw) => {
    if (raw.startsWith("synthetic_")) return match;
    const letters = raw.match(/^[A-Za-z]+/)?.[0] ?? "file";
    return syntheticIdentifier(identifierCategoryFromLabel(letters), raw);
  });
  if (output !== beforePrefixed) addEntry(ctx, path, "identifier", "replaced", "stable identifier");
  return output;
}

function sanitizeValue(value: unknown, path: string, ctx: SanitizeContext): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return sanitizeStringValue(value, path, ctx);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.map((entry, index) => sanitizeValue(entry, `${path}/${index}`, ctx));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const childPath = `${path}/${key}`;
      if (isSecretKey(key) && hasSecretValue(entry)) {
        addEntry(ctx, childPath, "secret", "redacted", "secret-bearing key");
        out[key] = "[REDACTED]";
        continue;
      }
      const category = identifierCategoryForKey(key);
      if (category && (typeof entry === "string" || typeof entry === "number")) {
        const raw = String(entry);
        if (raw.trim().length > 0 && !raw.startsWith("synthetic_")) {
          addEntry(ctx, childPath, "identifier", "replaced", `${category} identifier`);
          out[key] = syntheticIdentifier(category, raw);
          continue;
        }
      }
      out[key] = sanitizeValue(entry, childPath, ctx);
    }
    return out;
  }
  return value;
}

interface NormalizedSelection {
  turnIndexes?: number[];
  include?: string[];
  omit?: string[];
  includeFinalOutput?: boolean;
  includeAssistantTranscript?: boolean;
  includeToolCalls?: boolean;
  includeOutcomeState?: boolean;
  includeFailures?: boolean;
}

const OBSERVED_FIELDS = ["finalOutput", "assistantTranscript", "toolCalls", "outcomeState", "failures"] as const;
type ObservedField = (typeof OBSERVED_FIELDS)[number];

const SELECTION_KEYS = new Set([
  "turnIndexes",
  "turns",
  "include",
  "omit",
  "includeFinalOutput",
  "includeAssistantTranscript",
  "includeToolCalls",
  "includeOutcomeState",
  "includeFailures",
]);

const SELECTION_FLAGS: Record<string, keyof NormalizedSelection> = {
  includeFinalOutput: "includeFinalOutput",
  includeAssistantTranscript: "includeAssistantTranscript",
  includeToolCalls: "includeToolCalls",
  includeOutcomeState: "includeOutcomeState",
  includeFailures: "includeFailures",
};

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function normalizeSelection(raw: unknown): NormalizedSelection {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) {
    throw new CaptureError(400, "INVALID_SELECTION", "selection must be an object", { fieldPath: "selection" });
  }
  for (const key of Object.keys(raw)) {
    if (!SELECTION_KEYS.has(key)) {
      throw new CaptureError(400, "INVALID_SELECTION", `unsupported selection field "${key}"`, {
        fieldPath: `selection.${key}`,
      });
    }
  }
  const normalized: NormalizedSelection = {};
  const rawIndexes = raw.turnIndexes !== undefined ? raw.turnIndexes : raw.turns;
  if (raw.turnIndexes !== undefined && raw.turns !== undefined) {
    throw new CaptureError(400, "INVALID_SELECTION", "use either selection.turnIndexes or selection.turns, not both", {
      fieldPath: "selection",
    });
  }
  if (rawIndexes !== undefined) {
    if (!Array.isArray(rawIndexes)) {
      throw new CaptureError(400, "INVALID_SELECTION", "selection.turnIndexes must be an array of turn indexes", {
        fieldPath: raw.turnIndexes !== undefined ? "selection.turnIndexes" : "selection.turns",
      });
    }
    if (rawIndexes.length === 0) {
      throw new CaptureError(400, "EMPTY_SELECTION", "selection must include at least one turn", {
        fieldPath: raw.turnIndexes !== undefined ? "selection.turnIndexes" : "selection.turns",
      });
    }
    const indexes: number[] = [];
    for (const index of rawIndexes) {
      if (!isInteger(index) || index < 0) {
        throw new CaptureError(400, "INVALID_SELECTION", "selection turn indexes must be non-negative integers", {
          fieldPath: raw.turnIndexes !== undefined ? "selection.turnIndexes" : "selection.turns",
        });
      }
      if (!indexes.includes(index)) indexes.push(index);
    }
    normalized.turnIndexes = indexes;
  }
  for (const field of ["include", "omit"] as const) {
    const list = raw[field];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      throw new CaptureError(400, "INVALID_SELECTION", `selection.${field} must be an array`, {
        fieldPath: `selection.${field}`,
      });
    }
    if (list.length === 0) {
      throw new CaptureError(400, "EMPTY_SELECTION", `selection.${field} must not be empty`, {
        fieldPath: `selection.${field}`,
      });
    }
    const values: string[] = [];
    for (const entry of list) {
      if (typeof entry !== "string" || !(OBSERVED_FIELDS as readonly string[]).includes(entry)) {
        throw new CaptureError(400, "INVALID_SELECTION", `selection.${field} contains an unsupported observed field`, {
          fieldPath: `selection.${field}`,
        });
      }
      if (!values.includes(entry)) values.push(entry);
    }
    normalized[field] = values;
  }
  for (const [key, target] of Object.entries(SELECTION_FLAGS)) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== "boolean") {
      throw new CaptureError(400, "INVALID_SELECTION", `selection.${key} must be a boolean`, {
        fieldPath: `selection.${key}`,
      });
    }
    (normalized as Record<string, unknown>)[target] = raw[key];
  }
  return normalized;
}

function selectionIncludesObserved(selection: NormalizedSelection, field: ObservedField): boolean {
  if (selection.omit?.includes(field)) return false;
  if (selection.include && !selection.include.includes(field)) return false;
  switch (field) {
    case "finalOutput":
      return selection.includeFinalOutput !== false;
    case "assistantTranscript":
      return selection.includeAssistantTranscript !== false;
    case "toolCalls":
      return selection.includeToolCalls !== false;
    case "outcomeState":
      return selection.includeOutcomeState !== false;
    case "failures":
      return selection.includeFailures !== false;
    default:
      return true;
  }
}

function pickField(
  input: Record<string, unknown>,
  source: Record<string, unknown>,
  names: readonly string[],
): unknown {
  for (const name of names) {
    if (input[name] !== undefined && input[name] !== null) return input[name];
  }
  for (const name of names) {
    if (source[name] !== undefined && source[name] !== null) return source[name];
  }
  const observed = isRecord(input.observed) ? input.observed : isRecord(source.observed) ? source.observed : undefined;
  if (observed) {
    for (const name of names) {
      if (observed[name] !== undefined && observed[name] !== null) return observed[name];
    }
  }
  return undefined;
}

function isHiddenMessage(message: Record<string, unknown>): boolean {
  if (message.ui_visible === false || message.uiVisible === false) return true;
  if (message.visible === false || message.hidden === true) return true;
  if (message.visibility === "hidden") return true;
  if (isRecord(message.metadata)) {
    if (message.metadata.hidden === true || message.metadata.ui_visible === false || message.metadata.uiVisible === false) {
      return true;
    }
  }
  return false;
}

function normalizeTurnContent(item: unknown): string | undefined {
  if (typeof item === "string") return item;
  if (!isRecord(item)) return undefined;
  const content = item.content ?? item.prompt ?? item.text ?? item.message;
  return asText(content);
}

interface IntermediateToolCall {
  id: string;
  rawId?: string;
  name: string;
  arguments?: unknown;
  status?: string;
}

function transformSourceKind(value: unknown): CaptureSourceKind {
  if (typeof value === "string" && (CAPTURE_SOURCE_KINDS as readonly string[]).includes(value)) {
    return value as CaptureSourceKind;
  }
  throw new CaptureError(400, "UNSUPPORTED_SOURCE", "unsupported capture source kind", {
    fieldPath: "sourceKind",
  });
}

/**
 * Pure capture transform (EVL-18 / AGT-71): normalize a fetched source into a
 * sanitized capture payload and a masking report. The input is never mutated,
 * no raw values are copied into the report, and attachments that cannot be
 * redacted are rejected before any persistence.
 */
export function transformCaptureSource(input: CaptureTransformInput): TransformCaptureSourceResult {
  if (!isRecord(input)) {
    throw new CaptureError(400, "INVALID_CAPTURE", "capture transform input must be an object", { fieldPath: "/" });
  }
  const sourceKind = transformSourceKind(input.sourceKind);
  const source = isRecord(input.source) ? input.source : {};
  const nestedInput = isRecord(input.input) ? input.input : {};
  const selection = normalizeSelection(input.selection);

  assertNoUnredactableAttachments(input, "");

  const crypto = { hash: (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 24) };
  const providedProvenance = text(input.provenanceRef) ?? text(source.provenanceRef);
  const provenanceRef = providedProvenance?.trim()
    ? providedProvenance.trim()
    : `cap_${crypto.hash(`${sourceKind}:${text(input.sourceId) ?? text(source.id) ?? ""}`)}`;

  const ctx = createSanitizeContext();

  if (Array.isArray(input.hiddenTranscript) && input.hiddenTranscript.length > 0) {
    addOmitted(ctx, "/hiddenTranscript", "hidden_transcript", "hidden transcript omitted");
  }
  if (Array.isArray(input.rawToolOutputs) && input.rawToolOutputs.length > 0) {
    addOmitted(ctx, "/rawToolOutputs", "tool_output", "raw tool output omitted");
  }
  if (Array.isArray(input.omitted)) {
    for (const item of input.omitted) {
      if (typeof item === "string" && item.startsWith("/") && !ctx.omittedPaths.includes(item)) {
        ctx.omittedPaths.push(item);
      }
    }
  }

  const messagesRaw = pickField(input, source, ["messages", "transcript"]);
  const messages = Array.isArray(messagesRaw) ? messagesRaw : [];
  const eventsRaw = pickField(input, source, ["events"]);
  const events = Array.isArray(eventsRaw) ? eventsRaw : [];
  const explicitToolCallsRaw = pickField(input, source, ["toolCalls"]);
  const explicitToolCalls = Array.isArray(explicitToolCallsRaw) ? explicitToolCallsRaw : undefined;

  const calls: IntermediateToolCall[] = [];
  const callByRawId = new Map<string, number>();
  const ensureCall = (rawIdRaw: unknown, name: string, args: unknown): number => {
    const rawId = text(rawIdRaw);
    if (rawId && callByRawId.has(rawId)) {
      const existingIndex = callByRawId.get(rawId)!;
      const existing = calls[existingIndex]!;
      if (args !== undefined && existing.arguments === undefined) existing.arguments = args;
      if (name && !existing.name) existing.name = name;
      return existingIndex;
    }
    const call: IntermediateToolCall = {
      id: `call-${calls.length + 1}`,
      ...(rawId ? { rawId } : {}),
      name,
      ...(args !== undefined ? { arguments: args } : {}),
    };
    calls.push(call);
    const index = calls.length - 1;
    if (rawId) callByRawId.set(rawId, index);
    return index;
  };
  const findCallByRawId = (rawIdRaw: unknown): IntermediateToolCall | undefined => {
    const rawId = text(rawIdRaw);
    if (!rawId) return undefined;
    const index = callByRawId.get(rawId);
    return index === undefined ? undefined : calls[index];
  };

  if (explicitToolCalls) {
    explicitToolCalls.forEach((raw, index) => {
      if (!isRecord(raw)) return;
      const name = text(raw.name) ?? text(raw.toolName) ?? text(raw.function_name) ?? "";
      if (!name) return;
      const callIndex = ensureCall(raw.id ?? raw.callId ?? raw.tool_call_id, name, raw.arguments);
      const call = calls[callIndex]!;
      if (typeof raw.status === "string") call.status = raw.status;
      for (const field of ["result", "output", "content", "rawOutput", "raw_output", "toolOutput", "tool_output"]) {
        if (raw[field] !== undefined && raw[field] !== null) {
          addOmitted(ctx, `/toolCalls/${index}/${field}`, "tool_output", "raw tool output omitted");
        }
      }
    });
  }

  const derivedTurns: string[] = [];
  const assistantTexts: string[] = [];
  const derivedFailures: unknown[] = [];

  messages.forEach((rawMessage, index) => {
    if (!isRecord(rawMessage)) return;
    if (isHiddenMessage(rawMessage)) {
      addOmitted(ctx, `/messages/${index}`, "hidden_transcript", "hidden transcript row omitted");
      return;
    }
    const role = (text(rawMessage.role) ?? "").toLowerCase();
    if (role === "system") {
      addOmitted(ctx, `/messages/${index}`, "system_message", "system message omitted");
      return;
    }
    if (role === "tool") {
      const call = findCallByRawId(rawMessage.callId ?? rawMessage.call_id ?? rawMessage.toolCallId);
      if (call) {
        const content = rawMessage.content;
        const contentRecord = isRecord(content) ? content : {};
        const isError =
          rawMessage.isError === true ||
          rawMessage.is_error === true ||
          contentRecord.outcome === "error" ||
          contentRecord.isError === true ||
          typeof rawMessage.error === "string";
        if (isError) call.status = "error";
        else if (!call.status) call.status = "ok";
      }
      addOmitted(ctx, `/messages/${index}`, "tool_output", "raw tool output omitted");
      return;
    }
    const contentText = asText(rawMessage.content);
    if (role === "user") {
      if (contentText !== undefined && contentText.trim().length > 0) derivedTurns.push(contentText);
      return;
    }
    if (role === "assistant" || role === "agent") {
      if (contentText !== undefined && contentText.trim().length > 0) assistantTexts.push(contentText);
      const toolCallsRaw = rawMessage.toolCalls ?? rawMessage.tool_calls;
      if (Array.isArray(toolCallsRaw)) {
        toolCallsRaw.forEach((rawCall, callIndex) => {
          if (!isRecord(rawCall)) return;
          const name = text(rawCall.name) ?? text(rawCall.function_name) ?? "";
          if (!name) return;
          const indexInCalls = ensureCall(
            rawCall.callId ?? rawCall.id ?? rawCall.tool_call_id,
            name,
            rawCall.arguments ?? rawCall.args,
          );
          const call = calls[indexInCalls]!;
          if (typeof rawCall.status === "string") call.status = rawCall.status;
          for (const field of ["result", "output"]) {
            if (rawCall[field] !== undefined && rawCall[field] !== null) {
              addOmitted(ctx, `/messages/${index}/toolCalls/${callIndex}/${field}`, "tool_output", "raw tool output omitted");
            }
          }
        });
      }
      return;
    }
  });

  events.forEach((rawEvent, index) => {
    if (!isRecord(rawEvent)) return;
    const type = text(rawEvent.type) ?? "";
    const data = isRecord(rawEvent.data) ? rawEvent.data : {};
    if (type === "tool.requested") {
      const name = text(data.toolName) ?? text(data.name);
      if (name) ensureCall(data.callId ?? data.id, name, data.arguments);
      return;
    }
    if (type === "tool.completed") {
      const call = findCallByRawId(data.callId ?? data.id);
      if (call) call.status = data.isError === true ? "error" : "ok";
      let omittedAny = false;
      for (const field of ["result", "output", "rawOutput", "raw_output", "toolOutput", "tool_output"]) {
        if (data[field] !== undefined && data[field] !== null) {
          addOmitted(ctx, `/events/${index}/data/${field}`, "tool_output", "raw tool output omitted");
          omittedAny = true;
        }
      }
      if (data.isError === true || omittedAny) {
        if (data.isError === true) {
          derivedFailures.push({
            source: "run_event",
            code: text(data.code) ?? "TOOL_FAILED",
            message: text(data.message) ?? text(data.reason) ?? "tool call failed",
            at: iso(rawEvent.created_at),
            toolName: text(data.toolName) ?? call?.name ?? null,
          });
        }
      }
      return;
    }
    if (type === "tool.denied") {
      const call = findCallByRawId(data.callId ?? data.id);
      if (call) call.status = "denied";
      derivedFailures.push({
        source: "run_event",
        code: text(data.code) ?? text(data.reasonCode) ?? "TOOL_DENIED",
        message: text(data.message) ?? text(data.reason) ?? "tool call denied",
        at: iso(rawEvent.created_at),
        toolName: text(data.toolName) ?? call?.name ?? null,
      });
      return;
    }
    if (type === "tool.timed_out") {
      const call = findCallByRawId(data.callId ?? data.id);
      if (call) call.status = "error";
      derivedFailures.push({
        source: "run_event",
        code: text(data.code) ?? "TOOL_TIMED_OUT",
        message: text(data.message) ?? "tool call timed out",
        at: iso(rawEvent.created_at),
        toolName: text(data.toolName) ?? call?.name ?? null,
      });
      return;
    }
    if (type === "run.failed" || type === "run.error" || type === "access.denied") {
      derivedFailures.push({
        source: "run_event",
        code: text(data.code) ?? text(data.reasonCode) ?? type,
        message: text(data.message) ?? text(data.reason) ?? type,
        at: iso(rawEvent.created_at),
      });
    }
  });

  // Explicit turns take precedence; otherwise derive user turns from visible messages.
  const explicitTurnsRaw = pickField(input, source, ["turns"]);
  let allTurns: string[];
  if (Array.isArray(explicitTurnsRaw)) {
    allTurns = explicitTurnsRaw
      .map((entry) => normalizeTurnContent(entry))
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  } else {
    allTurns = derivedTurns;
  }
  const fallbackPrompt =
    text(nestedInput.prompt) ??
    text(nestedInput.content) ??
    text(nestedInput.message) ??
    text(source.prompt) ??
    (typeof input.input === "string" ? input.input : undefined);
  if (allTurns.length === 0 && fallbackPrompt && fallbackPrompt.trim().length > 0) {
    allTurns = [fallbackPrompt];
  }
  let selectedTurns: string[];
  if (selection.turnIndexes) {
    selectedTurns = selection.turnIndexes.map((turnIndex) => {
      if (turnIndex >= allTurns.length) {
        throw new CaptureError(400, "INVALID_SELECTION", `turn index ${turnIndex} is out of range`, {
          fieldPath: "selection.turnIndexes",
        });
      }
      return allTurns[turnIndex]!;
    });
  } else {
    selectedTurns = allTurns;
  }
  if (selectedTurns.length === 0) {
    throw new CaptureError(400, "EMPTY_SELECTION", "capture source has no user turns to select", {
      fieldPath: "/turns",
    });
  }
  const turns = selectedTurns.map((content, index) => ({
    content: sanitizeStringValue(content, `/turns/${index}/content`, ctx),
  }));

  const observed: CapturePayload["observed"] = {};

  const outputRaw = pickField(input, source, ["output"]);
  const nestedOutput = isRecord(outputRaw) ? outputRaw : {};
  const finalOutputSource = pickField(input, source, ["finalOutput", "final_output"]);
  const finalOutputRaw =
    asText(finalOutputSource) ??
    (typeof outputRaw === "string"
      ? outputRaw
      : asText(nestedOutput.output ?? nestedOutput.content ?? nestedOutput.text ?? nestedOutput.finalOutput)) ??
    (assistantTexts.length > 0 ? assistantTexts[assistantTexts.length - 1]! : undefined);
  if (finalOutputRaw !== undefined && finalOutputRaw.length > 0) {
    if (selectionIncludesObserved(selection, "finalOutput")) {
      observed.finalOutput = sanitizeStringValue(finalOutputRaw, "/observed/finalOutput", ctx);
    } else {
      addOmitted(ctx, "/observed/finalOutput", "selection", "field not selected");
    }
  }

  const assistantTranscriptSource = pickField(input, source, ["assistantTranscript", "assistant_transcript"]);
  const assistantTranscriptRaw =
    asText(assistantTranscriptSource) ?? (assistantTexts.length > 0 ? assistantTexts.join("\n") : undefined);
  if (assistantTranscriptRaw !== undefined && assistantTranscriptRaw.length > 0) {
    if (selectionIncludesObserved(selection, "assistantTranscript")) {
      observed.assistantTranscript = sanitizeStringValue(
        assistantTranscriptRaw,
        "/observed/assistantTranscript",
        ctx,
      );
    } else {
      addOmitted(ctx, "/observed/assistantTranscript", "selection", "field not selected");
    }
  }

  if (calls.length > 0) {
    if (selectionIncludesObserved(selection, "toolCalls")) {
      const sanitizedCalls: CaptureObservedToolCall[] = calls.map((call, index) => {
        const entry: CaptureObservedToolCall = {
          id: call.id,
          name: sanitizeStringValue(call.name, `/observed/toolCalls/${index}/name`, ctx),
        };
        if (call.arguments !== undefined) {
          entry.arguments = sanitizeValue(call.arguments, `/observed/toolCalls/${index}/arguments`, ctx);
        }
        if (call.status !== undefined) {
          entry.status = sanitizeStringValue(call.status, `/observed/toolCalls/${index}/status`, ctx);
        }
        return entry;
      });
      observed.toolCalls = sanitizedCalls;
    } else {
      addOmitted(ctx, "/observed/toolCalls", "selection", "field not selected");
    }
  }

  const outcomeSourceRaw = pickField(input, source, ["outcomeState", "outcome_state", "outcome"]);
  const outcomeFallback =
    isRecord(source.environmentOutcome) && source.environmentOutcome.state !== undefined
      ? source.environmentOutcome.state
      : undefined;
  const outcomeRaw = outcomeSourceRaw !== undefined ? outcomeSourceRaw : outcomeFallback;
  if (outcomeRaw !== undefined) {
    if (selectionIncludesObserved(selection, "outcomeState")) {
      const sanitizedOutcome = sanitizeValue(outcomeRaw, "/observed/outcomeState", ctx);
      observed.outcomeState = isRecord(sanitizedOutcome)
        ? sanitizedOutcome
        : { value: sanitizedOutcome };
    } else {
      addOmitted(ctx, "/observed/outcomeState", "selection", "field not selected");
    }
  }

  const explicitFailuresRaw = pickField(input, source, ["failures"]);
  const failuresList: unknown[] = [];
  if (Array.isArray(explicitFailuresRaw)) {
    failuresList.push(...explicitFailuresRaw);
  } else {
    failuresList.push(...derivedFailures);
    const errorRaw = pickField(input, source, ["error"]);
    if (typeof errorRaw === "string" && errorRaw.trim()) {
      failuresList.push({ source: sourceKind, code: "ERROR", message: errorRaw });
    } else if (isRecord(errorRaw) && Object.keys(errorRaw).length > 0) {
      failuresList.push({
        source: sourceKind,
        code: text(errorRaw.code) ?? "ERROR",
        message: asText(errorRaw.message ?? errorRaw) ?? "source failed",
        at: iso(errorRaw.at ?? errorRaw.timestamp),
      });
    }
  }
  if (failuresList.length > 0) {
    if (selectionIncludesObserved(selection, "failures")) {
      observed.failures = sanitizeValue(failuresList, "/observed/failures", ctx) as unknown[];
    } else {
      addOmitted(ctx, "/observed/failures", "selection", "field not selected");
    }
  }

  const payload: CapturePayload = {
    schemaVersion: "1.0",
    kind: "EvaluationCapture",
    sourceKind,
    provenanceRef,
    turns,
    observed,
    defaults: { mode: "mock", expectedBehavior: null },
    omitted: [...ctx.omittedPaths],
  };
  const maskingReport: CaptureMaskingReport = {
    entries: ctx.entries,
    omittedPaths: [...ctx.omittedPaths],
  };
  return { payload, maskingReport };
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

function serializeProposalRow(row: Record<string, unknown>): Record<string, unknown> {
  const status = String(row.status ?? "pending_review");
  const includeContent = status === "pending_review" || status === "approved";
  const out: Record<string, unknown> = {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    sourceKind: row.source_kind,
    sourceId: row.source_id ?? null,
    sourceSessionId: row.source_session_id ?? null,
    sourceTrialId: row.source_trial_id ?? null,
    sourcePrincipalId: row.source_principal_id ?? null,
    sourceFingerprint: row.source_fingerprint,
    selection: row.selection ?? {},
    provenanceRef: row.provenance_ref,
    transformVersion: row.transform_version,
    status,
    revision: Number(row.revision),
    payloadDigest: row.payload_digest,
    expiresAt: iso(row.expires_at),
    createdByPrincipalId: row.created_by_principal_id ?? null,
    reviewedByPrincipalId: row.reviewed_by_principal_id ?? null,
    reviewedAt: iso(row.reviewed_at),
    rejectedByPrincipalId: row.rejected_by_principal_id ?? null,
    rejectedAt: iso(row.rejected_at),
    rejectionReason: row.rejection_reason ?? null,
    expiredAt: iso(row.expired_at),
    withdrawnByPrincipalId: row.withdrawn_by_principal_id ?? null,
    withdrawnAt: iso(row.withdrawn_at),
    withdrawalReason: row.withdrawal_reason ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
  if (includeContent && "payload" in row) out.payload = row.payload;
  if (includeContent && "masking_report" in row) out.maskingReport = row.masking_report;
  return out;
}

export function serializeCaptureProposal(row: Record<string, unknown>): Record<string, unknown> {
  return serializeProposalRow(row);
}

export function serializeCaptureCase(row: Record<string, unknown>): Record<string, unknown> {
  const status = String(row.status ?? "active");
  const includeContent = status === "active";
  const out: Record<string, unknown> = {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    proposalId: row.proposal_id,
    revision: Number(row.revision),
    digest: row.digest,
    provenanceRef: row.provenance_ref,
    status,
    createdByPrincipalId: row.created_by_principal_id ?? null,
    reviewedByPrincipalId: row.reviewed_by_principal_id ?? null,
    createdAt: iso(row.created_at),
    withdrawnAt: iso(row.withdrawn_at),
    withdrawalReason: row.withdrawal_reason ?? null,
  };
  if (includeContent && "payload" in row) out.payload = row.payload;
  if (includeContent && "controls" in row) out.controls = row.controls;
  return out;
}

function captureTombstone(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    sourceKind: row.source_kind,
    sourceFingerprint: row.source_fingerprint,
    provenanceRef: row.provenance_ref,
    payloadDigest: row.payload_digest,
    status: row.status,
    revision: Number(row.revision),
    expiresAt: iso(row.expires_at),
    createdByPrincipalId: row.created_by_principal_id ?? null,
    reviewedByPrincipalId: row.reviewed_by_principal_id ?? null,
    reviewedAt: iso(row.reviewed_at),
    rejectedByPrincipalId: row.rejected_by_principal_id ?? null,
    rejectedAt: iso(row.rejected_at),
    rejectionReason: row.rejection_reason ?? null,
    expiredAt: iso(row.expired_at),
    withdrawnByPrincipalId: row.withdrawn_by_principal_id ?? null,
    withdrawnAt: iso(row.withdrawn_at),
    withdrawalReason: row.withdrawal_reason ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

// ---------------------------------------------------------------------------
// Query helpers (accept Database or a transaction client)
// ---------------------------------------------------------------------------

type QueryRunner = {
  query: (text: string, values?: unknown[]) => Promise<unknown>;
};

export type CaptureDb = Database | QueryRunner;

async function q<T extends Record<string, unknown>>(
  runner: QueryRunner,
  sql: string,
  values: unknown[] = [],
): Promise<T[]> {
  const result = (await runner.query(sql, values)) as T[] | { rows?: T[] };
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.rows)) return result.rows;
  return [];
}

async function qOne<T extends Record<string, unknown>>(
  runner: QueryRunner,
  sql: string,
  values: unknown[] = [],
): Promise<T | undefined> {
  const rows = await q<T>(runner, sql, values);
  return rows[0];
}

function hasTransaction(db: CaptureDb): db is Database {
  return typeof (db as Database).tx === "function";
}

async function withTx<T>(db: CaptureDb, fn: (client: QueryRunner) => Promise<T>): Promise<T> {
  if (hasTransaction(db)) {
    return db.tx(async (client) => fn(client as unknown as QueryRunner));
  }
  return fn(db as QueryRunner);
}

function scopeSql(alias: string, start: number): string {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${col("tenant_id")} = $${start} and ((${col("project_id")} = $${start + 1} and ${col("environment_id")} = $${start + 2}) or ($${start + 3}::boolean and ${col("project_id")} is null and ${col("environment_id")} is null)))`;
}

function scopeArgs(scope: CaptureScope): [string, string | null, string | null, boolean] {
  return [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault];
}

function sourceFingerprint(scope: CaptureScope, kind: CaptureSourceKind, id: string): string {
  return createHash("sha256")
    .update(`${scope.tenantId}:${scope.projectId ?? ""}:${scope.environmentId ?? ""}:${kind}:${id}`)
    .digest("hex");
}

function safeReason(reason: unknown): string | null {
  if (typeof reason !== "string") return null;
  const trimmed = reason.trim();
  if (!trimmed) return null;
  return redactSecrets(trimmed).slice(0, 1000);
}

// ---------------------------------------------------------------------------
// Source loading (all lookups scope-filtered)
// ---------------------------------------------------------------------------

interface LoadedSource {
  raw: CaptureTransformInput;
  sourceId: string;
  sourceSessionId: string | null;
  sourceTrialId: string | null;
  sourcePrincipalId: string | null;
}

async function loadSessionMessages(
  runner: QueryRunner,
  scope: CaptureScope,
  sessionIds: string[],
): Promise<unknown[]> {
  if (sessionIds.length === 0) return [];
  const transcript = await q<Record<string, unknown>>(
    runner,
    `select role, payload, ui_visible, metadata, sequence, created_at
     from session_transcript
     where session_id = any($1::text[])
     order by created_at asc, sequence asc limit 2000`,
    [sessionIds],
  );
  if (transcript.length > 0) {
    return transcript.map((row) => {
      const payload = isRecord(row.payload) ? row.payload : {};
      return {
        role: row.role,
        content: payload.content ?? "",
        toolCalls: payload.toolCalls ?? payload.tool_calls,
        callId: payload.callId ?? payload.call_id ?? payload.toolCallId,
        ui_visible: row.ui_visible,
        metadata: row.metadata,
      };
    });
  }
  const messages = await q<Record<string, unknown>>(
    runner,
    `select payload from session_messages where session_id = any($1::text[]) order by sequence asc limit 2000`,
    [sessionIds],
  );
  return messages.map((row) => {
    const payload = isRecord(row.payload) ? row.payload : {};
    return {
      role: payload.role ?? "user",
      content: payload.content ?? payload.text ?? "",
      toolCalls: payload.toolCalls ?? payload.tool_calls,
      callId: payload.callId ?? payload.call_id ?? payload.toolCallId,
    };
  });
}

async function scopedSessionsExists(
  runner: QueryRunner,
  scope: CaptureScope,
  sessionId: string,
): Promise<boolean> {
  const row = await qOne<{ session_id: string }>(
    runner,
    `select session_id from sessions where session_id = $1 and ${scopeSql("", 2)}`,
    [sessionId, ...scopeArgs(scope)],
  );
  return Boolean(row);
}

function runOutputText(output: unknown): string | undefined {
  if (typeof output === "string") return output;
  if (!isRecord(output)) return undefined;
  return (
    text(output.output) ??
    text(output.content) ??
    text(output.text) ??
    text(output.finalOutput) ??
    text(output.final_output)
  );
}

function promptFromInput(input: unknown): string | undefined {
  if (typeof input === "string") return input;
  if (!isRecord(input)) return undefined;
  return (
    text(input.prompt) ??
    text(input.content) ??
    text(input.message) ??
    text(input.text) ??
    text(input.question)
  );
}

function errorFailure(error: unknown, sourceKind: CaptureSourceKind): Array<Record<string, unknown>> {
  if (error === null || error === undefined) return [];
  if (typeof error === "string") return error.trim() ? [{ source: sourceKind, code: "ERROR", message: error }] : [];
  if (isRecord(error) && Object.keys(error).length > 0) {
    return [
      {
        source: sourceKind,
        code: text(error.code) ?? "ERROR",
        message: asText(error.message ?? error) ?? "source failed",
        at: iso(error.at ?? error.timestamp),
      },
    ];
  }
  return [];
}

function evaluationTrialTurnsFromSuite(
  suitePayload: unknown,
  taskId: string,
  datasetRowId: string | null,
  datasetRows: Array<Record<string, unknown>>,
): string[] {
  const payload = isRecord(suitePayload) ? suitePayload : {};
  const tasks = Array.isArray(payload.tasks) ? payload.tasks : [];
  const task = tasks.find((entry) => isRecord(entry) && String(entry.id ?? "") === taskId);
  if (!isRecord(task)) return [];
  const taskTurns = Array.isArray(task.turns)
    ? task.turns
        .map((turn) => asText(isRecord(turn) ? (turn.content ?? turn.prompt) : turn))
        .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
  const datasetRef = isRecord(task.datasetRef) ? task.datasetRef : undefined;
  if (datasetRef && typeof datasetRef.name === "string" && datasetRows.length > 0) {
    const row = datasetRowId
      ? datasetRows.find((entry) => String(entry.id ?? "") === datasetRowId)
      : datasetRows[0];
    if (row && isRecord(row.input)) {
      if (Array.isArray(row.input.turns)) {
        const turns = row.input.turns
          .map((turn) => asText(isRecord(turn) ? (turn.content ?? turn.prompt) : turn))
          .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
        if (turns.length > 0) return turns;
      }
      const content = text(row.input.content) ?? text(row.input.prompt);
      if (content && content.trim().length > 0) return [content];
    }
  }
  return taskTurns;
}

async function loadEvaluationDatasetRows(
  runner: QueryRunner,
  scope: CaptureScope,
  datasetName: string,
): Promise<Array<Record<string, unknown>>> {
  const row = await qOne<{ payload: Record<string, unknown> | null }>(
    runner,
    `select r.payload from evaluation_datasets d
     join lateral (
       select payload from evaluation_dataset_revisions
       where dataset_id = d.id and tenant_id = d.tenant_id
       order by (status = 'published') desc, revision desc limit 1
     ) r on true
     where d.tenant_id = $1 and coalesce(d.project_id, '') = $2 and coalesce(d.environment_id, '') = $3
       and d.name = $4 and d.archived_at is null`,
    [scope.tenantId, scope.projectId ?? "", scope.environmentId ?? "", datasetName],
  );
  return Array.isArray(row?.payload?.rows)
    ? (row.payload.rows as Array<Record<string, unknown>>)
    : [];
}

async function loadEvaluationTrialRaw(
  runner: QueryRunner,
  scope: CaptureScope,
  trial: Record<string, unknown>,
  run: Record<string, unknown>,
): Promise<{ raw: CaptureTransformInput; sessionId: string | null; principalId: string | null }> {
  const summary = isRecord(trial.execution_summary) ? trial.execution_summary : {};
  const sessionId = text(trial.agent_session_id) ?? null;
  let messages: unknown[] = [];
  if (sessionId && (await scopedSessionsExists(runner, scope, sessionId))) {
    messages = await loadSessionMessages(runner, scope, [sessionId]);
  }
  const agentRunIds = Array.isArray(trial.agent_run_ids)
    ? trial.agent_run_ids.filter((entry): entry is string => typeof entry === "string")
    : [];
  const events: unknown[] = [];
  if (agentRunIds.length > 0) {
    const eventRows = await q<Record<string, unknown>>(
      runner,
      `select e.type, e.data, e.created_at from run_events e
       join runs r on r.id = e.run_id and r.tenant_id = e.tenant_id
       where e.tenant_id = $1 and e.run_id = any($2::text[]) and ${scopeSql("r", 3)}
         and e.type <> 'text.delta'
       order by e.id asc limit 1000`,
      [scope.tenantId, agentRunIds, ...scopeArgs(scope)],
    );
    events.push(...eventRows);
  }
  const turns: string[] = [];
  const suiteRow = await qOne<{ payload: unknown }>(
    runner,
    `select r.payload from evaluation_suite_revisions r
     join evaluation_suites s on s.id = r.suite_id and s.tenant_id = r.tenant_id
     where r.suite_id = $1 and r.revision = $2 and r.tenant_id = $3 and ${scopeSql("s", 4)}`,
    [
      String(run.suite_id),
      Number(run.suite_revision),
      scope.tenantId,
      ...scopeArgs(scope),
    ],
  );
  if (suiteRow) {
    const suitePayload = suiteRow.payload;
    const datasetRows: Array<Record<string, unknown>> = [];
    if (isRecord(suitePayload) && Array.isArray(suitePayload.tasks)) {
      const matchingTask = suitePayload.tasks.find(
        (entry) => isRecord(entry) && String(entry.id ?? "") === String(trial.task_id),
      );
      const datasetRef = isRecord(matchingTask) && isRecord(matchingTask.datasetRef) ? matchingTask.datasetRef : undefined;
      if (datasetRef && typeof datasetRef.name === "string") {
        datasetRows.push(...(await loadEvaluationDatasetRows(runner, scope, datasetRef.name)));
      }
    }
    turns.push(
      ...evaluationTrialTurnsFromSuite(
        suitePayload,
        String(trial.task_id),
        trial.dataset_row_id === null || trial.dataset_row_id === undefined ? null : String(trial.dataset_row_id),
        datasetRows,
      ),
    );
  }
  if (turns.length === 0 && messages.length === 0 && agentRunIds.length > 0) {
    const runs = await q<Record<string, unknown>>(
      runner,
      `select input from runs where tenant_id = $1 and id = any($2::text[]) and ${scopeSql("", 3)} order by created_at asc`,
      [scope.tenantId, agentRunIds, ...scopeArgs(scope)],
    );
    for (const runRow of runs) {
      const prompt = promptFromInput(runRow.input);
      if (prompt && prompt.trim()) turns.push(prompt);
    }
  }
  const summaryToolCalls = Array.isArray(summary.toolCalls) ? summary.toolCalls : undefined;
  const messagesHaveToolCalls = messages.some(
    (message) => isRecord(message) && Array.isArray(message.toolCalls) && message.toolCalls.length > 0,
  );
  const outcomeState = isRecord(summary.outcomeState) ? summary.outcomeState : undefined;
  const failures = errorFailure(trial.error, "evaluation_trial");
  return {
    raw: {
      sourceKind: "evaluation_trial",
      ...(turns.length > 0 ? { turns: turns.map((content) => ({ content })) } : {}),
      messages,
      events,
      finalOutput: summary.finalOutput,
      ...(summaryToolCalls && !messagesHaveToolCalls ? { toolCalls: summaryToolCalls } : {}),
      ...(outcomeState ? { outcomeState } : {}),
      ...(failures.length > 0 ? { failures } : {}),
      status: text(trial.status),
      error: trial.error ?? undefined,
    },
    sessionId,
    principalId: text(run.created_by_principal_id) ?? null,
  };
}

async function loadCaptureSource(
  runner: QueryRunner,
  scope: CaptureScope,
  source: { kind: CaptureSourceKind; id: string; sessionId?: string; trialId?: string },
): Promise<LoadedSource> {
  const sourceKind = source.kind;
  const id = source.id;

  if (sourceKind === "agent_run") {
    const run = await qOne<Record<string, unknown>>(
      runner,
      `select * from runs where id = $1 and ${scopeSql("", 2)}`,
      [id, ...scopeArgs(scope)],
    );
    if (!run) throw new CaptureError(404, "NOT_FOUND", "capture source run not found");
    let sessionId = source.sessionId ?? text(run.session_id) ?? null;
    if (source.sessionId) {
      if (!(await scopedSessionsExists(runner, scope, source.sessionId))) {
        throw new CaptureError(404, "NOT_FOUND", "capture source session not found");
      }
      sessionId = source.sessionId;
    }
    let messages: unknown[] = [];
    if (sessionId && (await scopedSessionsExists(runner, scope, sessionId))) {
      messages = await loadSessionMessages(runner, scope, [sessionId]);
    }
    const events = await q<Record<string, unknown>>(
      runner,
      `select type, data, created_at from run_events where tenant_id = $1 and run_id = $2 and type <> 'text.delta' order by id asc limit 1000`,
      [scope.tenantId, id],
    );
    const prompt = promptFromInput(run.input);
    if (messages.filter((m) => isRecord(m) && m.role === "user").length === 0 && prompt && prompt.trim()) {
      messages = [{ role: "user", content: prompt }, ...messages];
    }
    const output = isRecord(run.output) ? run.output : {};
    const failures = errorFailure(run.error, "agent_run");
    return {
      raw: {
        sourceKind,
        messages,
        events,
        finalOutput: runOutputText(run.output),
        ...(isRecord(output.outcomeState) ? { outcomeState: output.outcomeState } : {}),
        ...(failures.length > 0 ? { failures } : {}),
        status: text(run.status),
        error: run.error ?? undefined,
      },
      sourceId: id,
      sourceSessionId: sessionId,
      sourceTrialId: null,
      sourcePrincipalId: text(run.principal_id) ?? null,
    };
  }

  if (sourceKind === "session") {
    const session = await qOne<Record<string, unknown>>(
      runner,
      `select * from sessions where session_id = $1 and ${scopeSql("", 2)}`,
      [id, ...scopeArgs(scope)],
    );
    if (!session) throw new CaptureError(404, "NOT_FOUND", "capture source session not found");
    const sessions = await q<Record<string, unknown>>(
      runner,
      `select session_id from sessions
       where ${scopeSql("", 1)} and (session_id = $5 or root_session_id = $5)
       order by created_at asc`,
      [...scopeArgs(scope), id],
    );
    const sessionIds = [...new Set([id, ...sessions.map((row) => String(row.session_id))])];
    const messages = await loadSessionMessages(runner, scope, sessionIds);
    const runs = await q<Record<string, unknown>>(
      runner,
      `select * from runs where ${scopeSql("", 1)} and session_id = any($5::text[]) order by created_at asc`,
      [...scopeArgs(scope), sessionIds],
    );
    const runIds = runs.map((row) => String(row.id));
    const events =
      runIds.length > 0
        ? await q<Record<string, unknown>>(
            runner,
            `select type, data, created_at from run_events where tenant_id = $1 and run_id = any($2::text[]) and type <> 'text.delta' order by id asc limit 1000`,
            [scope.tenantId, runIds],
          )
        : [];
    const lastRun = runs.length > 0 ? runs[runs.length - 1]! : undefined;
    if (
      messages.filter((m) => isRecord(m) && m.role === "user").length === 0 &&
      lastRun &&
      promptFromInput(lastRun.input)?.trim()
    ) {
      messages.unshift({ role: "user", content: promptFromInput(lastRun.input) });
    }
    const failures = lastRun ? errorFailure(lastRun.error, "agent_run") : [];
    return {
      raw: {
        sourceKind,
        messages,
        events,
        ...(lastRun ? { finalOutput: runOutputText(lastRun.output) } : {}),
        ...(failures.length > 0 ? { failures } : {}),
        ...(lastRun && text(lastRun.status) ? { status: text(lastRun.status) } : {}),
        ...(lastRun && lastRun.error ? { error: lastRun.error } : {}),
      },
      sourceId: id,
      sourceSessionId: source.sessionId ?? id,
      sourceTrialId: null,
      sourcePrincipalId: text(lastRun?.principal_id) ?? null,
    };
  }

  if (sourceKind === "workflow_run") {
    const workflowRun = await qOne<Record<string, unknown>>(
      runner,
      `select * from workflow_runs where id = $1 and ${scopeSql("", 2)}`,
      [id, ...scopeArgs(scope)],
    );
    if (!workflowRun) throw new CaptureError(404, "NOT_FOUND", "capture source workflow run not found");
    const waits = await q<Record<string, unknown>>(
      runner,
      `select * from workflow_run_waits where tenant_id = $1 and run_id = $2 order by created_at asc`,
      [scope.tenantId, id],
    );
    const revision = await qOne<Record<string, unknown>>(
      runner,
      `select r.* from workflow_revisions r
       join workflows w on w.id = r.workflow_id and w.tenant_id = r.tenant_id
       where r.workflow_id = $1 and r.revision = $2 and r.tenant_id = $3 and ${scopeSql("w", 4)}`,
      [
        String(workflowRun.workflow_id),
        Number(workflowRun.workflow_revision),
        scope.tenantId,
        ...scopeArgs(scope),
      ],
    );
    const definition = isRecord(workflowRun.definition)
      ? workflowRun.definition
      : isRecord(revision?.definition)
        ? revision.definition
        : {};
    const rawInput = workflowRun.input;
    const messages: unknown[] = [];
    if (isRecord(rawInput)) {
      if (Array.isArray(rawInput.messages)) messages.push(...rawInput.messages);
      if (Array.isArray(rawInput.turns)) {
        messages.push(
          ...rawInput.turns.map((turn) => ({
            role: "user",
            content: normalizeTurnContent(turn) ?? "",
          })),
        );
      }
    }
    const prompt = promptFromInput(rawInput);
    if (prompt && prompt.trim()) messages.unshift({ role: "user", content: prompt });
    else if (
      messages.length === 0 &&
      rawInput !== null &&
      rawInput !== undefined &&
      (!isRecord(rawInput) || Object.keys(rawInput).length > 0) &&
      !(typeof rawInput === "string" && !rawInput.trim())
    ) {
      messages.unshift({ role: "user", content: asText(rawInput) ?? "" });
    }
    if (messages.length === 0 && waits.length > 0) {
      for (const wait of waits) {
        const waitPrompt = text(wait.prompt);
        if (waitPrompt && waitPrompt.trim()) messages.push({ role: "user", content: waitPrompt });
      }
    }
    const state = isRecord(workflowRun.state) ? workflowRun.state : {};
    const outcomeState: Record<string, unknown> = {
      status: workflowRun.status,
      ...(isRecord(state.facts) ? { facts: state.facts } : {}),
      ...(workflowRun.current_step !== null && workflowRun.current_step !== undefined
        ? { currentStep: workflowRun.current_step }
        : {}),
      ...(workflowRun.result !== null && workflowRun.result !== undefined ? { result: workflowRun.result } : {}),
    };
    const steps = Array.isArray((definition as Record<string, unknown>).steps)
      ? ((definition as Record<string, unknown>).steps as unknown[])
      : [];
    const toolCalls = steps
      .filter((step): step is Record<string, unknown> => isRecord(step) && step.kind === "tool" && typeof step.tool === "string")
      .map((step) => ({
        name: String(step.tool),
        arguments: isRecord(step.arguments) ? step.arguments : {},
        status: "ok",
      }));
    const resultRecord = isRecord(workflowRun.result) ? workflowRun.result : undefined;
    const finalOutput =
      typeof workflowRun.result === "string"
        ? workflowRun.result
        : resultRecord
          ? runOutputText(resultRecord) ?? asText(workflowRun.result)
          : undefined;
    const failures = errorFailure(workflowRun.error, "workflow_run");
    return {
      raw: {
        sourceKind,
        messages,
        finalOutput,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        outcomeState,
        ...(failures.length > 0 ? { failures } : {}),
        status: text(workflowRun.status),
        error: workflowRun.error ?? undefined,
      },
      sourceId: id,
      sourceSessionId: null,
      sourceTrialId: null,
      sourcePrincipalId: text(workflowRun.created_by_principal_id) ?? null,
    };
  }

  if (sourceKind === "evaluation_run" || sourceKind === "evaluation_trial") {
    if (sourceKind === "evaluation_run") {
      const run = await qOne<Record<string, unknown>>(
        runner,
        `select * from evaluation_runs where id = $1 and ${scopeSql("", 2)}`,
        [id, ...scopeArgs(scope)],
      );
      if (!run) throw new CaptureError(404, "NOT_FOUND", "capture source evaluation run not found");
      const trials = await q<Record<string, unknown>>(
        runner,
        `select * from evaluation_trials where run_id = $1 and tenant_id = $2
         order by (status = 'failed') desc, trial_id asc limit 200`,
        [id, scope.tenantId],
      );
      let trial = source.trialId
        ? trials.find((row) => String(row.id) === source.trialId || String(row.trial_id) === source.trialId)
        : trials.find((row) => row.status === "failed" || row.passed === false) ?? trials[0];
      if (!trial && source.trialId) {
        trial = await qOne<Record<string, unknown>>(
          runner,
          `select * from evaluation_trials where run_id = $1 and tenant_id = $2 and (id = $3 or trial_id = $3) limit 1`,
          [id, scope.tenantId, source.trialId],
        );
      }
      if (!trial) {
        const failures = errorFailure(run.error, "evaluation_run");
        return {
          raw: {
            sourceKind,
            messages: [],
            finalOutput: undefined,
            ...(failures.length > 0 ? { failures } : {}),
            status: text(run.status),
          },
          sourceId: id,
          sourceSessionId: null,
          sourceTrialId: null,
          sourcePrincipalId: text(run.created_by_principal_id) ?? null,
        };
      }
      const loaded = await loadEvaluationTrialRaw(runner, scope, trial, run);
      loaded.raw.sourceKind = sourceKind;
      return {
        raw: loaded.raw,
        sourceId: id,
        sourceSessionId: source.sessionId ?? loaded.sessionId,
        sourceTrialId: source.trialId ?? text(trial.trial_id) ?? null,
        sourcePrincipalId: loaded.principalId,
      };
    }
    const trial = await qOne<Record<string, unknown>>(
      runner,
      `select t.*, r.suite_id, r.suite_revision, r.candidate, r.mode, r.status as run_status,
              r.created_by_principal_id as run_created_by_principal_id
       from evaluation_trials t
       join evaluation_runs r on r.id = t.run_id and r.tenant_id = t.tenant_id
       where t.tenant_id = $1 and ${scopeSql("r", 2)}
         and (t.id = $6 or (t.run_id = $6 and ($7::text is null or t.trial_id = $7 or t.id = $7)))
       order by (t.id = $6) desc, (t.status = 'failed') desc, t.trial_id asc
       limit 1`,
      [scope.tenantId, ...scopeArgs(scope), id, source.trialId ?? null],
    );
    if (!trial) throw new CaptureError(404, "NOT_FOUND", "capture source evaluation trial not found");
    const run = await qOne<Record<string, unknown>>(
      runner,
      `select * from evaluation_runs where id = $1 and ${scopeSql("", 2)}`,
      [String(trial.run_id), ...scopeArgs(scope)],
    );
    if (!run) throw new CaptureError(404, "NOT_FOUND", "capture source evaluation trial not found");
    const loaded = await loadEvaluationTrialRaw(runner, scope, trial, run);
    loaded.raw.sourceKind = sourceKind;
    return {
      raw: loaded.raw,
      sourceId: id,
      sourceSessionId: source.sessionId ?? loaded.sessionId,
      sourceTrialId: source.trialId ?? text(trial.trial_id) ?? null,
      sourcePrincipalId: loaded.principalId,
    };
  }

  if (sourceKind === "draft_test_run") {
    const testRun = await qOne<Record<string, unknown>>(
      runner,
      `select t.* from agent_draft_test_runs t
       join agent_drafts d on d.id = t.draft_id and d.tenant_id = t.tenant_id
       where t.id = $1 and t.tenant_id = $2 and ${scopeSql("d", 3)}`,
      [id, scope.tenantId, ...scopeArgs(scope)],
    );
    if (!testRun) throw new CaptureError(404, "NOT_FOUND", "capture source draft test run not found");
    let run: Record<string, unknown> | undefined;
    if (typeof testRun.run_id === "string" && testRun.run_id) {
      run = await qOne<Record<string, unknown>>(
        runner,
        `select * from runs where id = $1 and ${scopeSql("", 2)}`,
        [testRun.run_id, ...scopeArgs(scope)],
      );
    }
    const sessionId = source.sessionId ?? text(testRun.session_id) ?? text(run?.session_id) ?? null;
    let messages: unknown[] = [];
    if (sessionId && (await scopedSessionsExists(runner, scope, sessionId))) {
      messages = await loadSessionMessages(runner, scope, [sessionId]);
    }
    const events =
      run && typeof run.id === "string"
        ? await q<Record<string, unknown>>(
            runner,
            `select type, data, created_at from run_events where tenant_id = $1 and run_id = $2 and type <> 'text.delta' order by id asc limit 1000`,
            [scope.tenantId, run.id],
          )
        : [];
    const prompt = run ? promptFromInput(run.input) : undefined;
    if (messages.filter((m) => isRecord(m) && m.role === "user").length === 0 && prompt && prompt.trim()) {
      messages = [{ role: "user", content: prompt }, ...messages];
    }
    const failures = run ? errorFailure(run.error, "draft_test_run") : [];
    if (failures.length === 0 && testRun.status === "failed") {
      failures.push({ source: "draft_test_run", code: "DRAFT_TEST_FAILED", message: "draft test run failed" });
    }
    return {
      raw: {
        sourceKind,
        messages,
        events,
        finalOutput: runOutputText(run?.output) ?? text(testRun.output),
        outcomeState: {
          mode: testRun.mode,
          status: testRun.status,
          sideEffects: Array.isArray(testRun.side_effects) ? testRun.side_effects : [],
        },
        ...(failures.length > 0 ? { failures } : {}),
        status: text(testRun.status),
        ...(run?.error ? { error: run.error } : {}),
      },
      sourceId: id,
      sourceSessionId: sessionId,
      sourceTrialId: null,
      sourcePrincipalId: text(testRun.created_by_principal_id) ?? text(run?.principal_id) ?? null,
    };
  }

  throw new CaptureError(400, "UNSUPPORTED_SOURCE", "unsupported capture source kind", {
    fieldPath: "source.kind",
  });
}

async function sourceAccessMetadata(
  runner: QueryRunner,
  scope: CaptureScope,
  source: { kind: CaptureSourceKind; id: string | null; sessionId?: string | null; trialId?: string | null },
): Promise<Record<string, unknown>> {
  const base = {
    sourceKind: source.kind,
    existsInScope: false,
    sessionExistsInScope: null as boolean | null,
    trialExistsInScope: null as boolean | null,
  };
  if (!source.id) return base;
  if (source.kind === "agent_run") {
    const run = await qOne<{ id: string; session_id: string | null }>(
      runner,
      `select id, session_id from runs where id = $1 and ${scopeSql("", 2)}`,
      [source.id, ...scopeArgs(scope)],
    );
    if (!run) return base;
    const sessionId = source.sessionId ?? run.session_id;
    base.existsInScope = true;
    base.sessionExistsInScope = sessionId ? await scopedSessionsExists(runner, scope, sessionId) : null;
    return base;
  }
  if (source.kind === "session") {
    base.existsInScope = await scopedSessionsExists(runner, scope, source.id);
    return base;
  }
  if (source.kind === "workflow_run") {
    base.existsInScope = Boolean(
      await qOne(
        runner,
        `select id from workflow_runs where id = $1 and ${scopeSql("", 2)}`,
        [source.id, ...scopeArgs(scope)],
      ),
    );
    return base;
  }
  if (source.kind === "evaluation_run") {
    base.existsInScope = Boolean(
      await qOne(
        runner,
        `select id from evaluation_runs where id = $1 and ${scopeSql("", 2)}`,
        [source.id, ...scopeArgs(scope)],
      ),
    );
    return base;
  }
  if (source.kind === "evaluation_trial") {
    const trial = await qOne<{ id: string }>(
      runner,
      `select t.id from evaluation_trials t
       join evaluation_runs r on r.id = t.run_id and r.tenant_id = t.tenant_id
       where t.tenant_id = $1 and ${scopeSql("r", 2)}
         and (t.id = $6 or (t.run_id = $6 and ($7::text is null or t.trial_id = $7 or t.id = $7)))
       limit 1`,
      [scope.tenantId, ...scopeArgs(scope), source.id, source.trialId ?? null],
    );
    base.existsInScope = Boolean(trial);
    base.trialExistsInScope = Boolean(trial);
    return base;
  }
  if (source.kind === "draft_test_run") {
    const testRun = await qOne<{ id: string }>(
      runner,
      `select t.id from agent_draft_test_runs t
       join agent_drafts d on d.id = t.draft_id and d.tenant_id = t.tenant_id
       where t.id = $1 and t.tenant_id = $2 and ${scopeSql("d", 3)}`,
      [source.id, scope.tenantId, ...scopeArgs(scope)],
    );
    base.existsInScope = Boolean(testRun);
    return base;
  }
  return base;
}

async function proposalSourceAccess(
  runner: QueryRunner,
  scope: CaptureScope,
  row: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return sourceAccessMetadata(runner, scope, {
    kind: row.source_kind as CaptureSourceKind,
    id: typeof row.source_id === "string" ? row.source_id : null,
    sessionId: typeof row.source_session_id === "string" ? row.source_session_id : null,
    trialId: typeof row.source_trial_id === "string" ? row.source_trial_id : null,
  });
}

async function loadProposalScoped(
  runner: QueryRunner,
  scope: CaptureScope,
  id: string,
  forUpdate = false,
): Promise<Record<string, unknown> | undefined> {
  return qOne<Record<string, unknown>>(
    runner,
    `select * from evaluation_capture_proposals
     where id = $1 and ${scopeSql("", 2)}${forUpdate ? " for update" : ""}`,
    [id, ...scopeArgs(scope)],
  );
}

// ---------------------------------------------------------------------------
// Lifecycle: propose / list / inspect
// ---------------------------------------------------------------------------

export interface ProposeEvaluationCaptureInput {
  scope: CaptureScope;
  principalId: string;
  source: { kind: CaptureSourceKind; id: string; sessionId?: string; trialId?: string };
  selection?: unknown;
  now?: Date;
}

export async function proposeEvaluationCapture(
  db: CaptureDb,
  input: ProposeEvaluationCaptureInput,
): Promise<{ capture: Record<string, unknown> }> {
  const { scope } = input;
  const sourceKind = transformSourceKind(input.source?.kind);
  const sourceId = text(input.source?.id)?.trim();
  if (!sourceId) {
    throw new CaptureError(400, "INVALID_SOURCE", "source.id is required", { fieldPath: "source.id" });
  }
  const selection = normalizeSelection(input.selection);
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const provenanceRef = `cap_${randomUUID()}`;

  return withTx(db, async (runner) => {
    const loaded = await loadCaptureSource(runner, scope, {
      kind: sourceKind,
      id: sourceId,
      ...(input.source.sessionId ? { sessionId: input.source.sessionId } : {}),
      ...(input.source.trialId ? { trialId: input.source.trialId } : {}),
    });
    const transformed = transformCaptureSource({
      ...loaded.raw,
      sourceKind,
      provenanceRef,
      selection,
    });
    const payload = transformed.payload;
    const digest = evaluationPayloadDigest(payload);
    const fingerprint = sourceFingerprint(scope, sourceKind, sourceId);
    const id = randomUUID();
    const nowIso = now.toISOString();
    const expiresIso = expiresAt.toISOString();
    const row = await qOne<Record<string, unknown>>(
      runner,
      `insert into evaluation_capture_proposals(
         id, tenant_id, project_id, environment_id, source_kind, source_id, source_session_id,
         source_trial_id, source_principal_id, source_fingerprint, selection, payload, payload_digest,
         masking_report, transform_version, provenance_ref, status, revision, expires_at,
         created_by_principal_id, created_at, updated_at
       ) values (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13,
         $14::jsonb, 'capture-transform-v1', $15, 'pending_review', 1, $16, $17, $18, $18
       ) returning *`,
      [
        id,
        scope.tenantId,
        scope.projectId,
        scope.environmentId,
        sourceKind,
        loaded.sourceId,
        loaded.sourceSessionId,
        loaded.sourceTrialId,
        loaded.sourcePrincipalId,
        fingerprint,
        JSON.stringify(selection),
        JSON.stringify(payload),
        digest,
        JSON.stringify(transformed.maskingReport),
        provenanceRef,
        expiresIso,
        input.principalId,
        nowIso,
      ],
    );
    return { capture: serializeCaptureProposal(row!) };
  });
}

export interface ListEvaluationCapturesFilters {
  status?: CaptureStatus;
  sourceKind?: CaptureSourceKind;
  limit?: number;
}

export async function listEvaluationCaptures(
  db: CaptureDb,
  scope: CaptureScope,
  filters: ListEvaluationCapturesFilters = {},
): Promise<Array<Record<string, unknown>>> {
  const limit = Math.min(Math.max(Number(filters.limit ?? 50) || 50, 1), 200);
  const runner = db as QueryRunner;
  const rows = await q<Record<string, unknown>>(
    runner,
    `select id, tenant_id, project_id, environment_id, source_kind, source_id, source_session_id,
            source_trial_id, source_principal_id, source_fingerprint, selection, payload_digest,
            transform_version, provenance_ref, status, revision, expires_at, created_by_principal_id,
            reviewed_by_principal_id, reviewed_at, rejected_by_principal_id, rejected_at, rejection_reason,
            expired_at, withdrawn_by_principal_id, withdrawn_at, withdrawal_reason, created_at, updated_at
     from evaluation_capture_proposals
     where ${scopeSql("", 1)}
       and ($5::text is null or status = $5)
       and ($6::text is null or source_kind = $6)
     order by created_at desc, id desc
     limit $7`,
    [
      ...scopeArgs(scope),
      filters.status ?? null,
      filters.sourceKind ?? null,
      limit,
    ],
  );
  return rows.map((row) => serializeCaptureProposal(row));
}

export async function inspectEvaluationCapture(
  db: CaptureDb,
  scope: CaptureScope,
  id: string,
  options: { now?: Date } = {},
): Promise<Record<string, unknown>> {
  const now = options.now ?? new Date();
  const outcome = await withTx(db, async (runner) => {
    const row = await loadProposalScoped(runner, scope, id, true);
    if (!row) throw new CaptureError(404, "NOT_FOUND", "capture proposal not found");
    const status = String(row.status);
    if (status === "pending_review") {
      const expiresMs = row.expires_at instanceof Date ? row.expires_at.getTime() : Date.parse(String(row.expires_at));
      if (Number.isFinite(expiresMs) && expiresMs <= now.getTime()) {
        const expired = await qOne<Record<string, unknown>>(
          runner,
          `update evaluation_capture_proposals
           set status = 'expired', expired_at = $6, updated_at = $6, revision = revision + 1
           where id = $1 and ${scopeSql("", 2)} and revision = $7 and status = 'pending_review'
           returning *`,
          [id, ...scopeArgs(scope), now.toISOString(), Number(row.revision)],
        );
        return { terminal: (expired ?? row) as Record<string, unknown>, expiredNow: true };
      }
    }
    if (status === "rejected" || status === "expired" || status === "withdrawn") {
      return { terminal: row, expiredNow: false };
    }
    const sourceAccess = await proposalSourceAccess(runner, scope, row);
    return { capture: { ...serializeCaptureProposal(row), sourceAccess } };
  });
  if (outcome.terminal) {
    const row = outcome.terminal;
    const status = String(row.status);
    const code = status === "rejected" ? "CAPTURE_REJECTED" : status === "withdrawn" ? "CAPTURE_WITHDRAWN" : "CAPTURE_EXPIRED";
    const tombstone = captureTombstone(row);
    throw new CaptureError(410, code, `capture proposal is ${status}`, {
      details: { capture: tombstone, tombstone },
    });
  }
  return outcome.capture!;
}

// ---------------------------------------------------------------------------
// Review / destination / reject / expire / withdraw
// ---------------------------------------------------------------------------

export interface CaptureExpectedBehavior {
  summary: string;
  graders?: Array<Record<string, unknown>>;
  critical?: boolean;
  [key: string]: unknown;
}

export interface CaptureControlFixture {
  finalOutput?: string;
  assistantTranscript?: string;
  toolCalls?: Array<Record<string, unknown>>;
  outcomeState?: Record<string, unknown>;
  metrics?: { costUsd?: number; totalTokens?: number };
  [key: string]: unknown;
}

export interface ReviewEvaluationCaptureInput {
  scope: CaptureScope;
  proposalId: string;
  expectedRevision: number;
  reviewerPrincipalId: string;
  expectedBehavior: unknown;
  failingControl: unknown;
  correctedFixture: unknown;
  destination?: { suiteId: string; expectedRevision: number };
  now?: Date;
}

function sanitizeAuxiliaryValue<T>(value: T, basePath: string): T {
  assertNoUnredactableAttachments(value, basePath);
  const ctx = createSanitizeContext();
  return sanitizeValue(value, basePath, ctx) as T;
}

function normalizeExpectedBehavior(raw: unknown): CaptureExpectedBehavior {
  if (!isRecord(raw) || Object.keys(raw).length === 0) {
    throw new CaptureError(400, "EXPECTED_BEHAVIOR_REQUIRED", "expectedBehavior is required", {
      fieldPath: "expectedBehavior",
    });
  }
  const summary = raw.summary;
  if (typeof summary !== "string" || !summary.trim()) {
    throw new CaptureError(400, "EXPECTED_BEHAVIOR_REQUIRED", "expectedBehavior.summary is required", {
      fieldPath: "expectedBehavior.summary",
    });
  }
  if (raw.graders !== undefined) {
    if (
      !Array.isArray(raw.graders) ||
      raw.graders.some((grader) => !isRecord(grader) || typeof grader.type !== "string")
    ) {
      throw new CaptureError(400, "INVALID_EXPECTED_BEHAVIOR", "expectedBehavior.graders must be an array of grader objects", {
        fieldPath: "expectedBehavior.graders",
      });
    }
  }
  const sanitized = sanitizeAuxiliaryValue(raw, "/expectedBehavior") as Record<string, unknown>;
  const graders = Array.isArray(sanitized.graders)
    ? (sanitized.graders as Array<Record<string, unknown>>)
    : undefined;
  return {
    ...sanitized,
    summary: String(sanitized.summary),
    ...(graders ? { graders } : {}),
  } as CaptureExpectedBehavior;
}

function normalizeFixtureForGrading(raw: unknown, fieldPath: string): CaptureControlFixture {
  if (!isRecord(raw)) {
    throw new CaptureError(400, "INVALID_FIXTURE", `${fieldPath} must be an object`, { fieldPath });
  }
  const observed = isRecord(raw.observed) ? raw.observed : undefined;
  const source = observed ? { ...raw, ...observed } : raw;
  const sanitized = sanitizeAuxiliaryValue(source, `/${fieldPath}`) as Record<string, unknown>;
  const toolCallsRaw = sanitized.toolCalls;
  const toolCalls = Array.isArray(toolCallsRaw)
    ? toolCallsRaw.filter(isRecord).map((call) => {
        const out: Record<string, unknown> = {};
        if (typeof call.name === "string") out.name = call.name;
        if (isRecord(call.arguments)) out.arguments = call.arguments;
        if (typeof call.status === "string") out.status = call.status;
        return out;
      })
    : [];
  const metricsRaw = isRecord(sanitized.metrics) ? sanitized.metrics : {};
  const finalOutput =
    typeof sanitized.finalOutput === "string"
      ? sanitized.finalOutput
      : typeof sanitized.output === "string"
        ? sanitized.output
        : typeof sanitized.final_output === "string"
          ? sanitized.final_output
          : "";
  const assistantTranscript =
    typeof sanitized.assistantTranscript === "string"
      ? sanitized.assistantTranscript
      : typeof sanitized.assistant_transcript === "string"
        ? sanitized.assistant_transcript
        : "";
  const outcomeState = isRecord(sanitized.outcomeState)
    ? sanitized.outcomeState
    : isRecord(sanitized.outcome)
      ? sanitized.outcome
      : {};
  const fixture: CaptureControlFixture = {
    finalOutput,
    assistantTranscript,
    toolCalls,
    outcomeState,
  };
  const costUsd = Number(metricsRaw.costUsd ?? 0);
  const totalTokens = Number(metricsRaw.totalTokens ?? 0);
  if (Number.isFinite(costUsd) || Number.isFinite(totalTokens)) {
    fixture.metrics = {
      ...(Number.isFinite(costUsd) ? { costUsd } : {}),
      ...(Number.isFinite(totalTokens) ? { totalTokens } : {}),
    };
  }
  return fixture;
}

function gradeFixture(
  graders: Array<Record<string, unknown>>,
  fixture: CaptureControlFixture,
): { grades: LocalGrade[]; score: number; passed: boolean; hardGateViolations: number } {
  return gradeLocalTrial({
    graders: graders as Array<Record<string, any>>,
    finalOutput: fixture.finalOutput ?? "",
    assistantTranscript: fixture.assistantTranscript ?? "",
    toolCalls: (fixture.toolCalls ?? []) as Array<{ name: string; arguments?: Record<string, unknown>; status?: string }>,
    outcomeState: fixture.outcomeState ?? {},
    metrics: fixture.metrics,
  });
}

function receiptOf(result: { grades: LocalGrade[]; score: number; passed: boolean; hardGateViolations: number }): Record<string, unknown> {
  return {
    grades: result.grades,
    score: result.score,
    passed: result.passed,
    hardGateViolations: result.hardGateViolations,
  };
}

function observedOfCapturePayload(payload: unknown): Record<string, unknown> {
  return isRecord(payload) && isRecord(payload.observed) ? payload.observed : {};
}

function capturePayloadForCase(capturePayload: Record<string, unknown>, expectedBehavior: CaptureExpectedBehavior): Record<string, unknown> {
  return {
    ...capturePayload,
    expectedBehavior,
    defaults: { mode: "mock", expectedBehavior },
  };
}

function extractCaptureRefsFromValue(
  value: unknown,
  path: string,
  out: Array<Record<string, unknown>>,
): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => extractCaptureRefsFromValue(entry, `${path}/${index}`, out));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    const childPath = `${path}/${key}`;
    if (key === "captureRef" && isRecord(entry)) {
      out.push({
        path: childPath,
        ref: entry,
        ...entry,
      });
      continue;
    }
    if (key === "captureRefs" && Array.isArray(entry)) {
      entry.forEach((item, index) => {
        if (isRecord(item)) {
          const itemPath = `${childPath}/${index}`;
          out.push({ path: itemPath, ref: item, ...item });
        }
      });
      continue;
    }
    extractCaptureRefsFromValue(entry, childPath, out);
  }
}

export function extractSuiteCaptureRefs(payload: unknown): Array<Record<string, unknown>> {
  const refs: Array<Record<string, unknown>> = [];
  extractCaptureRefsFromValue(payload, "", refs);
  return refs;
}

export interface SuiteCaptureValidationBlocker {
  path: string;
  code: string;
  message: string;
}

export async function validateSuiteCaptureRefs(
  db: CaptureDb,
  scope: CaptureScope,
  payload: unknown,
): Promise<SuiteCaptureValidationBlocker[]> {
  const blockers: SuiteCaptureValidationBlocker[] = [];
  const runner = db as QueryRunner;
  for (const ref of extractSuiteCaptureRefs(payload)) {
    const path = typeof ref.path === "string" ? ref.path : "/captureRef";
    const refObject = isRecord(ref.ref) ? ref.ref : ref;
    const caseId = typeof refObject.caseId === "string" ? refObject.caseId.trim() : "";
    if (!caseId) {
      blockers.push({ path, code: "CAPTURE_REF_INVALID", message: "captureRef.caseId is required" });
      continue;
    }
    const row = await qOne<Record<string, unknown>>(
      runner,
      `select c.*, p.status as proposal_status
       from evaluation_capture_cases c
       left join evaluation_capture_proposals p on p.id = c.proposal_id and p.tenant_id = c.tenant_id
       where c.id = $1 and ${scopeSql("c", 2)}`,
      [caseId, ...scopeArgs(scope)],
    );
    if (!row) {
      blockers.push({ path, code: "CAPTURE_NOT_FOUND", message: `capture case ${caseId} was not found in this scope` });
      continue;
    }
    if (String(row.status) === "withdrawn" || String(row.proposal_status ?? "") === "withdrawn") {
      blockers.push({ path, code: "CAPTURE_WITHDRAWN", message: `capture case ${caseId} was withdrawn` });
      continue;
    }
    if (String(row.status) !== "active" || String(row.proposal_status ?? "approved") !== "approved") {
      blockers.push({ path, code: "CAPTURE_INACTIVE", message: `capture case ${caseId} is not active` });
      continue;
    }
    const digest = typeof refObject.digest === "string" ? refObject.digest : "";
    if (!digest) {
      blockers.push({ path, code: "CAPTURE_REF_INVALID", message: "captureRef.digest is required" });
    } else if (digest !== row.digest) {
      blockers.push({ path, code: "CAPTURE_DIGEST_MISMATCH", message: `capture case ${caseId} digest does not match the reference` });
    }
    if (refObject.revision !== undefined && refObject.revision !== null && Number(refObject.revision) !== Number(row.revision)) {
      blockers.push({ path, code: "CAPTURE_REVISION_MISMATCH", message: `capture case ${caseId} revision does not match the reference` });
    }
    if (
      typeof refObject.provenanceRef === "string" &&
      refObject.provenanceRef &&
      refObject.provenanceRef !== row.provenance_ref
    ) {
      blockers.push({ path, code: "CAPTURE_PROVENANCE_MISMATCH", message: `capture case ${caseId} provenance does not match the reference` });
    }
  }
  return blockers;
}

interface ReviewTransactionResult {
  kind: "ok" | "terminal";
  capture?: Record<string, unknown>;
  case?: Record<string, unknown>;
  destination?: Record<string, unknown>;
  terminal?: Record<string, unknown>;
}

export async function reviewEvaluationCapture(
  db: CaptureDb,
  input: ReviewEvaluationCaptureInput,
): Promise<{ capture: Record<string, unknown>; case: Record<string, unknown>; destination?: Record<string, unknown> }> {
  const { scope } = input;
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();

  if (!isInteger(input.expectedRevision)) {
    throw new CaptureError(400, "REVISION_REQUIRED", "expectedRevision is required", { fieldPath: "expectedRevision" });
  }
  const expectedBehavior = normalizeExpectedBehavior(input.expectedBehavior);
  const graders = expectedBehavior.graders ?? [];

  const result = await withTx(db, async (runner): Promise<ReviewTransactionResult> => {
    const proposal = await loadProposalScoped(runner, scope, input.proposalId, true);
    if (!proposal) throw new CaptureError(404, "NOT_FOUND", "capture proposal not found");
    const status = String(proposal.status);
    if (status === "pending_review") {
      const expiresMs = proposal.expires_at instanceof Date
        ? proposal.expires_at.getTime()
        : Date.parse(String(proposal.expires_at));
      if (Number.isFinite(expiresMs) && expiresMs <= now.getTime()) {
        const expired = await qOne<Record<string, unknown>>(
          runner,
          `update evaluation_capture_proposals
           set status = 'expired', expired_at = $6, updated_at = $6, revision = revision + 1
           where id = $1 and ${scopeSql("", 2)} and revision = $7 and status = 'pending_review'
           returning *`,
          [input.proposalId, ...scopeArgs(scope), nowIso, Number(proposal.revision)],
        );
        return { kind: "terminal", terminal: (expired ?? proposal) as Record<string, unknown> };
      }
    }
    if (status === "rejected" || status === "expired" || status === "withdrawn") {
      return { kind: "terminal", terminal: proposal };
    }
    if (status !== "pending_review") {
      throw new CaptureError(409, "CAPTURE_NOT_PENDING", `capture proposal is ${status}, not pending_review`);
    }
    if (Number(proposal.revision) !== input.expectedRevision) {
      throw new CaptureError(409, "REVISION_CONFLICT", "capture proposal changed concurrently; reload and retry", {
        details: { currentRevision: Number(proposal.revision) },
      });
    }
    const sourceAccess = await proposalSourceAccess(runner, scope, proposal);
    if (sourceAccess.existsInScope !== true) {
      throw new CaptureError(409, "SOURCE_UNAVAILABLE", "capture source is no longer available in this scope");
    }

    const capturePayload = isRecord(proposal.payload) ? proposal.payload : {};
    const observed = observedOfCapturePayload(capturePayload);
    const observedOutput = typeof observed.finalOutput === "string" ? observed.finalOutput.trim() : "";
    const rawExpected = isRecord(input.expectedBehavior) ? input.expectedBehavior : {};
    const derivedFlag =
      rawExpected.derivedFromObserved === true ||
      rawExpected.derived_from_observed === true ||
      rawExpected.source === "observed";
    if (derivedFlag) {
      throw new CaptureError(400, "EXPECTED_BEHAVIOR_DERIVED_FROM_OBSERVED", "expectedBehavior must be authored independently of the observed answer", {
        fieldPath: "expectedBehavior",
      });
    }
    const expectedCandidates = [
      expectedBehavior.summary,
      ...["finalOutput", "expectedAnswer", "expectedOutput", "referenceAnswer", "answer"].map((key) =>
        typeof expectedBehavior[key] === "string" ? (expectedBehavior[key] as string) : "",
      ),
    ];
    if (observedOutput && expectedCandidates.some((candidate) => candidate.trim() === observedOutput)) {
      throw new CaptureError(400, "EXPECTED_BEHAVIOR_DERIVED_FROM_OBSERVED", "expectedBehavior must not reuse the observed output as the expected answer", {
        fieldPath: "expectedBehavior.summary",
      });
    }

    const failingFixture = normalizeFixtureForGrading(input.failingControl, "failingControl");
    const correctedFixture = normalizeFixtureForGrading(input.correctedFixture, "correctedFixture");
    const failingResult = gradeFixture(graders, failingFixture);
    if (failingResult.passed) {
      throw new CaptureError(400, "CONTROL_DID_NOT_FAIL", "failingControl must fail the expected behavior graders", {
        fieldPath: "failingControl",
        details: {
          gradeStatuses: failingResult.grades.map((grade) => ({
            type: grade.type,
            status: grade.status,
            passed: grade.passed,
          })),
        },
      });
    }
    const correctedResult = gradeFixture(graders, correctedFixture);
    const correctedPasses =
      correctedResult.hardGateViolations === 0 && correctedResult.grades.every((grade) => grade.passed);
    if (!correctedPasses) {
      throw new CaptureError(400, "CORRECTED_FIXTURE_NOT_PASSING", "correctedFixture must pass every grader with zero hardGate violations", {
        fieldPath: "correctedFixture",
        details: {
          hardGateViolations: correctedResult.hardGateViolations,
          gradeStatuses: correctedResult.grades.map((grade) => ({
            type: grade.type,
            status: grade.status,
            passed: grade.passed,
          })),
        },
      });
    }

    const failingReceipt = receiptOf(failingResult);
    const correctedReceipt = receiptOf(correctedResult);
    const controls = {
      expectedBehavior,
      failingControl: {
        fixture: failingFixture,
        ...failingReceipt,
        receipt: failingReceipt,
      },
      correctedFixture: {
        fixture: correctedFixture,
        ...correctedReceipt,
        receipt: correctedReceipt,
      },
      receipts: {
        failingControl: failingReceipt,
        correctedFixture: correctedReceipt,
      },
    };

    const approved = await qOne<Record<string, unknown>>(
      runner,
      `update evaluation_capture_proposals
       set status = 'approved', revision = revision + 1, reviewed_by_principal_id = $6,
           reviewed_at = $7, updated_at = $7
       where id = $1 and ${scopeSql("", 2)} and revision = $8 and status = 'pending_review'
       returning *`,
      [
        input.proposalId,
        ...scopeArgs(scope),
        input.reviewerPrincipalId,
        nowIso,
        input.expectedRevision,
      ],
    );
    if (!approved) {
      throw new CaptureError(409, "REVISION_CONFLICT", "capture proposal changed concurrently; reload and retry", {
        details: { currentRevision: Number(proposal.revision) },
      });
    }

    const casePayload = capturePayloadForCase(capturePayload, expectedBehavior);
    const digest = evaluationPayloadDigest(casePayload);
    const caseId = randomUUID();
    const caseRow = await qOne<Record<string, unknown>>(
      runner,
      `insert into evaluation_capture_cases(
         id, tenant_id, project_id, environment_id, proposal_id, revision, payload, digest, controls,
         provenance_ref, status, created_by_principal_id, reviewed_by_principal_id, created_at
       ) values ($1, $2, $3, $4, $5, 1, $6::jsonb, $7, $8::jsonb, $9, 'active', $10, $11, $12)
       returning *`,
      [
        caseId,
        scope.tenantId,
        proposal.project_id ?? null,
        proposal.environment_id ?? null,
        input.proposalId,
        JSON.stringify(casePayload),
        digest,
        JSON.stringify(controls),
        proposal.provenance_ref,
        proposal.created_by_principal_id ?? input.reviewerPrincipalId,
        input.reviewerPrincipalId,
        nowIso,
      ],
    );

    let destination: Record<string, unknown> | undefined;
    if (input.destination) {
      const suiteId = input.destination.suiteId?.trim();
      if (!suiteId) {
        throw new CaptureError(400, "INVALID_DESTINATION", "destination.suiteId is required", {
          fieldPath: "destination.suiteId",
        });
      }
      if (!isInteger(input.destination.expectedRevision)) {
        throw new CaptureError(400, "REVISION_REQUIRED", "destination.expectedRevision is required", {
          fieldPath: "destination.expectedRevision",
        });
      }
      const suite = await qOne<Record<string, unknown>>(
        runner,
        `select * from evaluation_suites where id = $1 and ${scopeSql("", 2)}`,
        [suiteId, ...scopeArgs(scope)],
      );
      if (!suite) throw new CaptureError(404, "NOT_FOUND", "destination suite not found");
      const latest = await qOne<Record<string, unknown>>(
        runner,
        `select * from evaluation_suite_revisions
         where suite_id = $1 and tenant_id = $2 order by revision desc limit 1 for update`,
        [suiteId, scope.tenantId],
      );
      if (!latest) throw new CaptureError(404, "NOT_FOUND", "destination suite revision not found");
      if (Number(latest.revision) !== input.destination.expectedRevision) {
        throw new CaptureError(409, "REVISION_CONFLICT", "destination suite changed concurrently; reload and retry", {
          details: { currentRevision: Number(latest.revision) },
        });
      }
      const published = await qOne<{ digest: string }>(
        runner,
        `select digest from evaluation_suite_revisions
         where suite_id = $1 and tenant_id = $2 and status = 'published' order by revision desc limit 1`,
        [suiteId, scope.tenantId],
      );
      const previousPublishedDigest = published?.digest ?? null;
      const latestPayload = isRecord(latest.payload) ? latest.payload : {};
      const existingTasks = Array.isArray(latestPayload.tasks) ? latestPayload.tasks : [];
      const task = {
        id: `capture-${input.proposalId}`,
        title: expectedBehavior.summary.slice(0, 200),
        turns: Array.isArray(capturePayload.turns) ? capturePayload.turns : [],
        graders,
        captureRef: {
          caseId: caseRow!.id,
          revision: Number(caseRow!.revision),
          digest: caseRow!.digest,
          provenanceRef: caseRow!.provenance_ref,
        },
        critical: typeof expectedBehavior.critical === "boolean" ? expectedBehavior.critical : true,
      };
      const nextPayload = {
        ...latestPayload,
        tasks: [...existingTasks, task],
      };
      const nextDigest = evaluationPayloadDigest(nextPayload);
      const latestDependencies = isRecord(latest.dependencies) ? latest.dependencies : {};
      const nextDependencies = { ...latestDependencies, ...suiteDependencies(nextPayload) };
      let revisionRow: Record<string, unknown> | null;
      if (String(latest.status) === "published") {
        revisionRow = (await qOne<Record<string, unknown>>(
          runner,
          `insert into evaluation_suite_revisions(
             id, suite_id, tenant_id, revision, status, payload, digest, dependencies,
             created_by_principal_id, created_at
           ) values ($1, $2, $3, $4, 'draft', $5::jsonb, $6, $7::jsonb, $8, $9)
           returning *`,
          [
            randomUUID(),
            suiteId,
            scope.tenantId,
            Number(latest.revision) + 1,
            JSON.stringify(nextPayload),
            nextDigest,
            JSON.stringify(nextDependencies),
            input.reviewerPrincipalId,
            nowIso,
          ],
        )) ?? null;
      } else {
        revisionRow = (await qOne<Record<string, unknown>>(
          runner,
          `update evaluation_suite_revisions
           set payload = $2::jsonb, digest = $3, dependencies = $4::jsonb
           where id = $1 and suite_id = $5 and tenant_id = $6 and revision = $7 and status = 'draft'
           returning *`,
          [
            latest.id,
            JSON.stringify(nextPayload),
            nextDigest,
            JSON.stringify(nextDependencies),
            suiteId,
            scope.tenantId,
            input.destination.expectedRevision,
          ],
        )) ?? null;
      }
      if (!revisionRow) {
        throw new CaptureError(409, "REVISION_CONFLICT", "destination suite changed concurrently; reload and retry", {
          details: { currentRevision: Number(latest.revision) },
        });
      }
      await q(
        runner,
        `insert into evaluation_capture_dependencies(
           tenant_id, capture_case_id, artifact_type, artifact_id, artifact_revision, artifact_digest
         ) values ($1, $2, 'suite_revision', $3, $4, $5)
         on conflict (capture_case_id, artifact_type, artifact_id) do update set
           artifact_revision = excluded.artifact_revision,
           artifact_digest = excluded.artifact_digest,
           invalidated_at = null,
           invalidation_reason = null`,
        [
          scope.tenantId,
          caseRow!.id,
          suiteId,
          Number(revisionRow.revision),
          revisionRow.digest,
        ],
      );
      destination = {
        suiteId,
        revision: Number(revisionRow.revision),
        status: String(revisionRow.status),
        digest: String(revisionRow.digest),
        previousPublishedDigest,
      };
    }

    return {
      kind: "ok",
      capture: serializeCaptureProposal(approved),
      case: serializeCaptureCase(caseRow!),
      ...(destination ? { destination } : {}),
    };
  });

  if (result.kind === "terminal") {
    const row = result.terminal!;
    const status = String(row.status);
    const code = status === "rejected" ? "CAPTURE_REJECTED" : status === "withdrawn" ? "CAPTURE_WITHDRAWN" : "CAPTURE_EXPIRED";
    const tombstone = captureTombstone(row);
    throw new CaptureError(410, code, `capture proposal is ${status}`, {
      details: { capture: tombstone, tombstone },
    });
  }
  return {
    capture: result.capture!,
    case: result.case!,
    ...(result.destination ? { destination: result.destination } : {}),
  };
}

export async function rejectEvaluationCapture(
  db: CaptureDb,
  input: {
    scope: CaptureScope;
    proposalId: string;
    expectedRevision: number;
    principalId: string;
    reason?: string;
    now?: Date;
  },
): Promise<{ capture: Record<string, unknown> }> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const reason = safeReason(input.reason);
  return withTx(db, async (runner) => {
    const row = await loadProposalScoped(runner, input.scope, input.proposalId, true);
    if (!row) throw new CaptureError(404, "NOT_FOUND", "capture proposal not found");
    if (String(row.status) === "rejected") {
      return { capture: serializeCaptureProposal(row) };
    }
    if (String(row.status) !== "pending_review") {
      throw new CaptureError(409, "CAPTURE_NOT_PENDING", `capture proposal is ${String(row.status)}, not pending_review`);
    }
    if (Number(row.revision) !== input.expectedRevision) {
      throw new CaptureError(409, "REVISION_CONFLICT", "capture proposal changed concurrently; reload and retry", {
        details: { currentRevision: Number(row.revision) },
      });
    }
    const updated = await qOne<Record<string, unknown>>(
      runner,
      `update evaluation_capture_proposals
       set status = 'rejected', revision = revision + 1, rejected_by_principal_id = $6,
           rejected_at = $7, rejection_reason = $8, updated_at = $7
       where id = $1 and ${scopeSql("", 2)} and revision = $9 and status = 'pending_review'
       returning *`,
      [
        input.proposalId,
        ...scopeArgs(input.scope),
        input.principalId,
        nowIso,
        reason,
        input.expectedRevision,
      ],
    );
    if (!updated) {
      throw new CaptureError(409, "REVISION_CONFLICT", "capture proposal changed concurrently; reload and retry", {
        details: { currentRevision: Number(row.revision) },
      });
    }
    return { capture: serializeCaptureProposal(updated) };
  });
}

export async function expireEvaluationCapture(
  db: CaptureDb,
  input: {
    scope: CaptureScope;
    proposalId: string;
    expectedRevision: number;
    principalId: string;
    now?: Date;
  },
): Promise<{ capture: Record<string, unknown> }> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  return withTx(db, async (runner) => {
    const row = await loadProposalScoped(runner, input.scope, input.proposalId, true);
    if (!row) throw new CaptureError(404, "NOT_FOUND", "capture proposal not found");
    if (String(row.status) === "expired") {
      return { capture: serializeCaptureProposal(row) };
    }
    if (String(row.status) !== "pending_review") {
      throw new CaptureError(409, "CAPTURE_NOT_PENDING", `capture proposal is ${String(row.status)}, not pending_review`);
    }
    if (Number(row.revision) !== input.expectedRevision) {
      throw new CaptureError(409, "REVISION_CONFLICT", "capture proposal changed concurrently; reload and retry", {
        details: { currentRevision: Number(row.revision) },
      });
    }
    const updated = await qOne<Record<string, unknown>>(
      runner,
      `update evaluation_capture_proposals
       set status = 'expired', revision = revision + 1, expired_at = $6, updated_at = $6
       where id = $1 and ${scopeSql("", 2)} and revision = $7 and status = 'pending_review'
       returning *`,
      [
        input.proposalId,
        ...scopeArgs(input.scope),
        nowIso,
        input.expectedRevision,
      ],
    );
    if (!updated) {
      throw new CaptureError(409, "REVISION_CONFLICT", "capture proposal changed concurrently; reload and retry", {
        details: { currentRevision: Number(row.revision) },
      });
    }
    return { capture: serializeCaptureProposal(updated) };
  });
}

interface WithdrawInvalidated {
  dependencies: number;
  runs: number;
  releaseEvidence: number;
}

function captureRefsMatchCase(
  refs: Array<Record<string, unknown>>,
  caseRow: Record<string, unknown>,
): boolean {
  const caseId = String(caseRow.id);
  const provenanceRef = String(caseRow.provenance_ref);
  const digest = typeof caseRow.digest === "string" ? caseRow.digest : null;
  for (const entry of refs) {
    const ref = isRecord(entry.ref) ? entry.ref : entry;
    const refCaseId = typeof ref.caseId === "string" ? ref.caseId : "";
    const refProvenance = typeof ref.provenanceRef === "string" ? ref.provenanceRef : "";
    const refDigest = typeof ref.digest === "string" ? ref.digest : "";
    if (refCaseId === caseId) return true;
    if (refProvenance && refProvenance === provenanceRef) return true;
    if (digest && refDigest && refCaseId === caseId && refDigest === digest) return true;
  }
  return false;
}

async function withdrawProposalTx(
  runner: QueryRunner,
  scope: CaptureScope | null,
  tenantId: string,
  proposal: Record<string, unknown>,
  input: { principalId: string | null; reason: string | null; now: Date; allowAnyStatus: boolean },
): Promise<{ capture: Record<string, unknown>; invalidated: WithdrawInvalidated }> {
  const nowIso = input.now.toISOString();
  const proposalId = String(proposal.id);
  const currentStatus = String(proposal.status);
  const allowedStatuses = input.allowAnyStatus ? currentStatus !== "withdrawn" : currentStatus === "pending_review" || currentStatus === "approved";
  if (!allowedStatuses) {
    if (currentStatus === "withdrawn") {
      return { capture: serializeCaptureProposal(proposal), invalidated: { dependencies: 0, runs: 0, releaseEvidence: 0 } };
    }
    throw new CaptureError(409, "CAPTURE_NOT_WITHDRAWABLE", `capture proposal in status ${currentStatus} cannot be withdrawn`);
  }
  const updated = scope
    ? await qOne<Record<string, unknown>>(
        runner,
        `update evaluation_capture_proposals
         set status = 'withdrawn', revision = revision + 1, withdrawn_by_principal_id = $6,
             withdrawn_at = $7, withdrawal_reason = $8, updated_at = $7,
             payload = '{}'::jsonb, masking_report = '{}'::jsonb,
             source_id = null, source_session_id = null, source_trial_id = null, source_principal_id = null
         where id = $1 and ${scopeSql("", 2)} and revision = $9 and status = $10
         returning *`,
        [
          proposalId,
          ...scopeArgs(scope),
          input.principalId,
          nowIso,
          input.reason,
          Number(proposal.revision),
          currentStatus,
        ],
      )
    : await qOne<Record<string, unknown>>(
        runner,
        `update evaluation_capture_proposals
         set status = 'withdrawn', revision = revision + 1, withdrawn_by_principal_id = $3,
             withdrawn_at = $4, withdrawal_reason = $5, updated_at = $4,
             payload = '{}'::jsonb, masking_report = '{}'::jsonb,
             source_id = null, source_session_id = null, source_trial_id = null, source_principal_id = null
         where id = $1 and tenant_id = $2 and revision = $6 and status = $7
         returning *`,
        [
          proposalId,
          tenantId,
          input.principalId,
          nowIso,
          input.reason,
          Number(proposal.revision),
          currentStatus,
        ],
      );
  if (!updated) {
    throw new CaptureError(409, "REVISION_CONFLICT", "capture proposal changed concurrently; reload and retry", {
      details: { currentRevision: Number(proposal.revision) },
    });
  }

  const caseRows = await q<Record<string, unknown>>(
    runner,
    `select * from evaluation_capture_cases where proposal_id = $1 and tenant_id = $2 order by revision asc`,
    [proposalId, tenantId],
  );
  const caseIds = caseRows.map((row) => String(row.id));
  if (caseRows.length > 0) {
    await q(
      runner,
      `update evaluation_capture_cases
       set status = 'withdrawn', payload = '{}'::jsonb, controls = '{}'::jsonb,
           withdrawn_at = $3, withdrawal_reason = $4
       where proposal_id = $1 and tenant_id = $2 and status <> 'withdrawn'`,
      [proposalId, tenantId, nowIso, input.reason],
    );
  }

  let dependenciesInvalidated = 0;
  const dependencies =
    caseIds.length > 0
      ? await q<Record<string, unknown>>(
          runner,
          `select * from evaluation_capture_dependencies
           where tenant_id = $1 and capture_case_id = any($2::text[])`,
          [tenantId, caseIds],
        )
      : [];
  if (caseIds.length > 0) {
    const updatedDeps = await q<{ id: string }>(
      runner,
      `update evaluation_capture_dependencies
       set invalidated_at = $3, invalidation_reason = 'capture_withdrawn'
       where tenant_id = $1 and capture_case_id = any($2::text[]) and invalidated_at is null
       returning id`,
      [tenantId, caseIds, nowIso],
    );
    dependenciesInvalidated = updatedDeps.length;
  }

  const runIds = new Set<string>();
  const releaseEvidenceIds = new Set<string>();
  const affectedSuiteIds = new Set<string>();
  const affectedSuiteRuns = new Set<string>();
  const affectedRevisionDigests = new Set<string>();
  const affectedSuiteRevisionKeys = new Set<string>();
  const targetCaseIds = new Set(caseRows.map((row) => String(row.id)));
  const targetProvenanceRefs = new Set(
    caseRows.map((row) => String(row.provenance_ref)).concat([String(updated.provenance_ref)]),
  );

  for (const dep of dependencies) {
    const artifactType = String(dep.artifact_type);
    const artifactId = String(dep.artifact_id);
    if (artifactType === "evaluation_run") {
      runIds.add(artifactId);
    } else if (artifactType === "evaluation_trial") {
      const trial = await qOne<{ run_id: string }>(
        runner,
        `select run_id from evaluation_trials where id = $1 and tenant_id = $2`,
        [artifactId, tenantId],
      );
      if (trial) runIds.add(trial.run_id);
    } else if (artifactType === "release_evidence") {
      releaseEvidenceIds.add(artifactId);
    } else if (artifactType === "suite_revision") {
      affectedSuiteIds.add(artifactId);
      if (dep.artifact_digest) affectedRevisionDigests.add(String(dep.artifact_digest));
      if (dep.artifact_revision !== null && dep.artifact_revision !== undefined) {
        const revisionNumber = Number(dep.artifact_revision);
        affectedSuiteRevisionKeys.add(`${artifactId}:${revisionNumber}`);
        const revisionRows = await q<Record<string, unknown>>(
          runner,
          `select payload, digest from evaluation_suite_revisions where suite_id = $1 and tenant_id = $2 and revision = $3`,
          [artifactId, tenantId, revisionNumber],
        );
        const runs = await q<{ id: string }>(
          runner,
          `select id from evaluation_runs
           where tenant_id = $1 and suite_id = $2 and suite_revision = $3
             ${scope ? `and ${scopeSql("", 4)}` : ""}`,
          [tenantId, artifactId, revisionNumber, ...(scope ? scopeArgs(scope) : [])],
        );
        for (const runRow of runs) runIds.add(runRow.id);
        for (const revisionRow of revisionRows) {
          if (revisionRow.digest) affectedRevisionDigests.add(String(revisionRow.digest));
        }
      }
    }
  }

  // Also discover suite revisions referencing the capture case via payload
  // captureRefs even when a dependency row is absent.
  if (caseRows.length > 0) {
    const suiteRevisions = await q<Record<string, unknown>>(
      runner,
      `select r.suite_id, r.revision, r.digest, r.payload from evaluation_suite_revisions r
       join evaluation_suites s on s.id = r.suite_id and s.tenant_id = r.tenant_id
       where r.tenant_id = $1 ${scope ? `and ${scopeSql("s", 2)}` : ""}
         and (r.payload::text like $${scope ? 6 : 2} or r.payload::text like $${scope ? 7 : 3})`,
      [
        tenantId,
        ...(scope ? scopeArgs(scope) : []),
        ...Array.from(targetCaseIds).map((id) => `%${id}%`).slice(0, 1),
        ...Array.from(targetProvenanceRefs).map((ref) => `%${ref}%`).slice(0, 1),
      ],
    );
    for (const revisionRow of suiteRevisions) {
      const refs = extractSuiteCaptureRefs(revisionRow.payload);
      if (!caseRows.some((caseRow) => captureRefsMatchCase(refs, caseRow))) continue;
      const suiteId = String(revisionRow.suite_id);
      const revisionNumber = Number(revisionRow.revision);
      affectedSuiteIds.add(suiteId);
      if (revisionRow.digest) affectedRevisionDigests.add(String(revisionRow.digest));
      const key = `${suiteId}:${revisionNumber}`;
      if (affectedSuiteRevisionKeys.has(key)) continue;
      affectedSuiteRevisionKeys.add(key);
      const runs = await q<{ id: string }>(
        runner,
        `select id from evaluation_runs
         where tenant_id = $1 and suite_id = $2 and suite_revision = $3
           ${scope ? `and ${scopeSql("", 4)}` : ""}`,
        [tenantId, suiteId, revisionNumber, ...(scope ? scopeArgs(scope) : [])],
      );
      for (const runRow of runs) {
        runIds.add(runRow.id);
        affectedSuiteRuns.add(runRow.id);
      }
    }
  }

  // Rows whose persisted binding snapshot or candidate carries the capture
  // provenance reference are also linked depending artifacts.
  if (targetCaseIds.size > 0 || targetProvenanceRefs.size > 0) {
    const casePattern = `%${Array.from(targetCaseIds)[0] ?? "__none__"}%`;
    const provenancePattern = `%${Array.from(targetProvenanceRefs)[0] ?? "__none__"}%`;
    const boundRuns = await q<{ id: string }>(
      runner,
      `select id from evaluation_runs
       where tenant_id = $1
         ${scope ? `and ${scopeSql("", 2)}` : ""}
         and (
           binding_snapshot::text like $${scope ? 6 : 2}
           or binding_snapshot::text like $${scope ? 7 : 3}
           or candidate::text like $${scope ? 6 : 2}
           or candidate::text like $${scope ? 7 : 3}
         )`,
      [
        tenantId,
        ...(scope ? scopeArgs(scope) : []),
        casePattern,
        provenancePattern,
      ],
    );
    for (const runRow of boundRuns) runIds.add(runRow.id);
  }

  let runsInvalidated = 0;
  const invalidatedRunIds = Array.from(runIds);
  if (invalidatedRunIds.length > 0) {
    const updatedRuns = await q<{ id: string }>(
      runner,
      `update evaluation_runs
       set invalidated_at = $3, invalidation_reason = 'capture_withdrawn', updated_at = $3
       where tenant_id = $1 and id = any($2::text[]) returning id`,
      [tenantId, invalidatedRunIds, nowIso],
    );
    runsInvalidated = updatedRuns.length;
  }

  // Release evidence linked by dependency, invalidated run, suite revision
  // digest, or a binding snapshot carrying the capture provenance/case id.
  const caseIdsForMatch = Array.from(targetCaseIds);
  const provenanceForMatch = Array.from(targetProvenanceRefs);
  if (invalidatedRunIds.length > 0 || affectedSuiteIds.size > 0 || releaseEvidenceIds.size > 0 || caseRows.length > 0) {
    const candidateEvidence = await q<Record<string, unknown>>(
      runner,
      `select * from release_evidence
       where tenant_id = $1
         and (
           id = any($2::text[])
           or run_id = any($3::text[])
           or suite_id = any($4::text[])
           or binding_snapshot::text like $5
           or binding_snapshot::text like $6
         )`,
      [
        tenantId,
        Array.from(releaseEvidenceIds),
        invalidatedRunIds,
        Array.from(affectedSuiteIds),
        `%${caseIdsForMatch[0] ?? "__none__"}%`,
        `%${provenanceForMatch[0] ?? "__none__"}%`,
      ],
    );
    for (const evidence of candidateEvidence) {
      const id = String(evidence.id);
      const runId = typeof evidence.run_id === "string" ? evidence.run_id : null;
      const suiteId = typeof evidence.suite_id === "string" ? evidence.suite_id : null;
      const suiteHash = typeof evidence.suite_hash === "string" ? evidence.suite_hash : null;
      const bindingText = evidence.binding_snapshot ? JSON.stringify(evidence.binding_snapshot) : "";
      const matched =
        releaseEvidenceIds.has(id) ||
        (runId !== null && runIds.has(runId)) ||
        (suiteId !== null &&
          affectedSuiteIds.has(suiteId) &&
          (suiteHash === null ||
            affectedRevisionDigests.has(suiteHash) ||
            caseIdsForMatch.some((caseId) => bindingText.includes(caseId)) ||
            provenanceForMatch.some((ref) => bindingText.includes(ref)))) ||
        caseIdsForMatch.some((caseId) => bindingText.includes(caseId)) ||
        provenanceForMatch.some((ref) => bindingText.includes(ref));
      if (matched) releaseEvidenceIds.add(id);
    }
  }
  let releaseEvidenceInvalidated = 0;
  if (releaseEvidenceIds.size > 0) {
    const updatedEvidence = await q<{ id: string }>(
      runner,
      `update release_evidence
       set invalidated_at = $3, invalidation_reason = 'capture_withdrawn'
       where tenant_id = $1 and id = any($2::text[]) returning id`,
      [tenantId, Array.from(releaseEvidenceIds), nowIso],
    );
    releaseEvidenceInvalidated = updatedEvidence.length;
  }

  return {
    capture: serializeCaptureProposal(updated),
    invalidated: {
      dependencies: dependenciesInvalidated,
      runs: runsInvalidated,
      releaseEvidence: releaseEvidenceInvalidated,
    },
  };
}

export async function withdrawEvaluationCapture(
  db: CaptureDb,
  input: {
    scope: CaptureScope;
    proposalId: string;
    expectedRevision: number;
    principalId: string;
    reason?: string;
    now?: Date;
  },
): Promise<{ capture: Record<string, unknown>; invalidated: { dependencies: number; runs: number; releaseEvidence: number } }> {
  const now = input.now ?? new Date();
  const reason = safeReason(input.reason);
  return withTx(db, async (runner) => {
    const row = await loadProposalScoped(runner, input.scope, input.proposalId, true);
    if (!row) throw new CaptureError(404, "NOT_FOUND", "capture proposal not found");
    const status = String(row.status);
    if (status === "withdrawn") {
      return {
        capture: serializeCaptureProposal(row),
        invalidated: { dependencies: 0, runs: 0, releaseEvidence: 0 },
      };
    }
    if (status !== "pending_review" && status !== "approved") {
      throw new CaptureError(409, "CAPTURE_NOT_WITHDRAWABLE", `capture proposal in status ${status} cannot be withdrawn`);
    }
    if (Number(row.revision) !== input.expectedRevision) {
      throw new CaptureError(409, "REVISION_CONFLICT", "capture proposal changed concurrently; reload and retry", {
        details: { currentRevision: Number(row.revision) },
      });
    }
    return withdrawProposalTx(runner, input.scope, input.scope.tenantId, row, {
      principalId: input.principalId,
      reason,
      now,
      allowAnyStatus: false,
    });
  });
}

export async function withdrawCapturesForSource(
  db: CaptureDb,
  input: {
    tenantId: string;
    sourceKind: CaptureSourceKind;
    sourceId: string;
    reason?: string;
    now?: Date;
  },
): Promise<{
  captures: Array<Record<string, unknown>>;
  count: number;
  withdrawn: number;
  invalidated: { dependencies: number; runs: number; releaseEvidence: number };
}> {
  const sourceKind = transformSourceKind(input.sourceKind);
  const sourceId = input.sourceId?.trim();
  if (!sourceId) throw new CaptureError(400, "INVALID_SOURCE", "sourceId is required", { fieldPath: "sourceId" });
  const now = input.now ?? new Date();
  const reason = safeReason(input.reason);
  return withTx(db, async (runner) => {
    const rows = await q<Record<string, unknown>>(
      runner,
      `select * from evaluation_capture_proposals
       where tenant_id = $1 and source_kind = $2 and source_id = $3 and status <> 'withdrawn'
       order by created_at asc, id asc for update`,
      [input.tenantId, sourceKind, sourceId],
    );
    const captures: Array<Record<string, unknown>> = [];
    const invalidated = { dependencies: 0, runs: 0, releaseEvidence: 0 };
    for (const row of rows) {
      const result = await withdrawProposalTx(runner, null, input.tenantId, row, {
        principalId: null,
        reason,
        now,
        allowAnyStatus: true,
      });
      captures.push(result.capture);
      invalidated.dependencies += result.invalidated.dependencies;
      invalidated.runs += result.invalidated.runs;
      invalidated.releaseEvidence += result.invalidated.releaseEvidence;
    }
    return { captures, count: captures.length, withdrawn: captures.length, invalidated };
  });
}
