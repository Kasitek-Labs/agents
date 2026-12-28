import type { JsonObject, JsonPrimitive, JsonSchema, JsonValue, ToolRisk } from "@kasitek/runtime";
import {
  HttpToolError,
  PROTECTED_HTTP_HEADERS,
  validateHttpDestination,
} from "./http-tools.js";
import { redactSecrets } from "./security.js";
import type {
  HttpActionBodySpec,
  HttpActionFieldType,
  HttpActionInputField,
  HttpActionMethod,
  HttpActionSpec,
  HttpActionValueSource,
} from "./http-import-openapi.js";

const MAX_CURL_COMMAND_LENGTH = 64 * 1024;
const MAX_ACTION_NAME_LENGTH = 64;

const ALLOWED_METHODS = new Set<HttpActionMethod>(["GET", "POST", "PUT", "PATCH", "DELETE"]);

const API_KEY_HEADERS = new Set<string>([
  "x-api-key",
  "api-key",
  "apikey",
  "x-auth-token",
  "x-access-token",
]);

const AUTH_QUERY_PARAMS = new Set<string>([
  "api_key",
  "apikey",
  "token",
  "access_token",
  "client_secret",
  "key",
  "secret",
]);

const FILE_ACCESS_LONG_FLAGS = new Set<string>([
  "--form",
  "--form-string",
  "--upload-file",
  "--config",
  "--netrc",
  "--netrc-file",
  "--output",
  "--cookie-jar",
]);

const FILE_ACCESS_SHORT_FLAGS = new Set<string>(["F", "T", "K", "o", "c"]);

const BOOLEAN_SHORT_FLAGS = new Set<string>(["G", "s", "S", "L", "i"]);

const VALUE_SHORT_FLAGS = new Set<string>(["X", "H", "d", "u", "A", "b"]);

export interface CurlImportErrorOptions {
  statusCode?: number;
  fieldPath?: string;
}

export class CurlImportError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly fieldPath?: string;

  constructor(code: string, message: string, options: CurlImportErrorOptions = {}) {
    super(redactSecrets(message));
    this.name = "CurlImportError";
    this.code = code;
    this.statusCode = options.statusCode ?? 400;
    if (options.fieldPath !== undefined) {
      this.fieldPath = options.fieldPath;
    }
  }
}

export interface CurlDetectedAuth {
  type: "bearer" | "basic" | "api_key" | "custom";
  location: "header" | "query" | "flag" | "url";
  name: string;
  username?: string;
  prefix?: string;
  secretRedacted: true;
}

export interface CurlMaskedRequest {
  method: HttpActionMethod;
  url: string;
  headers: Record<string, string>;
  queryParams: Record<string, string>;
  bodyMode: "none" | "json" | "form";
  body?: Record<string, unknown> | string;
}

export interface CurlPathLiteral {
  index: number;
  value: string;
  suggestedName: string;
}

export interface CurlRemainingLiterals {
  pathSegments: CurlPathLiteral[];
  queryParams: Record<string, string>;
  headers: Record<string, string>;
  bodyFields: Record<string, unknown>;
}

export interface CurlPromoteInputSpec {
  location: "path" | "query" | "header" | "body";
  key: string;
  inputName?: string;
  description?: string;
  required?: boolean;
}

export interface CurlImportWarning {
  code: string;
  message: string;
}

export interface ParsedCurlCommand {
  method: HttpActionMethod;
  url: string;
  originUrl: string;
  pathSegments: string[];
  queryParams: Record<string, string>;
  headers: Record<string, string>;
  bodyMode: "none" | "json" | "form";
  bodyFields: Record<string, unknown>;
  detectedAuth: CurlDetectedAuth[];
  maskedRequest: CurlMaskedRequest;
  warnings: CurlImportWarning[];
}

export interface CurlImportPreviewInput {
  command: string;
  promoteInputs?: CurlPromoteInputSpec[];
  allowPrivateUrls?: boolean;
  name?: string;
  description?: string;
}

export interface CurlImportPreviewResult {
  name: string;
  description: string;
  url: string;
  draft: HttpActionSpec;
  inputSchema: JsonSchema;
  risk: ToolRisk;
  requiresApproval: boolean;
  detectedAuth: CurlDetectedAuth[];
  maskedRequest: CurlMaskedRequest;
  remainingLiterals: CurlRemainingLiterals;
  warnings: CurlImportWarning[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasDisallowedControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0 || (code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) {
      return true;
    }
  }
  return false;
}

function hasHeaderCrlfOrNull(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0 || code === 10 || code === 13) return true;
  }
  return false;
}

function recordSecret(secrets: Set<string>, value: string | undefined): void {
  if (!value) return;
  secrets.add(value);
  const encoded = encodeURIComponent(value);
  if (encoded !== value) secrets.add(encoded);
}

function scrubText(text: string, secrets: Set<string>): string {
  let out = redactSecrets(text);
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

function scrubUnknownValue(value: unknown, secrets: Set<string>): unknown {
  if (typeof value === "string") return scrubText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => scrubUnknownValue(item, secrets));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      out[k] = scrubUnknownValue(v, secrets);
    }
    return out;
  }
  return value;
}

function tokenizeCurl(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (hasDisallowedControlChar(normalized)) {
    throw new CurlImportError(
      "CURL_INVALID_SYNTAX",
      "cURL command contains disallowed control characters",
      { statusCode: 400 },
    );
  }

  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let state: "normal" | "single" | "double" = "normal";

  const flush = () => {
    if (inToken) {
      tokens.push(current);
      current = "";
      inToken = false;
    }
  };

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;

    if (state === "single") {
      if (ch === "'") {
        state = "normal";
      } else {
        current += ch;
      }
      continue;
    }

    if (state === "double") {
      if (ch === '"') {
        state = "normal";
      } else if (ch === "`" || ch === "$") {
        throw new CurlImportError(
          "CURL_SHELL_EXPANSION_REJECTED",
          "Shell expansion and command substitution are not allowed in cURL import",
          { statusCode: 400 },
        );
      } else if (ch === "\\") {
        if (i + 1 >= normalized.length) {
          throw new CurlImportError(
            "CURL_INVALID_SYNTAX",
            "Trailing backslash in quoted cURL argument",
            { statusCode: 400 },
          );
        }
        const next = normalized[i + 1]!;
        i += 1;
        if (next === "\n") {
          continue;
        }
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
        } else {
          current += `\\${next}`;
        }
      } else {
        current += ch;
      }
      continue;
    }

    // state === "normal"
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      flush();
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "&" || ch === ">" || ch === "<") {
      throw new CurlImportError(
        "CURL_SHELL_EXPANSION_REJECTED",
        `Shell operator "${ch}" is not allowed in cURL import`,
        { statusCode: 400 },
      );
    }
    if (ch === "`" || ch === "$") {
      throw new CurlImportError(
        "CURL_SHELL_EXPANSION_REJECTED",
        "Shell expansion and command substitution are not allowed in cURL import",
        { statusCode: 400 },
      );
    }
    if (ch === "'") {
      state = "single";
      inToken = true;
      continue;
    }
    if (ch === '"') {
      state = "double";
      inToken = true;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= normalized.length) {
        throw new CurlImportError(
          "CURL_INVALID_SYNTAX",
          "Trailing backslash in cURL command",
          { statusCode: 400 },
        );
      }
      const next = normalized[i + 1]!;
      i += 1;
      if (next === "\n") {
        continue;
      }
      inToken = true;
      current += next;
      continue;
    }

    inToken = true;
    current += ch;
  }

  if (state !== "normal") {
    throw new CurlImportError(
      "CURL_INVALID_SYNTAX",
      "Unterminated quote in cURL command",
      { statusCode: 400 },
    );
  }
  flush();
  return tokens;
}

function rejectFileAccess(flag: string): never {
  throw new CurlImportError(
    "CURL_FILE_ACCESS_REJECTED",
    `File access flag or value is not allowed in cURL import: ${flag}`,
    { statusCode: 400 },
  );
}

function assertNonFileData(flag: string, value: string, isUrlEncode: boolean): void {
  if (value.startsWith("@")) {
    rejectFileAccess(flag);
  }
  if (isUrlEncode && /^[^=]*@/.test(value)) {
    rejectFileAccess(flag);
  }
}

function isCookieFileValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("@")) return true;
  return !trimmed.includes("=");
}

function toSnakeCase(raw: string): string {
  const cleaned = raw
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "";
  const prefixed = /^\d/.test(cleaned) ? `op_${cleaned}` : cleaned;
  return prefixed.slice(0, MAX_ACTION_NAME_LENGTH).replace(/_+$/g, "") || "action";
}

function inferFieldType(value: unknown): HttpActionFieldType {
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (Array.isArray(value)) return "array";
  if (isPlainObject(value)) return "object";
  return "string";
}

function defaultRiskForMethod(method: HttpActionMethod): ToolRisk {
  if (method === "GET") return "read";
  if (method === "DELETE") return "destructive";
  return "write";
}

function parseMethod(rawMethod: string): HttpActionMethod {
  const upper = rawMethod.trim().toUpperCase();
  if (ALLOWED_METHODS.has(upper as HttpActionMethod)) {
    return upper as HttpActionMethod;
  }
  throw new CurlImportError(
    "CURL_UNSUPPORTED_METHOD",
    `Unsupported HTTP method in cURL command: ${redactSecrets(upper)}`,
    { statusCode: 400, fieldPath: "method" },
  );
}

function extractBasicUsername(encoded: string, secrets: Set<string>): string | undefined {
  recordSecret(secrets, encoded);
  try {
    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    const colonIdx = decoded.indexOf(":");
    if (colonIdx < 0) return undefined;
    const username = decoded.slice(0, colonIdx);
    const password = decoded.slice(colonIdx + 1);
    recordSecret(secrets, password);
    recordSecret(secrets, decoded);
    return username || undefined;
  } catch {
    return undefined;
  }
}

function suggestPathSegmentName(segments: string[], index: number): string {
  const prev = index > 0 ? segments[index - 1] : undefined;
  const rawBase = prev && !/^\d+$/.test(prev) ? prev : "segment";
  const singular =
    rawBase.length > 3 && rawBase.endsWith("s") && !rawBase.endsWith("ss")
      ? rawBase.slice(0, -1)
      : rawBase;
  return toSnakeCase(`${singular}_id`) || `path_param_${index}`;
}

export function parseCurlCommand(raw: string): ParsedCurlCommand {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new CurlImportError("CURL_EMPTY_COMMAND", "cURL command must be a non-empty string", {
      statusCode: 400,
    });
  }
  if (raw.length > MAX_CURL_COMMAND_LENGTH) {
    throw new CurlImportError(
      "CURL_COMMAND_TOO_LARGE",
      `cURL command exceeded maximum allowed length of ${MAX_CURL_COMMAND_LENGTH} characters`,
      { statusCode: 413 },
    );
  }

  const allTokens = tokenizeCurl(raw);
  if (allTokens.length === 0) {
    throw new CurlImportError("CURL_EMPTY_COMMAND", "cURL command is empty", {
      statusCode: 400,
    });
  }
  const tokens = allTokens[0] === "curl" ? allTokens.slice(1) : allTokens;
  if (tokens.length === 0) {
    throw new CurlImportError("CURL_MISSING_URL", "cURL command is missing a URL", {
      statusCode: 400,
    });
  }

  let explicitMethod: HttpActionMethod | undefined;
  let rawUrl: string | undefined;
  let forceGet = false;
  const rawHeaders: Array<{ name: string; value: string }> = [];
  const dataEntries: Array<{ value: string; urlEncode: boolean; flag: string }> = [];
  const detectedAuth: CurlDetectedAuth[] = [];
  const rawSecrets = new Set<string>();
  const warnings: CurlImportWarning[] = [];
  let hasBasicUserFlag = false;
  let endOfFlags = false;

  const takeValue = (index: number, attached: string | undefined, flag: string): [string, number] => {
    if (attached !== undefined) return [attached, index];
    if (index + 1 >= tokens.length) {
      throw new CurlImportError(
        "CURL_MISSING_FLAG_VALUE",
        `cURL flag "${flag}" requires a value`,
        { statusCode: 400 },
      );
    }
    return [tokens[index + 1]!, index + 1];
  };

  const applyValueFlag = (flag: string, value: string) => {
    if (flag === "-X" || flag === "--request") {
      explicitMethod = parseMethod(value);
      return;
    }
    if (flag === "-H" || flag === "--header") {
      if (hasHeaderCrlfOrNull(value)) {
        throw new CurlImportError(
          "CURL_INVALID_HEADER",
          "Header contains invalid control characters",
          { statusCode: 400, fieldPath: "headers" },
        );
      }
      const colonIdx = value.indexOf(":");
      if (colonIdx <= 0) {
        throw new CurlImportError(
          "CURL_INVALID_SYNTAX",
          "Header must be formatted as \"Name: value\"",
          { statusCode: 400, fieldPath: "headers" },
        );
      }
      rawHeaders.push({
        name: value.slice(0, colonIdx).trim(),
        value: value.slice(colonIdx + 1).trim(),
      });
      return;
    }
    if (flag === "-d" || flag === "--data" || flag === "--data-raw" || flag === "--data-binary") {
      assertNonFileData(flag, value, false);
      dataEntries.push({ value, urlEncode: false, flag });
      return;
    }
    if (flag === "--data-urlencode") {
      assertNonFileData(flag, value, true);
      dataEntries.push({ value, urlEncode: true, flag });
      return;
    }
    if (flag === "-u" || flag === "--user") {
      const colonIdx = value.indexOf(":");
      const username = colonIdx >= 0 ? value.slice(0, colonIdx) : value;
      const password = colonIdx >= 0 ? value.slice(colonIdx + 1) : "";
      recordSecret(rawSecrets, value);
      recordSecret(rawSecrets, password);
      hasBasicUserFlag = true;
      detectedAuth.push({
        type: "basic",
        location: "flag",
        name: flag,
        ...(username ? { username } : {}),
        secretRedacted: true,
      });
      return;
    }
    if (flag === "--url") {
      if (rawUrl !== undefined && rawUrl !== value) {
        throw new CurlImportError(
          "CURL_INVALID_SYNTAX",
          "cURL command must specify only one URL",
          { statusCode: 400, fieldPath: "url" },
        );
      }
      rawUrl = value;
      return;
    }
    if (flag === "-A" || flag === "--user-agent") {
      if (hasHeaderCrlfOrNull(value)) {
        throw new CurlImportError(
          "CURL_INVALID_HEADER",
          "User-Agent header contains invalid control characters",
          { statusCode: 400, fieldPath: "headers" },
        );
      }
      rawHeaders.push({ name: "user-agent", value });
      return;
    }
    if (flag === "-b" || flag === "--cookie") {
      if (isCookieFileValue(value)) {
        rejectFileAccess(flag);
      }
      recordSecret(rawSecrets, value);
      warnings.push({
        code: "PROTECTED_HEADER_STRIPPED",
        message: "Cookie flag value was stripped and is not included in the imported action",
      });
    }
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;

    if (endOfFlags || !token.startsWith("-") || token === "-") {
      if (rawUrl !== undefined) {
        throw new CurlImportError(
          "CURL_INVALID_SYNTAX",
          "cURL command contains multiple URLs or unexpected positional arguments",
          { statusCode: 400, fieldPath: "url" },
        );
      }
      rawUrl = token;
      continue;
    }

    if (token === "--") {
      endOfFlags = true;
      continue;
    }

    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      const attached = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

      if (FILE_ACCESS_LONG_FLAGS.has(flag)) {
        rejectFileAccess(flag);
      }
      if (flag === "--get") {
        if (attached !== undefined) {
          throw new CurlImportError("CURL_INVALID_SYNTAX", "Flag --get does not accept a value", {
            statusCode: 400,
          });
        }
        forceGet = true;
        continue;
      }
      if (flag === "--compressed" || flag === "--silent" || flag === "--show-error" || flag === "--include") {
        if (attached !== undefined) {
          throw new CurlImportError("CURL_INVALID_SYNTAX", `Flag ${flag} does not accept a value`, {
            statusCode: 400,
          });
        }
        continue;
      }
      if (flag === "--location") {
        if (attached !== undefined) {
          throw new CurlImportError("CURL_INVALID_SYNTAX", "Flag --location does not accept a value", {
            statusCode: 400,
          });
        }
        warnings.push({
          code: "LOCATION_FLAG_IGNORED",
          message: "Redirect following (-L/--location) is governed by HTTP tool runtime policy",
        });
        continue;
      }
      if (
        flag === "--request" ||
        flag === "--header" ||
        flag === "--data" ||
        flag === "--data-raw" ||
        flag === "--data-binary" ||
        flag === "--data-urlencode" ||
        flag === "--user" ||
        flag === "--url" ||
        flag === "--user-agent" ||
        flag === "--cookie"
      ) {
        const [val, nextIndex] = takeValue(i, attached, flag);
        i = nextIndex;
        applyValueFlag(flag, val);
        continue;
      }
      throw new CurlImportError(
        "CURL_UNSUPPORTED_FLAG",
        `Unsupported cURL flag: ${redactSecrets(flag)}`,
        { statusCode: 400 },
      );
    }

    // Short flags (single or clustered like -sSL, or attached value like -XPOST).
    const cluster = token.slice(1);
    for (let j = 0; j < cluster.length; j += 1) {
      const shortCh = cluster[j]!;
      const shortFlag = `-${shortCh}`;
      if (FILE_ACCESS_SHORT_FLAGS.has(shortCh)) {
        rejectFileAccess(shortFlag);
      }
      if (BOOLEAN_SHORT_FLAGS.has(shortCh)) {
        if (shortCh === "G") forceGet = true;
        if (shortCh === "L") {
          warnings.push({
            code: "LOCATION_FLAG_IGNORED",
            message: "Redirect following (-L/--location) is governed by HTTP tool runtime policy",
          });
        }
        continue;
      }
      if (VALUE_SHORT_FLAGS.has(shortCh)) {
        const rest = j + 1 < cluster.length ? cluster.slice(j + 1) : undefined;
        const [val, nextIndex] = takeValue(i, rest, shortFlag);
        i = nextIndex;
        applyValueFlag(shortFlag, val);
        break;
      }
      throw new CurlImportError(
        "CURL_UNSUPPORTED_FLAG",
        `Unsupported cURL flag: ${shortFlag}`,
        { statusCode: 400 },
      );
    }
  }

  if (!rawUrl) {
    throw new CurlImportError("CURL_MISSING_URL", "cURL command is missing a target URL", {
      statusCode: 400,
      fieldPath: "url",
    });
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new CurlImportError(
      "HTTP_INVALID_URL",
      "cURL command contains an invalid URL",
      { statusCode: 400, fieldPath: "url" },
    );
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new CurlImportError(
      "HTTP_INVALID_URL",
      "cURL URL must use http or https",
      { statusCode: 400, fieldPath: "url" },
    );
  }
  if (parsedUrl.hash) {
    throw new CurlImportError(
      "HTTP_INVALID_URL",
      "cURL URL must not contain a fragment",
      { statusCode: 400, fieldPath: "url" },
    );
  }

  if (parsedUrl.username || parsedUrl.password) {
    let username: string;
    try {
      username = decodeURIComponent(parsedUrl.username);
    } catch {
      username = parsedUrl.username;
    }
    let password: string;
    try {
      password = decodeURIComponent(parsedUrl.password);
    } catch {
      password = parsedUrl.password;
    }
    recordSecret(rawSecrets, parsedUrl.password);
    recordSecret(rawSecrets, password);
    if (username && password) recordSecret(rawSecrets, `${username}:${password}`);
    detectedAuth.push({
      type: "basic",
      location: "url",
      name: "userinfo",
      ...(username ? { username } : {}),
      secretRedacted: true,
    });
    parsedUrl.username = "";
    parsedUrl.password = "";
  }

  const method: HttpActionMethod =
    explicitMethod ?? (forceGet ? "GET" : dataEntries.length > 0 ? "POST" : "GET");

  // Process headers: detect & strip auth and protected headers.
  const headers: Record<string, string> = {};
  const maskedHeaders: Record<string, string> = {};
  if (hasBasicUserFlag) {
    maskedHeaders["authorization"] = "Basic [REDACTED]";
  }
  let contentTypeHeader = "";

  for (const rawHeader of rawHeaders) {
    const lowerName = rawHeader.name.toLowerCase();
    if (!lowerName) continue;
    if (lowerName === "content-type") {
      contentTypeHeader = rawHeader.value;
    }

    if (lowerName === "authorization") {
      const bearerMatch = rawHeader.value.match(/^Bearer\s+(.+)$/i);
      const basicMatch = rawHeader.value.match(/^Basic\s+(.+)$/i);
      recordSecret(rawSecrets, rawHeader.value);
      if (bearerMatch) {
        recordSecret(rawSecrets, bearerMatch[1]);
        detectedAuth.push({
          type: "bearer",
          location: "header",
          name: "authorization",
          prefix: "Bearer ",
          secretRedacted: true,
        });
        maskedHeaders["authorization"] = "Bearer [REDACTED]";
      } else if (basicMatch) {
        const username = extractBasicUsername(basicMatch[1]!.trim(), rawSecrets);
        detectedAuth.push({
          type: "basic",
          location: "header",
          name: "authorization",
          ...(username ? { username } : {}),
          secretRedacted: true,
        });
        maskedHeaders["authorization"] = "Basic [REDACTED]";
      } else {
        detectedAuth.push({
          type: "custom",
          location: "header",
          name: "authorization",
          secretRedacted: true,
        });
        maskedHeaders["authorization"] = "[REDACTED]";
      }
      continue;
    }

    if (API_KEY_HEADERS.has(lowerName)) {
      recordSecret(rawSecrets, rawHeader.value);
      detectedAuth.push({
        type: "api_key",
        location: "header",
        name: lowerName,
        secretRedacted: true,
      });
      maskedHeaders[lowerName] = "[REDACTED]";
      continue;
    }

    if (PROTECTED_HTTP_HEADERS.has(lowerName)) {
      recordSecret(rawSecrets, rawHeader.value);
      if (lowerName === "proxy-authorization") {
        detectedAuth.push({
          type: "custom",
          location: "header",
          name: lowerName,
          secretRedacted: true,
        });
        maskedHeaders[lowerName] = "[REDACTED]";
      } else {
        warnings.push({
          code: "PROTECTED_HEADER_STRIPPED",
          message: `Protected header "${lowerName}" was stripped from the imported action`,
        });
      }
      continue;
    }

    const safeValue = scrubText(rawHeader.value, rawSecrets);
    headers[lowerName] = safeValue;
    maskedHeaders[lowerName] = safeValue;
  }

  // If -G/--get was passed, fold data entries into queryParams before auth param stripping.
  const collectedQueryPairs: Array<[string, string]> = [];
  for (const [k, v] of parsedUrl.searchParams.entries()) {
    collectedQueryPairs.push([k, v]);
  }
  if (forceGet && dataEntries.length > 0) {
    for (const entry of dataEntries) {
      if (entry.urlEncode) {
        const eqIdx = entry.value.indexOf("=");
        if (eqIdx > 0) {
          collectedQueryPairs.push([entry.value.slice(0, eqIdx), entry.value.slice(eqIdx + 1)]);
        } else if (eqIdx === 0) {
          warnings.push({
            code: "UNNAMED_QUERY_DATA_SKIPPED",
            message: "Skipped unnamed --data-urlencode value",
          });
        } else {
          warnings.push({
            code: "UNNAMED_QUERY_DATA_SKIPPED",
            message: "Skipped unnamed --data-urlencode value",
          });
        }
      } else {
        const params = new URLSearchParams(entry.value);
        for (const [k, v] of params.entries()) {
          collectedQueryPairs.push([k, v]);
        }
      }
    }
  }

  const queryParams: Record<string, string> = {};
  const maskedQueryParams: Record<string, string> = {};
  const maskedUrlParams = new URLSearchParams();
  for (const [key, value] of collectedQueryPairs) {
    if (AUTH_QUERY_PARAMS.has(key.toLowerCase())) {
      recordSecret(rawSecrets, value);
      detectedAuth.push({
        type: "api_key",
        location: "query",
        name: key,
        secretRedacted: true,
      });
      maskedQueryParams[key] = "[REDACTED]";
      maskedUrlParams.set(key, "[REDACTED]");
    } else {
      const safeValue = scrubText(value, rawSecrets);
      queryParams[key] = safeValue;
      maskedQueryParams[key] = safeValue;
      maskedUrlParams.append(key, safeValue);
    }
  }

  const originUrl = `${parsedUrl.origin}${parsedUrl.pathname}`;
  const maskedQueryString = maskedUrlParams.toString();
  const maskedUrl = maskedQueryString ? `${originUrl}?${maskedQueryString}` : originUrl;
  const pathSegments = parsedUrl.pathname
    .split("/")
    .filter((segment) => segment.length > 0);

  // Parse body when not folded into queryParams via -G/--get.
  let bodyMode: "none" | "json" | "form" = "none";
  let bodyFields: Record<string, unknown> = {};
  let maskedBody: Record<string, unknown> | string | undefined;

  if (!forceGet && dataEntries.length > 0) {
    const contentEssence = contentTypeHeader.split(";")[0]!.trim().toLowerCase();
    const isExplicitJson = contentEssence === "application/json" || contentEssence.endsWith("+json");
    const isExplicitForm = contentEssence === "application/x-www-form-urlencoded";
    const anyUrlEncode = dataEntries.some((entry) => entry.urlEncode);
    const joined = dataEntries.map((entry) => entry.value).join("&");

    if (isExplicitForm || (anyUrlEncode && !isExplicitJson)) {
      bodyMode = "form";
      for (const entry of dataEntries) {
        if (entry.urlEncode) {
          const eqIdx = entry.value.indexOf("=");
          if (eqIdx > 0) {
            bodyFields[entry.value.slice(0, eqIdx)] = scrubText(
              entry.value.slice(eqIdx + 1),
              rawSecrets,
            );
          } else {
            warnings.push({
              code: "UNNAMED_FORM_FIELD_SKIPPED",
              message: "Skipped unnamed --data-urlencode form field",
            });
          }
        } else {
          const form = new URLSearchParams(entry.value);
          for (const [k, v] of form.entries()) {
            bodyFields[k] = scrubText(v, rawSecrets);
          }
        }
      }
      maskedBody = { ...bodyFields };
    } else if (isExplicitJson || joined.trimStart().startsWith("{")) {
      const jsonCandidate = dataEntries.length === 1 ? dataEntries[0]!.value : joined;
      try {
        const parsed = JSON.parse(jsonCandidate);
        if (isPlainObject(parsed)) {
          bodyMode = "json";
          bodyFields = scrubUnknownValue(parsed, rawSecrets) as Record<string, unknown>;
          maskedBody = bodyFields;
        } else {
          warnings.push({
            code: "NON_OBJECT_JSON_BODY",
            message: "JSON request body is not an object and could not be mapped to fields",
          });
          maskedBody = scrubText(jsonCandidate, rawSecrets);
        }
      } catch {
        warnings.push({
          code: "INVALID_JSON_BODY",
          message: "Request body could not be parsed as valid JSON",
        });
        maskedBody = scrubText(jsonCandidate, rawSecrets);
      }
    } else {
      bodyMode = "form";
      const form = new URLSearchParams(joined);
      const entries = [...form.entries()];
      if (entries.length > 0 && entries.some(([k]) => k.length > 0)) {
        for (const [k, v] of entries) {
          if (!k) continue;
          bodyFields[k] = scrubText(v, rawSecrets);
        }
        maskedBody = { ...bodyFields };
      } else {
        bodyMode = "none";
        warnings.push({
          code: "UNSTRUCTURED_BODY",
          message: "Request body format could not be mapped to structured fields",
        });
        maskedBody = scrubText(joined, rawSecrets);
      }
    }
  }

  const sanitizedWarnings = warnings.map((warning) => ({
    code: warning.code,
    message: scrubText(warning.message, rawSecrets),
  }));

  return {
    method,
    url: originUrl,
    originUrl,
    pathSegments,
    queryParams,
    headers,
    bodyMode,
    bodyFields,
    detectedAuth,
    maskedRequest: {
      method,
      url: maskedUrl,
      headers: maskedHeaders,
      queryParams: maskedQueryParams,
      bodyMode,
      ...(maskedBody !== undefined ? { body: maskedBody } : {}),
    },
    warnings: sanitizedWarnings,
  };
}

function fieldToJsonSchema(
  field: Omit<HttpActionInputField, "name" | "required">,
): JsonSchema {
  const fieldSchema: JsonSchema = { type: field.type };
  if (field.description !== undefined) fieldSchema.description = field.description;
  if (field.enum !== undefined) fieldSchema.enum = field.enum as JsonPrimitive[];
  if (field.type === "object" && field.properties && field.properties.length > 0) {
    const props: Record<string, JsonSchema> = {};
    const req: string[] = [];
    for (const child of field.properties) {
      props[child.name] = fieldToJsonSchema(child);
      if (child.required) req.push(child.name);
    }
    fieldSchema.properties = props;
    if (req.length > 0) fieldSchema.required = req;
  }
  if (field.type === "array" && field.items) {
    fieldSchema.items = fieldToJsonSchema(field.items);
  }
  return fieldSchema;
}

function buildInputSchema(inputs: HttpActionInputField[]): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const field of inputs) {
    properties[field.name] = fieldToJsonSchema(field);
    if (field.required) required.push(field.name);
  }
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

export async function previewCurlImport(
  input: CurlImportPreviewInput,
): Promise<CurlImportPreviewResult> {
  const parsed = parseCurlCommand(input.command);

  try {
    await validateHttpDestination(parsed.originUrl, {
      ...(input.allowPrivateUrls !== undefined ? { allowPrivateUrls: input.allowPrivateUrls } : {}),
    });
  } catch (error) {
    if (error instanceof HttpToolError) {
      throw new CurlImportError(error.code, error.message, {
        statusCode: 400,
        fieldPath: "url",
      });
    }
    throw error;
  }

  const warnings: CurlImportWarning[] = [...parsed.warnings];
  const inputs: HttpActionInputField[] = [];
  const usedInputNames = new Set<string>();

  const allocateInputName = (preferred: string, prefix: string): string => {
    const base = toSnakeCase(preferred) || toSnakeCase(prefix) || "input";
    if (!usedInputNames.has(base)) {
      usedInputNames.add(base);
      return base;
    }
    let counter = 2;
    while (usedInputNames.has(`${base}_${counter}`)) counter += 1;
    const allocated = `${base}_${counter}`;
    usedInputNames.add(allocated);
    return allocated;
  };

  const remainingSegments: Array<string | null> = [...parsed.pathSegments];
  const templatedSegments: string[] = [...parsed.pathSegments];
  const remainingQueryParams: Record<string, string> = { ...parsed.queryParams };
  const remainingHeaders: Record<string, string> = { ...parsed.headers };
  const remainingBodyFields: Record<string, unknown> = { ...parsed.bodyFields };

  const pathParams: Record<string, HttpActionValueSource> = {};
  const queryParams: Record<string, HttpActionValueSource> = {};
  const headers: Record<string, HttpActionValueSource> = {};
  const bodyFieldsSpec: Record<string, HttpActionValueSource> = {};
  const jsonTemplate: JsonObject = {};

  for (const promotion of input.promoteInputs ?? []) {
    const key = promotion.key;
    if (!key) continue;

    if (promotion.location === "path") {
      let matchIndex = remainingSegments.findIndex((segment) => segment === key);
      if (matchIndex < 0 && /^\d+$/.test(key)) {
        const idx = Number(key);
        if (idx >= 0 && idx < remainingSegments.length && remainingSegments[idx] !== null) {
          matchIndex = idx;
        }
      }
      if (matchIndex < 0) {
        warnings.push({
          code: "PROMOTE_TARGET_NOT_FOUND",
          message: `Path segment "${redactSecrets(key)}" was not found for promotion`,
        });
        continue;
      }
      const fallbackName = suggestPathSegmentName(parsed.pathSegments, matchIndex);
      const inputName = allocateInputName(promotion.inputName ?? fallbackName, "path");
      templatedSegments[matchIndex] = `{${inputName}}`;
      remainingSegments[matchIndex] = null;
      pathParams[inputName] = { source: "input", input: inputName };
      inputs.push({
        name: inputName,
        type: "string",
        required: promotion.required ?? true,
        ...(promotion.description !== undefined
          ? { description: redactSecrets(promotion.description) }
          : {}),
      });
      continue;
    }

    if (promotion.location === "query") {
      if (AUTH_QUERY_PARAMS.has(key.toLowerCase())) {
        warnings.push({
          code: "PROMOTE_AUTH_REJECTED",
          message: `Auth query parameter "${key}" cannot be promoted as a model input`,
        });
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(remainingQueryParams, key)) {
        warnings.push({
          code: "PROMOTE_TARGET_NOT_FOUND",
          message: `Query parameter "${redactSecrets(key)}" was not found for promotion`,
        });
        continue;
      }
      const inputName = allocateInputName(promotion.inputName ?? key, "query");
      delete remainingQueryParams[key];
      queryParams[key] = { source: "input", input: inputName };
      inputs.push({
        name: inputName,
        type: "string",
        required: promotion.required ?? true,
        ...(promotion.description !== undefined
          ? { description: redactSecrets(promotion.description) }
          : {}),
      });
      continue;
    }

    if (promotion.location === "header") {
      const lowerKey = key.toLowerCase();
      if (API_KEY_HEADERS.has(lowerKey) || PROTECTED_HTTP_HEADERS.has(lowerKey)) {
        warnings.push({
          code: "PROMOTE_AUTH_REJECTED",
          message: `Protected or auth header "${lowerKey}" cannot be promoted as a model input`,
        });
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(remainingHeaders, lowerKey)) {
        warnings.push({
          code: "PROMOTE_TARGET_NOT_FOUND",
          message: `Header "${redactSecrets(lowerKey)}" was not found for promotion`,
        });
        continue;
      }
      const inputName = allocateInputName(promotion.inputName ?? lowerKey, "header");
      delete remainingHeaders[lowerKey];
      headers[lowerKey] = { source: "input", input: inputName };
      inputs.push({
        name: inputName,
        type: "string",
        required: promotion.required ?? true,
        ...(promotion.description !== undefined
          ? { description: redactSecrets(promotion.description) }
          : {}),
      });
      continue;
    }

    if (promotion.location === "body") {
      if (!Object.prototype.hasOwnProperty.call(remainingBodyFields, key)) {
        warnings.push({
          code: "PROMOTE_TARGET_NOT_FOUND",
          message: `Body field "${redactSecrets(key)}" was not found for promotion`,
        });
        continue;
      }
      const literalValue = remainingBodyFields[key];
      const fieldType = inferFieldType(literalValue);
      const inputName = allocateInputName(promotion.inputName ?? key, "body");
      delete remainingBodyFields[key];
      bodyFieldsSpec[key] = { source: "input", input: inputName };
      inputs.push({
        name: inputName,
        type: fieldType,
        required: promotion.required ?? true,
        ...(promotion.description !== undefined
          ? { description: redactSecrets(promotion.description) }
          : {}),
      });
    }
  }

  for (const [k, v] of Object.entries(remainingQueryParams)) {
    queryParams[k] = { source: "fixed", value: v };
  }
  for (const [k, v] of Object.entries(remainingHeaders)) {
    headers[k] = { source: "fixed", value: v };
  }

  let body: HttpActionBodySpec = { mode: "none" };
  if (parsed.bodyMode === "json") {
    for (const [k, v] of Object.entries(remainingBodyFields)) {
      if (
        v === null ||
        typeof v === "string" ||
        typeof v === "number" ||
        typeof v === "boolean"
      ) {
        bodyFieldsSpec[k] = { source: "fixed", value: v as JsonPrimitive };
      } else {
        jsonTemplate[k] = v as JsonValue;
      }
    }
    body = {
      mode: "json",
      ...(Object.keys(jsonTemplate).length > 0 ? { template: jsonTemplate } : {}),
      ...(Object.keys(bodyFieldsSpec).length > 0 ? { fields: bodyFieldsSpec } : {}),
    };
  } else if (parsed.bodyMode === "form") {
    for (const [k, v] of Object.entries(remainingBodyFields)) {
      bodyFieldsSpec[k] = { source: "fixed", value: String(v) };
    }
    body = {
      mode: "form",
      fields: bodyFieldsSpec,
    };
  }

  const parsedOrigin = new URL(parsed.originUrl).origin;
  const templatedPath =
    templatedSegments.length > 0 ? `/${templatedSegments.join("/")}` : "/";
  const draftUrl = `${parsedOrigin}${templatedPath}`;

  const defaultName =
    toSnakeCase(
      `${parsed.method}_${parsed.pathSegments.map((seg) => (/^\d+$/.test(seg) ? "id" : seg)).join("_")}`,
    ) || `${parsed.method.toLowerCase()}_request`;
  const actionName = input.name ? toSnakeCase(input.name) || defaultName : defaultName;
  const description = input.description
    ? redactSecrets(input.description.trim())
    : `${parsed.method} ${templatedPath}`;

  const risk = defaultRiskForMethod(parsed.method);
  const requiresApproval = risk !== "read";

  const draft: HttpActionSpec = {
    method: parsed.method,
    pathTemplate: templatedPath,
    inputs,
    ...(Object.keys(pathParams).length > 0 ? { pathParams } : {}),
    ...(Object.keys(queryParams).length > 0 ? { queryParams } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    body,
    source: { kind: "curl" },
  };

  const remainingPathLiterals: CurlPathLiteral[] = [];
  for (let i = 0; i < remainingSegments.length; i += 1) {
    const value = remainingSegments[i];
    if (value === null || value === undefined) continue;
    remainingPathLiterals.push({
      index: i,
      value,
      suggestedName: suggestPathSegmentName(parsed.pathSegments, i),
    });
  }

  return {
    name: actionName,
    description,
    url: draftUrl,
    draft,
    inputSchema: buildInputSchema(inputs),
    risk,
    requiresApproval,
    detectedAuth: parsed.detectedAuth,
    maskedRequest: parsed.maskedRequest,
    remainingLiterals: {
      pathSegments: remainingPathLiterals,
      queryParams: remainingQueryParams,
      headers: remainingHeaders,
      bodyFields: remainingBodyFields,
    },
    warnings,
  };
}
