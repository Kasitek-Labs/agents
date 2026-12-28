import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import type { JsonObject, JsonPrimitive, JsonSchema, JsonValue, ToolRisk } from "@kasitek/runtime";
import {
  HttpToolError,
  PROTECTED_HTTP_HEADERS,
  readBoundedBodyBytes,
  validateHttpDestination,
} from "./http-tools.js";
import { redactSecrets } from "./security.js";

export type HttpActionMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type HttpActionFieldType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "array"
  | "object";

export interface HttpActionInputField {
  name: string;
  type: HttpActionFieldType;
  description?: string;
  required?: boolean;
  default?: JsonValue;
  enum?: JsonValue[];
  properties?: HttpActionInputField[];
  items?: Omit<HttpActionInputField, "name" | "required">;
}

export type HttpActionValueSource =
  | { source: "input"; input: string }
  | { source: "fixed"; value: JsonValue }
  | { source: "context"; field: "tenantId" | "runId" | "callId" | "principalId" };

export type HttpActionBodySpec =
  | { mode: "none" }
  | {
      mode: "json";
      template?: JsonObject;
      fields?: Record<string, HttpActionValueSource>;
    }
  | {
      mode: "form";
      fields: Record<string, HttpActionValueSource>;
    };

export interface HttpActionResponseSpec {
  rootPath?: string;
  fields?: Record<string, string>;
  outputSchema?: JsonSchema;
  previewMaxBytes?: number;
}

export interface HttpActionPaginationSpec {
  mode: "cursor";
  cursorParam: string;
  cursorLocation?: "query" | "header";
  nextCursorPath: string;
  itemsPath?: string;
  maxPages?: number;
  maxTotalBytes?: number;
}

export interface HttpActionSourceMeta {
  kind: "manual" | "openapi" | "curl";
  operationId?: string;
  specDigest?: string;
  importedAt?: string;
}

export interface HttpActionSpec {
  method: HttpActionMethod;
  pathTemplate: string;
  inputs: HttpActionInputField[];
  pathParams?: Record<string, HttpActionValueSource>;
  queryParams?: Record<string, HttpActionValueSource>;
  headers?: Record<string, HttpActionValueSource>;
  body?: HttpActionBodySpec;
  response?: HttpActionResponseSpec;
  pagination?: HttpActionPaginationSpec;
  source?: HttpActionSourceMeta;
}

export const MAX_SPEC_BYTES = 2 * 1024 * 1024;
export const MAX_REF_DEPTH = 16;
export const MAX_REF_RESOLUTIONS = 500;
export const MAX_OPERATIONS = 500;
export const SPEC_FETCH_TIMEOUT_MS = 10_000;
const MAX_SPEC_REDIRECTS = 5;
const MAX_ACTION_NAME_LENGTH = 64;
const MAX_WARNINGS = 200;

const HTTP_METHODS: readonly HttpActionMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const REDIRECT_STATUSES = new Set<number>([301, 302, 303, 307, 308]);
const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

export interface OpenApiImportErrorOptions {
  statusCode?: number;
  fieldPath?: string;
}

export class OpenApiImportError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly fieldPath?: string;

  constructor(code: string, message: string, options: OpenApiImportErrorOptions = {}) {
    super(redactSecrets(message));
    this.name = "OpenApiImportError";
    this.code = code;
    this.statusCode = options.statusCode ?? 400;
    if (options.fieldPath !== undefined) {
      this.fieldPath = options.fieldPath;
    }
  }
}

export interface ExistingHttpToolSummary {
  id: string;
  name: string;
  config: Record<string, unknown>;
}

export interface OpenApiImportPreviewInput {
  specText?: string;
  specUrl?: string;
  search?: string;
  method?: string;
  tag?: string;
  existingTools?: ExistingHttpToolSummary[];
  allowPrivateUrls?: boolean;
  fetchImpl?: typeof fetch;
}

export interface OpenApiServerInfo {
  url: string;
  rawUrl: string;
  description?: string;
  variables?: Record<
    string,
    {
      default: string;
      enum?: string[];
      description?: string;
    }
  >;
}

export interface OpenApiSupportedSecurityScheme {
  name: string;
  type: "http" | "apiKey";
  scheme?: "bearer" | "basic";
  location?: "header" | "query";
  paramName?: string;
  bearerFormat?: string;
  description?: string;
}

export interface OpenApiUnsupportedSecurityScheme {
  name: string;
  type: string;
  reason: string;
  description?: string;
}

export interface OpenApiUnresolvedMapping {
  location: "path" | "query" | "header" | "cookie" | "body" | "parameter" | "response";
  name: string;
  required: boolean;
  reason: string;
  message: string;
}

export interface OpenApiImportWarning {
  code: string;
  message: string;
  fieldPath?: string;
  operationId?: string;
}

export interface OpenApiNameCollision {
  name: string;
  reason: "within_spec" | "existing_tool";
  operationIds?: string[];
  count?: number;
  existingToolId?: string;
  existingToolName?: string;
}

export interface OpenApiImportedOperation {
  name: string;
  baseName: string;
  operationId?: string;
  method: HttpActionMethod;
  path: string;
  url: string;
  summary?: string;
  description: string;
  tags: string[];
  primaryTag: string;
  deprecated: boolean;
  risk: ToolRisk;
  requiresApproval: boolean;
  selectedByDefault: boolean;
  unresolvedMappings: OpenApiUnresolvedMapping[];
  warnings: OpenApiImportWarning[];
  draft: HttpActionSpec;
}

export interface OpenApiTagGroup {
  tag: string;
  operations: OpenApiImportedOperation[];
}

export interface OpenApiImportDiffEntry {
  toolId?: string;
  name: string;
  operationId?: string;
  changes?: string[];
}

export interface OpenApiImportDiff {
  additions: OpenApiImportDiffEntry[];
  edits: OpenApiImportDiffEntry[];
  removals: OpenApiImportDiffEntry[];
  unchanged: OpenApiImportDiffEntry[];
}

export interface OpenApiImportPreviewResult {
  openapiVersion: string;
  title?: string;
  specVersion?: string;
  specDigest: string;
  servers: OpenApiServerInfo[];
  supportedSecuritySchemes: OpenApiSupportedSecurityScheme[];
  unsupportedSecuritySchemes: OpenApiUnsupportedSecurityScheme[];
  totalOperations: number;
  operations: OpenApiImportedOperation[];
  groupsByTag: OpenApiTagGroup[];
  nameCollisions: OpenApiNameCollision[];
  warnings: OpenApiImportWarning[];
  diff?: OpenApiImportDiff;
}

interface RefResolverState {
  root: Record<string, unknown>;
  resolutions: number;
  warnings: OpenApiImportWarning[];
  warningKeys: Set<string>;
}

interface ResolvedRefResult {
  value?: Record<string, unknown>;
  unresolved?: {
    ref: string;
    reason: "EXTERNAL_REF_BLOCKED" | "UNRESOLVED_REF";
    message: string;
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function pushWarning(
  list: OpenApiImportWarning[],
  seenKeys: Set<string> | undefined,
  warning: OpenApiImportWarning,
): void {
  if (list.length >= MAX_WARNINGS) return;
  const redactedMessage = redactSecrets(warning.message);
  const key = `${warning.code}|${warning.fieldPath ?? ""}|${warning.operationId ?? ""}|${redactedMessage}`;
  if (seenKeys) {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
  }
  list.push({
    code: warning.code,
    message: redactedMessage,
    ...(warning.fieldPath !== undefined ? { fieldPath: warning.fieldPath } : {}),
    ...(warning.operationId !== undefined ? { operationId: warning.operationId } : {}),
  });
}

function sanitizeOptionalText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return redactSecrets(trimmed);
}

function sanitizeJsonPrimitive(value: unknown): JsonPrimitive | undefined {
  if (typeof value === "string") return redactSecrets(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean" || value === null) return value;
  return undefined;
}

function isJsonMediaType(mediaType: string): boolean {
  const essence = mediaType.split(";")[0]!.trim().toLowerCase();
  return essence === "application/json" || essence.endsWith("+json");
}

function isFormMediaType(mediaType: string): boolean {
  const essence = mediaType.split(";")[0]!.trim().toLowerCase();
  return essence === "application/x-www-form-urlencoded";
}

function unescapeJsonPointerSegment(rawSegment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    decoded = rawSegment;
  }
  // RFC 6901: unescape ~1 before ~0.
  return decoded.replace(/~1/g, "/").replace(/~0/g, "~");
}

function lookupLocalRef(
  root: Record<string, unknown>,
  ref: string,
): Record<string, unknown> | undefined {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  const segments = ref.slice(2).split("/").map(unescapeJsonPointerSegment);
  let current: unknown = root;
  for (const segment of segments) {
    if (FORBIDDEN_KEYS.has(segment)) return undefined;
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return undefined;
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
    } else if (isPlainObject(current)) {
      if (!hasOwn(current, segment)) return undefined;
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return isPlainObject(current) ? current : undefined;
}

function resolveRefObject(
  candidate: unknown,
  state: RefResolverState,
  activeRefs: Set<string>,
  depth: number,
  fieldPath: string,
  operationId?: string,
): ResolvedRefResult {
  if (!isPlainObject(candidate)) return {};
  if (typeof candidate.$ref !== "string") {
    return { value: candidate };
  }
  if (depth > MAX_REF_DEPTH) {
    throw new OpenApiImportError(
      "REF_DEPTH_EXCEEDED",
      `OpenAPI $ref resolution exceeded maximum depth of ${MAX_REF_DEPTH}`,
      { statusCode: 400, fieldPath },
    );
  }

  const ref = candidate.$ref.trim();
  if (ref !== "#" && !ref.startsWith("#/")) {
    const safeRef = redactSecrets(ref);
    const message = `External $ref blocked: ${safeRef}`;
    pushWarning(state.warnings, state.warningKeys, {
      code: "EXTERNAL_REF_BLOCKED",
      message,
      fieldPath,
      ...(operationId !== undefined ? { operationId } : {}),
    });
    return {
      unresolved: {
        ref: safeRef,
        reason: "EXTERNAL_REF_BLOCKED",
        message,
      },
    };
  }

  if (activeRefs.has(ref)) {
    throw new OpenApiImportError(
      "CIRCULAR_REF",
      `Circular local $ref detected: ${redactSecrets(ref)}`,
      { statusCode: 400, fieldPath },
    );
  }

  state.resolutions += 1;
  if (state.resolutions > MAX_REF_RESOLUTIONS) {
    throw new OpenApiImportError(
      "REF_RESOLUTION_LIMIT_EXCEEDED",
      `OpenAPI $ref resolution exceeded maximum count of ${MAX_REF_RESOLUTIONS}`,
      { statusCode: 400, fieldPath },
    );
  }

  const target = lookupLocalRef(state.root, ref);
  if (!target) {
    const safeRef = redactSecrets(ref);
    const message = `Local $ref target not found: ${safeRef}`;
    pushWarning(state.warnings, state.warningKeys, {
      code: "UNRESOLVED_REF",
      message,
      fieldPath,
      ...(operationId !== undefined ? { operationId } : {}),
    });
    return {
      unresolved: {
        ref: safeRef,
        reason: "UNRESOLVED_REF",
        message,
      },
    };
  }

  activeRefs.add(ref);
  try {
    const nested = resolveRefObject(target, state, activeRefs, depth + 1, fieldPath, operationId);
    if (!nested.value) return nested;
    // Preserve OpenAPI 3.1 sibling description/summary when present.
    const siblingDescription =
      typeof candidate.description === "string" ? candidate.description : undefined;
    if (siblingDescription !== undefined && siblingDescription !== nested.value.description) {
      return { value: { ...nested.value, description: siblingDescription } };
    }
    return nested;
  } finally {
    activeRefs.delete(ref);
  }
}

function mapHttpToolError(error: HttpToolError, fieldPath: string): OpenApiImportError {
  if (error.code === "HTTP_RESPONSE_TOO_LARGE") {
    return new OpenApiImportError("SPEC_TOO_LARGE", error.message, {
      statusCode: 413,
      fieldPath,
    });
  }
  const statusCode = error.code === "HTTP_DNS_RESOLUTION_FAILED" ? 502 : 400;
  return new OpenApiImportError(error.code, error.message, {
    statusCode,
    fieldPath,
  });
}

function assertSpecUrlProtocol(url: URL, allowPrivateUrls: boolean): void {
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new OpenApiImportError(
      "HTTP_INVALID_URL",
      "OpenAPI spec URL must use https or http",
      { statusCode: 400, fieldPath: "specUrl" },
    );
  }
  if (url.protocol !== "https:" && !allowPrivateUrls) {
    throw new OpenApiImportError(
      "INSECURE_SPEC_URL",
      "OpenAPI spec URL must use https unless private URLs are explicitly allowed",
      { statusCode: 400, fieldPath: "specUrl" },
    );
  }
}

async function fetchOpenApiSpecText(
  specUrl: string,
  allowPrivateUrls: boolean,
  fetchImpl: typeof fetch,
): Promise<{ rawText: string; finalOrigin: string }> {
  let currentUrl: URL;
  try {
    currentUrl = new URL(specUrl.trim());
  } catch {
    throw new OpenApiImportError("HTTP_INVALID_URL", "Invalid OpenAPI spec URL", {
      statusCode: 400,
      fieldPath: "specUrl",
    });
  }
  assertSpecUrlProtocol(currentUrl, allowPrivateUrls);

  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("OpenAPI spec fetch timed out"));
  }, SPEC_FETCH_TIMEOUT_MS);

  try {
    let redirectCount = 0;
    while (true) {
      assertSpecUrlProtocol(currentUrl, allowPrivateUrls);
      try {
        currentUrl = await validateHttpDestination(currentUrl.toString(), { allowPrivateUrls });
      } catch (error) {
        if (error instanceof HttpToolError) {
          throw mapHttpToolError(error, "specUrl");
        }
        throw error;
      }

      const response = await fetchImpl(currentUrl, {
        method: "GET",
        headers: {
          accept: "application/json, application/yaml, text/yaml, application/x-yaml, text/plain;q=0.5",
        },
        redirect: "manual",
        signal: controller.signal,
      });

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!location) {
          throw new OpenApiImportError(
            "SPEC_INVALID_REDIRECT",
            `OpenAPI spec redirect (${response.status}) missing Location header`,
            { statusCode: 502, fieldPath: "specUrl" },
          );
        }
        if (redirectCount >= MAX_SPEC_REDIRECTS) {
          throw new OpenApiImportError(
            "SPEC_TOO_MANY_REDIRECTS",
            `OpenAPI spec fetch exceeded maximum redirects (${MAX_SPEC_REDIRECTS})`,
            { statusCode: 400, fieldPath: "specUrl" },
          );
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new OpenApiImportError(
            "SPEC_INVALID_REDIRECT",
            "OpenAPI spec redirect returned an invalid Location URL",
            { statusCode: 502, fieldPath: "specUrl" },
          );
        }
        currentUrl = nextUrl;
        redirectCount += 1;
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new OpenApiImportError(
          "SPEC_FETCH_FAILED",
          `Failed to fetch OpenAPI specification (HTTP ${response.status})`,
          { statusCode: 502, fieldPath: "specUrl" },
        );
      }

      const contentLengthHeader = response.headers.get("content-length");
      if (contentLengthHeader) {
        const parsedLength = Number(contentLengthHeader);
        if (Number.isFinite(parsedLength) && parsedLength > MAX_SPEC_BYTES) {
          await response.body?.cancel().catch(() => undefined);
          throw new OpenApiImportError(
            "SPEC_TOO_LARGE",
            `OpenAPI specification exceeded maximum allowed size of ${MAX_SPEC_BYTES} bytes`,
            { statusCode: 413, fieldPath: "specUrl" },
          );
        }
      }

      let bytes: Uint8Array;
      try {
        bytes = await readBoundedBodyBytes(response, MAX_SPEC_BYTES);
      } catch (error) {
        if (error instanceof HttpToolError) {
          throw mapHttpToolError(error, "specUrl");
        }
        throw error;
      }
      const rawText = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      return { rawText, finalOrigin: currentUrl.origin };
    }
  } catch (error) {
    if (error instanceof OpenApiImportError) throw error;
    if (timedOut || controller.signal.aborted) {
      throw new OpenApiImportError(
        "SPEC_FETCH_TIMEOUT",
        `Timed out fetching OpenAPI specification after ${SPEC_FETCH_TIMEOUT_MS}ms`,
        { statusCode: 504, fieldPath: "specUrl" },
      );
    }
    throw new OpenApiImportError(
      "SPEC_FETCH_FAILED",
      `Failed to fetch OpenAPI specification: ${error instanceof Error ? error.message : String(error)}`,
      { statusCode: 502, fieldPath: "specUrl" },
    );
  } finally {
    clearTimeout(timeout);
  }
}

function parseSpecDocument(rawText: string): Record<string, unknown> {
  if (!rawText.trim()) {
    throw new OpenApiImportError(
      "INVALID_OPENAPI_SPEC",
      "OpenAPI specification content is empty",
      { statusCode: 400 },
    );
  }
  let parsed: unknown;
  const trimmedStart = rawText.trimStart();
  if (trimmedStart.startsWith("{") || trimmedStart.startsWith("[")) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      try {
        parsed = parseYaml(rawText, { maxAliasCount: 100 });
      } catch {
        throw new OpenApiImportError(
          "INVALID_OPENAPI_SPEC",
          "Could not parse OpenAPI specification as JSON or YAML",
          { statusCode: 400 },
        );
      }
    }
  } else {
    try {
      parsed = parseYaml(rawText, { maxAliasCount: 100 });
    } catch {
      throw new OpenApiImportError(
        "INVALID_OPENAPI_SPEC",
        "Could not parse OpenAPI specification as JSON or YAML",
        { statusCode: 400 },
      );
    }
  }
  if (!isPlainObject(parsed)) {
    throw new OpenApiImportError(
      "INVALID_OPENAPI_SPEC",
      "OpenAPI specification root must be a JSON or YAML object",
      { statusCode: 400 },
    );
  }
  return parsed;
}

function extractServers(
  rawServers: unknown,
  warnings: OpenApiImportWarning[],
  warningKeys: Set<string>,
  fieldPath: string,
  originFallback?: string,
  operationId?: string,
): OpenApiServerInfo[] {
  if (!Array.isArray(rawServers)) return [];
  const servers: OpenApiServerInfo[] = [];
  for (let i = 0; i < rawServers.length; i += 1) {
    const entry = rawServers[i];
    if (!isPlainObject(entry) || typeof entry.url !== "string") continue;
    const rawUrl = entry.url.trim();
    if (!rawUrl) continue;

    let resolvedUrl = rawUrl;
    let variablesOut: OpenApiServerInfo["variables"];
    if (isPlainObject(entry.variables)) {
      variablesOut = {};
      for (const [varName, rawVar] of Object.entries(entry.variables)) {
        if (FORBIDDEN_KEYS.has(varName) || !isPlainObject(rawVar)) continue;
        const defaultVal = typeof rawVar.default === "string" ? rawVar.default : "";
        const enumVals = Array.isArray(rawVar.enum)
          ? rawVar.enum.filter((item): item is string => typeof item === "string")
          : undefined;
        const varDesc = sanitizeOptionalText(rawVar.description);
        variablesOut[varName] = {
          default: defaultVal,
          ...(enumVals && enumVals.length > 0 ? { enum: enumVals } : {}),
          ...(varDesc !== undefined ? { description: varDesc } : {}),
        };
        if (defaultVal) {
          resolvedUrl = resolvedUrl.split(`{${varName}}`).join(defaultVal);
        } else {
          pushWarning(warnings, warningKeys, {
            code: "SERVER_VARIABLE_MISSING_DEFAULT",
            message: `Server variable "${varName}" has no default value`,
            fieldPath: `${fieldPath}[${i}].variables.${varName}`,
            ...(operationId !== undefined ? { operationId } : {}),
          });
        }
      }
    }

    if (resolvedUrl.startsWith("/") && originFallback) {
      resolvedUrl = `${originFallback}${resolvedUrl}`;
    } else if (resolvedUrl.startsWith("/") && !originFallback) {
      pushWarning(warnings, warningKeys, {
        code: "RELATIVE_SERVER_URL",
        message: `Server URL "${redactSecrets(resolvedUrl)}" is relative and has no origin`,
        fieldPath: `${fieldPath}[${i}].url`,
        ...(operationId !== undefined ? { operationId } : {}),
      });
    }

    const description = sanitizeOptionalText(entry.description);
    servers.push({
      url: resolvedUrl,
      rawUrl: redactSecrets(rawUrl),
      ...(description !== undefined ? { description } : {}),
      ...(variablesOut && Object.keys(variablesOut).length > 0 ? { variables: variablesOut } : {}),
    });
  }
  return servers;
}

function joinServerAndPath(serverUrl: string, pathTemplate: string): string {
  if (!serverUrl) return pathTemplate;
  const trimmedServer = serverUrl.endsWith("/") ? serverUrl.slice(0, -1) : serverUrl;
  const normalizedPath = pathTemplate.startsWith("/") ? pathTemplate : `/${pathTemplate}`;
  return `${trimmedServer}${normalizedPath}`;
}

function extractSecuritySchemes(
  root: Record<string, unknown>,
  state: RefResolverState,
): {
  supported: OpenApiSupportedSecurityScheme[];
  unsupported: OpenApiUnsupportedSecurityScheme[];
} {
  const supported: OpenApiSupportedSecurityScheme[] = [];
  const unsupported: OpenApiUnsupportedSecurityScheme[] = [];
  const components = isPlainObject(root.components) ? root.components : undefined;
  const rawSchemes =
    components && isPlainObject(components.securitySchemes) ? components.securitySchemes : undefined;
  if (!rawSchemes) return { supported, unsupported };

  for (const [name, rawEntry] of Object.entries(rawSchemes)) {
    if (FORBIDDEN_KEYS.has(name)) continue;
    const fieldPath = `components.securitySchemes.${name}`;
    const resolved = resolveRefObject(rawEntry, state, new Set<string>(), 0, fieldPath);
    if (!resolved.value) {
      unsupported.push({
        name,
        type: "unresolved",
        reason: resolved.unresolved?.reason ?? "UNRESOLVED_REF",
      });
      continue;
    }
    const schemeObj = resolved.value;
    const type = typeof schemeObj.type === "string" ? schemeObj.type : "unknown";
    const description = sanitizeOptionalText(schemeObj.description);

    if (type === "http") {
      const httpScheme =
        typeof schemeObj.scheme === "string" ? schemeObj.scheme.trim().toLowerCase() : "";
      if (httpScheme === "bearer" || httpScheme === "basic") {
        const bearerFormat =
          httpScheme === "bearer" && typeof schemeObj.bearerFormat === "string"
            ? redactSecrets(schemeObj.bearerFormat)
            : undefined;
        supported.push({
          name,
          type: "http",
          scheme: httpScheme,
          ...(bearerFormat !== undefined ? { bearerFormat } : {}),
          ...(description !== undefined ? { description } : {}),
        });
      } else {
        unsupported.push({
          name,
          type: "http",
          reason: `Unsupported HTTP auth scheme: ${httpScheme || "missing"}`,
          ...(description !== undefined ? { description } : {}),
        });
      }
      continue;
    }

    if (type === "apiKey") {
      const location = typeof schemeObj.in === "string" ? schemeObj.in.trim().toLowerCase() : "";
      const paramName = typeof schemeObj.name === "string" ? schemeObj.name.trim() : "";
      if ((location === "header" || location === "query") && paramName) {
        supported.push({
          name,
          type: "apiKey",
          location,
          paramName,
          ...(description !== undefined ? { description } : {}),
        });
      } else {
        unsupported.push({
          name,
          type: "apiKey",
          reason:
            location === "cookie"
              ? "Cookie-based apiKey authentication is not supported"
              : `Unsupported apiKey location or missing name: ${location || "missing"}`,
          ...(description !== undefined ? { description } : {}),
        });
      }
      continue;
    }

    const reason =
      type === "oauth2"
        ? "OAuth 2.0 security scheme is not automatically configured"
        : type === "openIdConnect"
          ? "OpenID Connect security scheme is not automatically configured"
          : type === "mutualTLS"
            ? "Mutual TLS security scheme is not supported"
            : `Unsupported security scheme type: ${type}`;
    unsupported.push({
      name,
      type,
      reason,
      ...(description !== undefined ? { description } : {}),
    });
  }

  return { supported, unsupported };
}

function normalizeSchemaType(
  rawSchema: Record<string, unknown>,
): JsonSchema["type"] | undefined {
  const rawType = rawSchema.type;
  if (typeof rawType === "string") {
    if (
      rawType === "object" ||
      rawType === "array" ||
      rawType === "string" ||
      rawType === "number" ||
      rawType === "integer" ||
      rawType === "boolean" ||
      rawType === "null"
    ) {
      return rawType;
    }
    return undefined;
  }
  if (Array.isArray(rawType)) {
    const nonNull = rawType.find(
      (item): item is string =>
        typeof item === "string" &&
        item !== "null" &&
        (item === "object" ||
          item === "array" ||
          item === "string" ||
          item === "number" ||
          item === "integer" ||
          item === "boolean"),
    );
    if (nonNull) return nonNull as JsonSchema["type"];
    if (rawType.includes("null")) return "null";
  }
  if (isPlainObject(rawSchema.properties)) return "object";
  if (isPlainObject(rawSchema.items)) return "array";
  return undefined;
}

function schemaTypeToFieldType(schema: JsonSchema): HttpActionFieldType {
  switch (schema.type) {
    case "string":
    case "number":
    case "integer":
    case "boolean":
    case "object":
    case "array":
      return schema.type;
    default:
      if (schema.properties) return "object";
      if (schema.items) return "array";
      return "string";
  }
}

function convertSchema(
  rawSchema: unknown,
  state: RefResolverState,
  activeRefs: Set<string>,
  depth: number,
  fieldPath: string,
  operationId?: string,
): { schema: JsonSchema; unresolved?: ResolvedRefResult["unresolved"] } {
  if (!isPlainObject(rawSchema)) {
    return { schema: {} };
  }
  if (depth > MAX_REF_DEPTH) {
    throw new OpenApiImportError(
      "REF_DEPTH_EXCEEDED",
      `OpenAPI schema conversion exceeded maximum depth of ${MAX_REF_DEPTH}`,
      { statusCode: 400, fieldPath },
    );
  }

  const refChain = new Set<string>(activeRefs);
  let target = rawSchema;
  let trackedRef: string | undefined;
  if (typeof rawSchema.$ref === "string") {
    const ref = rawSchema.$ref.trim();
    const resolved = resolveRefObject(rawSchema, state, refChain, depth, fieldPath, operationId);
    if (!resolved.value) {
      return { schema: {}, unresolved: resolved.unresolved };
    }
    target = resolved.value;
    if (ref === "#" || ref.startsWith("#/")) {
      trackedRef = ref;
      refChain.add(ref);
    }
  }

  try {
    const out: JsonSchema = {};
    const schemaType = normalizeSchemaType(target);
    if (schemaType) out.type = schemaType;
    const description = sanitizeOptionalText(target.description);
    if (description !== undefined) out.description = description;
    if (typeof target.format === "string" && target.format.trim()) {
      out.format = target.format.trim();
    }
    if (typeof target.pattern === "string") {
      out.pattern = target.pattern;
    }
    if (typeof target.minLength === "number" && Number.isFinite(target.minLength)) {
      out.minLength = target.minLength;
    }
    if (typeof target.maxLength === "number" && Number.isFinite(target.maxLength)) {
      out.maxLength = target.maxLength;
    }
    if (typeof target.minimum === "number" && Number.isFinite(target.minimum)) {
      out.minimum = target.minimum;
    }
    if (typeof target.maximum === "number" && Number.isFinite(target.maximum)) {
      out.maximum = target.maximum;
    }
    if (typeof target.additionalProperties === "boolean") {
      out.additionalProperties = target.additionalProperties;
    }
    if (Array.isArray(target.enum)) {
      const enumVals: JsonPrimitive[] = [];
      for (const entry of target.enum) {
        const sanitized = sanitizeJsonPrimitive(entry);
        if (sanitized !== undefined) enumVals.push(sanitized);
      }
      if (enumVals.length > 0) out.enum = enumVals;
    }

    if (isPlainObject(target.properties)) {
      const props: Record<string, JsonSchema> = {};
      for (const [propName, propSchema] of Object.entries(target.properties)) {
        if (FORBIDDEN_KEYS.has(propName)) continue;
        const converted = convertSchema(
          propSchema,
          state,
          refChain,
          depth + 1,
          `${fieldPath}.properties.${propName}`,
          operationId,
        );
        props[propName] = converted.schema;
      }
      out.properties = props;
      if (!out.type) out.type = "object";
    }

    if (Array.isArray(target.required)) {
      const req = target.required.filter(
        (item): item is string => typeof item === "string" && !FORBIDDEN_KEYS.has(item),
      );
      if (req.length > 0) out.required = req;
    }

    if (isPlainObject(target.items)) {
      out.items = convertSchema(
        target.items,
        state,
        refChain,
        depth + 1,
        `${fieldPath}.items`,
        operationId,
      ).schema;
      if (!out.type) out.type = "array";
    }

    if (Array.isArray(target.allOf)) {
      const mergedProps: Record<string, JsonSchema> = out.properties ? { ...out.properties } : {};
      const mergedRequired = new Set<string>(out.required ?? []);
      const convertedAllOf: JsonSchema[] = [];
      for (let i = 0; i < target.allOf.length; i += 1) {
        const branch = convertSchema(
          target.allOf[i],
          state,
          refChain,
          depth + 1,
          `${fieldPath}.allOf[${i}]`,
          operationId,
        ).schema;
        convertedAllOf.push(branch);
        if (branch.properties) {
          for (const [k, v] of Object.entries(branch.properties)) {
            if (!FORBIDDEN_KEYS.has(k)) mergedProps[k] = v;
          }
        }
        if (branch.required) {
          for (const reqKey of branch.required) mergedRequired.add(reqKey);
        }
      }
      if (Object.keys(mergedProps).length > 0) {
        out.type = "object";
        out.properties = mergedProps;
        if (mergedRequired.size > 0) out.required = [...mergedRequired];
      } else if (convertedAllOf.length > 0) {
        out.allOf = convertedAllOf;
      }
    }

    if (Array.isArray(target.oneOf)) {
      out.oneOf = target.oneOf.map((branch, idx) =>
        convertSchema(
          branch,
          state,
          refChain,
          depth + 1,
          `${fieldPath}.oneOf[${idx}]`,
          operationId,
        ).schema,
      );
    }

    if (Array.isArray(target.anyOf)) {
      out.anyOf = target.anyOf.map((branch, idx) =>
        convertSchema(
          branch,
          state,
          refChain,
          depth + 1,
          `${fieldPath}.anyOf[${idx}]`,
          operationId,
        ).schema,
      );
    }

    return { schema: out };
  } finally {
    if (trackedRef) refChain.delete(trackedRef);
  }
}

function toSnakeCase(raw: string): string {
  const expanded = raw
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  const cleaned = expanded
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "";
  const prefixed = /^\d/.test(cleaned) ? `op_${cleaned}` : cleaned;
  return prefixed.slice(0, MAX_ACTION_NAME_LENGTH).replace(/_+$/g, "") || "action";
}

function allocateUniqueInputName(preferred: string, usedNames: Set<string>, prefix: string): string {
  const base = toSnakeCase(preferred) || toSnakeCase(prefix) || "input";
  if (!usedNames.has(base)) {
    usedNames.add(base);
    return base;
  }
  const prefixed = toSnakeCase(`${prefix}_${base}`) || `${prefix}_input`;
  if (!usedNames.has(prefixed)) {
    usedNames.add(prefixed);
    return prefixed;
  }
  let counter = 2;
  while (usedNames.has(`${prefixed}_${counter}`)) {
    counter += 1;
  }
  const allocated = `${prefixed}_${counter}`;
  usedNames.add(allocated);
  return allocated;
}

function defaultRiskForMethod(method: HttpActionMethod): ToolRisk {
  if (method === "GET") return "read";
  if (method === "DELETE") return "destructive";
  return "write";
}

function normalizeForDiff(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeForDiff);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) out[key] = normalizeForDiff(entry);
    }
    return out;
  }
  return value;
}

function computeOperationDiff(
  operations: OpenApiImportedOperation[],
  existingTools: ExistingHttpToolSummary[],
): OpenApiImportDiff {
  const additions: OpenApiImportDiffEntry[] = [];
  const edits: OpenApiImportDiffEntry[] = [];
  const removals: OpenApiImportDiffEntry[] = [];
  const unchanged: OpenApiImportDiffEntry[] = [];

  const matchedToolIds = new Set<string>();
  const byOperationId = new Map<string, ExistingHttpToolSummary>();
  const byName = new Map<string, ExistingHttpToolSummary>();

  for (const tool of existingTools) {
    byName.set(tool.name, tool);
    const source = isPlainObject(tool.config.source) ? tool.config.source : undefined;
    if (source && typeof source.operationId === "string" && source.operationId) {
      byOperationId.set(source.operationId, tool);
    }
  }

  for (const op of operations) {
    const existing =
      (op.operationId ? byOperationId.get(op.operationId) : undefined) ?? byName.get(op.name);
    if (!existing) {
      additions.push({
        name: op.name,
        ...(op.operationId !== undefined ? { operationId: op.operationId } : {}),
      });
      continue;
    }

    matchedToolIds.add(existing.id);
    const changes: string[] = [];
    const cfg = existing.config;
    const existingAction = isPlainObject(cfg.httpAction) ? cfg.httpAction : cfg;
    const existingSource = isPlainObject(existingAction.source)
      ? existingAction.source
      : isPlainObject(cfg.source)
        ? cfg.source
        : undefined;

    const existingMethod =
      typeof existingAction.method === "string"
        ? existingAction.method.toUpperCase()
        : typeof cfg.method === "string"
          ? cfg.method.toUpperCase()
          : undefined;
    if (existingMethod !== op.draft.method) changes.push("method");
    if (
      typeof existingAction.pathTemplate === "string" &&
      existingAction.pathTemplate !== op.draft.pathTemplate
    ) {
      changes.push("pathTemplate");
    } else if (cfg.url !== undefined && cfg.url !== op.url) {
      changes.push("url");
    }
    if (cfg.description !== undefined && cfg.description !== op.description) {
      changes.push("description");
    }
    if (cfg.risk !== undefined && cfg.risk !== op.risk) changes.push("risk");
    if (
      existingSource &&
      typeof existingSource.specDigest === "string" &&
      existingSource.specDigest !== op.draft.source?.specDigest
    ) {
      changes.push("specDigest");
    }
    if (
      existingAction.inputs !== undefined &&
      JSON.stringify(normalizeForDiff(existingAction.inputs)) !==
        JSON.stringify(normalizeForDiff(op.draft.inputs))
    ) {
      changes.push("inputs");
    }
    const prevBody = existingAction.body ?? { mode: "none" };
    const nextBody = op.draft.body ?? { mode: "none" };
    if (
      (existingAction.body !== undefined || op.draft.body !== undefined) &&
      JSON.stringify(normalizeForDiff(prevBody)) !== JSON.stringify(normalizeForDiff(nextBody))
    ) {
      changes.push("body");
    }
    const prevQuery = existingAction.queryParams ?? {};
    const nextQuery = op.draft.queryParams ?? {};
    if (
      (existingAction.queryParams !== undefined || op.draft.queryParams !== undefined) &&
      JSON.stringify(normalizeForDiff(prevQuery)) !== JSON.stringify(normalizeForDiff(nextQuery))
    ) {
      changes.push("queryParams");
    }
    const prevPathParams = existingAction.pathParams ?? {};
    const nextPathParams = op.draft.pathParams ?? {};
    if (
      (existingAction.pathParams !== undefined || op.draft.pathParams !== undefined) &&
      JSON.stringify(normalizeForDiff(prevPathParams)) !==
        JSON.stringify(normalizeForDiff(nextPathParams))
    ) {
      changes.push("pathParams");
    }
    const prevHeaders = existingAction.headers ?? {};
    const nextHeaders = op.draft.headers ?? {};
    if (
      (existingAction.headers !== undefined || op.draft.headers !== undefined) &&
      JSON.stringify(normalizeForDiff(prevHeaders)) !== JSON.stringify(normalizeForDiff(nextHeaders))
    ) {
      changes.push("headers");
    }
    if (
      (existingAction.response !== undefined || op.draft.response !== undefined) &&
      JSON.stringify(normalizeForDiff(existingAction.response ?? null)) !==
        JSON.stringify(normalizeForDiff(op.draft.response ?? null))
    ) {
      changes.push("response");
    }

    const entry: OpenApiImportDiffEntry = {
      toolId: existing.id,
      name: op.name,
      ...(op.operationId !== undefined ? { operationId: op.operationId } : {}),
      ...(changes.length > 0 ? { changes } : {}),
    };
    if (changes.length > 0) edits.push(entry);
    else unchanged.push(entry);
  }

  for (const tool of existingTools) {
    if (matchedToolIds.has(tool.id)) continue;
    const action = isPlainObject(tool.config.httpAction) ? tool.config.httpAction : tool.config;
    const source = isPlainObject(action.source)
      ? action.source
      : isPlainObject(tool.config.source)
        ? tool.config.source
        : undefined;
    const sourceKind = source && typeof source.kind === "string" ? source.kind : undefined;
    if (sourceKind === "curl" || sourceKind === "manual") continue;
    const operationId =
      source && typeof source.operationId === "string" ? source.operationId : undefined;
    removals.push({
      toolId: tool.id,
      name: tool.name,
      ...(operationId !== undefined ? { operationId } : {}),
    });
  }

  return { additions, edits, removals, unchanged };
}

function schemaToFieldShape(
  schema: JsonSchema,
  descriptionOverride?: string,
  rawDefault?: unknown,
): Omit<HttpActionInputField, "name" | "required"> {
  const fieldType = schemaTypeToFieldType(schema);
  const description = descriptionOverride ?? schema.description;
  const sanitizedDefault = sanitizeJsonPrimitive(rawDefault);
  const shape: Omit<HttpActionInputField, "name" | "required"> = {
    type: fieldType,
    ...(description !== undefined ? { description } : {}),
    ...(sanitizedDefault !== undefined ? { default: sanitizedDefault } : {}),
    ...(schema.enum !== undefined ? { enum: [...schema.enum] } : {}),
  };
  if (fieldType === "object" && schema.properties && Object.keys(schema.properties).length > 0) {
    const reqSet = new Set<string>(schema.required ?? []);
    shape.properties = Object.entries(schema.properties)
      .filter(([propName]) => !FORBIDDEN_KEYS.has(propName))
      .map(([propName, propSchema]) =>
        makeInputField(propName, propSchema, reqSet.has(propName)),
      );
  }
  if (fieldType === "array" && schema.items) {
    shape.items = schemaToFieldShape(schema.items);
  }
  return shape;
}

function makeInputField(
  name: string,
  schema: JsonSchema,
  required: boolean,
  descriptionOverride?: string,
  rawDefault?: unknown,
): HttpActionInputField {
  return {
    name,
    required,
    ...schemaToFieldShape(schema, descriptionOverride, rawDefault),
  };
}

export async function previewOpenApiImport(
  input: OpenApiImportPreviewInput,
): Promise<OpenApiImportPreviewResult> {
  const hasSpecText = typeof input.specText === "string" && input.specText.trim().length > 0;
  const hasSpecUrl = typeof input.specUrl === "string" && input.specUrl.trim().length > 0;
  if (hasSpecText === hasSpecUrl) {
    throw new OpenApiImportError(
      "INVALID_OPENAPI_INPUT",
      "Provide exactly one of specText or specUrl",
      { statusCode: 400 },
    );
  }

  let rawText: string;
  let specOrigin: string | undefined;
  if (hasSpecText) {
    rawText = input.specText!;
    if (Buffer.byteLength(rawText, "utf8") > MAX_SPEC_BYTES) {
      throw new OpenApiImportError(
        "SPEC_TOO_LARGE",
        `OpenAPI specification exceeded maximum allowed size of ${MAX_SPEC_BYTES} bytes`,
        { statusCode: 413, fieldPath: "specText" },
      );
    }
  } else {
    const fetched = await fetchOpenApiSpecText(
      input.specUrl!,
      input.allowPrivateUrls === true,
      input.fetchImpl ?? fetch,
    );
    rawText = fetched.rawText;
    specOrigin = fetched.finalOrigin;
  }

  const specDigest = createHash("sha256").update(rawText).digest("hex");
  const doc = parseSpecDocument(rawText);

  if (typeof doc.swagger === "string") {
    throw new OpenApiImportError(
      "UNSUPPORTED_OPENAPI_VERSION",
      `Swagger ${redactSecrets(doc.swagger)} is not supported; provide OpenAPI 3.0.x or 3.1.x`,
      { statusCode: 400, fieldPath: "swagger" },
    );
  }
  const openapiVersion = typeof doc.openapi === "string" ? doc.openapi.trim() : "";
  if (!openapiVersion.startsWith("3.0.") && !openapiVersion.startsWith("3.1.")) {
    throw new OpenApiImportError(
      "UNSUPPORTED_OPENAPI_VERSION",
      `Unsupported OpenAPI version "${redactSecrets(openapiVersion || "missing")}"; provide OpenAPI 3.0.x or 3.1.x`,
      { statusCode: 400, fieldPath: "openapi" },
    );
  }

  if (doc.paths !== undefined && !isPlainObject(doc.paths)) {
    throw new OpenApiImportError(
      "INVALID_OPENAPI_SPEC",
      "OpenAPI paths field must be an object",
      { statusCode: 400, fieldPath: "paths" },
    );
  }

  const info = isPlainObject(doc.info) ? doc.info : undefined;
  const title = info ? sanitizeOptionalText(info.title) : undefined;
  const specVersion = info ? sanitizeOptionalText(info.version) : undefined;

  const warnings: OpenApiImportWarning[] = [];
  const warningKeys = new Set<string>();
  const refState: RefResolverState = {
    root: doc,
    resolutions: 0,
    warnings,
    warningKeys,
  };

  const servers = extractServers(doc.servers, warnings, warningKeys, "servers", specOrigin);
  if (servers.length === 0) {
    pushWarning(warnings, warningKeys, {
      code: "MISSING_SERVER_URL",
      message: "OpenAPI specification does not define any server URLs",
      fieldPath: "servers",
    });
  }

  const { supported: supportedSecuritySchemes, unsupported: unsupportedSecuritySchemes } =
    extractSecuritySchemes(doc, refState);

  const rawPaths = isPlainObject(doc.paths) ? doc.paths : {};
  const allOperations: OpenApiImportedOperation[] = [];
  let operationCount = 0;

  for (const [pathTemplate, rawPathItem] of Object.entries(rawPaths)) {
    if (pathTemplate.startsWith("x-") || FORBIDDEN_KEYS.has(pathTemplate)) continue;
    const pathFieldPath = `paths.${pathTemplate}`;
    const resolvedPathItem = resolveRefObject(
      rawPathItem,
      refState,
      new Set<string>(),
      0,
      pathFieldPath,
    );
    if (!resolvedPathItem.value) continue;
    const pathItem = resolvedPathItem.value;

    const pathServers = extractServers(
      pathItem.servers,
      warnings,
      warningKeys,
      `${pathFieldPath}.servers`,
      specOrigin,
    );
    const pathParamsList = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];

    for (const method of HTTP_METHODS) {
      const methodKey = method.toLowerCase();
      const rawOperation = pathItem[methodKey];
      if (!isPlainObject(rawOperation)) continue;

      operationCount += 1;
      if (operationCount > MAX_OPERATIONS) {
        throw new OpenApiImportError(
          "TOO_MANY_OPERATIONS",
          `OpenAPI specification exceeds maximum of ${MAX_OPERATIONS} operations`,
          { statusCode: 400, fieldPath: "paths" },
        );
      }

      const opFieldPath = `${pathFieldPath}.${methodKey}`;
      const operationId =
        typeof rawOperation.operationId === "string" && rawOperation.operationId.trim()
          ? rawOperation.operationId.trim()
          : undefined;
      const opWarnings: OpenApiImportWarning[] = [];
      const opWarningKeys = new Set<string>();
      const unresolvedMappings: OpenApiUnresolvedMapping[] = [];

      const opServers = extractServers(
        rawOperation.servers,
        opWarnings,
        opWarningKeys,
        `${opFieldPath}.servers`,
        specOrigin,
        operationId,
      );
      const selectedServerUrl =
        opServers[0]?.url ?? pathServers[0]?.url ?? servers[0]?.url ?? "";
      const url = joinServerAndPath(selectedServerUrl, pathTemplate);

      const summary = sanitizeOptionalText(rawOperation.summary);
      const descriptionText = sanitizeOptionalText(rawOperation.description);
      const description = descriptionText ?? summary ?? `${method} ${pathTemplate}`;
      const tags = Array.isArray(rawOperation.tags)
        ? rawOperation.tags
            .filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0)
            .map((tag) => redactSecrets(tag.trim()))
        : [];
      const normalizedTags = tags.length > 0 ? tags : ["untagged"];
      const primaryTag = normalizedTags[0]!;
      const deprecated = rawOperation.deprecated === true;
      const baseName = toSnakeCase(operationId ?? `${method}_${pathTemplate}`) || `${method.toLowerCase()}_action`;

      const risk = defaultRiskForMethod(method);
      const requiresApproval = risk !== "read";
      const selectedByDefault = risk === "read";

      // Merge path-level and operation-level parameters (operation wins on same in+name).
      const mergedParams = new Map<
        string,
        { raw: unknown; fieldPath: string }
      >();
      const unnamedParams: Array<{ raw: unknown; fieldPath: string }> = [];

      const collectParam = (rawParam: unknown, paramPath: string) => {
        const resolvedParam = resolveRefObject(
          rawParam,
          refState,
          new Set<string>(),
          0,
          paramPath,
          operationId,
        );
        if (!resolvedParam.value) {
          unresolvedMappings.push({
            location: "parameter",
            name: resolvedParam.unresolved?.ref ?? paramPath,
            required: false,
            reason: resolvedParam.unresolved?.reason ?? "UNRESOLVED_REF",
            message: resolvedParam.unresolved?.message ?? "Parameter $ref could not be resolved",
          });
          return;
        }
        const paramObj = resolvedParam.value;
        const paramIn = typeof paramObj.in === "string" ? paramObj.in.trim().toLowerCase() : "";
        const paramName = typeof paramObj.name === "string" ? paramObj.name.trim() : "";
        if (!paramIn || !paramName) {
          unnamedParams.push({ raw: paramObj, fieldPath: paramPath });
          return;
        }
        mergedParams.set(`${paramIn}:${paramName}`, { raw: paramObj, fieldPath: paramPath });
      };

      for (let i = 0; i < pathParamsList.length; i += 1) {
        collectParam(pathParamsList[i], `${pathFieldPath}.parameters[${i}]`);
      }
      const opParamsList = Array.isArray(rawOperation.parameters) ? rawOperation.parameters : [];
      for (let i = 0; i < opParamsList.length; i += 1) {
        collectParam(opParamsList[i], `${opFieldPath}.parameters[${i}]`);
      }

      for (const unnamed of unnamedParams) {
        unresolvedMappings.push({
          location: "parameter",
          name: unnamed.fieldPath,
          required: true,
          reason: "invalid_parameter",
          message: "Parameter is missing required name or in location",
        });
      }

      const inputs: HttpActionInputField[] = [];
      const usedInputNames = new Set<string>();
      const pathParams: Record<string, HttpActionValueSource> = {};
      const queryParams: Record<string, HttpActionValueSource> = {};
      const headers: Record<string, HttpActionValueSource> = {};

      for (const { raw, fieldPath: paramPath } of mergedParams.values()) {
        const paramObj = raw as Record<string, unknown>;
        const paramIn = (paramObj.in as string).trim().toLowerCase();
        const paramName = (paramObj.name as string).trim();
        const required = paramIn === "path" ? true : paramObj.required === true;
        const paramDescription = sanitizeOptionalText(paramObj.description);

        const convertedParamSchema = isPlainObject(paramObj.schema)
          ? convertSchema(
              paramObj.schema,
              refState,
              new Set<string>(),
              0,
              `${paramPath}.schema`,
              operationId,
            )
          : { schema: { type: "string" as const } };

        if (convertedParamSchema.unresolved) {
          unresolvedMappings.push({
            location:
              paramIn === "path" ||
              paramIn === "query" ||
              paramIn === "header" ||
              paramIn === "cookie"
                ? paramIn
                : "parameter",
            name: paramName,
            required,
            reason: convertedParamSchema.unresolved.reason,
            message: convertedParamSchema.unresolved.message,
          });
          if (paramIn === "cookie") continue;
          if (paramIn === "header" && PROTECTED_HTTP_HEADERS.has(paramName.toLowerCase())) continue;
        }

        const rawDefault = isPlainObject(paramObj.schema) ? paramObj.schema.default : undefined;

        if (paramIn === "path") {
          const inputName = allocateUniqueInputName(paramName, usedInputNames, "path");
          inputs.push(
            makeInputField(inputName, convertedParamSchema.schema, true, paramDescription, rawDefault),
          );
          pathParams[paramName] = { source: "input", input: inputName };
        } else if (paramIn === "query") {
          const inputName = allocateUniqueInputName(paramName, usedInputNames, "query");
          inputs.push(
            makeInputField(
              inputName,
              convertedParamSchema.schema,
              required,
              paramDescription,
              rawDefault,
            ),
          );
          queryParams[paramName] = { source: "input", input: inputName };
        } else if (paramIn === "header") {
          const lowerHeader = paramName.toLowerCase();
          if (PROTECTED_HTTP_HEADERS.has(lowerHeader)) {
            unresolvedMappings.push({
              location: "header",
              name: paramName,
              required,
              reason: "protected_header",
              message: `Header "${lowerHeader}" is protected and cannot be bound as an action parameter`,
            });
            continue;
          }
          const inputName = allocateUniqueInputName(paramName, usedInputNames, "header");
          inputs.push(
            makeInputField(
              inputName,
              convertedParamSchema.schema,
              required,
              paramDescription,
              rawDefault,
            ),
          );
          headers[lowerHeader] = { source: "input", input: inputName };
        } else if (paramIn === "cookie") {
          unresolvedMappings.push({
            location: "cookie",
            name: paramName,
            required,
            reason: "unsupported_cookie_parameter",
            message: `Cookie parameter "${paramName}" is not supported by HTTP actions`,
          });
        } else {
          unresolvedMappings.push({
            location: "parameter",
            name: paramName,
            required,
            reason: "unsupported_parameter_location",
            message: `Unsupported parameter location "${paramIn}" for "${paramName}"`,
          });
        }
      }

      // Request body conversion
      let body: HttpActionBodySpec = { mode: "none" };
      if (rawOperation.requestBody !== undefined) {
        const rbPath = `${opFieldPath}.requestBody`;
        const resolvedBody = resolveRefObject(
          rawOperation.requestBody,
          refState,
          new Set<string>(),
          0,
          rbPath,
          operationId,
        );
        if (!resolvedBody.value) {
          unresolvedMappings.push({
            location: "body",
            name: resolvedBody.unresolved?.ref ?? "requestBody",
            required: false,
            reason: resolvedBody.unresolved?.reason ?? "UNRESOLVED_REF",
            message: resolvedBody.unresolved?.message ?? "Request body $ref could not be resolved",
          });
        } else {
          const rbObj = resolvedBody.value;
          const rbRequired = rbObj.required === true;
          const rbRequiredOrDefault = rbObj.required !== false;
          const content = isPlainObject(rbObj.content) ? rbObj.content : {};
          const mediaTypes = Object.keys(content);

          const jsonMediaType = mediaTypes.find(isJsonMediaType);
          const formMediaType = mediaTypes.find(isFormMediaType);
          const hasSupportedMediaType = Boolean(jsonMediaType || formMediaType);

          for (const mediaType of mediaTypes) {
            if (!isJsonMediaType(mediaType) && !isFormMediaType(mediaType)) {
              unresolvedMappings.push({
                location: "body",
                name: mediaType,
                required: !hasSupportedMediaType && rbRequired,
                reason: "unsupported_media_type",
                message: `Request body media type "${redactSecrets(mediaType)}" is not supported`,
              });
            }
          }

          const chosenMediaType = jsonMediaType ?? formMediaType;
          const chosenMode: "json" | "form" | undefined = jsonMediaType
            ? "json"
            : formMediaType
              ? "form"
              : undefined;

          if (chosenMediaType && chosenMode) {
            const mediaEntry = content[chosenMediaType];
            const rawBodySchema = isPlainObject(mediaEntry) ? mediaEntry.schema : undefined;
            const convertedBody = convertSchema(
              rawBodySchema,
              refState,
              new Set<string>(),
              0,
              `${rbPath}.content.${chosenMediaType}.schema`,
              operationId,
            );
            if (convertedBody.unresolved) {
              unresolvedMappings.push({
                location: "body",
                name: chosenMediaType,
                required: rbRequired,
                reason: convertedBody.unresolved.reason,
                message: convertedBody.unresolved.message,
              });
            }
            const bodySchema = convertedBody.schema;
            const fields: Record<string, HttpActionValueSource> = {};

            if (bodySchema.properties && Object.keys(bodySchema.properties).length > 0) {
              const requiredSet = new Set<string>(bodySchema.required ?? []);
              const rawProps =
                isPlainObject(rawBodySchema) && isPlainObject(rawBodySchema.properties)
                  ? rawBodySchema.properties
                  : undefined;
              for (const [propName, propSchema] of Object.entries(bodySchema.properties)) {
                if (FORBIDDEN_KEYS.has(propName)) continue;
                const inputName = allocateUniqueInputName(propName, usedInputNames, "body");
                const rawPropObj =
                  rawProps && isPlainObject(rawProps[propName]) ? rawProps[propName] : undefined;
                const isPropRequired = rbRequiredOrDefault && requiredSet.has(propName);
                inputs.push(
                  makeInputField(
                    inputName,
                    propSchema,
                    isPropRequired,
                    undefined,
                    rawPropObj?.default,
                  ),
                );
                fields[propName] = { source: "input", input: inputName };
              }
              body = { mode: chosenMode, fields };
            } else if (Object.keys(bodySchema).length > 0) {
              const inputName = allocateUniqueInputName("body", usedInputNames, "body");
              inputs.push(
                makeInputField(
                  inputName,
                  bodySchema,
                  rbRequired,
                  sanitizeOptionalText(rbObj.description),
                ),
              );
              fields["body"] = { source: "input", input: inputName };
              body = { mode: chosenMode, fields };
            } else if (rbRequired) {
              unresolvedMappings.push({
                location: "body",
                name: chosenMediaType,
                required: true,
                reason: convertedBody.unresolved?.reason ?? "empty_body_schema",
                message: `Required request body for "${chosenMediaType}" has no convertible schema`,
              });
              body = { mode: chosenMode, fields: {} };
            } else {
              body = { mode: chosenMode, fields: {} };
            }
          }
        }
      }

      // Response 2xx JSON schema conversion
      let responseSpec: HttpActionSpec["response"];
      if (isPlainObject(rawOperation.responses)) {
        const twoXxCodes = Object.keys(rawOperation.responses)
          .filter((code) => /^2(?:[0-9]{2}|xx|XX)$/.test(code))
          .sort();
        for (const code of twoXxCodes) {
          const respPath = `${opFieldPath}.responses.${code}`;
          const resolvedResp = resolveRefObject(
            rawOperation.responses[code],
            refState,
            new Set<string>(),
            0,
            respPath,
            operationId,
          );
          if (!resolvedResp.value) continue;
          const respContent = isPlainObject(resolvedResp.value.content)
            ? resolvedResp.value.content
            : undefined;
          if (!respContent) continue;
          const jsonRespMediaType = Object.keys(respContent).find(isJsonMediaType);
          if (!jsonRespMediaType) continue;
          const mediaObj = respContent[jsonRespMediaType];
          const rawRespSchema = isPlainObject(mediaObj) ? mediaObj.schema : undefined;
          if (!isPlainObject(rawRespSchema)) continue;
          const convertedResp = convertSchema(
            rawRespSchema,
            refState,
            new Set<string>(),
            0,
            `${respPath}.content.${jsonRespMediaType}.schema`,
            operationId,
          );
          if (Object.keys(convertedResp.schema).length > 0) {
            responseSpec = {
              outputSchema: convertedResp.schema,
            };
          } else if (convertedResp.unresolved) {
            unresolvedMappings.push({
              location: "response",
              name: `${code}:${jsonRespMediaType}`,
              required: false,
              reason: convertedResp.unresolved.reason,
              message: convertedResp.unresolved.message,
            });
          }
          break;
        }
      }

      const draft: HttpActionSpec = {
        method,
        pathTemplate,
        inputs,
        ...(Object.keys(pathParams).length > 0 ? { pathParams } : {}),
        ...(Object.keys(queryParams).length > 0 ? { queryParams } : {}),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        body,
        ...(responseSpec !== undefined ? { response: responseSpec } : {}),
        source: {
          kind: "openapi",
          ...(operationId !== undefined ? { operationId } : {}),
          specDigest,
        },
      };

      allOperations.push({
        name: baseName,
        baseName,
        ...(operationId !== undefined ? { operationId } : {}),
        method,
        path: pathTemplate,
        url,
        ...(summary !== undefined ? { summary } : {}),
        description,
        tags: normalizedTags,
        primaryTag,
        deprecated,
        risk,
        requiresApproval,
        selectedByDefault,
        unresolvedMappings,
        warnings: opWarnings,
        draft,
      });
    }
  }

  // Detect within-spec name collisions and assign unique disambiguated draft names.
  const nameCollisions: OpenApiNameCollision[] = [];
  const byBaseName = new Map<string, OpenApiImportedOperation[]>();
  for (const op of allOperations) {
    const existing = byBaseName.get(op.baseName) ?? [];
    existing.push(op);
    byBaseName.set(op.baseName, existing);
  }
  const usedActionNames = new Set<string>();
  for (const op of allOperations) {
    if (!usedActionNames.has(op.baseName)) {
      usedActionNames.add(op.baseName);
      continue;
    }
    let suffix = 2;
    while (usedActionNames.has(`${op.baseName}_${suffix}`)) {
      suffix += 1;
    }
    const disambiguated = `${op.baseName}_${suffix}`;
    usedActionNames.add(disambiguated);
    op.name = disambiguated;
    pushWarning(op.warnings, undefined, {
      code: "NAME_COLLISION",
      message: `Operation name "${op.baseName}" collided within spec and was disambiguated to "${disambiguated}"`,
      ...(op.operationId !== undefined ? { operationId: op.operationId } : {}),
    });
  }
  for (const [baseName, group] of byBaseName.entries()) {
    if (group.length > 1) {
      nameCollisions.push({
        name: baseName,
        reason: "within_spec",
        count: group.length,
        operationIds: group
          .map((item) => item.operationId)
          .filter((id): id is string => id !== undefined),
      });
    }
  }

  // Detect collisions against existingTools.
  if (input.existingTools && input.existingTools.length > 0) {
    const existingByName = new Map<string, ExistingHttpToolSummary>();
    for (const tool of input.existingTools) {
      existingByName.set(tool.name, tool);
    }
    for (const op of allOperations) {
      const collision = existingByName.get(op.name);
      if (collision) {
        nameCollisions.push({
          name: op.name,
          reason: "existing_tool",
          existingToolId: collision.id,
          existingToolName: collision.name,
        });
      }
    }
  }

  // Compute diff against all parsed operations (before UI filters).
  const diff =
    input.existingTools !== undefined
      ? computeOperationDiff(allOperations, input.existingTools)
      : undefined;

  // Apply search, method, and tag filters.
  const searchQuery = input.search?.trim().toLowerCase();
  const methodFilter = input.method?.trim().toUpperCase();
  const tagFilter = input.tag?.trim().toLowerCase();

  const filteredOperations = allOperations.filter((op) => {
    if (methodFilter && op.method !== methodFilter) return false;
    if (tagFilter && !op.tags.some((t) => t.toLowerCase() === tagFilter)) return false;
    if (searchQuery) {
      const haystack = [
        op.name,
        op.baseName,
        op.operationId ?? "",
        op.summary ?? "",
        op.description,
        op.path,
        ...op.tags,
      ]
        .join("\n")
        .toLowerCase();
      if (!haystack.includes(searchQuery)) return false;
    }
    return true;
  });

  // Group filtered operations by primaryTag (with "untagged" last).
  const tagMap = new Map<string, OpenApiImportedOperation[]>();
  for (const op of filteredOperations) {
    const bucket = tagMap.get(op.primaryTag) ?? [];
    bucket.push(op);
    tagMap.set(op.primaryTag, bucket);
  }
  const sortedTags = [...tagMap.keys()].sort((a, b) => {
    if (a === "untagged" && b !== "untagged") return 1;
    if (b === "untagged" && a !== "untagged") return -1;
    return a.localeCompare(b);
  });
  const groupsByTag: OpenApiTagGroup[] = sortedTags.map((tag) => ({
    tag,
    operations: tagMap.get(tag)!,
  }));

  return {
    openapiVersion,
    ...(title !== undefined ? { title } : {}),
    ...(specVersion !== undefined ? { specVersion } : {}),
    specDigest,
    servers,
    supportedSecuritySchemes,
    unsupportedSecuritySchemes,
    totalOperations: allOperations.length,
    operations: filteredOperations,
    groupsByTag,
    nameCollisions,
    warnings,
    ...(diff !== undefined ? { diff } : {}),
  };
}
