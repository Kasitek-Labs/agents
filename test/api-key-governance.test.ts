import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for governance tests");

let db: Database;
let app: FastifyInstance;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "governance-worker",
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
    grants: ["*"],
    apiKey: "test-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "dev-a",
    role: "user",
    grants: [],
    apiKey: "dev-seed-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-a",
    principalId: "builder-a",
    role: "user",
    grants: ["agents:read"],
    apiKey: "builder-key",
  });
  await db.query(
    `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
     values ('tenant-a', 'openai', 'http://127.0.0.1:9', 'scripted', 'dummy-encrypted')`,
  );
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter([]) });
  await app.listen({ port: 0, host: "127.0.0.1" });

  const created = await request("POST", "/v1/agents", {
    name: "gov-agent",
    config: { instructions: "v1", model: { model: "scripted" } },
  });
  expect(created.status).toBe(200);
  const versionId = created.body.versionId as string;
  const activated = await request("POST", `/v1/agents/${created.body.id}/activate`, { versionId });
  expect(activated.status).toBe(201);
  (globalThis as any).__govAgentId = created.body.id;
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-49 scoped developer keys and governance APIs", () => {
  it("mints a scoped key whose grants override the principal's, and validates its reach", async () => {
    const agentId = (globalThis as any).__govAgentId as string;
    const created = await request("POST", "/v1/api-keys", {
      label: "dev-readonly",
      principalId: "dev-a",
      grants: ["agents:read"],
    });
    expect(created.status).toBe(200);
    const scopedKey = created.body.key as string;
    const hash = created.body.hash as string;
    expect(created.body).toMatchObject({ principalId: "dev-a", grants: ["agents:read"] });

    // Read works with the scoped key; activation (deploy authority) does not.
    const read = await request("GET", "/v1/agents", undefined, scopedKey);
    expect(read.status).toBe(200);
    const versions = await request("GET", `/v1/agents/${agentId}`);
    const activate = await request(
      "POST",
      `/v1/agents/${agentId}/activate`,
      { versionId: versions.body.versions[0].id },
      scopedKey,
    );
    expect(activate.status).toBe(403);

    const preview = await request("GET", `/v1/api-keys/${hash}/preview`);
    expect(preview.status).toBe(200);
    expect(preview.body.preview).toMatchObject({
      principalId: "dev-a",
      grants: ["agents:read"],
      grantsInherited: false,
      reach: {
        canReadAgents: true,
        canActivateDeployments: false,
        canMintEmbeddedSessions: false,
        canManageApiKeys: false,
        canReadAudit: false,
      },
    });

    // A non-admin cannot preview or mint keys with unheld grants.
    const builderPreview = await request("GET", `/v1/api-keys/${hash}/preview`, undefined, "builder-key");
    expect(builderPreview.status).toBe(403);
  });

  it("rotates preserving scope, revokes, and expires keys", async () => {
    const created = await request("POST", "/v1/api-keys", {
      label: "dev-rotate",
      principalId: "dev-a",
      grants: ["agents:read"],
    });
    const original = created.body.key as string;
    const rotated = await request("POST", `/v1/api-keys/${created.body.hash}/rotate`, {});
    expect(rotated.status).toBe(200);
    const replacement = rotated.body.key as string;

    const oldKey = await request("GET", "/v1/agents", undefined, original);
    expect(oldKey.status).toBe(401);

    const agentId = (globalThis as any).__govAgentId as string;
    const versions = await request("GET", `/v1/agents/${agentId}`);
    const stillScoped = await request(
      "POST",
      `/v1/agents/${agentId}/activate`,
      { versionId: versions.body.versions[0].id },
      replacement,
    );
    expect(stillScoped.status).toBe(403);

    const revoked = await request("DELETE", `/v1/api-keys/${rotated.body.hash}`);
    expect(revoked.status).toBe(200);
    const afterRevoke = await request("GET", "/v1/agents", undefined, replacement);
    expect(afterRevoke.status).toBe(401);

    const expiring = await request("POST", "/v1/api-keys", { label: "dev-expire", principalId: "dev-a" });
    await db.query(`update api_keys set expires_at = now() - interval '1 second' where key_hash = $1`, [
      expiring.body.hash,
    ]);
    const expired = await request("GET", "/v1/agents", undefined, expiring.body.key);
    expect(expired.status).toBe(401);
  });

  it("refuses privilege escalation and filters/redacts audit entries", async () => {
    const escalation = await request(
      "POST",
      "/v1/api-keys",
      { label: "escalation", principalId: "dev-a", grants: ["agents:write"] },
      "builder-key",
    );
    expect(escalation.status).toBe(403);

    await request("POST", "/v1/api-keys", { label: "audit-probe", principalId: "dev-a", grants: ["agents:read"] });
    await db.query(
      `insert into audit_log(tenant_id, principal_id, action, resource_type, resource_id, metadata)
       values ('tenant-a', 'dev-a', 'probe.action', 'probe', 'res-1', $1::jsonb)`,
      [JSON.stringify({ token: "sk_should_never_leak", note: "visible", nested: { api_key: "sk_nested_secret" } })],
    );

    const filtered = await request("GET", "/v1/audit?action=probe.action");
    expect(filtered.status).toBe(200);
    expect(filtered.body.entries).toHaveLength(1);
    expect(filtered.body.entries[0].metadata).toMatchObject({
      token: "[redacted]",
      note: "visible",
      nested: { api_key: "[redacted]" },
    });
    expect(JSON.stringify(filtered.body)).not.toContain("sk_should_never_leak");

    const byPrincipal = await request("GET", "/v1/audit?principalId=principal-a&action=api_key.create");
    expect(byPrincipal.body.entries.length).toBeGreaterThanOrEqual(1);
    expect(byPrincipal.body.entries.every((e: any) => e.principal_id === "principal-a")).toBe(true);

    const principals = await request("GET", "/v1/principals");
    expect(principals.status).toBe(200);
    expect(principals.body.principals.map((p: any) => p.id)).toContain("dev-a");
    const builderPrincipals = await request("GET", "/v1/principals", undefined, "builder-key");
    expect(builderPrincipals.status).toBe(403);
  });
});
