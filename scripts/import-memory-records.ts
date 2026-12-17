import { createDatabase } from "../packages/db/src/db.js";
import { importLegacyMemoryRecords } from "../packages/core/src/memory/legacy-import.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

const db = createDatabase(databaseUrl);
try {
  const report = await importLegacyMemoryRecords(db);
  console.log(JSON.stringify({ ok: true, report }, null, 2));
} finally {
  await db.pool.end();
}
