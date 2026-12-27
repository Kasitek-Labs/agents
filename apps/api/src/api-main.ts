import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
import { seedIdentity } from "../../../packages/core/src/auth.js";
import { ensureBootstrapAdmin } from "../../../packages/core/src/accounts.js";
import { buildApp } from "./app.js";
import { createProviderAwareModelFactory } from "../../../packages/core/src/providers.js";
import { LocalRunExecutor } from "../../../packages/core/src/executor.js";
import { LocalWorker } from "../../worker/src/worker.js";
import { tracerFromEnv } from "../../../packages/core/src/telemetry.js";
import { createKnowledgeService } from "../../../packages/core/src/knowledge/index.js";
import { createMcpConnectionService } from "../../../packages/core/src/mcp/index.js";
import { heartbeatWorker, markWorkerStopped } from "../../../packages/core/src/operations.js";
import { PairingError, runStartupEnrollment } from "../../../packages/core/src/nexus-pairing.js";
import {
  ProductTelemetryClient,
  classifyModelFamily,
  classifyProviderType,
  detectTelemetryDeployment,
} from "../../../packages/core/src/product-telemetry.js";

const config = configFromEnv();
const db = createDatabase(config.databaseUrl, config.dbPoolMax ?? 10);
await migrate(db);
await seedIdentity(db, {
  tenantId: config.tenantId,
  tenantName: config.tenantName,
  principalId: config.principalId,
  principalName: config.principalName,
  role: config.role,
  apiKey: config.apiKey,
});
await ensureBootstrapAdmin(db, {
  tenantId: config.tenantId,
  email: config.bootstrapAdminEmail,
  password: config.bootstrapAdminPassword,
  displayName: config.bootstrapAdminName,
});

const tracer = tracerFromEnv();
const productTelemetry = new ProductTelemetryClient({
  product: "agent-server",
  version: config.serverVersion ?? "0.1.0",
  deployment: detectTelemetryDeployment(process.env, "self-hosted"),
  env: process.env,
});
const mcp = createMcpConnectionService(db, config, { tracer: tracer });
const knowledge = createKnowledgeService(db, config, {
  workerId: config.workerId,
  ...(tracer ? { tracer } : {}),
});
const app = buildApp({
  db,
  config,
  modelFactory: createProviderAwareModelFactory(db, config),
  knowledge,
  mcp,
  productTelemetry,
  logger: true,
  generateSessionTitles: true,
  ...(tracer ? { tracer } : {}),
});

const controller = new AbortController();
const outboundDisabled = config.outboundEffectsDisabled === true;
const worker = new LocalWorker(
  db,
  new LocalRunExecutor({
    db,
    config,
    modelFactory: createProviderAwareModelFactory(db, config),
    ...(config.runSource ? { runSource: config.runSource } : {}),
    knowledge,
    mcp,
    productTelemetry,
  }),
  config.workerId,
  tracer,
  outboundDisabled,
);
const inlineQueueWorker = config.executionMode === "queue" && process.env.WORKER_INLINE !== "false";
if (inlineQueueWorker) {
  void worker.start(controller.signal);
}
if (!outboundDisabled && process.env.KNOWLEDGE_WORKER_INLINE !== "false") {
  void knowledge.start(controller.signal);
}
if (!outboundDisabled && config.mcp?.registrySync?.enabled) {
  void mcp.startRegistrySync(controller.signal);
}
async function heartbeatApiWorker(): Promise<void> {
  const beat = async () => {
    await heartbeatWorker(db, {
      workerId: `${config.workerId}-api`,
      workerKind: "api-worker",
      mode: outboundDisabled ? "quarantined" : config.executionMode,
      capacity: 1,
      active: inlineQueueWorker && worker.isBusy() ? 1 : 0,
      state: outboundDisabled ? "stopped" : "running",
    }).catch(() => undefined);
  };
  await beat();
  const timer = setInterval(() => void beat(), 10_000);
  (timer as unknown as { unref?: () => void }).unref?.();
}

const close = async () => {
  controller.abort();
  await worker.stop();
  await markWorkerStopped(db, `${config.workerId}-api`).catch(() => undefined);
  await app.close();
  await db.pool.end();
  process.exit(0);
};
process.on("SIGINT", close);
process.on("SIGTERM", close);

await heartbeatApiWorker();
await app.listen({ port: config.port, host: "0.0.0.0" });
console.log(`agent-server api listening on :${config.port}`);
if (config.enrollment) {
  try {
    const outcome = await runStartupEnrollment(db, config);
    if (outcome.status === "skipped" && outcome.reason === "already_enrolled") {
      console.log(
        JSON.stringify({
          level: "info",
          msg: "nexus_enrollment_skipped",
          reason: outcome.reason,
          pairingId: outcome.pairingId,
          enrollmentId: outcome.enrollmentId,
          status: outcome.pairingStatus,
        }),
      );
    } else if (outcome.status === "claimed") {
      console.log(
        JSON.stringify({
          level: "info",
          msg: "nexus_enrollment_claimed",
          enrollmentId: outcome.result.enrollmentId,
          pairingId: outcome.result.pairingId,
          workspaceId: outcome.result.workspaceId,
          approvalUrl: outcome.result.approvalUrl,
          expiresAt: outcome.result.expiresAt,
        }),
      );
    }
  } catch (error) {
    const secret = config.enrollment.token;
    const rawMessage = error instanceof Error ? error.message : String(error);
    const message = secret ? rawMessage.split(secret).join("[REDACTED]") : rawMessage;
    console.error(
      JSON.stringify({
        level: "error",
        msg: "nexus_enrollment_failed",
        code: error instanceof PairingError ? error.code : "ENROLLMENT_FAILED",
        message,
      }),
    );
  }
}
const configuredProvider =
  config.model.mode === "deterministic"
    ? "none"
    : config.model.baseUrl?.includes("openrouter")
      ? "openrouter"
      : config.model.baseUrl?.includes("anthropic")
        ? "anthropic"
        : config.model.baseUrl?.includes("openai")
          ? "openai"
          : config.model.baseUrl?.includes("ollama")
            ? "ollama"
            : config.model.baseUrl
              ? "openai-compatible"
              : "other";
void productTelemetry.maybePrintNotice();
void productTelemetry.emit("server.started", {
  db: "postgres",
  authMode: "api-key",
  usesMcp: Boolean(config.mcp?.enabled),
  usesOtlp: Boolean(tracer),
  providerType: classifyProviderType(configuredProvider),
  modelFamily: classifyModelFamily(config.model.model),
  success: true,
});
