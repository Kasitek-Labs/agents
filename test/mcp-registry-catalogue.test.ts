import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  DEFAULT_MCP_REGISTRY_SYNC_CONFIG,
  DEFAULT_REGISTRY_INDEX_ID,
  MCP_CATALOGUE,
  McpRegistrySyncWorker,
  createMcpConnectionService,
  releaseRegistryLease,
  stableRegistryId,
  tryAcquireRegistryLease,
  type McpRegistrySyncConfig,
} from "../packages/core/src/mcp/index.js";
import { loadTools } from "../packages/core/src/executor.js";
import { buildAgentDefinition } from "../packages/core/src/runtime.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for MCP registry catalogue tests");

interface MockTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

interface RegistryResponseSpec {
  status?: number;
  headers?: Record<string, string>;
  body: unknown;
}

interface RegistryServerHandle {
  url: string;
  requests: URL[];
  setHandler: (handler: (url: URL, index: number) => RegistryResponseSpec) => void;
  close: () => Promise<void>;
}

const OFFICIAL_META_KEY = "io.modelcontextprotocol.registry/official";

let db: Database;
let app: FastifyInstance;
let mcpServer: ReturnType<typeof createServer>;
let mcpUrl = "";
let registry: RegistryServerHandle;
let listHandler: (cursor: string | undefined) => { tools: MockTool[]; nextCursor?: string } | null;
let callHandler: (name: string, args: Record<string, unknown>) => { content: unknown; isError?: boolean };
const listRequests: Array<string | undefined> = [];
const calledTools: Array<{ name: string; args: Record<string, unknown> }> = [];

function makeSyncConfig(baseUrl: string, overrides: Partial<McpRegistrySyncConfig> = {}): McpRegistrySyncConfig {
  return {
    enabled: true,
    baseUrl,
    overlapMs: 300_000,
    pageLimit: 2,
    maxPages: 20,
    requestTimeoutMs: 5_000,
    maxPageBytes: 1024 * 1024,
    maxRetries: 2,
    allowPrivateUrls: true,
    ...overrides,
  };
}

function makeConfig(
  baseUrl: string,
  syncOverrides: Partial<McpRegistrySyncConfig> = {},
): ServerConfig {
  return {
    port: 0,
    databaseUrl: databaseUrl!,
    apiKey: "key-a",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { apiKey: "", model: "scripted" },
    workerId: "mcp-registry-catalogue-test",
    registrationMode: "invite",
    publicBaseUrl: "http://localhost:3100",
    mcp: {
      enabled: true,
      catalogueEnabled: true,
      allowPrivateUrls: true,
      requestTimeoutMs: 5_000,
      maxConnectionsPerTenant: 20,
      discoveryCacheTtlMs: 60_000,
      registrySync: makeSyncConfig(baseUrl, syncOverrides),
    },
  } as ServerConfig;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function writeJson(
  response: ServerResponse,
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
}

function startMockMcp(): Promise<void> {
  mcpServer = createServer(async (request, response) => {
    if (request.method === "GET" || request.method === "DELETE") {
      response.writeHead(request.method === "GET" ? 405 : 200);
      response.end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405);
      response.end();
      return;
    }
    const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    if (
      requestUrl.searchParams.get("auth") === "bearer" &&
      request.headers.authorization !== "Bearer keep-my-secret"
    ) {
      writeJson(response, { error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });
      return;
    }
    const raw = await readBody(request);
    const message = JSON.parse(raw) as {
      id?: string | number;
      method?: string;
      params?: { protocolVersion?: string; cursor?: string; name?: string; arguments?: Record<string, unknown> };
    };
    if (message.method === "initialize") {
      response.setHeader("mcp-session-id", "registry-catalogue-session");
      writeJson(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-mcp-registry", version: "1.0.0" },
        },
      });
      return;
    }
    if (message.method === "notifications/initialized") {
      response.writeHead(202);
      response.end();
      return;
    }
    if (message.method === "tools/list") {
      const cursor = message.params?.cursor;
      listRequests.push(cursor);
      const page = listHandler(cursor);
      if (!page) {
        writeJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32603, message: "mock list failure" },
        });
        return;
      }
      writeJson(response, { jsonrpc: "2.0", id: message.id, result: page });
      return;
    }
    if (message.method === "tools/call") {
      const name = String(message.params?.name ?? "");
      const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
      calledTools.push({ name, args });
      writeJson(response, { jsonrpc: "2.0", id: message.id, result: callHandler(name, args) });
      return;
    }
    writeJson(response, {
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `unknown ${message.method}` },
    });
  });
  return new Promise((resolve) => {
    mcpServer.listen(0, "127.0.0.1", () => {
      const address = mcpServer.address() as { port: number };
      mcpUrl = `http://127.0.0.1:${address.port}/mcp`;
      resolve();
    });
  });
}

async function startMockRegistry(): Promise<RegistryServerHandle> {
  const requests: URL[] = [];
  let closed = false;
  let handler: (url: URL, index: number) => RegistryResponseSpec = () => ({
    body: { servers: [], metadata: {} },
  });
  const server = createServer((request, response) => {
    const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method !== "GET" || requestUrl.pathname !== "/v0.1/servers") {
      writeJson(response, { error: "not found" }, 404);
      return;
    }
    const index = requests.length;
    requests.push(requestUrl);
    const spec = handler(requestUrl, index);
    writeJson(response, spec.body, spec.status ?? 200, spec.headers);
  });
  const url = await new Promise<string>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
  return {
    url,
    requests,
    setHandler(next) {
      handler = next;
    },
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function registryItem(opts: {
  name: string;
  version: string;
  title?: string;
  description?: string;
  isLatest?: boolean;
  status?: "active" | "deprecated" | "deleted";
  publishedAt?: string;
  updatedAt?: string;
  remotes?: Array<Record<string, unknown>>;
  packages?: Array<Record<string, unknown>>;
  websiteUrl?: string;
  repository?: Record<string, unknown> | string;
  icons?: Array<Record<string, unknown>>;
}): Record<string, unknown> {
  return {
    server: {
      name: opts.name,
      version: opts.version,
      ...(opts.title !== undefined ? { title: opts.title } : {}),
      description: opts.description ?? `${opts.name} description`,
      ...(opts.remotes !== undefined ? { remotes: opts.remotes } : {}),
      ...(opts.packages !== undefined ? { packages: opts.packages } : {}),
      ...(opts.websiteUrl !== undefined ? { websiteUrl: opts.websiteUrl } : {}),
      ...(opts.repository !== undefined ? { repository: opts.repository } : {}),
      ...(opts.icons !== undefined ? { icons: opts.icons } : {}),
    },
    _meta: {
      [OFFICIAL_META_KEY]: {
        status: opts.status ?? "active",
        isLatest: opts.isLatest ?? true,
        publishedAt: opts.publishedAt ?? "2026-12-01T00:00:00.000Z",
        updatedAt: opts.updatedAt ?? "2026-12-20T00:00:00.000Z",
      },
    },
  };
}

const basicTool = (name: string): MockTool => ({
  name,
  description: `${name} tool`,
  inputSchema: { type: "object", properties: { id: { type: "string" } } },
});

async function api(
  instance: FastifyInstance,
  method: string,
  url: string,
  payload?: unknown,
  key = "key-a",
) {
  const response = await instance.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await startMockMcp();
  registry = await startMockRegistry();
});

afterAll(async () => {
  if (app) await app.close();
  await registry.close();
  await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
  if (db) await db.pool.end();
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    apiKey: "key-a",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Beta",
    principalId: "principal-b",
    role: "admin",
    apiKey: "key-b",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Alpha",
    principalId: "principal-user",
    role: "user",
    apiKey: "user-key",
  });
  registry.requests.length = 0;
  registry.setHandler(() => ({ body: { servers: [], metadata: {} } }));
  listRequests.length = 0;
  calledTools.length = 0;
  listHandler = () => ({ tools: [] });
  callHandler = (name) => ({ content: [{ type: "text", text: `called:${name}` }], isError: false });
  app = buildApp({ db, config: makeConfig(registry.url), modelFactory: () => createScriptedModelAdapter([]) });
  await app.ready();
});

describe("MCP Official Registry sync and combined catalogue (#177 §5)", () => {
  it("uses a bounded on-demand config with no startup sync, and background triggers honor disabled", async () => {
    expect(DEFAULT_MCP_REGISTRY_SYNC_CONFIG.enabled).toBe(true);
    expect(DEFAULT_MCP_REGISTRY_SYNC_CONFIG.pageLimit).toBe(100);
    expect(DEFAULT_MCP_REGISTRY_SYNC_CONFIG.maxPages).toBe(5000);
    expect("intervalMs" in DEFAULT_MCP_REGISTRY_SYNC_CONFIG).toBe(false);

    // Building/readying the default app performs no upstream registry requests.
    expect(registry.requests).toHaveLength(0);
    const initialStatus = await api(app, "GET", "/v1/mcp/catalogue/status", undefined, "user-key");
    expect(initialStatus.body.status.freshness).toBe("never_synced");

    const disabledConfig = makeConfig(registry.url, { enabled: false });
    const disableService = createMcpConnectionService(db, disabledConfig);
    const disabledApp = buildApp({
      db,
      config: disabledConfig,
      mcp: disableService,
      modelFactory: () => createScriptedModelAdapter([]),
    });
    await disabledApp.ready();
    try {
      const triggered = await api(
        disabledApp,
        "POST",
        "/v1/mcp/catalogue/sync",
        { background: true, mode: "rebuild" },
        "user-key",
      );
      expect(triggered.status).toBe(200);
      expect(triggered.body).toMatchObject({
        accepted: false,
        reason: "disabled",
        status: { enabled: false, syncing: false, freshness: "disabled" },
      });
      expect(registry.requests).toHaveLength(0);

      // Manual admin refresh still intentionally opts out with force:true.
      const manual = await api(disabledApp, "POST", "/v1/mcp/catalogue/sync", { mode: "auto" });
      expect(manual.status).toBe(200);
      expect(manual.body.result.ok).toBe(true);
      expect(registry.requests).toHaveLength(1);
    } finally {
      await disabledApp.close();
    }
  });

  it("syncs more than 100 pages with version=latest on bootstrap and keeps tombstones on incremental", async () => {
    const totalPages = 105;
    registry.setHandler((url) => {
      const cursor = url.searchParams.get("cursor");
      const page = cursor ? Number.parseInt(cursor.replace("page-", ""), 10) : 1;
      return {
        body: {
          servers: [
            registryItem({
              name: `io.example/page-${page}`,
              version: "1.0.0",
              title: `Page ${page}`,
              remotes: [{ type: "streamable-http", url: `https://page-${page}.example.com/mcp` }],
            }),
          ],
          metadata: page < totalPages ? { nextCursor: `page-${page + 1}` } : {},
        },
      };
    });
    const worker = new McpRegistrySyncWorker(
      db,
      makeSyncConfig(registry.url, { pageLimit: 1, maxPages: 1000 }),
      { workerId: "many-pages-worker", sleep: async () => {} },
    );
    const bootstrap = await worker.syncOnce({ mode: "auto" });
    expect(bootstrap.ok).toBe(true);
    expect(bootstrap.mode).toBe("bootstrap");
    expect(bootstrap.pagesFetched).toBe(totalPages);
    expect(bootstrap.recordsProcessed).toBe(totalPages);
    expect(registry.requests).toHaveLength(totalPages);
    expect(registry.requests.every((url) => url.searchParams.get("version") === "latest")).toBe(true);
    expect(registry.requests.every((url) => url.searchParams.get("limit") === "1")).toBe(true);

    // Incremental crawl must omit version=latest (official contract keeps updated_since tombstones).
    registry.requests.length = 0;
    registry.setHandler(() => ({
      body: {
        servers: [
          registryItem({
            name: "io.example/page-1",
            version: "1.0.0",
            title: "Page 1 deleted",
            status: "deleted",
            updatedAt: "2026-12-21T00:00:00.000Z",
            remotes: [{ type: "streamable-http", url: "https://page-1.example.com/mcp" }],
          }),
        ],
        metadata: {},
      },
    }));
    const incremental = await worker.syncOnce({ mode: "incremental" });
    expect(incremental.ok).toBe(true);
    expect(incremental.mode).toBe("incremental");
    expect(registry.requests).toHaveLength(1);
    expect(registry.requests[0]?.searchParams.get("version")).toBeNull();
    expect(registry.requests[0]?.searchParams.get("updated_since")).toBeTruthy();

    const status = await api(app, "GET", "/v1/mcp/catalogue/status");
    expect(status.body.status.counts.total).toBe(totalPages - 1);
    const search = await api(
      app,
      "GET",
      "/v1/mcp/catalogue/search?source=registry&compatibility=connectable&limit=1",
    );
    expect(search.body.total).toBe(totalPages - 1);
    expect(
      (search.body.entries as Array<Record<string, any>>).some(
        (entry) => entry.registryName === "io.example/page-1",
      ),
    ).toBe(false);
  });

  it("stages full-crawl pages into an inactive generation and discards staging on failure", async () => {
    registry.setHandler(() => ({
      body: {
        servers: [
          registryItem({
            name: "io.example/active-before-staging",
            version: "1.0.0",
            title: "Active Before Staging",
            remotes: [{ type: "streamable-http", url: "https://active.example.com/mcp" }],
          }),
        ],
        metadata: {},
      },
    }));
    const initial = await api(app, "POST", "/v1/mcp/catalogue/sync", { mode: "auto" });
    expect(initial.body.result.ok).toBe(true);
    const activeGeneration = initial.body.status.activeGeneration as string;

    registry.setHandler((url) => {
      const cursor = url.searchParams.get("cursor");
      if (!cursor) {
        return {
          body: {
            servers: [
              registryItem({
                name: "io.example/staged-page-1",
                version: "1.0.0",
                remotes: [{ type: "streamable-http", url: "https://staged1.example.com/mcp" }],
              }),
            ],
            metadata: { nextCursor: "staged-page-2" },
          },
        };
      }
      if (cursor === "staged-page-2") {
        return {
          body: {
            servers: [
              registryItem({
                name: "io.example/staged-page-2",
                version: "1.0.0",
                remotes: [{ type: "streamable-http", url: "https://staged2.example.com/mcp" }],
              }),
            ],
            metadata: { nextCursor: "staged-page-3" },
          },
        };
      }
      return { status: 500, headers: { "retry-after": "0" }, body: { error: "staging failure" } };
    });

    let stagedSnapshot: Array<{ generation: string; count: number }> = [];
    const observingFetch: typeof fetch = async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(rawUrl).searchParams.get("cursor") === "staged-page-2") {
        stagedSnapshot = await db.query<{ generation: string; count: number }>(
          `
            select generation, count(*)::int as count
            from mcp_registry_servers
            where index_id = $1
            group by generation
            order by generation
          `,
          [DEFAULT_REGISTRY_INDEX_ID],
        );
      }
      return fetch(input, init);
    };
    const stagedWorker = new McpRegistrySyncWorker(db, makeSyncConfig(registry.url), {
      fetch: observingFetch,
      sleep: async () => {},
    });
    const failed = await stagedWorker.syncOnce({ mode: "rebuild" });
    expect(failed.ok).toBe(false);

    const activeDuringStaging = stagedSnapshot.find((row) => row.generation === activeGeneration);
    const inactiveDuringStaging = stagedSnapshot.find((row) => row.generation !== activeGeneration);
    expect(activeDuringStaging?.count).toBe(1);
    expect(inactiveDuringStaging?.count).toBe(1);

    const activeAfterFailure = (await api(app, "GET", "/v1/mcp/catalogue/status")).body.status
      .activeGeneration;
    expect(activeAfterFailure).toBe(activeGeneration);
    const stagingRows = await db.one<{ count: number }>(
      `select count(*)::int as count from mcp_registry_servers where index_id = $1 and generation <> $2`,
      [DEFAULT_REGISTRY_INDEX_ID, activeGeneration],
    );
    expect(stagingRows?.count).toBe(0);
    const search = await api(app, "GET", "/v1/mcp/catalogue/search?source=registry");
    expect((search.body.entries as Array<Record<string, any>>).map((entry) => entry.registryName)).toEqual([
      "io.example/active-before-staging",
    ]);
  });

  it("serves cached reads non-blockingly and coalesces app-triggered background sync", async () => {
    const specs: RegistryResponseSpec[] = [];
    let fetchCalls = 0;
    let markFirstPageStarted!: () => void;
    const firstPageStarted = new Promise<void>((resolve) => {
      markFirstPageStarted = resolve;
    });
    let releaseFirstPage!: () => void;
    const firstPageGate = new Promise<void>((resolve) => {
      releaseFirstPage = resolve;
    });
    const blockingFetch: typeof fetch = async () => {
      fetchCalls += 1;
      markFirstPageStarted();
      await firstPageGate;
      return new Response(
        JSON.stringify(
          specs.shift()?.body ?? {
            servers: [
              registryItem({
                name: "io.example/background-triggered",
                version: "1.0.0",
                title: "Background Triggered",
                remotes: [{ type: "streamable-http", url: "https://background.example.com/mcp" }],
              }),
            ],
            metadata: {},
          },
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const backgroundConfig = makeConfig(registry.url);
    const backgroundService = createMcpConnectionService(db, backgroundConfig, {
      fetch: blockingFetch,
    });
    const backgroundApp = buildApp({
      db,
      config: backgroundConfig,
      mcp: backgroundService,
      modelFactory: () => createScriptedModelAdapter([]),
    });
    await backgroundApp.ready();
    try {
      expect(fetchCalls).toBe(0);

      // Existing DB lease held by another worker -> coalesced, no upstream call.
      expect(await tryAcquireRegistryLease(db, DEFAULT_REGISTRY_INDEX_ID, "external-holder", 60_000)).toBe(true);
      const leaseBusy = await api(
        backgroundApp,
        "POST",
        "/v1/mcp/catalogue/sync",
        { background: true },
        "user-key",
      );
      expect(leaseBusy.status).toBe(200);
      expect(leaseBusy.body).toMatchObject({
        accepted: false,
        reason: "in_progress",
        status: { syncing: true },
      });
      expect(fetchCalls).toBe(0);
      await releaseRegistryLease(db, DEFAULT_REGISTRY_INDEX_ID, "external-holder");

      const triggerStart = performance.now();
      const first = await api(
        backgroundApp,
        "POST",
        "/v1/mcp/catalogue/sync",
        { background: true, mode: "rebuild" },
        "user-key",
      );
      expect(first.status).toBe(202);
      expect(first.body).toMatchObject({
        accepted: true,
        reason: "started",
        status: { syncing: true },
      });
      expect(performance.now() - triggerStart).toBeLessThan(1000);
      await firstPageStarted;
      const activeStatus = await api(
        backgroundApp,
        "GET",
        "/v1/mcp/catalogue/status",
        undefined,
        "user-key",
      );
      expect(activeStatus.body.status.syncing).toBe(true);

      // Cached reads remain non-blocking while the upstream page is held.
      const readStart = performance.now();
      const cachedSearch = await api(
        backgroundApp,
        "GET",
        "/v1/mcp/catalogue/search?limit=50",
        undefined,
        "user-key",
      );
      expect(cachedSearch.status).toBe(200);
      expect(cachedSearch.body.total).toBe(24);
      expect(cachedSearch.body.freshness).toBe("never_synced");
      expect(performance.now() - readStart).toBeLessThan(1000);

      // Immediate in-process trigger coalesces to one running sync.
      const coalesced = await api(
        backgroundApp,
        "POST",
        "/v1/mcp/catalogue/sync",
        { background: true },
        "user-key",
      );
      expect(coalesced.status).toBe(200);
      expect(coalesced.body).toMatchObject({
        accepted: false,
        reason: "in_progress",
        status: { syncing: true },
      });
      expect(fetchCalls).toBe(1);

      releaseFirstPage();
      let synced = false;
      for (let i = 0; i < 100 && !synced; i += 1) {
        const status = await api(backgroundApp, "GET", "/v1/mcp/catalogue/status", undefined, "user-key");
        synced = status.body.status.lastSucceededAt !== null && status.body.status.syncing === false;
        if (!synced) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(synced).toBe(true);
      expect(fetchCalls).toBe(1);
      const registrySearch = await api(
        backgroundApp,
        "GET",
        "/v1/mcp/catalogue/search?source=registry&q=Background%20Triggered",
        undefined,
        "user-key",
      );
      expect(registrySearch.status).toBe(200);
      expect(registrySearch.body.entries).toHaveLength(1);
      expect(registrySearch.body.entries[0]?.name).toBe("Background Triggered");
    } finally {
      releaseFirstPage();
      await backgroundApp.close();
    }
  });

  it("merges multi-page registry data with curation, filters incompatible/deprecated/deleted entries, sanitizes untrusted metadata, preserves legacy catalogue, and paginates deterministically", async () => {
    registry.setHandler((url) => {
      const cursor = url.searchParams.get("cursor");
      if (!cursor) {
        return {
          body: {
            servers: [
              // Curated overlap: merges into "github" without creating a duplicate card.
              registryItem({
                name: "io.github.github/github-mcp-server",
                version: "1.10.0",
                title: "Upstream GitHub Title",
                description: "Upstream GitHub description should lose to curated copy",
                isLatest: true,
                remotes: [{ type: "streamable-http", url: "https://api.githubcopilot.com/mcp/" }],
              }),
              // Older version with lexically higher string than 1.10.0 must not win.
              registryItem({
                name: "io.github.github/github-mcp-server",
                version: "1.2.0",
                title: "Older GitHub",
                description: "Old version",
                isLatest: false,
                remotes: [{ type: "streamable-http", url: "https://api.githubcopilot.com/mcp/" }],
              }),
            ],
            metadata: { nextCursor: "page-2" },
          },
        };
      }
      if (cursor === "page-2") {
        return {
          body: {
            servers: [
              // Overlapping duplicate from updated_since window; latest copy updates metadata cleanly.
              registryItem({
                name: "io.github.github/github-mcp-server",
                version: "1.10.0",
                title: "Upstream GitHub Title",
                description: "Refreshed upstream GitHub description",
                isLatest: true,
                remotes: [{ type: "streamable-http", url: "https://api.githubcopilot.com/mcp/" }],
              }),
              // Unrelated community server sharing "GitHub" in display name must stay distinct.
              registryItem({
                name: "io.example/github-helper",
                version: "0.5.0",
                title: "GitHub Helper",
                description: '<script>alert("xss")</script>Community <b>helper</b> tools',
                websiteUrl: "javascript:alert(1)",
                repository: { url: "javascript:evil()" },
                icons: [
                  { src: "data:image/svg+xml;base64,PHN2Zz4=" },
                  { src: "javascript:alert(2)" },
                ],
                remotes: [{ type: "streamable-http", url: "https://helper.example.com/mcp" }],
              }),
            ],
            metadata: { nextCursor: "page-3" },
          },
        };
      }
      if (cursor === "page-3") {
        return {
          body: {
            servers: [
              // Package-only / stdio-only entry must be classified incompatible and hidden by default.
              registryItem({
                name: "io.example/stdio-only",
                version: "1.0.0",
                title: "Stdio Only Tool",
                description: "Runs only via local npx stdio",
                packages: [{ registryType: "npm", identifier: "@example/stdio-only", transport: { type: "stdio" } }],
              }),
              // Deprecated entry must be hidden unless includeDeprecated=true.
              registryItem({
                name: "io.example/deprecated-server",
                version: "1.0.0",
                title: "Deprecated Server",
                description: "Old remote server",
                status: "deprecated",
                remotes: [{ type: "streamable-http", url: "https://deprecated.example.com/mcp" }],
              }),
              // Deleted entry must always stay hidden from search.
              registryItem({
                name: "io.example/deleted-server",
                version: "1.0.0",
                title: "Deleted Server",
                description: "Removed remote server",
                status: "deleted",
                remotes: [{ type: "streamable-http", url: "https://deleted.example.com/mcp" }],
              }),
              // Valid community server with non-lexical version selection (1.10.0 isLatest vs 1.2.0).
              registryItem({
                name: "io.example/alpha-remote",
                version: "1.2.0",
                title: "Alpha Remote Old",
                isLatest: false,
                remotes: [{ type: "streamable-http", url: "https://alpha-old.example.com/mcp" }],
              }),
              registryItem({
                name: "io.example/alpha-remote",
                version: "1.10.0",
                title: "Alpha Remote",
                isLatest: true,
                websiteUrl: "https://alpha.example.com/docs",
                icons: [{ src: "https://alpha.example.com/icon.png" }],
                remotes: [{ type: "streamable-http", url: "https://alpha.example.com/mcp" }],
              }),
            ],
            metadata: {},
          },
        };
      }
      return { status: 400, body: { error: "unexpected cursor" } };
    });

    const synced = await api(app, "POST", "/v1/mcp/catalogue/sync", { mode: "auto" });
    expect(synced.status).toBe(200);
    expect(synced.body.result.ok).toBe(true);
    expect(synced.body.result.pagesFetched).toBe(3);

    // Legacy /v1/mcp/catalogue keeps exact shape and 24 curated entries.
    const legacy = await api(app, "GET", "/v1/mcp/catalogue");
    expect(legacy.status).toBe(200);
    expect(Object.keys(legacy.body)).toEqual(["entries"]);
    expect(legacy.body.entries).toHaveLength(24);
    expect(MCP_CATALOGUE).toHaveLength(24);

    // Search for "github": merged curated card wins, community "GitHub Helper" stays distinct, no duplicates.
    const githubSearch = await api(app, "GET", "/v1/mcp/catalogue/search?q=github");
    expect(githubSearch.status).toBe(200);
    const githubEntries = githubSearch.body.entries as Array<Record<string, any>>;
    const matchedCurated = githubEntries.filter(
      (entry) => entry.registryName === "io.github.github/github-mcp-server",
    );
    expect(matchedCurated).toHaveLength(1);
    expect(matchedCurated[0]).toMatchObject({
      id: "github",
      source: "curated",
      verification: "verified",
      name: "GitHub",
      description: "Triage issues, pull requests, CI, and repositories.",
      serverUrl: "https://api.githubcopilot.com/mcp/",
      latestUpstreamVersion: "1.10.0",
      toolCount: null,
    });
    expect(githubEntries[0]?.id).toBe("github");

    const helperId = stableRegistryId("io.example/github-helper");
    const helper = githubEntries.find((entry) => entry.id === helperId);
    expect(helper).toBeDefined();
    expect(helper).toMatchObject({
      source: "registry",
      verification: "community",
      name: "GitHub Helper",
      websiteUrl: null,
      repositoryUrl: null,
      iconUrl: null,
      toolCount: null,
    });
    expect(helper?.description).not.toContain("<script");
    expect(helper?.description).not.toContain("</script>");
    expect(helper?.description).not.toContain("<b>");
    expect(helper?.description).toContain("Community helper tools");

    // Non-lexical isLatest flag selects 1.10.0 over 1.2.0 and preserves safe https metadata.
    const alphaId = stableRegistryId("io.example/alpha-remote");
    const alphaDetail = await api(app, "GET", `/v1/mcp/catalogue/${alphaId}`);
    expect(alphaDetail.status).toBe(200);
    expect(alphaDetail.body.listing).toMatchObject({
      id: alphaId,
      name: "Alpha Remote",
      latestUpstreamVersion: "1.10.0",
      websiteUrl: "https://alpha.example.com/docs",
      iconUrl: "https://alpha.example.com/icon.png",
      toolCount: null,
    });

    // Default search hides incompatible, deprecated, and deleted entries (24 curated + 2 active compatible community).
    const defaultIds = new Set<string>();
    const defaultOrdered: Array<Record<string, any>> = [];
    let cursor: string | null = null;
    let firstCursor: string | null = null;
    do {
      const url = cursor
        ? `/v1/mcp/catalogue/search?limit=7&cursor=${encodeURIComponent(cursor)}`
        : "/v1/mcp/catalogue/search?limit=7";
      const page = await api(app, "GET", url);
      expect(page.status).toBe(200);
      expect(page.body.total).toBe(26);
      for (const entry of page.body.entries as Array<Record<string, any>>) {
        expect(defaultIds.has(entry.id)).toBe(false);
        expect(entry.toolCount).toBeNull();
        defaultIds.add(entry.id);
        defaultOrdered.push(entry);
      }
      if (!firstCursor && page.body.nextCursor) {
        firstCursor = page.body.nextCursor as string;
      }
      cursor = page.body.nextCursor as string | null;
    } while (cursor);

    expect(defaultOrdered).toHaveLength(26);
    // Verified entries rank strictly before community entries, with deterministic name/id tie-breaking.
    const firstCommunityIdx = defaultOrdered.findIndex((entry) => entry.verification === "community");
    expect(firstCommunityIdx).toBe(24);
    const verifiedNames = defaultOrdered.slice(0, 24).map((entry) => entry.name as string);
    expect(verifiedNames).toEqual([...verifiedNames].sort((a, b) => a.localeCompare(b)));
    const communityNames = defaultOrdered.slice(24).map((entry) => entry.name as string);
    expect(communityNames).toEqual(["Alpha Remote", "GitHub Helper"]);

    // Filter-bound cursor is rejected when query/filter changes.
    expect(firstCursor).toBeTruthy();
    const mismatchedCursor = await api(
      app,
      "GET",
      `/v1/mcp/catalogue/search?verification=verified&limit=7&cursor=${encodeURIComponent(firstCursor!)}`,
    );
    expect(mismatchedCursor.status).toBe(400);
    expect(mismatchedCursor.body.error.code).toBe("MCP_INVALID_CURSOR");

    // Incompatible stdio-only entry is hidden by default and visible with compatibility=incompatible.
    const stdioId = stableRegistryId("io.example/stdio-only");
    expect(defaultIds.has(stdioId)).toBe(false);
    const incompatibleSearch = await api(app, "GET", "/v1/mcp/catalogue/search?compatibility=incompatible");
    expect(incompatibleSearch.status).toBe(200);
    expect((incompatibleSearch.body.entries as Array<Record<string, any>>).map((e) => e.id)).toEqual([stdioId]);
    expect(incompatibleSearch.body.entries[0]?.compatibility).toBe("incompatible");

    // Deprecated entry appears only with includeDeprecated=true; deleted entry stays hidden even with all filters.
    const deprecatedId = stableRegistryId("io.example/deprecated-server");
    const deletedId = stableRegistryId("io.example/deleted-server");
    expect(defaultIds.has(deprecatedId)).toBe(false);
    expect(defaultIds.has(deletedId)).toBe(false);
    const withDeprecated = await api(
      app,
      "GET",
      "/v1/mcp/catalogue/search?source=registry&compatibility=all&includeDeprecated=true",
    );
    expect(withDeprecated.status).toBe(200);
    const registryIds = (withDeprecated.body.entries as Array<Record<string, any>>).map((e) => e.id);
    expect(registryIds).toContain(deprecatedId);
    expect(registryIds).not.toContain(deletedId);
  });

  it("handles page-2 failure, repeated cursor loop, 429 Retry-After, lease contention/expiry, and consistent updated_since", async () => {
    // 1. Seed initial healthy snapshot.
    registry.setHandler(() => ({
      body: {
        servers: [
          registryItem({
            name: "io.example/stable-server",
            version: "1.0.0",
            title: "Stable Server",
            remotes: [{ type: "streamable-http", url: "https://stable.example.com/mcp" }],
          }),
        ],
        metadata: {},
      },
    }));
    const initial = await api(app, "POST", "/v1/mcp/catalogue/sync", { mode: "auto" });
    expect(initial.status).toBe(200);
    expect(initial.body.result.ok).toBe(true);
    const initialCheckpoint = initial.body.status.checkpoint as string;
    const stableId = stableRegistryId("io.example/stable-server");

    // 2. Fail page 2 with a secret-looking cursor: old snapshot & checkpoint stay intact, error is sanitized.
    registry.requests.length = 0;
    registry.setHandler((url) => {
      if (!url.searchParams.get("cursor")) {
        return {
          body: {
            servers: [
              registryItem({
                name: "io.example/partial-server",
                version: "1.0.0",
                title: "Partial Server",
                remotes: [{ type: "streamable-http", url: "https://partial.example.com/mcp" }],
              }),
            ],
            metadata: { nextCursor: "secret-cursor-leak-check" },
          },
        };
      }
      return {
        status: 500,
        headers: { "retry-after": "0" },
        body: { error: "boom" },
      };
    });
    const failedPage2 = await api(app, "POST", "/v1/mcp/catalogue/sync", { mode: "incremental" });
    expect(failedPage2.status).toBe(200);
    expect(failedPage2.body.result.ok).toBe(false);
    expect(failedPage2.body.status.checkpoint).toBe(initialCheckpoint);
    expect(failedPage2.body.status.lastError).toBeTruthy();
    expect(failedPage2.body.status.lastError).not.toContain("secret-cursor-leak-check");
    expect(failedPage2.body.status.lastError).not.toContain("cursor=");
    const afterFailSearch = await api(app, "GET", "/v1/mcp/catalogue/search?source=registry");
    expect((afterFailSearch.body.entries as Array<Record<string, any>>).map((e) => e.id)).toEqual([stableId]);

    // Also confirm redactErrorMessage strips cursor and token secrets from thrown fetch errors.
    const redactingWorker = new McpRegistrySyncWorker(db, makeSyncConfig(registry.url), {
      fetch: async () => {
        throw new Error(
          "request failed for https://registry.example.com/v0.1/servers?cursor=super-secret-cur&token=my-secret-tok Authorization: Bearer secret-bearer",
        );
      },
      sleep: async () => {},
    });
    const redactedFailure = await redactingWorker.syncOnce({ mode: "incremental" });
    expect(redactedFailure.ok).toBe(false);
    expect(redactedFailure.error).not.toContain("super-secret-cur");
    expect(redactedFailure.error).not.toContain("my-secret-tok");
    expect(redactedFailure.error).not.toContain("secret-bearer");
    const statusAfterRedact = await api(app, "GET", "/v1/mcp/catalogue/status");
    expect(statusAfterRedact.body.status.checkpoint).toBe(initialCheckpoint);
    expect(statusAfterRedact.body.status.lastError).not.toContain("super-secret-cur");
    expect(statusAfterRedact.body.status.lastError).not.toContain("my-secret-tok");

    // 3. Repeated cursor loop stops cleanly and preserves old snapshot & checkpoint.
    registry.setHandler((url) => {
      const cur = url.searchParams.get("cursor");
      return {
        body: {
          servers: [
            registryItem({
              name: cur ? "io.example/loop-2" : "io.example/loop-1",
              version: "1.0.0",
              remotes: [{ type: "streamable-http", url: "https://loop.example.com/mcp" }],
            }),
          ],
          metadata: { nextCursor: "loop-cursor-secret" },
        },
      };
    });
    const loopResult = await api(app, "POST", "/v1/mcp/catalogue/sync", { mode: "incremental" });
    expect(loopResult.status).toBe(200);
    expect(loopResult.body.result.ok).toBe(false);
    expect(loopResult.body.result.error).toContain("loop");
    expect(loopResult.body.status.lastError).not.toContain("loop-cursor-secret");
    expect(loopResult.body.status.checkpoint).toBe(initialCheckpoint);
    const afterLoopSearch = await api(app, "GET", "/v1/mcp/catalogue/search?source=registry");
    expect((afterLoopSearch.body.entries as Array<Record<string, any>>).map((e) => e.id)).toEqual([stableId]);

    // 4. HTTP 429 with Retry-After: 0 retries, deduplicates overlapping records, and sends exact same updated_since on every page.
    let sent429 = false;
    registry.requests.length = 0;
    registry.setHandler((url) => {
      const cur = url.searchParams.get("cursor");
      if (!cur && !sent429) {
        sent429 = true;
        return { status: 429, headers: { "retry-after": "0" }, body: { error: "rate limited" } };
      }
      if (!cur) {
        return {
          body: {
            servers: [
              registryItem({
                name: "io.example/new-server",
                version: "1.0.0",
                title: "New Server",
                remotes: [{ type: "streamable-http", url: "https://new.example.com/mcp" }],
              }),
            ],
            metadata: { nextCursor: "inc-page-2" },
          },
        };
      }
      return {
        body: {
          servers: [
            registryItem({
              name: "io.example/new-server",
              version: "1.0.0",
              title: "New Server Updated",
              remotes: [{ type: "streamable-http", url: "https://new.example.com/mcp" }],
            }),
          ],
          metadata: {},
        },
      };
    });
    const retried = await api(app, "POST", "/v1/mcp/catalogue/sync", { mode: "incremental" });
    expect(retried.status).toBe(200);
    expect(retried.body.result.ok).toBe(true);
    expect(sent429).toBe(true);
    expect(retried.body.result.recordsProcessed).toBe(1);

    const expectedUpdatedSince = new Date(Date.parse(initialCheckpoint) - 300_000).toISOString();
    expect(registry.requests).toHaveLength(3); // 429 + page 1 retry + page 2
    const updatedSinceValues = registry.requests.map((u) => u.searchParams.get("updated_since"));
    expect(updatedSinceValues).toEqual([
      expectedUpdatedSince,
      expectedUpdatedSince,
      expectedUpdatedSince,
    ]);

    const afterRetrySearch = await api(app, "GET", "/v1/mcp/catalogue/search?q=New%20Server");
    expect(afterRetrySearch.body.entries).toHaveLength(1);
    expect(afterRetrySearch.body.entries[0]?.name).toBe("New Server Updated");

    // 5. Lease contention skips cleanly, recovers after release and after expiry, and applies idempotently.
    const worker = new McpRegistrySyncWorker(db, makeSyncConfig(registry.url), {
      workerId: "worker-contender",
    });
    expect(await tryAcquireRegistryLease(db, DEFAULT_REGISTRY_INDEX_ID, "holder-a", 60_000)).toBe(true);
    const skipped = await worker.syncOnce({ mode: "incremental" });
    expect(skipped).toMatchObject({
      ok: true,
      mode: "skipped",
      skippedReason: "lease_held",
      pagesFetched: 0,
      recordsProcessed: 0,
    });

    await releaseRegistryLease(db, DEFAULT_REGISTRY_INDEX_ID, "holder-a");
    registry.setHandler(() => ({
      body: {
        servers: [
          registryItem({
            name: "io.example/new-server",
            version: "1.0.0",
            title: "New Server Updated",
            remotes: [{ type: "streamable-http", url: "https://new.example.com/mcp" }],
          }),
        ],
        metadata: {},
      },
    }));
    const recoveredAfterRelease = await worker.syncOnce({ mode: "incremental" });
    expect(recoveredAfterRelease.ok).toBe(true);
    const countsAfterRelease = (await api(app, "GET", "/v1/mcp/catalogue/status")).body.status.counts;

    // Backdate an active lease to simulate expiry recovery.
    expect(await tryAcquireRegistryLease(db, DEFAULT_REGISTRY_INDEX_ID, "crashed-worker", 60_000)).toBe(true);
    await db.query(
      `update mcp_registry_sync_state set lease_expires_at = now() - interval '1 second' where index_id = $1`,
      [DEFAULT_REGISTRY_INDEX_ID],
    );
    const recoveredAfterExpiry = await worker.syncOnce({ mode: "incremental" });
    expect(recoveredAfterExpiry.ok).toBe(true);
    const countsAfterExpiry = (await api(app, "GET", "/v1/mcp/catalogue/status")).body.status.counts;
    expect(countsAfterExpiry).toEqual(countsAfterRelease);
    expect(countsAfterExpiry).toEqual({ total: 2, compatible: 2, curatedMatched: 0 });
  });

  it("enforces tenant isolation, zero auto-grant on sync/search, changed-listing guards, and admin-only sync", async () => {
    const regName = "io.example/isolated-server";
    const regId = stableRegistryId(regName);
    registry.setHandler(() => ({
      body: {
        servers: [
          registryItem({
            name: regName,
            version: "1.0.0",
            title: "Isolated Server",
            remotes: [{ type: "streamable-http", url: mcpUrl }],
          }),
        ],
        metadata: {},
      },
    }));

    // Non-admin cannot trigger manual sync.
    const forbidden = await api(app, "POST", "/v1/mcp/catalogue/sync", { mode: "auto" }, "user-key");
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe("FORBIDDEN");

    // Syncing and searching never create tools or connections.
    const synced = await api(app, "POST", "/v1/mcp/catalogue/sync", { mode: "auto" });
    expect(synced.status).toBe(200);
    await api(app, "GET", "/v1/mcp/catalogue/search");
    await api(app, "GET", `/v1/mcp/catalogue/${regId}`);
    const toolsCount = await db.one<{ count: number }>(`select count(*)::int as count from tools`);
    const connCount = await db.one<{ count: number }>(`select count(*)::int as count from mcp_connections`);
    expect(toolsCount?.count).toBe(0);
    expect(connCount?.count).toBe(0);

    // Tenant A configures a GitHub OAuth app and connects the registry listing.
    const oauthPut = await api(app, "PUT", "/v1/mcp/oauth-apps/github", {
      clientId: "tenant-a-client-id",
      clientSecret: "tenant-a-client-secret",
    });
    expect(oauthPut.status).toBe(200);

    const detailA = await api(app, "GET", `/v1/mcp/catalogue/${regId}`);
    expect(detailA.status).toBe(200);
    const digest = detailA.body.listing.metadataDigest as string;

    // Changed-listing guards: stale digest and mismatched remote URL both fail with 409 MCP_CATALOGUE_LISTING_CHANGED.
    const staleDigest = await api(app, "POST", "/v1/mcp/connections", {
      name: "Stale Digest Connect",
      catalogueId: regId,
      serverUrl: mcpUrl,
      authType: "none",
      expectedListingDigest: "0".repeat(64),
    });
    expect(staleDigest.status).toBe(409);
    expect(staleDigest.body.error.code).toBe("MCP_CATALOGUE_LISTING_CHANGED");

    const mismatchedUrl = await api(app, "POST", "/v1/mcp/connections", {
      name: "Wrong Url Connect",
      catalogueId: regId,
      serverUrl: `${mcpUrl}/unexpected`,
      authType: "none",
      expectedListingDigest: digest,
    });
    expect(mismatchedUrl.status).toBe(409);
    expect(mismatchedUrl.body.error.code).toBe("MCP_CATALOGUE_LISTING_CHANGED");

    // Valid connect for Tenant A.
    listHandler = () => ({ tools: [basicTool("ping")] });
    const createdA = await api(app, "POST", "/v1/mcp/connections", {
      name: "Tenant A Registry",
      catalogueId: regId,
      serverUrl: mcpUrl,
      authType: "none",
      expectedListingDigest: digest,
    });
    expect(createdA.status).toBe(201);

    // Tenant A sees its own OAuth setup and connection count; Tenant B sees neither.
    const searchA = await api(app, "GET", "/v1/mcp/catalogue/search?q=github", undefined, "key-a");
    const githubA = (searchA.body.entries as Array<Record<string, any>>).find((e) => e.id === "github");
    expect(githubA?.oauthApp).toMatchObject({ configured: true, workspaceConfigured: true, source: "workspace" });
    const searchRegA = await api(app, "GET", "/v1/mcp/catalogue/search?source=registry", undefined, "key-a");
    expect(searchRegA.body.entries[0]?.connectionCount).toBe(1);
    expect(searchRegA.body.entries[0]?.connection?.id).toBe(createdA.body.connection.id);
    const listingA = await api(app, "GET", `/v1/mcp/catalogue/${regId}`, undefined, "key-a");
    expect(listingA.body.listing.connectionCount).toBe(1);

    const searchB = await api(app, "GET", "/v1/mcp/catalogue/search?q=github", undefined, "key-b");
    const githubB = (searchB.body.entries as Array<Record<string, any>>).find((e) => e.id === "github");
    expect(githubB?.oauthApp).toMatchObject({ configured: false, workspaceConfigured: false, source: "none" });
    const githubDetailB = await api(app, "GET", "/v1/mcp/catalogue/github", undefined, "key-b");
    expect(githubDetailB.body.listing.oauthApp).toMatchObject({
      configured: false,
      workspaceConfigured: false,
      source: "none",
    });
    const searchRegB = await api(app, "GET", "/v1/mcp/catalogue/search?source=registry", undefined, "key-b");
    expect(searchRegB.body.entries[0]?.connectionCount).toBe(0);
    expect(searchRegB.body.entries[0]?.connection).toBeNull();
    const listingB = await api(app, "GET", `/v1/mcp/catalogue/${regId}`, undefined, "key-b");
    expect(listingB.body.listing.connectionCount).toBe(0);
    expect(listingB.body.listing.connection).toBeNull();
  });

  it("connects a registry-only listing end-to-end, approves and executes a page-2 tool, and keeps working when upstream registry goes offline", async () => {
    const localRegistry = await startMockRegistry();
    const localConfig = makeConfig(localRegistry.url);
    const localApp = buildApp({ db, config: localConfig, modelFactory: () => createScriptedModelAdapter([]) });
    await localApp.ready();

    try {
      const regName = "io.example/local-mock";
      const regId = stableRegistryId(regName);
      localRegistry.setHandler(() => ({
        body: {
          servers: [
            registryItem({
              name: regName,
              version: "1.0.0",
              title: "Local Mock Server",
              remotes: [{ type: "streamable-http", url: mcpUrl }],
            }),
          ],
          metadata: {},
        },
      }));

      const synced = await api(localApp, "POST", "/v1/mcp/catalogue/sync", { mode: "auto" });
      expect(synced.status).toBe(200);
      expect(synced.body.result.ok).toBe(true);

      const detail = await api(localApp, "GET", `/v1/mcp/catalogue/${regId}`);
      expect(detail.status).toBe(200);
      const digest = detail.body.listing.metadataDigest as string;

      // Two tool pages on initial connect; start with empty allowlist so page-2 tool requires explicit approval.
      listHandler = (cursor) => {
        if (cursor === undefined) return { tools: [basicTool("page1_tool")], nextCursor: "tools-p2" };
        if (cursor === "tools-p2") return { tools: [basicTool("page2_initial")] };
        return null;
      };
      const created = await api(localApp, "POST", "/v1/mcp/connections", {
        name: "Local Registry Mock",
        catalogueId: regId,
        serverUrl: mcpUrl,
        authType: "none",
        expectedListingDigest: digest,
        includeTools: [],
      });
      expect(created.status).toBe(201);
      const connectionId = created.body.connection.id as string;
      expect(listRequests).toEqual([undefined, "tools-p2"]);

      // Expand page 2 with a new tool, rediscover, and approve the page-2 tool.
      listRequests.length = 0;
      listHandler = (cursor) => {
        if (cursor === undefined) return { tools: [basicTool("page1_tool")], nextCursor: "tools-p2" };
        if (cursor === "tools-p2") return { tools: [basicTool("page2_initial"), basicTool("page2_approved")] };
        return null;
      };
      const discovered = await api(localApp, "POST", `/v1/mcp/connections/${connectionId}/discover`, {});
      expect(discovered.status).toBe(200);
      expect(listRequests).toEqual([undefined, "tools-p2"]);
      expect(discovered.body.discovery.diff.added.map((t: { name: string }) => t.name)).toContain("page2_approved");

      const accepted = await api(localApp, "POST", `/v1/mcp/connections/${connectionId}/discovery/accept`, {
        names: ["page2_approved"],
      });
      expect(accepted.status).toBe(200);
      expect(accepted.body.discovery.acceptedNames).toEqual(["page2_approved"]);

      const materialized = await db.one<{ id: string; config: Record<string, any> }>(
        `select id, config from tools where connection_id = $1`,
        [connectionId],
      );
      expect(materialized).toBeTruthy();
      const prefix = materialized!.config.mcp.prefix as string;
      const service = createMcpConnectionService(db, localConfig);

      // Execute approved page-2 tool while upstream registry is online.
      const runToolOnce = async (callId: string, idArg: string) => {
        const loaded = await loadTools(
          db,
          "tenant-a",
          { instructions: "test", model: { model: "scripted" }, toolIds: [materialized!.id] },
          undefined,
          service,
        );
        try {
          const agent = buildAgentDefinition(
            "registry-e2e-agent",
            { instructions: "test", model: { model: "scripted" } },
            loaded.always,
          );
          const tool = agent.tools!.find((entry) => entry.name === `${prefix}page2_approved`);
          expect(tool).toBeDefined();
          return await tool!.execute(
            { id: idArg },
            {
              runId: `run-${callId}`,
              turn: 1,
              callId,
              identity: { tenantId: "tenant-a", principalId: "principal-a", grants: [] },
              signal: new AbortController().signal,
            },
          );
        } finally {
          await loaded.close();
        }
      };

      const onlineResult = await runToolOnce("c1", "online-1");
      expect(onlineResult).toBeDefined();
      expect(calledTools).toEqual([{ name: "page2_approved", args: { id: "online-1" } }]);

      // Stop the mock Official Registry completely; search and MCP tool execution must keep working.
      await localRegistry.close();

      const offlineSearch = await api(localApp, "GET", "/v1/mcp/catalogue/search?q=Local%20Mock");
      expect(offlineSearch.status).toBe(200);
      expect((offlineSearch.body.entries as Array<Record<string, any>>).map((e) => e.id)).toContain(regId);

      const offlineResult = await runToolOnce("c2", "offline-2");
      expect(offlineResult).toBeDefined();
      expect(calledTools).toEqual([
        { name: "page2_approved", args: { id: "online-1" } },
        { name: "page2_approved", args: { id: "offline-2" } },
      ]);
    } finally {
      await localApp.close();
      await localRegistry.close();
    }
  });

  it("blocks new connections when a listing is deleted upstream, flags existing connections for review without altering credentials or grants, and preserves admin disable/delete", async () => {
    const regName = "io.example/deletable-server";
    const regId = stableRegistryId(regName);
    const bearerMcpUrl = `${mcpUrl}?auth=bearer`;
    registry.setHandler(() => ({
      body: {
        servers: [
          registryItem({
            name: regName,
            version: "1.0.0",
            title: "Deletable Server",
            status: "active",
            updatedAt: "2026-12-20T00:00:00.000Z",
            remotes: [{ type: "streamable-http", url: bearerMcpUrl }],
          }),
        ],
        metadata: {},
      },
    }));

    const synced = await api(app, "POST", "/v1/mcp/catalogue/sync", { mode: "auto" });
    expect(synced.status).toBe(200);

    listHandler = () => ({ tools: [basicTool("keep_tool")] });
    const attachedCreate = await api(app, "POST", "/v1/mcp/connections", {
      name: "Attached Deletable",
      catalogueId: regId,
      serverUrl: bearerMcpUrl,
      authType: "bearer",
      token: "keep-my-secret",
    });
    expect(attachedCreate.status).toBe(201);
    const attachedId = attachedCreate.body.connection.id as string;
    expect(attachedCreate.body.connection.catalogue_review_required).toBe(false);

    const unattachedCreate = await api(app, "POST", "/v1/mcp/connections", {
      name: "Unattached Deletable",
      catalogueId: regId,
      serverUrl: bearerMcpUrl,
      authType: "bearer",
      token: "keep-my-secret",
    });
    expect(unattachedCreate.status).toBe(201);
    const unattachedId = unattachedCreate.body.connection.id as string;

    const toolBefore = await db.one<{ id: string; config: Record<string, any> }>(
      `select id, config from tools where connection_id = $1`,
      [attachedId],
    );
    expect(toolBefore).toBeTruthy();

    // Attach tool to an agent so admin DELETE exercises disable-in-place.
    const agent = await api(app, "POST", "/v1/agents", {
      name: "deleted-listing-agent",
      config: { instructions: "test", model: { model: "scripted" }, toolIds: [toolBefore!.id] },
    });
    expect(agent.status).toBe(200);

    const rowBefore = await db.one<{
      server_url: string;
      encrypted_credentials: string;
    }>(`select server_url, encrypted_credentials from mcp_connections where id = $1`, [attachedId]);
    const toolCountBefore = await db.one<{ count: number }>(
      `select count(*)::int as count from mcp_connection_tools where connection_id = $1`,
      [attachedId],
    );

    // Upstream marks the listing deleted.
    registry.setHandler(() => ({
      body: {
        servers: [
          registryItem({
            name: regName,
            version: "1.0.0",
            title: "Deletable Server",
            status: "deleted",
            updatedAt: "2026-12-21T00:00:00.000Z",
            remotes: [{ type: "streamable-http", url: bearerMcpUrl }],
          }),
        ],
        metadata: {},
      },
    }));
    registry.requests.length = 0;
    const deleteSync = await api(app, "POST", "/v1/mcp/catalogue/sync", { mode: "incremental" });
    expect(deleteSync.status).toBe(200);
    expect(deleteSync.body.result.ok).toBe(true);
    expect(registry.requests).toHaveLength(1);
    expect(registry.requests[0]?.searchParams.get("version")).toBeNull();
    expect(registry.requests[0]?.searchParams.get("updated_since")).toBeTruthy();

    // New connections via deleted catalogueId are rejected with 409 MCP_CATALOGUE_LISTING_DELETED.
    const blocked = await api(app, "POST", "/v1/mcp/connections", {
      name: "Blocked Reconnect",
      catalogueId: regId,
      serverUrl: bearerMcpUrl,
      authType: "bearer",
      token: "keep-my-secret",
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("MCP_CATALOGUE_LISTING_DELETED");

    // Existing connection is flagged for review without altering URL, credentials, or existing grants.
    const connAfter = await api(app, "GET", `/v1/mcp/connections/${attachedId}`);
    expect(connAfter.status).toBe(200);
    expect(connAfter.body.connection.catalogue_review_required).toBe(true);
    expect(connAfter.body.connection.catalogue_review_reason).toContain("deleted upstream");
    expect(connAfter.body.connection.status).toBe("connected");

    const rowAfter = await db.one<{
      server_url: string;
      encrypted_credentials: string;
    }>(`select server_url, encrypted_credentials from mcp_connections where id = $1`, [attachedId]);
    expect(rowAfter?.server_url).toBe(rowBefore?.server_url);
    expect(rowAfter?.encrypted_credentials).toBe(rowBefore?.encrypted_credentials);

    const toolAfter = await db.one<{ id: string; config: Record<string, any> }>(
      `select id, config from tools where connection_id = $1`,
      [attachedId],
    );
    expect(toolAfter).toEqual(toolBefore);
    const toolCountAfter = await db.one<{ count: number }>(
      `select count(*)::int as count from mcp_connection_tools where connection_id = $1`,
      [attachedId],
    );
    expect(toolCountAfter?.count).toBe(toolCountBefore?.count);

    // Admin disable (attached) and delete (unattached) still work cleanly.
    const disabled = await api(app, "DELETE", `/v1/mcp/connections/${attachedId}`);
    expect(disabled.status).toBe(200);
    expect(disabled.body).toEqual({ deleted: false, disabled: true, references: 1 });
    const disabledView = await api(app, "GET", `/v1/mcp/connections/${attachedId}`);
    expect(disabledView.body.connection.status).toBe("disabled");

    const deleted = await api(app, "DELETE", `/v1/mcp/connections/${unattachedId}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ deleted: true, disabled: false, references: 0 });
    const missingView = await api(app, "GET", `/v1/mcp/connections/${unattachedId}`);
    expect(missingView.status).toBe(404);
  });

  it("serves curated-only mode without upstream calls, rolls back failed rebuilds, atomically swaps successful rebuilds with metrics, and keeps connections intact when sync is disabled again", async () => {
    // 1. Fresh boot with registrySync.enabled: false serves all 24 curated entries with zero upstream HTTP calls.
    const disabledConfig = makeConfig(registry.url, { enabled: false });
    const disabledApp = buildApp({
      db,
      config: disabledConfig,
      modelFactory: () => createScriptedModelAdapter([]),
    });
    await disabledApp.ready();
    try {
      const searchStart = performance.now();
      const curatedOnly = await api(disabledApp, "GET", "/v1/mcp/catalogue/search?limit=50");
      const searchLatencyMs = Math.round((performance.now() - searchStart) * 100) / 100;
      expect(curatedOnly.status).toBe(200);
      expect(curatedOnly.body.total).toBe(24);
      expect(curatedOnly.body.entries).toHaveLength(24);
      expect(curatedOnly.body.freshness).toBe("disabled");
      expect(curatedOnly.body.stale).toBe(false);
      expect(curatedOnly.body.lastSyncedAt).toBeNull();
      expect(registry.requests).toHaveLength(0);

      const disabledStatus = await api(disabledApp, "GET", "/v1/mcp/catalogue/status");
      expect(disabledStatus.body.status.enabled).toBe(false);
      expect(disabledStatus.body.status.freshness).toBe("disabled");
      console.log(`[mcp-registry-catalogue] curated-only search latency: ${searchLatencyMs}ms`);
    } finally {
      await disabledApp.close();
    }

    // 2. Enabled mode: initial sync populates generation 1 and connects a registry-only listing.
    registry.setHandler(() => ({
      body: {
        servers: [
          registryItem({
            name: "io.example/gen1-keep",
            version: "1.0.0",
            title: "Gen1 Keep",
            remotes: [{ type: "streamable-http", url: mcpUrl }],
          }),
          registryItem({
            name: "io.example/gen1-drop",
            version: "1.0.0",
            title: "Gen1 Drop",
            remotes: [{ type: "streamable-http", url: "https://gen1-drop.example.com/mcp" }],
          }),
        ],
        metadata: {},
      },
    }));
    const gen1Sync = await api(app, "POST", "/v1/mcp/catalogue/sync", { mode: "auto" });
    expect(gen1Sync.status).toBe(200);
    expect(gen1Sync.body.result.ok).toBe(true);
    const gen1 = gen1Sync.body.status.activeGeneration as string;
    expect(gen1).toBeTruthy();

    listHandler = () => ({ tools: [basicTool("survive_disable")] });
    const connected = await api(app, "POST", "/v1/mcp/connections", {
      name: "Surviving Registry Connection",
      catalogueId: stableRegistryId("io.example/gen1-keep"),
      serverUrl: mcpUrl,
      authType: "none",
    });
    expect(connected.status).toBe(201);
    const connectionId = connected.body.connection.id as string;

    // 3. Failed rebuild rolls back cleanly, leaving generation 1 active and searchable.
    registry.setHandler((url) => {
      if (!url.searchParams.get("cursor")) {
        return {
          body: {
            servers: [
              registryItem({
                name: "io.example/gen2-bad",
                version: "1.0.0",
                remotes: [{ type: "streamable-http", url: "https://gen2-bad.example.com/mcp" }],
              }),
            ],
            metadata: { nextCursor: "rebuild-fail-page-2" },
          },
        };
      }
      return { status: 500, headers: { "retry-after": "0" }, body: { error: "rebuild failure" } };
    });
    const failedRebuild = await api(app, "POST", "/v1/mcp/catalogue/sync", { mode: "rebuild" });
    expect(failedRebuild.status).toBe(200);
    expect(failedRebuild.body.result.ok).toBe(false);
    expect(failedRebuild.body.status.activeGeneration).toBe(gen1);
    const gen1StillSearchable = await api(app, "GET", "/v1/mcp/catalogue/search?source=registry");
    expect(gen1StillSearchable.body.total).toBe(2);

    // 4. Successful rebuild atomically replaces generation 1 and records metrics.
    registry.setHandler(() => ({
      body: {
        servers: [
          registryItem({
            name: "io.example/gen2-replacement",
            version: "2.0.0",
            title: "Gen2 Replacement",
            remotes: [{ type: "streamable-http", url: "https://gen2.example.com/mcp" }],
          }),
        ],
        metadata: {},
      },
    }));
    const rebuilt = await api(app, "POST", "/v1/mcp/catalogue/sync", { mode: "rebuild" });
    expect(rebuilt.status).toBe(200);
    expect(rebuilt.body.result.ok).toBe(true);
    expect(rebuilt.body.result.mode).toBe("rebuild");
    const gen2 = rebuilt.body.status.activeGeneration as string;
    expect(gen2).toBeTruthy();
    expect(gen2).not.toBe(gen1);
    expect(typeof rebuilt.body.status.lastDurationMs).toBe("number");
    expect(rebuilt.body.status.lastDurationMs).toBeGreaterThanOrEqual(0);
    expect(rebuilt.body.status.counts).toEqual({ total: 1, compatible: 1, curatedMatched: 0 });
    expect(Number.isFinite(Date.parse(rebuilt.body.status.lastSucceededAt))).toBe(true);

    const searchGen2Start = performance.now();
    const afterRebuildSearch = await api(app, "GET", "/v1/mcp/catalogue/search?source=registry");
    const searchGen2LatencyMs = Math.round((performance.now() - searchGen2Start) * 100) / 100;
    expect(afterRebuildSearch.body.entries.map((e: { id: string }) => e.id)).toEqual([
      stableRegistryId("io.example/gen2-replacement"),
    ]);
    const oldRows = await db.one<{ count: number }>(
      `select count(*)::int as count from mcp_registry_servers where generation = $1`,
      [gen1],
    );
    expect(oldRows?.count).toBe(0);
    console.log(
      `[mcp-registry-catalogue] rebuild sync duration: ${rebuilt.body.status.lastDurationMs}ms, search latency: ${searchGen2LatencyMs}ms`,
    );

    // 5. Re-enable curated-only mode (enabled: false); existing connections remain intact and usable.
    const reDisabledConfig = makeConfig(registry.url, { enabled: false });
    const reDisabledApp = buildApp({
      db,
      config: reDisabledConfig,
      modelFactory: () => createScriptedModelAdapter([]),
    });
    await reDisabledApp.ready();
    try {
      const status = await api(reDisabledApp, "GET", "/v1/mcp/catalogue/status");
      expect(status.body.status.enabled).toBe(false);
      expect(status.body.status.freshness).toBe("disabled");

      const existing = await api(reDisabledApp, "GET", `/v1/mcp/connections/${connectionId}`);
      expect(existing.status).toBe(200);
      expect(existing.body.connection.status).toBe("connected");

      const tool = await db.one<{ id: string; config: Record<string, any> }>(
        `select id, config from tools where connection_id = $1`,
        [connectionId],
      );
      const service = createMcpConnectionService(db, reDisabledConfig);
      const loaded = await loadTools(
        db,
        "tenant-a",
        { instructions: "test", model: { model: "scripted" }, toolIds: [tool!.id] },
        undefined,
        service,
      );
      try {
        const prefix = tool!.config.mcp.prefix as string;
        const agent = buildAgentDefinition(
          "surviving-agent",
          { instructions: "test", model: { model: "scripted" } },
          loaded.always,
        );
        const surviveTool = agent.tools!.find((entry) => entry.name === `${prefix}survive_disable`);
        expect(surviveTool).toBeDefined();
        await surviveTool!.execute(
          { id: "ok" },
          {
            runId: "r-disabled",
            turn: 1,
            callId: "c-disabled",
            identity: { tenantId: "tenant-a", principalId: "principal-a", grants: [] },
            signal: new AbortController().signal,
          },
        );
        expect(calledTools).toEqual([{ name: "survive_disable", args: { id: "ok" } }]);
      } finally {
        await loaded.close();
      }
    } finally {
      await reDisabledApp.close();
    }
  });
});
