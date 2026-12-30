import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { LocalRunExecutor } from "../packages/core/src/executor.js";
import { PgSessionTranscriptStore } from "../packages/core/src/session-transcript.js";
import { WorkerCrashError } from "../packages/core/src/run-executor.js";
import { LocalWorker } from "../apps/worker/src/worker.js";
import { EngineReconciler, type EngineExecutionReader } from "../packages/core/src/engine-reconciler.js";
import {
  listPublicRunEvents,
  recoverPendingChannelTranscripts,
} from "../packages/core/src/channels/index.js";
import type { ServerConfig } from "../packages/core/src/config.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for channel recovery tests");

let db: Database;

const config: ServerConfig = {
  port: 0,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-a",
  principalId: "principal-a",
  executionMode: "queue",
  model: { apiKey: "", model: "scripted" },
  workerId: "channel-recovery-worker",
  rateLimitPerMinute: 1000,
};

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  await resetDatabase(db);
});

afterAll(async () => {
  if (db) await db.pool.end();
});

interface SeedOptions {
  status?: string;
  sessionDeleted?: boolean;
  jobStatus?: string | null;
}

async function seedChannelRun(options: SeedOptions = {}) {
  const agentId = randomUUID();
  const versionId = randomUUID();
  const deploymentId = randomUUID();
  const sessionId = randomUUID();
  const runId = randomUUID();
  const channelId = `chan_${randomUUID().slice(0, 8)}`;
  const conversationId = `conv_${randomUUID().slice(0, 8)}`;
  await db.query(
    `insert into tenants(id, name) values ('tenant-a', 'Tenant A') on conflict (id) do nothing`,
  );
  await db.query(
    `insert into principals(id, tenant_id, name) values ('principal-a', 'tenant-a', 'Principal A')
     on conflict (id) do nothing`,
  );
  await db.query(
    `insert into agents(id, tenant_id, name) values ($1, 'tenant-a', 'channel-recovery-agent')`,
    [agentId],
  );
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash)
     values ($1, $2, 1, $3::jsonb, 'hash')`,
    [versionId, agentId, JSON.stringify({ instructions: "Work.", model: { model: "scripted" } })],
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name)
     values ($1, 'tenant-a', $2, $3, 'default')`,
    [deploymentId, agentId, versionId],
  );
  await db.query(
    `insert into sessions(
       session_id, tenant_id, kind, visibility, root_session_id, deployment_id,
       active_agent_id, origin, descriptor, deleted_at
     ) values (
       $1, 'tenant-a', 'root', 'user', $1, $2, $3, 'channel',
       jsonb_build_object('sessionId', $1::text, 'agentId', $3::text, 'status', 'idle'),
       null
     )`,
    [sessionId, deploymentId, agentId],
  );
  await db.query(
    `insert into agent_channels(
       id, tenant_id, agent_id, kind, name, status, public_key, revision, config_json
     ) values ($1, 'tenant-a', $2, 'website', 'Website', 'active', $3, 1, '{}'::jsonb)`,
    [channelId, agentId, `pk_${channelId}`],
  );
  await db.query(
    `insert into channel_conversations(id, tenant_id, channel_id, external_peer_id, session_id, status)
     values ($1, 'tenant-a', $2, 'visitor-1', $3, 'active')`,
    [conversationId, channelId, sessionId],
  );
  await db.query(
    `insert into runs(
       id, tenant_id, principal_id, session_id, agent_id, agent_version_id,
       status, input, base_sequence, mode, deployment_id, agent_version, version_source
     ) values (
       $1, 'tenant-a', $2, $3, $4, $5, $6, $7::jsonb, 1, 'live', $8, 1, 'active'
     )`,
    [
      runId,
      `channel-execution:${channelId}`,
      sessionId,
      agentId,
      versionId,
      options.status ?? "accepted",
      JSON.stringify({ prompt: "hello channel" }),
      deploymentId,
    ],
  );
  const transcript = new PgSessionTranscriptStore(db, "tenant-a");
  await db.tx(async (client) => {
    await transcript.appendUserPrompt(client, {
      sessionId,
      runId,
      messageId: `message:${runId}:user`,
      content: "hello channel",
      agentId,
    });
  });
  if (options.sessionDeleted) {
    await db.query(`update sessions set deleted_at = now() where session_id = $1`, [sessionId]);
  }
  if (options.jobStatus !== null) {
    await db.query(
      `insert into outbox_jobs(tenant_id, run_id, status)
       values ('tenant-a', $1, $2)`,
      [runId, options.jobStatus ?? "pending"],
    );
  }
  return { runId, sessionId, channelId };
}

async function assistantTranscript(runId: string) {
  return db.query<{ content: string; sequence: string }>(
    `select payload->>'content' as content, sequence::text as sequence
     from session_transcript
     where run_id = $1 and role = 'assistant'
     order by sequence asc`,
    [runId],
  );
}

describe("channel completion transcript recovery", () => {
  it("recovers a crash between outcome and transcript without rerunning the model", async () => {
    const { runId, sessionId, channelId } = await seedChannelRun();
    const model = createScriptedModelAdapter([{ content: "crashed answer" }]);
    const executor = new LocalRunExecutor({
      db,
      config,
      modelFactory: () => model,
    });

    const originalCommit = PgSessionTranscriptStore.prototype.commitMessages;
    let crashed = false;
    PgSessionTranscriptStore.prototype.commitMessages = async function (client, params) {
      if (!crashed && params.runId === runId && params.messages.some((message) => message.role === "assistant")) {
        crashed = true;
        throw new WorkerCrashError();
      }
      return originalCommit.call(this, client, params);
    };
    try {
      await expect(executor.executeRun(runId)).rejects.toBeInstanceOf(WorkerCrashError);
    } finally {
      PgSessionTranscriptStore.prototype.commitMessages = originalCommit;
    }
    expect(crashed).toBe(true);
    expect(model.calls).toHaveLength(1);

    const persisted = await db.one<{
      status: string;
      output: { output: string; status: string };
      state: { messages: unknown[] };
      committed_sequence: string | null;
    }>(
      `select status, output, state, committed_sequence from runs where id = $1`,
      [runId],
    );
    expect(persisted).toMatchObject({
      status: "completed",
      output: { status: "Completed", output: "crashed answer" },
      committed_sequence: null,
    });
    expect(Array.isArray(persisted?.state.messages)).toBe(true);
    expect(await assistantTranscript(runId)).toHaveLength(0);

    await db.query(
      `insert into run_events(tenant_id, run_id, session_id, type, data)
       values ('tenant-a', $1, $2, 'run.completed', $3::jsonb)`,
      [runId, sessionId, JSON.stringify({ runId, finishReason: "stop" })],
    );
    const hidden = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId,
      runId,
    });
    expect(hidden.events.map((event) => event.type)).not.toContain("run.completed");

    // Retry through the executor recovers from persisted output/state only.
    await executor.executeRun(runId);
    expect(model.calls).toHaveLength(1);
    const rows = await assistantTranscript(runId);
    expect(rows.map((row) => row.content)).toEqual(["crashed answer"]);
    const recovered = await db.one<{ committed_sequence: string }>(
      `select committed_sequence::text as committed_sequence from runs where id = $1`,
      [runId],
    );
    expect(recovered?.committed_sequence).toBe(rows[0]?.sequence);
    const visible = await listPublicRunEvents(db, {
      tenantId: "tenant-a",
      sessionId,
      runId,
    });
    expect(visible.events.map((event) => event.type)).toContain("run.completed");

    // A second recovery is a no-op: no duplicate transcript rows, same marker.
    await executor.executeRun(runId);
    expect(await recoverPendingChannelTranscripts(db)).toBe(0);
    const afterSecond = await assistantTranscript(runId);
    expect(afterSecond).toEqual(rows);
    const markerAfterSecond = await db.one<{ committed_sequence: string }>(
      `select committed_sequence::text as committed_sequence from runs where id = $1`,
      [runId],
    );
    expect(markerAfterSecond?.committed_sequence).toBe(recovered?.committed_sequence);
    expect(model.calls).toHaveLength(1);
    expect(channelId).toBeTruthy();
  });

  it("periodically recovers stalled channel runs in local workers and the engine reconciler", async () => {
    const local = await seedChannelRun({ jobStatus: "done" });
    const localModel = createScriptedModelAdapter([{ content: "stalled engine answer" }]);
    const executor = new LocalRunExecutor({ db, config, modelFactory: () => localModel });
    const crashCommit = PgSessionTranscriptStore.prototype.commitMessages;
    let first = true;
    PgSessionTranscriptStore.prototype.commitMessages = async function (client, params) {
      if (first && params.runId === local.runId) {
        first = false;
        throw new WorkerCrashError();
      }
      return crashCommit.call(this, client, params);
    };
    try {
      await expect(executor.executeRun(local.runId)).rejects.toBeInstanceOf(WorkerCrashError);
    } finally {
      PgSessionTranscriptStore.prototype.commitMessages = crashCommit;
    }
    expect(
      (await db.one<{ committed_sequence: string | null }>(
        `select committed_sequence from runs where id = $1`,
        [local.runId],
      ))?.committed_sequence,
    ).toBeNull();

    const worker = new LocalWorker(db, executor, "periodic-recovery-worker");
    expect(await worker.runOnce()).toBe(true);
    expect((await assistantTranscript(local.runId)).map((row) => row.content)).toEqual([
      "stalled engine answer",
    ]);
    expect(localModel.calls).toHaveLength(1);

    const engine = await seedChannelRun({ jobStatus: "done" });
    await db.query(
      `update runs set status = 'completed', output = $2::jsonb, state = $3::jsonb where id = $1`,
      [
        engine.runId,
        JSON.stringify({
          status: "Completed",
          runId: engine.runId,
          output: "reconciled answer",
          finishReason: "stop",
          counters: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0 },
        }),
        JSON.stringify({
          schemaVersion: 2,
          runId: engine.runId,
          status: "Completed",
          turn: 1,
          messages: [
            { id: `message:${engine.runId}:user`, role: "user", content: "hello channel" },
            {
              id: `message:${engine.runId}:assistant`,
              role: "assistant",
              content: "reconciled answer",
            },
          ],
          counters: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0 },
          createdAtMs: 1,
        }),
      ],
    );
    const reader: EngineExecutionReader = { get: async () => ({ status: "running" }) };
    const reconciler = new EngineReconciler(db, reader);
    expect(await reconciler.runOnce()).toBe(1);
    expect((await assistantTranscript(engine.runId)).map((row) => row.content)).toEqual([
      "reconciled answer",
    ]);
    expect(await reconciler.runOnce()).toBe(0);
    expect(await assistantTranscript(engine.runId)).toHaveLength(1);
  });

  it("never resurrects cancelled runs or deleted sessions", async () => {
    const cancelled = await seedChannelRun({ status: "cancelled", jobStatus: "done" });
    const deleted = await seedChannelRun({ sessionDeleted: true, jobStatus: "done" });
    const completed = await seedChannelRun({ jobStatus: "done" });

    const output = (runId: string, text: string) => ({
      status: "Completed",
      runId,
      output: text,
      finishReason: "stop",
      counters: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0 },
    });
    const state = (runId: string, text: string) => ({
      schemaVersion: 2,
      runId,
      status: "Completed",
      turn: 1,
      messages: [
        { id: `message:${runId}:user`, role: "user", content: "hello channel" },
        { id: `message:${runId}:assistant`, role: "assistant", content: text },
      ],
      counters: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0 },
      createdAtMs: 1,
    });
    await db.query(
      `update runs set status = 'cancelled', output = $2::jsonb, state = $3::jsonb where id = $1`,
      [
        cancelled.runId,
        JSON.stringify(output(cancelled.runId, "cancelled answer")),
        JSON.stringify(state(cancelled.runId, "cancelled answer")),
      ],
    );
    await db.query(
      `update runs set status = 'completed', output = $2::jsonb, state = $3::jsonb where id = $1`,
      [deleted.runId, JSON.stringify(output(deleted.runId, "deleted answer")), JSON.stringify(state(deleted.runId, "deleted answer"))],
    );
    await db.query(
      `update runs set status = 'completed', output = $2::jsonb, state = $3::jsonb where id = $1`,
      [completed.runId, JSON.stringify(output(completed.runId, "live answer")), JSON.stringify(state(completed.runId, "live answer"))],
    );

    expect(await recoverPendingChannelTranscripts(db)).toBe(1);
    expect(await recoverPendingChannelTranscripts(db)).toBe(0);

    expect(await assistantTranscript(cancelled.runId)).toHaveLength(0);
    expect(
      (await db.one<{ committed_sequence: string | null }>(
        `select committed_sequence from runs where id = $1`,
        [cancelled.runId],
      ))?.committed_sequence,
    ).toBeNull();
    expect(await assistantTranscript(deleted.runId)).toHaveLength(0);
    expect(
      (await db.one<{ committed_sequence: string | null }>(
        `select committed_sequence from runs where id = $1`,
        [deleted.runId],
      ))?.committed_sequence,
    ).toBeNull();
    expect(
      (await db.one<{ committed_sequence: string | null }>(
        `select committed_sequence from runs where id = $1`,
        [completed.runId],
      ))?.committed_sequence,
    ).not.toBeNull();
    expect((await assistantTranscript(completed.runId)).map((row) => row.content)).toEqual([
      "live answer",
    ]);
  });
});
