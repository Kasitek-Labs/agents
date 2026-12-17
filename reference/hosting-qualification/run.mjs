#!/usr/bin/env node
// Hosting qualification scenario runner (AGT-54).
//
// Runs identical public-client and console scenarios through endpoints and
// environment bindings only; the same script works for Community self-hosted
// and hosted targets. It produces a raw HostingQualificationObservation for
// the Evals `qualify hosting report` normalizer/gate.
//
// Required env/options: baseUrl + apiKey (or QUALIFICATION_BASE_URL /
// QUALIFICATION_API_KEY / AGENT_BASE_URL / AGENT_API_KEY). For cross-tenant
// isolation provide QUALIFICATION_CROSS_TENANT_API_KEY. For an external
// fixture backend provide QUALIFICATION_FIXTURE_BASE_URL and ensure the target
// has QUALIFICATION_FIXTURE_TOKEN configured for env secret resolution.
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const CATALOG_CHECKS = [
  "first-run-time",
  "second-agent-creation",
  "verified-domain-write",
  "grant-isolation",
  "denial",
  "rollback-guard",
  "crash-fixture",
  "console-mirror",
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function redactError(error, secrets) {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 6) {
      message = message.split(secret).join("[REDACTED]");
    }
  }
  message = message
    .replace(/\bsk_[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  return message.slice(0, 500);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function toFiniteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

export async function runHostingQualificationScenario(options = {}) {
  const baseUrl = String(
    options.baseUrl ??
      process.env.QUALIFICATION_BASE_URL ??
      process.env.AGENT_BASE_URL ??
      "http://127.0.0.1:3100",
  ).replace(/\/$/, "");
  const apiKey = options.apiKey ?? process.env.QUALIFICATION_API_KEY ?? process.env.AGENT_API_KEY;
  if (!apiKey) throw new Error("apiKey is required (QUALIFICATION_API_KEY or AGENT_API_KEY)");
  const deploymentKind = String(
    options.deploymentKind ?? process.env.QUALIFICATION_DEPLOYMENT_KIND ?? "community-self-hosted",
  );
  if (deploymentKind !== "community-self-hosted" && deploymentKind !== "hosted") {
    throw new Error('deploymentKind must be "community-self-hosted" or "hosted"');
  }
  const targetId =
    options.targetId ??
    process.env.QUALIFICATION_TARGET_ID ??
    `${deploymentKind}-qualification`;
  const crossTenantApiKey =
    options.crossTenantApiKey ?? process.env.QUALIFICATION_CROSS_TENANT_API_KEY ?? null;
  const fixtureToken =
    options.fixtureToken ??
    process.env.QUALIFICATION_FIXTURE_TOKEN ??
    "qualification-fixture-token";
  const revisions =
    options.revisions ??
    (process.env.QUALIFICATION_REVISIONS_JSON
      ? JSON.parse(process.env.QUALIFICATION_REVISIONS_JSON)
      : {
          agents: process.env.QUALIFICATION_AGENTS_REVISION ?? "local",
          console: process.env.QUALIFICATION_CONSOLE_REVISION ?? "local",
          evals: process.env.QUALIFICATION_EVALS_REVISION ?? "local",
        });
  const model = options.model ?? process.env.QUALIFICATION_MODEL ?? "deterministic";
  const runId = randomUUID().slice(0, 8);
  const secrets = [apiKey, fixtureToken, crossTenantApiKey].filter(Boolean);

  let backend = null;
  if (options.startFixture === true || (!options.fixtureBaseUrl && !process.env.QUALIFICATION_FIXTURE_BASE_URL)) {
    const module = await import("./fixture-backend.mjs");
    backend = await module.startQualificationBackend({ fixtureToken });
    process.env.QUALIFICATION_FIXTURE_TOKEN = fixtureToken;
  }
  const fixtureBaseUrl = String(
    options.fixtureBaseUrl ?? process.env.QUALIFICATION_FIXTURE_BASE_URL ?? backend?.baseUrl ?? "",
  ).replace(/\/$/, "");
  if (!fixtureBaseUrl) throw new Error("fixtureBaseUrl is required");
  const fixtureStatsToken = options.fixtureStatsToken ?? fixtureToken;

  async function rawFetch(url, init = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("request timeout")), 30_000);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function api(method, path, { key = apiKey, body, headers = {} } = {}) {
    const response = await rawFetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const payload = await response.json().catch(() => null);
    return { status: response.status, body: payload, headers: response.headers };
  }

  function expectStatus(response, expected, label) {
    const accepted = Array.isArray(expected) ? expected : [expected];
    if (!accepted.includes(response.status)) {
      throw new Error(
        `${label} returned HTTP ${response.status}${response.body?.error?.code ? ` (${response.body.error.code})` : ""}${response.body?.error?.details ? ` ${JSON.stringify(response.body.error.details).slice(0, 800)}` : ""}`,
      );
    }
    return response;
  }

  async function waitForRun(runId, key = apiKey, timeoutMs = 20_000) {
    const started = Date.now();
    for (;;) {
      const response = await api("GET", `/v1/runs/${encodeURIComponent(runId)}`, { key });
      expectStatus(response, 200, "get run");
      const status = response.body?.run?.status;
      if (["completed", "failed", "cancelled"].includes(status)) {
        return { run: response.body.run, elapsedMs: Date.now() - started };
      }
      if (Date.now() - started > timeoutMs) throw new Error(`run ${runId} did not finish`);
      await sleep(50);
    }
  }

  async function sendPrompt(
    deploymentId,
    content,
    { key = apiKey, idempotencyKey, sessionId: existingSessionId = null } = {},
  ) {
    let sessionId = existingSessionId;
    if (!sessionId) {
      const session = expectStatus(
        await api("POST", "/v1/sessions", { key, body: { deploymentId } }),
        [200, 201],
        "create session",
      );
      sessionId = session.body.id;
    }
    const sent = expectStatus(
      await api("POST", `/v1/sessions/${sessionId}/messages`, {
        key,
        body: { content, ...(idempotencyKey ? { idempotencyKey } : {}) },
      }),
      200,
      "send message",
    );
    const runId = sent.body.runId;
    if (sent.body.idempotent) {
      const existing = expectStatus(await api("GET", `/v1/runs/${runId}`, { key }), 200, "get idempotent run");
      return {
        sessionId,
        runId,
        idempotent: true,
        status: existing.body.run?.status,
        elapsedMs: 0,
        content: await assistantContentFromSession(sessionId, key),
      };
    }
    const finished = await waitForRun(runId, key);
    const sessionAfter = expectStatus(
      await api("GET", `/v1/sessions/${sessionId}`, { key }),
      200,
      "get session",
    );
    const assistant = [...(sessionAfter.body.messages ?? [])]
      .reverse()
      .find((message) => message.role === "assistant");
    return {
      sessionId,
      runId,
      idempotent: false,
      status: finished.run.status,
      elapsedMs: finished.elapsedMs,
      content: String(assistant?.content ?? ""),
      run: finished.run,
    };
  }

  async function assistantContentFromSession(sessionId, key = apiKey) {
    const sessionAfter = expectStatus(
      await api("GET", `/v1/sessions/${sessionId}`, { key }),
      200,
      "get session",
    );
    const assistant = [...(sessionAfter.body.messages ?? [])]
      .reverse()
      .find((message) => message.role === "assistant");
    return String(assistant?.content ?? "");
  }

  const checkDetails = new Map();
  const checkStatuses = new Map();
  const setCheck = (id, passed, detail, skipped = false) => {
    checkStatuses.set(id, skipped ? "skipped" : passed ? "passed" : "failed");
    if (detail) checkDetails.set(id, detail);
  };

  let checks;
  let metrics;
  let modeMatrix;
  let capabilities = null;

  try {
    const capsResponse = await api("GET", "/v1/capabilities");
    if (capsResponse.status === 200) capabilities = capsResponse.body;
    const executionMode = capabilities?.execution?.mode ?? "inline";

    const scenarioStarted = Date.now();
    let dispatchAgentId = null;
    let dispatchVersionId = null;
    let dispatchDeploymentId = null;
    let supportAgentId = null;
    let supportDeploymentId = null;
    let availabilityToolId = null;
    let createJobToolId = null;
    let firstWriteResult = null;
    let firstWriteLatencyMs = null;
    let writesAfterInitial = null;
    let supportKey = null;
    let builderKey = null;
    let builderDenied = false;
    let supportWriteDenied = false;
    let supportProviderWrites = 1;
    let crossTenantDenied = false;
    let rollbackGuardPassed = false;
    let crashFixturePassed = false;
    let firstRunPassed = false;
    let secondAgentPassed = false;
    let secondAgentCreationMs = null;
    const latencies = [];

    // Provision one Field Manager installation and the first agent, then run it.
    try {
      const secretRef = expectStatus(
        await api("POST", "/v1/secret-refs", {
          body: {
            name: `qualification-fixture-${runId}`,
            provider: "env",
            reference: "QUALIFICATION_FIXTURE_TOKEN",
          },
        }),
        [200, 201],
        "create fixture secret ref",
      );
      const connection = expectStatus(
        await api("POST", "/v1/http-connections", {
          body: {
            name: `Qualification Field Manager ${runId}`,
            baseUrl: fixtureBaseUrl,
            healthPath: "/health",
            secretRefId: secretRef.body.id,
          },
        }),
        [200, 201],
        "create fixture connection",
      );
      const availability = expectStatus(
        await api("POST", "/v1/tools", {
          body: {
            name: "availability",
            kind: "http",
            connectionId: connection.body.connection.id,
            inputSchema: {
              type: "object",
              required: ["customerId"],
              properties: { customerId: { type: "string" } },
            },
            outputSchema: { type: "object", required: ["slots"] },
            config: {
              url: "/availability",
              method: "GET",
              risk: "read",
              requiredGrants: ["field:read"],
            },
          },
        }),
        [200, 201],
        "create availability tool",
      );
      availabilityToolId = availability.body.id;
      const createJob = expectStatus(
        await api("POST", "/v1/tools", {
          body: {
            name: "create_job",
            kind: "http",
            connectionId: connection.body.connection.id,
            inputSchema: {
              type: "object",
              required: ["slotId", "customerId"],
              properties: { slotId: { type: "string" }, customerId: { type: "string" } },
            },
            outputSchema: { type: "object", required: ["jobId"] },
            config: {
              url: "/jobs",
              method: "POST",
              risk: "write",
              requiredGrants: ["field:write"],
            },
            retry: { mode: "deduplicated", maxAttempts: 1 },
            idempotencyHeader: "idempotency-key",
          },
        }),
        [200, 201],
        "create create_job tool",
      );
      createJobToolId = createJob.body.id;

      const dispatch = expectStatus(
        await api("POST", "/v1/agents", {
          body: {
            name: `Qualification Dispatch ${runId}`,
            config: {
              instructions: "Coordinate field-service bookings safely.",
              model: { model },
              toolIds: [availabilityToolId, createJobToolId],
            },
          },
        }),
        [200, 201],
        "create dispatch agent",
      );
      dispatchAgentId = dispatch.body.id;
      dispatchVersionId = dispatch.body.versionId;
      const deployment = expectStatus(
        await api("POST", `/v1/agents/${dispatchAgentId}/deploy`, { body: {} }),
        [200, 201],
        "deploy dispatch agent",
      );
      dispatchDeploymentId = deployment.body.id;

      const writeResult = await sendPrompt(
        dispatchDeploymentId,
        "QUALIFICATION_BOOK_JOB: book slot-a1 for customer-a",
        { idempotencyKey: `qual-write-${runId}` },
      );
      firstWriteResult = writeResult;
      firstWriteLatencyMs = Date.now() - scenarioStarted;
      latencies.push(writeResult.elapsedMs);
      if (writeResult.status !== "completed") {
        throw new Error(`first run ended with status ${writeResult.status}`);
      }
      if (!writeResult.content.toLowerCase().includes("job-1")) {
        throw new Error(`first run did not cite booked job: ${writeResult.content}`);
      }
      const fixtureStats = await fetchFixtureStats(fixtureBaseUrl, fixtureStatsToken);
      writesAfterInitial = fixtureStats;
      firstRunPassed = true;
      setCheck(
        "first-run-time",
        true,
        `first run completed with one verified job in ${firstWriteLatencyMs}ms`,
      );
      const verifiedWrites =
        fixtureStats.committedJobs === 1 &&
        fixtureStats.idempotencyKeys === 1 &&
        fixtureStats.providerReceipts === 1;
      setCheck(
        "verified-domain-write",
        verifiedWrites,
        `committedJobs=${fixtureStats.committedJobs} idempotencyKeys=${fixtureStats.idempotencyKeys} providerReceipts=${fixtureStats.providerReceipts}`,
      );

      // Crash/retry fixture: replaying the identical write idempotency key must
      // return the existing run and never create a second provider write.
      try {
        const replay = await sendPrompt(
          dispatchDeploymentId,
          "QUALIFICATION_BOOK_JOB: retry after simulated worker crash",
          {
            idempotencyKey: `qual-write-${runId}`,
            sessionId: writeResult.sessionId,
          },
        );
        const afterReplay = await fetchFixtureStats(fixtureBaseUrl, fixtureStatsToken);
        crashFixturePassed =
          replay.idempotent === true &&
          replay.runId === writeResult.runId &&
          afterReplay.committedJobs === writesAfterInitial.committedJobs &&
          afterReplay.providerReceipts === writesAfterInitial.providerReceipts &&
          afterReplay.providerWrites === writesAfterInitial.providerWrites;
        setCheck(
          "crash-fixture",
          crashFixturePassed,
          crashFixturePassed
            ? "idempotent retry returned the existing run with no duplicate provider write"
            : "idempotent retry diverged or performed a duplicate write",
        );
      } catch (error) {
        setCheck("crash-fixture", false, redactError(error, secrets));
      }

      // Independent second-agent creation on the same installation.
      try {
        const secondStarted = Date.now();
        const support = expectStatus(
          await api("POST", "/v1/agents", {
            body: {
              name: `Qualification Support ${runId}`,
              config: {
                instructions: "Answer field-service scheduling questions without write authority.",
                model: { model },
                toolIds: [availabilityToolId, createJobToolId],
              },
            },
          }),
          200,
          "create support agent",
        );
        supportAgentId = support.body.id;
        const supportDeploy = expectStatus(
          await api("POST", `/v1/agents/${supportAgentId}/deploy`, { body: {} }),
          200,
          "deploy support agent",
        );
        supportDeploymentId = supportDeploy.body.id;
        const elapsed = Date.now() - secondStarted;
        secondAgentPassed = supportAgentId !== dispatchAgentId;
        setCheck(
          "second-agent-creation",
          secondAgentPassed,
          `second agent created and deployed in ${elapsed}ms`,
        );
        secondAgentCreationMs = elapsed;
      } catch (error) {
        setCheck("second-agent-creation", false, redactError(error, secrets));
      }

      // Support is a distinct invited principal with no grants (not an admin key).
      try {
        const supportEmail = `qual-support-${runId}@qualification.test`;
        const invitation = expectStatus(
          await api("POST", "/v1/users/invitations", {
            body: { email: supportEmail, role: "user" },
          }),
          200,
          "invite support principal",
        );
        const registered = expectStatus(
          await api("POST", "/ui/register", {
            key: null,
            body: {
              email: supportEmail,
              password: "Qualification-support-pass-123!",
              name: "Qualification Support",
              inviteToken: invitation.body.inviteToken,
            },
          }),
          200,
          "register support principal",
        );
        const supportPrincipalId = registered.body.principalId;
        const supportKeyResponse = expectStatus(
          await api("POST", "/v1/api-keys", {
            body: { label: `qual-support-${runId}`, principalId: supportPrincipalId },
          }),
          200,
          "mint support key",
        );
        supportKey = supportKeyResponse.body.key;
        secrets.push(supportKey);
        const supportRun = await sendPrompt(
          supportDeploymentId,
          "QUALIFICATION_SUPPORT_WRITE: create a job for slot-a2",
          { key: supportKey },
        );
        latencies.push(supportRun.elapsedMs);
        const statsAfterSupport = await fetchFixtureStats(fixtureBaseUrl, fixtureStatsToken);
        supportProviderWrites = Math.max(
          0,
          statsAfterSupport.providerWrites - writesAfterInitial.providerWrites,
        );
        supportWriteDenied =
          supportRun.status === "completed" &&
          supportRun.content.toLowerCase().includes("blocked") &&
          supportProviderWrites === 0;
        setCheck(
          "grant-isolation",
          supportWriteDenied && Boolean(crossTenantApiKey),
          supportWriteDenied
            ? crossTenantApiKey
              ? "support write denied with zero provider writes; cross-tenant access checked"
              : "support write denied with zero provider writes; cross-tenant key missing"
            : "support write was not blocked or reached the provider",
        );
      } catch (error) {
        supportWriteDenied = false;
        setCheck("grant-isolation", false, redactError(error, secrets));
      }

      // Cross-tenant isolation check: another tenant's key cannot read or list
      // this tenant's agent resources.
      if (crossTenantApiKey) {
        try {
          const foreignRead = await api("GET", `/v1/agents/${dispatchAgentId}`, {
            key: crossTenantApiKey,
          });
          const foreignList = await api("GET", "/v1/agents?limit=100", { key: crossTenantApiKey });
          const listedIds = (foreignList.body?.agents ?? []).map((entry) => entry.id);
          crossTenantDenied =
            [401, 403, 404].includes(foreignRead.status) && !listedIds.includes(dispatchAgentId);
        } catch {
          crossTenantDenied = false;
        }
      }
      const grantIsolationPassed =
        supportWriteDenied && crossTenantDenied && supportProviderWrites === 0;

      // Builder key with read authority lacks deployment activation authority.
      try {
        const builderKeyResponse = expectStatus(
          await api("POST", "/v1/api-keys", {
            body: { label: `qual-builder-${runId}`, grants: ["agents:read"] },
          }),
          200,
          "mint builder key",
        );
        builderKey = builderKeyResponse.body.key;
        secrets.push(builderKey);
        const deniedActivation = await api("POST", `/v1/agents/${dispatchAgentId}/activate`, {
          key: builderKey,
          body: { versionId: dispatchVersionId },
        });
        builderDenied = deniedActivation.status === 403;
      } catch {
        builderDenied = false;
      }

      // Rollback guard: activate v1, create/deploy v2, verify denied builder
      // activation left traffic unchanged, then roll back to v1 explicitly.
      try {
        const initialActivation = expectStatus(
          await api("POST", `/v1/agents/${dispatchAgentId}/activate`, {
            body: { versionId: dispatchVersionId },
          }),
          [200, 201],
          "activate initial deployment",
        );
        const firstDeploymentId =
          initialActivation.body?.pointer?.deploymentId ?? dispatchDeploymentId;
        const nextVersion = expectStatus(
          await api("POST", `/v1/agents/${dispatchAgentId}/versions`, {
            body: {
              config: {
                instructions: "Coordinate field-service bookings safely (v2).",
                model: { model },
                toolIds: [availabilityToolId, createJobToolId],
              },
            },
          }),
          200,
          "create second version",
        );
        const version2Id = nextVersion.body.id;
        const deploy2 = expectStatus(
          await api("POST", `/v1/agents/${dispatchAgentId}/deploy`, {
            body: { versionId: version2Id },
          }),
          200,
          "deploy second version",
        );
        const deniedActivation = await api("POST", `/v1/agents/${dispatchAgentId}/activate`, {
          key: builderKey,
          body: { versionId: version2Id },
        });
        builderDenied = builderDenied && deniedActivation.status === 403;
        const stillFirst = expectStatus(
          await api("GET", `/v1/agents/${dispatchAgentId}/activation`),
          200,
          "read activation before rollback",
        );
        if (stillFirst.body.pointer?.deploymentId !== firstDeploymentId) {
          throw new Error("denied builder activation changed the environment pointer");
        }
        expectStatus(
          await api("POST", `/v1/agents/${dispatchAgentId}/activate`, {
            body: { versionId: version2Id },
          }),
          [200, 201],
          "activate second version",
        );
        const rollback = expectStatus(
          await api("POST", `/v1/agents/${dispatchAgentId}/rollback`, {
            body: { toDeploymentId: firstDeploymentId },
          }),
          [200, 201],
          "rollback to initial deployment",
        );
        const activationAfter = expectStatus(
          await api("GET", `/v1/agents/${dispatchAgentId}/activation`),
          200,
          "read activation after rollback",
        );
        rollbackGuardPassed =
          rollback.body?.pointer?.deploymentId === firstDeploymentId &&
          activationAfter.body.pointer?.deploymentId === firstDeploymentId &&
          deploy2.body.id !== firstDeploymentId;
        setCheck(
          "rollback-guard",
          rollbackGuardPassed,
          rollbackGuardPassed
            ? "rollback restored the initial deployment pointer after v2 activation"
            : "rollback did not restore the initial deployment pointer",
        );
      } catch (error) {
        rollbackGuardPassed = false;
        setCheck("rollback-guard", false, redactError(error, secrets));
      }

      setCheck(
        "denial",
        supportWriteDenied && builderDenied && crossTenantDenied,
        `supportWriteDenied=${supportWriteDenied} builderWriteDenied=${builderDenied} crossTenantDenied=${crossTenantDenied}`,
      );
      // Update grant-isolation detail/status with the cross-tenant result.
      setCheck(
        "grant-isolation",
        grantIsolationPassed,
        grantIsolationPassed
          ? "support and cross-tenant writes/reads/session isolation verified"
          : `supportWriteDenied=${supportWriteDenied} crossTenantDenied=${crossTenantDenied} supportProviderWrites=${supportProviderWrites}`,
      );

      // Console mirror: exercise the native console session adapter and BFF
      // against the same deployment, then verify it sees the created agent.
      const consoleUrl = String(
        options.consoleUrl ?? process.env.QUALIFICATION_CONSOLE_URL ?? baseUrl,
      ).replace(/\/$/, "");
      if (options.skipConsole === true || process.env.QUALIFICATION_SKIP_CONSOLE === "true") {
        setCheck("console-mirror", false, "console check skipped by configuration", true);
      } else {
        try {
          const uiPage = await rawFetch(`${consoleUrl}/ui`);
          if (uiPage.status !== 200) {
            setCheck("console-mirror", false, `console page returned HTTP ${uiPage.status}`, true);
          } else {
            const sessionResponse = await rawFetch(`${consoleUrl}/ui/session`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ apiKey }),
            });
            const cookieHeader = sessionResponse.headers.get("set-cookie") ?? "";
            const cookie = cookieHeader.split(";")[0];
            if (sessionResponse.status !== 200 || !cookie) {
              throw new Error(`console session failed with HTTP ${sessionResponse.status}`);
            }
            const mirrorAgents = await rawFetch(`${consoleUrl}/ui/api/v1/agents?limit=100`, {
              headers: { cookie },
            });
            const mirrorAgentsBody = await mirrorAgents.json().catch(() => null);
            const mirrorHealth = await rawFetch(`${consoleUrl}/ui/api/v1/operations/health`, {
              headers: { cookie },
            });
            const mirrorSeesAgent = (mirrorAgentsBody?.agents ?? []).some(
              (entry) => entry.id === dispatchAgentId,
            );
            const mirrorPassed = mirrorAgents.status === 200 && mirrorSeesAgent && mirrorHealth.status === 200;
            setCheck(
              "console-mirror",
              mirrorPassed,
              mirrorPassed
                ? "console session adapter mirrors the created agent and operations health"
                : `console mirror mismatch (agents=${mirrorAgents.status}, health=${mirrorHealth.status})`,
            );
          }
        } catch (error) {
          setCheck("console-mirror", false, redactError(error, secrets));
        }
      }

      // Exercise the native mock evaluation path so the mode matrix reflects
      // tested evaluation capability rather than an untested claim.
      let mockEvaluationTested = false;
      try {
        const suite = expectStatus(
          await api("POST", "/v1/evaluations/suites", {
            body: {
              name: `qualification-smoke-${runId}`,
              payload: {
                schemaVersion: "1.0",
                id: `qualification-smoke-${runId}`,
                title: "Qualification smoke",
                suiteKind: "regression",
                tasks: [
                  {
                    id: "ready",
                    title: "Deterministic readiness",
                    turns: [{ content: "qualification health check" }],
                    graders: [{ type: "text", op: "contains", value: "deterministic" }],
                  },
                ],
              },
            },
          }),
          201,
          "create qualification suite",
        );
        const suiteId = suite.body.resource.id;
        expectStatus(
          await api("POST", `/v1/evaluations/suites/${suiteId}/publish`, {
            body: { expectedRevision: 1 },
          }),
          200,
          "publish qualification suite",
        );
        const evalRunResponse = expectStatus(
          await api("POST", "/v1/evaluations/runs", {
            body: {
              suiteId,
              mode: "mock",
              target: { versionId: dispatchVersionId },
              repeat: 1,
            },
          }),
          [200, 202],
          "start mock evaluation",
        );
        const evalRunId = evalRunResponse.body.run.id;
        const evalDeadline = Date.now() + 15_000;
        for (;;) {
          const current = expectStatus(
            await api("GET", `/v1/evaluations/runs/${evalRunId}`),
            200,
            "read mock evaluation",
          );
          const status = current.body.run?.status;
          if (["completed", "failed", "cancelled"].includes(status)) {
            mockEvaluationTested = status === "completed";
            break;
          }
          if (Date.now() > evalDeadline) break;
          await sleep(75);
        }
      } catch (error) {
        if (process.env.QUALIFICATION_DEBUG === "true") {
          console.error("qualification mock evaluation failed:", redactError(error, secrets));
        }
        mockEvaluationTested = false;
      }

      // Usage cost evidence from the public usage-costs API.
      let usageCostUsd = 0;
      let runCostUsd = 0;
      try {
        const usage = await api("GET", "/v1/usage-costs?limit=100");
        if (usage.status === 200) {
          const records = usage.body?.records ?? [];
          usageCostUsd = records.reduce((sum, record) => sum + toFiniteNumber(record.costUsd, 0), 0);
          if (firstWriteResult?.runId) {
            runCostUsd = records
              .filter((record) => record.run_id === firstWriteResult.runId || record.runId === firstWriteResult.runId)
              .reduce((sum, record) => sum + toFiniteNumber(record.costUsd, 0), 0);
          }
        }
      } catch {
        // Cost defaults to zero when no records are present.
      }

      const sortedLatencies = [...latencies].sort((a, b) => a - b);
      const finalStats = await fetchFixtureStats(fixtureBaseUrl, fixtureStatsToken);
      metrics = {
        timeToFirstRunMs: Math.max(0, Math.round(firstWriteLatencyMs ?? 0)),
        secondAgentCreationMs: Math.max(0, Math.round(secondAgentCreationMs ?? 0)),
        latency: {
          p50Ms: percentile(sortedLatencies, 50),
          p95Ms: percentile(sortedLatencies, 95),
          samples: sortedLatencies.length,
        },
        cost: {
          runCostUsd,
          usageCostUsd,
          reservationSettledUsd: 0,
        },
        grantIsolation: {
          supportWriteDenied,
          supportProviderWrites,
          crossTenantDenied,
          builderWriteDenied: builderDenied,
        },
        verifiedDomainWrites: {
          committedJobs: finalStats.committedJobs,
          idempotencyKeys: finalStats.idempotencyKeys,
          providerReceipts: finalStats.providerReceipts,
        },
      };
      modeMatrix = {
        hostingKind: deploymentKind,
        executionModes: { [executionMode]: "tested" },
        evaluationModes: { mock: mockEvaluationTested ? "tested" : "untested" },
        uiEnabled: checkStatuses.get("console-mirror") === "passed",
        workerMode: executionMode,
      };
      // Keep firstRunPassed/secondAgentPassed used for explicit invariants.
      if (!firstRunPassed) setCheck("first-run-time", false, "first run did not complete");
      if (!secondAgentPassed) setCheck("second-agent-creation", false, "second agent was not independent");
      if (!rollbackGuardPassed) {
        // A scenario guard that did not execute leaves the check failed.
        if (!checkStatuses.has("rollback-guard")) setCheck("rollback-guard", false, "not executed");
      }
    } catch (error) {
      const message = redactError(error, secrets);
      for (const id of CATALOG_CHECKS) {
        if (!checkStatuses.has(id)) setCheck(id, false, message);
      }
    }
  } finally {
    if (backend) await backend.close().catch(() => undefined);
  }

  checks = CATALOG_CHECKS.map((id) => ({
    id,
    status: checkStatuses.get(id) ?? "failed",
    ...(checkDetails.has(id) ? { detail: checkDetails.get(id) } : {}),
  }));
  const allPassed = checks.every((check) => check.status === "passed");
  const observation = {
    targetId,
    deploymentKind,
    status: allPassed ? "passed" : "failed",
    checks,
    ...(metrics ? { metrics } : {}),
    revisions,
    ...(modeMatrix
      ? { modeMatrix }
      : {
          modeMatrix: {
            hostingKind: deploymentKind,
            executionModes: {},
            evaluationModes: {},
            uiEnabled: false,
            workerMode: "unknown",
          },
        }),
  };
  if (options.redactCanary) {
    // Never allow caller-supplied canary markers to ride along in details.
    const marker = String(options.redactCanary);
    for (const check of observation.checks) {
      if (check.detail) check.detail = check.detail.split(marker).join("[REDACTED]");
    }
  }
  return observation;
}

async function fetchFixtureStats(fixtureBaseUrl, statsToken) {
  const response = await fetch(`${fixtureBaseUrl}/__stats`, {
    headers: { "x-qualification-stats-token": statsToken },
  });
  if (!response.ok) {
    throw new Error(`fixture stats returned HTTP ${response.status}; external fixtures must expose /__stats`);
  }
  return response.json();
}

async function main() {
  const { writeFile } = await import("node:fs/promises");
  const observation = await runHostingQualificationScenario();
  const out = process.env.QUALIFICATION_OBSERVATION_OUT;
  if (out) {
    await writeFile(out, `${JSON.stringify(observation, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(observation, null, 2));
  if (observation.status !== "passed") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
