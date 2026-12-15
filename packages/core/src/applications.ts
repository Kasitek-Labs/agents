import { createHash } from "node:crypto";
import type {
  ApplicationError,
  ApplicationManifest,
} from "../../contracts/src/types.js";

export type { ApplicationError, ApplicationManifest };

const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const SECRET_KEY_PATTERN =
  /^(?:api_?key|access_?token|refresh_?token|token|secret|password|passwd|authorization|cookie|client_?secret|private_?key|credential|credentials|authToken|signingSecret)$/i;
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bsk_[A-Za-z0-9_-]{6,}\b/,
  /Bearer\s+[A-Za-z0-9._~+/=-]+/,
  /\bgh[pousr]_[A-Za-z0-9_]{10,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAKIA[A-Z0-9]{16}\b/,
];
const EXECUTABLE_KEYS = new Set([
  "code",
  "script",
  "scripts",
  "command",
  "shell",
  "exec",
  "executable",
  "handler",
  "entrypoint",
  "eval",
  "function",
]);
const EFFECTS = new Set(["read", "write", "destructive", "external", "financial", "admin"]);
const IDENTITY_MODES = new Set(["delegated-user", "service"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Canonical JSON (sorted keys) used for manifest digests. */
export function canonicalManifestJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalManifestJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalManifestJson(record[key])}`).join(",")}}`;
}

export function applicationDigest(manifest: unknown): string {
  return createHash("sha256").update(canonicalManifestJson(manifest)).digest("hex");
}

function scanForSecretsAndExecutables(
  value: unknown,
  path: string,
  errors: ApplicationError[],
): void {
  if (typeof value === "string") {
    if (SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value))) {
      errors.push({
        path,
        code: "EMBEDDED_SECRET",
        message: "Manifest values must not contain secret material.",
      });
    }
    if (/^(?:javascript|data:text\/javascript):/i.test(value)) {
      errors.push({
        path,
        code: "EXECUTABLE_PAYLOAD",
        message: "Manifest values must not contain executable payloads.",
      });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanForSecretsAndExecutables(item, `${path}/${index}`, errors));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    const childPath = `${path}/${key}`;
    if (EXECUTABLE_KEYS.has(key.toLowerCase())) {
      errors.push({
        path: childPath,
        code: "EXECUTABLE_PAYLOAD",
        message: `Field "${key}" would embed executable payloads; manifests are data only.`,
      });
      continue;
    }
    if (SECRET_KEY_PATTERN.test(key) && typeof entry === "string" && entry.length > 0) {
      errors.push({
        path: childPath,
        code: "EMBEDDED_SECRET",
        message: `Field "${key}" must not contain secret material; supply credentials through an environment connection.`,
      });
      continue;
    }
    scanForSecretsAndExecutables(entry, childPath, errors);
  }
}

function requireStringList(
  manifest: Record<string, unknown>,
  field: string,
  errors: ApplicationError[],
): void {
  const value = manifest[field];
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    errors.push({
      path: `/${field}`,
      code: "INVALID_TYPE",
      message: `${field} must be an array of strings.`,
    });
  }
}

/** Scan any JSON value for embedded secrets/executable payloads (shared with portable definitions). */
export function findEmbeddedSecrets(value: unknown): ApplicationError[] {
  const errors: ApplicationError[] = [];
  scanForSecretsAndExecutables(value, "", errors);
  return errors;
}

/**
 * Validate a manifest completely before anything is persisted. Every
 * referenced schema must be defined in the bundled `schemas` map, names must
 * be unique per section, and no secret or executable material may appear
 * anywhere in the document.
 */
export function validateApplicationManifest(
  input: unknown,
): { valid: boolean; errors: ApplicationError[]; manifest?: ApplicationManifest; digest?: string } {
  const errors: ApplicationError[] = [];
  if (!isRecord(input)) {
    return {
      valid: false,
      errors: [{ path: "/", code: "INVALID_TYPE", message: "Manifest must be an object." }],
    };
  }
  const manifest = input as Record<string, unknown>;

  if (manifest.kind !== "Application") {
    errors.push({ path: "/kind", code: "INVALID_KIND", message: 'kind must be "Application".' });
  }
  if (typeof manifest.name !== "string" || !NAME_PATTERN.test(manifest.name)) {
    errors.push({
      path: "/name",
      code: "INVALID_NAME",
      message: "name must start with a letter and contain only lowercase letters, digits, '_' or '-'.",
    });
  }
  if (typeof manifest.version !== "string" || !VERSION_PATTERN.test(manifest.version)) {
    errors.push({
      path: "/version",
      code: "INVALID_VERSION",
      message: "version must be a semantic version such as 1.0.0.",
    });
  }
  if (manifest.title !== undefined && typeof manifest.title !== "string") {
    errors.push({ path: "/title", code: "INVALID_TYPE", message: "title must be a string." });
  }
  if (manifest.description !== undefined && typeof manifest.description !== "string") {
    errors.push({ path: "/description", code: "INVALID_TYPE", message: "description must be a string." });
  }
  if (manifest.connection !== undefined && typeof manifest.connection !== "string") {
    errors.push({
      path: "/connection",
      code: "INVALID_CONNECTION",
      message: "connection must be a connection reference name, never endpoint configuration or secrets.",
    });
  }
  if (Array.isArray(manifest.identityModes)) {
    manifest.identityModes.forEach((mode, index) => {
      if (typeof mode !== "string" || !IDENTITY_MODES.has(mode)) {
        errors.push({
          path: `/identityModes/${index}`,
          code: "INVALID_IDENTITY_MODE",
          message: "identityModes entries must be delegated-user or service.",
        });
      }
    });
  } else if (manifest.identityModes !== undefined) {
    errors.push({
      path: "/identityModes",
      code: "INVALID_TYPE",
      message: "identityModes must be an array.",
    });
  }
  requireStringList(manifest, "events", errors);

  const schemas = isRecord(manifest.schemas) ? manifest.schemas : undefined;
  if (manifest.schemas !== undefined && !schemas) {
    errors.push({ path: "/schemas", code: "INVALID_TYPE", message: "schemas must be an object." });
  }
  const schemaExists = (ref: unknown): boolean =>
    typeof ref === "string" && schemas !== undefined && Object.hasOwn(schemas, ref);

  const checkNames = (section: string, entries: unknown, pattern: RegExp = NAME_PATTERN) => {
    if (entries === undefined) return [] as Record<string, unknown>[];
    if (!Array.isArray(entries)) {
      errors.push({ path: `/${section}`, code: "INVALID_TYPE", message: `${section} must be an array.` });
      return [] as Record<string, unknown>[];
    }
    const seen = new Map<string, number>();
    const records: Record<string, unknown>[] = [];
    entries.forEach((entry, index) => {
      if (!isRecord(entry)) {
        errors.push({
          path: `/${section}/${index}`,
          code: "INVALID_TYPE",
          message: `${section} entries must be objects.`,
        });
        return;
      }
      records.push(entry);
      const name = entry.name;
      if (typeof name !== "string" || !pattern.test(name)) {
        errors.push({
          path: `/${section}/${index}/name`,
          code: "INVALID_NAME",
          message: "Entry name must start with a letter and contain only letters, digits, '_' or '-'.",
        });
        return;
      }
      const previous = seen.get(name);
      if (previous !== undefined) {
        errors.push({
          path: `/${section}/${index}/name`,
          code: "DUPLICATE_NAME",
          message: `Duplicate ${section} name "${name}" (first defined at index ${previous}).`,
        });
      } else {
        seen.set(name, index);
      }
    });
    return records;
  };

  const checkSchemaRef = (section: string, index: number, field: string, ref: unknown) => {
    if (typeof ref !== "string" || !ref) {
      errors.push({
        path: `/${section}/${index}/${field}`,
        code: "UNKNOWN_SCHEMA",
        message: `${field} must reference a schema defined in the manifest schemas map.`,
      });
    } else if (!schemaExists(ref)) {
      errors.push({
        path: `/${section}/${index}/${field}`,
        code: "UNKNOWN_SCHEMA",
        message: `Unknown schema reference "${ref}".`,
      });
    }
  };

  checkNames("tools", manifest.tools).forEach((tool, index) => {
    if (tool.transport !== "mcp" && tool.transport !== "http") {
      errors.push({
        path: `/tools/${index}/transport`,
        code: "INVALID_TRANSPORT",
        message: "transport must be mcp or http.",
      });
    }
    checkSchemaRef("tools", index, "input", tool.input);
    checkSchemaRef("tools", index, "output", tool.output);
    if (typeof tool.effect !== "string" || !EFFECTS.has(tool.effect)) {
      errors.push({
        path: `/tools/${index}/effect`,
        code: "INVALID_EFFECT",
        message: `effect must be one of ${[...EFFECTS].join(", ")}.`,
      });
    }
    if (tool.retry !== undefined) {
      const retry = tool.retry;
      const retryOk =
        retry === "deduplicated" ||
        retry === "manual" ||
        retry === "none" ||
        (isRecord(retry) && typeof retry.mode === "string");
      if (!retryOk) {
        errors.push({
          path: `/tools/${index}/retry`,
          code: "INVALID_RETRY",
          message: "retry must be deduplicated, manual, none, or an object with a mode.",
        });
      }
    }
  });
  checkNames("clientTools", manifest.clientTools).forEach((tool, index) => {
    checkSchemaRef("clientTools", index, "input", tool.input);
    if (tool.output !== undefined) checkSchemaRef("clientTools", index, "output", tool.output);
  });
  checkNames("components", manifest.components, /^[A-Za-z][A-Za-z0-9_-]{0,63}$/).forEach((component, index) => {
    checkSchemaRef("components", index, "props", component.props);
    checkSchemaRef("components", index, "response", component.response);
  });

  scanForSecretsAndExecutables(manifest, "", errors);

  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    manifest: manifest as unknown as ApplicationManifest,
    digest: applicationDigest(manifest),
  };
}
