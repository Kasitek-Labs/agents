import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createScriptedModelAdapter } from "@kasitek/runtime";
import {
  ChannelAdapterError,
  channelReplyDeliveryKey,
  createChannelDeliveryRuntime,
  dispatchDueChannelOutboundDeliveries,
  enqueueChannelOutbound,
  processDueChannelInboundEvents,
  recordVerifiedInboundEvent,
  runChannelDeliveryTick,
  type ChannelOutboundSend,
  type ChannelOutboundSendInput,
} from "../packages/core/src/channels/index.js";
import { defaultChannelUsageLimits } from "../packages/core/src/channels/contracts.js";
import { channelChatOwner } from "../packages/core/src/chat.js";
import { encryptUiSecret } from "../packages/core/src/ui-auth.js";
import { LocalWorker } from "../apps/worker/src/worker.js";
import { LocalRunExecutor } from "../packages/core/src/executor.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for channel delivery tests");

const SECRETS_KEY = "channel-delivery-test-secrets-key";
const BOT_TOKEN = "12345:abcdefghij";
const BOT_ID = "12345";
const PEER_ID = "777";

let db: Database;

async function seedWorkspace() {
  await db.query(`insert into tenants(id, name) values ('tenant-a', 'Tenant A')`);
  await db.query(`insert into projects(id, tenant_id, name) values ('project-a', 'tenant-a', 'Project A')`);
  await db.query(
    `insert into environments(id, tenant_id, project_id, name) values ('env-a', 'tenant-a', 'project-a', 'Live')`,
  );
  await db.query(
    `insert into agents(id, tenant_id, name, project_id, environment_id)
     values ('agent-a', 'tenant-a', 'Support agent', 'project-a', 'env-a')`,
  );
  await db.query(
    `insert into agent_versions(id, agent_id, version, config, config_hash, published)
     values ('version-a', 'agent-a', 1,
             '{"instructions":"help","model":{"model":"scripted"}}'::jsonb, 'hash-a', true)`,
  );
  await db.query(
    `insert into deployments(id, tenant_id, agent_id, version_id, name, project_id, environment_id)
     values ('deployment-a', 'tenant-a', 'agent-a', 'version-a', 'Live', 'project-a', 'env-a')`,
  );
  await db.query(
    `insert into environment_pointers(
       id, tenant_id, project_id, environment_id, agent_id, deployment_id, revision
     ) values ('pointer-a', 'tenant-a', 'project-a', 'env-a', 'agent-a', 'deployment-a', 1)`,
  );
}

async function seedChannel(
  options: {
    kind?: "telegram" | "whatsapp" | "facebook" | "instagram";
    status?: "active" | "paused";
    limits?: Partial<typeof defaultChannelUsageLimits>;
    credentials?: Record<string, string> | null;
    routing?: Record<string, unknown> | null;
  } = {},
): Promise<string> {
  const id = `chan_${randomUUID().replace(/-/g, "")}`;
  const kind = options.kind ?? "telegram";
  const routing =
    options.routing === null
      ? undefined
      : options.routing ??
        (kind === "telegram"
          ? { kind: "telegram", botId: BOT_ID }
          : kind === "whatsapp"
            ? { kind: "whatsapp", phoneNumberId: BOT_ID, apiVersion: "v23.0" }
            : { kind, pageId: BOT_ID });
  const credentials =
    options.credentials === undefined
      ? { botToken: BOT_TOKEN, accessToken: "access-token-12345678" }
      : options.credentials;
  const credentialsEncrypted =
    credentials === null
      ? null
      : encryptUiSecret(SECRETS_KEY, JSON.stringify(credentials));
  const config = {
    allowedOrigins: [],
    limits: { ...defaultChannelUsageLimits, ...(options.limits ?? {}) },
    ...(routing ? { routing } : {}),
  };
  await db.query(
    `insert into agent_channels(
       id, tenant_id, project_id, environment_id, agent_id, kind, name, status,
       public_key, revision, config_json, credentials_encrypted, webhook_secret_hash
     ) values ($1, 'tenant-a', 'project-a', 'env-a', 'agent-a', $2, 'Delivery', $3,
               $4, 1, $5::jsonb, $6, null)`,
    [
      id,
      kind,
      options.status ?? "active",
      `wk_${randomUUID().replace(/-/g, "")}`,
      JSON.stringify(config),
      credentialsEncrypted,
    ],
  );
  return id;
}

async function seedConversation(
  channelId: string,
  options: { peer?: string; status?: "active" | "paused_handoff" } = {},
): Promise<{ conversationId: string; sessionId: string }> {
  const conversationId = `cc_${randomUUID().replace(/-/g, "")}`;
  const sessionId = randomUUID();
  const peer = options.peer ?? PEER_ID;
  await db.query(
    `insert into sessions(
       session_id, tenant_id, kind, visibility, root_session_id, active_agent_id,
       origin, descriptor, deployment_id
     ) values ($1, 'tenant-a', 'root', 'user', $1, 'agent-a', 'channel', '{}'::jsonb, 'deployment-a')`,
    [sessionId],
  );
  await db.query(
    `insert into channel_conversations(
       id, tenant_id, channel_id, external_peer_id, session_id, status
     ) values ($1, 'tenant-a', $2, $3, $4, $5)`,
    [conversationId, channelId, peer, sessionId, options.status ?? "active"],
  );
  return { conversationId, sessionId };
}

function telegramEvent(
  channelId: string,
  eventId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    channelId,
    kind: "message",
    assetId: BOT_ID,
    eventId,
    externalConversationId: PEER_ID,
    senderId: PEER_ID,
    providerMessageId: `msg-${eventId}`,
    occurredAt: new Date().toISOString(),
    text: `hello ${eventId}`,
    attachments: [],
    echo: false,
    ...overrides,
  };
}

async function outboundRow(deliveryKey: string) {
  return db.one<{
    id: string;
    status: string;
    attempts: number;
    provider_message_id: string | null;
    delivery_key: string;
    payload: Record<string, unknown>;
    error_code: string | null;
    next_attempt_at: Date;
    delivered_at: Date | null;
    read_at: Date | null;
    sent_at: Date | null;
    failed_at: Date | null;
  }>(
    `select * from channel_delivery_events
     where direction = 'outbound' and delivery_key = $1`,
    [deliveryKey],
  );
}

beforeAll(async () => {
  db = createDatabase(databaseUrl, 4);
  await migrate(db);
});

beforeEach(async () => {
  await resetDatabase(db);
  await seedWorkspace();
});

afterAll(async () => {
  await db?.pool.end();
});

describe("durable channel inbound receipt", () => {
  it("persists verified events atomically, deduplicates per channel and skips echoes", async () => {
    const channelId = await seedChannel();
    const input = telegramEvent(channelId, "evt-1") as never;
    const first = await recordVerifiedInboundEvent(db, input);
    expect(first.created).toBe(true);
    expect(first.duplicate).toBe(false);
    expect(first.event).toMatchObject({
      channelId,
      direction: "inbound",
      eventKind: "message",
      externalEventId: "evt-1",
      status: "pending",
      runId: null,
      externalPeerId: PEER_ID,
      providerAssetId: BOT_ID,
      providerMessageId: "msg-evt-1",
    });

    const duplicate = await recordVerifiedInboundEvent(db, input);
    expect(duplicate.created).toBe(false);
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.event.id).toBe(first.event.id);
    const count = await db.one<{ count: string }>(
      `select count(*)::text as count from channel_delivery_events
       where channel_id = $1 and direction = 'inbound'`,
      [channelId],
    );
    expect(count?.count).toBe("1");

    // The event wrapper form is accepted too and uses the same dedupe key.
    const { channelId: _eventChannelId, ...wrappedEvent } = telegramEvent(channelId, "evt-1");
    void _eventChannelId;
    const wrapperDuplicate = await recordVerifiedInboundEvent(db, {
      channelId,
      event: wrappedEvent,
    });
    expect(wrapperDuplicate.duplicate).toBe(true);

    const echo = await recordVerifiedInboundEvent(db, telegramEvent(channelId, "evt-echo", { echo: true }) as never);
    expect(echo.event).toMatchObject({ status: "skipped", errorCode: "ECHO" });
    const processed = await processDueChannelInboundEvents(db, { now: new Date() });
    expect(processed.queued).toBe(1);
    expect(processed.processed).toBe(1);
  });

  it("rejects a provider asset that does not match the channel route", async () => {
    const channelId = await seedChannel();
    await expect(
      recordVerifiedInboundEvent(
        db,
        telegramEvent(channelId, "evt-wrong-asset", { assetId: "99999" }) as never,
      ),
    ).rejects.toMatchObject({
      statusCode: 400,
      code: "CHANNEL_ASSET_MISMATCH",
    });
  });

  it("skips paused channels and handoff conversations without creating runs", async () => {
    const channelId = await seedChannel();
    const first = await recordVerifiedInboundEvent(db, telegramEvent(channelId, "evt-first") as never);
    const processedFirst = await processDueChannelInboundEvents(db, { now: new Date() });
    expect(processedFirst.queued).toBe(1);
    const conversation = await db.one<{ id: string }>(
      `select conversation_id as id from channel_delivery_events where id = $1`,
      [first.event.id],
    );

    await db.query(`update agent_channels set status = 'paused' where id = $1`, [channelId]);
    const paused = await recordVerifiedInboundEvent(db, telegramEvent(channelId, "evt-paused") as never);
    const processedPaused = await processDueChannelInboundEvents(db, { now: new Date() });
    expect(processedPaused.skipped).toBe(1);
    const pausedRow = await db.one<Record<string, unknown>>(
      `select status, error_code, run_id from channel_delivery_events where id = $1`,
      [paused.event.id],
    );
    expect(pausedRow).toMatchObject({
      status: "skipped",
      error_code: "CHANNEL_PAUSED",
      run_id: null,
    });

    await db.query(`update agent_channels set status = 'active' where id = $1`, [channelId]);
    await db.query(
      `update channel_conversations set status = 'paused_handoff' where id = $1`,
      [conversation!.id],
    );
    const handoff = await recordVerifiedInboundEvent(db, telegramEvent(channelId, "evt-handoff") as never);
    const processedHandoff = await processDueChannelInboundEvents(db, { now: new Date() });
    expect(processedHandoff.skipped).toBe(1);
    const handoffRow = await db.one<Record<string, unknown>>(
      `select status, error_code, run_id from channel_delivery_events where id = $1`,
      [handoff.event.id],
    );
    expect(handoffRow).toMatchObject({
      status: "skipped",
      error_code: "CONVERSATION_HANDOFF",
      run_id: null,
    });
    const runs = await db.one<{ count: string }>(
      `select count(*)::text as count from runs where tenant_id = 'tenant-a'`,
    );
    expect(runs?.count).toBe("1");
  });
});

describe("durable inbound processing and ordered dispatch", () => {
  it("creates the conversation, restricted Live run, outbox job, spend reservation and transcript", async () => {
    const channelId = await seedChannel({ limits: { monthlySpendCapUsd: 5 } });
    const recorded = await recordVerifiedInboundEvent(db, telegramEvent(channelId, "evt-a") as never);
    const processed = await processDueChannelInboundEvents(db, {
      now: new Date(Date.now() + 60_000),
    });
    expect(processed.queued).toBe(1);
    const event = await db.one<Record<string, any>>(
      `select * from channel_delivery_events where id = $1`,
      [recorded.event.id],
    );
    expect(event).toMatchObject({ status: "queued", error_code: null });
    expect(event?.run_id).toBeTruthy();
    expect(event?.conversation_id).toBeTruthy();

    const conversation = await db.one<Record<string, any>>(
      `select * from channel_conversations where id = $1`,
      [event!.conversation_id],
    );
    expect(conversation).toMatchObject({
      channel_id: channelId,
      external_peer_id: PEER_ID,
      status: "active",
    });
    const owner = channelChatOwner({
      tenantId: "tenant-a",
      channelId,
      conversationId: conversation!.id,
    });
    const session = await db.one<Record<string, any>>(
      `select * from sessions where session_id = $1`,
      [conversation!.session_id],
    );
    expect(session).toMatchObject({
      tenant_id: "tenant-a",
      kind: "root",
      visibility: "user",
      root_session_id: conversation!.session_id,
      active_agent_id: "agent-a",
      deployment_id: "deployment-a",
      origin: "channel",
      owner_principal_id: owner.ownerPrincipalId,
      owner_kind: "channel-visitor",
      memory_subject_type: "channel-visitor",
      memory_subject_id: conversation!.id,
      project_id: "project-a",
      environment_id: "env-a",
      mode: "live",
    });
    const run = await db.one<Record<string, any>>(
      `select * from runs where id = $1`,
      [event!.run_id],
    );
    expect(run).toMatchObject({
      tenant_id: "tenant-a",
      session_id: conversation!.session_id,
      principal_id: `channel-execution:${channelId}`,
      agent_id: "agent-a",
      agent_version_id: "version-a",
      deployment_id: "deployment-a",
      agent_version: 1,
      version_source: "active",
      status: "queued",
      mode: "live",
      project_id: "project-a",
      environment_id: "env-a",
      client_request_id: `channel_event:${recorded.event.id}`,
    });
    expect(run?.input).toMatchObject({
      prompt: "hello evt-a",
      channelId,
      conversationId: conversation!.id,
      deliveryEventId: recorded.event.id,
      channelSpendBudgetUsd: 5,
    });
    const job = await db.one<{ status: string; run_id: string }>(
      `select status, run_id from outbox_jobs where run_id = $1`,
      [run!.id],
    );
    expect(job).toMatchObject({ status: "pending", run_id: run!.id });
    const reservation = await db.one<{ status: string; reserved_usd: string }>(
      `select status, reserved_usd from channel_spend_reservations where run_id = $1`,
      [run!.id],
    );
    expect(reservation?.status).toBe("reserved");
    expect(Number(reservation?.reserved_usd)).toBeGreaterThan(0);
    expect(Number(reservation?.reserved_usd)).toBeLessThanOrEqual(5);
    const transcript = await db.one<{ role: string; payload: Record<string, unknown> }>(
      `select role, payload from session_transcript where run_id = $1`,
      [run!.id],
    );
    expect(transcript).toMatchObject({
      role: "user",
      payload: { role: "user", content: "hello evt-a" },
    });
    const ownership = await db.one<{ created_via: string }>(
      `select created_via from ownership_links where resource_type = 'session' and resource_id = $1`,
      [conversation!.session_id],
    );
    expect(ownership?.created_via).toBe("channel");
  });

  it("serializes turns per conversation, materializes outbound intent and tracks receipts", async () => {
    const channelId = await seedChannel({ limits: { monthlySpendCapUsd: 5 } });
    const now = new Date(Date.now() + 60_000);
    const first = await recordVerifiedInboundEvent(db, telegramEvent(channelId, "evt-1") as never);
    await processDueChannelInboundEvents(db, { now });
    const eventA = await db.one<Record<string, any>>(
      `select * from channel_delivery_events where id = $1`,
      [first.event.id],
    );
    expect(eventA?.status).toBe("queued");

    const second = await recordVerifiedInboundEvent(db, telegramEvent(channelId, "evt-2") as never);
    const deferred = await processDueChannelInboundEvents(db, { now });
    expect(deferred.deferred).toBe(1);
    expect(deferred.queued).toBe(0);
    const eventB = await db.one<Record<string, any>>(
      `select * from channel_delivery_events where id = $1`,
      [second.event.id],
    );
    expect(eventB).toMatchObject({ status: "pending", run_id: null, conversation_id: eventA?.conversation_id });
    const runCount = await db.one<{ count: string }>(
      `select count(*)::text as count from runs where tenant_id = 'tenant-a'`,
    );
    expect(runCount?.count).toBe("1");

    await db.query(
      `update runs set status = 'completed', output = $2::jsonb, updated_at = $3 where id = $1`,
      [eventA!.run_id, JSON.stringify({ status: "Completed", output: "Hello back" }), now],
    );

    const calls: ChannelOutboundSendInput[] = [];
    const send: ChannelOutboundSend = async (input) => {
      calls.push(input);
      return { providerMessageId: "provider-1", status: "accepted" };
    };
    const tick = await runChannelDeliveryTick(db, {
      secretsKey: SECRETS_KEY,
      send,
      now: new Date(now.getTime() + 1000),
    });
    expect(tick.synced.updated).toBe(1);
    expect(tick.replies.created).toBe(1);
    expect(tick.inbound.queued).toBe(1);
    expect(tick.outbound.sent).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      idempotencyKey: channelReplyDeliveryKey(channelId, eventA!.run_id, 0),
      request: { assetId: BOT_ID, recipientId: PEER_ID, text: "Hello back" },
    });

    const deliveredEventB = await db.one<Record<string, any>>(
      `select * from channel_delivery_events where id = $1`,
      [second.event.id],
    );
    expect(deliveredEventB?.status).toBe("queued");
    expect(deliveredEventB?.conversation_id).toBe(eventA?.conversation_id);
    expect(deliveredEventB?.run_id).not.toBe(eventA?.run_id);
    expect(deliveredEventB?.run_id).toBeTruthy();
    const runRows = await db.query<{ id: string; session_id: string }>(
      `select id, session_id from runs order by created_at asc, id asc`,
    );
    expect(runRows).toHaveLength(2);
    expect(runRows[0]!.session_id).toBe(runRows[1]!.session_id);

    const deliveryKey = channelReplyDeliveryKey(channelId, eventA!.run_id, 0);
    const outbound = await outboundRow(deliveryKey);
    expect(outbound).toMatchObject({
      status: "sent",
      provider_message_id: "provider-1",
      delivery_key: deliveryKey,
      error_code: null,
    });
    expect(outbound?.sent_at).not.toBeNull();

    const delivered = await recordVerifiedInboundEvent(db, {
      channelId,
      kind: "receipt",
      assetId: BOT_ID,
      eventId: "receipt-delivered",
      externalConversationId: PEER_ID,
      senderId: PEER_ID,
      providerMessageId: "provider-1",
      occurredAt: "2030-01-01T00:00:02.000Z",
      attachments: [],
      echo: false,
      status: "delivered",
    });
    expect(delivered.event).toMatchObject({ status: "completed", eventKind: "receipt" });
    const afterDelivered = await outboundRow(deliveryKey);
    expect(afterDelivered?.status).toBe("delivered");
    expect(afterDelivered?.delivered_at).not.toBeNull();

    const duplicateReceipt = await recordVerifiedInboundEvent(db, {
      channelId,
      kind: "receipt",
      assetId: BOT_ID,
      eventId: "receipt-delivered",
      externalConversationId: PEER_ID,
      senderId: PEER_ID,
      providerMessageId: "provider-1",
      occurredAt: "2030-01-01T00:00:02.000Z",
      attachments: [],
      echo: false,
      status: "delivered",
    });
    expect(duplicateReceipt.duplicate).toBe(true);

    await recordVerifiedInboundEvent(db, {
      channelId,
      kind: "receipt",
      assetId: BOT_ID,
      eventId: "receipt-read",
      externalConversationId: PEER_ID,
      senderId: PEER_ID,
      providerMessageId: "provider-1",
      occurredAt: "2030-01-01T00:00:03.000Z",
      attachments: [],
      echo: false,
      status: "read",
    });
    const afterRead = await outboundRow(deliveryKey);
    expect(afterRead?.status).toBe("read");
    expect(afterRead?.read_at).not.toBeNull();

    await recordVerifiedInboundEvent(db, {
      channelId,
      kind: "receipt",
      assetId: BOT_ID,
      eventId: "receipt-failed-late",
      externalConversationId: PEER_ID,
      senderId: PEER_ID,
      providerMessageId: "provider-1",
      occurredAt: "2030-01-01T00:00:04.000Z",
      attachments: [],
      echo: false,
      status: "failed",
      errorCode: "LATE_FAILURE",
    });
    const afterLateFailure = await outboundRow(deliveryKey);
    expect(afterLateFailure?.status).toBe("read");
  });
});

describe("durable outbound delivery", () => {
  it("checks pause and handoff at send, never resends unknown outcomes and recovers expired leases", async () => {
    const channelId = await seedChannel();
    const { conversationId } = await seedConversation(channelId, { peer: "888", status: "paused_handoff" });
    const calls: ChannelOutboundSendInput[] = [];
    let nextResult: () => Promise<{ providerMessageId: string | null; status: "accepted" | "unknown" }> =
      async () => ({ providerMessageId: "provider-x", status: "accepted" });
    const send: ChannelOutboundSend = async (input) => {
      calls.push(input);
      return nextResult();
    };
    const request = { assetId: BOT_ID, recipientId: PEER_ID, text: "outbound" };
    const now = new Date("2030-01-02T00:00:00.000Z");

    await db.query(`update agent_channels set status = 'paused' where id = $1`, [channelId]);
    await enqueueChannelOutbound(db, {
      channelId,
      deliveryKey: "manual-paused",
      request,
      now,
    });
    const paused = await dispatchDueChannelOutboundDeliveries(db, {
      secretsKey: SECRETS_KEY,
      send,
      now,
    });
    expect(paused.cancelled).toBe(1);
    expect(calls).toHaveLength(0);
    expect(await outboundRow("manual-paused")).toMatchObject({
      status: "cancelled",
      error_code: "CHANNEL_PAUSED",
    });

    await db.query(`update agent_channels set status = 'active' where id = $1`, [channelId]);
    await enqueueChannelOutbound(db, {
      channelId,
      conversationId,
      deliveryKey: "manual-handoff",
      request,
      now,
    });
    const handoff = await dispatchDueChannelOutboundDeliveries(db, {
      secretsKey: SECRETS_KEY,
      send,
      now,
    });
    expect(handoff.cancelled).toBe(1);
    expect(calls).toHaveLength(0);
    expect(await outboundRow("manual-handoff")).toMatchObject({
      status: "cancelled",
      error_code: "CONVERSATION_HANDOFF",
    });

    await enqueueChannelOutbound(db, {
      channelId,
      deliveryKey: "manual-unknown",
      request,
      now,
    });
    nextResult = async () => ({ providerMessageId: null, status: "unknown" });
    const unknown = await dispatchDueChannelOutboundDeliveries(db, {
      secretsKey: SECRETS_KEY,
      send,
      now,
    });
    expect(unknown.unknown).toBe(1);
    expect(calls).toHaveLength(1);
    expect(await outboundRow("manual-unknown")).toMatchObject({
      status: "unknown",
      error_code: "PROVIDER_ACKNOWLEDGEMENT_UNKNOWN",
    });
    const secondTick = await dispatchDueChannelOutboundDeliveries(db, {
      secretsKey: SECRETS_KEY,
      send,
      now: new Date(now.getTime() + 60_000),
    });
    expect(secondTick.processed).toBe(0);
    expect(calls).toHaveLength(1);

    await enqueueChannelOutbound(db, {
      channelId,
      deliveryKey: "manual-expired-lease",
      request,
      now,
    });
    await db.query(
      `update channel_delivery_events
       set status = 'sending', attempts = 1, lease_owner = 'dead-worker',
           lease_expires_at = $2
       where channel_id = $1 and delivery_key = 'manual-expired-lease' and direction = 'outbound'`,
      [channelId, new Date(now.getTime() - 60_000)],
    );
    const leaseRecovery = await dispatchDueChannelOutboundDeliveries(db, {
      secretsKey: SECRETS_KEY,
      send,
      now,
    });
    expect(leaseRecovery.processed).toBe(0);
    expect(calls).toHaveLength(1);
    expect(await outboundRow("manual-expired-lease")).toMatchObject({
      status: "unknown",
      error_code: "SEND_ACKNOWLEDGEMENT_LOST",
    });

    const later = new Date(now.getTime() + 120_000);
    nextResult = async () => ({ providerMessageId: "provider-recovered", status: "accepted" });
    await enqueueChannelOutbound(db, {
      channelId,
      deliveryKey: "manual-pending-recovery",
      request,
      now,
    });
    const recovered = await dispatchDueChannelOutboundDeliveries(db, {
      secretsKey: SECRETS_KEY,
      send,
      now: later,
    });
    expect(recovered.sent).toBe(1);
    expect(calls).toHaveLength(2);
    expect(await outboundRow("manual-pending-recovery")).toMatchObject({
      status: "sent",
      provider_message_id: "provider-recovered",
    });
  });

  it("retries transient failures with bounded backoff and stops at max attempts or rejection", async () => {
    const channelId = await seedChannel();
    const request = { assetId: BOT_ID, recipientId: PEER_ID, text: "retry me" };
    const t0 = new Date("2030-01-03T00:00:00.000Z");
    let calls = 0;
    let mode: "rate" | "ok" | "transient" | "rejected" = "rate";
    const send: ChannelOutboundSend = async () => {
      calls += 1;
      if (mode === "rate") {
        throw new ChannelAdapterError("CHANNEL_RATE_LIMITED", "rejected", 429, 5_000);
      }
      if (mode === "ok") {
        return { providerMessageId: "retry-provider", status: "accepted" };
      }
      if (mode === "rejected") {
        throw new ChannelAdapterError("CHANNEL_PROVIDER_REJECTED", "rejected", 400);
      }
      throw new Error("network down");
    };

    await enqueueChannelOutbound(db, {
      channelId,
      deliveryKey: "manual-retry",
      request,
      now: t0,
    });
    const first = await dispatchDueChannelOutboundDeliveries(db, {
      secretsKey: SECRETS_KEY,
      send,
      now: t0,
    });
    expect(first.retrying).toBe(1);
    expect(calls).toBe(1);
    const retrying = await outboundRow("manual-retry");
    expect(retrying).toMatchObject({
      status: "retrying",
      attempts: 1,
      error_code: "CHANNEL_RATE_LIMITED",
    });
    expect(new Date(retrying!.next_attempt_at).toISOString()).toBe(
      new Date(t0.getTime() + 5_000).toISOString(),
    );
    const notDue = await dispatchDueChannelOutboundDeliveries(db, {
      secretsKey: SECRETS_KEY,
      send,
      now: new Date(t0.getTime() + 4_999),
    });
    expect(notDue.processed).toBe(0);
    expect(calls).toBe(1);
    mode = "ok";
    const succeeded = await dispatchDueChannelOutboundDeliveries(db, {
      secretsKey: SECRETS_KEY,
      send,
      now: new Date(t0.getTime() + 5_000),
    });
    expect(succeeded.sent).toBe(1);
    expect(calls).toBe(2);
    expect(await outboundRow("manual-retry")).toMatchObject({
      status: "sent",
      attempts: 2,
      provider_message_id: "retry-provider",
      error_code: null,
    });

    mode = "transient";
    const beforeDead = calls;
    await enqueueChannelOutbound(db, {
      channelId,
      deliveryKey: "manual-dead",
      request,
      maxAttempts: 2,
      now: t0,
    });
    await dispatchDueChannelOutboundDeliveries(db, { secretsKey: SECRETS_KEY, send, now: t0 });
    expect(calls).toBe(beforeDead + 1);
    await dispatchDueChannelOutboundDeliveries(db, {
      secretsKey: SECRETS_KEY,
      send,
      now: new Date(t0.getTime() + 1_000),
    });
    expect(calls).toBe(beforeDead + 2);
    expect(await outboundRow("manual-dead")).toMatchObject({
      status: "dead",
      attempts: 2,
      error_code: "CHANNEL_SEND_FAILED",
    });
    const deadNoop = await dispatchDueChannelOutboundDeliveries(db, {
      secretsKey: SECRETS_KEY,
      send,
      now: new Date(t0.getTime() + 60_000),
    });
    expect(deadNoop.processed).toBe(0);
    expect(calls).toBe(beforeDead + 2);

    mode = "rejected";
    await enqueueChannelOutbound(db, {
      channelId,
      deliveryKey: "manual-rejected",
      request,
      now: t0,
    });
    await dispatchDueChannelOutboundDeliveries(db, { secretsKey: SECRETS_KEY, send, now: t0 });
    expect(await outboundRow("manual-rejected")).toMatchObject({
      status: "failed",
      attempts: 1,
      error_code: "CHANNEL_PROVIDER_REJECTED",
    });
  });

  it("sends through the real Telegram adapter with injected credentials and fetch", async () => {
    const channelId = await seedChannel();
    await enqueueChannelOutbound(db, {
      channelId,
      deliveryKey: "manual-telegram",
      request: { assetId: BOT_ID, recipientId: PEER_ID, text: "adapter reply" },
      now: new Date("2030-01-04T00:00:00.000Z"),
    });
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 42, chat: { id: PEER_ID } } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const result = await dispatchDueChannelOutboundDeliveries(db, {
      secretsKey: SECRETS_KEY,
      fetchImpl,
      now: new Date("2030-01-04T00:00:01.000Z"),
    });
    expect(result.sent).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`);
    expect(requests[0]!.body).toEqual({ chat_id: PEER_ID, text: "adapter reply" });
    expect(await outboundRow("manual-telegram")).toMatchObject({
      status: "sent",
      provider_message_id: "42",
    });
  });
});

describe("channel delivery worker integration", () => {
  it("runs inbound turns through LocalWorker and the existing durable outbox", async () => {
    const channelId = await seedChannel();
    await recordVerifiedInboundEvent(db, telegramEvent(channelId, "evt-worker") as never);
    const processed = await processDueChannelInboundEvents(db, { now: new Date() });
    expect(processed.queued).toBe(1);
    const event = await db.one<Record<string, any>>(
      `select * from channel_delivery_events
       where channel_id = $1 and direction = 'inbound' and external_event_id = 'evt-worker'`,
      [channelId],
    );
    expect(event?.run_id).toBeTruthy();

    const config: ServerConfig = {
      port: 0,
      databaseUrl,
      apiKey: "test-key",
      tenantId: "tenant-a",
      principalId: "principal-a",
      executionMode: "queue",
      model: { apiKey: "", model: "scripted" },
      workerId: "channel-delivery-worker",
      rateLimitPerMinute: 1000,
      secretsKey: SECRETS_KEY,
    };
    const executor = new LocalRunExecutor({
      db,
      config,
      modelFactory: () => createScriptedModelAdapter([{ content: "worker reply" }]),
    });
    const worker = new LocalWorker(db, executor, "channel-delivery-worker");
    expect(await worker.runOnce()).toBe(true);
    const run = await db.one<Record<string, any>>(
      `select * from runs where id = $1`,
      [event!.run_id],
    );
    expect(run).toMatchObject({ status: "completed" });
    expect(run?.output?.output).toBe("worker reply");
    const outbound = await db.one<Record<string, any>>(
      `select * from channel_delivery_events
       where direction = 'outbound' and run_id = $1`,
      [event!.run_id],
    );
    expect(outbound).toMatchObject({ status: "pending", reply_part: 0 });
    expect(outbound?.payload).toMatchObject({
      assetId: BOT_ID,
      recipientId: PEER_ID,
      text: "worker reply",
    });

    const runtime = createChannelDeliveryRuntime(db, {
      secretsKey: SECRETS_KEY,
      send: async () => ({ providerMessageId: "worker-provider", status: "accepted" }),
    });
    const tick = await runtime.runOnce();
    expect(tick.outbound.sent).toBe(1);
    expect(await outboundRow(channelReplyDeliveryKey(channelId, event!.run_id, 0))).toMatchObject({
      status: "sent",
      provider_message_id: "worker-provider",
    });
  });
});
