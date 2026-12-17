import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase } from "../../../packages/db/src/db.js";
import { runAccountResetCli } from "./account-reset.js";

let db: ReturnType<typeof createDatabase> | undefined;
try {
  const exitCode = await runAccountResetCli({
    argv: process.argv.slice(2),
    getDatabase: () => {
      const config = configFromEnv();
      db = createDatabase(config.databaseUrl, 1);
      return { db, tenantId: config.tenantId };
    },
  });
  process.exitCode = exitCode;
} finally {
  if (db) await db.pool.end();
}
