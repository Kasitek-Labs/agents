import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
import { purgeDeletedChats, runRetention } from "../../../packages/core/src/retention.js";

function positiveDays(name: string, fallback: number): number {
  const raw = process.env[name];
  const value = raw === undefined || raw.trim() === "" ? fallback : Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer number of days`);
  }
  return value;
}

const config = configFromEnv();
const db = createDatabase(config.databaseUrl, config.dbPoolMax ?? 10);
await migrate(db);
const days = positiveDays("RETENTION_DAYS", 30);
const chatPurgeDays = positiveDays("CHAT_PURGE_RETENTION_DAYS", days);
const intervalMs = Number(process.env.CLEANUP_INTERVAL_MS ?? 0);
const dryRun = process.env.DRY_RUN === "true";

const run = async () => {
  const chatPurge = await purgeDeletedChats(db, chatPurgeDays, { dryRun });
  const counts = await runRetention(db, days, { dryRun });
  console.log(
    JSON.stringify({
      retentionDays: days,
      chatPurgeRetentionDays: chatPurgeDays,
      dryRun,
      ...counts,
      chatPurge,
    }),
  );
};

if (intervalMs > 0) {
  await run();
  const timer = setInterval(() => {
    void run().catch((error) => console.error(error));
  }, intervalMs);
  const stop = async () => {
    clearInterval(timer);
    await db.pool.end();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
} else {
  await run();
  await db.pool.end();
}
