import { chmod, readFile, writeFile } from "node:fs/promises";
import { createDatabase, type Database } from "../packages/db/src/db.js";
import {
  applyRestoreFences,
  exportRestoreFences,
  verifyRestoreFences,
  validateRestoredState,
  type RestoreFenceBundle,
} from "../packages/core/src/restore-fences.js";

type Command = "export" | "apply" | "verify" | "validate";

interface ParsedArgs {
  command?: Command;
  file?: string;
  out?: string;
  tenantIds: string[];
  dryRun: boolean;
  databaseUrl?: string;
}

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = { tenantIds: [], dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--file") {
      parsed.file = argv[++i];
    } else if (arg === "--out") {
      parsed.out = argv[++i];
    } else if (arg === "--tenant") {
      const value = argv[++i];
      if (!value) throw new Error("--tenant requires a tenant id");
      parsed.tenantIds.push(value);
    } else if (arg === "--database-url") {
      parsed.databaseUrl = argv[++i];
    } else if (arg === "--dry-run") {
      parsed.dryRun = true;
    } else if (!arg.startsWith("-") && !parsed.command) {
      if (arg !== "export" && arg !== "apply" && arg !== "verify" && arg !== "validate") {
        throw new Error(`unknown command ${arg}`);
      }
      parsed.command = arg;
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }
  return parsed;
}

async function readBundle(file: string | undefined): Promise<RestoreFenceBundle> {
  if (!file) throw new Error("--file is required");
  const raw = await readFile(file, "utf8");
  return JSON.parse(raw) as RestoreFenceBundle;
}

async function runExport(db: Database, args: ParsedArgs): Promise<{ ok: boolean; exitCode: number }> {
  if (!args.out) throw new Error("--out is required for export");
  const bundle = await exportRestoreFences(db, {
    ...(args.tenantIds.length > 0 ? { tenantIds: args.tenantIds } : {}),
  });
  await writeFile(args.out, `${JSON.stringify(bundle, null, 2)}\n`, { mode: 0o600 });
  await chmod(args.out, 0o600).catch(() => undefined);
  console.log(
    JSON.stringify({
      ok: true,
      command: "export",
      out: args.out,
      revocations: bundle.revocations.length,
      toolEffects: bundle.toolEffects.length,
      idempotencyReceipts: bundle.idempotencyReceipts.length,
      runIdempotency: bundle.runIdempotency.length,
      workflowWaitResponses: bundle.workflowWaitResponses?.length ?? 0,
    }),
  );
  return { ok: true, exitCode: 0 };
}

async function runApply(db: Database, args: ParsedArgs): Promise<{ ok: boolean; exitCode: number }> {
  const bundle = await readBundle(args.file);
  const result = await applyRestoreFences(db, bundle, { dryRun: args.dryRun });
  console.log(
    JSON.stringify({
      ok: result.ok,
      command: "apply",
      dryRun: result.dryRun,
      inserted: result.inserted,
      updated: result.updated,
      skipped: result.skipped,
      revocations: result.revocations,
      toolEffects: result.toolEffects,
      idempotencyReceipts: result.idempotencyReceipts,
      runIdempotency: result.runIdempotency,
      workflowWaitResponses: result.workflowWaitResponses,
      violations: result.violations,
    }),
  );
  return { ok: result.ok, exitCode: result.ok ? 0 : 1 };
}

async function runVerify(db: Database, args: ParsedArgs): Promise<{ ok: boolean; exitCode: number }> {
  const bundle = await readBundle(args.file);
  const result = await verifyRestoreFences(db, bundle);
  console.log(
    JSON.stringify({
      ok: result.ok,
      command: "verify",
      violations: result.violations,
    }),
  );
  return { ok: result.ok, exitCode: result.ok ? 0 : 1 };
}

async function runValidate(db: Database, args: ParsedArgs): Promise<{ ok: boolean; exitCode: number }> {
  const tenantId = args.tenantIds[0];
  const report = await validateRestoredState(db, tenantId ? { tenantId } : {});
  console.log(
    JSON.stringify({
      ok: report.ok,
      command: "validate",
      report,
    }),
  );
  return { ok: report.ok, exitCode: report.ok ? 0 : 1 };
}

const args = parseArgs(process.argv.slice(2));
if (!args.command) {
  console.error(
    "usage: restore-reconcile <export --out FILE [--tenant ID]... | apply --file FILE [--dry-run] | verify --file FILE | validate [--tenant ID]>",
  );
  process.exit(2);
}
const databaseUrl = args.databaseUrl ?? process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const db = createDatabase(databaseUrl);
try {
  let result: { ok: boolean; exitCode: number };
  if (args.command === "export") result = await runExport(db, args);
  else if (args.command === "apply") result = await runApply(db, args);
  else if (args.command === "verify") result = await runVerify(db, args);
  else result = await runValidate(db, args);
  process.exitCode = result.exitCode;
} finally {
  await db.pool.end();
}
