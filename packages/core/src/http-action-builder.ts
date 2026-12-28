import type { JsonObject, JsonSchema, JsonValue, ToolRisk } from "@kasitek/runtime";
import type { Database } from "../../db/src/db.js";
import type {
  HttpActionBodySpec,
  HttpActionFieldType,
  HttpActionInputField,
  HttpActionMethod,
  HttpActionPaginationSpec,
  HttpActionResponseSpec,
  HttpActionSpec,
  HttpActionValueSource,
  HttpToolAuthResolved,
  ToolConfig,
} from "../../contracts/src/types.js";
import type { ServerConfig } from "./config.js";
import {
  HttpConnectionError,
  applyHttpAuthToHeadersAndUrl,
  isHttpConnectionRevoked,
  resolveHttpConnectionRuntimeAuth,
  validateHeaderName,
} from "./http-connections.js";
import {
  HTTP_TOOL_LIMITS,
  HttpToolError,
  applySignedRuntimeHeaders,
  executeHttpTool,
  validateHttpDestination,
} from "./http-tools.js";
import { resolveStoredSecret } from "./secrets.js";
import { redactSecrets } from "./security.js";

const VALID_METHODS = new Set<HttpActionMethod>(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const VALID_FIELD_TYPES = new Set<HttpActionFieldType>([
  "string",
  "number",
  "integer",
  "boolean",
  "array",
  "object",
]);
const VALID_CONTEXT_FIELDS = new Set<string>(["tenantId", "runId", "callId", "principalId"]);
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const UNSAFE_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);
const DEFAULT_MAX_PAGES = 5;
const HARD_MAX_PAGES = 10;
const DEFAULT_PREVIEW_MAX_BYTES = 16 * 1024;
const SENSITIVE_HEADER_NAME_RE = /authorization|cookie|token|secret|key|auth|password|signature/i;
const SENSITIVE_QUERY_NAME_RE =
  /^(?:api[-_]?key|apikey|x-api-key|access[-_]?token|auth[-_]?token|token|secret|client[-_]?secret|password|key|signature|sig)$/i;

const RISK_RANK: Record<ToolRisk, number> = {
  read: 0,
  write: 1,
  external: 1,
  financial: 2,
  destructive: 2,
  admin: 3,
};

export interface HttpActionValidationErrorItem {
  fieldPath: string;
  code: string;
  message: string;
}

export interface HttpActionDraft {
  name: string;
  description?: string;
  url?: string;
  connectionId?: string;
  risk?: ToolRisk;
  requiresApproval?: boolean;
  requiredGrants?: readonly string[];
  timeoutMs?: number;
  maxResponseBytes?: number;
  totalDeadlineMs?: number;
  allowedHosts?: readonly string[];
  approvedOrigin?: string;
  allowPrivateUrls?: boolean;
  idempotencyHeader?: string;
  signingSecretRef?: string;
  retry?: ToolConfig["retry"];
  httpAction: HttpActionSpec;
}

export interface CompileHttpActionOptions {
  enforcedRisk?: ToolRisk;
  enforcedApproval?: boolean;
  connectionBaseUrl?: string;
}

export interface CompiledHttpAction {
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  risk: ToolRisk;
  requiresApproval: boolean;
  httpAction: HttpActionSpec;
  config: ToolConfig;
}

export interface CompileHttpActionResult {
  valid: boolean;
  inferredPathParams: string[];
  errors: HttpActionValidationErrorItem[];
  compiled?: CompiledHttpAction;
}

export interface HttpActionRequestContext {
  identity?: {
    tenantId?: string;
    principalId?: string;
  };
  runId?: string;
  callId?: string;
}

export interface MappedHttpRequest {
  method: HttpActionMethod;
  url: URL;
  headers: Record<string, string>;
  body?: string;
  contentType?: string;
}

export interface HttpActionPreviewOptions extends CompileHttpActionOptions {
  baseUrl?: string;
  httpAuth?: HttpToolAuthResolved;
  authToken?: string;
  signingSecret?: string;
  ctx?: HttpActionRequestContext;
}

export interface HttpActionMaskedPreview {
  method: HttpActionMethod;
  url: string;
  headers: Record<string, string>;
  body: string | null;
  risk: ToolRisk;
  sideEffectWarning: string | null;
}

export async function verifyHttpActionSigningSecretRef(
  db: Database,
  tenantId: string,
  signingSecretRef: string,
): Promise<boolean> {
  const row = await db.one<{ id: string }>(
    `select id from secret_refs where id = $1 and tenant_id = $2`,
    [signingSecretRef, tenantId],
  );
  return Boolean(row);
}

export interface TestHttpActionDraftInput {
  draft: HttpActionDraft;
  sampleArgs?: Record<string, unknown>;
  executeLive?: boolean;
  confirmWrite?: boolean;
  fetchImpl?: typeof fetch;
  principalId?: string;
  runId?: string;
  callId?: string;
  enforcedRisk?: ToolRisk;
  enforcedApproval?: boolean;
}

export interface TestHttpActionDraftResult {
  ok: boolean;
  mode: "preview" | "live";
  confirmationRequired?: boolean;
  errors?: HttpActionValidationErrorItem[];
  maskedRequest: HttpActionMaskedPreview | null;
  statusCode: number | null;
  durationMs: number;
  rawPreview: string | null;
  projectedOutput: JsonValue | null;
  outputValid: boolean | null;
  outputErrors: string[];
  error?: {
    code: string;
    message: string;
  };
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (UNSAFE_KEYS.has(key)) return;
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function cloneJsonValue(value: JsonValue): JsonValue {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => cloneJsonValue(item));
  }
  const copy: JsonObject = {};
  for (const [key, entry] of Object.entries(value)) {
    if (UNSAFE_KEYS.has(key)) continue;
    setOwnProperty(copy, key, cloneJsonValue(entry));
  }
  return copy;
}

function deepJsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    return left.every((item, idx) => deepJsonEqual(item, right[idx]));
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    if (leftKeys.length !== rightKeys.length) return false;
    for (let i = 0; i < leftKeys.length; i += 1) {
      const k = leftKeys[i]!;
      if (k !== rightKeys[i]) return false;
      if (!deepJsonEqual(left[k], right[k])) return false;
    }
    return true;
  }
  return false;
}

function matchesFieldType(type: HttpActionFieldType, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
  }
}

function splitUrlTemplate(template: string): {
  originPart: string | null;
  pathPart: string;
  queryPart: string;
} {
  if (template.startsWith("//")) {
    throw new Error("Path template must not be protocol-relative");
  }
  let rest = template;
  let originPart: string | null = null;
  const schemeIdx = template.indexOf("://");
  if (schemeIdx !== -1) {
    const protocol = template.slice(0, schemeIdx).toLowerCase();
    if (protocol !== "http" && protocol !== "https") {
      throw new Error("Path template URL must use http or https");
    }
    const pathStart = template.indexOf("/", schemeIdx + 3);
    if (pathStart === -1) {
      const queryStart = template.indexOf("?", schemeIdx + 3);
      const hashStart = template.indexOf("#", schemeIdx + 3);
      const end = Math.min(
        queryStart === -1 ? template.length : queryStart,
        hashStart === -1 ? template.length : hashStart,
      );
      originPart = template.slice(0, end);
      rest = template.slice(end);
    } else {
      originPart = template.slice(0, pathStart);
      rest = template.slice(pathStart);
    }
    if (originPart.includes("{") || originPart.includes("}")) {
      throw new Error("Placeholders are not allowed in URL scheme, host, or port");
    }
  }
  const hashIdx = rest.indexOf("#");
  if (hashIdx !== -1) {
    rest = rest.slice(0, hashIdx);
  }
  const queryIdx = rest.indexOf("?");
  if (queryIdx !== -1) {
    return {
      originPart,
      pathPart: rest.slice(0, queryIdx),
      queryPart: rest.slice(queryIdx + 1),
    };
  }
  return { originPart, pathPart: rest, queryPart: "" };
}

export function extractPathPlaceholders(pathTemplate: string): string[] {
  if (typeof pathTemplate !== "string" || pathTemplate.length === 0) {
    throw new Error("Path template must be a non-empty string");
  }
  if (hasControlChar(pathTemplate)) {
    throw new Error("Path template contains invalid control characters");
  }
  const { pathPart } = splitUrlTemplate(pathTemplate);
  const seen = new Set<string>();
  const placeholders: string[] = [];
  let i = 0;
  while (i < pathPart.length) {
    const ch = pathPart[i];
    if (ch === "}") {
      throw new Error("Unmatched closing brace in path template");
    }
    if (ch === "{") {
      const closeIdx = pathPart.indexOf("}", i + 1);
      if (closeIdx === -1) {
        throw new Error("Unclosed brace in path template");
      }
      const name = pathPart.slice(i + 1, closeIdx);
      if (name.includes("{")) {
        throw new Error("Nested braces are not allowed in path template");
      }
      if (!name || !IDENTIFIER_RE.test(name) || UNSAFE_KEYS.has(name)) {
        throw new Error(`Invalid path placeholder "${name}"`);
      }
      if (!seen.has(name)) {
        seen.add(name);
        placeholders.push(name);
      }
      i = closeIdx + 1;
      continue;
    }
    i += 1;
  }
  return placeholders;
}

function fieldToJsonSchema(field: Omit<HttpActionInputField, "name" | "required">): JsonSchema {
  const schema: Record<string, unknown> = {
    type: field.type,
  };
  if (field.description !== undefined) {
    schema.description = field.description;
  }
  if (field.enum !== undefined) {
    schema.enum = field.enum.map(cloneJsonValue);
  }
  if (field.default !== undefined) {
    schema.default = cloneJsonValue(field.default);
  }
  if (field.type === "object") {
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const child of field.properties ?? []) {
      if (UNSAFE_KEYS.has(child.name)) continue;
      setOwnProperty(properties, child.name, fieldToJsonSchema(child));
      if (child.required) {
        required.push(child.name);
      }
    }
    schema.properties = properties;
    if (required.length > 0) {
      schema.required = required;
    }
    schema.additionalProperties = false;
  } else if (field.type === "array" && field.items) {
    schema.items = fieldToJsonSchema(field.items);
  }
  return schema as JsonSchema;
}

export function generateInputSchemaFromFields(fields: readonly HttpActionInputField[]): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const field of fields) {
    if (UNSAFE_KEYS.has(field.name)) continue;
    setOwnProperty(properties, field.name, fieldToJsonSchema(field));
    if (field.required) {
      required.push(field.name);
    }
  }
  const root: JsonSchema = {
    type: "object",
    properties,
    additionalProperties: false,
    ...(required.length > 0 ? { required } : {}),
  };
  return root;
}

function schemaNodeToField(
  schema: JsonSchema,
): Omit<HttpActionInputField, "name" | "required"> {
  const raw = schema as Record<string, unknown>;
  const rawType = typeof raw.type === "string" ? raw.type : "string";
  const type: HttpActionFieldType = VALID_FIELD_TYPES.has(rawType as HttpActionFieldType)
    ? (rawType as HttpActionFieldType)
    : "string";
  const field: Omit<HttpActionInputField, "name" | "required"> = { type };
  if (typeof raw.description === "string") {
    field.description = raw.description;
  }
  if (hasOwn(raw, "default") && raw.default !== undefined) {
    field.default = cloneJsonValue(raw.default as JsonValue);
  }
  if (Array.isArray(raw.enum)) {
    field.enum = raw.enum.map((entry) => cloneJsonValue(entry as JsonValue));
  }
  if (type === "object" && isPlainObject(raw.properties)) {
    field.properties = fieldsFromInputSchema(schema);
  } else if (type === "array" && isPlainObject(raw.items)) {
    field.items = schemaNodeToField(raw.items as JsonSchema);
  }
  return field;
}

export function fieldsFromInputSchema(schema: JsonSchema): HttpActionInputField[] {
  if (!isPlainObject(schema)) return [];
  const rawProps = (schema as Record<string, unknown>).properties;
  if (!isPlainObject(rawProps)) return [];
  const requiredList = Array.isArray(schema.required) ? schema.required : [];
  const requiredSet = new Set<string>(
    requiredList.filter((item): item is string => typeof item === "string"),
  );
  const fields: HttpActionInputField[] = [];
  for (const [name, propSchema] of Object.entries(rawProps)) {
    if (UNSAFE_KEYS.has(name) || !isPlainObject(propSchema)) continue;
    const base = schemaNodeToField(propSchema as JsonSchema);
    fields.push({
      name,
      ...base,
      ...(requiredSet.has(name) ? { required: true } : {}),
    });
  }
  return fields;
}

type PathSegment =
  | { kind: "key"; key: string }
  | { kind: "index"; index: number }
  | { kind: "wildcard" };

function parsePathSegments(rawPath: string): PathSegment[] | null {
  if (typeof rawPath !== "string" || rawPath.length === 0 || hasControlChar(rawPath)) {
    return null;
  }
  const segments: PathSegment[] = [];
  let i = 0;
  if (rawPath[0] === "$") {
    i = 1;
    if (rawPath[i] === ".") i += 1;
  }
  while (i < rawPath.length) {
    const ch = rawPath[i];
    if (ch === ".") {
      i += 1;
      if (i >= rawPath.length || rawPath[i] === ".") return null;
      continue;
    }
    if (ch === "[") {
      if (rawPath[i + 1] === "]") {
        segments.push({ kind: "wildcard" });
        i += 2;
        if (i < rawPath.length && rawPath[i] === ".") i += 1;
        continue;
      }
      const quote = rawPath[i + 1];
      if (quote === "'" || quote === '"') {
        let j = i + 2;
        let key = "";
        let closed = false;
        while (j < rawPath.length) {
          const cur = rawPath[j]!;
          if (cur === "\\" && j + 1 < rawPath.length) {
            key += rawPath[j + 1]!;
            j += 2;
            continue;
          }
          if (cur === quote) {
            closed = true;
            j += 1;
            break;
          }
          key += cur;
          j += 1;
        }
        if (!closed || rawPath[j] !== "]" || key.length === 0 || UNSAFE_KEYS.has(key)) {
          return null;
        }
        segments.push({ kind: "key", key });
        i = j + 1;
        if (i < rawPath.length && rawPath[i] === ".") i += 1;
        continue;
      }
      const closeIdx = rawPath.indexOf("]", i + 1);
      if (closeIdx === -1) return null;
      const inner = rawPath.slice(i + 1, closeIdx);
      if (!/^\d+$/.test(inner)) return null;
      segments.push({ kind: "index", index: Number(inner) });
      i = closeIdx + 1;
      if (i < rawPath.length && rawPath[i] === ".") i += 1;
      continue;
    }
    let end = i;
    while (end < rawPath.length && rawPath[end] !== "." && rawPath[end] !== "[") {
      end += 1;
    }
    const key = rawPath.slice(i, end);
    if (!key || UNSAFE_KEYS.has(key)) return null;
    segments.push({ kind: "key", key });
    i = end;
  }
  return segments.length > 0 ? segments : null;
}

function readBySegments(current: unknown, segments: readonly PathSegment[], offset: number): unknown {
  if (offset >= segments.length) return current;
  if (current === null || current === undefined) return undefined;
  const segment = segments[offset]!;
  if (segment.kind === "wildcard") {
    if (!Array.isArray(current)) return undefined;
    if (offset === segments.length - 1) return current.slice();
    return current.map((item) => readBySegments(item, segments, offset + 1));
  }
  if (segment.kind === "index") {
    if (!Array.isArray(current)) return undefined;
    if (segment.index < 0 || segment.index >= current.length) return undefined;
    return readBySegments(current[segment.index], segments, offset + 1);
  }
  if (typeof current !== "object" || Array.isArray(current)) return undefined;
  if (UNSAFE_KEYS.has(segment.key)) return undefined;
  if (!hasOwn(current, segment.key)) return undefined;
  return readBySegments((current as Record<string, unknown>)[segment.key], segments, offset + 1);
}

export function extractValueByPath(root: unknown, rawPath: string): unknown {
  const segments = parsePathSegments(rawPath);
  if (!segments) return undefined;
  return readBySegments(root, segments, 0);
}

function isSafePath(rawPath: string): boolean {
  return parsePathSegments(rawPath) !== null;
}

function validateInputFieldSpec(
  field: Omit<HttpActionInputField, "name" | "required"> & { name?: string },
  fieldPath: string,
  errors: HttpActionValidationErrorItem[],
  isNamed: boolean,
): void {
  if (isNamed) {
    if (
      typeof field.name !== "string" ||
      field.name.length === 0 ||
      UNSAFE_KEYS.has(field.name) ||
      hasControlChar(field.name)
    ) {
      errors.push({
        fieldPath: `${fieldPath}.name`,
        code: "INVALID_INPUT_NAME",
        message: "Input field name must be a non-empty safe identifier.",
      });
    }
  }
  if (!VALID_FIELD_TYPES.has(field.type)) {
    errors.push({
      fieldPath: `${fieldPath}.type`,
      code: "INVALID_FIELD_TYPE",
      message: `Unsupported input field type "${String(field.type)}".`,
    });
    return;
  }
  if (field.default !== undefined && !matchesFieldType(field.type, field.default)) {
    errors.push({
      fieldPath: `${fieldPath}.default`,
      code: "INVALID_DEFAULT_VALUE",
      message: `Default value does not match field type "${field.type}".`,
    });
  }
  if (field.enum !== undefined) {
    if (!Array.isArray(field.enum) || field.enum.length === 0) {
      errors.push({
        fieldPath: `${fieldPath}.enum`,
        code: "INVALID_ENUM",
        message: "Enum must be a non-empty array.",
      });
    } else {
      for (let i = 0; i < field.enum.length; i += 1) {
        if (!matchesFieldType(field.type, field.enum[i])) {
          errors.push({
            fieldPath: `${fieldPath}.enum[${i}]`,
            code: "INVALID_ENUM_VALUE",
            message: `Enum entry does not match field type "${field.type}".`,
          });
        }
      }
      if (
        field.default !== undefined &&
        !field.enum.some((entry) => deepJsonEqual(field.default, entry))
      ) {
        errors.push({
          fieldPath: `${fieldPath}.default`,
          code: "INVALID_DEFAULT_VALUE",
          message: "Default value must be included in enum values.",
        });
      }
    }
  }
  if (field.type === "object" && field.properties !== undefined) {
    if (!Array.isArray(field.properties)) {
      errors.push({
        fieldPath: `${fieldPath}.properties`,
        code: "INVALID_INPUT_PROPERTIES",
        message: "Object properties must be an array of field definitions.",
      });
    } else {
      const seen = new Set<string>();
      for (let i = 0; i < field.properties.length; i += 1) {
        const child = field.properties[i]!;
        if (typeof child.name === "string" && seen.has(child.name)) {
          errors.push({
            fieldPath: `${fieldPath}.properties[${i}].name`,
            code: "DUPLICATE_INPUT",
            message: `Duplicate input field "${child.name}".`,
          });
        } else if (typeof child.name === "string") {
          seen.add(child.name);
        }
        validateInputFieldSpec(child, `${fieldPath}.properties[${i}]`, errors, true);
      }
    }
  }
  if (field.type === "array" && field.items !== undefined) {
    validateInputFieldSpec(field.items, `${fieldPath}.items`, errors, false);
  }
}

function validateValueSource(
  source: HttpActionValueSource,
  inputNames: Set<string>,
  fieldPath: string,
  errors: HttpActionValidationErrorItem[],
  options?: { forbidHeaderControlChar?: boolean },
): void {
  if (!isPlainObject(source) || typeof source.source !== "string") {
    errors.push({
      fieldPath,
      code: "INVALID_VALUE_SOURCE",
      message: "Value source must be an object specifying input, fixed, or context.",
    });
    return;
  }
  if (source.source === "input") {
    if (typeof source.input !== "string" || source.input.length === 0) {
      errors.push({
        fieldPath,
        code: "INVALID_VALUE_SOURCE",
        message: "Input value source requires a non-empty input name.",
      });
      return;
    }
    const rootInput = source.input.includes(".") ? source.input.split(".")[0]! : source.input;
    if (UNSAFE_KEYS.has(rootInput) || (!inputNames.has(source.input) && !inputNames.has(rootInput))) {
      errors.push({
        fieldPath,
        code: "UNKNOWN_INPUT",
        message: `Referenced input "${source.input}" is not declared in inputs.`,
      });
    }
    return;
  }
  if (source.source === "fixed") {
    if (!hasOwn(source, "value")) {
      errors.push({
        fieldPath,
        code: "INVALID_VALUE_SOURCE",
        message: "Fixed value source requires a value.",
      });
      return;
    }
    if (
      options?.forbidHeaderControlChar &&
      typeof source.value === "string" &&
      hasControlChar(source.value)
    ) {
      errors.push({
        fieldPath,
        code: "INVALID_HEADER_VALUE",
        message: "Header value contains invalid control characters.",
      });
    }
    return;
  }
  if (source.source === "context") {
    if (typeof source.field !== "string" || !VALID_CONTEXT_FIELDS.has(source.field)) {
      errors.push({
        fieldPath,
        code: "INVALID_CONTEXT_FIELD",
        message: `Unsupported context field "${String((source as { field?: unknown }).field)}".`,
      });
    }
    return;
  }
  errors.push({
    fieldPath,
    code: "INVALID_VALUE_SOURCE",
    message: `Unsupported value source "${String((source as { source?: unknown }).source)}".`,
  });
}

function validateJsonTemplateNode(
  node: unknown,
  inputNames: Set<string>,
  fieldPath: string,
  errors: HttpActionValidationErrorItem[],
): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      validateJsonTemplateNode(node[i], inputNames, `${fieldPath}[${i}]`, errors);
    }
    return;
  }
  if (!isPlainObject(node)) return;
  const keys = Object.keys(node);
  if (keys.length === 1) {
    const onlyKey = keys[0]!;
    if (onlyKey === "$input") {
      const ref = node.$input;
      if (typeof ref !== "string" || ref.length === 0) {
        errors.push({
          fieldPath: `${fieldPath}.$input`,
          code: "INVALID_TEMPLATE_REF",
          message: "$input must be a non-empty string.",
        });
        return;
      }
      const rootRef = ref.includes(".") ? ref.split(".")[0]! : ref;
      if (UNSAFE_KEYS.has(rootRef) || (!inputNames.has(ref) && !inputNames.has(rootRef))) {
        errors.push({
          fieldPath: `${fieldPath}.$input`,
          code: "UNKNOWN_INPUT",
          message: `Template references undeclared input "${ref}".`,
        });
      }
      return;
    }
    if (onlyKey === "$fixed") {
      return;
    }
    if (onlyKey === "$context") {
      const ref = node.$context;
      if (typeof ref !== "string" || !VALID_CONTEXT_FIELDS.has(ref)) {
        errors.push({
          fieldPath: `${fieldPath}.$context`,
          code: "INVALID_CONTEXT_FIELD",
          message: `Template references unsupported context field "${String(ref)}".`,
        });
      }
      return;
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (UNSAFE_KEYS.has(key)) {
      errors.push({
        fieldPath: `${fieldPath}.${key}`,
        code: "UNSAFE_KEY",
        message: `Key "${key}" is not allowed.`,
      });
      continue;
    }
    validateJsonTemplateNode(value, inputNames, `${fieldPath}.${key}`, errors);
  }
}

function validateHeaderKey(
  name: string,
  fieldPath: string,
  errors: HttpActionValidationErrorItem[],
): boolean {
  try {
    validateHeaderName(name, { allowAuthorization: false, fieldPath });
    return true;
  } catch (error) {
    if (error instanceof HttpConnectionError) {
      errors.push({
        fieldPath: error.fieldPath ?? fieldPath,
        code: error.code,
        message: error.message,
      });
      return false;
    }
    errors.push({
      fieldPath,
      code: "INVALID_HEADER_NAME",
      message: "Header name is invalid.",
    });
    return false;
  }
}

function defaultRiskForMethod(method: HttpActionMethod): ToolRisk {
  if (method === "GET") return "read";
  if (method === "DELETE") return "destructive";
  return "write";
}

function maxRisk(a: ToolRisk, b: ToolRisk): ToolRisk {
  return RISK_RANK[b] > RISK_RANK[a] ? b : a;
}

export function compileHttpActionDraft(
  draft: HttpActionDraft,
  options: CompileHttpActionOptions = {},
): CompileHttpActionResult {
  const errors: HttpActionValidationErrorItem[] = [];
  const inferredPathParams: string[] = [];

  if (!draft || typeof draft.name !== "string" || draft.name.trim().length === 0) {
    errors.push({
      fieldPath: "name",
      code: "INVALID_NAME",
      message: "Tool name must be a non-empty string.",
    });
  }

  let compiledSigningSecretRef: string | undefined;
  if (draft?.signingSecretRef !== undefined) {
    if (
      typeof draft.signingSecretRef !== "string" ||
      draft.signingSecretRef.trim().length === 0 ||
      hasControlChar(draft.signingSecretRef.trim())
    ) {
      errors.push({
        fieldPath: "signingSecretRef",
        code: "INVALID_SIGNING_SECRET_REF",
        message: "signingSecretRef must be a non-empty secret reference ID without control characters.",
      });
    } else {
      compiledSigningSecretRef = draft.signingSecretRef.trim();
    }
  }

  const spec = draft?.httpAction;
  if (!isPlainObject(spec)) {
    errors.push({
      fieldPath: "httpAction",
      code: "INVALID_HTTP_ACTION",
      message: "httpAction specification must be an object.",
    });
    return { valid: false, inferredPathParams, errors };
  }

  const method = spec.method;
  const methodValid = typeof method === "string" && VALID_METHODS.has(method);
  if (!methodValid) {
    errors.push({
      fieldPath: "httpAction.method",
      code: "INVALID_METHOD",
      message: `Unsupported HTTP method "${String(method)}".`,
    });
  }

  let placeholders: string[] = [];
  if (typeof spec.pathTemplate !== "string" || spec.pathTemplate.trim().length === 0) {
    errors.push({
      fieldPath: "httpAction.pathTemplate",
      code: "INVALID_PATH_TEMPLATE",
      message: "pathTemplate must be a non-empty string.",
    });
  } else {
    try {
      placeholders = extractPathPlaceholders(spec.pathTemplate);
      if (options.connectionBaseUrl && /^https?:\/\//i.test(spec.pathTemplate)) {
        const templateOrigin = new URL(splitUrlTemplate(spec.pathTemplate).originPart!).origin;
        const connOrigin = new URL(options.connectionBaseUrl).origin;
        if (templateOrigin !== connOrigin) {
          errors.push({
            fieldPath: "httpAction.pathTemplate",
            code: "ORIGIN_MISMATCH",
            message: "Path template origin does not match the selected HTTP connection origin.",
          });
        }
      }
    } catch (error) {
      errors.push({
        fieldPath: "httpAction.pathTemplate",
        code: "INVALID_PATH_TEMPLATE",
        message: error instanceof Error ? error.message : "Invalid path template.",
      });
    }
  }

  const inputs = Array.isArray(spec.inputs) ? spec.inputs : [];
  if (!Array.isArray(spec.inputs)) {
    errors.push({
      fieldPath: "httpAction.inputs",
      code: "INVALID_INPUTS",
      message: "inputs must be an array.",
    });
  }
  const inputNames = new Set<string>();
  for (let i = 0; i < inputs.length; i += 1) {
    const field = inputs[i]!;
    if (typeof field.name === "string" && inputNames.has(field.name)) {
      errors.push({
        fieldPath: `httpAction.inputs[${i}].name`,
        code: "DUPLICATE_INPUT",
        message: `Duplicate input field "${field.name}".`,
      });
    } else if (typeof field.name === "string") {
      inputNames.add(field.name);
    }
    validateInputFieldSpec(field, `httpAction.inputs[${i}]`, errors, true);
  }

  const compiledPathParams: Record<string, HttpActionValueSource> = {};
  if (spec.pathParams !== undefined) {
    if (!isPlainObject(spec.pathParams)) {
      errors.push({
        fieldPath: "pathParams",
        code: "INVALID_PATH_PARAMS",
        message: "pathParams must be an object.",
      });
    } else {
      for (const [key, src] of Object.entries(spec.pathParams)) {
        if (UNSAFE_KEYS.has(key)) {
          errors.push({
            fieldPath: `pathParams.${key}`,
            code: "UNSAFE_KEY",
            message: `Path parameter "${key}" is not allowed.`,
          });
          continue;
        }
        validateValueSource(src, inputNames, `pathParams.${key}`, errors);
        setOwnProperty(compiledPathParams, key, src);
      }
    }
  }

  for (const placeholder of placeholders) {
    if (hasOwn(compiledPathParams, placeholder)) continue;
    if (inputNames.has(placeholder)) {
      setOwnProperty(compiledPathParams, placeholder, { source: "input", input: placeholder });
      inferredPathParams.push(placeholder);
    } else {
      errors.push({
        fieldPath: `pathParams.${placeholder}`,
        code: "MISSING_PATH_INPUT",
        message: `Path placeholder "{${placeholder}}" has no matching pathParams entry or declared input.`,
      });
    }
  }

  const compiledQueryParams: Record<string, HttpActionValueSource> = {};
  if (spec.queryParams !== undefined) {
    if (!isPlainObject(spec.queryParams)) {
      errors.push({
        fieldPath: "queryParams",
        code: "INVALID_QUERY_PARAMS",
        message: "queryParams must be an object.",
      });
    } else {
      for (const [key, src] of Object.entries(spec.queryParams)) {
        if (!key || key.trim() !== key || hasControlChar(key) || /\s/.test(key)) {
          errors.push({
            fieldPath: `queryParams.${key}`,
            code: "INVALID_QUERY_PARAM_NAME",
            message: `Query parameter name "${key}" is invalid.`,
          });
          continue;
        }
        validateValueSource(src, inputNames, `queryParams.${key}`, errors);
        setOwnProperty(compiledQueryParams, key, src);
      }
    }
  }

  const compiledHeaders: Record<string, HttpActionValueSource> = {};
  if (spec.headers !== undefined) {
    if (!isPlainObject(spec.headers)) {
      errors.push({
        fieldPath: "headers",
        code: "INVALID_HEADERS",
        message: "headers must be an object.",
      });
    } else {
      const seenHeaderLower = new Set<string>();
      for (const [name, src] of Object.entries(spec.headers)) {
        const okName = validateHeaderKey(name, `headers.${name}`, errors);
        if (okName) {
          const lower = name.toLowerCase();
          if (seenHeaderLower.has(lower)) {
            errors.push({
              fieldPath: `headers.${name}`,
              code: "DUPLICATE_HEADER",
              message: `Duplicate header "${name}".`,
            });
          } else {
            seenHeaderLower.add(lower);
          }
        }
        validateValueSource(src, inputNames, `headers.${name}`, errors, {
          forbidHeaderControlChar: true,
        });
        setOwnProperty(compiledHeaders, name, src);
      }
    }
  }

  let compiledBody: HttpActionBodySpec | undefined;
  if (spec.body !== undefined) {
    if (!isPlainObject(spec.body) || typeof spec.body.mode !== "string") {
      errors.push({
        fieldPath: "httpAction.body",
        code: "INVALID_BODY",
        message: "body must be an object specifying mode none, json, or form.",
      });
    } else if (spec.body.mode === "none") {
      compiledBody = { mode: "none" };
    } else if (spec.body.mode === "json" || spec.body.mode === "form") {
      if (methodValid && method === "GET") {
        errors.push({
          fieldPath: "httpAction.body",
          code: "BODY_NOT_ALLOWED_ON_GET",
          message: "GET actions cannot define a request body.",
        });
      }
      if (spec.body.mode === "json") {
        const nextBody: {
          mode: "json";
          template?: JsonObject;
          fields?: Record<string, HttpActionValueSource>;
        } = { mode: "json" };
        if (spec.body.template !== undefined) {
          if (!isPlainObject(spec.body.template)) {
            errors.push({
              fieldPath: "httpAction.body.template",
              code: "INVALID_BODY_TEMPLATE",
              message: "JSON body template must be an object.",
            });
          } else {
            validateJsonTemplateNode(
              spec.body.template,
              inputNames,
              "httpAction.body.template",
              errors,
            );
            nextBody.template = cloneJsonValue(spec.body.template) as JsonObject;
          }
        }
        if (spec.body.fields !== undefined) {
          if (!isPlainObject(spec.body.fields)) {
            errors.push({
              fieldPath: "httpAction.body.fields",
              code: "INVALID_BODY_FIELDS",
              message: "JSON body fields must be an object.",
            });
          } else {
            const fieldsCopy: Record<string, HttpActionValueSource> = {};
            for (const [dotPath, src] of Object.entries(spec.body.fields)) {
              const parts = dotPath.split(".");
              if (
                dotPath.length === 0 ||
                parts.some((p) => p.length === 0 || UNSAFE_KEYS.has(p))
              ) {
                errors.push({
                  fieldPath: `httpAction.body.fields.${dotPath}`,
                  code: "INVALID_BODY_FIELD_PATH",
                  message: `Invalid body field path "${dotPath}".`,
                });
                continue;
              }
              validateValueSource(src, inputNames, `httpAction.body.fields.${dotPath}`, errors);
              setOwnProperty(fieldsCopy, dotPath, src);
            }
            nextBody.fields = fieldsCopy;
          }
        }
        compiledBody = nextBody;
      } else {
        if (!isPlainObject(spec.body.fields)) {
          errors.push({
            fieldPath: "httpAction.body.fields",
            code: "INVALID_BODY_FIELDS",
            message: "Form body fields must be an object.",
          });
        } else {
          const fieldsCopy: Record<string, HttpActionValueSource> = {};
          for (const [key, src] of Object.entries(spec.body.fields)) {
            if (key.length === 0 || UNSAFE_KEYS.has(key)) {
              errors.push({
                fieldPath: `httpAction.body.fields.${key}`,
                code: "INVALID_BODY_FIELD_PATH",
                message: `Invalid form field "${key}".`,
              });
              continue;
            }
            validateValueSource(src, inputNames, `httpAction.body.fields.${key}`, errors);
            setOwnProperty(fieldsCopy, key, src);
          }
          compiledBody = { mode: "form", fields: fieldsCopy };
        }
      }
    } else {
      errors.push({
        fieldPath: "httpAction.body.mode",
        code: "INVALID_BODY_MODE",
        message: `Unsupported body mode "${String((spec.body as { mode?: unknown }).mode)}".`,
      });
    }
  }

  let compiledResponse: HttpActionResponseSpec | undefined;
  let outputSchema: JsonSchema | undefined;
  if (spec.response !== undefined) {
    if (!isPlainObject(spec.response)) {
      errors.push({
        fieldPath: "response",
        code: "INVALID_RESPONSE_SPEC",
        message: "response specification must be an object.",
      });
    } else {
      const nextResponse: HttpActionResponseSpec = {};
      if (spec.response.rootPath !== undefined) {
        if (typeof spec.response.rootPath !== "string" || !isSafePath(spec.response.rootPath)) {
          errors.push({
            fieldPath: "response.rootPath",
            code: "INVALID_RESPONSE_PATH",
            message: "response.rootPath must be a valid safe path expression.",
          });
        } else {
          nextResponse.rootPath = spec.response.rootPath;
        }
      }
      if (spec.response.fields !== undefined) {
        if (!isPlainObject(spec.response.fields)) {
          errors.push({
            fieldPath: "response.fields",
            code: "INVALID_RESPONSE_FIELDS",
            message: "response.fields must be an object mapping output keys to paths.",
          });
        } else {
          const fieldsCopy: Record<string, string> = {};
          for (const [targetKey, sourcePath] of Object.entries(spec.response.fields)) {
            if (targetKey.length === 0 || UNSAFE_KEYS.has(targetKey)) {
              errors.push({
                fieldPath: `response.fields.${targetKey}`,
                code: "INVALID_RESPONSE_FIELD_KEY",
                message: `Output field key "${targetKey}" is invalid.`,
              });
              continue;
            }
            if (typeof sourcePath !== "string" || !isSafePath(sourcePath)) {
              errors.push({
                fieldPath: `response.fields.${targetKey}`,
                code: "INVALID_RESPONSE_PATH",
                message: `Response path for "${targetKey}" is invalid.`,
              });
              continue;
            }
            setOwnProperty(fieldsCopy, targetKey, sourcePath);
          }
          nextResponse.fields = fieldsCopy;
        }
      }
      if (spec.response.outputSchema !== undefined) {
        const schemaVal = spec.response.outputSchema as unknown;
        if (
          !isPlainObject(schemaVal) ||
          typeof schemaVal.type !== "string" ||
          schemaVal.type.trim().length === 0
        ) {
          errors.push({
            fieldPath: "response.outputSchema",
            code: "INVALID_OUTPUT_SCHEMA",
            message: "response.outputSchema must be a plain object with a string type.",
          });
        } else {
          outputSchema = cloneJsonValue(schemaVal as JsonValue) as JsonSchema;
          nextResponse.outputSchema = outputSchema;
        }
      }
      if (spec.response.previewMaxBytes !== undefined) {
        if (
          typeof spec.response.previewMaxBytes !== "number" ||
          !Number.isFinite(spec.response.previewMaxBytes) ||
          spec.response.previewMaxBytes < 1
        ) {
          errors.push({
            fieldPath: "response.previewMaxBytes",
            code: "INVALID_PREVIEW_MAX_BYTES",
            message: "response.previewMaxBytes must be a positive number.",
          });
        } else {
          nextResponse.previewMaxBytes = Math.min(
            Math.floor(spec.response.previewMaxBytes),
            HTTP_TOOL_LIMITS.maxResponseBytes,
          );
        }
      }
      compiledResponse = nextResponse;
    }
  }

  let compiledPagination: HttpActionPaginationSpec | undefined;
  if (spec.pagination !== undefined) {
    if (!isPlainObject(spec.pagination)) {
      errors.push({
        fieldPath: "httpAction.pagination",
        code: "INVALID_PAGINATION",
        message: "pagination specification must be an object.",
      });
    } else {
      if (methodValid && method !== "GET") {
        errors.push({
          fieldPath: "httpAction.pagination",
          code: "PAGINATION_REQUIRES_GET",
          message: "Cursor pagination is only supported on GET actions.",
        });
      }
      if (spec.pagination.mode !== "cursor") {
        errors.push({
          fieldPath: "httpAction.pagination.mode",
          code: "INVALID_PAGINATION_MODE",
          message: 'Only "cursor" pagination mode is supported.',
        });
      }
      const cursorLocation = spec.pagination.cursorLocation ?? "query";
      if (cursorLocation !== "query" && cursorLocation !== "header") {
        errors.push({
          fieldPath: "httpAction.pagination.cursorLocation",
          code: "INVALID_CURSOR_LOCATION",
          message: 'cursorLocation must be "query" or "header".',
        });
      }
      if (
        typeof spec.pagination.cursorParam !== "string" ||
        spec.pagination.cursorParam.trim().length === 0 ||
        hasControlChar(spec.pagination.cursorParam)
      ) {
        errors.push({
          fieldPath: "httpAction.pagination.cursorParam",
          code: "INVALID_CURSOR_PARAM",
          message: "cursorParam must be a non-empty string without control characters.",
        });
      } else if (cursorLocation === "header") {
        validateHeaderKey(
          spec.pagination.cursorParam,
          "httpAction.pagination.cursorParam",
          errors,
        );
      } else if (/\s/.test(spec.pagination.cursorParam)) {
        errors.push({
          fieldPath: "httpAction.pagination.cursorParam",
          code: "INVALID_CURSOR_PARAM",
          message: "Query cursorParam must not contain whitespace.",
        });
      }
      if (
        typeof spec.pagination.nextCursorPath !== "string" ||
        !isSafePath(spec.pagination.nextCursorPath)
      ) {
        errors.push({
          fieldPath: "httpAction.pagination.nextCursorPath",
          code: "INVALID_NEXT_CURSOR_PATH",
          message: "nextCursorPath must be a valid safe path expression.",
        });
      }
      if (
        spec.pagination.itemsPath !== undefined &&
        (typeof spec.pagination.itemsPath !== "string" || !isSafePath(spec.pagination.itemsPath))
      ) {
        errors.push({
          fieldPath: "httpAction.pagination.itemsPath",
          code: "INVALID_ITEMS_PATH",
          message: "itemsPath must be a valid safe path expression.",
        });
      }
      if (
        spec.pagination.maxPages !== undefined &&
        (typeof spec.pagination.maxPages !== "number" || !Number.isFinite(spec.pagination.maxPages))
      ) {
        errors.push({
          fieldPath: "httpAction.pagination.maxPages",
          code: "INVALID_MAX_PAGES",
          message: "maxPages must be a finite number.",
        });
      }
      if (
        spec.pagination.maxTotalBytes !== undefined &&
        (typeof spec.pagination.maxTotalBytes !== "number" ||
          !Number.isFinite(spec.pagination.maxTotalBytes))
      ) {
        errors.push({
          fieldPath: "httpAction.pagination.maxTotalBytes",
          code: "INVALID_MAX_TOTAL_BYTES",
          message: "maxTotalBytes must be a finite number.",
        });
      }
      const maxPages = Math.min(
        Math.max(
          1,
          Math.floor(
            typeof spec.pagination.maxPages === "number" && Number.isFinite(spec.pagination.maxPages)
              ? spec.pagination.maxPages
              : DEFAULT_MAX_PAGES,
          ),
        ),
        HARD_MAX_PAGES,
      );
      const maxResponseCap = Math.min(
        draft.maxResponseBytes ?? HTTP_TOOL_LIMITS.maxResponseBytes,
        HTTP_TOOL_LIMITS.maxResponseBytes,
      );
      const maxTotalBytes = Math.min(
        Math.max(
          1,
          Math.floor(
            typeof spec.pagination.maxTotalBytes === "number" &&
              Number.isFinite(spec.pagination.maxTotalBytes)
              ? spec.pagination.maxTotalBytes
              : maxResponseCap,
          ),
        ),
        HTTP_TOOL_LIMITS.maxResponseBytes,
      );
      compiledPagination = {
        mode: "cursor",
        cursorParam: spec.pagination.cursorParam,
        cursorLocation,
        nextCursorPath: spec.pagination.nextCursorPath,
        ...(spec.pagination.itemsPath !== undefined ? { itemsPath: spec.pagination.itemsPath } : {}),
        maxPages,
        maxTotalBytes,
      };
    }
  }

  if (errors.length > 0) {
    return { valid: false, inferredPathParams, errors };
  }

  const inputSchema = generateInputSchemaFromFields(inputs);
  let risk = defaultRiskForMethod(method);
  if (draft.risk !== undefined) {
    risk = maxRisk(risk, draft.risk);
  }
  if (options.enforcedRisk !== undefined) {
    risk = maxRisk(risk, options.enforcedRisk);
  }
  const requiresApproval = Boolean(
    options.enforcedApproval ||
      draft.requiresApproval === true ||
      risk === "destructive" ||
      (risk === "write" && draft.retry?.mode === "manual"),
  );

  const compiledSpec: HttpActionSpec = {
    method,
    pathTemplate: spec.pathTemplate,
    inputs: inputs.map((field) => cloneInputField(field)),
    ...(Object.keys(compiledPathParams).length > 0 ? { pathParams: compiledPathParams } : {}),
    ...(Object.keys(compiledQueryParams).length > 0 ? { queryParams: compiledQueryParams } : {}),
    ...(Object.keys(compiledHeaders).length > 0 ? { headers: compiledHeaders } : {}),
    ...(compiledBody !== undefined ? { body: compiledBody } : {}),
    ...(compiledResponse !== undefined ? { response: compiledResponse } : {}),
    ...(compiledPagination !== undefined ? { pagination: compiledPagination } : {}),
    ...(spec.source !== undefined ? { source: { ...spec.source } } : {}),
  };

  const config: ToolConfig = {
    name: draft.name.trim(),
    description: draft.description ?? `Call the ${draft.name.trim()} HTTP action.`,
    inputSchema,
    kind: "http",
    method,
    risk,
    requiresApproval,
    httpAction: compiledSpec,
    ...(draft.url !== undefined ? { url: draft.url } : {}),
    ...(draft.connectionId !== undefined ? { connectionId: draft.connectionId } : {}),
    ...(draft.requiredGrants !== undefined ? { requiredGrants: [...draft.requiredGrants] } : {}),
    ...(draft.timeoutMs !== undefined ? { timeoutMs: draft.timeoutMs } : {}),
    ...(draft.maxResponseBytes !== undefined ? { maxResponseBytes: draft.maxResponseBytes } : {}),
    ...(draft.totalDeadlineMs !== undefined ? { totalDeadlineMs: draft.totalDeadlineMs } : {}),
    ...(draft.allowedHosts !== undefined ? { allowedHosts: [...draft.allowedHosts] } : {}),
    ...(draft.approvedOrigin !== undefined ? { approvedOrigin: draft.approvedOrigin } : {}),
    ...(draft.allowPrivateUrls !== undefined ? { allowPrivateUrls: draft.allowPrivateUrls } : {}),
    ...(draft.idempotencyHeader !== undefined
      ? { idempotencyHeader: draft.idempotencyHeader }
      : {}),
    ...(compiledSigningSecretRef ? { signingSecretRef: compiledSigningSecretRef } : {}),
    ...(draft.retry !== undefined ? { retry: { ...draft.retry } } : {}),
    ...(outputSchema !== undefined ? { outputSchema } : {}),
  };

  return {
    valid: true,
    inferredPathParams,
    errors: [],
    compiled: {
      inputSchema,
      ...(outputSchema !== undefined ? { outputSchema } : {}),
      risk,
      requiresApproval,
      httpAction: compiledSpec,
      config,
    },
  };
}

function cloneInputField(field: HttpActionInputField): HttpActionInputField {
  const base = cloneUnnamedInputField(field);
  return {
    name: field.name,
    ...base,
    ...(field.required !== undefined ? { required: field.required } : {}),
  };
}

function cloneUnnamedInputField(
  field: Omit<HttpActionInputField, "name" | "required">,
): Omit<HttpActionInputField, "name" | "required"> {
  return {
    type: field.type,
    ...(field.description !== undefined ? { description: field.description } : {}),
    ...(field.default !== undefined ? { default: cloneJsonValue(field.default) } : {}),
    ...(field.enum !== undefined ? { enum: field.enum.map(cloneJsonValue) } : {}),
    ...(field.properties !== undefined
      ? { properties: field.properties.map(cloneInputField) }
      : {}),
    ...(field.items !== undefined ? { items: cloneUnnamedInputField(field.items) } : {}),
  };
}

function validateValueAgainstField(
  field: Omit<HttpActionInputField, "name" | "required">,
  value: unknown,
  path: string,
): JsonValue {
  if (!matchesFieldType(field.type, value)) {
    throw new HttpToolError(
      "HTTP_INVALID_INPUT",
      `Input "${path}" must be of type ${field.type}`,
      { retryable: false, definitive: true },
    );
  }
  let normalized: JsonValue;
  if (field.type === "array") {
    const arr = value as unknown[];
    normalized = field.items
      ? arr.map((item, idx) => validateValueAgainstField(field.items!, item, `${path}[${idx}]`))
      : arr.map((item) => cloneJsonValue(item as JsonValue));
  } else if (field.type === "object") {
    const obj = value as Record<string, unknown>;
    if (field.properties !== undefined) {
      normalized = validateFieldsObject(field.properties, obj, path);
    } else {
      const copy: JsonObject = {};
      for (const [k, v] of Object.entries(obj)) {
        if (UNSAFE_KEYS.has(k)) {
          throw new HttpToolError("HTTP_INVALID_INPUT", `Input key "${path}.${k}" is not allowed`, {
            retryable: false,
            definitive: true,
          });
        }
        setOwnProperty(copy, k, cloneJsonValue(v as JsonValue));
      }
      normalized = copy;
    }
  } else {
    normalized = value as JsonValue;
  }
  if (field.enum !== undefined && !field.enum.some((entry) => deepJsonEqual(normalized, entry))) {
    throw new HttpToolError(
      "HTTP_INVALID_INPUT",
      `Input "${path}" must be one of the allowed enum values`,
      { retryable: false, definitive: true },
    );
  }
  return normalized;
}

function validateFieldsObject(
  fields: readonly HttpActionInputField[],
  rawArgs: Record<string, unknown>,
  prefix: string,
): JsonObject {
  const declared = new Set<string>(fields.map((f) => f.name));
  for (const key of Object.keys(rawArgs)) {
    if (UNSAFE_KEYS.has(key)) {
      const path = prefix ? `${prefix}.${key}` : key;
      throw new HttpToolError("HTTP_INVALID_INPUT", `Input key "${path}" is not allowed`, {
        retryable: false,
        definitive: true,
      });
    }
    if (!declared.has(key)) {
      const path = prefix ? `${prefix}.${key}` : key;
      throw new HttpToolError("HTTP_INVALID_INPUT", `Unexpected input "${path}"`, {
        retryable: false,
        definitive: true,
      });
    }
  }
  const out: JsonObject = {};
  for (const field of fields) {
    const path = prefix ? `${prefix}.${field.name}` : field.name;
    const present = hasOwn(rawArgs, field.name) && rawArgs[field.name] !== undefined;
    if (!present) {
      if (field.default !== undefined) {
        setOwnProperty(out, field.name, cloneJsonValue(field.default));
        continue;
      }
      if (field.required) {
        throw new HttpToolError("HTTP_INVALID_INPUT", `Missing required input "${path}"`, {
          retryable: false,
          definitive: true,
        });
      }
      continue;
    }
    setOwnProperty(out, field.name, validateValueAgainstField(field, rawArgs[field.name], path));
  }
  return out;
}

export function validateHttpActionInputs(
  fields: readonly HttpActionInputField[],
  rawArgs: Record<string, unknown>,
): Record<string, JsonValue> {
  if (!isPlainObject(rawArgs)) {
    throw new HttpToolError("HTTP_INVALID_INPUT", "HTTP action input must be an object", {
      retryable: false,
      definitive: true,
    });
  }
  return validateFieldsObject(fields, rawArgs, "");
}

function resolveContextField(
  field: "tenantId" | "runId" | "callId" | "principalId",
  ctx: HttpActionRequestContext,
): string {
  switch (field) {
    case "tenantId":
      return String(ctx.identity?.tenantId ?? "");
    case "principalId":
      return String(ctx.identity?.principalId ?? "");
    case "runId":
      return String(ctx.runId ?? "");
    case "callId":
      return String(ctx.callId ?? "");
  }
}

function resolveValueSource(
  source: HttpActionValueSource,
  validatedArgs: Record<string, unknown>,
  ctx: HttpActionRequestContext,
): unknown {
  if (source.source === "fixed") {
    return cloneJsonValue(source.value);
  }
  if (source.source === "context") {
    return resolveContextField(source.field, ctx);
  }
  if (UNSAFE_KEYS.has(source.input)) return undefined;
  if (hasOwn(validatedArgs, source.input)) {
    return validatedArgs[source.input];
  }
  if (source.input.includes(".")) {
    return extractValueByPath(validatedArgs, source.input);
  }
  return undefined;
}

function setDotPath(target: Record<string, unknown>, dotPath: string, value: unknown): void {
  const parts = dotPath.split(".");
  if (parts.length === 0 || parts.some((p) => p.length === 0 || UNSAFE_KEYS.has(p))) {
    throw new HttpToolError("HTTP_INVALID_INPUT", `Invalid body mapping path "${dotPath}"`, {
      retryable: false,
      definitive: true,
    });
  }
  let cursor = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i]!;
    const existing = hasOwn(cursor, part) ? cursor[part] : undefined;
    if (!isPlainObject(existing)) {
      const next: Record<string, unknown> = {};
      setOwnProperty(cursor, part, next);
      cursor = next;
    } else {
      cursor = existing;
    }
  }
  setOwnProperty(cursor, parts[parts.length - 1]!, value);
}

function resolveJsonTemplate(
  node: unknown,
  validatedArgs: Record<string, unknown>,
  ctx: HttpActionRequestContext,
): unknown {
  if (node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node
      .map((entry) => resolveJsonTemplate(entry, validatedArgs, ctx))
      .filter((entry) => entry !== undefined);
  }
  if (!isPlainObject(node)) return node;
  const keys = Object.keys(node);
  if (keys.length === 1) {
    const onlyKey = keys[0]!;
    if (onlyKey === "$input" && typeof node.$input === "string") {
      return resolveValueSource({ source: "input", input: node.$input }, validatedArgs, ctx);
    }
    if (onlyKey === "$fixed") {
      return cloneJsonValue(node.$fixed as JsonValue);
    }
    if (
      onlyKey === "$context" &&
      typeof node.$context === "string" &&
      VALID_CONTEXT_FIELDS.has(node.$context)
    ) {
      return resolveContextField(
        node.$context as "tenantId" | "runId" | "callId" | "principalId",
        ctx,
      );
    }
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (UNSAFE_KEYS.has(key)) continue;
    const resolved = resolveJsonTemplate(value, validatedArgs, ctx);
    if (resolved !== undefined) {
      setOwnProperty(out, key, resolved);
    }
  }
  return out;
}

function decodeBraces(path: string): string {
  return path.replace(/%7[Bb]/g, "{").replace(/%7[Dd]/g, "}");
}

function encodePathParamValue(name: string, rawValue: unknown): string {
  if (rawValue === undefined || rawValue === null) {
    throw new HttpToolError("HTTP_INVALID_INPUT", `Missing path parameter "${name}"`, {
      retryable: false,
      definitive: true,
    });
  }
  const str = String(rawValue);
  if (
    str.length === 0 ||
    str === "." ||
    str === ".." ||
    str.includes("..") ||
    str.includes("/") ||
    str.includes("\\") ||
    hasControlChar(str)
  ) {
    throw new HttpToolError("HTTP_INVALID_INPUT", `Invalid path parameter "${name}"`, {
      retryable: false,
      definitive: true,
    });
  }
  return encodeURIComponent(str);
}

export function buildMappedHttpRequest(
  spec: HttpActionSpec,
  baseOrToolUrl: string,
  validatedArgs: Record<string, unknown>,
  ctx: HttpActionRequestContext = {},
): MappedHttpRequest {
  let baseUrl: URL;
  try {
    baseUrl = new URL(baseOrToolUrl);
  } catch {
    throw new HttpToolError("HTTP_INVALID_URL", `Invalid base URL: ${baseOrToolUrl}`, {
      retryable: false,
      definitive: true,
    });
  }
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
    throw new HttpToolError("HTTP_INVALID_URL", "HTTP action URL must use http or https", {
      retryable: false,
      definitive: true,
    });
  }
  if (baseUrl.username || baseUrl.password) {
    throw new HttpToolError("HTTP_INVALID_URL", "Tool URL must not contain embedded credentials", {
      retryable: false,
      definitive: true,
    });
  }
  if (baseUrl.hash) {
    throw new HttpToolError("HTTP_INVALID_URL", "Tool URL must not contain a fragment", {
      retryable: false,
      definitive: true,
    });
  }

  let parts: { originPart: string | null; pathPart: string; queryPart: string };
  try {
    extractPathPlaceholders(spec.pathTemplate);
    parts = splitUrlTemplate(spec.pathTemplate);
  } catch (error) {
    throw new HttpToolError(
      "HTTP_INVALID_URL",
      error instanceof Error ? error.message : "Invalid path template",
      { retryable: false, definitive: true },
    );
  }

  if (parts.originPart !== null) {
    let templateOrigin: string;
    try {
      templateOrigin = new URL(parts.originPart).origin;
    } catch {
      throw new HttpToolError("HTTP_INVALID_URL", "Invalid origin in path template", {
        retryable: false,
        definitive: true,
      });
    }
    if (templateOrigin !== baseUrl.origin) {
      throw new HttpToolError(
        "HTTP_ORIGIN_MISMATCH",
        "Path template origin does not match base URL origin",
        { retryable: false, definitive: true },
      );
    }
  }

  const resolvedPathTemplate = parts.pathPart.replace(/\{([^{}]+)\}/g, (_match, name: string) => {
    const source: HttpActionValueSource =
      spec.pathParams && hasOwn(spec.pathParams, name)
        ? spec.pathParams[name]!
        : { source: "input", input: name };
    const value = resolveValueSource(source, validatedArgs, ctx);
    return encodePathParamValue(name, value);
  });

  const normalizedTemplatePath = parts.pathPart.startsWith("/")
    ? parts.pathPart
    : `/${parts.pathPart}`;
  const decodedBasePath = decodeBraces(baseUrl.pathname);

  let finalPath: string;
  if (parts.originPart !== null) {
    finalPath = resolvedPathTemplate.startsWith("/")
      ? resolvedPathTemplate
      : `/${resolvedPathTemplate}`;
  } else if (decodedBasePath.endsWith(normalizedTemplatePath)) {
    const prefix = decodedBasePath.slice(0, decodedBasePath.length - normalizedTemplatePath.length);
    const suffix = resolvedPathTemplate.startsWith("/")
      ? resolvedPathTemplate
      : `/${resolvedPathTemplate}`;
    finalPath = `${prefix}${suffix}`;
  } else {
    const trimmedBase = baseUrl.pathname === "/" ? "" : baseUrl.pathname.replace(/\/+$/, "");
    const suffix = resolvedPathTemplate.startsWith("/")
      ? resolvedPathTemplate
      : `/${resolvedPathTemplate}`;
    finalPath = `${trimmedBase}${suffix}`;
  }

  if (finalPath.startsWith("//")) {
    throw new HttpToolError("HTTP_INVALID_URL", "Resolved request path must not start with //", {
      retryable: false,
      definitive: true,
    });
  }

  const url = new URL(baseUrl.origin);
  url.pathname = finalPath;
  for (const [k, v] of baseUrl.searchParams.entries()) {
    url.searchParams.append(k, v);
  }
  if (parts.queryPart) {
    const staticParams = new URLSearchParams(parts.queryPart);
    for (const [k, v] of staticParams.entries()) {
      url.searchParams.append(k, v);
    }
  }
  if (url.origin !== baseUrl.origin) {
    throw new HttpToolError(
      "HTTP_ORIGIN_MISMATCH",
      "Resolved request URL origin does not match base URL origin",
      { retryable: false, definitive: true },
    );
  }

  for (const [key, src] of Object.entries(spec.queryParams ?? {})) {
    const value = resolveValueSource(src, validatedArgs, ctx);
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item === undefined || item === null) continue;
        url.searchParams.append(
          key,
          typeof item === "object" ? JSON.stringify(item) : String(item),
        );
      }
    } else if (typeof value === "object") {
      url.searchParams.set(key, JSON.stringify(value));
    } else {
      url.searchParams.set(key, String(value));
    }
  }

  const headers: Record<string, string> = {};
  for (const [rawName, src] of Object.entries(spec.headers ?? {})) {
    try {
      validateHeaderName(rawName, { allowAuthorization: false, fieldPath: `headers.${rawName}` });
    } catch (error) {
      if (error instanceof HttpConnectionError) {
        throw new HttpToolError(
          error.code === "PROTECTED_HEADER" ? "HTTP_PROTECTED_HEADER" : "HTTP_INVALID_HEADER",
          error.message,
          { retryable: false, definitive: true },
        );
      }
      throw new HttpToolError("HTTP_INVALID_HEADER", `Invalid header name "${rawName}"`, {
        retryable: false,
        definitive: true,
      });
    }
    const value = resolveValueSource(src, validatedArgs, ctx);
    if (value === undefined || value === null) continue;
    const strValue = typeof value === "object" ? JSON.stringify(value) : String(value);
    if (hasControlChar(strValue)) {
      throw new HttpToolError(
        "HTTP_INVALID_HEADER",
        "HTTP action header contains invalid characters",
        { retryable: false, definitive: true },
      );
    }
    headers[rawName.toLowerCase()] = strValue;
  }

  let body: string | undefined;
  let contentType: string | undefined;
  if (spec.method !== "GET" && spec.body && spec.body.mode !== "none") {
    if (spec.body.mode === "json") {
      const rootObj: Record<string, unknown> = spec.body.template
        ? (resolveJsonTemplate(spec.body.template, validatedArgs, ctx) as Record<string, unknown>)
        : {};
      const bodyObj = isPlainObject(rootObj) ? rootObj : {};
      for (const [dotPath, src] of Object.entries(spec.body.fields ?? {})) {
        const value = resolveValueSource(src, validatedArgs, ctx);
        if (value === undefined) continue;
        setDotPath(bodyObj, dotPath, value);
      }
      body = JSON.stringify(bodyObj);
      contentType = "application/json";
      if (!hasOwn(headers, "content-type")) {
        headers["content-type"] = contentType;
      }
    } else if (spec.body.mode === "form") {
      const form = new URLSearchParams();
      for (const [key, src] of Object.entries(spec.body.fields)) {
        const value = resolveValueSource(src, validatedArgs, ctx);
        if (value === undefined || value === null) continue;
        if (Array.isArray(value)) {
          for (const item of value) {
            if (item === undefined || item === null) continue;
            form.append(key, typeof item === "object" ? JSON.stringify(item) : String(item));
          }
        } else if (typeof value === "object") {
          form.set(key, JSON.stringify(value));
        } else {
          form.set(key, String(value));
        }
      }
      body = form.toString();
      contentType = "application/x-www-form-urlencoded";
      headers["content-type"] = contentType;
    }
  }

  return {
    method: spec.method,
    url,
    headers,
    ...(body !== undefined ? { body } : {}),
    ...(contentType !== undefined ? { contentType } : {}),
  };
}

function projectSingleObject(
  source: unknown,
  fields: Record<string, string>,
): JsonObject {
  const out: JsonObject = {};
  for (const [targetKey, sourcePath] of Object.entries(fields)) {
    if (UNSAFE_KEYS.has(targetKey)) continue;
    const value = extractValueByPath(source, sourcePath);
    if (value !== undefined) {
      setOwnProperty(out, targetKey, cloneJsonValue(value as JsonValue));
    }
  }
  return out;
}

export function projectHttpResponse(
  payload: JsonValue,
  responseSpec?: HttpActionResponseSpec,
): JsonValue {
  if (!responseSpec) return payload;
  const base = responseSpec.rootPath ? extractValueByPath(payload, responseSpec.rootPath) : payload;
  if (responseSpec.fields && Object.keys(responseSpec.fields).length > 0) {
    if (Array.isArray(base)) {
      const anyStartsWithWildcard = Object.values(responseSpec.fields).some((p) =>
        p.trimStart().startsWith("[]"),
      );
      if (anyStartsWithWildcard) {
        return projectSingleObject(base, responseSpec.fields);
      }
      return base.map((item) => projectSingleObject(item, responseSpec.fields!));
    }
    return projectSingleObject(base, responseSpec.fields);
  }
  return (base === undefined ? null : base) as JsonValue;
}

function matchesSimpleSchemaType(type: string, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return true;
  }
}

export function validateSimpleJsonSchema(
  schema: JsonSchema,
  value: unknown,
  path = "$",
): string[] {
  if (!schema || typeof schema !== "object") return [];
  const errors: string[] = [];
  if (typeof schema.type === "string" && !matchesSimpleSchemaType(schema.type, value)) {
    errors.push(`${path}: expected ${schema.type}`);
    return errors;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => deepJsonEqual(value, entry))) {
    errors.push(`${path}: value is not in enum`);
  }
  if (isPlainObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!hasOwn(value, reqKey) || value[reqKey] === undefined) {
          errors.push(`${path}.${reqKey}: required property is missing`);
        }
      }
    }
    if (isPlainObject(schema.properties)) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (hasOwn(value, key) && value[key] !== undefined) {
          errors.push(...validateSimpleJsonSchema(propSchema, value[key], `${path}.${key}`));
        }
      }
      if (schema.additionalProperties === false) {
        for (const key of Object.keys(value)) {
          if (!hasOwn(schema.properties, key)) {
            errors.push(`${path}.${key}: additional property is not allowed`);
          }
        }
      }
    }
  } else if (Array.isArray(value) && isPlainObject(schema.items)) {
    for (let i = 0; i < value.length; i += 1) {
      errors.push(...validateSimpleJsonSchema(schema.items, value[i], `${path}[${i}]`));
    }
  }
  return errors;
}

function collectSecrets(
  auth?: HttpToolAuthResolved,
  authToken?: string,
  signingSecret?: string,
): string[] {
  const secrets: string[] = [];
  if (authToken) secrets.push(authToken);
  if (signingSecret) secrets.push(signingSecret);
  if (auth) {
    if (auth.type === "bearer") secrets.push(auth.token);
    else if (auth.type === "api_key") secrets.push(auth.value);
    else if (auth.type === "basic") secrets.push(auth.password);
    else if (auth.type === "custom_headers") {
      secrets.push(...Object.values(auth.headers));
    }
  }
  return secrets.filter((s) => s.length > 0);
}

function scrubText(text: string, secrets: readonly string[]): string {
  let out = redactSecrets(text);
  for (const secret of secrets) {
    out = out.split(secret).join("[REDACTED]");
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }
  return out;
}

function scrubJsonValue(value: JsonValue, secrets: readonly string[]): JsonValue {
  if (typeof value === "string") return scrubText(value, secrets);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => scrubJsonValue(item, secrets));
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(value)) {
    if (UNSAFE_KEYS.has(k)) continue;
    setOwnProperty(out, k, scrubJsonValue(v, secrets));
  }
  return out;
}

function sideEffectWarningForRisk(risk: ToolRisk): string | null {
  if (risk === "read") return null;
  if (risk === "destructive") {
    return "This action is destructive and may permanently modify or delete remote data.";
  }
  if (risk === "admin") {
    return "This action performs administrative changes on the remote system.";
  }
  if (risk === "financial") {
    return "This action may execute financial transactions on the remote system.";
  }
  return "This action modifies remote state or has external side effects.";
}

function maskUrlForPreview(
  url: URL,
  sensitiveQueryKeys: Set<string>,
  secrets: readonly string[],
): string {
  const parts: string[] = [];
  for (const [k, v] of url.searchParams.entries()) {
    const encodedKey = encodeURIComponent(k);
    if (sensitiveQueryKeys.has(k.toLowerCase()) || SENSITIVE_QUERY_NAME_RE.test(k)) {
      parts.push(`${encodedKey}=[REDACTED]`);
    } else {
      parts.push(`${encodedKey}=${encodeURIComponent(scrubText(v, secrets))}`);
    }
  }
  const base = `${url.origin}${url.pathname}`;
  return parts.length > 0 ? `${base}?${parts.join("&")}` : base;
}

export function previewHttpActionRequest(
  draft: HttpActionDraft,
  sampleArgs: Record<string, unknown> = {},
  options: HttpActionPreviewOptions = {},
): HttpActionMaskedPreview {
  const compiledResult = compileHttpActionDraft(draft, options);
  if (!compiledResult.valid || !compiledResult.compiled) {
    const first = compiledResult.errors[0];
    throw new HttpToolError(
      first?.code ?? "HTTP_INVALID_ACTION",
      first?.message ?? "HTTP action draft is invalid",
      { retryable: false, definitive: true },
    );
  }
  const { compiled } = compiledResult;
  const baseUrl =
    options.baseUrl ??
    options.connectionBaseUrl ??
    draft.url ??
    "https://example.invalid";
  const validatedArgs = validateHttpActionInputs(compiled.httpAction.inputs, sampleArgs);
  const mapped = buildMappedHttpRequest(
    compiled.httpAction,
    baseUrl,
    validatedArgs,
    options.ctx ?? {},
  );

  const sensitiveHeaderKeys = new Set<string>();
  const sensitiveQueryKeys = new Set<string>();
  if (options.httpAuth && options.httpAuth.type !== "none") {
    applyHttpAuthToHeadersAndUrl(mapped.url, mapped.headers, options.httpAuth);
    if (options.httpAuth.type === "bearer") {
      sensitiveHeaderKeys.add((options.httpAuth.headerName ?? "authorization").toLowerCase());
    } else if (options.httpAuth.type === "api_key") {
      if (options.httpAuth.location === "header") {
        sensitiveHeaderKeys.add(options.httpAuth.name.toLowerCase());
      } else {
        sensitiveQueryKeys.add(options.httpAuth.name.toLowerCase());
      }
    } else if (options.httpAuth.type === "basic") {
      sensitiveHeaderKeys.add("authorization");
    } else if (options.httpAuth.type === "custom_headers") {
      for (const name of Object.keys(options.httpAuth.headers)) {
        sensitiveHeaderKeys.add(name.toLowerCase());
      }
    }
  } else if (options.authToken) {
    mapped.headers.authorization = `Bearer ${options.authToken}`;
    sensitiveHeaderKeys.add("authorization");
  }

  if (options.signingSecret) {
    applySignedRuntimeHeaders(
      mapped.url,
      mapped.headers,
      {
        signingSecret: options.signingSecret,
        ...(draft.idempotencyHeader !== undefined
          ? { idempotencyHeader: draft.idempotencyHeader }
          : {}),
      },
      mapped.method,
      mapped.body ?? "",
      {
        runId: options.ctx?.runId ?? "action-preview",
        callId: options.ctx?.callId ?? "action-preview-call",
        identity: {
          tenantId: options.ctx?.identity?.tenantId ?? "",
          principalId: options.ctx?.identity?.principalId ?? "",
        },
      },
    );
    sensitiveHeaderKeys.add("x-signature");
  }

  const secrets = collectSecrets(options.httpAuth, options.authToken, options.signingSecret);
  const maskedHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(mapped.headers)) {
    const lower = name.toLowerCase();
    if (sensitiveHeaderKeys.has(lower) || SENSITIVE_HEADER_NAME_RE.test(lower)) {
      maskedHeaders[lower] = "[REDACTED]";
    } else {
      maskedHeaders[lower] = scrubText(value, secrets);
    }
  }

  const maskedUrl = maskUrlForPreview(mapped.url, sensitiveQueryKeys, secrets);
  const maskedBody = mapped.body !== undefined ? scrubText(mapped.body, secrets) : null;

  return {
    method: mapped.method,
    url: maskedUrl,
    headers: maskedHeaders,
    body: maskedBody,
    risk: compiled.risk,
    sideEffectWarning: sideEffectWarningForRisk(compiled.risk),
  };
}

async function readPreviewBytes(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength <= remaining) {
        chunks.push(value);
        total += value.byteLength;
      } else {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore already released reader.
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

interface HttpConnectionRowForTest {
  id: string;
  base_url: string;
  auth_type: string;
  auth_config: Record<string, unknown> | null;
  auth_secret_ref_id: string | null;
  encrypted_secret: string | null;
  status: string;
}

export async function testHttpActionDraft(
  db: Database,
  config: ServerConfig,
  tenantId: string,
  input: TestHttpActionDraftInput,
): Promise<TestHttpActionDraftResult> {
  const started = Date.now();
  const elapsed = () => Math.max(0, Date.now() - started);
  let connection: HttpConnectionRowForTest | undefined;

  if (input.draft.connectionId) {
    connection = await db.one<HttpConnectionRowForTest>(
      `select id, base_url, auth_type, auth_config, auth_secret_ref_id, encrypted_secret, status
       from http_connections where id = $1 and tenant_id = $2`,
      [input.draft.connectionId, tenantId],
    );
    if (!connection) {
      return {
        ok: false,
        mode: input.executeLive ? "live" : "preview",
        maskedRequest: null,
        statusCode: null,
        durationMs: elapsed(),
        rawPreview: null,
        projectedOutput: null,
        outputValid: null,
        outputErrors: [],
        error: {
          code: "HTTP_CONNECTION_NOT_FOUND",
          message: "HTTP connection not found.",
        },
      };
    }
  }

  const compileOptions: CompileHttpActionOptions = {
    ...(input.enforcedRisk !== undefined ? { enforcedRisk: input.enforcedRisk } : {}),
    ...(input.enforcedApproval !== undefined ? { enforcedApproval: input.enforcedApproval } : {}),
    ...(connection ? { connectionBaseUrl: connection.base_url } : {}),
  };

  const compiledResult = compileHttpActionDraft(input.draft, compileOptions);
  if (!compiledResult.valid || !compiledResult.compiled) {
    return {
      ok: false,
      mode: "preview",
      errors: compiledResult.errors,
      maskedRequest: null,
      statusCode: null,
      durationMs: elapsed(),
      rawPreview: null,
      projectedOutput: null,
      outputValid: null,
      outputErrors: [],
    };
  }

  const { compiled } = compiledResult;
  const signingSecretRef =
    typeof compiled.config.signingSecretRef === "string"
      ? compiled.config.signingSecretRef
      : undefined;
  if (
    signingSecretRef &&
    !(await verifyHttpActionSigningSecretRef(db, tenantId, signingSecretRef))
  ) {
    return {
      ok: false,
      mode: "preview",
      errors: [
        {
          fieldPath: "signingSecretRef",
          code: "SECRET_REF_NOT_FOUND",
          message:
            "signingSecretRef does not resolve to a stored secret reference in this workspace.",
        },
      ],
      maskedRequest: null,
      statusCode: null,
      durationMs: elapsed(),
      rawPreview: null,
      projectedOutput: null,
      outputValid: null,
      outputErrors: [],
    };
  }
  const isWriteOrHigher = compiled.risk !== "read";
  const sampleArgs = input.sampleArgs ?? {};
  const ctx = {
    runId: input.runId ?? "action-test",
    turn: 0,
    callId: input.callId ?? "action-test-call",
    identity: {
      tenantId,
      principalId: input.principalId ?? "action-test-principal",
      grants: [],
    },
    signal: new AbortController().signal,
  };

  const resolveBaseUrl = (): string => {
    if (connection) {
      const approvedOrigin = new URL(connection.base_url).origin;
      const rawUrl = compiled.config.url ?? "";
      const absolute = /^https?:\/\//i.test(rawUrl);
      if (absolute) {
        if (new URL(rawUrl).origin !== approvedOrigin) {
          throw new HttpToolError(
            "HTTP_ORIGIN_MISMATCH",
            "Tool URL origin does not match approved connection origin",
            { retryable: false, definitive: true },
          );
        }
        return rawUrl;
      }
      if (!rawUrl) return connection.base_url;
      const base = connection.base_url.endsWith("/")
        ? connection.base_url
        : `${connection.base_url}/`;
      return new URL(rawUrl.replace(/^\/+/, ""), base).toString();
    }
    return compiled.config.url ?? "https://example.invalid";
  };

  let baseUrl: string;
  let maskedRequest: HttpActionMaskedPreview;
  try {
    baseUrl = resolveBaseUrl();
    maskedRequest = previewHttpActionRequest(input.draft, sampleArgs, {
      ...compileOptions,
      baseUrl,
      ctx,
    });
  } catch (error) {
    return {
      ok: false,
      mode: "preview",
      maskedRequest: null,
      statusCode: null,
      durationMs: elapsed(),
      rawPreview: null,
      projectedOutput: null,
      outputValid: null,
      outputErrors: [],
      error: {
        code: error instanceof HttpToolError ? error.code : "HTTP_INVALID_INPUT",
        message: redactSecrets(error instanceof Error ? error.message : String(error)),
      },
    };
  }

  if (input.executeLive === true && isWriteOrHigher && input.confirmWrite !== true) {
    return {
      ok: false,
      mode: "preview",
      confirmationRequired: true,
      maskedRequest,
      statusCode: null,
      durationMs: elapsed(),
      rawPreview: null,
      projectedOutput: null,
      outputValid: null,
      outputErrors: [],
    };
  }

  if (input.executeLive !== true) {
    return {
      ok: true,
      mode: "preview",
      confirmationRequired: false,
      maskedRequest,
      statusCode: null,
      durationMs: elapsed(),
      rawPreview: null,
      projectedOutput: null,
      outputValid: null,
      outputErrors: [],
    };
  }

  let httpAuth: HttpToolAuthResolved | undefined;
  let approvedOrigin = compiled.config.approvedOrigin;
  let allowedHosts = compiled.config.allowedHosts ? [...compiled.config.allowedHosts] : undefined;

  if (connection) {
    if (connection.status === "disabled") {
      return {
        ok: false,
        mode: "live",
        confirmationRequired: false,
        maskedRequest,
        statusCode: null,
        durationMs: elapsed(),
        rawPreview: null,
        projectedOutput: null,
        outputValid: null,
        outputErrors: [],
        error: {
          code: "HTTP_CONNECTION_DISABLED",
          message: "HTTP connection is disabled.",
        },
      };
    }
    if (await isHttpConnectionRevoked(db, tenantId, connection.id)) {
      return {
        ok: false,
        mode: "live",
        confirmationRequired: false,
        maskedRequest,
        statusCode: null,
        durationMs: elapsed(),
        rawPreview: null,
        projectedOutput: null,
        outputValid: null,
        outputErrors: [],
        error: {
          code: "HTTP_CONNECTION_REVOKED",
          message: "HTTP connection has been revoked.",
        },
      };
    }
    try {
      httpAuth = await resolveHttpConnectionRuntimeAuth(db, config, tenantId, connection);
    } catch (error) {
      return {
        ok: false,
        mode: "live",
        confirmationRequired: false,
        maskedRequest,
        statusCode: null,
        durationMs: elapsed(),
        rawPreview: null,
        projectedOutput: null,
        outputValid: null,
        outputErrors: [],
        error: {
          code: error instanceof HttpConnectionError ? error.code : "CREDENTIAL_UNAVAILABLE",
          message: redactSecrets(
            error instanceof HttpConnectionError
              ? error.message
              : "HTTP connection credential could not be resolved.",
          ),
        },
      };
    }
    const connUrl = new URL(connection.base_url);
    approvedOrigin = connUrl.origin;
    allowedHosts = [...new Set([...(allowedHosts ?? []), connUrl.hostname])];
  }

  let signingSecret: string | undefined;
  if (signingSecretRef) {
    try {
      const resolved = await resolveStoredSecret(db, tenantId, signingSecretRef);
      if (!resolved) throw new Error("empty signing secret");
      signingSecret = resolved;
    } catch {
      return {
        ok: false,
        mode: "live",
        confirmationRequired: false,
        maskedRequest,
        statusCode: null,
        durationMs: elapsed(),
        rawPreview: null,
        projectedOutput: null,
        outputValid: null,
        outputErrors: [],
        error: {
          code: "CREDENTIAL_UNAVAILABLE",
          message: "HTTP signing credential could not be resolved.",
        },
      };
    }
  }

  const secrets = collectSecrets(httpAuth, undefined, signingSecret);
  if (httpAuth || signingSecret) {
    maskedRequest = previewHttpActionRequest(input.draft, sampleArgs, {
      ...compileOptions,
      baseUrl,
      ...(httpAuth ? { httpAuth } : {}),
      ...(signingSecret ? { signingSecret } : {}),
      ctx,
    });
  }

  const toolForExecution: ToolConfig = {
    ...compiled.config,
    url: baseUrl,
    ...(httpAuth ? { httpAuth } : {}),
    ...(signingSecret ? { signingSecret } : {}),
    ...(approvedOrigin !== undefined ? { approvedOrigin } : {}),
    ...(allowedHosts !== undefined ? { allowedHosts } : {}),
  };

  let capturedStatus: number | null = null;
  let capturedRawPreview: string | null = null;
  const previewMaxBytes = Math.min(
    compiled.httpAction.response?.previewMaxBytes ?? DEFAULT_PREVIEW_MAX_BYTES,
    HTTP_TOOL_LIMITS.maxResponseBytes,
  );
  const innerFetch = input.fetchImpl ?? fetch;
  const captureFetch: typeof fetch = async (reqInput, init) => {
    const response = await innerFetch(reqInput, init);
    capturedStatus = response.status;
    if (response.status >= 200 && response.status < 300) {
      try {
        const clone = response.clone();
        capturedRawPreview = scrubText(await readPreviewBytes(clone, previewMaxBytes), secrets);
      } catch {
        capturedRawPreview = null;
      }
    }
    return response;
  };

  try {
    const validatedArgs = validateHttpActionInputs(compiled.httpAction.inputs, sampleArgs);
    const mappedCheck = buildMappedHttpRequest(compiled.httpAction, baseUrl, validatedArgs, ctx);
    await validateHttpDestination(mappedCheck.url.toString(), {
      ...(approvedOrigin !== undefined ? { approvedOrigin } : {}),
      ...(allowedHosts !== undefined ? { allowedHosts } : {}),
      ...(compiled.config.allowPrivateUrls !== undefined
        ? { allowPrivateUrls: compiled.config.allowPrivateUrls }
        : {}),
    });

    const rawResult = await executeHttpTool(toolForExecution, sampleArgs, ctx, captureFetch);
    const projectedOutput = scrubJsonValue(rawResult, secrets);
    const outputErrors = compiled.outputSchema
      ? validateSimpleJsonSchema(compiled.outputSchema, projectedOutput)
      : [];
    const outputValid = compiled.outputSchema ? outputErrors.length === 0 : true;

    return {
      ok: true,
      mode: "live",
      confirmationRequired: false,
      maskedRequest,
      statusCode: capturedStatus,
      durationMs: elapsed(),
      rawPreview: capturedRawPreview,
      projectedOutput,
      outputValid,
      outputErrors,
    };
  } catch (error) {
    return {
      ok: false,
      mode: "live",
      confirmationRequired: false,
      maskedRequest,
      statusCode:
        error instanceof HttpToolError && error.statusCode !== undefined
          ? error.statusCode
          : capturedStatus,
      durationMs: elapsed(),
      rawPreview: capturedRawPreview,
      projectedOutput: null,
      outputValid: null,
      outputErrors: [],
      error: {
        code: error instanceof HttpToolError ? error.code : "HTTP_TEST_FAILED",
        message: scrubText(error instanceof Error ? error.message : String(error), secrets),
      },
    };
  }
}
