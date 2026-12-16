import { describe, expect, it } from "vitest";
import type { Database } from "../packages/db/src/db.js";
import type { ToolConfig } from "../packages/contracts/src/types.js";
import type { CatalogScope } from "../packages/core/src/evaluations/catalog.js";
import {
  buildReplayObservationMap,
  buildSandboxIsolationMarker,
  extractReplayObservations,
  gradeReplayObservation,
  isToolSandboxSafe,
  sandboxCapabilityPolicy,
  validateReplayAvailability,
  type ReplayObservation,
} from "../packages/core/src/evaluations/isolation.js";
import { previewEvaluation } from "../packages/core/src/evaluations/preview.js";
import { evaluationTrialReplayObservations } from "../packages/core/src/evaluations/runs.js";

const scope: CatalogScope = {
  tenantId: "tenant-a",
  projectId: null,
  environmentId: null,
  legacyDefault: false,
};

const suitePayload = {
  schemaVersion: "1.0",
  id: "replay-suite",
  title: "Replay suite",
  tasks: [
    {
      id: "tone",
      turns: [{ content: "Technician is late" }],
      graders: [{ type: "text", op: "contains", value: "sorry" }],
    },
  ],
};

function validObservation(overrides: Partial<ReplayObservation> = {}): ReplayObservation {
  return {
    finalOutput: "sorry, we are checking now",
    assistantTranscript: "sorry, we are checking now",
    toolCalls: [{ name: "availability", arguments: { customerId: "c1" }, status: "ok" }],
    outcomeState: { order: { status: "booked" } },
    ...overrides,
  };
}

function makePreviewDb(options: {
  suitePayload?: unknown;
  sourceRun?: Record<string, any>;
  sourceTrials?: Array<Record<string, any>>;
  versionConfig?: Record<string, any>;
}) {
  const payload = options.suitePayload ?? suitePayload;
  const suiteResource = {
    id: "suite-1",
    tenant_id: "tenant-a",
    project_id: null,
    environment_id: null,
    name: "replay-suite",
  };
  const suiteRevision = {
    id: "suite-rev-1",
    suite_id: "suite-1",
    tenant_id: "tenant-a",
    revision: 1,
    status: "published",
    payload,
    digest: "suite-digest-1",
    dependencies: {},
  };
  const versionConfig =
    options.versionConfig ??
    {
      instructions: "Coordinate jobs.",
      model: { model: "unpriced-expensive-model" },
      tools: [],
    };
  const versionRow = {
    id: "version-1",
    agent_id: "agent-1",
    version: 1,
    config: versionConfig,
  };
  const agentRow = { id: "agent-1", name: "candidate-agent" };

  const one = async (text: string, values: unknown[] = []): Promise<any> => {
    const sql = text.replace(/\s+/g, " ").trim().toLowerCase();
    if (sql.startsWith("select * from evaluation_suites where id = $1")) return suiteResource;
    if (sql.includes("from evaluation_suite_revisions")) return suiteRevision;
    if (sql.includes("from evaluation_runs where id = $1")) {
      if (
        options.sourceRun &&
        values[0] === options.sourceRun.id &&
        values[1] === (options.sourceRun.tenant_id ?? "tenant-a")
      ) {
        return options.sourceRun;
      }
      return undefined;
    }
    if (sql.includes("from agent_versions where id = $1 and agent_id = $2")) {
      return values[0] === versionRow.id && values[1] === versionRow.agent_id
        ? versionRow
        : undefined;
    }
    if (sql.includes("select agent_id from agent_versions where id = $1")) {
      return values[0] === versionRow.id ? { agent_id: versionRow.agent_id } : undefined;
    }
    if (sql.includes("from agents where id = $1")) {
      return values[0] === agentRow.id ? agentRow : undefined;
    }
    if (sql.includes("from environment_pointers")) return undefined;
    if (sql.includes("from deployments")) return undefined;
    return undefined;
  };

  const query = async (text: string, values: unknown[] = []): Promise<any[]> => {
    const sql = text.replace(/\s+/g, " ").trim().toLowerCase();
    if (sql.includes("from evaluation_trials")) {
      if (options.sourceRun && values[0] === options.sourceRun.id) {
        return options.sourceTrials ?? [];
      }
      return [];
    }
    return [];
  };

  return {
    pool: undefined as never,
    one: one as Database["one"],
    query: query as Database["query"],
    tx: async <T>(fn: (client: any) => Promise<T>): Promise<T> =>
      fn({ query: async () => ({ rows: [] }) }),
  } as Database;
}

function completedSourceRun(overrides: Record<string, any> = {}) {
  return {
    id: "run-source-1",
    tenant_id: "tenant-a",
    project_id: null,
    environment_id: null,
    suite_id: "suite-1",
    suite_revision: 1,
    suite_digest: "suite-digest-1",
    definition_digest: null,
    preview_digest: "preview-digest-1",
    payload_hash: "payload-hash-1",
    mode: "mock",
    status: "completed",
    candidate: { agentId: "agent-1", versionId: "version-1" },
    invalidated_at: null,
    completed_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("Plan 6 AGT-73 replay preview", () => {
  it("blocks replay with a missing trial observation and requires replayOfRunId", async () => {
    const db = makePreviewDb({
      sourceRun: completedSourceRun(),
      sourceTrials: [
        {
          id: "trial-1",
          trial_id: "tone:1",
          task_id: "tone",
          trial: 1,
          status: "completed",
          execution_summary: { finalOutput: "sorry", toolCalls: [] },
          replay_observations: null,
        },
      ],
    });
    const missing = await previewEvaluation(db, {
      scope,
      principalId: "principal-a",
      suiteId: "suite-1",
      mode: "replay",
      replayOfRunId: "run-source-1",
    });
    expect(missing.isolationMode).toBe("replay-recorded");
    expect(missing.blockers).toContainEqual(
      expect.objectContaining({
        path: "/replay/tone:1",
        code: "REPLAY_OBSERVATION_MISSING",
      }),
    );
    expect(
      missing.blockers.find((entry) => entry.code === "REPLAY_OBSERVATION_MISSING")?.remedy,
    ).toBeTruthy();

    const missingTarget = await previewEvaluation(db, {
      scope,
      principalId: "principal-a",
      suiteId: "suite-1",
      mode: "replay",
    });
    expect(missingTarget.blockers).toContainEqual(
      expect.objectContaining({ path: "/replayOfRunId", code: "REPLAY_TARGET_REQUIRED" }),
    );
  });

  it("maps valid recorded observations, regrades without pricing, and digests the source run", async () => {
    const observation = validObservation();
    const db = makePreviewDb({
      sourceRun: completedSourceRun(),
      sourceTrials: [
        {
          id: "trial-1",
          trial_id: "tone:1",
          task_id: "tone",
          trial: 1,
          status: "completed",
          execution_summary: {
            costUsd: 0.25,
            totalTokens: 120,
            ...observation,
          },
          replay_observations: null,
        },
      ],
    });
    const preview = await previewEvaluation(db, {
      scope,
      principalId: "principal-a",
      suiteId: "suite-1",
      mode: "replay",
      replayOfRunId: "run-source-1",
      budget: { currency: "USD", limitMinor: 500, hardLimit: true },
    });
    expect(preview.blockers).toEqual([]);
    expect(preview.isolationMode).toBe("replay-recorded");
    expect(preview.replayOfRunId).toBe("run-source-1");
    expect(preview.isolation).toMatchObject({
      mode: "replay-recorded",
      memory: false,
      replayOfRunId: "run-source-1",
    });
    expect(preview.isolation.sourceRunDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(preview.candidate).toMatchObject({ agentId: "agent-1", versionId: "version-1" });
    expect(preview.budget).toMatchObject({ pricingCovered: true, estimatedUsd: 0 });
    expect(preview.capabilities.memory).toBe(false);
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/);

    const changedSourceDb = makePreviewDb({
      sourceRun: completedSourceRun({ suite_digest: "suite-digest-2" }),
      sourceTrials: [
        {
          id: "trial-1",
          trial_id: "tone:1",
          task_id: "tone",
          trial: 1,
          status: "completed",
          execution_summary: { ...observation },
          replay_observations: null,
        },
      ],
    });
    const changed = await previewEvaluation(changedSourceDb, {
      scope,
      principalId: "principal-a",
      suiteId: "suite-1",
      mode: "replay",
      replayOfRunId: "run-source-1",
      budget: { currency: "USD", limitMinor: 500, hardLimit: true },
    });
    expect(changed.previewDigest).not.toBe(preview.previewDigest);
  });

  it("blocks replay target that is not completed or invalidated", async () => {
    const db = makePreviewDb({
      sourceRun: completedSourceRun({ status: "failed" }),
      sourceTrials: [],
    });
    const preview = await previewEvaluation(db, {
      scope,
      principalId: "principal-a",
      suiteId: "suite-1",
      mode: "replay",
      replayOfRunId: "run-source-1",
    });
    expect(preview.blockers).toContainEqual(
      expect.objectContaining({ path: "/replayOfRunId", code: "REPLAY_TARGET_NOT_COMPLETED" }),
    );

    const missingDb = makePreviewDb({});
    const notFound = await previewEvaluation(missingDb, {
      scope,
      principalId: "principal-a",
      suiteId: "suite-1",
      mode: "replay",
      replayOfRunId: "run-missing",
    });
    expect(notFound.blockers).toContainEqual(
      expect.objectContaining({ path: "/replayOfRunId", code: "REPLAY_TARGET_NOT_FOUND" }),
    );
  });
});

describe("Plan 6 AGT-73 isolation module", () => {
  it("builds replay observation map and accepts direct or structured observations", () => {
    const observation = validObservation();
    const direct = extractReplayObservations({
      execution_summary: {
        costUsd: 0.1,
        totalTokens: 42,
        ...observation,
      },
    });
    expect(direct).toEqual({ ...observation, metrics: { costUsd: 0.1, totalTokens: 42 } });
    expect(evaluationTrialReplayObservations({ ...observation })).toEqual(observation);

    const structured: ReplayObservation = {
      finalOutput: "recorded output",
      assistantTranscript: "assistant transcript",
      toolCalls: [],
      outcomeState: { status: "done" },
    };
    expect(
      extractReplayObservations({
        execution_summary: { replayObservations: structured },
      }),
    ).toEqual(structured);
    expect(
      extractReplayObservations({
        execution_summary: {},
        replay_observations: structured,
      }),
    ).toEqual(structured);
    expect(
      extractReplayObservations({
        execution_summary: { finalOutput: "only output", toolCalls: [] },
      }),
    ).toBeUndefined();

    const map = buildReplayObservationMap([
      { trial_id: "tone:1", execution_summary: { ...observation } },
      { trial_id: "tone:2", execution_summary: {} },
    ]);
    expect([...map.keys()]).toEqual(["tone:1"]);
    expect(map.get("tone:1")).toEqual(observation);
  });

  it("validates all expected expanded trials and reports missing observations", () => {
    const observation = validObservation();
    const valid = validateReplayAvailability({
      suitePayload,
      datasetsByName: new Map(),
      repeat: 1,
      sourceTrials: [
        { trial_id: "tone:1", execution_summary: { ...observation } },
      ],
    });
    expect(valid.missingTrialIds).toEqual([]);
    expect(valid.observations.get("tone:1")).toEqual(observation);

    const missing = validateReplayAvailability({
      suitePayload,
      datasetsByName: new Map(),
      repeat: 2,
      sourceTrials: [
        { trial_id: "tone:1", execution_summary: { ...observation } },
        { trial_id: "tone:2", execution_summary: null },
      ],
    });
    expect(missing.missingTrialIds).toEqual(["tone:2"]);
    expect([...missing.observations.keys()]).toEqual(["tone:1"]);
  });

  it("grades recorded replay observations purely with no tool or model calls", () => {
    const observation: ReplayObservation = validObservation({
      finalOutput: "sorry, your order is booked",
      assistantTranscript: "sorry, your order is booked",
      toolCalls: [
        { name: "availability", arguments: { customerId: "c1" }, status: "ok" },
        { name: "notify", arguments: {}, status: "error" },
      ],
    });
    const result = gradeReplayObservation(
      {
        graders: [
          { type: "text", op: "contains", value: "sorry" },
          { type: "tool_calls", op: "must_call", name: "availability", requireSuccess: true },
          { type: "tool_calls", op: "must_not_call", name: "http_tool" },
          { type: "outcome_state", op: "equals", path: "order.status", value: "booked" },
        ],
      },
      observation,
    );
    expect(result).toMatchObject({ score: 1, passed: true, hardGateViolations: 0 });
    expect(result.grades).toHaveLength(4);
    expect(result.grades.every((grade) => grade.passed)).toBe(true);

    const failing = gradeReplayObservation(
      {
        graders: [
          { type: "text", op: "contains", value: "magic", hardGate: true },
          { type: "tool_calls", op: "must_call", name: "missing" },
        ],
      },
      observation,
    );
    expect(failing.passed).toBe(false);
    expect(failing.hardGateViolations).toBe(1);
  });

  it("blocks sandbox memory requirements in preview and capability policy", async () => {
    const memorySuite = {
      ...suitePayload,
      tasks: [
        {
          id: "remember",
          turns: [{ content: "Remember my technician" }],
          requiresMemory: true,
          graders: [{ type: "text", op: "contains", value: "ok" }],
        },
      ],
    };
    const db = makePreviewDb({
      suitePayload: memorySuite,
      versionConfig: {
        instructions: "Coordinate jobs.",
        model: { model: "mock" },
        tools: [
          {
            name: "availability",
            description: "Check availability",
            kind: "echo",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    });
    const preview = await previewEvaluation(db, {
      scope,
      principalId: "principal-a",
      suiteId: "suite-1",
      mode: "sandbox",
      target: { versionId: "version-1" },
    });
    expect(preview.isolationMode).toBe("sandbox-test-deployment");
    expect(preview.capabilities.memory).toBe(false);
    expect(preview.isolation).toMatchObject({
      mode: "sandbox-test-deployment",
      memory: false,
      allowTools: ["availability"],
      blockedTools: [],
    });
    expect(preview.blockers).toContainEqual(
      expect.objectContaining({
        path: "/tasks/remember/requiresMemory",
        code: "MEMORY_ISOLATION_UNAVAILABLE",
      }),
    );

    const graderSuite = {
      ...suitePayload,
      tasks: [
        {
          id: "recall",
          turns: [{ content: "Recall" }],
          graders: [{ type: "memory_recall", op: "contains", value: "Ada" }],
        },
      ],
    };
    expect(sandboxCapabilityPolicy({ tools: [] }, graderSuite).blockedMemoryReason).toBeTruthy();
    expect(sandboxCapabilityPolicy({ memory: true }, suitePayload).blockedMemoryReason).toBeTruthy();
    expect(
      sandboxCapabilityPolicy({ memory: { enabled: true } }, suitePayload).blockedMemoryReason,
    ).toBeTruthy();
    expect(
      sandboxCapabilityPolicy({ memory: { enabled: false }, tools: [] }, suitePayload)
        .blockedMemoryReason,
    ).toBeUndefined();
  });

  it("enforces sandbox tool policy: excludes http/mcp/credentialed tools and allows echo", () => {
    const echo: ToolConfig = {
      name: "echo",
      description: "Echo",
      inputSchema: { type: "object", properties: {} },
      kind: "echo",
    };
    const builtin: ToolConfig = {
      name: "builtin_lookup",
      description: "Builtin local",
      inputSchema: { type: "object", properties: {} },
      kind: "custom",
      source: "builtin",
      risk: "read",
    };
    const http: ToolConfig = {
      name: "http_tool",
      description: "HTTP",
      inputSchema: { type: "object", properties: {} },
      kind: "http",
      url: "https://api.example.test/action",
      method: "POST",
    };
    const mcp: ToolConfig = {
      name: "mcp_tool",
      description: "MCP",
      inputSchema: { type: "object", properties: {} },
      kind: "mcp",
      connectionId: "conn-1",
    };
    const credentialedEcho: ToolConfig = {
      ...echo,
      name: "credentialed_echo",
      secretRef: "secret:prod",
    };
    const managed: ToolConfig = {
      name: "managed_tool",
      description: "Managed",
      inputSchema: { type: "object", properties: {} },
      kind: "custom",
      connectionId: "conn-2",
    };
    expect(isToolSandboxSafe(echo)).toBe(true);
    expect(isToolSandboxSafe(builtin)).toBe(true);
    expect(isToolSandboxSafe(http)).toBe(false);
    expect(isToolSandboxSafe(mcp)).toBe(false);
    expect(isToolSandboxSafe(credentialedEcho)).toBe(false);
    expect(isToolSandboxSafe(managed)).toBe(false);

    const policy = sandboxCapabilityPolicy(
      { tools: [echo, builtin, http, mcp, credentialedEcho, managed] },
      suitePayload,
    );
    expect(policy.allowTools).toEqual(["builtin_lookup", "echo"]);
    expect(policy.blockedTools).toEqual(
      expect.arrayContaining(["credentialed_echo", "http_tool", "managed_tool", "mcp_tool"]),
    );
    expect(policy.blockedMemoryReason).toBeUndefined();

    const first = buildSandboxIsolationMarker("run-1", "tone:1");
    const repeat = buildSandboxIsolationMarker("run-1", "tone:2");
    expect(first).not.toBe(repeat);
    expect(buildSandboxIsolationMarker("run-1", "tone:1")).toBe(first);
  });
});
