import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { ApplicationManifest } from "../../contracts/src/types.js";
import type { Database } from "../../db/src/db.js";
import {
  derivedPermissions,
  toPortableDefinition,
  validatePortableDefinition,
  type PortableAgentDefinition,
} from "./agent-definition.js";
import {
  canonicalManifestJson,
  findEmbeddedSecrets,
  validateApplicationManifest,
} from "./applications.js";
import {
  validateWorkflowDefinition,
  workflowDefinitionDigest,
  type WorkflowDefinition,
} from "./workflows/contract.js";

/**
 * Portable integration packages (AGT-57).
 *
 * A package is a declarative bundle: an application manifest + schema
 * references, optional workflow, UI contracts, portable agent definitions
 * and setup instructions. It never contains runnable third-party code,
 * tenant data, live credentials or inherited grants. Installation binds the
 * package to the destination tenant's own connections, explicitly accepted
 * tools and explicitly accepted declared permissions.
 */
export const INTEGRATION_PACKAGE_SCHEMA_VERSION = "1.0" as const;

export interface IntegrationPackageConnection {
  ref: string;
  kind: "http" | "mcp";
  description?: string;
}

export interface IntegrationPackageToolBinding {
  tool: string;
  connection: string;
  path?: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
}

export interface IntegrationPackageSetup {
  instructions: string;
  connections: IntegrationPackageConnection[];
  toolBindings: IntegrationPackageToolBinding[];
}

export interface IntegrationPackageUiContracts {
  components: unknown[];
  clientTools: unknown[];
  events: string[];
  stateKeys?: Array<{ key: string; versions?: number[] }>;
}

export interface IntegrationPackage {
  schemaVersion: typeof INTEGRATION_PACKAGE_SCHEMA_VERSION;
  kind: "IntegrationPackage";
  name: string;
  version: string;
  title?: string;
  description?: string;
  manifest: ApplicationManifest;
  workflow?: WorkflowDefinition;
  uiContracts: IntegrationPackageUiContracts;
  agents?: PortableAgentDefinition[];
  setup: IntegrationPackageSetup;
}

export interface IntegrationPackageIssue {
  path: string;
  code: string;
  message: string;
  severity?: "error" | "warning";
}

export class IntegrationPackageError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;
  readonly fieldPath?: string;

  constructor(
    status: number,
    code: string,
    message: string,
    options: { details?: Record<string, unknown>; fieldPath?: string } = {},
  ) {
    super(message);
    this.name = "IntegrationPackageError";
    this.status = status;
    this.code = code;
    if (options.details !== undefined) this.details = options.details;
    if (options.fieldPath !== undefined) this.fieldPath = options.fieldPath;
  }
}

export interface IntegrationPackageScope {
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  legacyDefault: boolean;
}

const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const CONNECTION_REF_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const MAX_PACKAGE_BYTES = 2_000_000;

const TOP_LEVEL_KEYS = new Set([
  "schemaVersion",
  "kind",
  "name",
  "version",
  "title",
  "description",
  "manifest",
  "workflow",
  "uiContracts",
  "agents",
  "setup",
]);

const SETUP_KEYS = new Set(["instructions", "connections", "toolBindings"]);
const UI_CONTRACT_KEYS = new Set(["components", "clientTools", "events", "stateKeys"]);
const FORBIDDEN_LEAK_KEYS = new Set([
  "tenantid",
  "tenant_id",
  "principalid",
  "principal_id",
  "toolids",
  "tool_ids",
  "connectionid",
  "connection_id",
  "secretrefid",
  "secret_ref_id",
  "authsecretrefid",
  "grants",
  "credentialversion",
  "credential_version",
  "apikey",
  "api_key",
  "accesstoken",
  "access_token",
  "refreshtoken",
  "refresh_token",
  "password",
  "passwd",
  "secret",
  "token",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalManifestJson(value)).digest("hex");
}

function scopeClause(alias: string, start: number): string {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${col("tenant_id")} = $${start} and ((${col("project_id")} = $${start + 1} and ${col("environment_id")} = $${start + 2}) or ($${start + 3}::boolean and ${col("project_id")} is null and ${col("environment_id")} is null)))`;
}

function allDeclaredPermissions(pkg: IntegrationPackage): string[] {
  const permissions = new Set<string>();
  for (const agent of pkg.agents ?? []) {
    for (const permission of agent.declaredPermissions) permissions.add(permission);
  }
  return [...permissions].sort();
}

function normalizePackage(pkg: IntegrationPackage): IntegrationPackage {
  return {
    ...pkg,
    uiContracts: {
      components: [...(pkg.uiContracts.components ?? [])],
      clientTools: [...(pkg.uiContracts.clientTools ?? [])],
      events: [...(pkg.uiContracts.events ?? [])],
      ...(pkg.uiContracts.stateKeys
        ? { stateKeys: pkg.uiContracts.stateKeys.map((entry) => ({ ...entry })) }
        : {}),
    },
    ...(pkg.agents
      ? {
          agents: [...pkg.agents]
            .map((agent) => ({
              ...agent,
              declaredPermissions: [...agent.declaredPermissions].sort(),
            }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        }
      : {}),
    setup: {
      ...pkg.setup,
      connections: [...pkg.setup.connections].sort((a, b) => a.ref.localeCompare(b.ref)),
      toolBindings: [...pkg.setup.toolBindings].sort((a, b) => a.tool.localeCompare(b.tool)),
    },
  };
}

function scanLeaks(value: unknown, path: string, issues: IntegrationPackageIssue[]): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => scanLeaks(entry, `${path}/${index}`, issues));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9_]/g, "");
    if (FORBIDDEN_LEAK_KEYS.has(key.toLowerCase()) || FORBIDDEN_LEAK_KEYS.has(normalized)) {
      issues.push({
        path: `${path}/${key}`,
        code: "PACKAGE_LEAK",
        message: `field "${key}" is tenant/local state or an inherited grant; packages carry only logical references and declared requirements`,
      });
      continue;
    }
    scanLeaks(entry, `${path}/${key}`, issues);
  }
}

export function integrationPackageDigest(input: unknown): string {
  return sha256(input);
}

/**
 * Strict package validation. Unknown top-level/setup/UI keys, embedded
 * secrets or executable material, tenant/local ids, inherited grants, schema
 * references that do not resolve, and mismatched UI contracts all fail closed.
 */
export function validateIntegrationPackage(raw: unknown): {
  valid: boolean;
  errors: IntegrationPackageIssue[];
  package?: IntegrationPackage;
  digest?: string;
} {
  const errors: IntegrationPackageIssue[] = [];
  const fail = (path: string, code: string, message: string) =>
    errors.push({ path, code, message, severity: "error" });
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ path: "/", code: "INVALID_TYPE", message: "package must be an object", severity: "error" }],
    };
  }
  if (Buffer.byteLength(JSON.stringify(raw), "utf8") > MAX_PACKAGE_BYTES) {
    fail("/", "PACKAGE_TOO_LARGE", `package exceeds ${MAX_PACKAGE_BYTES} bytes`);
  }
  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      fail(`/${key}`, "UNSUPPORTED_FIELD", `unsupported package field "${key}"`);
    }
  }
  if (raw.schemaVersion !== INTEGRATION_PACKAGE_SCHEMA_VERSION) {
    fail("/schemaVersion", "UNSUPPORTED_SCHEMA_VERSION", `schemaVersion must be "${INTEGRATION_PACKAGE_SCHEMA_VERSION}"`);
  }
  if (raw.kind !== "IntegrationPackage") {
    fail("/kind", "UNSUPPORTED_KIND", 'kind must be "IntegrationPackage"');
  }
  if (typeof raw.name !== "string" || !NAME_PATTERN.test(raw.name)) {
    fail("/name", "INVALID_NAME", "name must be a logical slug");
  }
  if (typeof raw.version !== "string" || !VERSION_PATTERN.test(raw.version)) {
    fail("/version", "INVALID_VERSION", "version must be a semantic version such as 1.0.0");
  }
  if (raw.title !== undefined && typeof raw.title !== "string") {
    fail("/title", "INVALID_TYPE", "title must be a string");
  }
  if (raw.description !== undefined && typeof raw.description !== "string") {
    fail("/description", "INVALID_TYPE", "description must be a string");
  }

  const manifestResult = validateApplicationManifest(raw.manifest);
  if (!manifestResult.valid || !manifestResult.manifest) {
    for (const issue of manifestResult.errors) {
      fail(`/manifest${issue.path === "/" ? "" : issue.path}`, issue.code, issue.message);
    }
  }
  const manifest = manifestResult.manifest as ApplicationManifest | undefined;
  if (manifest && raw.version !== manifest.version) {
    fail("/version", "VERSION_MISMATCH", "package.version must match manifest.version");
  }

  const manifestTools = new Map(
    ((manifest?.tools ?? []) as Array<{ name: string; transport: string; input: string; output: string; effect: string }>).map(
      (tool) => [tool.name, tool],
    ),
  );

  if (raw.uiContracts === undefined) {
    fail("/uiContracts", "MISSING_UI_CONTRACTS", "uiContracts must be provided with components, clientTools and events");
  } else if (!isRecord(raw.uiContracts)) {
    fail("/uiContracts", "INVALID_TYPE", "uiContracts must be an object");
  } else {
    const contracts = raw.uiContracts;
    for (const key of Object.keys(contracts)) {
      if (!UI_CONTRACT_KEYS.has(key)) {
        fail(`/uiContracts/${key}`, "UNSUPPORTED_FIELD", `unsupported uiContracts field "${key}"`);
      }
    }
    if (!Array.isArray(contracts.components)) fail("/uiContracts/components", "INVALID_TYPE", "components must be an array");
    if (!Array.isArray(contracts.clientTools)) fail("/uiContracts/clientTools", "INVALID_TYPE", "clientTools must be an array");
    if (!Array.isArray(contracts.events) || contracts.events.some((entry) => typeof entry !== "string")) {
      fail("/uiContracts/events", "INVALID_TYPE", "events must be an array of strings");
    }
    if (manifest) {
      const expected = {
        components: manifest.components ?? [],
        clientTools: manifest.clientTools ?? [],
        events: manifest.events ?? [],
      };
      for (const key of ["components", "clientTools", "events"] as const) {
        if (contracts[key] !== undefined && canonicalManifestJson(contracts[key]) !== canonicalManifestJson(expected[key])) {
          fail(`/uiContracts/${key}`, "UI_CONTRACT_MISMATCH", `uiContracts.${key} must match the manifest ${key} declarations`);
        }
      }
    }
    if (contracts.stateKeys !== undefined) {
      if (!Array.isArray(contracts.stateKeys)) {
        fail("/uiContracts/stateKeys", "INVALID_TYPE", "stateKeys must be an array");
      } else {
        (contracts.stateKeys as unknown[]).forEach((entry, index) => {
          if (!isRecord(entry) || typeof entry.key !== "string" || !entry.key.trim()) {
            fail(`/uiContracts/stateKeys/${index}`, "INVALID_TYPE", "stateKeys entries require a key");
          } else if (entry.versions !== undefined) {
            if (
              !Array.isArray(entry.versions) ||
              entry.versions.some((value) => typeof value !== "number" || !Number.isInteger(value) || value < 1)
            ) {
              fail(`/uiContracts/stateKeys/${index}/versions`, "INVALID_TYPE", "versions must be positive integers");
            }
          }
        });
      }
    }
  }

  if (raw.workflow !== undefined) {
    const workflowValidation = validateWorkflowDefinition(raw.workflow, {
      knownTools: new Set(manifestTools.keys()),
    });
    if (!workflowValidation.valid) {
      for (const diagnostic of workflowValidation.diagnostics) {
        fail(`/workflow${diagnostic.path}`, diagnostic.code, diagnostic.message);
      }
    }
  }

  const agentNames = new Set<string>();
  if (raw.agents !== undefined) {
    if (!Array.isArray(raw.agents)) {
      fail("/agents", "INVALID_TYPE", "agents must be an array");
    } else {
      raw.agents.forEach((agent, index) => {
        const validation = validatePortableDefinition(agent);
        if (!validation.valid || !validation.definition) {
          for (const issue of validation.issues) {
            fail(`/agents/${index}${issue.path}`, issue.code, issue.message);
          }
          return;
        }
        const name = validation.definition.name;
        if (agentNames.has(name)) {
          fail(`/agents/${index}/name`, "DUPLICATE_AGENT", `duplicate agent "${name}"`);
        }
        agentNames.add(name);
        for (const [refIndex, ref] of (validation.definition.config.toolRefs ?? []).entries()) {
          if (!manifestTools.has(ref)) {
            fail(
              `/agents/${index}/config/toolRefs/${refIndex}`,
              "UNRESOLVED_TOOL_REF",
              `agent toolRef "${ref}" is not declared in the package manifest`,
            );
          }
        }
      });
    }
  }

  if (raw.setup === undefined) {
    fail("/setup", "MISSING_SETUP", "setup.instructions, setup.connections and setup.toolBindings are required");
  } else if (!isRecord(raw.setup)) {
    fail("/setup", "INVALID_TYPE", "setup must be an object");
  } else {
    const setup = raw.setup;
    for (const key of Object.keys(setup)) {
      if (!SETUP_KEYS.has(key)) {
        fail(`/setup/${key}`, "UNSUPPORTED_FIELD", `unsupported setup field "${key}"`);
      }
    }
    if (typeof setup.instructions !== "string" || !setup.instructions.trim()) {
      fail("/setup/instructions", "MISSING_INSTRUCTIONS", "setup.instructions must be non-empty text");
    }
    const connectionRefs = new Set<string>();
    const connectionKinds = new Map<string, string>();
    if (!Array.isArray(setup.connections) || setup.connections.length === 0) {
      fail("/setup/connections", "MISSING_CONNECTIONS", "setup.connections must list at least one connection reference");
    } else {
      setup.connections.forEach((entry, index) => {
        if (!isRecord(entry)) {
          fail(`/setup/connections/${index}`, "INVALID_TYPE", "connection entries must be objects");
          return;
        }
        for (const key of Object.keys(entry)) {
          if (!["ref", "kind", "description"].includes(key)) {
            fail(`/setup/connections/${index}/${key}`, "UNSUPPORTED_FIELD", `unsupported connection field "${key}"`);
          }
        }
        if (typeof entry.ref !== "string" || !CONNECTION_REF_PATTERN.test(entry.ref)) {
          fail(`/setup/connections/${index}/ref`, "INVALID_NAME", "connection ref must be a logical slug");
        } else if (connectionRefs.has(entry.ref)) {
          fail(`/setup/connections/${index}/ref`, "DUPLICATE_NAME", `duplicate connection ref "${entry.ref}"`);
        } else {
          connectionRefs.add(entry.ref);
          if (entry.kind !== "http" && entry.kind !== "mcp") {
            fail(`/setup/connections/${index}/kind`, "INVALID_KIND", "connection kind must be http or mcp");
          } else {
            connectionKinds.set(entry.ref, entry.kind);
          }
        }
        if (entry.description !== undefined && typeof entry.description !== "string") {
          fail(`/setup/connections/${index}/description`, "INVALID_TYPE", "description must be a string");
        }
      });
    }
    if (manifest?.connection !== undefined) {
      if (typeof manifest.connection !== "string" || !connectionRefs.has(manifest.connection)) {
        fail("/manifest/connection", "UNKNOWN_CONNECTION_REF", "manifest.connection must reference a setup.connections ref");
      }
    }
    const boundTools = new Set<string>();
    if (!Array.isArray(setup.toolBindings)) {
      fail("/setup/toolBindings", "INVALID_TYPE", "setup.toolBindings must be an array");
    } else {
      setup.toolBindings.forEach((entry, index) => {
        if (!isRecord(entry)) {
          fail(`/setup/toolBindings/${index}`, "INVALID_TYPE", "toolBindings entries must be objects");
          return;
        }
        for (const key of Object.keys(entry)) {
          if (!["tool", "connection", "path", "method"].includes(key)) {
            fail(`/setup/toolBindings/${index}/${key}`, "UNSUPPORTED_FIELD", `unsupported tool binding field "${key}"`);
          }
        }
        if (typeof entry.tool !== "string" || !manifestTools.has(entry.tool)) {
          fail(`/setup/toolBindings/${index}/tool`, "UNKNOWN_TOOL", `tool binding references unknown manifest tool "${String(entry.tool ?? "")}"`);
        } else if (boundTools.has(entry.tool)) {
          fail(`/setup/toolBindings/${index}/tool`, "DUPLICATE_NAME", `duplicate tool binding for "${entry.tool}"`);
        } else {
          boundTools.add(entry.tool);
        }
        if (typeof entry.connection !== "string" || !connectionRefs.has(entry.connection)) {
          fail(`/setup/toolBindings/${index}/connection`, "UNKNOWN_CONNECTION_REF", "tool binding must reference a setup connection ref");
        }
        const tool = typeof entry.tool === "string" ? manifestTools.get(entry.tool) : undefined;
        if (tool?.transport === "http") {
          if (typeof entry.path !== "string" || !entry.path.startsWith("/") || entry.path.startsWith("//")) {
            fail(`/setup/toolBindings/${index}/path`, "INVALID_PATH", "HTTP tool bindings require a relative path starting with /");
          }
        } else if (entry.path !== undefined && (typeof entry.path !== "string" || !entry.path.startsWith("/"))) {
          fail(`/setup/toolBindings/${index}/path`, "INVALID_PATH", "path must be relative and start with /");
        }
        if (
          entry.method !== undefined &&
          !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(String(entry.method))
        ) {
          fail(`/setup/toolBindings/${index}/method`, "INVALID_METHOD", "method must be GET, POST, PUT, PATCH or DELETE");
        }
      });
      for (const name of manifestTools.keys()) {
        if (!boundTools.has(name)) {
          fail("/setup/toolBindings", "MISSING_TOOL_BINDING", `manifest tool "${name}" has no setup.toolBindings entry`);
        }
      }
    }
  }

  for (const issue of findEmbeddedSecrets(raw)) {
    fail(issue.path, issue.code, issue.message);
  }
  scanLeaks(raw, "", errors);

  if (errors.length > 0) return { valid: false, errors };
  const pkg = normalizePackage(raw as unknown as IntegrationPackage);
  return {
    valid: true,
    errors: [],
    package: pkg,
    digest: integrationPackageDigest(pkg),
  };
}

function requireValidPackage(raw: unknown): { package: IntegrationPackage; digest: string } {
  const validated = validateIntegrationPackage(raw);
  if (!validated.valid || !validated.package || !validated.digest) {
    throw new IntegrationPackageError(400, "INVALID_INTEGRATION_PACKAGE", "integration package is invalid", {
      details: { issues: validated.errors },
      fieldPath: validated.errors[0]?.path,
    });
  }
  return { package: validated.package, digest: validated.digest };
}

/* -------------------------------------------------------------------------- */
/* Schema compatibility and reviewable diff (AGT-57)                          */
/* -------------------------------------------------------------------------- */

export interface SchemaCompatibilityIssue {
  path: string;
  code: string;
  severity: "breaking" | "review";
  message: string;
}

export function schemaCompatibility(
  previous: unknown,
  next: unknown,
  path = "/",
): { status: "compatible" | "review" | "breaking"; issues: SchemaCompatibilityIssue[] } {
  const issues: SchemaCompatibilityIssue[] = [];
  const walk = (oldValue: unknown, newValue: unknown, currentPath: string): void => {
    if (canonicalManifestJson(oldValue) === canonicalManifestJson(newValue)) return;
    if (!isRecord(oldValue) || !isRecord(newValue)) {
      issues.push({
        path: currentPath,
        code: "SCHEMA_CHANGED",
        severity: "breaking",
        message: "schema shape changed incompatibly",
      });
      return;
    }
    const oldType = oldValue.type;
    const newType = newValue.type;
    if (canonicalManifestJson(oldType) !== canonicalManifestJson(newType)) {
      issues.push({
        path: `${currentPath}/type`,
        code: "TYPE_CHANGED",
        severity: "breaking",
        message: `type changed from ${JSON.stringify(oldType)} to ${JSON.stringify(newType)}`,
      });
    }
    if (Array.isArray(oldValue.enum) && Array.isArray(newValue.enum)) {
      const oldEnum = oldValue.enum as unknown[];
      const newEnum = newValue.enum as unknown[];
      const removed = oldEnum.filter(
        (entry) => !newEnum.some((candidate) => canonicalManifestJson(candidate) === canonicalManifestJson(entry)),
      );
      if (removed.length > 0) {
        issues.push({
          path: `${currentPath}/enum`,
          code: "ENUM_NARROWED",
          severity: "breaking",
          message: `enum values removed: ${removed.map((entry) => JSON.stringify(entry)).join(", ")}`,
        });
      }
      const added = newEnum.filter(
        (entry) => !oldEnum.some((candidate) => canonicalManifestJson(candidate) === canonicalManifestJson(entry)),
      );
      if (added.length > 0) {
        issues.push({
          path: `${currentPath}/enum`,
          code: "ENUM_WIDENED",
          severity: "review",
          message: "enum gained additional values",
        });
      }
    } else if (canonicalManifestJson(oldValue.enum) !== canonicalManifestJson(newValue.enum)) {
      issues.push({
        path: `${currentPath}/enum`,
        code: "ENUM_CHANGED",
        severity: "breaking",
        message: "enum constraint changed",
      });
    }
    const oldRequired = new Set(Array.isArray(oldValue.required) ? oldValue.required : []);
    const newRequired = new Set(Array.isArray(newValue.required) ? newValue.required : []);
    for (const field of newRequired) {
      if (!oldRequired.has(field)) {
        issues.push({
          path: `${currentPath}/required/${String(field)}`,
          code: "REQUIRED_FIELD_ADDED",
          severity: "breaking",
          message: `new required field "${String(field)}" breaks existing payloads`,
        });
      }
    }
    for (const field of oldRequired) {
      if (!newRequired.has(field)) {
        issues.push({
          path: `${currentPath}/required/${String(field)}`,
          code: "REQUIRED_FIELD_REMOVED",
          severity: "review",
          message: `required field "${String(field)}" became optional`,
        });
      }
    }
    const oldProps = isRecord(oldValue.properties) ? oldValue.properties : {};
    const newProps = isRecord(newValue.properties) ? newValue.properties : {};
    for (const key of Object.keys(oldProps)) {
      if (!(key in newProps)) {
        issues.push({
          path: `${currentPath}/properties/${key}`,
          code: "PROPERTY_REMOVED",
          severity: "breaking",
          message: `schema property "${key}" was removed`,
        });
      } else {
        walk(oldProps[key], newProps[key], `${currentPath}/properties/${key}`);
      }
    }
    for (const key of Object.keys(newProps)) {
      if (!(key in oldProps)) {
        issues.push({
          path: `${currentPath}/properties/${key}`,
          code: "PROPERTY_ADDED",
          severity: "review",
          message: `optional property "${key}" was added`,
        });
      }
    }
    if (oldValue.items !== undefined || newValue.items !== undefined) {
      if (oldValue.items === undefined || newValue.items === undefined) {
        issues.push({
          path: `${currentPath}/items`,
          code: "ITEMS_CHANGED",
          severity: "breaking",
          message: "array items schema was added or removed",
        });
      } else {
        walk(oldValue.items, newValue.items, `${currentPath}/items`);
      }
    }
    if (
      oldValue.additionalProperties !== false &&
      newValue.additionalProperties === false
    ) {
      issues.push({
        path: `${currentPath}/additionalProperties`,
        code: "ADDITIONAL_PROPERTIES_CLOSED",
        severity: "breaking",
        message: "additionalProperties became false",
      });
    }
  };
  walk(previous, next, path);
  const status = issues.some((issue) => issue.severity === "breaking")
    ? "breaking"
    : issues.length > 0
      ? "review"
      : "compatible";
  return { status, issues };
}

export interface IntegrationPackageDiffEntry {
  path: string;
  kind: "added" | "removed" | "changed";
  summary: string;
  severity: "breaking" | "review" | "info";
}

export interface IntegrationPackageDiff {
  entries: IntegrationPackageDiffEntry[];
  breaking: boolean;
  newTools: string[];
  removedTools: string[];
  schemaIssues: SchemaCompatibilityIssue[];
  blockers: IntegrationPackageIssue[];
  addedPermissions: string[];
  requiredPermissions: string[];
}

function toolDigest(pkg: IntegrationPackage, toolName: string): string {
  return sha256({
    tool: (pkg.manifest.tools ?? []).find((entry) => entry.name === toolName) ?? null,
    binding: pkg.setup.toolBindings.find((entry) => entry.tool === toolName) ?? null,
  });
}

export function diffIntegrationPackages(
  current: IntegrationPackage | null,
  next: IntegrationPackage,
): IntegrationPackageDiff {
  const entries: IntegrationPackageDiffEntry[] = [];
  const blockers: IntegrationPackageIssue[] = [];
  const schemaIssues: SchemaCompatibilityIssue[] = [];
  const currentTools = new Map((current?.manifest.tools ?? []).map((tool) => [tool.name, tool]));
  const nextTools = new Map((next.manifest.tools ?? []).map((tool) => [tool.name, tool]));
  const newTools: string[] = [];
  const removedTools: string[] = [];

  for (const name of [...nextTools.keys()].sort()) {
    if (!currentTools.has(name)) {
      newTools.push(name);
      entries.push({
        path: `/manifest/tools/${name}`,
        kind: "added",
        summary: `new tool "${name}" requires explicit acceptance`,
        severity: "info",
      });
    } else if (current && toolDigest(current, name) !== toolDigest(next, name)) {
      entries.push({
        path: `/manifest/tools/${name}`,
        kind: "changed",
        summary: `tool "${name}" definition or connection binding changed`,
        severity: "review",
      });
    }
  }
  for (const name of [...currentTools.keys()].sort()) {
    if (!nextTools.has(name)) {
      removedTools.push(name);
      entries.push({
        path: `/manifest/tools/${name}`,
        kind: "removed",
        summary: `tool "${name}" was removed`,
        severity: "breaking",
      });
      blockers.push({
        path: `/manifest/tools/${name}`,
        code: "TOOL_REMOVED",
        message: `tool "${name}" was removed; update dependent agents/workflows explicitly before replacing the package`,
      });
    }
  }

  const currentSchemas = current?.manifest.schemas ?? {};
  const nextSchemas = next.manifest.schemas ?? {};
  for (const name of Object.keys(currentSchemas).sort()) {
    if (!(name in nextSchemas)) {
      entries.push({
        path: `/manifest/schemas/${name}`,
        kind: "removed",
        summary: `schema "${name}" was removed`,
        severity: "breaking",
      });
      const issue: SchemaCompatibilityIssue = {
        path: `/manifest/schemas/${name}`,
        code: "SCHEMA_REMOVED",
        severity: "breaking",
        message: `schema "${name}" was removed`,
      };
      schemaIssues.push(issue);
      blockers.push({ path: issue.path, code: issue.code, message: issue.message });
      continue;
    }
    const compatibility = schemaCompatibility(currentSchemas[name], nextSchemas[name], `/manifest/schemas/${name}`);
    if (compatibility.status !== "compatible") {
      schemaIssues.push(...compatibility.issues);
      entries.push({
        path: `/manifest/schemas/${name}`,
        kind: "changed",
        summary: `schema "${name}" changed (${compatibility.status})`,
        severity: compatibility.status === "breaking" ? "breaking" : "review",
      });
      for (const issue of compatibility.issues) {
        if (issue.severity === "breaking") {
          blockers.push({ path: issue.path, code: issue.code, message: issue.message });
        }
      }
    }
  }
  for (const name of Object.keys(nextSchemas).sort()) {
    if (!(name in currentSchemas)) {
      entries.push({
        path: `/manifest/schemas/${name}`,
        kind: "added",
        summary: `schema "${name}" added`,
        severity: "info",
      });
    }
  }

  if (canonicalManifestJson(current?.uiContracts ?? {}) !== canonicalManifestJson(next.uiContracts)) {
    entries.push({
      path: "/uiContracts",
      kind: "changed",
      summary: "declarative UI contracts changed",
      severity: "review",
    });
  }
  if (canonicalManifestJson(current?.workflow ?? null) !== canonicalManifestJson(next.workflow ?? null)) {
    entries.push({
      path: "/workflow",
      kind: current?.workflow ? (next.workflow ? "changed" : "removed") : "added",
      summary: current?.workflow
        ? next.workflow
          ? `workflow definition changed (${workflowDefinitionDigest(next.workflow)})`
          : "workflow removed"
        : "workflow added",
      severity: current?.workflow && !next.workflow ? "breaking" : "review",
    });
  }
  const currentAgents = new Map((current?.agents ?? []).map((agent) => [agent.name, agent]));
  const nextAgents = new Map((next.agents ?? []).map((agent) => [agent.name, agent]));
  for (const name of [...nextAgents.keys()].sort()) {
    if (!currentAgents.has(name)) {
      entries.push({
        path: `/agents/${name}`,
        kind: "added",
        summary: `agent template "${name}" added`,
        severity: "info",
      });
    } else if (canonicalManifestJson(currentAgents.get(name)) !== canonicalManifestJson(nextAgents.get(name))) {
      entries.push({
        path: `/agents/${name}`,
        kind: "changed",
        summary: `agent template "${name}" changed`,
        severity: "review",
      });
    }
  }
  for (const name of [...currentAgents.keys()].sort()) {
    if (!nextAgents.has(name)) {
      entries.push({
        path: `/agents/${name}`,
        kind: "removed",
        summary: `agent template "${name}" removed`,
        severity: "review",
      });
    }
  }
  if (canonicalManifestJson(current?.setup ?? null) !== canonicalManifestJson(next.setup)) {
    entries.push({
      path: "/setup",
      kind: "changed",
      summary: "setup instructions or connection bindings changed",
      severity: "review",
    });
  }

  const currentPermissions = new Set(current ? allDeclaredPermissions(current) : []);
  const requiredPermissions = allDeclaredPermissions(next);
  const addedPermissions = requiredPermissions.filter((permission) => !currentPermissions.has(permission));
  return {
    entries,
    breaking: blockers.length > 0 || entries.some((entry) => entry.severity === "breaking"),
    newTools,
    removedTools,
    schemaIssues,
    blockers,
    addedPermissions,
    requiredPermissions,
  };
}

/* -------------------------------------------------------------------------- */
/* Persistence                                                                */
/* -------------------------------------------------------------------------- */

async function findInstall(
  db: Database,
  scope: IntegrationPackageScope,
  packageName: string,
): Promise<Record<string, unknown> | undefined> {
  return db.one<Record<string, unknown>>(
    `select * from integration_package_installs
     where package_name = $1 and ${scopeClause("", 2)}
     order by updated_at desc limit 1`,
    [packageName, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
}

function packageReviewDigest(
  currentDigest: string | null,
  nextDigest: string,
  diff: IntegrationPackageDiff,
): string {
  return sha256({
    currentDigest,
    nextDigest,
    entries: diff.entries,
    blockers: diff.blockers,
  });
}

export interface IntegrationPackagePreview {
  package: { name: string; version: string; digest: string };
  current: { installId: string; version: string; digest: string; revision: number } | null;
  upToDate: boolean;
  diff: IntegrationPackageDiff;
  requiresAcceptance: {
    tools: string[];
    permissions: string[];
    connections: string[];
  };
  blockers: IntegrationPackageIssue[];
  previewDigest: string;
}

export async function previewIntegrationPackage(
  db: Database,
  scope: IntegrationPackageScope,
  rawPackage: unknown,
): Promise<IntegrationPackagePreview> {
  const { package: pkg, digest } = requireValidPackage(rawPackage);
  const existing = await findInstall(db, scope, pkg.name);
  const current = existing?.bundle
    ? (existing.bundle as IntegrationPackage)
    : null;
  const currentDigest = existing ? String(existing.package_digest) : null;
  const upToDate = currentDigest === digest;
  const diff = diffIntegrationPackages(current, pkg);
  const toolsToAccept = existing ? diff.newTools : (pkg.manifest.tools ?? []).map((tool) => tool.name).sort();
  return {
    package: { name: pkg.name, version: pkg.version, digest },
    current: existing
      ? {
          installId: String(existing.id),
          version: String(existing.package_version),
          digest: String(existing.package_digest),
          revision: Number(existing.revision),
        }
      : null,
    upToDate,
    diff,
    requiresAcceptance: {
      tools: toolsToAccept,
      permissions: allDeclaredPermissions(pkg),
      connections: pkg.setup.connections.map((connection) => connection.ref).sort(),
    },
    blockers: diff.blockers,
    previewDigest: packageReviewDigest(currentDigest, digest, diff),
  };
}

export interface ExportedIntegrationPackage {
  package: IntegrationPackage;
  digest: string;
  source: { applicationId: string; workflowId?: string; agentIds: string[] };
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return /^[a-z]/.test(slug) ? slug.slice(0, 64) : `app-${slug}`.slice(0, 64);
}

export async function exportIntegrationPackage(
  db: Database,
  scope: IntegrationPackageScope,
  input: {
    applicationId: string;
    workflowId?: string;
    workflowRevision?: number;
    agentIds?: string[];
    setupInstructions?: string;
  },
): Promise<ExportedIntegrationPackage> {
  const application = await db.one<Record<string, unknown>>(
    `select * from applications a where a.id = $1 and ${scopeClause("a", 2)} and a.disabled_at is null`,
    [input.applicationId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
  );
  if (!application) {
    throw new IntegrationPackageError(404, "NOT_FOUND", "application not found in this workspace");
  }
  const manifest = application.manifest as ApplicationManifest;
  const manifestTools = manifest.tools ?? [];
  const connectionRef = manifest.connection;
  if (!connectionRef) {
    throw new IntegrationPackageError(
      400,
      "EXPORT_CONNECTION_REF_REQUIRED",
      "application manifest must declare a logical connection ref before packaging",
    );
  }
  if (manifestTools.some((tool) => tool.transport !== "http" && tool.transport !== "mcp")) {
    throw new IntegrationPackageError(400, "EXPORT_UNSUPPORTED_TOOL", "only http and mcp manifest tools can be packaged");
  }

  let workflow: WorkflowDefinition | undefined;
  if (input.workflowId) {
    const workflowRow = await db.one<Record<string, unknown>>(
      `select * from workflows w where w.id = $1 and ${scopeClause("w", 2)} and w.archived_at is null`,
      [input.workflowId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
    );
    if (!workflowRow) throw new IntegrationPackageError(404, "NOT_FOUND", "workflow not found in this workspace");
    const revision = input.workflowRevision !== undefined
      ? await db.one<Record<string, unknown>>(
          `select * from workflow_revisions where workflow_id = $1 and tenant_id = $2 and revision = $3`,
          [input.workflowId, scope.tenantId, input.workflowRevision],
        )
      : await db.one<Record<string, unknown>>(
          `select * from workflow_revisions
           where workflow_id = $1 and tenant_id = $2
           order by (status = 'published') desc, revision desc limit 1`,
          [input.workflowId, scope.tenantId],
        );
    if (!revision) throw new IntegrationPackageError(404, "NOT_FOUND", "workflow revision not found in this workspace");
    workflow = revision.definition as WorkflowDefinition;
  }

  const toolBindings: IntegrationPackageToolBinding[] = [];
  for (const tool of manifestTools) {
    const toolRow = await db.one<Record<string, unknown>>(
      `select * from tools t where t.name = $1 and ${scopeClause("t", 2)}
       order by t.created_at asc limit 1`,
      [tool.name, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
    );
    if (!toolRow) {
      throw new IntegrationPackageError(400, "EXPORT_TOOL_UNBOUND", `manifest tool "${tool.name}" is not registered in this workspace`);
    }
    const config = (toolRow.config ?? {}) as Record<string, unknown>;
    if (tool.transport === "http") {
      const connectionId = toolRow.http_connection_id ?? config.connectionId;
      const connection = await db.one<{ id: string; base_url: string; status: string }>(
        `select id, base_url, status from http_connections
         where id = $1 and tenant_id = $2`,
        [connectionId, scope.tenantId],
      );
      if (!connection) {
        throw new IntegrationPackageError(400, "EXPORT_TOOL_UNBOUND", `tool "${tool.name}" has no managed HTTP connection`);
      }
      const rawUrl = typeof config.url === "string" ? config.url : "";
      let path = rawUrl;
      if (/^https?:\/\//i.test(rawUrl)) {
        const parsed = new URL(rawUrl);
        const base = new URL(connection.base_url);
        if (parsed.origin !== base.origin) {
          throw new IntegrationPackageError(
            400,
            "EXPORT_TOOL_OFF_CONNECTION",
            `tool "${tool.name}" targets a different origin than its managed connection`,
          );
        }
        path = parsed.pathname;
      }
      if (!path.startsWith("/")) path = `/${path}`;
      const method = typeof config.method === "string" ? config.method.toUpperCase() : "POST";
      toolBindings.push({
        tool: tool.name,
        connection: connectionRef,
        path,
        method: method as IntegrationPackageToolBinding["method"],
      });
    } else {
      const connectionId = config.connectionId ?? toolRow.http_connection_id;
      if (connectionId) {
        const mcpConnection = await db.one<{ id: string }>(
          `select id from mcp_connections where id = $1 and tenant_id = $2`,
          [connectionId, scope.tenantId],
        );
        if (!mcpConnection) {
          throw new IntegrationPackageError(400, "EXPORT_TOOL_UNBOUND", `tool "${tool.name}" references an unknown MCP connection`);
        }
      }
      toolBindings.push({ tool: tool.name, connection: connectionRef });
    }
  }
  const connectionKind = manifestTools.some((tool) => tool.transport === "http") ? "http" : "mcp";

  let agents: PortableAgentDefinition[] | undefined;
  const exportedAgentIds: string[] = [];
  if (input.agentIds && input.agentIds.length > 0) {
    agents = [];
    const usedNames = new Set<string>();
    for (const agentId of input.agentIds) {
      const agent = await db.one<Record<string, unknown>>(
        `select * from agents a where a.id = $1 and ${scopeClause("a", 2)}`,
        [agentId, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
      );
      if (!agent) throw new IntegrationPackageError(404, "NOT_FOUND", `agent "${agentId}" not found in this workspace`);
      const version = await db.one<Record<string, unknown>>(
        `select * from agent_versions where agent_id = $1 order by version desc limit 1`,
        [agentId],
      );
      if (!version) throw new IntegrationPackageError(400, "EXPORT_AGENT_UNVERSIONED", `agent "${agentId}" has no version`);
      const config = version.config as Record<string, unknown>;
      const toolIds = Array.isArray(config.toolIds) ? (config.toolIds as string[]) : [];
      const toolAliases: Record<string, string> = {};
      const permissions = new Set(derivedPermissions(config as never));
      if (toolIds.length > 0) {
        const rows = await db.query<{ id: string; name: string; config: Record<string, unknown> | null }>(
          `select id, name, config from tools where tenant_id = $1 and id = any($2::text[])`,
          [scope.tenantId, toolIds],
        );
        for (const row of rows) {
          toolAliases[row.id] = row.name;
          const required = row.config?.requiredGrants;
          if (Array.isArray(required)) {
            for (const grant of required) {
              if (typeof grant === "string" && grant) permissions.add(grant);
            }
          }
        }
      }
      let logicalName = slugify(String(agent.name));
      if (usedNames.has(logicalName)) {
        let suffix = 2;
        while (usedNames.has(`${logicalName}-${suffix}`)) suffix += 1;
        logicalName = `${logicalName}-${suffix}`;
      }
      usedNames.add(logicalName);
      let definition: PortableAgentDefinition;
      try {
        definition = toPortableDefinition({
          name: logicalName,
          config: config as never,
          options: {
            declaredPermissions: [...permissions].sort(),
            title: String(agent.name),
            sourcePackageRef: `${String(manifest.name)}@${String(manifest.version)}`,
            toolAliases,
          },
        });
      } catch (error) {
        throw new IntegrationPackageError(400, "EXPORT_AGENT_FAILED", error instanceof Error ? error.message : String(error));
      }
      agents.push(definition);
      exportedAgentIds.push(agentId);
    }
  }

  const setup: IntegrationPackageSetup = {
    instructions:
      input.setupInstructions?.trim() ||
      `# ${manifest.title ?? manifest.name}\n\nSupply the destination tenant's own "${connectionRef}" connection, review the declared permissions, and accept the package tools before installing. No credentials or grants are bundled.`,
    connections: [{ ref: connectionRef, kind: connectionKind }],
    toolBindings,
  };
  const candidate: IntegrationPackage = {
    schemaVersion: INTEGRATION_PACKAGE_SCHEMA_VERSION,
    kind: "IntegrationPackage",
    name: manifest.name,
    version: manifest.version,
    ...(manifest.title ? { title: manifest.title } : {}),
    ...(manifest.description ? { description: manifest.description } : {}),
    manifest,
    ...(workflow ? { workflow } : {}),
    uiContracts: {
      components: [...(manifest.components ?? [])],
      clientTools: [...(manifest.clientTools ?? [])],
      events: [...(manifest.events ?? [])],
    },
    ...(agents ? { agents } : {}),
    setup,
  };
  const validated = requireValidPackage(candidate);
  return {
    package: validated.package,
    digest: validated.digest,
    source: {
      applicationId: input.applicationId,
      ...(input.workflowId ? { workflowId: input.workflowId } : {}),
      agentIds: exportedAgentIds,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Install (AGT-57)                                                           */
/* -------------------------------------------------------------------------- */

export interface IntegrationPackageInstallResult {
  install: Record<string, unknown>;
  application: Record<string, unknown>;
  workflow: Record<string, unknown> | null;
  tools: Array<{ name: string; id: string; versionId: string; version: number; created: boolean }>;
  agents: Array<{ name: string; id: string; versionId: string; version: number; created: boolean }>;
  acceptedTools: string[];
  acceptedPermissions: string[];
  connections: Record<string, string>;
  diff: IntegrationPackageDiffEntry[];
  deduplicated?: boolean;
}

function serializeInstall(row: Record<string, unknown>): Record<string, unknown> {
  const iso = (value: unknown) =>
    value instanceof Date ? value.toISOString() : value ? String(value) : null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    package: {
      name: row.package_name,
      version: row.package_version,
      digest: row.package_digest,
    },
    applicationId: row.application_id,
    workflowId: row.workflow_id ?? null,
    agents: row.agents ?? [],
    acceptedTools: row.accepted_tools ?? [],
    acceptedPermissions: row.accepted_permissions ?? [],
    connectionBindings: row.connection_bindings ?? {},
    diff: row.last_diff ?? [],
    revision: Number(row.revision),
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function serializeApplicationRow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    name: row.name,
    version: row.version,
    digest: row.digest,
    manifest: row.manifest,
    enabled: !row.disabled_at,
    revision: Number(row.revision),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

export async function listIntegrationPackageInstalls(
  db: Database,
  scope: IntegrationPackageScope,
  limit = 100,
): Promise<Array<Record<string, unknown>>> {
  const rows = await db.query<Record<string, unknown>>(
    `select * from integration_package_installs
     where ${scopeClause("", 1)}
     order by updated_at desc limit $5`,
    [scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault, Math.min(Math.max(limit, 1), 200)],
  );
  return rows.map(serializeInstall);
}

export async function installIntegrationPackage(
  db: Database,
  input: {
    scope: IntegrationPackageScope;
    principalId: string;
    package: unknown;
    connections?: Record<string, unknown>;
    acceptedTools?: unknown;
    acceptedPermissions?: unknown;
    previewDigest?: unknown;
    admitNewAgent?: (client: PoolClient) => Promise<void>;
  },
): Promise<IntegrationPackageInstallResult> {
  const { package: pkg, digest } = requireValidPackage(input.package);
  const scope = input.scope;
  const existing = await findInstall(db, scope, pkg.name);
  const existingBundle = existing?.bundle as IntegrationPackage | undefined;
  const existingDigest = existing ? String(existing.package_digest) : null;

  if (existing && existingDigest === digest) {
    const stored = existing;
    return {
      install: serializeInstall(stored),
      application: await loadExportedApplication(db, scope, String(stored.application_id)),
      workflow: stored.workflow_id
        ? await db.one<Record<string, unknown>>(`select * from workflows where id = $1 and tenant_id = $2`, [stored.workflow_id, scope.tenantId]).then((row) => (row ? serializeWorkflowRow(row) : null))
        : null,
      tools: [],
      agents: Array.isArray(stored.agents) ? (stored.agents as Array<Record<string, unknown>>).map((entry) => ({
        name: String(entry.name),
        id: String(entry.id),
        versionId: String(entry.versionId),
        version: Number(entry.version),
        created: false,
      })) : [],
      acceptedTools: Array.isArray(stored.accepted_tools) ? (stored.accepted_tools as string[]) : [],
      acceptedPermissions: Array.isArray(stored.accepted_permissions) ? (stored.accepted_permissions as string[]) : [],
      connections: (stored.connection_bindings ?? {}) as Record<string, string>,
      diff: [],
      deduplicated: true,
    };
  }

  const diff = diffIntegrationPackages(existingBundle ?? null, pkg);
  const previewDigest = packageReviewDigest(existingDigest, digest, diff);
  if (existing) {
    if (diff.blockers.length > 0) {
      const first = diff.blockers[0]!;
      throw new IntegrationPackageError(409, first.code, first.message, {
        details: { blockers: diff.blockers, diff: diff.entries },
        fieldPath: first.path,
      });
    }
    if (typeof input.previewDigest !== "string" || input.previewDigest !== previewDigest) {
      throw new IntegrationPackageError(
        409,
        "PACKAGE_DIFF_UNREVIEWED",
        "a matching preview of the package diff is required before updating an installed package",
        { details: { requiredPreviewDigest: previewDigest, diff: diff.entries }, fieldPath: "previewDigest" },
      );
    }
  } else if (diff.blockers.length > 0) {
    const first = diff.blockers[0]!;
    throw new IntegrationPackageError(409, first.code, first.message, {
      details: { blockers: diff.blockers },
      fieldPath: first.path,
    });
  }

  const acceptedTools = Array.isArray(input.acceptedTools)
    ? [...new Set(input.acceptedTools.filter((entry): entry is string => typeof entry === "string"))].sort()
    : [];
  const requiredToolAcceptance = existing ? diff.newTools : (pkg.manifest.tools ?? []).map((tool) => tool.name).sort();
  const missingToolAcceptance = requiredToolAcceptance.filter((name) => !acceptedTools.includes(name));
  if (missingToolAcceptance.length > 0) {
    throw new IntegrationPackageError(
      409,
      "TOOL_ACCEPTANCE_REQUIRED",
      `explicit acceptance is required for package tools: ${missingToolAcceptance.join(", ")}`,
      { details: { missingTools: missingToolAcceptance, acceptedTools }, fieldPath: "acceptedTools" },
    );
  }

  const acceptedPermissions = Array.isArray(input.acceptedPermissions)
    ? [...new Set(input.acceptedPermissions.filter((entry): entry is string => typeof entry === "string"))].sort()
    : [];
  const requiredPermissions = allDeclaredPermissions(pkg);
  const refused = requiredPermissions.filter((permission) => !acceptedPermissions.includes(permission));
  if (refused.length > 0) {
    throw new IntegrationPackageError(
      403,
      "PACKAGE_GRANT_REFUSED",
      `declared package permissions were not accepted: ${refused.join(", ")}`,
      { details: { refusedPermissions: refused, requiredPermissions }, fieldPath: "acceptedPermissions" },
    );
  }

  const rawConnections = isRecord(input.connections) ? input.connections : {};
  const connectionBindings: Record<string, string> = {};
  for (const connection of pkg.setup.connections) {
    const candidate = rawConnections[connection.ref];
    const connectionId =
      typeof candidate === "string"
        ? candidate
        : isRecord(candidate) && typeof candidate.connectionId === "string"
          ? candidate.connectionId
          : "";
    if (!connectionId) {
      throw new IntegrationPackageError(
        400,
        "CONNECTION_BINDING_REQUIRED",
        `package connection "${connection.ref}" must be bound to a connection in this workspace`,
        { fieldPath: `connections/${connection.ref}` },
      );
    }
    const table = connection.kind === "http" ? "http_connections" : "mcp_connections";
    const row = await db.one<{ id: string; status?: string }>(
      `select id, ${connection.kind === "http" ? "status" : "'connected'::text as status"} from ${table}
       where id = $1 and tenant_id = $2`,
      [connectionId, scope.tenantId],
    );
    if (!row) {
      throw new IntegrationPackageError(
        400,
        "CONNECTION_NOT_FOUND",
        `connection binding "${connection.ref}" does not resolve to this workspace's ${connection.kind} connection`,
        { fieldPath: `connections/${connection.ref}` },
      );
    }
    if (row.status === "disabled") {
      throw new IntegrationPackageError(
        400,
        "CONNECTION_DISABLED",
        `connection binding "${connection.ref}" resolves to a disabled connection`,
        { fieldPath: `connections/${connection.ref}` },
      );
    }
    connectionBindings[connection.ref] = connectionId;
  }

  const outcome = await db.tx(async (client) => {
    const manifest = pkg.manifest;
    const now = new Date();
    // Application row (create or reuse exact version/digest).
    const application = await client.query<Record<string, unknown>>(
      `select * from applications where tenant_id = $1 and name = $2 and version = $3 for update`,
      [scope.tenantId, manifest.name, manifest.version],
    );
    let applicationRow = application.rows[0];
    if (applicationRow && String(applicationRow.digest) !== sha256(manifest)) {
      // The application digest uses the canonical manifest digest, which is
      // validated above; compare against the stored digest through the same
      // canonical helper by using the application digest value from the run.
      throw new IntegrationPackageError(
        409,
        "APPLICATION_VERSION_CONFLICT",
        `Application ${manifest.name}@${manifest.version} already exists with different content`,
      );
    }
    if (!applicationRow) {
      const appId = randomUUID();
      const inserted = await client.query<Record<string, unknown>>(
        `insert into applications(
           id, tenant_id, project_id, environment_id, name, version, digest, manifest, created_by_principal_id
         ) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9) returning *`,
        [
          appId,
          scope.tenantId,
          scope.projectId,
          scope.environmentId,
          manifest.name,
          manifest.version,
          validateApplicationManifest(manifest).digest!,
          JSON.stringify(manifest),
          input.principalId,
        ],
      );
      applicationRow = inserted.rows[0]!;
    }
    const appDigest = validateApplicationManifest(manifest).digest!;
    // Ensure a previously persisted row with the same version really has the
    // same digest (sha256(manifest) above is not the canonical digest).
    if (String(applicationRow.digest) !== appDigest) {
      throw new IntegrationPackageError(
        409,
        "APPLICATION_VERSION_CONFLICT",
        `Application ${manifest.name}@${manifest.version} already exists with different content`,
      );
    }

    // Tools and versions.
    const tools: Array<{ name: string; id: string; versionId: string; version: number; created: boolean }> = [];
    const toolIdsByName = new Map<string, { id: string; versionId: string }>();
    for (const tool of manifest.tools ?? []) {
      const binding = pkg.setup.toolBindings.find((entry) => entry.tool === tool.name)!;
      const connId = connectionBindings[binding.connection]!;
      const kind = tool.transport === "http" ? "http" : "mcp";
      const method =
        binding.method ??
        (tool.transport === "http" ? (tool.effect === "read" ? "GET" : "POST") : "POST");
      const config: Record<string, unknown> = {
        name: tool.name,
        kind,
        ...(kind === "http"
          ? {
              url: binding.path,
              method,
              risk: tool.effect === "read" ? "read" : "write",
              connectionId: connId,
            }
          : { connectionId: connId }),
        outputSchema: manifest.schemas?.[tool.output],
      };
      if (tool.effect !== "read") {
        const retryMode = tool.retry === "manual" || (isRecord(tool.retry) && tool.retry.mode === "manual")
          ? "manual"
          : "deduplicated";
        config.retry = retryMode === "manual" ? { mode: "manual" } : { mode: "deduplicated", maxAttempts: 2 };
        if (retryMode === "deduplicated") config.idempotencyHeader = "idempotency-key";
      }
      const inputSchema = manifest.schemas?.[tool.input] ?? { type: "object" };
      const configHash = sha256({ schema: inputSchema, config });
      const existingTool = await client.query<Record<string, unknown>>(
        `select * from tools where name = $1 and ${scopeClause("", 2)}
         order by created_at asc limit 1 for update`,
        [tool.name, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
      );
      let toolId: string;
      let created = false;
      if (existingTool.rows[0]) {
        toolId = String(existingTool.rows[0].id);
        await client.query(
          `update tools set kind = $2, schema = $3::jsonb, config = $4::jsonb, http_connection_id = $5
           where id = $1`,
          [toolId, kind, JSON.stringify(inputSchema), JSON.stringify(config), kind === "http" ? connId : null],
        );
      } else {
        toolId = randomUUID();
        created = true;
        await client.query(
          `insert into tools(id, tenant_id, name, kind, schema, config, project_id, environment_id, http_connection_id)
           values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9)`,
          [
            toolId,
            scope.tenantId,
            tool.name,
            kind,
            JSON.stringify(inputSchema),
            JSON.stringify(config),
            scope.projectId,
            scope.environmentId,
            kind === "http" ? connId : null,
          ],
        );
      }
      const latest = await client.query<Record<string, unknown>>(
        `select * from tool_versions where tool_id = $1 order by version desc limit 1`,
        [toolId],
      );
      let versionId: string;
      let version: number;
      if (latest.rows[0] && sha256({ schema: latest.rows[0].schema, config: latest.rows[0].config }) === configHash) {
        versionId = String(latest.rows[0].id);
        version = Number(latest.rows[0].version);
      } else {
        version = latest.rows[0] ? Number(latest.rows[0].version) + 1 : 1;
        versionId = randomUUID();
        await client.query(
          `insert into tool_versions(id, tool_id, version, schema, config, config_hash)
           values ($1, $2, $3, $4::jsonb, $5::jsonb, $6)`,
          [versionId, toolId, version, JSON.stringify(inputSchema), JSON.stringify(config), configHash],
        );
      }
      tools.push({ name: tool.name, id: toolId, versionId, version, created });
      toolIdsByName.set(tool.name, { id: toolId, versionId });
    }

    // Workflow (published revision created atomically with the package).
    let workflow: Record<string, unknown> | null = null;
    if (pkg.workflow) {
      const definition = pkg.workflow;
      const workflowDigest = workflowDefinitionDigest(definition);
      const workflowName = definition.id;
      const existingWorkflow = await client.query<Record<string, unknown>>(
        `select * from workflows where name = $1 and ${scopeClause("", 2)} and archived_at is null for update`,
        [workflowName, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
      );
      let workflowId: string;
      let revision: number;
      if (existingWorkflow.rows[0]) {
        workflowId = String(existingWorkflow.rows[0].id);
        const latest = await client.query<{ revision: number; digest: string }>(
          `select revision, digest from workflow_revisions
           where workflow_id = $1 and tenant_id = $2 order by revision desc limit 1`,
          [workflowId, scope.tenantId],
        );
        if (latest.rows[0]?.digest === workflowDigest) {
          revision = Number(latest.rows[0].revision);
        } else {
          revision = Number(latest.rows[0]?.revision ?? 0) + 1;
          await client.query(
            `insert into workflow_revisions(
               id, workflow_id, tenant_id, revision, status, definition, digest, diagnostics, created_by_principal_id, published_at
             ) values ($1, $2, $3, $4, 'published', $5::jsonb, $6, '[]'::jsonb, $7, now())`,
            [randomUUID(), workflowId, scope.tenantId, revision, JSON.stringify(definition), workflowDigest, input.principalId],
          );
          await client.query(
            `update workflows
             set latest_revision = $2, published_revision = $2, description = $3, updated_at = now()
             where id = $1`,
            [workflowId, revision, definition.description ?? null],
          );
        }
      } else {
        workflowId = randomUUID();
        revision = 1;
        await client.query(
          `insert into workflows(
             id, tenant_id, project_id, environment_id, name, description,
             latest_revision, published_revision, created_by_principal_id
           ) values ($1, $2, $3, $4, $5, $6, 1, 1, $7)`,
          [
            workflowId,
            scope.tenantId,
            scope.projectId,
            scope.environmentId,
            workflowName,
            definition.description ?? null,
            input.principalId,
          ],
        );
        await client.query(
          `insert into workflow_revisions(
             id, workflow_id, tenant_id, revision, status, definition, digest, diagnostics, created_by_principal_id, published_at
           ) values ($1, $2, $3, 1, 'published', $4::jsonb, $5, '[]'::jsonb, $6, now())`,
          [randomUUID(), workflowId, scope.tenantId, JSON.stringify(definition), workflowDigest, input.principalId],
        );
      }
      const workflowRow = await client.query<Record<string, unknown>>(`select * from workflows where id = $1`, [workflowId]);
      workflow = serializeWorkflowRow(workflowRow.rows[0]!);
      workflow.publishedRevision = revision;
    }

    // Agent templates, resolved to the destination tenant's new tool ids.
    const agents: Array<{ name: string; id: string; versionId: string; version: number; created: boolean }> = [];
    for (const template of pkg.agents ?? []) {
      const config = structuredClone(template.config) as Record<string, unknown>;
      const toolRefs = Array.isArray(config.toolRefs) ? (config.toolRefs as string[]) : [];
      delete config.toolRefs;
      const boundToolIds = toolRefs
        .map((ref) => toolIdsByName.get(ref))
        .filter((entry): entry is { id: string; versionId: string } => Boolean(entry))
        .map((entry) => entry.id);
      if (boundToolIds.length > 0) config.toolIds = boundToolIds;
      const existingAgent = await client.query<Record<string, unknown>>(
        `select * from agents where name = $1 and ${scopeClause("", 2)} for update`,
        [template.name, scope.tenantId, scope.projectId, scope.environmentId, scope.legacyDefault],
      );
      let agentId: string;
      let created = false;
      let nextVersion: number;
      let versionId: string;
      if (existingAgent.rows[0]) {
        agentId = String(existingAgent.rows[0].id);
        const latest = await client.query<{ version: number }>(
          `select version from agent_versions where agent_id = $1 order by version desc limit 1`,
          [agentId],
        );
        nextVersion = Number(latest.rows[0]?.version ?? 0) + 1;
        versionId = randomUUID();
        await client.query(
          `insert into agent_versions(id, agent_id, version, config, config_hash)
           values ($1, $2, $3, $4::jsonb, $5)`,
          [versionId, agentId, nextVersion, JSON.stringify(config), sha256(config)],
        );
        await client.query(`update agents set updated_at = now() where id = $1`, [agentId]);
      } else {
        created = true;
        if (input.admitNewAgent) await input.admitNewAgent(client);
        agentId = randomUUID();
        nextVersion = 1;
        versionId = randomUUID();
        await client.query(
          `insert into agents(id, tenant_id, name, project_id, environment_id)
           values ($1, $2, $3, $4, $5)`,
          [agentId, scope.tenantId, template.name, scope.projectId, scope.environmentId],
        );
        await client.query(
          `insert into ownership_links(
             resource_type, resource_id, owning_tenant_id, project_id, environment_id,
             created_by_tenant_id, created_by_principal_id
           ) values ('agent', $1, $2, $3, $4, $5, $6)`,
          [agentId, scope.tenantId, scope.projectId, scope.environmentId, scope.tenantId, input.principalId],
        );
        await client.query(
          `insert into agent_versions(id, agent_id, version, config, config_hash)
           values ($1, $2, 1, $3::jsonb, $4)`,
          [versionId, agentId, JSON.stringify(config), sha256(config)],
        );
      }
      for (const ref of toolRefs) {
        const bound = toolIdsByName.get(ref);
        if (!bound) continue;
        await client.query(
          `insert into agent_version_tools(version_id, tool_id, tool_version_id)
           values ($1, $2, $3)
           on conflict (version_id, tool_id) do update set tool_version_id = excluded.tool_version_id`,
          [versionId, bound.id, bound.versionId],
        );
      }
      agents.push({ name: template.name, id: agentId, versionId, version: nextVersion, created });
    }

    // Persist the install record with the reviewed bundle snapshot.
    let installRow: Record<string, unknown>;
    let updatedDiff = diff.entries;
    if (existing) {
      const updated = await client.query<Record<string, unknown>>(
        `update integration_package_installs
         set package_version = $2, package_digest = $3, bundle = $4::jsonb,
             application_id = $5, workflow_id = $6, agents = $7::jsonb,
             accepted_tools = $8::jsonb, accepted_permissions = $9::jsonb,
             connection_bindings = $10::jsonb, last_diff = $11::jsonb,
             revision = revision + 1, updated_at = now()
         where id = $1 returning *`,
        [
          existing.id,
          pkg.version,
          digest,
          JSON.stringify(pkg),
          applicationRow.id,
          workflow?.id ?? null,
          JSON.stringify(agents),
          JSON.stringify([...new Set([...(existing.accepted_tools as string[] ?? []), ...acceptedTools])]),
          JSON.stringify(acceptedPermissions),
          JSON.stringify(connectionBindings),
          JSON.stringify(diff.entries),
        ],
      );
      installRow = updated.rows[0]!;
    } else {
      const id = randomUUID();
      const inserted = await client.query<Record<string, unknown>>(
        `insert into integration_package_installs(
           id, tenant_id, project_id, environment_id, package_name, package_version,
           package_digest, bundle, application_id, workflow_id, agents, accepted_tools,
           accepted_permissions, connection_bindings, last_diff, created_by_principal_id, updated_at
         ) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb, $14::jsonb, $15::jsonb, $16, $17)
         returning *`,
        [
          id,
          scope.tenantId,
          scope.projectId,
          scope.environmentId,
          pkg.name,
          pkg.version,
          digest,
          JSON.stringify(pkg),
          applicationRow.id,
          workflow?.id ?? null,
          JSON.stringify(agents),
          JSON.stringify(acceptedTools),
          JSON.stringify(acceptedPermissions),
          JSON.stringify(connectionBindings),
          JSON.stringify(diff.entries),
          input.principalId,
          now,
        ],
      );
      installRow = inserted.rows[0]!;
      updatedDiff = diff.entries;
    }
    return {
      install: serializeInstall(installRow),
      application: serializeApplicationRow(applicationRow),
      workflow,
      tools,
      agents,
      acceptedTools,
      acceptedPermissions,
      connections: connectionBindings,
      diff: updatedDiff,
    };
  });
  return outcome;
}

function serializeWorkflowRow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id ?? null,
    environmentId: row.environment_id ?? null,
    name: row.name,
    description: row.description ?? null,
    publishedRevision:
      row.published_revision === null || row.published_revision === undefined ? null : Number(row.published_revision),
    latestRevision: Number(row.latest_revision),
    archivedAt: row.archived_at instanceof Date ? row.archived_at.toISOString() : (row.archived_at ?? null),
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

async function loadExportedApplication(
  db: Database,
  scope: IntegrationPackageScope,
  applicationId: string,
): Promise<Record<string, unknown>> {
  const row = await db.one<Record<string, unknown>>(
    `select * from applications where id = $1 and tenant_id = $2`,
    [applicationId, scope.tenantId],
  );
  if (!row) throw new IntegrationPackageError(404, "NOT_FOUND", "application not found");
  return serializeApplicationRow(row);
}
