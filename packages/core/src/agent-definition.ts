import { createHash } from "node:crypto";
import { parseDocument, stringify as stringifyYaml } from "yaml";
import type { AgentVersionConfig } from "../../contracts/src/types.js";
import { canonicalManifestJson, findEmbeddedSecrets } from "./applications.js";
import { BUILTIN_TOOL_CATALOGUE } from "./builtin-tools.js";

/**
 * Portable agent definitions (AGT-20): one versioned envelope parsed from
 * JSON, safe YAML or editor state, validated fail-closed against the
 * contracts, and serialized deterministically. Credentials, local ids and
 * executable material never survive export.
 */
export interface PortableAgentDefinition {
  schemaVersion: "1.0";
  kind: "AgentDefinition";
  name: string;
  title?: string;
  declaredPermissions: string[];
  sourcePackageRef?: string;
  config: PortableAgentConfig;
}

export interface PortableAgentConfig {
  instructions: string;
  model: { model: string; [key: string]: unknown };
  tuning?: string;
  builtinTools?: string[];
  webSearchProvider?: string;
  tools?: Array<Record<string, unknown>>;
  toolRefs?: string[];
  knowledgeBaseIds?: string[];
  citationMode?: string;
  memoryBindingId?: string;
  limits?: Record<string, unknown>;
  context?: Record<string, unknown>;
  retrieval?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  handoffs?: Array<{ agentId: string; description: string }>;
  delegates?: Array<{ agentId: string; [key: string]: unknown }>;
  sessionPolicy?: Record<string, unknown>;
  contextPolicy?: Record<string, unknown>;
  toolMode?: string;
  maxLoadedTools?: number;
  alwaysLoadTools?: string[];
  [key: string]: unknown;
}

export interface PortableDefinitionIssue {
  path: string;
  code: string;
  message: string;
}

export class PortableDefinitionError extends Error {
  readonly code = "INVALID_DEFINITION";
  readonly issues: PortableDefinitionIssue[];

  constructor(issues: PortableDefinitionIssue[]) {
    super(`invalid portable definition: ${issues.map((i) => `${i.path} ${i.code}`).join("; ")}`);
    this.name = "PortableDefinitionError";
    this.issues = issues;
  }
}

const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const PERMISSION_PATTERN = /^[a-z][a-z0-9_-]*:[a-z*_][a-z0-9_*-]*$/;
const KNOWN_CONFIG_KEYS = new Set([
  "instructions",
  "model",
  "tuning",
  "builtinTools",
  "webSearchProvider",
  "tools",
  "toolRefs",
  "toolIds",
  "knowledgeBaseIds",
  "citationMode",
  "memoryBindingId",
  "limits",
  "context",
  "retrieval",
  "metadata",
  "handoffs",
  "delegates",
  "sessionPolicy",
  "approvalPolicy",
  "contextPolicy",
  "toolMode",
  "maxLoadedTools",
  "alwaysLoadTools",
]);
const BUILTIN_TOOLS = new Set<string>(BUILTIN_TOOL_CATALOGUE.map((entry) => entry.id));
const TOOL_KINDS = new Set(["echo", "http", "mcp", "custom"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Default conversational answer instruction (#159).
 *
 * The approved text is reproduced verbatim, including its one worked example.
 * It is a presentation default only: it never relaxes access control or
 * redaction, and composition places it after the author's instructions so
 * explicit output formats keep precedence.
 */
export const CONVERSATIONAL_INSTRUCTION =
  "Answer directly. For simple requests, keep responses brief. Describe actions in natural language without mentioning internal tool names. Summarize relevant tool results instead of reproducing raw output, unless explicitly requested. Preserve important limitations and uncertainties.\n\n" +
  "For example, if the user asks “How many projects do I have in Linear?” and the verified total is 16, say “You have 16 projects in Linear.” Avoid “I called `mcp_linear__ListProjects` and got `totalCount: 16`.”";

/**
 * Framing that makes the default subordinate to agent and user formats.
 * Kept separate from the approved text so the instruction above stays exact.
 */
export const CONVERSATIONAL_PRECEDENCE =
  "Apply this presentation guidance by default. When the agent's instructions or the user's request specify an output format, follow that instead.";

/** Whether a config should receive the default conversational instruction. */
export function wantsCommunicationRule(config: { communicationRule?: boolean }): boolean {
  return config.communicationRule !== false;
}

/**
 * Append the instruction once when a caller assembles the system instructions.
 *
 * Author content is left byte-for-byte intact (no trimming or rewriting), and
 * a rebuilt definition never accumulates duplicate copies.
 */
export function appendConversationalInstruction(instructions: string): string {
  if (instructions.includes(CONVERSATIONAL_INSTRUCTION)) return instructions;
  const block = `${CONVERSATIONAL_PRECEDENCE}\n\n${CONVERSATIONAL_INSTRUCTION}`;
  return instructions.length > 0 ? `${instructions}\n\n${block}` : block;
}

/** Inputs that determine whether a run is a user-facing chat turn. */
export interface ConversationalRunInput {
  mode?: string | null;
  sessionKind?: string | null;
  parentRunId?: string | null;
  evaluationIsolated?: boolean;
  input?: Record<string, unknown> | null;
}

/**
 * Only durable Live/Draft root or fork chats are eligible. Workflows, isolated
 * evaluations, draft test runs, delegated/child sessions and machine
 * consumers such as title or summary generation never reach this decision.
 */
export function isConversationalRun(input: ConversationalRunInput): boolean {
  if (input.mode !== "live" && input.mode !== "draft") return false;
  if (input.sessionKind !== "root" && input.sessionKind !== "fork") return false;
  if (input.parentRunId) return false;
  if (input.evaluationIsolated === true) return false;
  const data = input.input ?? {};
  if (data.evaluationRunId || data.draftTestRunId) return false;
  return true;
}

/** Permissions a definition implicitly requires, derived from its config. */
export function derivedPermissions(config: PortableAgentConfig): string[] {
  const required = new Set<string>();
  for (const tool of config.tools ?? []) {
    for (const grant of (tool.requiredGrants as string[] | undefined) ?? []) required.add(grant);
  }
  if (config.builtinTools?.includes("web_search") || config.builtinTools?.includes("web_fetch")) {
    required.add("web:search");
  }
  if (config.delegates?.length) required.add("agents:delegate");
  if (config.knowledgeBaseIds?.length) required.add("knowledge:read");
  return [...required].sort();
}

function normalizeDefinition(definition: PortableAgentDefinition): PortableAgentDefinition {
  const config: PortableAgentConfig = { ...definition.config };
  if (config.builtinTools) config.builtinTools = [...config.builtinTools].sort();
  if (config.toolRefs) config.toolRefs = [...config.toolRefs].sort();
  return {
    ...definition,
    declaredPermissions: [...definition.declaredPermissions].sort(),
    config,
  };
}

export function portableDefinitionDigest(definition: PortableAgentDefinition): string {
  return createHash("sha256").update(canonicalManifestJson(normalizeDefinition(definition))).digest("hex");
}

export function validatePortableDefinition(
  raw: unknown,
): { valid: boolean; issues: PortableDefinitionIssue[]; definition?: PortableAgentDefinition } {
  const issues: PortableDefinitionIssue[] = [];
  const fail = (path: string, code: string, message: string) => issues.push({ path, code, message });
  if (!isRecord(raw)) {
    return { valid: false, issues: [{ path: "/", code: "INVALID_TYPE", message: "definition must be an object" }] };
  }
  if (raw.schemaVersion !== "1.0") {
    fail("/schemaVersion", "UNSUPPORTED_SCHEMA_VERSION", 'schemaVersion must be "1.0"');
  }
  if (raw.kind !== "AgentDefinition") {
    fail("/kind", "UNSUPPORTED_KIND", `unsupported kind ${JSON.stringify(raw.kind ?? null)}; only "AgentDefinition" is implemented`);
  }
  if (typeof raw.name !== "string" || !NAME_PATTERN.test(raw.name)) {
    fail("/name", "INVALID_NAME", "name must be a logical slug (lowercase letters, digits, '_' or '-')");
  }
  if (raw.title !== undefined && typeof raw.title !== "string") {
    fail("/title", "INVALID_TYPE", "title must be a string");
  }
  if (raw.sourcePackageRef !== undefined && typeof raw.sourcePackageRef !== "string") {
    fail("/sourcePackageRef", "INVALID_TYPE", "sourcePackageRef must be a string");
  }
  const declared = raw.declaredPermissions;
  if (!Array.isArray(declared) || declared.some((entry) => typeof entry !== "string" || !PERMISSION_PATTERN.test(entry))) {
    fail("/declaredPermissions", "INVALID_PERMISSIONS", "declaredPermissions must be an array of permission strings like \"tools:echo\"");
  }
  if (Array.isArray(declared) && new Set(declared).size !== declared.length) {
    fail("/declaredPermissions", "DUPLICATE_PERMISSION", "declaredPermissions must not contain duplicates");
  }

  const config = raw.config;
  if (!isRecord(config)) {
    fail("/config", "INVALID_TYPE", "config must be an object");
    return { valid: false, issues };
  }
  for (const key of Object.keys(config)) {
    if (!KNOWN_CONFIG_KEYS.has(key)) {
      fail(`/config/${key}`, "UNSUPPORTED_FIELD", `unsupported config field "${key}"`);
    }
  }
  if (typeof config.instructions !== "string" || !config.instructions.trim()) {
    fail("/config/instructions", "MISSING_INSTRUCTIONS", "config.instructions must be a non-empty string");
  }
  if (!isRecord(config.model) || typeof config.model.model !== "string" || !config.model.model.trim()) {
    fail("/config/model/model", "MISSING_MODEL", "config.model.model must be a non-empty string");
  }
  if (isRecord(config.model) && config.model.connectionId !== undefined) {
    fail(
      "/config/model/connectionId",
      "LOCAL_PROVIDER_CONNECTION",
      "portable definitions must not embed server-local provider connection IDs; export strips them and import requires selecting a connection on the destination server",
    );
  }
  if (config.toolIds !== undefined) {
    fail("/config/toolIds", "LOCAL_TOOL_IDS", "portable definitions reference tools by logical toolRefs, not environment-local toolIds; map ids via tool aliases on export");
  }
  if (
    config.memoryBindingId !== undefined &&
    (typeof config.memoryBindingId !== "string" || !config.memoryBindingId.trim())
  ) {
    fail("/config/memoryBindingId", "INVALID_MEMORY_BINDING", "memoryBindingId must be a non-blank logical binding reference");
  }
  if (config.builtinTools !== undefined) {
    if (!Array.isArray(config.builtinTools) || config.builtinTools.some((entry) => typeof entry !== "string" || !BUILTIN_TOOLS.has(entry))) {
      fail("/config/builtinTools", "INVALID_BUILTIN_TOOL", `builtinTools entries must be one of ${[...BUILTIN_TOOLS].join(", ")}`);
    }
  }
  if (config.toolRefs !== undefined) {
    if (!Array.isArray(config.toolRefs) || config.toolRefs.some((entry) => typeof entry !== "string" || !NAME_PATTERN.test(entry))) {
      fail("/config/toolRefs", "INVALID_TOOL_REF", "toolRefs must be logical tool names");
    } else if (new Set(config.toolRefs).size !== config.toolRefs.length) {
      fail("/config/toolRefs", "DUPLICATE_TOOL_REF", "toolRefs must not contain duplicates");
    }
  }
  if (config.tools !== undefined) {
    if (!Array.isArray(config.tools)) {
      fail("/config/tools", "INVALID_TYPE", "tools must be an array");
    } else {
      const seenNames = new Set<string>();
      config.tools.forEach((entry, index) => {
        const path = `/config/tools/${index}`;
        if (!isRecord(entry)) {
          fail(path, "INVALID_TYPE", "tool entries must be objects");
          return;
        }
        if (typeof entry.name !== "string" || !NAME_PATTERN.test(entry.name)) {
          fail(`${path}/name`, "INVALID_NAME", "tool name must be a logical slug");
        } else if (seenNames.has(entry.name)) {
          fail(`${path}/name`, "DUPLICATE_NAME", `duplicate tool name "${entry.name}"`);
        } else {
          seenNames.add(entry.name);
        }
        if (typeof entry.kind !== "string" || !TOOL_KINDS.has(entry.kind)) {
          fail(`${path}/kind`, "INVALID_TOOL_KIND", `tool kind must be one of ${[...TOOL_KINDS].join(", ")}`);
        }
        if (entry.inputSchema !== undefined && !isRecord(entry.inputSchema)) {
          fail(`${path}/inputSchema`, "INVALID_TYPE", "inputSchema must be an object");
        }
      });
    }
  }
  for (const field of ["delegates", "handoffs"] as const) {
    const entries = config[field];
    if (entries === undefined) continue;
    if (!Array.isArray(entries)) {
      fail(`/config/${field}`, "INVALID_TYPE", `${field} must be an array`);
      continue;
    }
    entries.forEach((entry, index) => {
      if (!isRecord(entry) || typeof entry.agentId !== "string" || !NAME_PATTERN.test(entry.agentId)) {
        fail(`/config/${field}/${index}/agentId`, "INVALID_LOGICAL_REF", `${field} entries must reference logical agent names`);
      }
      if (field === "handoffs" && isRecord(entry) && typeof entry.description !== "string") {
        fail(`/config/handoffs/${index}/description`, "MISSING_DESCRIPTION", "handoffs entries require a description");
      }
    });
  }
  for (const field of ["limits", "context", "retrieval", "metadata", "contextPolicy"] as const) {
    if (config[field] !== undefined && !isRecord(config[field])) {
      fail(`/config/${field}`, "INVALID_TYPE", `${field} must be an object`);
    }
  }
  if (config.toolMode !== undefined && !["auto", "direct", "search"].includes(String(config.toolMode))) {
    fail("/config/toolMode", "INVALID_TOOL_MODE", "toolMode must be auto, direct, or search");
  }
  if (
    config.maxLoadedTools !== undefined &&
    (typeof config.maxLoadedTools !== "number" || !Number.isInteger(config.maxLoadedTools) || config.maxLoadedTools < 1)
  ) {
    fail("/config/maxLoadedTools", "INVALID_TYPE", "maxLoadedTools must be a positive integer");
  }
  if (
    config.alwaysLoadTools !== undefined &&
    (!Array.isArray(config.alwaysLoadTools) || config.alwaysLoadTools.some((entry) => typeof entry !== "string"))
  ) {
    fail("/config/alwaysLoadTools", "INVALID_TYPE", "alwaysLoadTools must be an array of tool name patterns");
  }

  // Declared permissions must cover everything the definition requires.
  if (Array.isArray(declared)) {
    const declaredSet = new Set(declared.filter((entry): entry is string => typeof entry === "string"));
    const typedConfig = config as unknown as PortableAgentConfig;
    for (const required of derivedPermissions(typedConfig)) {
      if (!declaredSet.has(required)) {
        fail("/declaredPermissions", "UNDECLARED_PERMISSION", `definition requires permission "${required}" but does not declare it`);
      }
    }
  }

  for (const secret of findEmbeddedSecrets(raw)) {
    issues.push({ path: secret.path, code: secret.code, message: secret.message });
  }

  if (issues.length > 0) return { valid: false, issues };
  const definition = normalizeDefinition(raw as unknown as PortableAgentDefinition);
  return { valid: true, issues, definition };
}

function parseYamlSafe(text: string): unknown {
  let parsed: unknown;
  try {
    const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: true });
    if (doc.errors.length > 0) {
      throw new PortableDefinitionError(
        doc.errors.map((error) => ({ path: "/", code: "UNSAFE_YAML", message: error.message })),
      );
    }
    if (doc.warnings.some((warning) => /unresolved tag|custom tag/i.test(warning.message))) {
      throw new PortableDefinitionError([
        { path: "/", code: "UNSAFE_YAML", message: "YAML custom tags are not allowed in portable definitions" },
      ]);
    }
    parsed = doc.toJS({ maxAliasCount: 100 });
  } catch (error) {
    if (error instanceof PortableDefinitionError) throw error;
    throw new PortableDefinitionError([
      { path: "/", code: "UNSAFE_YAML", message: error instanceof Error ? error.message : String(error) },
    ]);
  }
  return parsed;
}

/**
 * Parse JSON or safe YAML into a validated portable definition.
 * Equivalent inputs (key order, permission order) normalize identically.
 */
export function parsePortableDefinition(text: string, format: "json" | "yaml"): PortableAgentDefinition {
  if (Buffer.byteLength(text, "utf8") > 2_000_000) {
    throw new PortableDefinitionError([{ path: "/", code: "TOO_LARGE", message: "definition exceeds 2MB" }]);
  }
  let raw: unknown;
  if (format === "json") {
    try {
      raw = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch (error) {
      throw new PortableDefinitionError([
        { path: "/", code: "INVALID_JSON", message: error instanceof Error ? error.message : String(error) },
      ]);
    }
  } else {
    raw = parseYamlSafe(text);
  }
  const validated = validatePortableDefinition(raw);
  if (!validated.valid || !validated.definition) {
    throw new PortableDefinitionError(validated.issues);
  }
  return validated.definition;
}

function stringifyCanonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stringifyCanonical);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = stringifyCanonical(value[key]);
    }
    return out;
  }
  return value;
}

/** Deterministic serialization: stable across key order and equivalent inputs. */
export function serializePortableDefinition(definition: PortableAgentDefinition, format: "json" | "yaml"): string {
  const validated = validatePortableDefinition(definition);
  if (!validated.valid || !validated.definition) {
    throw new PortableDefinitionError(validated.issues);
  }
  const canonical = stringifyCanonical(validated.definition);
  return format === "json" ? `${JSON.stringify(canonical, null, 2)}\n` : stringifyYaml(canonical);
}

export interface ExportPortableOptions {
  declaredPermissions: string[];
  title?: string;
  sourcePackageRef?: string;
  /** environment tool id -> logical tool name */
  toolAliases?: Record<string, string>;
  /** environment agent id -> logical agent name */
  delegateAliases?: Record<string, string>;
}

/**
 * Export an existing agent config into a portable definition. Local tool
 * ids are replaced by logical toolRefs via explicit aliases (unmapped ids
 * are a mapping request error, never silently dropped); delegate agent ids
 * are mapped the same way. Secret material fails validation closed.
 */
export function toPortableDefinition(input: {
  name: string;
  config: AgentVersionConfig | Record<string, unknown>;
  options: ExportPortableOptions;
}): PortableAgentDefinition {
  const issues: PortableDefinitionIssue[] = [];
  const config: Record<string, unknown> = { ...(input.config as Record<string, unknown>) };
  if (isRecord(config.model)) {
    const model = { ...config.model };
    delete model.connectionId;
    config.model = model;
  }
  const toolIds = Array.isArray(config.toolIds) ? (config.toolIds as string[]) : [];
  delete config.toolIds;
  const toolRefs = new Set<string>(Array.isArray(config.toolRefs) ? (config.toolRefs as string[]) : []);
  toolIds.forEach((toolId, index) => {
    const logical = input.options.toolAliases?.[toolId];
    if (!logical) {
      issues.push({
        path: `/config/toolIds/${index}`,
        code: "UNMAPPED_TOOL_ID",
        message: `tool id "${toolId}" has no logical alias; supply toolAliases mapping or remove the binding`,
      });
    } else {
      toolRefs.add(logical);
    }
  });
  if (toolRefs.size) config.toolRefs = [...toolRefs].sort();
  for (const field of ["delegates", "handoffs"] as const) {
    const entries = config[field];
    if (!Array.isArray(entries)) continue;
    config[field] = entries.map((entry, index) => {
      if (!isRecord(entry)) return entry;
      const agentId = String(entry.agentId ?? "");
      if (NAME_PATTERN.test(agentId)) return entry;
      const logical = input.options.delegateAliases?.[agentId];
      if (!logical) {
        issues.push({
          path: `/config/${field}/${index}/agentId`,
          code: "UNMAPPED_DELEGATE_ID",
          message: `delegate "${agentId}" has no logical alias; supply delegateAliases mapping`,
        });
        return entry;
      }
      return { ...entry, agentId: logical };
    });
  }
  if (issues.length > 0) throw new PortableDefinitionError(issues);
  const definition: PortableAgentDefinition = {
    schemaVersion: "1.0",
    kind: "AgentDefinition",
    name: input.name,
    ...(input.options.title ? { title: input.options.title } : {}),
    declaredPermissions: [...input.options.declaredPermissions],
    ...(input.options.sourcePackageRef ? { sourcePackageRef: input.options.sourcePackageRef } : {}),
    config: config as PortableAgentConfig,
  };
  const validated = validatePortableDefinition(definition);
  if (!validated.valid || !validated.definition) {
    throw new PortableDefinitionError(validated.issues);
  }
  return validated.definition;
}

