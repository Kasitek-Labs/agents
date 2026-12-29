import { MemoryAuthorizationError, MemoryNotFoundError } from "@kasitek/memory";
import type {
  ManagedMemoryPolicy,
  ManagedMemoryPort,
  ManagedMemoryRecallQuery,
  ManagedMemoryReference,
  ManagedMemoryResolveQuery,
  ManagedMemoryRetrievalResult,
} from "@kasitek/runtime";
import type { Database } from "../../../db/src/db.js";
import type { AgentVersionConfig, MemoryBindingCategoryRef } from "../../../contracts/src/types.js";
import { hasMemoryPermission } from "./auth.js";
import {
  type AgentsMemoryClientFactory,
  type MemoryRequestScope,
  type MemorySubjectInput,
} from "./client.js";
import { getMemoryBinding, type MemoryBindingView } from "./control-plane.js";

export interface ManagedMemoryRuntimeInput {
  db: Database;
  memoryClients: AgentsMemoryClientFactory;
  scope: MemoryRequestScope;
  principalId: string;
  agentId: string;
  config: Pick<AgentVersionConfig, "memoryBindingId">;
  subject: MemorySubjectInput | null;
  temporary: boolean;
  /**
   * Server-verified channel execution identity. Tool/model authority is still
   * deployment-restricted by the executor; memory access is limited to the
   * active deployment binding and the session-owned subject below.
   */
  channelExecution?: boolean;
}

export interface ManagedMemoryRuntime {
  port?: ManagedMemoryPort;
  policy?: ManagedMemoryPolicy;
}

const DEFAULT_LIMIT = 5;
const DEFAULT_MAX_TOKENS = 400;

function policyFor(binding?: MemoryBindingView): ManagedMemoryPolicy {
  const limits = binding?.limits ?? {};
  return {
    enabled: true,
    mode: "once-per-input",
    limit:
      typeof limits.maxEntries === "number" && Number.isSafeInteger(limits.maxEntries) && limits.maxEntries > 0
        ? limits.maxEntries
        : DEFAULT_LIMIT,
    maxTokens:
      typeof limits.maxTokens === "number" && Number.isSafeInteger(limits.maxTokens) && limits.maxTokens >= 0
        ? limits.maxTokens
        : DEFAULT_MAX_TOKENS,
    required: binding ? binding.required !== false : true,
  };
}

async function principalCanReadMemory(
  db: Database,
  tenantId: string,
  principalId: string,
): Promise<boolean> {
  const row = await db.one<{ role: string; grants: string[] | null }>(
    `select role, grants from principals where id = $1 and tenant_id = $2`,
    [principalId, tenantId],
  );
  if (!row) return false;
  return hasMemoryPermission(
    {
      role: row.role === "admin" ? "admin" : "user",
      grants: row.grants ?? [],
    },
    "memory:read",
  );
}

function bindingUsable(
  binding: MemoryBindingView | undefined,
  scope: MemoryRequestScope,
): binding is MemoryBindingView {
  return Boolean(
    binding &&
      binding.status === "active" &&
      binding.projectId === scope.projectId &&
      binding.environmentId === scope.environmentId,
  );
}

function runtimePort(input: {
  db: Database;
  memoryClients: AgentsMemoryClientFactory;
  scope: MemoryRequestScope;
  principalId: string;
  agentId: string;
  subject: MemorySubjectInput;
  binding: MemoryBindingView;
  channelExecution?: boolean;
}): ManagedMemoryPort {
  const { db, memoryClients, scope, principalId, agentId, subject, binding } = input;
  const categories: readonly MemoryBindingCategoryRef[] = binding.categories;

  const buildClient = async (operations: "recall" | "inspect") => {
    const bound = await memoryClients.createClient({
      scope,
      storeId: binding.storeId,
      principalId,
      subject,
      agentId,
      categories,
      operations: [operations],
      authorize: async () =>
        input.channelExecution === true ||
        principalCanReadMemory(db, scope.tenantId, principalId),
      ...(operations === "recall"
        ? {
            limits: {
              maxEntries: Math.max(1, binding.limits?.maxEntries ?? DEFAULT_LIMIT),
              maxTokens: binding.limits?.maxTokens ?? DEFAULT_MAX_TOKENS,
              candidateWindow: 200,
            },
          }
        : {}),
    });
    return bound.client;
  };

  return {
    id: "agents-managed-memory",
    available: true,
    async retrieve(query: ManagedMemoryRecallQuery): Promise<ManagedMemoryRetrievalResult> {
      const client = await buildClient("recall");
      const page = await client.recall({
        ...(query.queryText.trim().length > 0 ? { text: query.queryText } : {}),
        mode: binding.defaultMode,
        limit: query.limit,
        maxTokens: query.maxTokens,
      });
      const references: ManagedMemoryReference[] = page.items.map((item) => ({
        recordId: item.id,
        category: item.category,
        key: item.key,
        generation: item.generation,
        revision: item.revision,
      }));
      return {
        id: `managed-memory:${query.forMessageId}`,
        forMessageId: query.forMessageId,
        references,
        estimatedTokens: page.estimatedTokens,
        truncated: page.truncated,
        budgetTokens: query.maxTokens,
        limit: query.limit,
      };
    },
    async resolve(query: ManagedMemoryResolveQuery) {
      const client = await buildClient("inspect");
      const entries = [];
      for (const reference of query.references) {
        let record;
        try {
          record = await client.inspect(reference.recordId);
        } catch (error) {
          if (error instanceof MemoryNotFoundError) continue;
          if (error instanceof MemoryAuthorizationError) throw error;
          throw error;
        }
        if (
          record.generation !== reference.generation ||
          record.revision !== reference.revision ||
          record.category !== reference.category ||
          record.key !== reference.key
        ) {
          continue;
        }
        entries.push({
          reference,
          text: JSON.stringify({
            category: reference.category,
            key: reference.key,
            value: record.value,
          }),
        });
      }
      return { entries };
    },
  };
}

/**
 * Resolve one agent version's managed-memory binding into a per-run port and
 * Runtime policy. Every retrieve/resolve call constructs a fresh subject-bound
 * Memory client so current grants and live revisions are checked at the model
 * boundary. Temporary sessions never create a port or perform memory calls.
 */
export async function resolveManagedMemoryRuntime(
  input: ManagedMemoryRuntimeInput,
): Promise<ManagedMemoryRuntime> {
  if (input.temporary) return {};
  const bindingId = input.config.memoryBindingId;
  if (!bindingId) return {};
  let binding: MemoryBindingView | undefined;
  try {
    binding = await getMemoryBinding(input.db, input.scope.tenantId, bindingId);
  } catch {
    binding = undefined;
  }
  const usable = bindingUsable(binding, input.scope) ? binding : undefined;
  const policy = policyFor(usable);
  if (!usable || !input.subject) return { policy };
  return {
    policy,
    port: runtimePort({
      db: input.db,
      memoryClients: input.memoryClients,
      scope: input.scope,
      principalId: input.principalId,
      agentId: input.agentId,
      subject: input.subject,
      binding: usable,
      channelExecution: input.channelExecution === true,
    }),
  };
}
