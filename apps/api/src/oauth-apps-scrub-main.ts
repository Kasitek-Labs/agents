import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase, migrate } from "../../../packages/db/src/db.js";
import { scrubLegacyMcpOAuthClients } from "../../../packages/core/src/mcp/index.js";

const config = configFromEnv();
const db = createDatabase(config.databaseUrl, config.dbPoolMax ?? 10);
const args = new Set(process.argv.slice(2));
const dryRun =
  args.has("--dry-run") ||
  (!args.has("--execute") && process.env.DRY_RUN !== "false");
try {
  await migrate(db);
  const result = await scrubLegacyMcpOAuthClients(db, config, { dryRun });
  console.log(JSON.stringify(result));
} finally {
  await db.pool.end();
}
