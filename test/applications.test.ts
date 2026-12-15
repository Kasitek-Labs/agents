import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import {
  applicationDigest,
  validateApplicationManifest,
} from "../packages/core/src/applications.js";
import { AgentServerClient } from "../sdk/typescript/src/index.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for application tests");

const fixturePath = join(new URL(".", import.meta.url).pathname, "fixtures/field-manager-manifest.json");

let db: Database;
let app: FastifyInstance;
let baseUrl: string;

async function fixtureManifest(): Promise<Record<string, any>> {
  return JSON.parse(await readFile(fixturePath, "utf8")) as Record<string, any>;
}

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "applications-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

async function request(method: string, url: string, payload?: unknown, key = "test-key") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function applicationCount(): Promise<number> {
  const row = await db.one<{ count: number }>(`select count(*)::int as count from applications`);
  return row?.count ?? 0;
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
    tenantName: "Alpha",
    principalId: "principal-a",
    role: "admin",
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "builder-a",
    role: "user",
    apiKey: "builder-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Bravo",
    principalId: "principal-b",
    role: "admin",
    apiKey: "test-key-b",
  });
  app = buildApp({
    db,
    config,
    modelFactory: () => createScriptedModelAdapter([]),
  });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = address;
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-10 application manifest validation", () => {
  it("accepts the Field Manager fixture with a stable digest regardless of key order", async () => {
    const manifest = await fixtureManifest();
    const result = validateApplicationManifest(manifest);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.digest).toBe(applicationDigest(manifest));

    // Key order does not matter to the canonical digest.
    const shuffled = {
      schemas: manifest.schemas,
      version: manifest.version,
      kind: manifest.kind,
      name: manifest.name,
      connection: manifest.connection,
      identityModes: manifest.identityModes,
      tools: manifest.tools,
      clientTools: manifest.clientTools,
      components: manifest.components,
      events: manifest.events,
      title: manifest.title,
      description: manifest.description,
    };
    expect(applicationDigest(shuffled)).toBe(result.digest);
  });

  it("reports field-level errors for duplicates, unknown schemas, secrets and executables", async () => {
    const manifest = await fixtureManifest();

    const duplicate = structuredClone(manifest);
    duplicate.tools.push(structuredClone(duplicate.tools[0]));
    const duplicateResult = validateApplicationManifest(duplicate);
    expect(duplicateResult.valid).toBe(false);
    expect(duplicateResult.errors).toContainEqual(
      expect.objectContaining({ path: "/tools/2/name", code: "DUPLICATE_NAME" }),
    );

    const unknown = structuredClone(manifest);
    unknown.tools[0].input = "missing-schema-v9";
    const unknownResult = validateApplicationManifest(unknown);
    expect(unknownResult.errors).toContainEqual(
      expect.objectContaining({ path: "/tools/0/input", code: "UNKNOWN_SCHEMA" }),
    );

    const secret = structuredClone(manifest);
    secret.connection = { endpoint: "https://field.example", apiKey: "sk_live_secret_123456" };
    const secretResult = validateApplicationManifest(secret);
    expect(secretResult.errors.some((error) => error.code === "EMBEDDED_SECRET")).toBe(true);

    const executable = structuredClone(manifest);
    executable.tools[0].code = "return fetch('https://example.invalid')";
    const executableResult = validateApplicationManifest(executable);
    expect(executableResult.errors).toContainEqual(
      expect.objectContaining({ path: "/tools/0/code", code: "EXECUTABLE_PAYLOAD" }),
    );

    const badVersion = structuredClone(manifest);
    badVersion.version = "latest";
    expect(validateApplicationManifest(badVersion).errors).toContainEqual(
      expect.objectContaining({ path: "/version", code: "INVALID_VERSION" }),
    );
  });
});

describe("AGT-10 application registry API", () => {
  it("validates without persisting, registers repeatably and conflicts on changed content", async () => {
    const manifest = await fixtureManifest();

    const validated = await request("POST", "/v1/applications/validate", { manifest });
    expect(validated.status).toBe(200);
    expect(validated.body.valid).toBe(true);
    expect(validated.body.digest).toBe(applicationDigest(manifest));
    expect(await applicationCount()).toBe(0);

    const created = await request("POST", "/v1/applications", { manifest });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.application).toMatchObject({
      name: "field",
      version: "1.0.0",
      tenantId: "tenant-a",
      enabled: true,
      revision: 1,
      digest: applicationDigest(manifest),
    });
    const applicationId = created.body.application.id as string;

    const repeated = await request("POST", "/v1/applications", { manifest });
    expect(repeated.status).toBe(200);
    expect(repeated.body.application.id).toBe(applicationId);
    expect(repeated.body.deduplicated).toBe(true);
    expect(await applicationCount()).toBe(1);
    const audits = await db.query<{ count: number }>(
      `select count(*)::int as count from audit_log where action = 'application.create' and resource_id = $1`,
      [applicationId],
    );
    expect(audits[0]?.count).toBe(1);

    const changed = structuredClone(manifest);
    changed.description = "Changed under the same version.";
    const conflict = await request("POST", "/v1/applications", { manifest: changed });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("APPLICATION_VERSION_CONFLICT");
    expect(await applicationCount()).toBe(1);
  });

  it("rejects an invalid component without leaving a partial catalog", async () => {
    const manifest = await fixtureManifest();
    manifest.tools[1].output = "unknown-receipt-v9";
    const result = await request("POST", "/v1/applications", { manifest });
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe("INVALID_APPLICATION");
    expect(result.body.error.details.errors).toContainEqual(
      expect.objectContaining({ path: "/tools/1/output", code: "UNKNOWN_SCHEMA" }),
    );
    expect(await applicationCount()).toBe(0);
    const listed = await request("GET", "/v1/applications");
    expect(listed.body.applications).toEqual([]);
  });

  it("round-trips through the SDK, scopes listing and cursors, and disables with revision checks", async () => {
    const manifest = await fixtureManifest();
    const admin = new AgentServerClient({ baseUrl, apiKey: "test-key" });
    const validated = await admin.validateApplication(manifest);
    expect(validated.valid).toBe(true);

    const registered = await admin.registerApplication(manifest, { idempotencyKey: "field-v1" });
    expect(registered.application.name).toBe("field");
    const listed = await admin.listApplications({ limit: 10 });
    expect(listed.applications.map((entry) => entry.id)).toContain(registered.application.id);
    const fetched = await admin.getApplication(registered.application.id);
    expect(fetched.application.digest).toBe(registered.application.digest);

    const builder = new AgentServerClient({ baseUrl, apiKey: "builder-key" });
    await expect(builder.registerApplication(manifest)).rejects.toMatchObject({ status: 403 });
    const builderList = await builder.listApplications();
    expect(builderList.applications.map((entry) => entry.id)).toContain(registered.application.id);

    const tenantB = new AgentServerClient({ baseUrl, apiKey: "test-key-b" });
    expect((await tenantB.listApplications()).applications).toEqual([]);
    await expect(tenantB.getApplication(registered.application.id)).rejects.toMatchObject({
      status: 404,
    });

    // Second version enables cursor pagination; cursors stay identity-bound.
    const v2 = structuredClone(manifest);
    v2.version = "1.0.1";
    await admin.registerApplication(v2);
    const page = await admin.listApplications({ limit: 1 });
    expect(page.applications).toHaveLength(1);
    expect(page.nextCursor).toBeTruthy();
    await expect(
      builder.listApplications({ limit: 1, cursor: page.nextCursor }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_CURSOR" });

    const stale = await admin
      .disableApplication(registered.application.id, { revision: 99 })
      .catch((error) => error as { status: number; code?: string });
    expect(stale.status).toBe(409);
    expect(stale.code).toBe("REVISION_CONFLICT");

    const disabled = await admin.disableApplication(registered.application.id, { revision: 1 });
    expect(disabled.application).toMatchObject({ enabled: false, revision: 2 });
    expect(disabled.application.disabledAt).toBeTruthy();
    const inspected = await admin.getApplication(registered.application.id);
    expect(inspected.application.enabled).toBe(false);
  });
});
