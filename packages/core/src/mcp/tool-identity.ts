import {
  McpToolNameConflictError,
  type McpToolNameConflict,
} from "./errors.js";
import type { McpRetryPolicy } from "./types.js";

export interface ToolIdentityLike {
  name: string;
  kind?: string;
  source?: string;
  connectionId?: string;
  mcpToolName?: string;
}

export interface ToolBindingLike extends ToolIdentityLike {
  url?: string;
  method?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  requiredGrants?: readonly string[];
  retry?: unknown;
  requiresApproval?: unknown;
}

export interface ToolNameEntry {
  name: string;
  identity: string;
  binding?: unknown;
}

export interface ReservedToolEntry {
  name: string;
  identity: string;
}

export interface ResolveMcpToolRetryModeInput {
  mcpToolName: string;
  bindingRetryMode?: unknown;
  bindingRetryPolicy?: McpRetryPolicy;
  connectionRetryPolicy?: McpRetryPolicy;
  operatorRisk?: string;
}

export function normalizeModelToolName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, "_") || "mcp_tool";
}

export function describeToolIdentity(tool: ToolIdentityLike): string {
  if (tool.source === "mcp" || tool.kind === "mcp") {
    return `mcp:${tool.connectionId ?? "unknown"}:${tool.mcpToolName ?? tool.name}`;
  }
  if (tool.source === "builtin") {
    return `builtin:${tool.name}`;
  }
  if (
    tool.source === "delegation" ||
    tool.source === "delegate" ||
    (!tool.source && !tool.kind && tool.name.startsWith("delegate_"))
  ) {
    return `delegate:${tool.name}`;
  }
  return `${tool.kind ?? tool.source ?? "custom"}:${tool.name}`;
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalize(item)));
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) {
      sorted[key] = canonicalize(entry);
    }
  }
  return sorted;
}

export function canonicalBindingJson(value: unknown): string {
  if (value === undefined) return "null";
  return JSON.stringify(canonicalize(value));
}

export function areIdenticalToolBindings(
  a: ToolBindingLike,
  b: ToolBindingLike,
): boolean {
  const grantsA = a.requiredGrants?.length ? [...a.requiredGrants].sort() : [];
  const grantsB = b.requiredGrants?.length ? [...b.requiredGrants].sort() : [];
  return (
    a.kind === b.kind &&
    a.source === b.source &&
    a.name === b.name &&
    a.connectionId === b.connectionId &&
    a.mcpToolName === b.mcpToolName &&
    a.url === b.url &&
    a.method === b.method &&
    canonicalBindingJson(a.inputSchema ?? null) ===
      canonicalBindingJson(b.inputSchema ?? null) &&
    canonicalBindingJson(a.outputSchema ?? null) ===
      canonicalBindingJson(b.outputSchema ?? null) &&
    canonicalBindingJson(grantsA) === canonicalBindingJson(grantsB) &&
    canonicalBindingJson(a.retry ?? null) === canonicalBindingJson(b.retry ?? null) &&
    a.requiresApproval === b.requiresApproval
  );
}

export function assertNoToolNameConflicts(
  entries: ReadonlyArray<ToolNameEntry>,
  reserved: ReadonlyArray<ReservedToolEntry> = [],
): void {
  const seen = new Map<string, ToolNameEntry[]>();
  const conflicts = new Map<string, Set<string>>();

  const recordConflict = (name: string, identities: readonly string[]) => {
    let set = conflicts.get(name);
    if (!set) {
      set = new Set<string>();
      conflicts.set(name, set);
    }
    for (const id of identities) set.add(id);
  };

  for (const entry of entries) {
    const bucket = seen.get(entry.name);
    if (!bucket) {
      seen.set(entry.name, [entry]);
      continue;
    }
    const matching = bucket.some(
      (existing) =>
        existing.identity === entry.identity &&
        existing.binding !== undefined &&
        entry.binding !== undefined &&
        typeof existing.binding === "object" &&
        existing.binding !== null &&
        typeof entry.binding === "object" &&
        entry.binding !== null &&
        areIdenticalToolBindings(
          existing.binding as ToolBindingLike,
          entry.binding as ToolBindingLike,
        ),
    );
    if (!matching) {
      recordConflict(entry.name, [
        ...bucket.map((item) => item.identity),
        entry.identity,
      ]);
      bucket.push(entry);
    }
  }

  for (const item of reserved) {
    const bucket = seen.get(item.name);
    if (!bucket) continue;
    for (const entry of bucket) {
      if (entry.identity !== item.identity) {
        recordConflict(item.name, [item.identity, entry.identity]);
      }
    }
  }

  if (conflicts.size > 0) {
    const list: McpToolNameConflict[] = [...conflicts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([normalizedName, identities]) => ({
        normalizedName,
        identities: [...identities].sort(),
      }));
    throw new McpToolNameConflictError(list);
  }
}

function normalizeRetryMode(value: unknown): "manual" | "deduplicated" | undefined {
  if (value === "manual" || value === "none") return "manual";
  if (value === "deduplicated" || value === "read_only") return "deduplicated";
  return undefined;
}

function lookupPolicyToolMode(
  policy: McpRetryPolicy | undefined,
  mcpToolName: string,
): "manual" | "deduplicated" | undefined {
  const tools = policy?.tools;
  if (
    !tools ||
    typeof tools !== "object" ||
    !Object.prototype.hasOwnProperty.call(tools, mcpToolName)
  ) {
    return undefined;
  }
  return normalizeRetryMode(tools[mcpToolName]);
}

export function resolveMcpToolRetryMode(
  input: ResolveMcpToolRetryModeInput,
): "manual" | "deduplicated" {
  const bindingToolMode = lookupPolicyToolMode(
    input.bindingRetryPolicy,
    input.mcpToolName,
  );
  if (bindingToolMode) return bindingToolMode;

  const connectionToolMode = lookupPolicyToolMode(
    input.connectionRetryPolicy,
    input.mcpToolName,
  );
  if (connectionToolMode) return connectionToolMode;

  const bindingMode = normalizeRetryMode(input.bindingRetryMode);
  if (bindingMode) return bindingMode;

  const bindingDefault = normalizeRetryMode(input.bindingRetryPolicy?.defaultMode);
  if (bindingDefault) return bindingDefault;

  const connectionDefault = normalizeRetryMode(
    input.connectionRetryPolicy?.defaultMode,
  );
  if (connectionDefault) return connectionDefault;

  if (input.operatorRisk === "read") return "deduplicated";

  return "manual";
}
