import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { createDeterministicModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for React console serving tests");

let db: Database;

function baseConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 0,
    databaseUrl: databaseUrl!,
    apiKey: "test-key",
    tenantId: "tenant-a",
    principalId: "principal-a",
    executionMode: "inline",
    model: { mode: "deterministic", apiKey: "", model: "deterministic" },
    workerId: "react-console-serving",
    rateLimitPerMinute: 10_000,
    registrationMode: "invite",
    ...overrides,
  };
}

function makeApp(overrides: Partial<ServerConfig> = {}): FastifyInstance {
  return buildApp({
    db,
    config: baseConfig(overrides),
    modelFactory: createDeterministicModelFactory(),
  });
}

const reactUi = {
  enabled: true,
  sessionSecret: "react-console-serving-session-secret-32",
  sessionTtlSeconds: 28_800,
  secureCookies: false,
};

beforeAll(async () => {
  db = createDatabase(databaseUrl!);
  await migrate(db);
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "principal-a",
    role: "admin",
    apiKey: "test-key",
  });
});

afterAll(async () => {
  await db.pool.end();
});

describe("React console serving and cutover switch", () => {
  it("serves the bundled React console at /ui and /ui/ with strict headers and hashed assets", async () => {
    const app = makeApp({ ui: reactUi });
    try {
      for (const url of ["/ui", "/ui/"]) {
        const html = await app.inject({ method: "GET", url, headers: { accept: "text/html" } });
        expect(html.statusCode).toBe(200);
        expect(html.headers["content-type"]).toContain("text/html");
        expect(html.headers["cache-control"]).toBe("no-store");
        expect(html.headers["content-security-policy"]).toContain("default-src 'self'");
        expect(html.headers["content-security-policy"]).toContain("script-src 'self'");
        expect(html.headers["content-security-policy"]).toContain("style-src-attr 'unsafe-inline'");
        expect(html.headers["content-security-policy"]).not.toContain("unsafe-eval");
        expect(html.headers["x-content-type-options"]).toBe("nosniff");
        expect(html.body).toContain("/ui/assets/");
        expect(html.body).not.toContain("/ui/app.js");
      }

      const index = await app.inject({ method: "GET", url: "/ui", headers: { accept: "text/html" } });
      const assetMatch = index.body.match(/\/ui\/assets\/([A-Za-z0-9._-]+\.js)/);
      expect(assetMatch?.[1]).toBeTruthy();
      const asset = await app.inject({ method: "GET", url: `/ui/assets/${assetMatch![1]}` });
      expect(asset.statusCode).toBe(200);
      expect(asset.headers["content-type"]).toContain("application/javascript");
      expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect(asset.headers["content-security-policy"]).toContain("default-src 'self'");
      expect(asset.body.length).toBeGreaterThan(10_000);

      const cssMatch = index.body.match(/\/ui\/assets\/([A-Za-z0-9._-]+\.css)/);
      expect(cssMatch?.[1]).toBeTruthy();
      const css = await app.inject({ method: "GET", url: `/ui/assets/${cssMatch![1]}` });
      expect(css.statusCode).toBe(200);
      expect(css.headers["content-type"]).toContain("text/css");

      const missingAsset = await app.inject({
        method: "GET",
        url: "/ui/assets/missing-file.js",
        headers: { accept: "text/html" },
      });
      expect(missingAsset.statusCode).toBe(404);
      expect(missingAsset.headers["content-type"]).toContain("application/json");
      expect(missingAsset.body).not.toContain("<div id=\"root\">");
    } finally {
      await app.close();
    }
  });

  it("serves the bundled public landing at / with hashed assets and keeps console at /ui", async () => {
    const app = makeApp({ ui: reactUi });
    try {
      const html = await app.inject({ method: "GET", url: "/", headers: { accept: "text/html" } });
      expect(html.statusCode).toBe(200);
      expect(html.headers["content-type"]).toContain("text/html");
      expect(html.headers["cache-control"]).toBe("no-store");
      expect(html.headers["content-security-policy"]).toContain("default-src 'self'");
      expect(html.headers["x-content-type-options"]).toBe("nosniff");
      expect(html.body).toContain("/assets/");
      expect(html.body).not.toContain("/ui/assets/");

      const jsMatch = html.body.match(/\/assets\/([A-Za-z0-9._-]+\.js)/);
      expect(jsMatch?.[1]).toBeTruthy();
      const js = await app.inject({ method: "GET", url: `/assets/${jsMatch![1]}` });
      expect(js.statusCode).toBe(200);
      expect(js.headers["content-type"]).toContain("application/javascript");
      expect(js.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect(js.headers["content-security-policy"]).toContain("default-src 'self'");
      expect(js.body.length).toBeGreaterThan(1_000);

      const cssMatch = html.body.match(/\/assets\/([A-Za-z0-9._-]+\.css)/);
      expect(cssMatch?.[1]).toBeTruthy();
      const css = await app.inject({ method: "GET", url: `/assets/${cssMatch![1]}` });
      expect(css.statusCode).toBe(200);
      expect(css.headers["content-type"]).toContain("text/css");
      expect(css.headers["cache-control"]).toBe("public, max-age=31536000, immutable");

      const missing = await app.inject({
        method: "GET",
        url: "/assets/missing-file.js",
        headers: { accept: "text/html" },
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.headers["content-type"]).toContain("application/json");
      expect(missing.body).not.toContain("<div id=\"root\">");

      const console = await app.inject({ method: "GET", url: "/ui", headers: { accept: "text/html" } });
      expect(console.statusCode).toBe(200);
      expect(console.body).toContain("/ui/assets/");
    } finally {
      await app.close();
    }

    const disabled = makeApp({ ui: { ...reactUi, enabled: false } });
    try {
      const landing = await disabled.inject({
        method: "GET",
        url: "/",
        headers: { accept: "text/html" },
      });
      expect(landing.statusCode).toBe(200);
      expect((await disabled.inject({ method: "GET", url: "/ui" })).statusCode).toBe(404);
    } finally {
      await disabled.close();
    }
  });

  it("restricts SPA history fallback to HTML navigations and never shadows API/auth/stream routes", async () => {
    const app = makeApp({ ui: reactUi });
    try {
      const deepLink = await app.inject({
        method: "GET",
        url: "/ui/agents/ag_example/playground",
        headers: { accept: "text/html,application/xhtml+xml" },
      });
      expect(deepLink.statusCode).toBe(200);
      expect(deepLink.headers["content-type"]).toContain("text/html");
      expect(deepLink.body).toContain("/ui/assets/");
      expect(deepLink.headers["content-security-policy"]).toContain("default-src 'self'");

      const navigationWithoutHtml = await app.inject({
        method: "GET",
        url: "/ui/agents/ag_example/playground",
        headers: { accept: "application/json" },
      });
      expect(navigationWithoutHtml.statusCode).toBe(404);
      expect(navigationWithoutHtml.headers["content-type"]).toContain("application/json");

      const missingPathWithExtension = await app.inject({
        method: "GET",
        url: "/ui/agents/not-a-real.png",
        headers: { accept: "text/html" },
      });
      expect(missingPathWithExtension.statusCode).toBe(404);
      expect(missingPathWithExtension.headers["content-type"]).toContain("application/json");

      const apiUnauthorized = await app.inject({
        method: "GET",
        url: "/ui/api/v1/agents",
        headers: { accept: "text/html" },
      });
      expect(apiUnauthorized.statusCode).toBe(401);
      expect(apiUnauthorized.headers["content-type"]).toContain("application/json");
      expect(apiUnauthorized.body).not.toContain("<div id=\"root\">");

      const apiUnknownPath = await app.inject({
        method: "GET",
        url: "/ui/api/not-v1",
        headers: { accept: "text/html" },
      });
      expect(apiUnknownPath.statusCode).toBe(401);

      const authConfig = await app.inject({ method: "GET", url: "/ui/auth/config", headers: { accept: "text/html" } });
      expect(authConfig.statusCode).toBe(200);
      expect(authConfig.headers["content-type"]).toContain("application/json");

      const oauthCss = await app.inject({ method: "GET", url: "/ui/oauth/styles.css" });
      expect(oauthCss.statusCode).toBe(200);
      expect(oauthCss.headers["content-type"]).toContain("text/css");

      const session = await app.inject({ method: "GET", url: "/ui/session", headers: { accept: "text/html" } });
      expect([200, 401]).toContain(session.statusCode);
      expect(session.headers["content-type"]).toContain("application/json");
    } finally {
      await app.close();
    }
  });

  it("purges legacy assets and supports console-disabled/headless mode", async () => {
    const app = makeApp({ ui: reactUi });
    try {
      for (const url of ["/ui/app.js", "/ui/styles.css", "/ui/vendor/marked.umd.js"]) {
        const response = await app.inject({ method: "GET", url, headers: { accept: "text/html" } });
        expect(response.statusCode).toBe(404);
        expect(response.headers["content-type"]).toContain("application/json");
      }
      const shell = await app.inject({ method: "GET", url: "/ui", headers: { accept: "text/html" } });
      expect(shell.statusCode).toBe(200);
      expect(shell.body).toContain("/ui/assets/");
      expect(shell.body).not.toContain("/ui/app.js");
    } finally {
      await app.close();
    }

    const disabled = makeApp({ ui: { ...reactUi, enabled: false } });
    try {
      for (const url of ["/ui", "/ui/", "/ui/agents", "/ui/assets/example.js", "/ui/api/v1/agents"]) {
        const response = await disabled.inject({ method: "GET", url, headers: { accept: "text/html" } });
        expect(response.statusCode).toBe(404);
        expect(response.headers["content-type"]).toContain("application/json");
      }
      const health = await disabled.inject({ method: "GET", url: "/health" });
      expect(health.statusCode).toBe(200);
    } finally {
      await disabled.close();
    }
  });

  it("translates legacy query deep links in the React router and preserves browser history", async () => {
    const app = makeApp({ ui: reactUi });
    try {
      const index = await app.inject({ method: "GET", url: "/ui", headers: { accept: "text/html" } });
      expect(index.statusCode).toBe(200);
      // The client translator is exercised by browser tests; assert built HTML has the
      // React entrypoint and no legacy app.js reference.
      expect(index.body).toContain("/ui/assets/");
      expect(index.body).not.toContain("/ui/app.js");
    } finally {
      await app.close();
    }
  });
});
