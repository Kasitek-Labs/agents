import { availableParallelism } from "node:os";

/** Upper bound for parallel test workers; each worker gets its own database. */
export const TEST_MAX_WORKERS = 4;

export function testWorkerCount(): number {
  return Math.max(1, Math.min(TEST_MAX_WORKERS, availableParallelism()));
}

function databaseName(url: URL): string {
  const name = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!name) throw new Error("DATABASE_URL must include a database name");
  return name;
}

export function workerDatabaseName(baseUrl: string, workerId: number): string {
  return `${databaseName(new URL(baseUrl))}_w${workerId}`;
}

export function workerDatabaseUrl(baseUrl: string, workerId: number): string {
  const url = new URL(baseUrl);
  url.pathname = `/${workerDatabaseName(baseUrl, workerId)}`;
  return url.toString();
}
