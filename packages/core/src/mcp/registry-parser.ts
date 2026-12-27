import { createHash } from "node:crypto";

import type {
  McpCuratedRegistryMapping,
  McpRegistryCompatibility,
  McpRegistryPackageInfo,
  McpRegistryRemoteEndpoint,
  McpRegistryRemoteHeader,
  McpRegistryServerRecord,
  McpRegistrySetupRequirements,
  McpRegistryUpstreamStatus,
} from "./registry-types.js";

const OFFICIAL_META_KEY = "io.modelcontextprotocol.registry/official";
const DATA_IMAGE_ICON_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i;
const MAX_DATA_ICON_LENGTH = 20_000;
const URL_VARIABLE_RE = /\{[^}]+\}|<[^>]+>/;
function isDisallowedControlCode(code: number): boolean {
  return (code >= 0 && code <= 8) || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127;
}

function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    if (!isDisallowedControlCode(value.charCodeAt(i))) out += value[i];
  }
  return out;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (isDisallowedControlCode(value.charCodeAt(i))) return true;
  }
  return false;
}

function hasWhitespaceOrControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 32 || code === 127 || /\s/.test(value[i]!)) return true;
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stableRegistryId(registryName: string): string {
  const hash = createHash("sha256")
    .update(registryName.trim().toLowerCase())
    .digest("hex")
    .slice(0, 16);
  return `reg_${hash}`;
}

export function sanitizeText(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string" || maxLen <= 0) return "";
  return stripControlChars(raw.replace(/<[^>]*>/g, ""))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function sanitizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || hasControlChar(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password || url.hash) return null;
  return url.toString();
}

export function sanitizeIconUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || hasControlChar(trimmed)) return null;
  if (trimmed.toLowerCase().startsWith("data:")) {
    if (trimmed.length > MAX_DATA_ICON_LENGTH) return null;
    return DATA_IMAGE_ICON_RE.test(trimmed) ? trimmed : null;
  }
  return sanitizeHttpUrl(trimmed);
}

export function normalizeRemoteUrlForMatch(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChar(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || url.hash) return null;
  const origin = url.origin.toLowerCase();
  const pathname = url.pathname.replace(/\/+$/, "").toLowerCase();
  return `${origin}${pathname}`;
}

export function computeListingMetadataDigest(input: {
  serverUrl: string | null;
  transport: string | null;
  auth: string;
  upstreamStatus: McpRegistryUpstreamStatus;
  compatibility: McpRegistryCompatibility;
}): string {
  const canonical = JSON.stringify([
    input.serverUrl ?? null,
    input.transport ?? null,
    input.auth,
    input.upstreamStatus,
    input.compatibility,
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

function sanitizeIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function parseUpstreamStatus(raw: unknown): McpRegistryUpstreamStatus {
  if (typeof raw !== "string") return "active";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "deprecated" || normalized === "deleted") return normalized;
  return "active";
}

function sanitizeRemoteEndpoint(
  raw: unknown,
  allowHttpRemotes: boolean,
): McpRegistryRemoteEndpoint | null {
  if (!isPlainObject(raw)) return null;
  const type = raw.type;
  if (type !== "streamable-http" && type !== "sse") return null;
  if (typeof raw.url !== "string") return null;
  const trimmed = raw.url.trim();
  if (!trimmed || hasWhitespaceOrControl(trimmed)) return null;

  const hasVariables = URL_VARIABLE_RE.test(trimmed);
  const candidateForParse = hasVariables
    ? trimmed.replace(/\{[^}]+\}|<[^>]+>/g, "placeholder")
    : trimmed;

  let parsed: URL;
  try {
    parsed = new URL(candidateForParse);
  } catch {
    return null;
  }
  const allowedProtocol =
    parsed.protocol === "https:" || (allowHttpRemotes && parsed.protocol === "http:");
  if (!allowedProtocol) return null;
  if (parsed.username || parsed.password || parsed.hash) return null;

  const headers: McpRegistryRemoteHeader[] = [];
  if (Array.isArray(raw.headers)) {
    for (const item of raw.headers) {
      if (!isPlainObject(item)) continue;
      const name = sanitizeText(item.name, 128);
      if (!name) continue;
      const header: McpRegistryRemoteHeader = { name };
      if (item.isRequired === true || item.required === true) {
        header.required = true;
      }
      if (item.isSecret === true) {
        header.isSecret = true;
      }
      const description = sanitizeText(item.description, 300);
      if (description) {
        header.description = description;
      }
      headers.push(header);
    }
  }

  const endpoint: McpRegistryRemoteEndpoint = {
    type,
    url: hasVariables ? trimmed : parsed.toString(),
  };
  if (headers.length > 0) endpoint.headers = headers;
  if (hasVariables) endpoint.hasVariables = true;
  return endpoint;
}

function sanitizePackageInfo(raw: unknown): McpRegistryPackageInfo | null {
  if (!isPlainObject(raw)) return null;
  const registryType = sanitizeText(raw.registryType ?? raw.registry_type, 64);
  const identifier = sanitizeText(raw.identifier, 256);
  if (!registryType || !identifier) return null;
  const info: McpRegistryPackageInfo = { registryType, identifier };
  const transportType = isPlainObject(raw.transport)
    ? sanitizeText(raw.transport.type, 64)
    : sanitizeText(raw.transportType ?? raw.transport_type, 64);
  if (transportType) info.transportType = transportType;
  return info;
}

function extractIconUrl(server: Record<string, unknown>): string | null {
  if (Array.isArray(server.icons)) {
    for (const icon of server.icons) {
      if (!isPlainObject(icon)) continue;
      const url = sanitizeIconUrl(icon.src ?? icon.url);
      if (url) return url;
    }
  }
  if (isPlainObject(server.icon)) {
    const url = sanitizeIconUrl(server.icon.src ?? server.icon.url);
    if (url) return url;
  }
  return sanitizeIconUrl(server.iconUrl);
}

function extractRepositoryUrl(server: Record<string, unknown>): string | null {
  if (isPlainObject(server.repository)) {
    return sanitizeHttpUrl(server.repository.url);
  }
  return sanitizeHttpUrl(server.repository);
}

function publisherNamespaceFor(registryName: string): string {
  const slashIndex = registryName.indexOf("/");
  return slashIndex > 0 ? registryName.slice(0, slashIndex) : registryName;
}

function fallbackDisplayName(registryName: string): string {
  const slashIndex = registryName.indexOf("/");
  const segment = slashIndex > 0 ? registryName.slice(slashIndex + 1) : registryName;
  return sanitizeText(segment, 160) || registryName.slice(0, 160);
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const cleaned = sanitizeText(value, 128);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }
  return result;
}

export function parseOfficialRegistryPage(
  payload: unknown,
  mappings: readonly McpCuratedRegistryMapping[],
  options?: { allowHttpRemotes?: boolean },
): { records: McpRegistryServerRecord[]; nextCursor?: string } {
  if (!isPlainObject(payload) || !Array.isArray(payload.servers)) {
    throw new Error("Invalid MCP registry payload: expected an object with a servers array");
  }

  const allowHttpRemotes = options?.allowHttpRemotes === true;

  let nextCursor: string | undefined;
  if (isPlainObject(payload.metadata)) {
    const rawCursor = payload.metadata.nextCursor ?? payload.metadata.next_cursor;
    if (typeof rawCursor === "string" && rawCursor.trim().length > 0) {
      nextCursor = rawCursor.trim();
    }
  }

  const mappingByRegistryName = new Map<string, McpCuratedRegistryMapping>();
  const mappingByRemoteUrl = new Map<string, McpCuratedRegistryMapping>();
  for (const mapping of mappings) {
    for (const name of mapping.registryNames) {
      const normalized = name.trim().toLowerCase();
      if (normalized && !mappingByRegistryName.has(normalized)) {
        mappingByRegistryName.set(normalized, mapping);
      }
    }
    for (const remoteUrl of mapping.remoteUrls ?? []) {
      const normalized = normalizeRemoteUrlForMatch(remoteUrl);
      if (normalized && !mappingByRemoteUrl.has(normalized)) {
        mappingByRemoteUrl.set(normalized, mapping);
      }
    }
  }

  const syncedAt = new Date().toISOString();
  const records: McpRegistryServerRecord[] = [];

  for (const item of payload.servers) {
    if (!isPlainObject(item) || !isPlainObject(item.server)) continue;
    const server = item.server;
    const registryName = sanitizeText(server.name, 256);
    const version = sanitizeText(server.version, 128);
    if (!registryName || hasWhitespaceOrControl(registryName) || !version) continue;

    const meta = isPlainObject(item._meta) ? item._meta : undefined;
    const officialMeta = meta && isPlainObject(meta[OFFICIAL_META_KEY]) ? meta[OFFICIAL_META_KEY] : undefined;
    const upstreamStatus = parseUpstreamStatus(officialMeta?.status);
    const isLatest = officialMeta?.isLatest === true;
    const publishedAt = sanitizeIsoTimestamp(officialMeta?.publishedAt);
    const upstreamUpdatedAt = sanitizeIsoTimestamp(officialMeta?.updatedAt);

    const remotes: McpRegistryRemoteEndpoint[] = [];
    if (Array.isArray(server.remotes)) {
      for (const rawRemote of server.remotes) {
        const endpoint = sanitizeRemoteEndpoint(rawRemote, allowHttpRemotes);
        if (endpoint) remotes.push(endpoint);
      }
    }

    const packages: McpRegistryPackageInfo[] = [];
    if (Array.isArray(server.packages)) {
      for (const rawPkg of server.packages) {
        const pkg = sanitizePackageInfo(rawPkg);
        if (pkg) packages.push(pkg);
      }
    }

    let matchedMapping = mappingByRegistryName.get(registryName.toLowerCase());
    if (!matchedMapping) {
      for (const remote of remotes) {
        if (remote.hasVariables) continue;
        const normalizedUrl = normalizeRemoteUrlForMatch(remote.url);
        if (!normalizedUrl) continue;
        const match = mappingByRemoteUrl.get(normalizedUrl);
        if (match) {
          matchedMapping = match;
          break;
        }
      }
    }

    let compatibility: McpRegistryCompatibility;
    let compatibilityReason: string | null;
    const setupRequirements: McpRegistrySetupRequirements = {};

    if (remotes.length === 0) {
      compatibility = "incompatible";
      compatibilityReason =
        "Package-only or local stdio server; no connectable remote HTTP/SSE endpoint.";
    } else {
      const hasUrlVariables = remotes.some((remote) => remote.hasVariables === true);
      const requiredHeaderNames = dedupeStrings(
        remotes.flatMap((remote) =>
          (remote.headers ?? []).filter((header) => header.required === true).map((header) => header.name),
        ),
      );
      const notes: string[] = [];

      if (hasUrlVariables) {
        setupRequirements.hasUrlVariables = true;
        notes.push("Server URL contains template placeholders that must be filled in before connecting.");
      }
      if (requiredHeaderNames.length > 0) {
        setupRequirements.requiresHeaders = true;
        setupRequirements.requiredHeaderNames = requiredHeaderNames;
        notes.push(`Requires request headers: ${requiredHeaderNames.join(", ")}.`);
      }
      if (notes.length > 0) {
        setupRequirements.notes = notes;
      }

      if (hasUrlVariables || requiredHeaderNames.length > 0) {
        compatibility = "compatible_with_setup";
        compatibilityReason = notes.join(" ");
      } else {
        compatibility = "compatible";
        compatibilityReason = null;
      }
    }

    const primaryRemote =
      remotes.find((remote) => remote.type === "streamable-http") ?? remotes[0] ?? null;
    const transport = primaryRemote
      ? primaryRemote.type === "streamable-http"
        ? "streamable_http"
        : "sse"
      : null;

    const displayName = sanitizeText(server.title, 160) || fallbackDisplayName(registryName);
    const description = sanitizeText(server.description, 1000);
    const aliases = matchedMapping?.aliases ? dedupeStrings(matchedMapping.aliases) : [];

    records.push({
      indexId: "official",
      generation: "",
      stableId: stableRegistryId(registryName),
      registryName,
      version,
      isLatest,
      upstreamStatus,
      curatedId: matchedMapping?.curatedId ?? null,
      publisherNamespace: publisherNamespaceFor(registryName),
      displayName,
      description,
      websiteUrl: sanitizeHttpUrl(server.websiteUrl),
      repositoryUrl: extractRepositoryUrl(server),
      iconUrl: extractIconUrl(server),
      compatibility,
      compatibilityReason,
      remotes,
      packages,
      setupRequirements,
      aliases,
      publishedAt,
      upstreamUpdatedAt,
      metadataDigest: computeListingMetadataDigest({
        serverUrl: primaryRemote?.url ?? null,
        transport,
        auth: "unknown",
        upstreamStatus,
        compatibility,
      }),
      syncedAt,
    });
  }

  return nextCursor !== undefined ? { records, nextCursor } : { records };
}
