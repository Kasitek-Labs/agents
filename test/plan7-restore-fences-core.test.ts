import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  applyRestoreFences,
  exportRestoreFences,
  isConnectionRevoked,
  validateRestoredState,
  verifyRestoreFences,
  type RestoreFenceBundle,
} from "../packages/core/src/restore-fences.js";
import {
  PgToolEffectStore,
  ToolEffectReconciliationRequiredError,
} from "../packages/core/src/tool-effects.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { defaultScopeIds, runScopeBackfill } from "../packages/db/src/scopes.js";

const databaseUrl = process.env.DATABASE_URL;
const runDb = Boolean(databaseUrl) && process.env.PLAN7_RESTORE_FENCES_SKIP_DB !== "1";

let db: Database | undefined;

async function insertTenant(database: Database, tenantId: string): Promise<void> {
  await database.query(
    `insert into tenants(id, name) values ($1, $2) on conflict (id) do nothing`,
    [tenantId, tenantId],
  );
}

async function seedDefaultScope(database: Database, tenantId: string): Promise<{ projectId: string; environmentId: string }> {
  await insertTenant(database, tenantId);
  const ids = defaultScopeIds(tenantId);
  await database.query(
    `insert into projects(id, tenant_id, name, is_default)
     values ($1, $2, 'Default project', true)
     on conflict (tenant_id) where is_default do nothing`,
    [ids.projectId, tenantId],
  );
  await database.query(
    `insert into environments(id, tenant_id, project_id, name, is_default)
     values ($1, $2, $3, 'Default environment', true)
     on conflict (project_id) where is_default do nothing`,
    [ids.environmentId, tenantId, ids.projectId],
  );
  return ids;
}

async function seedAgentVersion(
  database: Database,
  input: { tenantId: string; agentId: string; versionId: string },
): Promise<void> {
  await database.query(
    `insert into agents(id, tenant_id, name) values ($1, $2, $3) on conflict (id) do nothing`,
    [input.agentId, input.tenantId, input.agentId],
  );
  await database.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash)
     values ($1, $2, 1, '{}'::jsonb, 'hash')
     on conflict (id) do nothing`,
    [input.versionId, input.agentId],
  );
}

async function seedRun(
  database: Database,
  input: {
    tenantId: string;
    runId: string;
    sessionId: string;
    agentId: string;
    versionId: string;
  },
): Promise<void> {
  await database.query(
    `insert into sessions(session_id, tenant_id, kind, visibility, root_session_id, descriptor)
     values ($1, $2, 'root', 'user', $1, '{}'::jsonb)
     on conflict (session_id) do nothing`,
    [input.sessionId, input.tenantId],
  );
  await database.query(
    `insert into runs(id, tenant_id, principal_id, session_id, agent_id, agent_version_id, status, input)
     values ($1, $2, 'principal-a', $3, $4, $5, 'completed', '{}'::jsonb)
     on conflict (id) do nothing`,
    [input.runId, input.tenantId, input.sessionId, input.agentId, input.versionId],
  );
}

async function seedWorkflowRun(
  database: Database,
  input: {
    tenantId: string;
    runId: string;
    status?: string;
    currentWaitId?: string | null;
    workflowRevision?: number;
    workflowDigest?: string;
  },
): Promise<void> {
  await database.query(
    `insert into workflow_runs(
       id, tenant_id, workflow_id, workflow_revision, workflow_digest, definition, status, current_wait_id
     ) values ($1, $2, 'wf-1', $3, $4, '{}'::jsonb, $5, $6)
     on conflict (id) do nothing`,
    [
      input.runId,
      input.tenantId,
      input.workflowRevision ?? 1,
      input.workflowDigest ?? "digest-a",
      input.status ?? "waiting",
      input.currentWaitId ?? null,
    ],
  );
}

describe.skipIf(!runDb)("plan7 restore/upgrade fences (AGT-51)", () => {
  beforeAll(async () => {
    db = createDatabase(databaseUrl!);
    await migrate(db);
  });

  beforeEach(async () => {
    await resetDatabase(db!);
  });

  afterAll(async () => {
    if (db) await db.pool.end();
  });

  it("checks revocation tombstones against credential update timestamps", async () => {
    const database = db!;
    await insertTenant(database, "tenant-a");
    await insertTenant(database, "tenant-b");
    await database.query(
      `insert into connection_revocations(id, tenant_id, connection_kind, native_id, reason, revoked_by, created_at)
       values ('rev-1', 'tenant-a', 'provider', 'default', 'leaked', 'principal-a', '2026-01-01T00:00:00.000Z')`,
    );

    expect(
      await isConnectionRevoked(database, {
        tenantId: "tenant-a",
        connectionKind: "provider",
        nativeId: "default",
      }),
    ).toBe(true);
    expect(
      await isConnectionRevoked(database, {
        tenantId: "tenant-a",
        connectionKind: "provider",
        nativeId: "default",
        credentialUpdatedAt: "2025-12-31T23:59:59.000Z",
      }),
    ).toBe(true);
    expect(
      await isConnectionRevoked(database, {
        tenantId: "tenant-a",
        connectionKind: "provider",
        nativeId: "default",
        credentialUpdatedAt: "2026-01-01T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      await isConnectionRevoked(database, {
        tenantId: "tenant-a",
        connectionKind: "provider",
        nativeId: "default",
        credentialUpdatedAt: new Date("2026-01-01T00:00:00.001Z"),
      }),
    ).toBe(false);
    expect(
      await isConnectionRevoked(database, {
        tenantId: "tenant-b",
        connectionKind: "provider",
        nativeId: "default",
      }),
    ).toBe(false);
  });

  it("exports only terminal effects and applies fences without downgrade or redelivery", async () => {
    const database = db!;
    await insertTenant(database, "tenant-a");
    await insertTenant(database, "tenant-b");
    await database.query(
      `insert into connection_revocations(id, tenant_id, connection_kind, native_id, reason, revoked_by, created_at)
       values
         ('rev-a', 'tenant-a', 'http', 'http-1', 'rotated', 'principal-a', '2026-01-01T00:00:00.000Z'),
         ('rev-b', 'tenant-b', 'http', 'http-b', null, null, '2026-01-01T00:00:00.000Z')`,
    );
    await database.query(
      `insert into tool_effects(
         tenant_id, scope, key, status, input, output, error, lease_owner, lease_expires_at,
         attempts, created_at, updated_at, contract, provider_key, receipt,
         reconciliation_state, resolution_note, resolved_by, resolved_at
       ) values
         ('tenant-a', 'crm', 'completed-key', 'completed', '{"order":1}'::jsonb,
          '{"sent":true}'::jsonb, null, null, null, 2,
          '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z', 'manual', 'provider-a',
          '{"receiptId":"r-1"}'::jsonb, 'completed', 'verified by ops', 'operator-1',
          '2026-01-04T00:00:00.000Z'),
         ('tenant-a', 'crm', 'unknown-key', 'unknown', '{"order":2}'::jsonb,
          null, '{"message":"timeout"}'::jsonb, null, null, 1,
          '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z', 'manual', 'provider-a',
          null, 'required', null, null, null),
         ('tenant-a', 'crm', 'failed-key', 'failed', '{}'::jsonb,
          null, '{"message":"bad"}'::jsonb, null, null, 1,
          '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z', null, null,
          null, null, null, null, null),
         ('tenant-a', 'crm', 'progress-key', 'in_progress', '{}'::jsonb,
          null, null, 'worker', now() + interval '5 minutes', 1,
          '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z', null, null,
          null, null, null, null, null)`,
    );

    const scoped = await exportRestoreFences(database, { tenantIds: ["tenant-a"] });
    expect(scoped.schemaVersion).toBe("1.0");
    expect(scoped.revocations.map((entry) => entry.id)).toEqual(["rev-a"]);
    expect(scoped.toolEffects.map((entry) => `${entry.scope}/${entry.key}`).sort()).toEqual([
      "crm/completed-key",
      "crm/unknown-key",
    ]);
    expect(scoped.toolEffects.find((entry) => entry.key === "completed-key")).toMatchObject({
      status: "completed",
      providerKey: "provider-a",
      contract: "manual",
      receipt: { receiptId: "r-1" },
      output: { sent: true },
      attempts: 2,
      reconciliationState: "completed",
      resolutionNote: "verified by ops",
      resolvedBy: "operator-1",
      resolvedAt: "2026-01-04T00:00:00.000Z",
    });
    const all = await exportRestoreFences(database);
    expect(all.revocations.map((entry) => entry.id).sort()).toEqual(["rev-a", "rev-b"]);
    const empty = await exportRestoreFences(database, { tenantIds: [] });
    expect(empty.revocations).toEqual([]);
    expect(empty.toolEffects).toEqual([]);

    // Simulate a restore with stale target state: one missing effect, one
    // failed effect, and one terminal target effect that must not move back.
    await database.query(`delete from tool_effects`);
    await database.query(`delete from connection_revocations`);
    await database.query(
      `insert into tool_effects(tenant_id, scope, key, status, input, output, attempts)
       values
         ('tenant-a', 'crm', 'completed-key', 'failed', '{}'::jsonb, null, 1),
         ('tenant-a', 'crm', 'unknown-key', 'completed', '{"order":2}'::jsonb,
          '{"target":"newer"}'::jsonb, 5)`,
    );

    const dryRun = await applyRestoreFences(database, scoped, { dryRun: true });
    expect(dryRun.ok).toBe(true);
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.counts.revocations).toBe(1);
    expect(dryRun.counts.toolEffects).toBe(2);
    expect(dryRun.counts.updated).toBe(1);
    expect(dryRun.counts.skipped).toBe(1);
    expect(
      (await database.one<{ count: number }>(`select count(*)::int as count from connection_revocations`))?.count,
    ).toBe(0);
    expect(
      (await database.one<{ status: string }>(
        `select status from tool_effects where tenant_id = 'tenant-a' and scope = 'crm' and key = 'completed-key'`,
      ))?.status,
    ).toBe("failed");

    const applied = await applyRestoreFences(database, scoped);
    expect(applied.ok).toBe(true);
    expect(applied.dryRun).toBe(false);
    expect(applied.inserted).toBe(1); // revocation
    expect(applied.updated).toBe(1); // completed-key failed -> completed
    expect(applied.skipped).toBe(1); // unknown-key target terminal completed preserved
    expect(applied.revocations).toBe(1);
    expect(applied.toolEffects).toBe(2);
    expect(applied.workflowWaitResponses).toBe(0);

    const completed = await database.one<{
      status: string;
      output: Record<string, unknown>;
      error: unknown;
      receipt: Record<string, unknown>;
      provider_key: string;
      contract: string;
      reconciliation_state: string;
      resolution_note: string;
      resolved_by: string;
      attempts: number;
      created_at: Date;
      updated_at: Date;
    }>(
      `select status, output, error, receipt, provider_key, contract, reconciliation_state,
              resolution_note, resolved_by, attempts, created_at, updated_at
       from tool_effects
       where tenant_id = 'tenant-a' and scope = 'crm' and key = 'completed-key'`,
    );
    expect(completed).toMatchObject({
      status: "completed",
      output: { sent: true },
      error: null,
      receipt: { receiptId: "r-1" },
      provider_key: "provider-a",
      contract: "manual",
      reconciliation_state: "completed",
      resolution_note: "verified by ops",
      resolved_by: "operator-1",
      attempts: 2,
    });
    expect(completed?.created_at.toISOString()).toBe("2026-01-02T00:00:00.000Z");
    expect(completed?.updated_at.toISOString()).toBe("2026-01-03T00:00:00.000Z");

    // Target terminal unknown/completed effect must never be overwritten.
    const preserved = await database.one<{ status: string; output: Record<string, unknown>; attempts: number }>(
      `select status, output, attempts from tool_effects
       where tenant_id = 'tenant-a' and scope = 'crm' and key = 'unknown-key'`,
    );
    expect(preserved).toEqual({ status: "completed", output: { target: "newer" }, attempts: 5 });

    // Fresh target state for the verification happy path, tamper detection
    // and no-redelivery claims.
    await database.query(`delete from connection_revocations`);
    await database.query(`delete from tool_effects`);
    const cleanApply = await applyRestoreFences(database, scoped);
    expect(cleanApply.ok).toBe(true);
    const verified = await verifyRestoreFences(database, scoped);
    expect(verified).toEqual({ ok: true, violations: [] });

    // Completed effect is replayed from the ledger, not executed again; unknown
    // effect still requires reconciliation.
    const store = new PgToolEffectStore(database, "tenant-a", { owner: "restore-test" });
    const claim = await store.begin("crm", "completed-key", { order: 1 });
    expect(claim).toEqual({ state: "completed", output: { sent: true } });
    await expect(store.begin("crm", "unknown-key", { order: 2 })).rejects.toBeInstanceOf(
      ToolEffectReconciliationRequiredError,
    );

    await database.query(
      `update tool_effects
       set status = 'failed', output = '{"sent":false}'::jsonb, provider_key = 'other'
       where tenant_id = 'tenant-a' and scope = 'crm' and key = 'completed-key'`,
    );
    const tampered = await verifyRestoreFences(database, scoped);
    expect(tampered.ok).toBe(false);
    const kinds = tampered.violations.map((violation) => violation.kind);
    expect(kinds).toContain("tool_effect_status_mismatch");
    expect(kinds).toContain("tool_effect_provider_key_mismatch");
    expect(kinds).toContain("tool_effect_output_mismatch");
    for (const violation of tampered.violations) {
      expect(JSON.stringify(violation)).not.toContain("sent");
    }
  });

  it("applies idempotency and workflow wait response fences while preserving target conflicts", async () => {
    const database = db!;
    await insertTenant(database, "tenant-a");
    await seedDefaultScope(database, "tenant-a");
    await seedAgentVersion(database, { tenantId: "tenant-a", agentId: "agent-a", versionId: "version-a" });
    await seedRun(database, {
      tenantId: "tenant-a",
      runId: "run-a",
      sessionId: "session-a",
      agentId: "agent-a",
      versionId: "version-a",
    });

    await database.query(
      `insert into idempotency_receipts(
         tenant_id, principal_id, scope, key, request_hash, response_status,
         response_body, resource_id, created_at
       ) values
         ('tenant-a', 'principal-a', 'agent.create', 'key-1', 'hash-1', 201,
          '{"id":"agent-a"}'::jsonb, 'agent-a', '2026-01-05T00:00:00.000Z'),
         ('tenant-a', 'principal-a', 'agent.create', 'key-2', 'hash-2', 200,
          '{"id":"agent-b"}'::jsonb, 'agent-b', '2026-01-05T00:00:00.000Z')`,
    );
    await database.query(
      `insert into run_idempotency(tenant_id, scope, key, run_id, created_at)
       values ('tenant-a', 'session:session-a', 'run-key-1', 'run-a', '2026-01-05T00:00:00.000Z')`,
    );
    await seedWorkflowRun(database, { tenantId: "tenant-a", runId: "wf-run-1", status: "waiting" });
    await database.query(
      `insert into workflow_run_waits(id, tenant_id, run_id, step_id, op_key, kind, status, timeout_at)
       values ('wait-1', 'tenant-a', 'wf-run-1', 'ask', 'op-1', 'input', 'resolved', now() + interval '1 hour')`,
    );
    await database.query(
      `insert into workflow_outbox(id, tenant_id, run_id, kind, status)
       values ('outbox-1', 'tenant-a', 'wf-run-1', 'wait_response', 'done')`,
    );
    await database.query(
      `insert into workflow_wait_responses(
         id, tenant_id, run_id, wait_id, step_id, response, status, idempotency_key,
         outbox_id, created_by_principal_id, attempts, created_at, updated_at, delivered_at
       ) values (
         'resp-1', 'tenant-a', 'wf-run-1', 'wait-1', 'ask', '{"answer":"yes"}'::jsonb,
         'delivered', 'idem-1', 'outbox-1', 'principal-a', 1,
         '2026-01-06T00:00:00.000Z', '2026-01-06T00:00:01.000Z', '2026-01-06T00:00:01.000Z'
       )`,
    );

    const bundle = await exportRestoreFences(database, { tenantIds: ["tenant-a"] });
    expect(bundle.idempotencyReceipts).toHaveLength(2);
    expect(bundle.runIdempotency).toHaveLength(1);
    expect(bundle.workflowWaitResponses).toHaveLength(1);
    expect(bundle.workflowWaitResponses?.[0]).toMatchObject({
      id: "resp-1",
      status: "delivered",
      idempotencyKey: "idem-1",
      response: { answer: "yes" },
    });

    // Simulate restore: receipts and run key missing, wait response pending.
    await database.query(`delete from idempotency_receipts`);
    await database.query(`delete from run_idempotency`);
    await database.query(
      `update workflow_wait_responses
       set status = 'pending', response = '{}'::jsonb, delivered_at = null, attempts = 0
       where id = 'resp-1'`,
    );

    const applied = await applyRestoreFences(database, bundle);
    expect(applied.ok).toBe(true);
    expect(applied.inserted).toBe(3); // 2 receipts + 1 run idempotency
    expect(applied.updated).toBe(1); // wait response pending -> delivered
    expect(applied.idempotencyReceipts).toBe(2);
    expect(applied.runIdempotency).toBe(1);
    expect(applied.workflowWaitResponses).toBe(1);

    const verified = await verifyRestoreFences(database, bundle);
    expect(verified).toEqual({ ok: true, violations: [] });

    const waitResponse = await database.one<{
      status: string;
      response: Record<string, unknown>;
      attempts: number;
      idempotency_key: string;
      delivered_at: Date | null;
    }>(
      `select status, response, attempts, idempotency_key, delivered_at
       from workflow_wait_responses where id = 'resp-1'`,
    );
    expect(waitResponse).toMatchObject({
      status: "delivered",
      response: { answer: "yes" },
      attempts: 1,
      idempotency_key: "idem-1",
    });
    expect(waitResponse?.delivered_at?.toISOString()).toBe("2026-01-06T00:00:01.000Z");

    // Reapplying is a no-op and preserves target values.
    const replay = await applyRestoreFences(database, bundle);
    expect(replay.ok).toBe(true);
    expect(replay.inserted).toBe(0);
    expect(replay.updated).toBe(0);
    expect(replay.skipped).toBe(4);

    // Conflicting target receipt and wait response are preserved on conflict.
    await database.query(
      `update idempotency_receipts
       set request_hash = 'target-hash', response_body = '{"id":"target"}'::jsonb
       where tenant_id = 'tenant-a' and principal_id = 'principal-a' and scope = 'agent.create' and key = 'key-1'`,
    );
    await database.query(
      `update workflow_wait_responses
       set status = 'stale', response = '{"answer":"target"}'::jsonb
       where id = 'resp-1'`,
    );
    const conflictApply = await applyRestoreFences(database, bundle);
    expect(conflictApply.ok).toBe(true);
    expect(conflictApply.inserted).toBe(0);
    expect(conflictApply.updated).toBe(0);
    expect(conflictApply.skipped).toBe(4);
    const preservedReceipt = await database.one<{ request_hash: string; response_body: Record<string, unknown> }>(
      `select request_hash, response_body from idempotency_receipts
       where tenant_id = 'tenant-a' and principal_id = 'principal-a' and scope = 'agent.create' and key = 'key-1'`,
    );
    expect(preservedReceipt).toEqual({
      request_hash: "target-hash",
      response_body: { id: "target" },
    });
    const preservedWait = await database.one<{ status: string; response: Record<string, unknown> }>(
      `select status, response from workflow_wait_responses where id = 'resp-1'`,
    );
    expect(preservedWait).toEqual({ status: "stale", response: { answer: "target" } });
    const conflicts = await verifyRestoreFences(database, bundle);
    expect(conflicts.ok).toBe(false);
    expect(conflicts.violations.map((violation) => violation.kind)).toEqual(
      expect.arrayContaining([
        "idempotency_receipt_hash_mismatch",
        "idempotency_receipt_body_mismatch",
        "wait_response_payload_mismatch",
        "wait_response_status_mismatch",
      ]),
    );

    // Run idempotency target drift is a violation.
    await seedRun(database, {
      tenantId: "tenant-a",
      runId: "run-other",
      sessionId: "session-a",
      agentId: "agent-a",
      versionId: "version-a",
    });
    await database.query(
      `update run_idempotency set run_id = 'run-other'
       where tenant_id = 'tenant-a' and scope = 'session:session-a' and key = 'run-key-1'`,
    );
    const runViolations = await verifyRestoreFences(database, bundle);
    const runKinds = runViolations.violations.map((violation) => violation.kind);
    expect(runKinds).toContain("run_idempotency_mismatch");
  });

  it("fails unknown tenants atomically and never partially applies a bundle", async () => {
    const database = db!;
    await insertTenant(database, "tenant-a");
    const bundle: RestoreFenceBundle = {
      schemaVersion: "1.0",
      exportedAt: "2026-01-07T00:00:00.000Z",
      revocations: [
        {
          id: "rev-known",
          tenantId: "tenant-a",
          connectionKind: "http",
          nativeId: "http-known",
          reason: null,
          revokedBy: null,
          createdAt: "2026-01-07T00:00:00.000Z",
        },
        {
          id: "rev-unknown",
          tenantId: "tenant-missing",
          connectionKind: "http",
          nativeId: "http-unknown",
          reason: null,
          revokedBy: null,
          createdAt: "2026-01-07T00:00:00.000Z",
        },
      ],
      toolEffects: [],
      idempotencyReceipts: [],
      runIdempotency: [],
      workflowWaitResponses: [],
    };
    const failed = await applyRestoreFences(database, bundle);
    expect(failed.ok).toBe(false);
    expect(failed.counts.inserted).toBe(0);
    expect(failed.violations).toEqual([
      {
        kind: "unknown_tenant",
        id: "tenant-missing",
        message: "bundle references a tenant that does not exist in the target database",
      },
    ]);
    const revocations = await database.query(`select id from connection_revocations`);
    expect(revocations).toEqual([]);

    const invalidSchema = await applyRestoreFences(database, {
      ...bundle,
      schemaVersion: "2.0",
    } as unknown as RestoreFenceBundle);
    expect(invalidSchema.ok).toBe(false);
    expect(invalidSchema.violations.some((violation) => violation.kind === "invalid_schema_version")).toBe(true);
    expect(await database.query(`select id from connection_revocations`)).toEqual([]);

    const missingSections = await applyRestoreFences(database, {
      schemaVersion: "1.0",
      exportedAt: "2026-01-07T00:00:00.000Z",
    } as unknown as RestoreFenceBundle);
    expect(missingSections.ok).toBe(false);
    expect(missingSections.violations.length).toBeGreaterThan(0);
  });

  it("validates a clean restored state and reports scope, binding, wait, effect and revocation hazards", async () => {
    const database = db!;
    await insertTenant(database, "tenant-a");
    await runScopeBackfill(database);

    const clean = await validateRestoredState(database, { tenantId: "tenant-a" });
    expect(clean.ok).toBe(true);
    expect(clean.scopeBackfill.ok).toBe(true);
    expect(clean.scopeBackfill.unscoped).toEqual({
      agents: 0,
      deployments: 0,
      tools: 0,
      knowledge_bases: 0,
      mcp_connections: 0,
      sessions: 0,
      runs: 0,
    });
    expect(clean.scopeBackfill.checkpoints.length).toBeGreaterThan(0);
    expect(clean.scopeBackfill.checkpoints.every((checkpoint) => checkpoint.completed)).toBe(true);
    expect(clean.bindingSnapshots.ok).toBe(true);
    expect(clean.outstandingWaits.ok).toBe(true);
    expect(clean.effectReceipts.ok).toBe(true);
    expect(clean.revocations.ok).toBe(true);

    await seedDefaultScope(database, "tenant-b");
    await insertTenant(database, "tenant-c"); // no defaults, no checkpoint coverage

    // Scope hazards: unscoped resource, mismatch row, incomplete checkpoint.
    await database.query(
      `insert into agents(id, tenant_id, name) values ('unscoped-agent', 'tenant-a', 'unscoped')`,
    );
    await database.query(
      `insert into scope_backfill_mismatches(checkpoint_name, resource_type, resource_id, tenant_id, reason)
       values ('default', 'agent', 'unscoped-agent', 'tenant-a', 'incomplete_scope')`,
    );
    await database.query(
      `insert into scope_backfill_checkpoints(name, completed_at) values ('partial', null)`,
    );

    // Binding snapshot / pointer / deployment history / workflow digest hazards.
    await seedAgentVersion(database, { tenantId: "tenant-a", agentId: "agent-a", versionId: "version-a" });
    await seedAgentVersion(database, { tenantId: "tenant-a", agentId: "agent-b", versionId: "version-b" });
    const projectId = defaultScopeIds("tenant-a").projectId;
    const environmentId = defaultScopeIds("tenant-a").environmentId;
    await database.query(
      `update agents set project_id = $1, environment_id = $2 where id in ('agent-a', 'agent-b')`,
      [projectId, environmentId],
    );
    await database.query(
      `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
       values
         ('deploy-a', 'tenant-a', 'agent-a', 'version-a', 'deploy-a', $1, $2),
         ('deploy-b', 'tenant-a', 'agent-b', 'version-b', 'deploy-b', $1, $2)`,
      [projectId, environmentId],
    );
    await database.query(
      `insert into environment_pointers(id, tenant_id, project_id, environment_id, agent_id, deployment_id)
       values ('pointer-a', 'tenant-a', $1, $2, 'agent-a', 'deploy-b')`,
      [projectId, environmentId],
    );
    await database.query(
      `insert into release_evidence(
         id, tenant_id, project_id, environment_id, agent_id, definition_digest, suite_id,
         tested_at, verdict, binding_snapshot
       ) values
         ('evidence-bad', 'tenant-a', $1, $2, 'agent-a', 'digest', 'suite-1',
          now(), 'passed', '{}'::jsonb),
         ('evidence-good', 'tenant-a', $1, $2, 'agent-a', 'digest', 'suite-1',
          now(), 'passed', '{"fingerprint":"fp-good"}'::jsonb)`,
      [projectId, environmentId],
    );
    await database.query(
      `insert into evaluation_runs(
         id, tenant_id, project_id, environment_id, suite_id, suite_revision, suite_digest,
         payload_hash, mode, binding_snapshot
       ) values
         ('eval-bad', 'tenant-a', $1, $2, 'suite-1', 1, 'digest', 'payload', 'mock', '{}'::jsonb),
         ('eval-good', 'tenant-a', $1, $2, 'suite-1', 1, 'digest', 'payload', 'mock',
          '{"fingerprint":"fp-eval"}'::jsonb)`,
      [projectId, environmentId],
    );
    await database.query(
      `insert into deployment_history(
         id, tenant_id, agent_id, deployment_id, previous_deployment_id, action
       ) values
         ('history-orphan', 'tenant-b', 'agent-a', 'deploy-a', null, 'activated')`,
    );
    await database.query(
      `insert into workflows(id, tenant_id, name) values ('wf-1', 'tenant-a', 'workflow')`,
    );
    await database.query(
      `insert into workflow_revisions(id, workflow_id, tenant_id, revision, status, definition, digest)
       values ('wf-rev-1', 'wf-1', 'tenant-a', 1, 'published', '{}'::jsonb, 'digest-a')`,
    );
    await seedWorkflowRun(database, {
      tenantId: "tenant-a",
      runId: "wf-run-mismatch",
      status: "running",
      workflowDigest: "digest-b",
    });

    // Outstanding wait/approval/interaction hazards.
    await seedWorkflowRun(database, { tenantId: "tenant-a", runId: "wf-run-waiting", status: "waiting" });
    await database.query(
      `insert into workflow_run_waits(id, tenant_id, run_id, step_id, op_key, kind, status, timeout_at)
       values
         ('wait-orphan', 'tenant-b', 'wf-run-waiting', 'step', 'op-1', 'input', 'pending', now() + interval '1 hour'),
         ('wait-pending', 'tenant-a', 'wf-run-waiting', 'step-2', 'op-2', 'input', 'pending', now() + interval '1 hour')`,
    );
    await database.query(
      `update workflow_runs set current_wait_id = null where id = 'wf-run-waiting'`,
    );
    await database.query(
      `insert into workflow_action_approvals(
         id, tenant_id, run_id, workflow_id, workflow_revision, step_id, operation,
         action_digest, expires_at, status
       ) values (
         'approval-orphan', 'tenant-b', 'wf-run-waiting', 'wf-1', 1, 'step-2',
         'tool.call', 'action-digest', now() + interval '1 hour', 'pending'
       )`,
    );
    await database.query(
      `insert into workflow_outbox(id, tenant_id, run_id, kind, status)
       values ('outbox-done', 'tenant-a', 'wf-run-waiting', 'wait_response', 'done')`,
    );
    await seedWorkflowRun(database, {
      tenantId: "tenant-a",
      runId: "wf-run-response",
      status: "waiting",
      currentWaitId: "wait-response",
    });
    await database.query(
      `insert into workflow_run_waits(id, tenant_id, run_id, step_id, op_key, kind, status, timeout_at)
       values ('wait-response', 'tenant-a', 'wf-run-response', 's', 'op-r', 'input', 'pending', now() + interval '1 hour')`,
    );
    await database.query(
      `insert into workflow_wait_responses(
         id, tenant_id, run_id, wait_id, step_id, response, status, outbox_id
       ) values (
         'resp-inconsistent', 'tenant-a', 'wf-run-response', 'wait-response', 's',
         '{}'::jsonb, 'pending', 'outbox-done'
       )`,
    );

    await seedRun(database, {
      tenantId: "tenant-a",
      runId: "run-a",
      sessionId: "session-a",
      agentId: "agent-a",
      versionId: "version-a",
    });
    await database.query(
      `insert into approval_requests(
         id, tenant_id, run_id, request_id, call_id, tool_name, source, risk,
         fingerprint, reason, policy_mode, status, expires_at
       ) values (
         'req-orphan', 'tenant-b', 'run-a', 'req-1', 'call-1', 'tool', 'test', 'low',
         'fp', 'reason', 'ask', 'pending', now() + interval '1 hour'
       )`,
    );
    await database.query(
      `insert into interaction_requests(
         id, tenant_id, session_id, run_id, principal_id, status
       ) values (
         'interaction-orphan', 'tenant-b', 'session-a', 'run-a', 'principal-b', 'pending'
       )`,
    );

    // Effect receipt state: completed, unknown and stale in_progress.
    await database.query(
      `insert into tool_effects(tenant_id, scope, key, status, output, lease_expires_at)
       values
         ('tenant-a', 'scope', 'completed', 'completed', '{"ok":true}'::jsonb, null),
         ('tenant-a', 'scope', 'unknown', 'unknown', null, null),
         ('tenant-a', 'scope', 'stale', 'in_progress', null, now() - interval '1 hour')`,
    );

    // Revocation hazards across all five connection kinds.
    await database.query(
      `insert into connection_revocations(id, tenant_id, connection_kind, native_id, created_at)
       values
         ('rev-provider', 'tenant-a', 'provider', 'default', now()),
         ('rev-web-search', 'tenant-a', 'web-search', 'tavily', now()),
         ('rev-secret-ref', 'tenant-a', 'secret-ref', 'secret-a', now()),
         ('rev-http', 'tenant-a', 'http', 'http-a', now()),
         ('rev-mcp', 'tenant-a', 'mcp', 'mcp-a', now())`,
    );
    await database.query(
      `insert into provider_credentials(tenant_id, provider, base_url, model, encrypted_api_key)
       values ('tenant-a', 'openai', 'https://api.openai.com', 'm', 'encrypted')`,
    );
    await database.query(
      `insert into web_search_credentials(tenant_id, provider, encrypted_api_key)
       values ('tenant-a', 'tavily', 'encrypted')`,
    );
    await database.query(
      `insert into secret_refs(id, tenant_id, name, provider, reference)
       values ('secret-a', 'tenant-a', 'secret-name', 'env', 'ENV_SECRET')`,
    );
    await database.query(
      `insert into http_connections(id, tenant_id, name, base_url, auth_secret_ref_id, status)
       values ('http-a', 'tenant-a', 'http-name', 'https://example.test', 'secret-a', 'available')`,
    );
    await database.query(
      `insert into mcp_connections(
         id, tenant_id, name, server_url, auth_type, encrypted_credentials, status
       ) values (
         'mcp-a', 'tenant-a', 'mcp-name', 'https://mcp.example.test', 'bearer',
         'encrypted', 'connected'
       )`,
    );

    const report = await validateRestoredState(database);
    expect(report.ok).toBe(false);
    expect(report.scopeBackfill.ok).toBe(false);
    expect(report.scopeBackfill.unscoped.agents).toBe(1);
    expect(report.scopeBackfill.unresolvedMismatches).toBe(1);
    expect(report.scopeBackfill.checkpoints.some((entry) => entry.name === "partial" && !entry.completed)).toBe(
      true,
    );
    expect(report.scopeBackfill.issues.map((issue) => issue.kind)).toEqual(
      expect.arrayContaining([
        "unscoped_resources",
        "scope_backfill_mismatch",
        "scope_backfill_incomplete",
      ]),
    );

    expect(report.bindingSnapshots.ok).toBe(false);
    expect(report.bindingSnapshots.releaseEvidence.invalidIds).toEqual(["evidence-bad"]);
    expect(report.bindingSnapshots.evaluationRuns.invalidIds).toEqual(["eval-bad"]);
    expect(report.bindingSnapshots.environmentPointers.deploymentMismatch).toBe(1);
    expect(report.bindingSnapshots.deploymentHistoryOrphans).toBe(1);
    expect(report.bindingSnapshots.workflowDigestMismatches).toBe(1);
    expect(report.bindingSnapshots.issues.map((issue) => issue.kind)).toEqual(
      expect.arrayContaining([
        "invalid_binding_snapshot",
        "environment_pointer_deployment_mismatch",
        "deployment_history_orphan",
        "workflow_digest_mismatch",
      ]),
    );

    expect(report.outstandingWaits.ok).toBe(false);
    expect(report.outstandingWaits.orphans.workflowRunWaits).toBe(1);
    expect(report.outstandingWaits.orphans.workflowActionApprovals).toBe(1);
    expect(report.outstandingWaits.orphans.approvalRequests).toBe(1);
    expect(report.outstandingWaits.orphans.interactionRequests).toBe(1);
    expect(report.outstandingWaits.workflowRunsWaitingMissingCurrentWait).toBe(1);
    expect(report.outstandingWaits.inconsistentWaitResponses).toBe(1);
    expect(report.outstandingWaits.issues.map((issue) => issue.kind)).toEqual(
      expect.arrayContaining([
        "orphan_workflow_run_wait",
        "orphan_workflow_action_approval",
        "orphan_approval_request",
        "orphan_interaction_request",
        "workflow_run_waiting_missing_current_wait",
        "inconsistent_workflow_wait_response",
      ]),
    );

    expect(report.effectReceipts.ok).toBe(false);
    expect(report.effectReceipts.completed).toBe(1);
    expect(report.effectReceipts.unknown).toBe(1);
    expect(report.effectReceipts.staleInProgress).toBe(1);
    expect(report.effectReceipts.issues[0]).toMatchObject({
      kind: "stale_tool_effect_in_progress",
      id: "tenant-a:scope:stale",
    });

    expect(report.revocations.ok).toBe(false);
    expect(report.revocations.activeCredentialMatches).toBe(5);
    expect(report.revocations.byConnectionKind).toEqual({
      provider: 1,
      "web-search": 1,
      "secret-ref": 1,
      http: 1,
      mcp: 1,
    });
    expect(report.revocations.issues).toHaveLength(5);
    expect(report.issues.length).toBeGreaterThan(0);

    // Tenant filtering isolates validation findings.
    const tenantB = await validateRestoredState(database, { tenantId: "tenant-b" });
    expect(tenantB.revocations.activeCredentialMatches).toBe(0);
    expect(tenantB.bindingSnapshots.releaseEvidence.invalidIds).toEqual([]);
    expect(tenantB.outstandingWaits.orphans.approvalRequests).toBe(1);

    // Missing default scope rows are found on an unfiltered validation pass.
    await insertTenant(database, "tenant-d");
    await database.query(
      `insert into projects(id, tenant_id, name, is_default)
       values ('project-tenant-d', 'tenant-d', 'Default', true)`,
    );
    const unfiltered = await validateRestoredState(database);
    expect(unfiltered.scopeBackfill.missingDefaultProjects).toContain("tenant-c");
    expect(unfiltered.scopeBackfill.missingDefaultEnvironments).toContainEqual({
      tenantId: "tenant-d",
      projectId: "project-tenant-d",
    });
  });
});
