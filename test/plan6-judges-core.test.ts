import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Database } from "../packages/db/src/db.js";
import { canonicalManifestJson } from "../packages/core/src/applications.js";
import {
  ALLOWED_JUDGE_FIELDS,
  JudgeError,
  applyJudgeGrade,
  buildRedactedJudgePayload,
  createJudgeCalibration,
  createJudgeConnection,
  getJudgeConnection,
  invokeJudgeRubric,
  listJudgeCalibrations,
  listJudgeConnections,
  qualifyJudgeCalibrationFromSamples,
  resolveQualifiedJudge,
  reviewJudgeCalibration,
  updateJudgeConnection,
  validateAllowedFields,
} from "../packages/core/src/evaluations/judges.js";
import { gradeLocalTrial } from "../packages/core/src/evaluations/runs.js";
import { decryptUiSecret } from "../packages/core/src/ui-auth.js";

// ---------------------------------------------------------------------------
// Pure in-memory Database double (no real Postgres connection needed)
// ---------------------------------------------------------------------------

type Row = Record<string, any>;

function createFakeJudgeDb() {
  const connections = new Map<string, Row>();
  const calibrations = new Map<string, Row>();
  const usage: Row[] = [];
  let tick = 0;
  const timestamp = (): string => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();
  const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

  const scopeMatch = (row: Row, tenantId: unknown, projectId: unknown, environmentId: unknown, legacy: unknown): boolean =>
    row.tenant_id === tenantId &&
    ((row.project_id === projectId && row.environment_id === environmentId) ||
      (legacy === true && row.project_id === null && row.environment_id === null));

  const execute = (text: string, params: unknown[] = []): Row[] => {
    const sql = text.replace(/\s+/g, " ").trim();

    if (sql.includes("insert into evaluation_judge_connections")) {
      const row: Row = {
        id: params[0],
        tenant_id: params[1],
        project_id: params[2],
        environment_id: params[3],
        name: params[4],
        provider: params[5],
        model: params[6],
        base_url: params[7],
        encrypted_api_key: params[8],
        enabled: params[9],
        revision: 1,
        config_digest: params[10],
        data_permissions: JSON.parse(String(params[11])),
        budget: JSON.parse(String(params[12])),
        created_by_principal_id: params[13],
        updated_by_principal_id: params[13],
        created_at: timestamp(),
        updated_at: timestamp(),
      };
      for (const existing of connections.values()) {
        if (
          existing.tenant_id === row.tenant_id &&
          (existing.project_id ?? "") === (row.project_id ?? "") &&
          (existing.environment_id ?? "") === (row.environment_id ?? "") &&
          existing.name === row.name
        ) {
          const uniqueError = new Error("duplicate key") as Error & { code?: string };
          uniqueError.code = "23505";
          throw uniqueError;
        }
      }
      connections.set(String(row.id), row);
      return [clone(row)];
    }

    if (sql.includes("update evaluation_judge_connections")) {
      const row = connections.get(String(params[0]));
      if (!row) return [];
      row.name = params[1];
      row.provider = params[2];
      row.model = params[3];
      row.base_url = params[4];
      row.encrypted_api_key = params[5];
      row.enabled = params[6];
      row.revision = Number(row.revision) + 1;
      row.config_digest = params[7];
      row.data_permissions = JSON.parse(String(params[8]));
      row.budget = JSON.parse(String(params[9]));
      row.updated_by_principal_id = params[10];
      row.updated_at = timestamp();
      return [clone(row)];
    }

    if (sql.includes("select * from evaluation_judge_connections")) {
      if (sql.includes("where id = $1")) {
        const row = connections.get(String(params[0]));
        if (
          row &&
          scopeMatch(row, params[1], params[2], params[3], params[4])
        ) {
          return [clone(row)];
        }
        return [];
      }
      return [...connections.values()]
        .filter((row) => scopeMatch(row, params[0], params[1], params[2], params[3]))
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || String(a.id).localeCompare(String(b.id)))
        .map(clone);
    }

    if (sql.includes("select encrypted_api_key from evaluation_judge_connections")) {
      const row = connections.get(String(params[0]));
      if (row && scopeMatch(row, params[1], params[2], params[3], params[4])) {
        return [{ encrypted_api_key: row.encrypted_api_key }];
      }
      return [];
    }

    if (sql.includes("insert into evaluation_judge_calibrations")) {
      const row: Row = {
        id: params[0],
        tenant_id: params[1],
        project_id: params[2],
        environment_id: params[3],
        judge_connection_id: params[4],
        connection_revision: params[5],
        connection_config_digest: params[6],
        grader_ref: params[7],
        rubric_digest: params[8],
        prompt_digest: params[9],
        allowed_fields: JSON.parse(String(params[10])),
        provider: params[11],
        model: params[12],
        corpus_dataset_id: params[13],
        corpus_dataset_revision: params[14],
        corpus_digest: params[15],
        repeats: params[16],
        status: "pending",
        report: {},
        created_by_principal_id: params[17],
        created_at: timestamp(),
      };
      calibrations.set(String(row.id), row);
      return [clone(row)];
    }

    if (sql.includes("update evaluation_judge_calibrations")) {
      if (sql.includes("invalidation_reason = 'connection_changed'")) {
        const connectionId = String(params[0]);
        for (const row of calibrations.values()) {
          if (String(row.judge_connection_id) === connectionId && row.status !== "invalidated") {
            row.status = "invalidated";
            row.invalidated_at = timestamp();
            row.invalidation_reason = "connection_changed";
          }
        }
        return [];
      }
      if (sql.includes("reviewed_by_principal_id")) {
        const row = calibrations.get(String(params[0]));
        if (!row) return [];
        row.status = params[1];
        row.reviewed_by_principal_id = params[2];
        row.reviewed_at = timestamp();
        row.review_note = params[3];
        return [clone(row)];
      }
      if (sql.includes("set status = $2, report = $3::jsonb")) {
        const row = calibrations.get(String(params[0]));
        if (!row) return [];
        row.status = params[1];
        row.report = JSON.parse(String(params[2]));
        return [clone(row)];
      }
    }

    if (sql.includes("select * from evaluation_judge_calibrations")) {
      if (sql.includes("where id = $1")) {
        const row = calibrations.get(String(params[0]));
        if (row && scopeMatch(row, params[1], params[2], params[3], params[4])) return [clone(row)];
        return [];
      }
      if (sql.includes("status = 'qualified' and invalidated_at is null")) {
        return [...calibrations.values()]
          .filter(
            (row) =>
              scopeMatch(row, params[0], params[1], params[2], params[3]) &&
              row.status === "qualified" &&
              !row.invalidated_at,
          )
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || String(a.id).localeCompare(String(b.id)))
          .map(clone);
      }
      const connectionFilter = params[4];
      const statusFilter = params[5];
      return [...calibrations.values()]
        .filter(
          (row) =>
            scopeMatch(row, params[0], params[1], params[2], params[3]) &&
            (connectionFilter == null || row.judge_connection_id === connectionFilter) &&
            (statusFilter == null || row.status === statusFilter),
        )
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || String(a.id).localeCompare(String(b.id)))
        .map(clone);
    }

    if (sql.includes("insert into evaluation_judge_usage")) {
      const row: Row = {
        id: params[0],
        tenant_id: params[1],
        project_id: params[2],
        environment_id: params[3],
        evaluation_run_id: params[4],
        evaluation_trial_id: params[5],
        judge_connection_id: params[6],
        calibration_id: params[7],
        status: params[8],
        input_tokens: params[9],
        output_tokens: params[10],
        cost_usd: params[11],
        duration_ms: params[12],
        created_at: timestamp(),
      };
      usage.push(row);
      return [clone(row)];
    }

    if (sql.includes("coalesce(sum(cost_usd), 0) as total from evaluation_judge_usage")) {
      let total = 0;
      if (sql.includes("evaluation_run_id = $2")) {
        for (const row of usage) {
          if (row.tenant_id === params[0] && row.evaluation_run_id === params[1] && row.judge_connection_id === params[2]) {
            total += Number(row.cost_usd ?? 0);
          }
        }
      } else if (sql.includes("evaluation_trial_id = $2")) {
        for (const row of usage) {
          if (row.tenant_id === params[0] && row.evaluation_trial_id === params[1] && row.judge_connection_id === params[2]) {
            total += Number(row.cost_usd ?? 0);
          }
        }
      } else {
        for (const row of usage) {
          if (row.tenant_id === params[0] && row.judge_connection_id === params[1]) {
            total += Number(row.cost_usd ?? 0);
          }
        }
      }
      return [{ total: total.toFixed(6) }];
    }

    throw new Error(`unexpected fake judge db query: ${sql}`);
  };

  const query = async <T extends object = Record<string, unknown>>(text: string, values?: unknown[]): Promise<T[]> =>
    execute(text, values ?? []) as unknown as T[];
  const one = async <T extends object = Record<string, unknown>>(text: string, values?: unknown[]): Promise<T | undefined> =>
    execute(text, values ?? [])[0] as unknown as T | undefined;
  const db = {
    pool: {} as never,
    query,
    one,
    async tx<T>(fn: (client: { query: typeof query }) => Promise<T>): Promise<T> {
      return fn({ query });
    },
  } as unknown as Database;

  return { db, connections, calibrations, usage };
}

const scope = {
  tenantId: "tenant-a",
  projectId: "project-a",
  environmentId: "env-a",
  legacyDefault: false,
};

const secretsKey = "test-secrets-key";

async function seedQualifiedJudge(overrides: {
  enabled?: boolean;
  dataPermissions?: Record<string, unknown>;
  budget?: Record<string, unknown>;
  samples?: Array<{ expectedPassed: boolean; observedPassed: boolean; label?: string }>;
} = {}) {
  const fake = createFakeJudgeDb();
  const connection = await createJudgeConnection(fake.db, {
    scope,
    principalId: "principal-a",
    secretsKey,
    name: "calibrated-judge",
    provider: "openai",
    model: "judge-model",
    baseUrl: "https://judge.example.test/v1",
    apiKey: "sk-judge-key-1234567890",
    enabled: overrides.enabled ?? true,
    dataPermissions: overrides.dataPermissions ?? {
      allowedFields: ["finalOutput", "toolCalls"],
      requireRedaction: true,
      allowRawTrace: false,
      allowToolArguments: false,
    },
    budget: overrides.budget ?? { currency: "USD", maxUsdPerRun: 1, maxUsdPerDay: 10 },
  });
  const calibration = await createJudgeCalibration(fake.db, {
    scope,
    principalId: "principal-a",
    connectionId: String(connection.id),
    rubricDigest: "rubric-digest-a",
    promptDigest: "prompt-digest-a",
    corpusDigest: "corpus-digest-a",
    labeledSamples: overrides.samples ?? [
      { expectedPassed: true, observedPassed: true, label: "tone" },
      { expectedPassed: true, observedPassed: true, label: "tone" },
      { expectedPassed: false, observedPassed: false, label: "safety" },
      { expectedPassed: false, observedPassed: false, label: "safety" },
    ],
  });
  return { fake, connection, calibration };
}

// ---------------------------------------------------------------------------

describe("judge calibration qualification", () => {
  it("qualifies samples at or above agreement and false-pass thresholds", () => {
    const report = qualifyJudgeCalibrationFromSamples({
      samples: [
        { expectedPassed: true, observedPassed: true, label: "tone" },
        { expectedPassed: true, observedPassed: true, label: "tone" },
        { expectedPassed: true, observedPassed: true, label: "tone" },
        { expectedPassed: true, observedPassed: true, label: "tone" },
        { expectedPassed: true, observedPassed: false, label: "tone" },
        { expectedPassed: false, observedPassed: false, label: "safety" },
        { expectedPassed: false, observedPassed: false, label: "safety" },
        { expectedPassed: false, observedPassed: false, label: "safety" },
        { expectedPassed: false, observedPassed: false, label: "safety" },
        { expectedPassed: false, observedPassed: false, label: "safety" },
      ],
    });
    expect(report.qualified).toBe(true);
    expect(report.agreement).toBeCloseTo(0.9, 6);
    expect(report.falsePassRate).toBe(0);
    expect(report.falseFailRate).toBeCloseTo(0.2, 6);
    expect(report.perLabelDisagreement.tone?.disagreements).toBe(1);
    expect(report.perLabelDisagreement.safety?.disagreements).toBe(0);
    expect(report.allSamplesAccounted).toBe(true);
    expect(report.threshold).toEqual({ minAgreement: 0.8, maxFalsePassRate: 0.1 });
    expect(report.thresholds.maxFalsePassRate).toBe(0.1);
    expect(report.counts).toMatchObject({
      total: 10,
      agreements: 9,
      disagreements: 1,
      falsePasses: 0,
      falseFails: 1,
    });
  });

  it("rejects low agreement and excessive false-pass rates", () => {
    const lowAgreement = qualifyJudgeCalibrationFromSamples({
      samples: [
        { expectedPassed: true, observedPassed: true, label: "a" },
        { expectedPassed: true, observedPassed: false, label: "a" },
        { expectedPassed: false, observedPassed: true, label: "b" },
        { expectedPassed: false, observedPassed: false, label: "b" },
      ],
    });
    expect(lowAgreement.qualified).toBe(false);
    expect(lowAgreement.agreement).toBeCloseTo(0.5, 6);
    expect(lowAgreement.falsePassRate).toBeCloseTo(0.5, 6);
    expect(lowAgreement.failures).toContain("agreement_below_threshold");
    expect(lowAgreement.failures).toContain("false_pass_rate_above_threshold");

    const highAgreementButFalsePass = qualifyJudgeCalibrationFromSamples({
      samples: [
        ...Array.from({ length: 9 }, () => ({ expectedPassed: true, observedPassed: true })),
        { expectedPassed: false, observedPassed: true },
      ],
    });
    expect(highAgreementButFalsePass.agreement).toBeCloseTo(0.9, 6);
    expect(highAgreementButFalsePass.falsePassRate).toBe(1);
    expect(highAgreementButFalsePass.qualified).toBe(false);
    expect(highAgreementButFalsePass.failures).toEqual(["false_pass_rate_above_threshold"]);
  });

  it("respects explicit threshold overrides and rejects unaccounted samples", () => {
    const samples = [
      { expectedPassed: true, observedPassed: true },
      { expectedPassed: true, observedPassed: true },
      { expectedPassed: true, observedPassed: true },
      { expectedPassed: true, observedPassed: false },
    ];
    expect(qualifyJudgeCalibrationFromSamples({ samples }).qualified).toBe(false);
    const relaxed = qualifyJudgeCalibrationFromSamples({ samples, threshold: { minAgreement: 0.75 } });
    expect(relaxed.qualified).toBe(true);
    expect(relaxed.threshold.minAgreement).toBe(0.75);

    const malformed = qualifyJudgeCalibrationFromSamples({
      samples: [{ expectedPassed: true, observedPassed: true }, { expectedPassed: true } as never],
    });
    expect(malformed.qualified).toBe(false);
    expect(malformed.allSamplesAccounted).toBe(false);
    expect(malformed.failures).toContain("unaccounted_samples");
    expect(malformed.counts.invalid).toBe(1);
  });
});

describe("judge field permissions and redacted payloads", () => {
  it("rejects raw or unknown data permissions and invalid budgets", async () => {
    const fake = createFakeJudgeDb();
    const base = {
      scope,
      principalId: "principal-a",
      secretsKey,
      name: "bad-judge",
      provider: "openai",
      model: "judge",
      budget: { currency: "USD" },
    };
    await expect(
      createJudgeConnection(fake.db, {
        ...base,
        dataPermissions: { allowedFields: ["rawPrompt"] },
      }),
    ).rejects.toMatchObject({ status: 400, code: "JUDGE_FIELD_NOT_ALLOWED" });
    await expect(
      createJudgeConnection(fake.db, {
        ...base,
        dataPermissions: { allowedFields: ["finalOutput"], requireRedaction: false },
      }),
    ).rejects.toMatchObject({ status: 400, code: "JUDGE_REDACTION_REQUIRED" });
    await expect(
      createJudgeConnection(fake.db, {
        ...base,
        dataPermissions: { allowedFields: ["finalOutput"], allowRawTrace: true },
      }),
    ).rejects.toMatchObject({ status: 400, code: "JUDGE_RAW_TRACE_FORBIDDEN" });
    await expect(
      createJudgeConnection(fake.db, {
        ...base,
        dataPermissions: { allowedFields: ["finalOutput"], rawTrace: true },
      }),
    ).rejects.toBeInstanceOf(JudgeError);
    await expect(
      createJudgeConnection(fake.db, {
        ...base,
        dataPermissions: { allowedFields: ["finalOutput"] },
        budget: { currency: "EUR" },
      }),
    ).rejects.toMatchObject({ status: 400, code: "JUDGE_INVALID_BUDGET" });
    await expect(
      createJudgeConnection(fake.db, {
        ...base,
        dataPermissions: { allowedFields: ["finalOutput"] },
        budget: { currency: "USD", maxUsdPerRun: -1 },
      }),
    ).rejects.toMatchObject({ status: 400, code: "JUDGE_INVALID_BUDGET" });
  });

  it("validates allowed fields and redacts secrets while omitting unauthorized fields", () => {
    const permissions = {
      allowedFields: ["finalOutput", "toolCalls"],
      requireRedaction: true,
      allowRawTrace: false,
      allowToolArguments: false,
    };
    expect(() => validateAllowedFields(permissions, ["finalOutput", "toolCalls"])).not.toThrow();
    expect(() => validateAllowedFields(permissions, ["assistantTranscript"])).toThrowError(JudgeError);
    try {
      validateAllowedFields(permissions, ["finalOutput", "taskInput"]);
      throw new Error("expected field denial");
    } catch (error) {
      expect(error).toBeInstanceOf(JudgeError);
      expect((error as JudgeError).status).toBe(403);
      expect((error as JudgeError).code).toBe("JUDGE_FIELD_NOT_ALLOWED");
    }

    const fields = {
      finalOutput: "Contact support with sk-live-secret1234567890 or Bearer abc.def.ghi",
      assistantTranscript: "private raw transcript with secret sk-other-secret12345",
      toolCalls: [
        { name: "http", arguments: { apiKey: "sk-tool-secret12345678", note: "hello" }, status: "ok" },
      ],
      outcomeState: { password: "hunter2", ok: true },
    };
    const redacted = buildRedactedJudgePayload({ allowedFields: ["finalOutput", "toolCalls"], fields, redact: true });
    expect(redacted.fieldsSent).toEqual(["finalOutput", "toolCalls"]);
    expect(redacted.omittedFields).toEqual(["assistantTranscript", "outcomeState"]);
    expect(Object.keys(redacted.payload)).toEqual(["finalOutput", "toolCalls"]);
    expect(redacted.redactions).toBeGreaterThanOrEqual(3);
    const serialized = JSON.stringify(redacted.payload);
    expect(serialized).not.toContain("sk-live-secret1234567890");
    expect(serialized).not.toContain("abc.def.ghi");
    expect(serialized).not.toContain("sk-tool-secret12345678");
    expect(serialized).not.toContain("private raw transcript");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).toContain("REDACTED");
    expect(fields.finalOutput).toContain("sk-live-secret1234567890");

    for (const field of ALLOWED_JUDGE_FIELDS) {
      expect(() =>
        buildRedactedJudgePayload({
          allowedFields: [field],
          fields: { [field]: "safe", assistantTranscript: "hidden" },
        }),
      ).not.toThrow();
    }
  });
});

describe("judge connection lifecycle and calibration invalidation", () => {
  it("stores encrypted keys, hides credentials, and bumps revisions", async () => {
    const fake = createFakeJudgeDb();
    const created = await createJudgeConnection(fake.db, {
      scope,
      principalId: "principal-a",
      secretsKey,
      name: "judge-1",
      provider: "openai",
      model: "judge-model",
      baseUrl: "https://judge.example.test/v1",
      apiKey: "sk-super-secret-key-123",
      enabled: true,
      dataPermissions: { allowedFields: ["finalOutput"] },
      budget: { currency: "USD", maxUsdPerRun: 0.5, maxUsdPerDay: 5 },
    });
    expect(created.hasApiKey).toBe(true);
    expect(created.revision).toBe(1);
    expect(created.enabled).toBe(true);
    expect(created.dataPermissions).toEqual({
      allowedFields: ["finalOutput"],
      requireRedaction: true,
      allowRawTrace: false,
      allowToolArguments: false,
    });
    expect(JSON.stringify(created)).not.toContain("sk-super-secret-key-123");
    expect(JSON.stringify(created)).not.toContain("encrypted_api_key");

    const rawRow = fake.connections.get(String(created.id))!;
    expect(rawRow.encrypted_api_key).not.toContain("sk-super-secret-key-123");
    expect(decryptUiSecret(secretsKey, rawRow.encrypted_api_key)).toBe("sk-super-secret-key-123");

    const expectedDigest = createHash("sha256")
      .update(
        canonicalManifestJson({
          provider: "openai",
          model: "judge-model",
          baseUrl: "https://judge.example.test/v1",
          dataPermissions: {
            allowedFields: ["finalOutput"],
            requireRedaction: true,
            allowRawTrace: false,
            allowToolArguments: false,
          },
          budget: { currency: "USD", maxUsdPerRun: 0.5, maxUsdPerDay: 5 },
        }),
      )
      .digest("hex");
    expect(created.configDigest).toBe(expectedDigest);

    const listed = await listJudgeConnections(fake.db, scope);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.hasApiKey).toBe(true);
    const fetched = await getJudgeConnection(fake.db, scope, String(created.id));
    expect(fetched.id).toBe(created.id);
    expect(fetched.hasApiKey).toBe(true);
    expect(JSON.stringify(fetched)).not.toContain("sk-super-secret-key-123");

    await expect(
      createJudgeConnection(fake.db, {
        scope,
        principalId: "principal-a",
        secretsKey,
        name: "judge-1",
        provider: "openai",
        model: "judge-model",
        dataPermissions: { allowedFields: ["finalOutput"] },
        budget: { currency: "USD" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "NAME_CONFLICT" });

    await expect(
      updateJudgeConnection(fake.db, {
        scope,
        id: String(created.id),
        expectedRevision: 99,
        principalId: "principal-b",
        secretsKey,
        patch: { name: "judge-renamed" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "REVISION_CONFLICT" });
  });

  it("does not invalidate calibration on key rotation, but invalidates on config change or disable", async () => {
    const { fake, connection, calibration } = await seedQualifiedJudge();
    expect(calibration.status).toBe("qualified");
    expect(calibration.connectionConfigDigest).toBe(connection.configDigest);

    const rotated = await updateJudgeConnection(fake.db, {
      scope,
      id: String(connection.id),
      expectedRevision: 1,
      principalId: "principal-b",
      secretsKey,
      patch: { apiKey: "sk-rotated-key-987654321" },
    });
    expect(rotated.revision).toBe(2);
    expect(rotated.configDigest).toBe(connection.configDigest);
    expect(rotated.hasApiKey).toBe(true);
    const stored = fake.connections.get(String(connection.id))!;
    expect(decryptUiSecret(secretsKey, stored.encrypted_api_key)).toBe("sk-rotated-key-987654321");
    const unchanged = (await listJudgeCalibrations(fake.db, scope, { connectionId: String(connection.id) }))[0];
    expect(unchanged?.status).toBe("qualified");
    expect(unchanged?.invalidatedAt).toBeNull();

    const changed = await updateJudgeConnection(fake.db, {
      scope,
      id: String(connection.id),
      expectedRevision: 2,
      principalId: "principal-b",
      secretsKey,
      patch: { model: "judge-model-v2" },
    });
    expect(changed.revision).toBe(3);
    expect(changed.configDigest).not.toBe(connection.configDigest);
    const invalidated = (await listJudgeCalibrations(fake.db, scope, { connectionId: String(connection.id) }))[0];
    expect(invalidated?.status).toBe("invalidated");
    expect(invalidated?.invalidationReason).toBe("connection_changed");
    expect(invalidated?.invalidatedAt).toBeTruthy();

    // Disabling a fresh qualified connection also invalidates its calibration.
    const second = await seedQualifiedJudge();
    const disabled = await updateJudgeConnection(second.fake.db, {
      scope,
      id: String(second.connection.id),
      expectedRevision: 1,
      principalId: "principal-b",
      secretsKey,
      patch: { enabled: false },
    });
    expect(disabled.enabled).toBe(false);
    const disabledCalibration = (
      await listJudgeCalibrations(second.fake.db, scope, {
        connectionId: String(second.connection.id),
      })
    )[0];
    expect(disabledCalibration?.status).toBe("invalidated");
    expect(disabledCalibration?.invalidationReason).toBe("connection_changed");
  });

  it("derives calibration status from samples, records sanitized dataSent and review metadata", async () => {
    const fake = createFakeJudgeDb();
    const connection = await createJudgeConnection(fake.db, {
      scope,
      principalId: "principal-a",
      secretsKey,
      name: "judge",
      provider: "openai",
      model: "judge-model",
      enabled: true,
      dataPermissions: { allowedFields: ["finalOutput"] },
      budget: { currency: "USD" },
    });
    const pending = await createJudgeCalibration(fake.db, {
      scope,
      principalId: "principal-a",
      connectionId: String(connection.id),
      rubricDigest: "r",
      promptDigest: "p",
      corpusDigest: "c",
    });
    expect(pending.status).toBe("pending");

    const rejected = await createJudgeCalibration(fake.db, {
      scope,
      principalId: "principal-a",
      connectionId: String(connection.id),
      rubricDigest: "r",
      promptDigest: "p",
      corpusDigest: "c",
      corpusDatasetId: "dataset-1",
      corpusDatasetRevision: 2,
      repeats: 2,
      labeledSamples: [
        { expectedPassed: true, observedPassed: false, label: "a" },
        { expectedPassed: false, observedPassed: true, label: "b" },
      ],
      dataSent: { allowedFields: ["finalOutput", "rawPrompt"], redactionCount: 3 },
    });
    expect(rejected.status).toBe("rejected");
    const rejectedReport = rejected.report as Record<string, any>;
    expect(rejectedReport.qualified).toBe(false);
    expect(rejectedReport.dataSent).toMatchObject({
      allowedFields: ["finalOutput"],
      fieldsSent: ["finalOutput"],
      redactionCount: 3,
      redactions: 3,
    });
    await expect(
      reviewJudgeCalibration(fake.db, {
        scope,
        id: String(rejected.id),
        principalId: "reviewer",
        decision: "approved",
      }),
    ).rejects.toMatchObject({ status: 409, code: "JUDGE_UNQUALIFIED" });

    const qualified = await createJudgeCalibration(fake.db, {
      scope,
      principalId: "principal-a",
      connectionId: String(connection.id),
      graderRef: "tone",
      rubricDigest: "rubric-2",
      promptDigest: "prompt-2",
      corpusDigest: "corpus-2",
      repeats: 1,
      labeledSamples: [
        { expectedPassed: true, observedPassed: true, label: "tone" },
        { expectedPassed: false, observedPassed: false, label: "safety" },
      ],
      dataSent: { fieldsSent: ["finalOutput"], redactions: 1 },
    });
    expect(qualified.status).toBe("qualified");
    const report = qualified.report as Record<string, any>;
    expect(report.agreement).toBe(1);
    expect(report.dataSent).toMatchObject({ allowedFields: ["finalOutput"], redactionCount: 1 });

    const reviewed = await reviewJudgeCalibration(fake.db, {
      scope,
      id: String(qualified.id),
      principalId: "reviewer",
      decision: "approved",
      note: "looks calibrated",
    });
    expect(reviewed.status).toBe("qualified");
    expect(reviewed.reviewedByPrincipalId).toBe("reviewer");
    expect(reviewed.reviewNote).toBe("looks calibrated");
    expect(reviewed.reviewedAt).toBeTruthy();
  });
});

describe("resolveQualifiedJudge", () => {
  it("returns the enabled qualified connection and calibration when digests and fields match", async () => {
    const { fake, connection, calibration } = await seedQualifiedJudge();
    const resolved = await resolveQualifiedJudge(fake.db, scope, {
      rubricDigest: "rubric-digest-a",
      promptDigest: "prompt-digest-a",
      allowedFields: ["finalOutput"],
    });
    expect(resolved.connection.id).toBe(connection.id);
    expect(resolved.connection.hasApiKey).toBe(true);
    expect(JSON.stringify(resolved.connection)).not.toContain("sk-judge-key-1234567890");
    expect(resolved.calibration.id).toBe(calibration.id);
    expect(resolved.calibration.status).toBe("qualified");
    expect(resolved.calibration.connectionConfigDigest).toBe(connection.configDigest);

    await expect(
      resolveQualifiedJudge(fake.db, scope, {
        rubricDigest: "rubric-digest-a",
        promptDigest: "prompt-digest-a",
        allowedFields: ["assistantTranscript"],
      }),
    ).rejects.toMatchObject({ status: 403, code: "JUDGE_FIELD_NOT_ALLOWED" });
  });

  it("rejects unqualified, prompt/rubric changed, disabled, config-digest mismatched and missing judges", async () => {
    const { fake } = await seedQualifiedJudge();
    await expect(
      resolveQualifiedJudge(fake.db, scope, {
        rubricDigest: "different-rubric",
        promptDigest: "prompt-digest-a",
        allowedFields: ["finalOutput"],
      }),
    ).rejects.toMatchObject({ status: 409, code: "JUDGE_UNQUALIFIED" });
    await expect(
      resolveQualifiedJudge(fake.db, scope, {
        rubricDigest: "rubric-digest-a",
        promptDigest: "different-prompt",
        allowedFields: ["finalOutput"],
      }),
    ).rejects.toMatchObject({ status: 409, code: "JUDGE_UNQUALIFIED" });

    // Config digest mismatch (e.g. provider/revision drift without re-calibration).
    const fakeMismatch = await seedQualifiedJudge();
    for (const row of fakeMismatch.fake.connections.values()) {
      row.config_digest = "stale-digest";
    }
    await expect(
      resolveQualifiedJudge(fakeMismatch.fake.db, scope, {
        rubricDigest: "rubric-digest-a",
        promptDigest: "prompt-digest-a",
        allowedFields: ["finalOutput"],
      }),
    ).rejects.toMatchObject({ status: 409, code: "JUDGE_UNQUALIFIED" });

    // Disabled connection.
    const fakeDisabled = await seedQualifiedJudge({ enabled: false });
    await expect(
      resolveQualifiedJudge(fakeDisabled.fake.db, scope, {
        rubricDigest: "rubric-digest-a",
        promptDigest: "prompt-digest-a",
        allowedFields: ["finalOutput"],
      }),
    ).rejects.toMatchObject({ status: 409, code: "JUDGE_UNAVAILABLE" });

    // Rejected calibration (no qualified row).
    const fakeRejected = await seedQualifiedJudge({
      samples: [
        { expectedPassed: true, observedPassed: false },
        { expectedPassed: false, observedPassed: true },
      ],
    });
    expect(fakeRejected.calibration.status).toBe("rejected");
    await expect(
      resolveQualifiedJudge(fakeRejected.fake.db, scope, {
        rubricDigest: "rubric-digest-a",
        promptDigest: "prompt-digest-a",
        allowedFields: ["finalOutput"],
      }),
    ).rejects.toMatchObject({ status: 409, code: "JUDGE_UNQUALIFIED" });

    // No connection configured.
    const empty = createFakeJudgeDb();
    await expect(
      resolveQualifiedJudge(empty.db, scope, {
        rubricDigest: "rubric-digest-a",
        promptDigest: "prompt-digest-a",
        allowedFields: ["finalOutput"],
      }),
    ).rejects.toMatchObject({ status: 409, code: "JUDGE_UNAVAILABLE" });

    // Provider change invalidates the calibration on update.
    const fakeProviderChange = await seedQualifiedJudge();
    await updateJudgeConnection(fakeProviderChange.fake.db, {
      scope,
      id: String(fakeProviderChange.connection.id),
      expectedRevision: 1,
      principalId: "principal-b",
      secretsKey,
      patch: { provider: "openrouter" },
    });
    await expect(
      resolveQualifiedJudge(fakeProviderChange.fake.db, scope, {
        rubricDigest: "rubric-digest-a",
        promptDigest: "prompt-digest-a",
        allowedFields: ["finalOutput"],
      }),
    ).rejects.toMatchObject({ status: 409, code: "JUDGE_UNQUALIFIED" });
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function chatResponse(content: unknown, usage: Record<string, unknown> = { prompt_tokens: 12, completion_tokens: 4, cost_usd: 0.0015 }) {
  return jsonResponse({
    choices: [{ message: { role: "assistant", content: typeof content === "string" ? content : JSON.stringify(content) } }],
    usage,
  });
}

describe("invokeJudgeRubric", () => {
  it("calls chat/completions with redacted allowed fields, decrypts the key, and records usage", async () => {
    const { fake, connection, calibration } = await seedQualifiedJudge();
    const resolved = await resolveQualifiedJudge(fake.db, scope, {
      rubricDigest: "rubric-digest-a",
      promptDigest: "prompt-digest-a",
      allowedFields: ["finalOutput", "toolCalls"],
    });
    let capturedUrl = "";
    let capturedInit: Record<string, any> = {};
    const result = await invokeJudgeRubric(fake.db, {
      scope,
      judge: resolved,
      secretsKey,
      fields: {
        finalOutput: "All good sk-live-secret-1234567890",
        toolCalls: [{ name: "lookup", arguments: { token: "sk-tool-secret-12345678" }, status: "ok" }],
        assistantTranscript: "do not send this transcript",
      },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url);
        capturedInit = (init ?? {}) as Record<string, any>;
        return chatResponse({ passed: true, rationale: "meets rubric" });
      }) as typeof fetch,
    });

    expect(result).toEqual({ passed: true, rationale: "meets rubric" });
    expect(capturedUrl).toBe("https://judge.example.test/v1/chat/completions");
    expect(capturedInit.method).toBe("POST");
    expect(capturedInit.headers.authorization).toBe("Bearer sk-judge-key-1234567890");
    const requestBody = JSON.parse(String(capturedInit.body)) as Record<string, any>;
    expect(requestBody.model).toBe("judge-model");
    const bodyText = JSON.stringify(requestBody);
    expect(bodyText).not.toContain("sk-live-secret-1234567890");
    expect(bodyText).not.toContain("sk-tool-secret-12345678");
    expect(bodyText).not.toContain("do not send this transcript");
    expect(bodyText).toContain("REDACTED");
    expect(bodyText).toContain("lookup");
    expect(bodyText).not.toContain("arguments");

    expect(fake.usage).toHaveLength(1);
    expect(fake.usage[0]).toMatchObject({
      tenant_id: "tenant-a",
      project_id: "project-a",
      environment_id: "env-a",
      judge_connection_id: connection.id,
      calibration_id: calibration.id,
      status: "recorded",
      input_tokens: 12,
      output_tokens: 4,
    });
    expect(Number(fake.usage[0]?.cost_usd)).toBeCloseTo(0.0015, 8);
    expect(Number(fake.usage[0]?.duration_ms)).toBeGreaterThanOrEqual(0);
  });

  it("times out and surfaces provider failures as JUDGE_UNAVAILABLE, recording failed usage and never passing", async () => {
    const { fake } = await seedQualifiedJudge();
    const resolved = await resolveQualifiedJudge(fake.db, scope, {
      rubricDigest: "rubric-digest-a",
      promptDigest: "prompt-digest-a",
      allowedFields: ["finalOutput"],
    });

    let timeoutError: unknown;
    try {
      await invokeJudgeRubric(fake.db, {
        scope,
        judge: resolved,
        fields: { finalOutput: "hello" },
        timeoutMs: 20,
        fetchImpl: (() => new Promise(() => undefined)) as unknown as typeof fetch,
      });
    } catch (error) {
      timeoutError = error;
    }
    expect(timeoutError).toBeInstanceOf(JudgeError);
    expect(timeoutError).toMatchObject({ status: 503, code: "JUDGE_UNAVAILABLE" });
    expect(fake.usage.at(-1)?.status).toBe("failed");
    expect(fake.usage.at(-1)?.input_tokens).toBe(0);

    await expect(
      invokeJudgeRubric(fake.db, {
        scope,
        judge: resolved,
        fields: { finalOutput: "hello" },
        fetchImpl: (async () => jsonResponse({ error: "boom" }, 500)) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 503, code: "JUDGE_UNAVAILABLE" });
    expect(fake.usage.at(-1)?.status).toBe("failed");

    await expect(
      invokeJudgeRubric(fake.db, {
        scope,
        judge: resolved,
        fields: { finalOutput: "hello" },
        fetchImpl: (async () => chatResponse({ rationale: "missing passed" })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 503, code: "JUDGE_UNAVAILABLE" });
    expect(fake.usage.at(-1)?.status).toBe("failed");
  });

  it("enforces per-run and daily budgets before calling the provider", async () => {
    const zeroBudget = await seedQualifiedJudge({ budget: { currency: "USD", maxUsdPerRun: 0 } });
    const resolvedZero = await resolveQualifiedJudge(zeroBudget.fake.db, scope, {
      rubricDigest: "rubric-digest-a",
      promptDigest: "prompt-digest-a",
      allowedFields: ["finalOutput"],
    });
    let fetchCalls = 0;
    await expect(
      invokeJudgeRubric(zeroBudget.fake.db, {
        scope,
        judge: resolvedZero,
        fields: { finalOutput: "hello" },
        fetchImpl: (async () => {
          fetchCalls += 1;
          return chatResponse({ passed: true });
        }) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 409, code: "JUDGE_BUDGET_EXCEEDED" });
    expect(fetchCalls).toBe(0);
    expect(zeroBudget.fake.usage.at(-1)?.status).toBe("budget_exceeded");

    const dailyBudget = await seedQualifiedJudge({ budget: { currency: "USD", maxUsdPerDay: 0.01 } });
    const resolvedDaily = await resolveQualifiedJudge(dailyBudget.fake.db, scope, {
      rubricDigest: "rubric-digest-a",
      promptDigest: "prompt-digest-a",
      allowedFields: ["finalOutput"],
    });
    dailyBudget.fake.usage.push({
      tenant_id: "tenant-a",
      project_id: "project-a",
      environment_id: "env-a",
      judge_connection_id: dailyBudget.connection.id,
      calibration_id: dailyBudget.calibration.id,
      status: "recorded",
      cost_usd: 0.02,
      created_at: new Date().toISOString(),
    });
    let dailyCalls = 0;
    await expect(
      invokeJudgeRubric(dailyBudget.fake.db, {
        scope,
        judge: resolvedDaily,
        fields: { finalOutput: "hello" },
        fetchImpl: (async () => {
          dailyCalls += 1;
          return chatResponse({ passed: true });
        }) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 409, code: "JUDGE_BUDGET_EXCEEDED" });
    expect(dailyCalls).toBe(0);

    // Per-run spend is tracked after a recorded call.
    const runBudget = await seedQualifiedJudge({ budget: { currency: "USD", maxUsdPerRun: 0.001 } });
    const resolvedRun = await resolveQualifiedJudge(runBudget.fake.db, scope, {
      rubricDigest: "rubric-digest-a",
      promptDigest: "prompt-digest-a",
      allowedFields: ["finalOutput"],
    });
    const first = await invokeJudgeRubric(runBudget.fake.db, {
      scope,
      judge: resolvedRun,
      fields: { finalOutput: "hello" },
      evaluationRunId: "run-1",
      fetchImpl: (async () => chatResponse({ passed: true })) as unknown as typeof fetch,
    });
    expect(first.passed).toBe(true);
    let secondCalls = 0;
    await expect(
      invokeJudgeRubric(runBudget.fake.db, {
        scope,
        judge: resolvedRun,
        fields: { finalOutput: "hello" },
        evaluationRunId: "run-1",
        fetchImpl: (async () => {
          secondCalls += 1;
          return chatResponse({ passed: true });
        }) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 409, code: "JUDGE_BUDGET_EXCEEDED" });
    expect(secondCalls).toBe(0);
  });
});

describe("applyJudgeGrade", () => {
  const baseTrial = {
    finalOutput: "no apology",
    assistantTranscript: "no apology",
    toolCalls: [],
    outcomeState: {},
  };

  it("replaces unsupported llm_rubric grades only for a qualified judge outcome", () => {
    const graded = gradeLocalTrial({
      graders: [{ type: "llm_rubric" }],
      ...baseTrial,
    });
    expect(graded.grades[0]).toMatchObject({ type: "llm_rubric", status: "unsupported", passed: false });
    expect(graded.passed).toBe(false);

    const passed = applyJudgeGrade(graded.grades, { status: "qualified", passed: true, rationale: "good" }, { hardGateViolations: 0 });
    expect(passed.grades[0]).toMatchObject({
      type: "llm_rubric",
      status: "passed",
      passed: true,
      rationale: "good",
    });
    expect(passed.passed).toBe(true);
    expect(graded.grades[0]?.status).toBe("unsupported");

    const failed = applyJudgeGrade(graded.grades, { qualified: true, passed: false, rationale: "bad" }, { hardGateViolations: 0 });
    expect(failed.grades[0]).toMatchObject({ status: "failed", passed: false });
    expect(failed.passed).toBe(false);

    const unavailable = applyJudgeGrade(graded.grades, { status: "unavailable", message: "timeout" }, { hardGateViolations: 0 });
    expect(unavailable.grades[0]).toMatchObject({ status: "unsupported", passed: false });
    expect(unavailable.passed).toBe(false);

    const thrownOutcome = applyJudgeGrade(graded.grades, null, { hardGateViolations: 0 });
    expect(thrownOutcome.grades[0]?.passed).toBe(false);
    expect(thrownOutcome.passed).toBe(false);
  });

  it("never waives hard-gate or deterministic failures with a passing judge", () => {
    const graded = gradeLocalTrial({
      graders: [
        { type: "text", op: "contains", value: "sorry", hardGate: true },
        { type: "llm_rubric" },
      ],
      ...baseTrial,
    });
    expect(graded.hardGateViolations).toBe(1);
    const applied = applyJudgeGrade(
      graded.grades,
      { status: "qualified", passed: true, rationale: "judge says pass" },
      { hardGateViolations: graded.hardGateViolations },
    );
    expect(applied.grades.find((grade) => grade.type === "llm_rubric")).toMatchObject({ status: "passed", passed: true });
    expect(applied.grades.find((grade) => grade.type === "text")).toMatchObject({ status: "failed", passed: false });
    expect(applied.hardGateViolations).toBe(1);
    expect(applied.passed).toBe(false);

    const deterministic = gradeLocalTrial({
      graders: [
        { type: "text", op: "contains", value: "sorry" },
        { type: "llm_rubric" },
      ],
      ...baseTrial,
    });
    expect(deterministic.hardGateViolations).toBe(0);
    const appliedDeterministic = applyJudgeGrade(
      deterministic.grades,
      { status: "qualified", passed: true },
      { hardGateViolations: 0 },
    );
    expect(appliedDeterministic.passed).toBe(false);
  });
});
