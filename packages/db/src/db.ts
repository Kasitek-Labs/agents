import { Pool, type PoolClient } from "pg";
import { runMigrations } from "./migrations.js";
import { runScopeBackfill } from "./scopes.js";

export interface Database {
  pool: Pool;
  query<T extends object = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
  one<T extends object = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T | undefined>;
  tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>;
}

export function createDatabase(connectionString: string, max = 10): Database {
  const pool = new Pool({ connectionString, max });
  pool.on("error", (error) => {
    // Idle-client failures (for example during a database restart) must not
    // take the API process down. Queries still fail and readiness reports 500.
    console.error(JSON.stringify({ level: "error", msg: "database_pool_error", error: error.message }));
  });
  return {
    pool,
    async query<T extends object>(text: string, values?: unknown[]) {
      const result = await pool.query(text, values);
      return result.rows as T[];
    },
    async one<T extends object>(text: string, values?: unknown[]) {
      const result = await pool.query(text, values);
      return result.rows[0] as T | undefined;
    },
    async tx<T>(fn: (client: PoolClient) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const result = await fn(client);
        await client.query("commit");
        return result;
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

export async function migrate(db: Database): Promise<void> {
  await runMigrations(db);
  await runScopeBackfill(db);
}

export async function resetDatabase(db: Database): Promise<void> {
  const statement = `
    truncate table
      knowledge_webhook_deliveries, knowledge_webhooks,
      mcp_registry_servers, mcp_registry_sync_state,
      mcp_oauth_apps, mcp_oauth_states, mcp_connection_tools, mcp_connections,
      activity_events, knowledge_events, knowledge_embedding_cache,
      knowledge_feedback, knowledge_retrieval_logs, knowledge_evaluations, knowledge_jobs,
      channel_spend_reservations, chat_requests, knowledge_upload_parts, knowledge_upload_sessions, knowledge_chunks,
      knowledge_document_versions, knowledge_documents, agent_knowledge_bases, knowledge_bases,
      connection_revocations, credential_rotations, integration_package_installs, memory_activity, memory_record_refs, memory_receipts, memory_records, memory_bindings, memory_categories, memory_stores, http_connections, applications, access_controls, idempotency_receipts, rate_limit_windows, tenant_quotas, ui_sessions, tool_effects, run_idempotency, outbox_jobs, session_state, session_messages, session_checkpoints, session_transcript, sessions,
      provider_default_bindings, provider_connections,
      nexus_dpop_replays, nexus_pairing_identities, nexus_pairings, nexus_server_identity,
      web_search_usage, web_fetch_cache, web_search_cache, web_search_credentials, web_search_settings,
      approval_dispatch, approval_decisions, approval_requests, approval_policies, engine_run_events, run_events, runs,
      agent_version_tools, tool_versions, tools, deployments,
      operation_metric_samples, worker_heartbeats, private_connector_invocations, private_connector_sessions, private_connector_capabilities, private_connectors, federation_sessions, identity_provider_revisions, identity_principals, identity_group_mappings, identity_providers, secret_resolver_revisions, evaluation_cost_reservations, evaluation_queue_limits, evaluation_judge_usage, evaluation_judge_calibrations, evaluation_judge_connections, evaluation_gate_decisions, evaluation_target_mapping_revisions, evaluation_target_mappings, evaluation_gate_policy_bindings, evaluation_gate_policy_revisions, evaluation_gate_policies, evaluation_capture_dependencies, evaluation_capture_cases, evaluation_capture_proposals, evaluation_grader_revisions, evaluation_dataset_revisions, evaluation_baselines, evaluation_experiments, evaluation_run_events, evaluation_trials, evaluation_runs, evaluation_suite_revisions, evaluation_graders, evaluation_datasets, evaluation_suites, webhook_delivery_attempts, webhook_deliveries, webhook_events, webhook_endpoints, workflow_trigger_invocations, workflow_trigger_versions, workflow_triggers, workflow_action_approvals, workflow_wait_responses, workflow_outbox, workflow_run_waits, workflow_runs, workflow_revisions, workflows, interaction_requests, frontend_tool_invocations, frontend_tool_registrations, app_state_values, browser_sessions, usage_cost_records, release_evidence, release_policies, deployment_history, environment_pointers, agent_draft_test_runs, agent_drafts, agent_versions, agents, api_keys, principals,
      password_reset_tokens, scope_backfill_mismatches, scope_backfill_checkpoints, template_references,
      operator_grants, ownership_links, environments, projects, tenants
    restart identity cascade
  `;
  // Background workers/streams from a previous test app can hold brief
  // transactions while the app shuts down; PostgreSQL deadlocks (40P01) are
  // transient here, so retry a few times before failing the test.
  for (let attempt = 0; ; attempt += 1) {
    try {
      await db.query(statement);
      return;
    } catch (error) {
      if (attempt < 4 && (error as { code?: string }).code === "40P01") {
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
}
