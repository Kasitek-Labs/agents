import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for headless parity tests");

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

type Operation = { method: string; path: string };
type BaselineEntry = Operation & { disposition: string; owner: string; reason: string };
type UiCall = Operation & { screen: "console" };
type OpenApiSpec = {
  paths: Record<string, Record<string, unknown>>;
};

let db: Database;
let app: FastifyInstance;
const registeredRaw: Array<{ method: string; url: string }> = [];

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-api",
  principalId: "principal-api",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "headless-parity-worker",
  rateLimitPerMinute: 10_000,
};

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await resetDatabase(db);
  await seedIdentity(db, { tenantId: "tenant-api", principalId: "principal-api", apiKey: "test-key" });
  app = buildApp({
    db,
    config,
    onRoute: (route) => {
      for (const method of Array.isArray(route.method) ? route.method : [route.method]) {
        if (HTTP_METHODS.has(method)) registeredRaw.push({ method, url: route.url });
      }
    },
    modelFactory: () => {
      throw new Error("not used");
    },
  });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

/** Fastify exposes `:id`; OpenAPI uses `{id}`. Keep parameter names for public route matching. */
function normalizeRoutePath(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

/** Parameter names do not matter when comparing console calls with routes (e.g. `{id}` vs `:documentId`). */
function normalizeForMatch(path: string): string {
  return path
    .replace(/:([A-Za-z0-9_]+)/g, "{}")
    .replace(/\{[^}]+\}/g, "{}");
}

function operationKey(op: Operation): string {
  return `${op.method.toUpperCase()} ${normalizeForMatch(op.path)}`;
}

function openApiOperations(spec: OpenApiSpec): Operation[] {
  const operations: Operation[] = [];
  for (const [path, methods] of Object.entries(spec.paths ?? {})) {
    for (const method of Object.keys(methods ?? {})) {
      const upper = method.toUpperCase();
      if (HTTP_METHODS.has(upper)) operations.push({ method: upper, path });
    }
  }
  return operations;
}

function registeredOperations(observed: Array<{ method: string; url: string }>): Operation[] {
  const unique = new Map<string, Operation>();
  for (const { method, url } of observed) {
    const op = { method, path: normalizeRoutePath(url) };
    unique.set(`${op.method} ${op.path}`, op);
  }
  return [...unique.values()];
}

/** Compare live routes with the public contract, allowing only reviewed baseline exclusions. */
function inventoryNotices(
  registered: Operation[],
  openapi: Operation[],
  baseline: BaselineEntry[],
): { unexplained: Operation[]; stale: BaselineEntry[] } {
  const documented = new Set(openapi.map((op) => `${op.method} ${op.path}`));
  const registeredKeys = new Set(registered.map((op) => `${op.method} ${op.path}`));
  const baselineKeys = new Set(baseline.map((entry) => `${entry.method} ${entry.path}`));
  const missing = [...registeredKeys]
    .filter((key) => !documented.has(key))
    .map((key) => {
      const [method, ...rest] = key.split(" ");
      return { method, path: rest.join(" ") };
    });
  const unexplained = missing.filter((op) => !baselineKeys.has(`${op.method} ${op.path}`));
  const stale = baseline.filter((entry) => !registeredKeys.has(`${entry.method} ${entry.path}`) || documented.has(`${entry.method} ${entry.path}`));
  return { unexplained, stale };
}

/** Extract both `/v1` calls made through the console's `api()` helper and served browser adapters. */
function scanConsoleApiCalls(source: string): UiCall[] {
  const calls = new Map<string, UiCall>();
  const callPattern = /(?:api|apiV1)(?:<[^>]*>)?\(\s*["'](GET|POST|PUT|PATCH|DELETE)["']\s*,\s*(`[^`]+`|"[^"]+"|'[^']+')/g;
  for (const match of source.matchAll(callPattern)) {
    const raw = match[2]!.slice(1, -1).replace(/\$\{[^}]+\}/g, "{}").split("?")[0]!;
    const call: UiCall = { method: match[1]!, path: normalizeForMatch(raw), screen: "console" };
    calls.set(`${call.method} ${call.path}`, call);
  }
  return [...calls.values()];
}

function consoleCallGaps(source: string, openapi: Operation[]): UiCall[] {
  const documented = new Set(openapi.map(operationKey));
  return scanConsoleApiCalls(source).filter((call) => !documented.has(`${call.method} ${call.path}`));
}

async function readJson<T>(relativePath: string): Promise<T> {
  return JSON.parse(await readFile(new URL(relativePath, import.meta.url), "utf8")) as T;
}

function readText(relativePath: string): Promise<string> {
  return readFile(new URL(relativePath, import.meta.url), "utf8");
}

const consoleSourceRoots = [
  fileURLToPath(new URL("../apps/console/src", import.meta.url)),
  fileURLToPath(new URL("../packages/ui/src", import.meta.url)),
];

async function readConsoleSourcesOf(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const parts: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) parts.push(...(await readConsoleSourcesOf(full)));
    else if (/\.(ts|tsx)$/.test(entry.name)) parts.push(await readFile(full, "utf8"));
  }
  return parts;
}

async function readConsoleSources(): Promise<string> {
  const parts: string[] = [];
  for (const root of consoleSourceRoots) parts.push(...(await readConsoleSourcesOf(root)));
  return parts.join("\n");
}

describe("headless parity inventory", () => {
  it("documents or reviews every registered route with a disposition and owner", async () => {
    const spec = await readJson<OpenApiSpec>("../docs/openapi.json");
    const baseline = await readJson<{ allowedDispositions: string[]; entries: BaselineEntry[] }>(
      "../docs/verification/headless-parity-baseline.json",
    );
    const registered = registeredOperations(registeredRaw);
    const documented = openApiOperations(spec);

    expect(registered.length).toBeGreaterThan(100);
    expect(new Set(baseline.entries.map((entry) => `${entry.method} ${entry.path}`)).size).toBe(baseline.entries.length);
    for (const entry of baseline.entries) {
      expect(entry.owner, `${entry.method} ${entry.path} owner`).toBeTruthy();
      expect(entry.reason, `${entry.method} ${entry.path} reason`).toBeTruthy();
      expect(baseline.allowedDispositions, `${entry.method} ${entry.path} disposition`).toContain(entry.disposition);
    }

    const { unexplained, stale } = inventoryNotices(registered, documented, baseline.entries);
    expect(unexplained, "new unexplained route gaps").toEqual([]);
    expect(stale, "stale reviewed baseline entries").toEqual([]);
    expect(documented.length + baseline.entries.length).toBe(registered.length);
  });

  it("keeps OpenAPI and the registered Fastify routes in both directions", async () => {
    const spec = await readJson<OpenApiSpec>("../docs/openapi.json");
    const baseline = await readJson<{ entries: BaselineEntry[] }>(
      "../docs/verification/headless-parity-baseline.json",
    );
    const registered = registeredOperations(registeredRaw);
    const documented = openApiOperations(spec);
    const registeredKeys = new Set(registered.map((op) => `${op.method} ${op.path}`));
    const documentedKeys = new Set(documented.map((op) => `${op.method} ${op.path}`));
    const reviewed = new Set(baseline.entries.map((entry) => `${entry.method} ${entry.path}`));
    expect([...documentedKeys].filter((key) => !registeredKeys.has(key)), "documented but not registered").toEqual([]);
    expect(
      [...registeredKeys].filter((key) => !documentedKeys.has(key) && !reviewed.has(key)),
      "registered public routes missing from OpenAPI",
    ).toEqual([]);
  });

  it("documents all eleven reviewed public candidates in OpenAPI and the SDK operation list", async () => {
    const spec = await readJson<OpenApiSpec>("../docs/openapi.json");
    const documented = new Set(openApiOperations(spec).map((op) => `${op.method} ${op.path}`));
    const candidates: Operation[] = [
      { method: "GET", path: "/v1/auth/me" },
      { method: "GET", path: "/v1/tools/{id}" },
      { method: "POST", path: "/v1/tools/{id}/versions" },
      { method: "GET", path: "/v1/api-keys" },
      { method: "POST", path: "/v1/api-keys" },
      { method: "POST", path: "/v1/api-keys/{hash}/rotate" },
      { method: "DELETE", path: "/v1/api-keys/{hash}" },
      { method: "GET", path: "/v1/secret-refs" },
      { method: "POST", path: "/v1/secret-refs" },
      { method: "GET", path: "/v1/audit" },
      { method: "GET", path: "/v1/sessions/{id}/events/stream" },
    ];
    for (const candidate of candidates) {
      expect(documented, `${candidate.method} ${candidate.path}`).toContain(`${candidate.method} ${candidate.path}`);
    }
    const generated = await readText("../sdk/typescript/src/generated.ts");
    for (const candidate of candidates) {
      expect(generated, `generated SDK operation ${candidate.method} ${candidate.path}`).toContain(
        `"path": "${candidate.path}"`,
      );
    }
  });

  it("maps every console api() call to a documented public operation", async () => {
    const spec = await readJson<OpenApiSpec>("../docs/openapi.json");
    const uiSource = await readConsoleSources();
    const documented = openApiOperations(spec);
    const calls = scanConsoleApiCalls(uiSource);
    expect(calls.length).toBeGreaterThan(50);
    expect(consoleCallGaps(uiSource, documented)).toEqual([]);
  });

  it("surfaces a missing documented method and a console-only action in fixtures", async () => {
    const spec = await readJson<OpenApiSpec>("../docs/openapi.json");
    const baseline = await readJson<{ entries: BaselineEntry[] }>(
      "../docs/verification/headless-parity-baseline.json",
    );
    const registered = registeredOperations(registeredRaw);
    const fixtureSpec = structuredClone(spec);
    delete fixtureSpec.paths["/v1/agents/{id}/deploy"];
    const notice = inventoryNotices(registered, openApiOperations(fixtureSpec), baseline.entries);
    expect(notice.unexplained).toContainEqual({ method: "POST", path: "/v1/agents/{id}/deploy" });

    const uiSource = await readConsoleSources();
    const fixtureUi = `${uiSource}\napiV1("POST", "/v1/ui-only-action");\n`;
    expect(consoleCallGaps(fixtureUi, openApiOperations(spec))).toContainEqual({
      method: "POST",
      path: "/v1/ui-only-action",
      screen: "console",
    });
  });
});
