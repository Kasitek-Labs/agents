import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ModelFactory } from "../packages/core/src/runtime.js";
import type { ServerConfig } from "../packages/core/src/config.js";
// @ts-expect-error - plain ESM qualification harness
import { runHostingQualificationScenario } from "../reference/hosting-qualification/run.mjs";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for Plan 7 qualification tests");

let db: Database;
let app: FastifyInstance;
let baseUrl = "";

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "deterministic", mode: "deterministic" },
  workerId: "plan7-qualification-worker",
  rateLimitPerMinute: 20_000,
  registrationMode: "invite",
  secretsKey: "plan7-qualification-secrets-key-32chars",
  ui: {
    enabled: true,
    sessionSecret: "plan7-qualification-ui-session-secret-32chars",
    sessionTtlSeconds: 28_800,
    secureCookies: false,
  },
};

const usage = { inputTokens: 8, outputTokens: 4, totalTokens: 12 };

function qualificationModelFactory(): ModelFactory {
  return async () => ({
    id: "qualification-scripted-model",
    async generate(request: any) {
      const messages: any[] = Array.isArray(request.messages) ? request.messages : [];
      const system = String(request.systemInstructions ?? "");
      if (/name chat sessions/i.test(system)) {
        return {
          content: "Qualification session",
          toolCalls: [],
          finishReason: "stop",
          usage,
        };
      }
      const userMessage = [...messages].reverse().find((message) => message.role === "user");
      const userText =
        typeof userMessage?.content === "string"
          ? userMessage.content
          : JSON.stringify(userMessage?.content ?? "");
      const hasToolResult = messages.some((message) => message.role === "tool");
      if (userText.includes("QUALIFICATION_BOOK_JOB")) {
        if (hasToolResult) {
          return { content: "Booked job-1 for slot-a1.", toolCalls: [], finishReason: "stop", usage };
        }
        return {
          content: "",
          toolCalls: [
            {
              callId: "call-qual-create-job",
              name: "create_job",
              arguments: { slotId: "slot-a1", customerId: "customer-a" },
            },
          ],
          finishReason: "tool_calls",
          usage,
        };
      }
      if (userText.includes("QUALIFICATION_SUPPORT_WRITE")) {
        if (hasToolResult) {
          return { content: "blocked: support lacks write authority.", toolCalls: [], finishReason: "stop", usage };
        }
        return {
          content: "",
          toolCalls: [
            {
              callId: "call-qual-support-job",
              name: "create_job",
              arguments: { slotId: "slot-a2", customerId: "customer-a" },
            },
          ],
          finishReason: "tool_calls",
          usage,
        };
      }
      return { content: "qualification-ready", toolCalls: [], finishReason: "stop", usage };
    },
  });
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  if (app) await app.close();
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-a",
    tenantName: "Qualification Alpha",
    principalId: "principal-a",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Qualification Beta",
    principalId: "principal-b",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key-b",
  });
  app = buildApp({
    db,
    config,
    modelFactory: qualificationModelFactory(),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("Plan 7 hosting qualification harness (AGT-54)", () => {
  it("runs the Community target scenarios and emits a normalized, secret-free observation", async () => {
    const observation = await runHostingQualificationScenario({
      baseUrl,
      apiKey: "test-key",
      deploymentKind: "community-self-hosted",
      targetId: "community-local",
      crossTenantApiKey: "test-key-b",
      fixtureToken: "qualification-test-fixture-token",
      revisions: {
        agents: process.env.PLAN7_AGENTS_REVISION ?? "plan7-test-agents",
        console: process.env.PLAN7_CONSOLE_REVISION ?? "plan7-test-console",
        evals: process.env.PLAN7_EVALS_REVISION ?? "plan7-test-evals",
      },
      model: "deterministic",
      redactCanary: "QUALIFICATION_FIXTURE_TOKEN",
    });

    expect(observation.targetId).toBe("community-local");
    expect(observation.deploymentKind).toBe("community-self-hosted");
    expect(observation.status, JSON.stringify(observation.checks, null, 2)).toBe("passed");
    expect(observation.checks.map((check: any) => check.id)).toEqual([
      "first-run-time",
      "second-agent-creation",
      "verified-domain-write",
      "grant-isolation",
      "denial",
      "rollback-guard",
      "crash-fixture",
      "console-mirror",
    ]);
    for (const check of observation.checks) {
      expect(check.status, `${check.id}: ${check.detail}`).toBe("passed");
    }
    expect(observation.metrics).toMatchObject({
      grantIsolation: {
        supportWriteDenied: true,
        supportProviderWrites: 0,
        crossTenantDenied: true,
        builderWriteDenied: true,
      },
      verifiedDomainWrites: {
        committedJobs: 1,
        idempotencyKeys: 1,
        providerReceipts: 1,
      },
    });
    expect(observation.metrics.timeToFirstRunMs).toBeGreaterThanOrEqual(0);
    expect(observation.metrics.secondAgentCreationMs).toBeGreaterThanOrEqual(0);
    expect(observation.metrics.latency.samples).toBeGreaterThanOrEqual(1);
    expect(Number.isFinite(observation.metrics.latency.p50Ms)).toBe(true);
    expect(Number.isFinite(observation.metrics.latency.p95Ms)).toBe(true);
    expect(observation.metrics.cost).toEqual({
      runCostUsd: expect.any(Number),
      usageCostUsd: expect.any(Number),
      reservationSettledUsd: 0,
    });
    expect(observation.revisions).toEqual({
      agents: process.env.PLAN7_AGENTS_REVISION ?? "plan7-test-agents",
      console: process.env.PLAN7_CONSOLE_REVISION ?? "plan7-test-console",
      evals: process.env.PLAN7_EVALS_REVISION ?? "plan7-test-evals",
    });
    expect(observation.modeMatrix).toMatchObject({
      hostingKind: "community-self-hosted",
      executionModes: { inline: "tested" },
      evaluationModes: { mock: "tested" },
      uiEnabled: true,
      workerMode: "inline",
    });
    const serialized = JSON.stringify(observation);
    for (const secret of [
      "test-key",
      "test-key-b",
      "qualification-test-fixture-token",
      "sk_live",
      "Bearer ",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    const outputPath = process.env.PLAN7_WRITE_OBSERVATION;
    if (outputPath) {
      const resolved = resolve(process.cwd(), outputPath);
      await mkdir(dirname(resolved), { recursive: true });
      await writeFile(resolved, `${JSON.stringify(observation, null, 2)}\n`, "utf8");
    }
  });
});
