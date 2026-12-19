import { workerDatabaseUrl } from "./worker-database.js";

// Vitest runs this setup file in each worker before importing test modules, so
// every test file in a worker resolves DATABASE_URL to that worker's database.
// Tests can then reset and migrate independently while running in parallel.
const baseUrl = process.env.DATABASE_URL;
if (baseUrl) {
  const parsedPoolId = Number.parseInt(process.env.VITEST_POOL_ID ?? "1", 10);
  const workerId = Number.isFinite(parsedPoolId) && parsedPoolId >= 1 ? parsedPoolId : 1;
  process.env.DATABASE_URL = workerDatabaseUrl(baseUrl, workerId);
}
