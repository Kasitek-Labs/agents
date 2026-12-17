import { configFromEnv } from "../../../packages/core/src/config.js";
import { createDatabase } from "../../../packages/db/src/db.js";
import { lifecycleInventory } from "../../../packages/core/src/workspace-agents.js";

const config = configFromEnv();
const db = createDatabase(config.databaseUrl, 1);
try {
  const report = await lifecycleInventory(db);
  console.log(JSON.stringify(report, null, 2));
} finally {
  await db.pool.end();
}
