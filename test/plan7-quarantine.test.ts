import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { LocalWorker } from "../apps/worker/src/worker.js";
import { LocalRunExecutor } from "../packages/core/src/executor.js";
import { OutboundEffectsDisabledError, assertOutboundEffectsAllowed } from "../packages/core/src/quarantine.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for quarantine tests");

let db: Database;
let app: FastifyInstance;

function configFor(overrides: Partial<ServerConfig>): ServerConfig {
  return {
    port: 0,
    databaseUrl,
    apiKey: "test-key",
    tenantId: "tenant-q",
    principalId: "principal-q",
    executionMode: "inline",
    model: { apiKey: "", model: "scripted" },
    workerId: "quarantine-worker",
    rateLimitPerMinute: 10_000,
    registrationMode: "invite",
    ui: {
      enabled: true,
      sessionSecret: "quarantine-session-secret-at-least-32-chars",
      sessionTtlSeconds: 28_800,
      secureCookies: false,
    },
    ...overrides,
  };
}

async function start(overrides: Partial<ServerConfig> = {}) {
  if (app) await app.close();
  app = buildApp({ db, config: configFor(overrides), modelFactory: () => createScriptedModelAdapter([]) });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  return `http://127.0.0.1:${address.port}`;
}

async function request(method: string, url: string, payload?: unknown, key = "test-key") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any>, text: response.body };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-q",
    tenantName: "Quarantine Co",
    principalId: "principal-q",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("Plan 7 restore quarantine (AGT-51)", () => {
  it("keeps health/reads/console usable while blocking every effectful mutation", async () => {
    const baseUrl = await start({ outboundEffectsDisabled: true });
    expect((await request("GET", "/health")).status).toBe(200);
    expect((await request("GET", "/ready")).status).toBe(200);
    expect((await request("GET", "/v1/auth/me")).status).toBe(200);
    expect((await request("GET", "/v1/agents")).status).toBe(200);
    expect((await request("GET", "/v1/system")).body.quarantine).toEqual({ outboundEffectsDisabled: true });
    expect((await request("GET", "/v1/capabilities")).body.execution.mode).toBe("inline");
    const ui = await fetch(`${baseUrl}/ui`);
    expect(ui.status).toBe(200);

    const blocked = await request("POST", "/v1/agents", {
      name: "blocked-during-quarantine",
      config: { instructions: "should not be created", model: { model: "scripted" } },
    });
    expect(blocked.status).toBe(503);
    expect(blocked.body.error.code).toBe("OUTBOUND_EFFECTS_DISABLED");
    expect(await db.one(`select id from agents where name = 'blocked-during-quarantine'`)).toBeUndefined();

    const worker = new LocalWorker(db, new LocalRunExecutor({ db, config: configFor({ outboundEffectsDisabled: true }), modelFactory: () => createScriptedModelAdapter([]) }), "disabled-worker", undefined, true);
    expect(await worker.runOnce()).toBe(false);
    expect(await worker.reclaimExpiredLeases()).toBe(0);
    const executor = new LocalRunExecutor({
      db,
      config: configFor({ outboundEffectsDisabled: true }),
      modelFactory: () => createScriptedModelAdapter([]),
    });
    await expect(executor.executeRun("missing-run")).rejects.toBeInstanceOf(OutboundEffectsDisabledError);
    expect(() => assertOutboundEffectsAllowed({ outboundEffectsDisabled: true })).toThrow(OutboundEffectsDisabledError);
  });

  it("supports console-less validation when UI is disabled during quarantine", async () => {
    const baseUrl = await start({
      outboundEffectsDisabled: true,
      ui: {
        enabled: false,
        sessionSecret: "quarantine-session-secret-at-least-32-chars",
        sessionTtlSeconds: 28_800,
        secureCookies: false,
      },
    });
    expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/ready`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/ui`)).status).toBe(404);
    expect((await request("GET", "/v1/auth/me")).status).toBe(200);
  });
});
