import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import type { AgentVersionConfig } from "../packages/contracts/src/types.js";
import {
  derivedPermissions,
  portableDefinitionDigest,
  type PortableAgentDefinition,
} from "../packages/core/src/agent-definition.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for release evidence tests");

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
  workerId: "release-evidence-worker",
  rateLimitPerMinute: 10_000,
  registrationMode: "invite",
};

const v1Config: AgentVersionConfig = {
  instructions: "Version one.",
  model: { model: "scripted" },
};
const v2Config: AgentVersionConfig = {
  instructions: "Version two.",
  model: { model: "scripted" },
};

function definitionDigestFor(agentName: string, versionConfig: AgentVersionConfig): string {
  const slug = agentName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
  const definition = {
    schemaVersion: "1.0",
    kind: "AgentDefinition",
    name: slug,
    declaredPermissions: derivedPermissions(versionConfig as never),
    config: versionConfig,
  } as PortableAgentDefinition;
  return portableDefinitionDigest(definition);
}

async function request(method: string, url: string, payload?: unknown, key = "test-key") {
  const response = await app.inject({
    method: method as never,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}

async function createAgentWithV2() {
  const created = await request("POST", "/v1/agents", { name: "support-agent", config: v1Config });
  expect(created.status).toBe(200);
  const v1 = created.body.versionId as string;
  const deployed = await request("POST", `/v1/agents/${created.body.id}/deploy`, {});
  expect(deployed.status).toBe(200);
  const v2res = await request("POST", `/v1/agents/${created.body.id}/versions`, { config: v2Config });
  expect(v2res.status).toBe(200);
  return { agentId: created.body.id as string, v1, v2: v2res.body.id as string };
}

async function submitEvidence(agentId: string, overrides: Record<string, unknown> = {}, key = "test-key") {
  return request(
    "POST",
    "/v1/release-evidence",
    {
      agentId,
      definitionDigest: definitionDigestFor("support-agent", v2Config),
      suiteId: "smoke",
      suiteHash: "suite-hash-1",
      fixtureVersions: ["bundle:1.0"],
      testedAt: new Date().toISOString(),
      verdict: "passed",
      commitDigest: "a".repeat(64),
      ...overrides,
    },
    key,
  );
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
    principalId: "builder-a",
    role: "user",
    apiKey: "builder-key",
  });
  await seedIdentity(db, {
    tenantId: "tenant-b",
    tenantName: "Bravo",
    principalId: "principal-b",
    role: "admin",
    grants: ["*"],
    apiKey: "test-key-b",
  });
  await db.query(
    `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
     values ('tenant-a', 'openai', 'http://127.0.0.1:9', 'scripted', 'dummy-encrypted')`,
  );
  app = buildApp({ db, config, modelFactory: () => createScriptedModelAdapter([]) });
  await app.listen({ port: 0, host: "127.0.0.1" });
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.pool.end();
});

describe("AGT-25 release evidence gate", () => {
  it("leaves ungated environments deployable without evals evidence", async () => {
    const { agentId, v1 } = await createAgentWithV2();
    const activated = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: v1 });
    expect(activated.status).toBe(201);
  });

  it("blocks gated activation for missing, failed, uncommitted and stale evidence, then admits fresh passing evidence", async () => {
    const { agentId, v1, v2 } = await createAgentWithV2();
    const policy = await request("PUT", "/v1/release-policies", { requireEvidence: true, maxAgeSeconds: 3600 });
    expect(policy.status).toBe(200);

    const missing = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: v2 });
    expect(missing.status).toBe(409);
    expect(missing.body.error.code).toBe("EVIDENCE_REQUIRED");
    expect(missing.body.error.details.reason).toBe("missing");

    const failed = await submitEvidence(agentId, { verdict: "failed" });
    expect(failed.status).toBe(201);
    const afterFailed = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: v2 });
    expect(afterFailed.body.error.details.reason).toBe("failed");

    const uncommitted = await submitEvidence(agentId, { commitDigest: undefined });
    expect(uncommitted.status).toBe(201);
    const afterUncommitted = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: v2 });
    expect(afterUncommitted.body.error.details.reason).toBe("uncommitted");

    // Stale is exercised on a second agent whose only evidence is old:
    // on the main agent the newer uncommitted record correctly wins.
    const secondCreated = await request("POST", "/v1/agents", { name: "second-agent", config: v1Config });
    const secondAgentId = secondCreated.body.id as string;
    const secondV2 = await request("POST", `/v1/agents/${secondAgentId}/versions`, { config: v2Config });
    const stale = await submitEvidence(secondAgentId, {
      definitionDigest: definitionDigestFor("second-agent", v2Config),
      testedAt: new Date(Date.now() - 7_200_000).toISOString(),
    });
    expect(stale.status).toBe(201);
    const afterStale = await request("POST", `/v1/agents/${secondAgentId}/activate`, { versionId: secondV2.body.id });
    expect(afterStale.body.error.details.reason).toBe("stale");

    const activation = await request("GET", `/v1/agents/${agentId}/activation`);
    expect(activation.body.pointer).toBeNull();

    const fresh = await submitEvidence(agentId);
    expect(fresh.status).toBe(201);
    const activated = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: v2 });
    expect(activated.status).toBe(201);

    // Rollback is gated too: v1 has no passing evidence of its own yet.
    const blockedRollback = await request("POST", `/v1/agents/${agentId}/rollback`, { toVersionId: v1 });
    expect(blockedRollback.status).toBe(409);
    expect(blockedRollback.body.error.code).toBe("EVIDENCE_REQUIRED");

    const v1Evidence = await submitEvidence(agentId, {
      definitionDigest: definitionDigestFor("support-agent", v1Config),
    });
    expect(v1Evidence.status).toBe(201);
    const rolled = await request("POST", `/v1/agents/${agentId}/rollback`, { toVersionId: v1 });
    expect(rolled.status).toBe(200);
  });

  it("rejects evidence for a different definition digest and untrusted submitters", async () => {
    const { agentId, v2 } = await createAgentWithV2();
    await request("PUT", "/v1/release-policies", { requireEvidence: true });
    const wrongDigest = await submitEvidence(agentId, { definitionDigest: "b".repeat(64) });
    expect(wrongDigest.status).toBe(201);
    const blocked = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: v2 });
    expect(blocked.body.error.details.reason).toBe("missing");

    const untrusted = await submitEvidence(agentId, {}, "builder-key");
    expect(untrusted.status).toBe(403);
    const builderPolicy = await request("PUT", "/v1/release-policies", { requireEvidence: false }, "builder-key");
    expect(builderPolicy.status).toBe(403);
  });

  it("reads back submitted evidence scoped to the owning tenant only", async () => {
    const { agentId } = await createAgentWithV2();
    const submitted = await submitEvidence(agentId, {
      qualificationSummary: {
        schemaVersion: "1.0",
        runId: "run-1",
        suiteId: "smoke",
        testedAt: new Date().toISOString(),
        fixtureVersions: ["bundle:1.0"],
        exercisedPermissions: ["tool:echo"],
        status: "completed",
        passAt1: 1,
        meanScore: 1,
        hardGateViolations: 0,
        totalTrials: 1,
        transcript: [{ role: "assistant", content: "tenant-secret-transcript" }],
      },
    });
    expect(submitted.status).toBe(201);
    const evidenceId = submitted.body.evidence.id as string;
    const read = await request("GET", `/v1/release-evidence/${evidenceId}`);
    expect(read.status).toBe(200);
    expect(read.body.evidence.qualificationSummary.transcript).toBeUndefined();
    expect(JSON.stringify(read.body)).not.toContain("tenant-secret-transcript");

    const crossTenant = await request("GET", `/v1/release-evidence/${evidenceId}`, undefined, "test-key-b");
    expect(crossTenant.status).toBe(404);
    const listed = await request("GET", `/v1/release-evidence?agentId=${agentId}`, undefined, "test-key-b");
    expect(listed.body.evidence).toEqual([]);
  });
});

describe("AGT-24 signed-fixture evidence import", () => {
  it("imports an evals-shaped submission, distinguishes verdicts, and invalidates on schema change", async () => {
    const { agentId, v2 } = await createAgentWithV2();
    await request("PUT", "/v1/release-policies", { requireEvidence: true });
    const fixture = JSON.parse(
      await (await import("node:fs/promises")).readFile(new URL("./fixtures/release-evidence-submission.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>;
    const submissionFor = (config: AgentVersionConfig) => ({
      ...fixture,
      agentId,
      definitionDigest: definitionDigestFor("support-agent", config),
      testedAt: new Date().toISOString(),
    });

    // Passing fixture evidence admits activation.
    const passed = await request("POST", "/v1/release-evidence", submissionFor(v2Config));
    expect(passed.status).toBe(201);
    const activated = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: v2 });
    expect(activated.status).toBe(201);

    // Altering the tool contract changes the definition digest: the prior
    // passing evidence no longer satisfies the gate for the new version.
    const v3res = await request("POST", `/v1/agents/${agentId}/versions`, {
      config: {
        ...v2Config,
        tools: [
          {
            name: "echo",
            description: "Echo with wider schema",
            kind: "echo",
            inputSchema: { type: "object", properties: { text: { type: "string" }, locale: { type: "string" } } },
          },
        ],
      },
    });
    expect(v3res.status).toBe(200);
    const blocked = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: v3res.body.id });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.details.reason).toBe("missing");

    // A failing replay for the new digest is distinguishable and still blocks.
    const v3Config = (await request("GET", `/v1/agents/${agentId}`)).body.versions.find(
      (v: any) => v.version === 3,
    ).config as AgentVersionConfig;
    const failed = await request("POST", "/v1/release-evidence", {
      ...submissionFor(v3Config),
      verdict: "failed",
    });
    expect(failed.status).toBe(201);
    const stillBlocked = await request("POST", `/v1/agents/${agentId}/activate`, { versionId: v3res.body.id });
    expect(stillBlocked.body.error.details.reason).toBe("failed");

    // Reviewer read-back works from Agents alone (no Evals service involved).
    const listed = await request(
      "GET",
      `/v1/release-evidence?agentId=${agentId}&definitionDigest=${definitionDigestFor("support-agent", v3Config)}`,
    );
    expect(listed.body.evidence).toHaveLength(1);
    expect(listed.body.evidence[0].verdict).toBe("failed");
    expect(listed.body.evidence[0].qualificationSummary.suiteId).toBe("smoke");
  });
});
