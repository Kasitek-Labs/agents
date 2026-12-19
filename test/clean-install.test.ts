import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { configFromEnv } from "../packages/core/src/config.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for clean-install tests");

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const referenceDir = join(repoRoot, "reference/clean-install");

function cleanConfig(): ServerConfig {
  const base = {
    DATABASE_URL: databaseUrl,
    SERVER_API_KEY: "test-key",
    SERVER_TENANT_ID: "tenant-clean",
    SERVER_PRINCIPAL_ID: "principal-clean",
    SERVER_PRINCIPAL_ROLE: "admin",
    EXECUTION_MODE: "inline",
    RATE_LIMIT_PER_MINUTE: "10000",
    UI_SESSION_SECRET: "clean-install-ui-session-secret-32chars",
    SECRETS_KEY: "clean-install-secrets-key-32chars-long",
    KNOWLEDGE_STORAGE_DIR: join(tmpdir(), "agents-clean-install-knowledge"),
    KNOWLEDGE_EMBEDDING_PROVIDER: "deterministic",
  };
  const config = configFromEnv(base);
  config.model.mode = "deterministic";
  config.ui = { ...config.ui!, enabled: false };
  return config;
}

describe("AGT-03 clean-install reference client", () => {
  it("uses only the public SDK and never imports server packages, SQL drivers or /ui routes", async () => {
    const source = await readFile(join(referenceDir, "run.mjs"), "utf8");
    const pkg = JSON.parse(await readFile(join(referenceDir, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual(["@kasitek/agents-client"]);
    const specifiers = [...source.matchAll(/(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g)].map(
      (match) => match[1]!,
    );
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(
        specifier === "@kasitek/agents-client" || specifier.startsWith("node:"),
        `unexpected reference client import: ${specifier}`,
      ).toBe(true);
    }
    expect(source).not.toMatch(/packages\/(?:core|db)/);
    expect(source).not.toMatch(/from\s+["']pg["']/);
    expect(source).not.toMatch(/from\s+["']node:child_process["']/);
    expect(source).not.toMatch(/\/ui\/api|\/ui\/app\.js|\/ui\/styles\.css|\/ui\/session/);
    expect(source).not.toMatch(/\b(?:select|insert|update|delete)\s+.+\bfrom\s+/i);
  });

  it("supports deterministic model and headless configuration from env", () => {
    const config = cleanConfig();
    expect(config.model.mode).toBe("deterministic");
    expect(config.ui?.enabled).toBe(false);
    expect(configFromEnv({
      DATABASE_URL: databaseUrl,
      MODEL_MODE: "deterministic",
      UI_ENABLED: "false",
    }).ui?.enabled).toBe(false);
  });
});
