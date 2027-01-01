import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
import { createProviderAwareModelFactory, secretsKeyFor } from "../../../packages/core/src/providers.js";
import { LocalRunExecutor } from "../../../packages/core/src/executor.js";
import { WebSearchService } from "../../../packages/core/src/web-search/service.js";
import { LocalWorker } from "./worker.js";
import { tracerFromEnv } from "../../../packages/core/src/telemetry.js";
import { createKnowledgeService } from "../../../packages/core/src/knowledge/index.js";
import { createMcpConnectionService } from "../../../packages/core/src/mcp/index.js";
import { WebhookDispatcher } from "../../../packages/core/src/webhooks.js";
import { ChannelDeliveryRuntime } from "../../../packages/core/src/channels/delivery.js";
import { reconcileEvaluationWorker } from "../../../packages/core/src/evaluations/worker.js";
import { heartbeatWorker, markWorkerStopped } from "../../../packages/core/src/operations.js";

const config = configFromEnv();
const db = createDatabase(config.databaseUrl, config.dbPoolMax ?? 10);
if (process.env.MIGRATE_ON_START !== "false") await migrate(db);
const workerTracer = tracerFromEnv();
const mcp = createMcpConnectionService(db, config, { tracer: workerTracer });
const knowledge = createKnowledgeService(db, config, {
  workerId: `${config.workerId}-knowledge`,
  ...(workerTracer ? { tracer: workerTracer } : {}),
});
const webSearch = new WebSearchService(db, secretsKeyFor(config));
const executor = new LocalRunExecutor({
  db,
  config,
  modelFactory: createProviderAwareModelFactory(db, config),
  ...(config.runSource ? { runSource: config.runSource } : {}),
  knowledge,
  mcp,
  generateSessionTitles: true,
  webSearch,
});
const outboundDisabled = config.outboundEffectsDisabled === true;
const worker = new LocalWorker(
  db,
  executor,
  config.workerId,
  workerTracer,
  outboundDisabled,
);
const webhookDispatcher = new WebhookDispatcher(
  db,
  secretsKeyFor(config),
  `${config.workerId}-webhooks`,
);
const channelDelivery = new ChannelDeliveryRuntime(db, {
  secretsKey: secretsKeyFor(config),
  workerId: `${config.workerId}-channels`,
  config,
});
async function startEvaluationReconciler(signal: AbortSignal, intervalMs = 30_000): Promise<void> {
  while (!signal.aborted) {
    await reconcileEvaluationWorker(db, { owner: `${config.workerId}-evaluations` }).catch(() => undefined);
    if (signal.aborted) break;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, intervalMs);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
async function startWorkerHeartbeat(signal: AbortSignal, intervalMs = 10_000): Promise<void> {
  const beat = async () => {
    await heartbeatWorker(db, {
      workerId: config.workerId,
      workerKind: "agent-worker",
      mode: outboundDisabled ? "quarantined" : config.executionMode,
      capacity: 1,
      active: worker.isBusy() ? 1 : 0,
      state: outboundDisabled ? "stopped" : "running",
    }).catch(() => undefined);
  };
  await beat();
  while (!signal.aborted) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, intervalMs);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    if (signal.aborted) break;
    await beat();
  }
}
const controller = new AbortController();
process.on("SIGINT", () => controller.abort());
process.on("SIGTERM", () => controller.abort());
console.log(`agent-server worker ${config.workerId} started`);
const knowledgeStart =
  outboundDisabled || process.env.KNOWLEDGE_WORKER_INLINE === "false"
    ? Promise.resolve()
    : knowledge.start(controller.signal);
if (outboundDisabled) {
  console.log(`agent-server worker ${config.workerId} quarantined (OUTBOUND_EFFECTS_DISABLED=true)`);
}
await Promise.all([
  worker.start(controller.signal),
  startWorkerHeartbeat(controller.signal),
  outboundDisabled ? Promise.resolve() : webhookDispatcher.start(controller.signal),
  outboundDisabled ? Promise.resolve() : channelDelivery.start(controller.signal),
  outboundDisabled ? Promise.resolve() : startEvaluationReconciler(controller.signal),
  knowledgeStart,
]);
await worker.stop();
await markWorkerStopped(db, config.workerId).catch(() => undefined);
await db.pool.end();
