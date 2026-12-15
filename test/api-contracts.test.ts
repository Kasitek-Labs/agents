import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyRequest } from "fastify";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import {
  ApiHttpError,
  CursorCodec,
  assertRevision,
  errorEnvelope,
  executeIdempotentMutation,
  parseExpectedRevision,
  parsePagination,
  redactReceiptValue,
  revisionConflict,
} from "../apps/api/src/contracts.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for API contract tests");

let db: Database;

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
  await resetDatabase(db);
  await seedIdentity(db, { tenantId: "tenant-a", principalId: "principal-a", apiKey: "key-a" });
  await seedIdentity(db, { tenantId: "tenant-a", principalId: "principal-b", apiKey: "key-b" });
});

afterAll(async () => {
  if (db) await db.pool.end();
});

function requestWith(headers: Record<string, string> = {}): FastifyRequest {
  return { headers } as unknown as FastifyRequest;
}

describe("AGT-05 mutation and pagination contracts", () => {
  it("replays identical retries once and rejects a changed payload under the same key", async () => {
    const auth = { tenantId: "tenant-a", principalId: "principal-a" };
    let executions = 0;
    const run = async () => {
      executions += 1;
      const resourceId = `project-${executions}`;
      return {
        status: 201,
        resourceId,
        body: { project: { id: resourceId, name: "Alpha" } },
      };
    };

    const [first, second] = await Promise.all([
      executeIdempotentMutation(db, requestWith({ "idempotency-key": "create-alpha" }), auth, {
        scope: "POST /v1/projects",
        payload: { name: "Alpha" },
        run,
      }),
      executeIdempotentMutation(db, requestWith({ "idempotency-key": "create-alpha" }), auth, {
        scope: "POST /v1/projects",
        payload: { name: "Alpha" },
        run,
      }),
    ]);
    expect(executions).toBe(1);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.body).toEqual({ project: { id: "project-1", name: "Alpha" } });
    expect(second.body).toEqual(first.body);
    expect([first.replayed, second.replayed].sort()).toEqual([false, true]);

    const audits = await db.query(
      `select count(*)::int as count from idempotency_receipts
       where tenant_id = $1 and principal_id = $2 and scope = $3 and key = $4`,
      [auth.tenantId, auth.principalId, "POST /v1/projects", "create-alpha"],
    );
    expect(audits[0]).toEqual({ count: 1 });

    const conflictError = await executeIdempotentMutation(db, requestWith({ "idempotency-key": "create-alpha" }), auth, {
      scope: "POST /v1/projects",
      payload: { name: "Beta" },
      run,
    }).catch((error) => error as ApiHttpError);
    expect(conflictError).toBeInstanceOf(ApiHttpError);
    expect(conflictError.statusCode).toBe(409);
    expect(conflictError.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(executions).toBe(1);

    // Another principal reusing the same key and payload runs its own mutation.
    const other = await executeIdempotentMutation(
      db,
      requestWith({ "idempotency-key": "create-alpha" }),
      { tenantId: "tenant-a", principalId: "principal-b" },
      { scope: "POST /v1/projects", payload: { name: "Alpha" }, run },
    );
    expect(other.replayed).toBe(false);
    expect(executions).toBe(2);
  });

  it("never stores secret material in receipts and withholds it on replay", async () => {
    const auth = { tenantId: "tenant-a", principalId: "principal-a" };
    const secret = "sk_live_secret_value_123456";
    const run = async () => ({
      status: 200,
      body: {
        key: secret,
        hash: "abc",
        nested: { token: "tok_secret", list: ["Authorization: Bearer abcdef123"] },
      },
    });
    const first = await executeIdempotentMutation(db, requestWith({ "idempotency-key": "secret-key" }), auth, {
      scope: "POST /v1/test-secret",
      payload: {},
      run,
    });
    expect(first.body.key).toBe(secret);

    const stored = await db.one<{ response_body: unknown }>(
      `select response_body from idempotency_receipts where key = 'secret-key'`,
    );
    expect(JSON.stringify(stored)).not.toContain(secret);
    expect(JSON.stringify(stored)).not.toContain("tok_secret");
    expect(JSON.stringify(stored)).not.toContain("abcdef123");

    const replay = await executeIdempotentMutation(db, requestWith({ "idempotency-key": "secret-key" }), auth, {
      scope: "POST /v1/test-secret",
      payload: {},
      run,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.body.key).toBe("[REDACTED]");
    expect(JSON.stringify(replay.body)).not.toContain(secret);
    expect(redactReceiptValue({ value: secret })).toEqual({ value: "[REDACTED]" });
  });

  it("validates and binds opaque cursors to identity, filter and environment", () => {
    const codec = new CursorCodec("cursor-secret");
    const binding = {
      tenantId: "tenant-a",
      principalId: "principal-a",
      environmentId: "env-1",
      filterHash: "filter-hash",
    };
    const cursor = codec.encode(binding, { sort: "2026-01-01T00:00:00.000Z", id: "project-1" });
    expect(cursor).not.toContain("tenant-a");
    expect(cursor).not.toContain("env-1");
    expect(codec.decode(cursor, binding)).toEqual({ sort: "2026-01-01T00:00:00.000Z", id: "project-1" });

    for (const changed of [
      { ...binding, tenantId: "tenant-b" },
      { ...binding, principalId: "principal-b" },
      { ...binding, environmentId: "env-2" },
      { ...binding, filterHash: "other-filter" },
    ]) {
      const error = (() => {
        try {
          codec.decode(cursor, changed);
          return undefined;
        } catch (caught) {
          return caught as ApiHttpError;
        }
      })();
      expect(error?.statusCode).toBe(400);
      expect(error?.code).toBe("INVALID_CURSOR");
    }

    const tampered = `${cursor.slice(0, -1)}${cursor.endsWith("A") ? "B" : "A"}`;
    expect(() => codec.decode(tampered, binding)).toThrowError(/Cursor is invalid/);
  });

  it("rejects stale revisions and preserves the newest state", () => {
    expect(assertRevision(3, 3)).toBeUndefined();
    const conflict = (() => {
      try {
        assertRevision(4, 3, "project");
        return undefined;
      } catch (caught) {
        return caught as ApiHttpError;
      }
    })();
    expect(conflict?.statusCode).toBe(409);
    expect(conflict?.code).toBe("REVISION_CONFLICT");
    expect(conflict?.details).toEqual({ currentRevision: 4 });

    expect(parseExpectedRevision(requestWith({ "if-match": 'W/"7"' }))).toBe(7);
    expect(parseExpectedRevision(requestWith(), { revision: 5 })).toBe(5);
    expect(() => parseExpectedRevision(requestWith(), { revision: "5" })).toThrowError(/revision/);
    expect(() => parseExpectedRevision(requestWith({ "if-match": '"2"' }), { revision: 3 })).toThrowError(/disagree/);
    expect(revisionConflict(9).details).toEqual({ currentRevision: 9 });
  });

  it("parses pagination and keeps error envelopes uniform with safe fields", () => {
    expect(parsePagination({})).toEqual({ limit: 50 });
    expect(parsePagination({ limit: "10", cursor: "abc" })).toEqual({ limit: 10, cursor: "abc" });
    expect(() => parsePagination({ limit: "0" })).toThrowError(/limit must be/);
    expect(() => parsePagination({ limit: "999" })).toThrowError(/limit must be/);

    expect(
      errorEnvelope("req-1", "REVISION_CONFLICT", "stale", {
        fieldPath: "revision",
        retryable: false,
        details: { currentRevision: 2 },
      }),
    ).toEqual({
      error: {
        code: "REVISION_CONFLICT",
        message: "stale",
        requestId: "req-1",
        fieldPath: "revision",
        retryable: false,
        details: { currentRevision: 2 },
      },
    });
  });
});
