import { access, readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for headless retirement tests");

let db: Database;
let app: FastifyInstance;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-headless",
  principalId: "principal-headless",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "headless-retirement-worker",
  rateLimitPerMinute: 10_000,
  corsAllowedOrigins: ["http://localhost:4170"],
};

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-headless",
    principalId: "principal-headless",
    apiKey: "test-key",
    role: "admin",
    grants: ["*"],
  });
  app = buildApp({
    db,
    config,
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

describe("headless Nexus server retirement", () => {
  it("serves no management UI or console adapter at old /ui URLs", async () => {
    for (const url of [
      "/ui",
      "/ui/",
      "/ui/agents",
      "/ui/reset-password",
      "/ui/assets/index-abc.js",
      "/ui/api/v1/agents",
      "/ui/login",
    ]) {
      const response = await app.inject({ method: "GET", url, headers: { accept: "text/html" } });
      expect(response.statusCode, url).toBe(404);
      expect(response.headers["content-type"], url).toContain("application/json");
      expect(response.body, url).not.toContain("<div id=\"root\"");
    }
  });

  it("keeps protocol auth and OAuth endpoints without serving a console", async () => {
    const authConfig = await app.inject({ method: "GET", url: "/ui/auth/config" });
    expect(authConfig.statusCode).toBe(200);
    expect(authConfig.json().registrationMode).toBeTruthy();

    const oauth = await app.inject({
      method: "GET",
      url: "/ui/oauth/authorize?client_id=evals&response_type=code&code_challenge=abc&code_challenge_method=S256&redirect_uri=http%3A%2F%2F127.0.0.1%3A4320%2Foauth%2Fcallback",
    });
    expect(oauth.statusCode).toBe(200);
    expect(oauth.headers["content-type"]).toContain("text/html");
    expect(oauth.body).toContain("Connect Spectra");
    expect(oauth.body).not.toContain("href=\"/ui\"");

    const spectraCallback = encodeURIComponent(
      "http://localhost:4170/api/workspaces/11111111-1111-4111-8111-111111111111/connections/oauth/callback",
    );
    const allowed = await app.inject({
      method: "GET",
      url: `/ui/oauth/authorize?client_id=evals&response_type=code&code_challenge=abc&code_challenge_method=S256&redirect_uri=${spectraCallback}`,
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.body).toContain("Connect Spectra");

    const rejected = await app.inject({
      method: "GET",
      url: `/ui/oauth/authorize?client_id=evals&response_type=code&code_challenge=abc&code_challenge_method=S256&redirect_uri=${encodeURIComponent("https://evil.example/oauth/callback")}`,
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.body).toContain("redirect_uri is not allowed");
  });

  it("advertises server capabilities metadata for hosted connection checks", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/v1/capabilities",
      headers: { authorization: "Bearer test-key" },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as Record<string, unknown>;
    expect(typeof body.serverVersion).toBe("string");
    expect(body.apiVersion).toBe("1.0");
    expect(body.tenantId).toBe("tenant-headless");
    expect(body.principalId).toBe("principal-headless");
    expect(Array.isArray(body.resourceKinds)).toBe(true);
    expect(body.defaultScope).toBeTruthy();
  });

  it("accepts bearer auth on protocol stream endpoints for direct browser connections", async () => {
    const unauthorized = await app.inject({
      method: "GET",
      url: "/ui/run-events/stream",
    });
    expect(unauthorized.statusCode).toBe(401);

    const authorized = await app.inject({
      method: "GET",
      url: "/ui/run-events/stream",
      headers: { authorization: "Bearer test-key" },
    });
    // Authentication passed; the request reaches validation instead of 401.
    expect(authorized.statusCode).not.toBe(401);
    expect(authorized.statusCode).toBe(400);
  });

  it("allows configured browser origins and rejects others with CORS preflight", async () => {
    const preflight = await app.inject({
      method: "OPTIONS",
      url: "/v1/capabilities",
      headers: {
        origin: "http://localhost:4170",
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization",
      },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("http://localhost:4170");
    expect(String(preflight.headers["access-control-allow-headers"])).toContain("authorization");

    const allowed = await app.inject({
      method: "GET",
      url: "/v1/capabilities",
      headers: { authorization: "Bearer test-key", origin: "http://localhost:4170" },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.headers["access-control-allow-origin"]).toBe("http://localhost:4170");
    expect(allowed.headers.vary).toContain("Origin");

    const denied = await app.inject({
      method: "GET",
      url: "/v1/capabilities",
      headers: { authorization: "Bearer test-key", origin: "https://evil.example" },
    });
    expect(denied.statusCode).toBe(200);
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("includes CORS headers on raw SSE streams for allowed browser origins", async () => {
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const allowedController = new AbortController();
    const allowed = await fetch(
      `${address}/ui/run-events/stream?runId=00000000-0000-0000-0000-000000000000`,
      {
        headers: {
          authorization: "Bearer test-key",
          origin: "http://localhost:4170",
          accept: "text/event-stream",
        },
        signal: allowedController.signal,
      },
    );
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("content-type")).toContain("text/event-stream");
    expect(allowed.headers.get("access-control-allow-origin")).toBe("http://localhost:4170");
    expect(allowed.headers.get("vary")).toContain("Origin");
    await allowed.body?.cancel();
    allowedController.abort();

    const deniedController = new AbortController();
    const denied = await fetch(`${address}/ui/activity/stream`, {
      headers: {
        authorization: "Bearer test-key",
        origin: "https://evil.example",
        accept: "text/event-stream",
      },
      signal: deniedController.signal,
    });
    expect(denied.status).toBe(200);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    await denied.body?.cancel();
    deniedController.abort();
  });

  it("removes the console app, shared UI package and publish workflow", async () => {
    await expect(access(new URL("../apps/console", import.meta.url))).rejects.toThrow();
    await expect(access(new URL("../packages/ui", import.meta.url))).rejects.toThrow();
    await expect(access(new URL("../.github/workflows/publish-ui.yml", import.meta.url))).rejects.toThrow();
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as {
      scripts?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(JSON.stringify(pkg.scripts ?? {})).not.toContain("console");
    expect(JSON.stringify(pkg.scripts ?? {})).not.toContain("build:ui");
    expect(JSON.stringify(pkg.scripts ?? {})).not.toContain("typecheck:ui");
    expect(pkg.devDependencies?.["@kasitek/agents-ui"]).toBeUndefined();
    const tsconfig = await readFile(new URL("../tsconfig.json", import.meta.url), "utf8");
    expect(tsconfig).not.toContain("apps/console");
    expect(tsconfig).not.toContain("packages/ui");
    const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    expect(workflow).not.toContain("agents-ui");
    expect(workflow).not.toContain("build:ui");
    expect(workflow).not.toContain("build:console");
    expect(workflow).not.toContain("playwright");
    expect(workflow).not.toContain("apps/console");
    expect(workflow).not.toContain("packages/ui");
  });
});
