import { randomUUID } from "node:crypto";
import type { Database } from "../../../db/src/db.js";
import { CURATED_REGISTRY_MAPPINGS } from "./catalogue.js";
import { McpResponseTooLargeError } from "./errors.js";
import { parseOfficialRegistryPage } from "./registry-parser.js";
import {
  applyIncrementalRegistrySync,
  createRegistryStagingGeneration,
  DEFAULT_REGISTRY_INDEX_ID,
  discardInactiveRegistryGenerations,
  discardRegistryStagingGeneration,
  getRegistryCheckpoint,
  publishStagedRegistryRebuild,
  recordRegistrySyncFailure,
  releaseRegistryLease,
  renewRegistryLease,
  stageRegistryRecordBatch,
  tryAcquireRegistryLease,
} from "./registry-store.js";
import type {
  McpCuratedRegistryMapping,
  McpRegistryServerRecord,
  McpRegistrySyncConfig,
  McpRegistrySyncResult,
} from "./registry-types.js";
import { createResponseBoundedFetch } from "./response-limits.js";
import { createGuardedFetch, McpUrlError } from "./url.js";

export const DEFAULT_MCP_REGISTRY_SYNC_CONFIG: McpRegistrySyncConfig = {
  enabled: true,
  baseUrl: "https://registry.modelcontextprotocol.io",
  overlapMs: 300_000,
  pageLimit: 100,
  // Explicit global ceiling (500k records at the default page size). Full crawls
  // are staged in inactive generations per page, so memory stays page-bounded.
  maxPages: 5000,
  requestTimeoutMs: 15_000,
  maxPageBytes: 4 * 1024 * 1024,
  maxRetries: 3,
  allowPrivateUrls: false,
};

const MAX_RETRY_AFTER_MS = 30_000;
const BASE_RETRY_DELAY_MS = 500;
const MIN_LEASE_TTL_MS = 60_000;
const MAX_ERROR_MESSAGE_LENGTH = 500;
const USER_AGENT = "kasitek-agent-server/0.1";

export interface McpRegistrySyncWorkerOptions {
  fetch?: typeof fetch;
  workerId?: string;
  indexId?: string;
  mappings?: readonly McpCuratedRegistryMapping[];
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface McpRegistrySyncOnceOptions {
  mode?: "auto" | "incremental" | "rebuild";
  force?: boolean;
  signal?: AbortSignal;
}

function abortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(typeof reason === "string" && reason ? reason : "Registry sync aborted");
  error.name = "AbortError";
  return error;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(header: string | null, nowMs: number = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(seconds)) return undefined;
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, seconds * 1000));
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, timestamp - nowMs));
}

function jitteredBackoffMs(attempt: number): number {
  const ceiling = Math.min(MAX_RETRY_AFTER_MS, BASE_RETRY_DELAY_MS * 2 ** attempt);
  return Math.floor(ceiling * (0.5 + Math.random() * 0.5));
}

function redactErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const redacted = raw
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED]@")
    .replace(/([?&](?:cursor|token|access_token|api_key|key|secret|password)=)[^&\s"'<>]+/gi, "$1[REDACTED]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(/\b((?:cursor|token|secret|password|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .trim();
  return (redacted || "Registry sync failed").slice(0, MAX_ERROR_MESSAGE_LENGTH);
}

function buildServersPageUrl(
  baseUrl: string,
  pageLimit: number,
  updatedSinceIso: string | undefined,
  cursor: string | undefined,
  latestOnly: boolean,
): string {
  const normalizedBase = baseUrl.trim().replace(/\/+$/, "").replace(/\/v0\.1\/servers$/, "");
  const url = new URL(`${normalizedBase}/v0.1/servers`);
  url.searchParams.set("limit", String(pageLimit));
  if (latestOnly) {
    // Official /v0.1/servers supports version=latest to avoid crawling historical versions.
    url.searchParams.set("version", "latest");
  }
  if (updatedSinceIso) {
    // updated_since implicitly includes deleted tombstones (include_deleted always true).
    url.searchParams.set("updated_since", updatedSinceIso);
  }
  if (cursor !== undefined) {
    url.searchParams.set("cursor", cursor);
  }
  return url.toString();
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function isNonRetryableError(error: unknown): boolean {
  return error instanceof McpResponseTooLargeError || error instanceof McpUrlError;
}

export class McpRegistrySyncWorker {
  private readonly boundedFetch: typeof fetch;
  private readonly workerId: string;
  private readonly indexId: string;
  private readonly mappings: readonly McpCuratedRegistryMapping[];
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    private readonly db: Database,
    private readonly config: McpRegistrySyncConfig,
    options: McpRegistrySyncWorkerOptions = {},
  ) {
    const guardedFetch = createGuardedFetch(
      { allowPrivateUrls: config.allowPrivateUrls },
      options.fetch ?? globalThis.fetch,
    );
    this.boundedFetch = createResponseBoundedFetch(guardedFetch, {
      getMaxBytes: () => this.config.maxPageBytes,
    });
    this.workerId = options.workerId ?? `registry-sync-${randomUUID()}`;
    this.indexId = options.indexId ?? DEFAULT_REGISTRY_INDEX_ID;
    this.mappings = options.mappings ?? CURATED_REGISTRY_MAPPINGS;
    this.sleep = options.sleep ?? defaultSleep;
  }

  async syncOnce(options: McpRegistrySyncOnceOptions = {}): Promise<McpRegistrySyncResult> {
    const startedMs = Date.now();
    if (!this.config.enabled && !options.force) {
      return {
        ok: true,
        mode: "skipped",
        skippedReason: "disabled",
        pagesFetched: 0,
        recordsProcessed: 0,
        checkpoint: null,
        durationMs: Math.max(0, Date.now() - startedMs),
      };
    }

    const leaseTtlMs = Math.max(MIN_LEASE_TTL_MS, this.config.requestTimeoutMs * 4);
    const acquired = await tryAcquireRegistryLease(this.db, this.indexId, this.workerId, leaseTtlMs);
    if (!acquired) {
      return {
        ok: true,
        mode: "skipped",
        skippedReason: "lease_held",
        pagesFetched: 0,
        recordsProcessed: 0,
        checkpoint: null,
        durationMs: Math.max(0, Date.now() - startedMs),
      };
    }

    const leaseAbortController = new AbortController();
    let leaseLost = false;
    let renewInFlight: Promise<void> | null = null;
    const renewIntervalMs = Math.max(1_000, Math.floor(leaseTtlMs / 3));
    const renewTimer = setInterval(() => {
      if (renewInFlight || leaseLost) return;
      renewInFlight = renewRegistryLease(this.db, this.indexId, this.workerId, leaseTtlMs)
        .then((renewed) => {
          if (!renewed) {
            leaseLost = true;
            leaseAbortController.abort(new Error("Registry sync lease was lost"));
          }
        })
        .catch(() => {
          leaseLost = true;
          leaseAbortController.abort(new Error("Failed to renew registry sync lease"));
        })
        .finally(() => {
          renewInFlight = null;
        });
    }, renewIntervalMs);
    renewTimer.unref?.();

    const runSignal = options.signal
      ? AbortSignal.any([options.signal, leaseAbortController.signal])
      : leaseAbortController.signal;

    let effectiveMode: "bootstrap" | "incremental" | "rebuild" =
      options.mode === "rebuild" ? "rebuild" : options.mode === "incremental" ? "incremental" : "bootstrap";
    let prevCheckpoint: Date | null = null;
    let pagesFetched = 0;
    let recordsProcessed = 0;
    let stagingGeneration: string | null = null;
    let stagingPublished = false;
    const deduped = new Map<string, McpRegistryServerRecord>();

    try {
      const state = await getRegistryCheckpoint(this.db, this.indexId);
      prevCheckpoint = state.checkpoint;

      const requestedMode = options.mode ?? "auto";
      if (requestedMode === "rebuild") {
        effectiveMode = "rebuild";
      } else if (requestedMode === "incremental") {
        effectiveMode = prevCheckpoint ? "incremental" : "bootstrap";
      } else {
        effectiveMode = prevCheckpoint ? "incremental" : "bootstrap";
      }

      // Capture syncStartedAt before page 1 so updates racing our crawl are re-read next cycle.
      const syncStartedAt = new Date();
      const updatedSinceIso =
        effectiveMode === "incremental" && prevCheckpoint
          ? new Date(prevCheckpoint.getTime() - this.config.overlapMs).toISOString()
          : undefined;

      if (effectiveMode !== "incremental") {
        // Full crawls are staged in bounded page batches so an aborted or limited
        // sync can never expose partial results or retain a full in-memory catalogue.
        await discardInactiveRegistryGenerations(this.db, this.indexId);
        stagingGeneration = createRegistryStagingGeneration();
      }

      const seenCursors = new Set<string>();
      let cursor: string | undefined;

      for (;;) {
        if (runSignal.aborted) throw abortError(runSignal);
        if (pagesFetched >= this.config.maxPages) {
          throw new Error(`Registry sync exceeded maxPages (${this.config.maxPages})`);
        }

        // Bootstrap/rebuild only need the latest version per server; incremental keeps
        // the unfiltered updated_since crawl so deleted tombstones are not dropped.
        const latestOnly = effectiveMode !== "incremental";
        const pageUrl = buildServersPageUrl(
          this.config.baseUrl,
          this.config.pageLimit,
          updatedSinceIso,
          cursor,
          latestOnly,
        );
        const response = await this.fetchPageWithRetry(pageUrl, runSignal, options.signal);
        pagesFetched += 1;

        const payload: unknown = await response.json();
        if (typeof payload === "object" && payload !== null && "metadata" in payload) {
          const metadata = (payload as { metadata?: unknown }).metadata;
          if (typeof metadata === "object" && metadata !== null) {
            const rawCursor =
              (metadata as { nextCursor?: unknown; next_cursor?: unknown }).nextCursor ??
              (metadata as { nextCursor?: unknown; next_cursor?: unknown }).next_cursor;
            if (
              rawCursor !== undefined &&
              rawCursor !== null &&
              (typeof rawCursor !== "string" || rawCursor.trim().length === 0)
            ) {
              throw new Error("Registry returned an invalid empty pagination cursor");
            }
          }
        }
        const parsed = parseOfficialRegistryPage(payload, this.mappings, {
          allowHttpRemotes: this.config.allowPrivateUrls,
        });
        if (stagingGeneration) {
          await stageRegistryRecordBatch(this.db, this.indexId, stagingGeneration, parsed.records);
          recordsProcessed += parsed.records.length;
        } else {
          for (const record of parsed.records) {
            deduped.set(`${record.registryName}\0${record.version}`, record);
          }
        }

        if (parsed.nextCursor === undefined) break;
        if (typeof parsed.nextCursor !== "string" || parsed.nextCursor.trim().length === 0) {
          throw new Error("Registry returned an invalid empty pagination cursor");
        }
        if (seenCursors.has(parsed.nextCursor)) {
          throw new Error("Registry pagination cursor loop detected");
        }
        seenCursors.add(parsed.nextCursor);
        cursor = parsed.nextCursor;
      }

      if (leaseLost) {
        throw new Error("Registry sync lease was lost before commit");
      }
      if (runSignal.aborted) {
        throw abortError(runSignal);
      }

      const durationMs = Math.max(0, Date.now() - startedMs);
      if (stagingGeneration) {
        const published = await publishStagedRegistryRebuild(
          this.db,
          this.indexId,
          stagingGeneration,
          syncStartedAt,
          durationMs,
        );
        stagingPublished = true;
        recordsProcessed = published.recordsProcessed;
      } else {
        const records = [...deduped.values()];
        recordsProcessed = records.length;
        await applyIncrementalRegistrySync(this.db, this.indexId, records, syncStartedAt, durationMs);
      }

      return {
        ok: true,
        mode: effectiveMode,
        pagesFetched,
        recordsProcessed,
        checkpoint: syncStartedAt.toISOString(),
        durationMs,
      };
    } catch (error) {
      if (stagingGeneration && !stagingPublished) {
        await discardRegistryStagingGeneration(this.db, this.indexId, stagingGeneration).catch(
          () => undefined,
        );
      }
      const durationMs = Math.max(0, Date.now() - startedMs);
      const errorMessage = redactErrorMessage(error);
      if (!leaseLost) {
        await recordRegistrySyncFailure(this.db, this.indexId, durationMs, errorMessage).catch(
          () => undefined,
        );
      }
      return {
        ok: false,
        mode: effectiveMode,
        pagesFetched,
        recordsProcessed: stagingGeneration ? recordsProcessed : deduped.size,
        checkpoint: prevCheckpoint ? prevCheckpoint.toISOString() : null,
        durationMs,
        error: errorMessage,
      };
    } finally {
      clearInterval(renewTimer);
      if (renewInFlight) {
        await renewInFlight.catch(() => undefined);
      }
      await releaseRegistryLease(this.db, this.indexId, this.workerId).catch(() => undefined);
    }
  }

  private async fetchPageWithRetry(
    url: string,
    runSignal: AbortSignal,
    callerSignal?: AbortSignal,
  ): Promise<Response> {
    const maxRetries = Math.max(0, this.config.maxRetries);
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (runSignal.aborted) throw abortError(runSignal);

      const timeoutController = new AbortController();
      const timeoutTimer = setTimeout(() => {
        timeoutController.abort(new Error(`Registry request timed out after ${this.config.requestTimeoutMs}ms`));
      }, this.config.requestTimeoutMs);
      timeoutTimer.unref?.();

      const requestSignal = AbortSignal.any([runSignal, timeoutController.signal]);
      try {
        const response = await this.boundedFetch(url, {
          method: "GET",
          headers: {
            Accept: "application/json",
            "Accept-Encoding": "gzip",
            "User-Agent": USER_AGENT,
          },
          signal: requestSignal,
        });
        clearTimeout(timeoutTimer);

        if (response.ok) return response;

        const retryable = isRetryableStatus(response.status);
        const retryAfterMs = retryable
          ? parseRetryAfterMs(response.headers.get("retry-after"))
          : undefined;
        await response.body?.cancel().catch(() => undefined);

        if (retryable && attempt < maxRetries) {
          const delayMs = retryAfterMs ?? jitteredBackoffMs(attempt);
          await this.sleep(delayMs, runSignal);
          continue;
        }
        throw new Error(`Registry HTTP ${response.status}`);
      } catch (error) {
        clearTimeout(timeoutTimer);
        if (callerSignal?.aborted || runSignal.aborted) {
          throw abortError(runSignal);
        }
        if (isNonRetryableError(error) || attempt >= maxRetries) {
          throw error;
        }
        // Do not retry non-retryable HTTP status errors thrown above.
        if (error instanceof Error && /^Registry HTTP (?!429$|5\d\d$)\d+$/.test(error.message)) {
          throw error;
        }
        await this.sleep(jitteredBackoffMs(attempt), runSignal);
      }
    }
    throw new Error("Registry request failed after retries");
  }
}
