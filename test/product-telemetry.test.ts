import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  sanitizeTelemetryError,
  sanitizeTelemetryEvent,
  sanitizeTelemetryProperties,
  telemetryNoticeText,
} from "../packages/contracts/src/product-telemetry.js";
import {
  ProductTelemetryClient,
  bucketCaseCount,
  bucketDurationMs,
  bucketRepeatCount,
  bucketToolCount,
  bucketTrialCount,
  classifyModelFamily,
  classifyProviderType,
  defaultProductTelemetryStatePath,
  detectCiProvider,
  detectTelemetryDeployment,
  resolveProductTelemetryConfig,
  type ProductTelemetryClientOptions,
} from "../packages/core/src/product-telemetry.js";
import { buildApp } from "../apps/api/src/app.js";
import { configFromEnv } from "../packages/core/src/config.js";
import type { Database } from "../packages/db/src/db.js";
import type { ModelFactory } from "@kasitek/runtime";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function stateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "kasitek-telemetry-"));
  dirs.push(dir);
  return join(dir, "telemetry-state.json");
}

const validInstallId = "11111111-1111-4111-8111-111111111111";

describe("anonymous product telemetry contract", () => {
  it("keeps only allowlisted fields and coarse properties", () => {
    const event = sanitizeTelemetryEvent({
      schemaVersion: "1",
      event: "eval.run.completed",
      installId: validInstallId,
      product: "evals-cli",
      version: "0.2.0",
      runtime: { os: "linux", arch: "x64", nodeVersion: "v24.0.0", hostname: "private-host" },
      deployment: "local",
      properties: {
        adapter: "nexus",
        trialCountBucket: "1-5",
        success: true,
        command: "run",
        prompt: "customer prompt must never leave",
        output: "secret output",
        email: "owner@example.com",
        filePath: "/home/user/private",
        apiKey: "sk-secret",
        badEnum: "nope",
      },
      prompt: "top-level PII",
      workspaceId: "workspace-1",
    });
    expect(event).toEqual({
      schemaVersion: "1",
      event: "eval.run.completed",
      installId: validInstallId,
      product: "evals-cli",
      version: "0.2.0",
      runtime: { os: "linux", arch: "x64", nodeVersion: "v24.0.0" },
      deployment: "local",
      properties: { adapter: "nexus", trialCountBucket: "1-5", success: true, command: "run" },
    });
    expect(JSON.stringify(event)).not.toContain("customer prompt");
    expect(JSON.stringify(event)).not.toContain("private-host");
    expect(sanitizeTelemetryProperties({ prompt: "x", adapter: "codex", success: false })).toEqual({
      adapter: "codex",
      success: false,
    });
  });

  it("rejects invalid event names, products, deployments and install IDs", () => {
    const base = {
      event: "server.started",
      installId: validInstallId,
      product: "agent-server",
      version: "0.1.0",
      runtime: { os: "linux", arch: "x64", nodeVersion: "v24.0.0" },
      deployment: "self-hosted",
      properties: {},
    };
    expect(sanitizeTelemetryEvent({ ...base, event: "Customer Event" })).toBeNull();
    expect(sanitizeTelemetryEvent({ ...base, product: "unknown-product" })).toBeNull();
    expect(sanitizeTelemetryEvent({ ...base, deployment: "production" })).toBeNull();
    expect(sanitizeTelemetryEvent({ ...base, installId: "not-a-uuid" })).toBeNull();
    expect(sanitizeTelemetryEvent({ ...base, version: "not semver!" })?.version).toBe("unknown");
  });

  it("defaults runtime and version safely and uses the requested product in the notice", () => {
    const event = sanitizeTelemetryEvent(
      { event: "cli.command", installId: validInstallId, properties: { command: "run" } },
      { product: "evals-cli", deployment: "local", version: "0.2.0", runtime: { os: "testos", arch: "testarch", nodeVersion: "v24" } },
    );
    expect(event).toMatchObject({
      product: "evals-cli",
      deployment: "local",
      version: "0.2.0",
      runtime: { os: "testos", arch: "testarch", nodeVersion: "v24" },
    });
    const notice = telemetryNoticeText("evals-cli");
    expect(notice).toContain("evals-cli");
    expect(notice).toContain("KASITEK_TELEMETRY=0");
    expect(notice).toContain("DO_NOT_TRACK=1");
    expect(notice).not.toContain("workspace-1");
  });
});

describe("opt-out telemetry client", () => {
  function client(statePath: string, overrides: Partial<ProductTelemetryClientOptions> = {}) {
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response("{}", { status: 202, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const instance = new ProductTelemetryClient({
      product: "evals-cli",
      version: "0.2.0",
      deployment: "local",
      endpoint: "https://telemetry.kasitek.test/v1/events",
      statePath,
      fetchImpl,
      runtime: { os: "linux", arch: "x64", nodeVersion: "v24.0.0" },
      ...overrides,
    });
    return { instance, sent };
  }

  it("honors env, DO_NOT_TRACK, CI and local config opt-outs without network calls", async () => {
    expect(
      resolveProductTelemetryConfig({
        env: { DO_NOT_TRACK: "1", KASITEK_TELEMETRY: "1" },
        endpoint: "https://telemetry.example/v1/events",
      }),
    ).toMatchObject({ enabled: false, reason: "do_not_track" });
    expect(
      resolveProductTelemetryConfig({ env: { KASITEK_TELEMETRY: "false" }, endpoint: "https://telemetry.example" }),
    ).toMatchObject({ enabled: false, reason: "env_disabled" });
    expect(
      resolveProductTelemetryConfig({ env: { CI: "true" }, endpoint: "https://telemetry.example" }),
    ).toMatchObject({ enabled: false, reason: "ci" });
    expect(
      resolveProductTelemetryConfig({
        env: { CI: "true", KASITEK_TELEMETRY_ALLOW_CI: "1" },
        endpoint: "https://telemetry.example",
      }),
    ).toMatchObject({ enabled: true });
    expect(
      resolveProductTelemetryConfig({ env: {}, endpoint: "https://telemetry.example", config: { telemetry: false } }),
    ).toMatchObject({ enabled: false, reason: "config_disabled" });
    expect(
      resolveProductTelemetryConfig({
        env: { KASITEK_TELEMETRY: "1" },
        endpoint: "https://telemetry.example",
        config: { telemetry: false },
      }),
    ).toMatchObject({ enabled: true });

    const statePath = await stateDir();
    await writeFile(statePath, JSON.stringify({ telemetry: false }), "utf8");
    const disabled = client(statePath, { env: {} });
    expect(await disabled.instance.emit("cli.command", { command: "run" })).toBe(false);
    expect(disabled.sent).toHaveLength(0);

    const envDisabled = client(statePath, { env: { KASITEK_TELEMETRY: "0" } });
    expect(await envDisabled.instance.emit("cli.command", { command: "run" })).toBe(false);
    expect(envDisabled.sent).toHaveLength(0);

    const dnt = client(statePath, { env: { DO_NOT_TRACK: "1", KASITEK_TELEMETRY: "1" } });
    expect(await dnt.instance.emit("cli.command", { command: "run" })).toBe(false);
    expect(dnt.sent).toHaveLength(0);

    const ci = client(statePath, { env: { CI: "true" } });
    expect(await ci.instance.emit("cli.command", { command: "run" })).toBe(false);
    expect(ci.sent).toHaveLength(0);
  });

  it("does nothing while no ingestion endpoint is configured", async () => {
    const statePath = await stateDir();
    const { instance, sent } = client(statePath, { endpoint: undefined, env: {} });
    expect(await instance.status()).toMatchObject({ enabled: false, endpoint: null });
    expect(await instance.emit("cli.command", { command: "run" })).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("sends sanitized payloads, persists an anonymous install ID and sends only allowlisted properties", async () => {
    const statePath = await stateDir();
    const first = client(statePath, { env: {} });
    expect(
      await first.instance.emit("eval.run.completed", {
        adapter: "nexus",
        trialCountBucket: "1-5",
        success: true,
        prompt: "never sent",
        workspaceName: "private-workspace",
        email: "person@example.com",
        filePath: "/tmp/private",
      } as never),
    ).toBe(true);
    expect(first.sent).toHaveLength(1);
    expect(first.sent[0]!.url).toBe("https://telemetry.kasitek.test/v1/events");
    const payload = first.sent[0]!.body;
    expect(payload).toMatchObject({
      schemaVersion: "1",
      event: "eval.run.completed",
      product: "evals-cli",
      version: "0.2.0",
      runtime: { os: "linux", arch: "x64", nodeVersion: "v24.0.0" },
      deployment: "local",
      properties: { adapter: "nexus", trialCountBucket: "1-5", success: true },
    });
    expect(payload.installId).toMatch(/^[0-9a-f-]{36}$/);
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("never sent");
    expect(serialized).not.toContain("private-workspace");
    expect(serialized).not.toContain("person@example.com");
    expect(serialized).not.toContain("/tmp/private");
    const stored = JSON.parse(await readFile(statePath, "utf8")) as { installId: string };
    expect(stored.installId).toBe(payload.installId);

    const second = client(statePath, { env: {} });
    expect(await second.instance.emit("cli.command", { command: "serve" })).toBe(true);
    expect(second.sent[0]!.body.installId).toBe(payload.installId);
  });

  it("supports debug mode without sending any network request", async () => {
    const statePath = await stateDir();
    const logs: string[] = [];
    const debug = client(statePath, {
      endpoint: undefined,
      env: { KASITEK_TELEMETRY_DEBUG: "1" },
      debugLogger: (line) => logs.push(line),
    });
    expect(await debug.instance.emit("server.started", { db: "postgres", adapter: "nexus" })).toBe(true);
    expect(debug.sent).toHaveLength(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("[kasitek-telemetry]");
    const logged = JSON.parse(logs[0]!.replace("[kasitek-telemetry] ", "")) as Record<string, unknown>;
    expect(logged.event).toBe("server.started");
    expect(logged.installId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("never throws or blocks when the network fails, returns an error or hangs", async () => {
    const statePath = await stateDir();
    const throwClient = client(statePath, {
      env: {},
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
    });
    expect(await throwClient.instance.emit("cli.command", { command: "run" })).toBe(false);

    const errorClient = client(statePath, {
      env: {},
      fetchImpl: (async () => new Response("denied", { status: 503 })) as unknown as typeof fetch,
    });
    expect(await errorClient.instance.emit("cli.command", { command: "run" })).toBe(false);

    const hanging = client(statePath, {
      env: {},
      timeoutMs: 60,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        })) as unknown as typeof fetch,
    });
    const started = Date.now();
    expect(await hanging.instance.emit("cli.command", { command: "run" })).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("prints the first-run notice once and honors opt-out", async () => {
    const statePath = await stateDir();
    const logs: string[] = [];
    const first = client(statePath, { env: {}, logger: (line) => logs.push(line) });
    expect(await first.instance.maybePrintNotice()).toBe(true);
    const notice = logs[0]!;
    expect(notice).toContain("KASITEK_TELEMETRY=0");
    expect(notice).toContain("DO_NOT_TRACK=1");
    expect(notice).toContain("docs/product-telemetry.md");
    expect(await first.instance.maybePrintNotice()).toBe(false);
    expect(logs).toHaveLength(1);
    const stored = JSON.parse(await readFile(statePath, "utf8")) as { noticeShown?: boolean };
    expect(stored.noticeShown).toBe(true);

    const disabledPath = await stateDir();
    const disabledLogs: string[] = [];
    const disabled = client(disabledPath, { env: { DO_NOT_TRACK: "1" }, logger: (line) => disabledLogs.push(line) });
    expect(await disabled.instance.maybePrintNotice()).toBe(false);
    expect(disabledLogs).toHaveLength(0);
  });

  it("derives a product-scoped state path when none is provided", () => {
    expect(defaultProductTelemetryStatePath({ KASITEK_TELEMETRY_STATE_PATH: "/explicit/state.json" })).toBe("/explicit/state.json");
    expect(
      defaultProductTelemetryStatePath({ HOME: "/home/test", XDG_STATE_HOME: "/state" }),
    ).toContain("kasitek");
  });

  it("supports feature flags, exact token/cost totals, error scrubbing, helpers, local toggle and publicStatus", async () => {
    expect(bucketDurationMs(500)).toBe("<1s");
    expect(bucketDurationMs(15_000)).toBe("5-30s");
    expect(bucketCaseCount(12)).toBe("6-20");
    expect(bucketTrialCount(25)).toBe("21-100");
    expect(bucketToolCount(3)).toBe("1-5");
    expect(bucketRepeatCount(2)).toBe("2-3");
    expect(classifyModelFamily("anthropic/claude-sonnet-4")).toBe("claude-4");
    expect(classifyModelFamily("ft:private-org")).toBe("custom");
    expect(classifyProviderType("openrouter")).toBe("openrouter");
    expect(detectCiProvider({ GITHUB_ACTIONS: "true" })).toBe("github-actions");
    expect(detectTelemetryDeployment({ RAILWAY_ENVIRONMENT: "prod" }, "self-hosted")).toBe("managed");

    const props = sanitizeTelemetryProperties({
      usesMcp: true,
      usesOtlp: true,
      inputTokens: 400,
      outputTokens: 120,
      totalTokens: 520,
      costUsd: 0.00123456,
    });
    expect(props).toEqual({
      usesMcp: true,
      usesOtlp: true,
      inputTokens: 400,
      outputTokens: 120,
      totalTokens: 520,
      costUsd: 0.001235,
    });

    const err = new TypeError("failed calling https://user:pass@secret.corp/api Bearer tok_abc sk-proj-1234567890abcdef ops@corp.test 10.0.0.4");
    err.stack = "TypeError: boom\n    at run (/home/alice/repo/packages/core/src/executor.ts:10:2)\n    at main (/Users/alice/private/main.ts:1:1)";
    const scrubbed = sanitizeTelemetryError(err);
    const json = JSON.stringify(scrubbed);
    expect(json).not.toContain("secret.corp");
    expect(json).not.toContain("tok_abc");
    expect(json).not.toContain("sk-proj-1234567890abcdef");
    expect(json).not.toContain("ops@corp.test");
    expect(json).not.toContain("10.0.0.4");
    expect(json).not.toContain("/home/alice");
    expect(json).not.toContain("/Users/alice");
    expect(scrubbed.errorStack).toContain("packages/core/src/executor.ts:10:2");
    expect(scrubbed.errorStack).toContain("<path>/main.ts:1:1");

    const statePath = await stateDir();
    const { instance } = client(statePath, { env: {} });
    const status = await instance.publicStatus();
    expect(status).toMatchObject({
      enabled: true,
      active: true,
      endpointConfigured: true,
      debug: false,
      docsUrl: "https://docs.kasitek.co.za/platform/telemetry/",
    });
    expect("statePath" in status).toBe(false);
    expect("endpoint" in status).toBe(false);
    expect("installId" in status).toBe(false);
    await instance.setLocalEnabled(false);
    expect(await instance.publicStatus()).toMatchObject({ enabled: false, active: false, reason: "config_disabled" });
  });
});

describe("agent-server HTTP telemetry integration", () => {
  function stubDb(): Database {
    return {
      query: async () => ({ rows: [], rowCount: 0 }),
      one: async () => null,
      tx: async (fn: (client: unknown) => Promise<unknown>) => fn({ query: async () => ({ rows: [], rowCount: 0 }) }),
      pool: { end: async () => undefined },
    } as unknown as Database;
  }

  it("exposes GET /v1/telemetry safely and scrubs unhandled 500 errors", async () => {
    const statePath = await stateDir();
    const sent: Array<Record<string, unknown>> = [];
    const productTelemetry = new ProductTelemetryClient({
      product: "agent-server",
      version: "0.1.0",
      deployment: "self-hosted",
      endpoint: "https://telemetry.kasitek.test/v1/events",
      statePath,
      env: {},
      fetchImpl: (async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response("{}", { status: 202 });
      }) as typeof fetch,
    });
    const config = {
      ...configFromEnv({
        DATABASE_URL: "postgres://local/test",
        SERVER_API_KEY: "test-key",
        UI_SESSION_SECRET: "a".repeat(32),
      }),
      evaluationWorkerInline: false,
      outboundEffectsDisabled: true,
    };
    const app = buildApp({
      db: stubDb(),
      config,
      modelFactory: (() => {
        throw new Error("unused");
      }) as unknown as ModelFactory,
      productTelemetry,
    });
    app.get("/__test-boom", async () => {
      throw new Error("boom https://secret.internal/path Bearer tok_12345 /Users/alice/app.ts");
    });
    try {
      const statusRes = await app.inject({ method: "GET", url: "/v1/telemetry" });
      expect(statusRes.statusCode).toBe(200);
      const body = statusRes.json() as Record<string, unknown>;
      expect(body).toMatchObject({
        enabled: true,
        active: true,
        endpointConfigured: true,
        docsUrl: "https://docs.kasitek.co.za/platform/telemetry/",
      });
      expect(JSON.stringify(body)).not.toContain(statePath);
      expect(JSON.stringify(body)).not.toContain("telemetry.kasitek.test");
      expect(JSON.stringify(body)).not.toContain("installId");

      const errRes = await app.inject({ method: "GET", url: "/__test-boom" });
      expect(errRes.statusCode).toBe(500);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const telemetryEvent = sent.find((event) => event.event === "error.unhandled");
      expect(telemetryEvent).toBeDefined();
      const serialized = JSON.stringify(telemetryEvent);
      expect(serialized).not.toContain("secret.internal");
      expect(serialized).not.toContain("tok_12345");
      expect(serialized).not.toContain("/Users/alice");
    } finally {
      await app.close();
    }
  });
});
