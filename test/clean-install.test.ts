import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, symlink, writeFile, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { configFromEnv } from "../packages/core/src/config.js";
import { createProviderAwareModelFactory } from "../packages/core/src/providers.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for clean-install tests");

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const referenceDir = join(repoRoot, "reference/clean-install");
let db: Database;

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

afterAll(async () => {
  if (db) await db.pool.end();
});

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
    const specifiers = [...source.matchAll(/(?:from\s+|import\s*\(\s*)[\"']([^\"']+)[\"']/g)].map(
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

  it("runs the reference scenario against a fresh database without browser assets", async () => {
    const config = cleanConfig();
    await resetDatabase(db);
    await seedIdentity(db, {
      tenantId: config.tenantId,
      principalId: config.principalId,
      role: "admin",
      apiKey: config.apiKey,
    });
    const app: FastifyInstance = buildApp({
      db,
      config,
      modelFactory: createProviderAwareModelFactory(db, config),
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}`;
    try {
      // Console assets are omitted in headless mode.
      const ui = await fetch(`${baseUrl}/ui`);
      expect(ui.status).toBe(404);
      expect((await ui.json() as { error: { code: string } }).error.code).toBe("NOT_FOUND");

      // The shipped reference client imports @kasitek/agents-client. When the
      // SDK build and package install are present (CI clean-install job), we
      // execute the real client against this server as well.
      const sdkDist = join(repoRoot, "sdk/typescript/dist/index.js");
      const installedClient = join(referenceDir, "node_modules/@kasitek/agents-client");
      if (existsSync(sdkDist)) {
        const runDir = await mkdtemp(join(tmpdir(), "agents-reference-run-"));
        await cp(join(referenceDir, "run.mjs"), join(runDir, "run.mjs"));
        await mkdir(join(runDir, "node_modules/@kasitek"), { recursive: true });
        if (existsSync(installedClient)) {
          await symlink(installedClient, join(runDir, "node_modules/@kasitek/agents-client"), "dir");
        } else {
          await symlink(join(repoRoot, "sdk/typescript"), join(runDir, "node_modules/@kasitek/agents-client"), "dir");
        }
        const outputPath = join(runDir, "evidence.json");
        const result = await runNode(join(runDir, "run.mjs"), {
          ...process.env,
          AGENT_BASE_URL: baseUrl,
          AGENT_API_KEY: config.apiKey,
          REFERENCE_OUTPUT: outputPath,
        });
        expect(result.status, result.stderr).toBe(0);
        const evidence = JSON.parse(await readFile(outputPath, "utf8")) as {
          ok: boolean;
          finalOutput: string;
          denied: { status: number; code: string; requestId: string };
          requests: Array<{ path: string; authorization: string; status: number }>;
          resources: { agentId: string; runId: string; sessionId: string; deploymentId: string };
        };
        expect(evidence.ok).toBe(true);
        expect(evidence.finalOutput).toBe("deterministic:clean-install-check");
        expect(evidence.denied).toMatchObject({ status: 401, code: "UNAUTHORIZED" });
        expect(evidence.denied.requestId).toBeTruthy();
        expect(evidence.requests.every((entry) => !entry.path.startsWith("/ui"))).toBe(true);
        expect(evidence.requests.every((entry) => entry.authorization === "Bearer [REDACTED]")).toBe(true);
        const serialized = JSON.stringify(evidence);
        expect(serialized).not.toContain(config.apiKey!);
        expect(serialized).not.toContain("sk_insufficient_reference_key");
        expect(serialized).not.toContain("/ui");

        // Verify the fresh database has correlated audit evidence.
        const audits = await db.query<{ action: string; resource_id: string; metadata: Record<string, unknown> }>(
          `select action, resource_id, metadata from audit_log
           where tenant_id = $1 and resource_id = any($2::text[])
           order by id asc`,
          [
            config.tenantId,
            [
              evidence.resources.agentId,
              evidence.resources.deploymentId,
              evidence.resources.sessionId,
              evidence.resources.runId,
            ],
          ],
        );
        const actions = audits.map((entry) => entry.action);
        expect(actions).toEqual(expect.arrayContaining(["agent.create", "agent.deploy", "session.create", "run.submit"]));
        const runAudit = audits.find((entry) => entry.action === "run.submit");
        expect(runAudit?.metadata.sessionId).toBe(evidence.resources.sessionId);
      }
    } finally {
      await app.close();
    }
  }, 60_000);
});

function runNode(script: string, env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [script], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
  });
}
