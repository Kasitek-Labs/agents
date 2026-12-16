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
import { reconcileEvaluationWorker } from "../../../packages/core/src/evaluations/worker.js";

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
const worker = new LocalWorker(
  db,
  executor,
  config.workerId,
  workerTracer,
);
const webhookDispatcher = new WebhookDispatcher(
  db,
  secretsKeyFor(config),
  `${config.workerId}-webhooks`,
);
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
const controller = new AbortController();
process.on("SIGINT", () => controller.abort());
process.on("SIGTERM", () => controller.abort());
console.log(`agent-server worker ${config.workerId} started`);
const knowledgeStart =
  process.env.KNOWLEDGE_WORKER_INLINE === "false"
    ? Promise.resolve()
    : knowledge.start(controller.signal);
await Promise.all([
  worker.start(controller.signal),
  webhookDispatcher.start(controller.signal),
  startEvaluationReconciler(controller.signal),
  knowledgeStart,
]);
await worker.stop();
await db.pool.end();
