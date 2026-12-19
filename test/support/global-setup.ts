import { Client } from "pg";
import { createDatabase, migrate, resetDatabase } from "../../packages/db/src/db.js";
import { testWorkerCount, workerDatabaseName, workerDatabaseUrl } from "./worker-database.js";

async function adminClient(baseUrl: string): Promise<Client> {
  const url = new URL(baseUrl);
  url.pathname = "/postgres";
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  return client;
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export default async function setup(): Promise<void> {
  const baseUrl = process.env.DATABASE_URL;
  if (!baseUrl) return;

  const workerCount = testWorkerCount();
  const admin = await adminClient(baseUrl);
  try {
    for (let workerId = 1; workerId <= workerCount; workerId += 1) {
      const name = workerDatabaseName(baseUrl, workerId);
      const existing = await admin.query("select 1 from pg_database where datname = $1", [name]);
      if (existing.rowCount === 0) {
        await admin.query(`create database ${quoteIdentifier(name)}`);
      }
    }
  } finally {
    await admin.end();
  }

  for (let workerId = 1; workerId <= workerCount; workerId += 1) {
    const db = createDatabase(workerDatabaseUrl(baseUrl, workerId), 2);
    try {
      await migrate(db);
      await resetDatabase(db);
    } finally {
      await db.pool.end();
    }
  }
}
