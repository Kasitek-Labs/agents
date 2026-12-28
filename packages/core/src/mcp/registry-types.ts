export type McpRegistryCompatibility = "compatible" | "compatible_with_setup" | "incompatible";

export type McpRegistryUpstreamStatus = "active" | "deprecated" | "deleted";

export interface McpRegistryRemoteHeader {
  name: string;
  required?: boolean;
  isSecret?: boolean;
  description?: string;
}

export interface McpRegistryRemoteEndpoint {
  type: "streamable-http" | "sse";
  url: string;
  headers?: McpRegistryRemoteHeader[];
  hasVariables?: boolean;
}

export interface McpRegistryPackageInfo {
  registryType: string;
  identifier: string;
  transportType?: string;
}

export interface McpRegistrySetupRequirements {
  requiresHeaders?: boolean;
  requiredHeaderNames?: string[];
  hasUrlVariables?: boolean;
  oauthLikely?: boolean;
  notes?: string[];
}

export interface McpCuratedRegistryMapping {
  curatedId: string;
  registryNames: readonly string[];
  remoteUrls?: readonly string[];
  aliases?: readonly string[];
  lastReviewedVersion?: string;
}

export interface McpRegistryServerRecord {
  indexId: string;
  generation: string;
  stableId: string;
  registryName: string;
  version: string;
  isLatest: boolean;
  upstreamStatus: McpRegistryUpstreamStatus;
  curatedId: string | null;
  publisherNamespace: string;
  displayName: string;
  description: string;
  websiteUrl: string | null;
  repositoryUrl: string | null;
  iconUrl: string | null;
  compatibility: McpRegistryCompatibility;
  compatibilityReason: string | null;
  remotes: McpRegistryRemoteEndpoint[];
  packages: McpRegistryPackageInfo[];
  setupRequirements: McpRegistrySetupRequirements;
  aliases: string[];
  publishedAt: string | null;
  upstreamUpdatedAt: string | null;
  metadataDigest: string;
  syncedAt: string;
}

export interface McpRegistrySyncConfig {
  enabled: boolean;
  baseUrl: string;
  overlapMs: number;
  pageLimit: number;
  maxPages: number;
  requestTimeoutMs: number;
  maxPageBytes: number;
  maxRetries: number;
  allowPrivateUrls: boolean;
}

export interface McpRegistrySyncStatus {
  indexId: string;
  enabled: boolean;
  /** True while a sync currently holds the registry lease (or an in-process trigger is starting). */
  syncing: boolean;
  freshness: "disabled" | "never_synced" | "fresh" | "stale";
  activeGeneration: string | null;
  checkpoint: string | null;
  lastStartedAt: string | null;
  lastSucceededAt: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
  lastErrorAt: string | null;
  counts: {
    total: number;
    compatible: number;
    curatedMatched: number;
  };
}

export interface McpRegistrySyncResult {
  ok: boolean;
  mode: "bootstrap" | "incremental" | "rebuild" | "skipped";
  pagesFetched: number;
  recordsProcessed: number;
  checkpoint: string | null;
  durationMs: number;
  skippedReason?: string;
  error?: string;
}

export type McpCatalogueSyncTriggerReason = "started" | "in_progress" | "disabled";

export interface McpCatalogueSyncTriggerResult {
  accepted: boolean;
  reason: McpCatalogueSyncTriggerReason;
  status: McpRegistrySyncStatus;
}

export interface McpCatalogueSearchParams {
  q?: string;
  category?: string;
  verification?: "verified" | "community" | "all";
  source?: "curated" | "registry" | "all";
  compatibility?: "compatible" | "compatible_with_setup" | "incompatible" | "connectable" | "all";
  includeDeprecated?: boolean;
  limit?: number;
  cursor?: string;
}

export interface McpCatalogueListingSummary {
  id: string;
  source: "curated" | "registry";
  verification: "verified" | "community";
  name: string;
  registryName: string | null;
  publisherNamespace: string | null;
  description: string;
  category: string;
  serverUrl: string | null;
  transport: "streamable_http" | "sse" | null;
  auth: "oauth" | "bearer" | "none" | "unknown";
  registration: "auto" | "pre_registered" | null;
  risk: "low" | "medium" | "high" | null;
  requiresSetup: boolean;
  setupNote: string | null;
  docsUrl: string | null;
  websiteUrl: string | null;
  repositoryUrl: string | null;
  icon: { text: string; color: string } | null;
  iconUrl: string | null;
  compatibility: McpRegistryCompatibility;
  compatibilityReason: string | null;
  upstreamStatus: McpRegistryUpstreamStatus;
  latestUpstreamVersion: string | null;
  lastReviewedVersion: string | null;
  metadataDigest: string;
  aliases: string[];
  toolCount: null;
  lastSyncedAt: string | null;
}

export interface McpCatalogueListingDetail extends McpCatalogueListingSummary {
  remotes: McpRegistryRemoteEndpoint[];
  packages: McpRegistryPackageInfo[];
  setupRequirements: McpRegistrySetupRequirements;
  provenance: {
    source: "curated" | "registry";
    curatedId: string | null;
    registryName: string | null;
    version: string | null;
    upstreamUpdatedAt: string | null;
    publishedAt: string | null;
  };
  authHints: {
    type: "oauth" | "bearer" | "none" | "unknown";
    requiredHeaders: string[];
    notes: string[];
  };
  setupSteps: string[];
}

export interface McpCatalogueSearchResult {
  entries: McpCatalogueListingSummary[];
  nextCursor: string | null;
  total: number;
  freshness: McpRegistrySyncStatus["freshness"];
  lastSyncedAt: string | null;
  stale: boolean;
}
