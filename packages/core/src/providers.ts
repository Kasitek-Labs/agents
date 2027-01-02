import { managedLimits } from "./managed-limits.js";
import {
  createProviderModelAdapter,
  type ModelCapabilities,
  type ModelProviderPort,
  type ModelProviderPreset,
} from "@kasitek/runtime";
import type { Database } from "../../db/src/db.js";
import type { ServerConfig } from "./config.js";
import { createResilientModelProvider } from "./resilience.js";
import { createDefaultModelFactory, createDeterministicModelFactory, type ModelFactory } from "./runtime.js";
import {
  ProviderError,
  MANAGED_INFERENCE_MODEL,
  MANAGED_INFERENCE_PRESET_ID,
  assertProviderEndpoint,
  cataloguePreset,
  isManagedInferenceModelAllowed,
  isManagedInferencePreset,
  legacyPresetView,
  managedInferenceModelAllowlist,
  providerCatalogue,
  providerFetch,
  resolveProviderEndpointPolicy,
  resolveRuntimePreset,
  type ProviderEndpointPolicy,
  type ProviderModel,
} from "./provider-catalog.js";
import {
  executorFor,
  fetchProviderModelsForPreset,
  fetchManagedInferenceModels,
  getProviderConnectionRow,
  legacyMaskedProviderView,
  resolveConnectionCredentialMaterial,
  resolveDefaultCredential,
  resolveProviderConnectionForRuntime,
  saveLegacyProviderCredential,
  testProviderConnectionConfig,
  type ResolvedProviderConnection,
} from "./provider-connections.js";

export type { ProviderModel } from "./provider-catalog.js";

export interface ProviderCredential {
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  connectionId?: string;
  credentialVersion?: number;
}

export interface MaskedProvider {
  provider: string;
  name: string;
  protocol: string;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  updatedAt: Date;
}

export interface ProviderPresetView {
  id: string;
  name: string;
  protocol: string;
  defaultBaseUrl: string;
  apiKeyOptional: boolean;
}

export function providerDisplayName(preset: { id: string; name: string }): string {
  const known: Record<string, string> = {
    openai: "OpenAI",
    opencode: "OpenCode Console",
    "opencode-go": "OpenCode Go",
    google: "Google Gemini",
    anthropic: "Anthropic",
  };
  return known[preset.id] ?? preset.name.replace(/\s*\([^)]*\)\s*$/, "");
}

/**
 * Legacy preset view used by GET /v1/providers. It keeps hidden protocol
 * variants hidden for old clients; the full grouped catalogue is exposed via
 * versioned capabilities and /v1/provider-connections.
 */
export function listProviderPresets(): ProviderPresetView[] {
  return providerCatalogue()
    .presets.filter((preset) => !preset.hiddenVariant)
    .map((preset) => legacyPresetView(preset));
}

export function secretsKeyFor(
  config: Pick<ServerConfig, "secretsKey" | "ui">,
): string {
  return config.secretsKey ?? config.ui?.sessionSecret ?? "dev-secrets-key-change-me";
}

export function providerDefaults(provider: string): { baseUrl: string; model: string } {
  const catalogue = cataloguePreset(provider);
  return { baseUrl: catalogue?.defaultBaseUrl ?? "", model: "" };
}

export async function saveProviderCredential(
  db: Database,
  tenantId: string,
  input: {
    provider: string;
    baseUrl?: string;
    model?: string;
    apiKey?: string;
  },
  secret: string,
  options: {
    policy?: ProviderEndpointPolicy;
    principalId?: string;
  } = {},
): Promise<MaskedProvider> {
  const saved = await saveLegacyProviderCredential(db, {
    tenantId,
    secret,
    policy: options.policy ?? { allowLocalEndpoints: true },
    ...(options.principalId ? { principalId: options.principalId } : {}),
    input,
  });
  return {
    provider: saved.provider,
    name: saved.name,
    protocol: saved.protocol,
    baseUrl: saved.baseUrl,
    model: saved.model,
    hasApiKey: saved.hasApiKey,
    updatedAt: saved.updatedAt,
  };
}

export async function getProviderCredential(
  db: Database,
  tenantId: string,
  secret: string,
): Promise<ProviderCredential | undefined> {
  const credential = await resolveDefaultCredential(executorFor(db), tenantId, secret);
  if (!credential) return undefined;
  return {
    provider: credential.provider,
    baseUrl: credential.baseUrl,
    model: credential.model,
    apiKey: credential.apiKey,
    ...(credential.connectionId ? { connectionId: credential.connectionId } : {}),
    ...(credential.credentialVersion !== undefined
      ? { credentialVersion: credential.credentialVersion }
      : {}),
  };
}

interface CapabilityCacheEntry {
  expiresAt: number;
  capabilities: ModelCapabilities;
}

const capabilityCache = new Map<string, CapabilityCacheEntry>();
const capabilityWarnings = new Set<string>();
const CAPABILITY_TTL_MS = 10 * 60_000;

interface ManagedDiscoveryCacheEntry {
  expiresAt: number;
  discovery: Awaited<ReturnType<typeof fetchManagedInferenceModels>>;
}

const managedDiscoveryCache = new Map<string, ManagedDiscoveryCacheEntry>();
const MANAGED_DISCOVERY_TTL_MS = 60_000;

export function clearManagedDiscoveryCache(): void {
  managedDiscoveryCache.clear();
}

/**
 * Resolve the selected model's real context window. Prefer the per-agent
 * persisted value; fall back to the provider's model catalog; finally use the
 * preset's static capabilities. Unknown capabilities stay unknown rather than
 * being replaced with a fabricated default.
 */
export async function resolveModelCapabilities(
  db: Database,
  tenantId: string,
  agentConfig: {
    model: {
      model?: string;
      connectionId?: string;
      contextWindow?: number;
      maxOutputTokens?: number;
      capabilities?: ModelCapabilities;
    };
  },
  secret: string,
  options: {
    policy?: ProviderEndpointPolicy;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<{ capabilities?: ModelCapabilities; source: "agent" | "catalog" | "preset" | "none" }> {
  const explicitWindow = agentConfig.model.contextWindow ?? agentConfig.model.capabilities?.contextWindow;
  if (explicitWindow !== undefined) {
    return {
      capabilities: {
        ...agentConfig.model.capabilities,
        contextWindow: explicitWindow,
        ...(agentConfig.model.maxOutputTokens !== undefined
          ? { maxOutputTokens: agentConfig.model.maxOutputTokens }
          : {}),
      },
      source: "agent",
    };
  }
  const exec = executorFor(db);
  const policy = options.policy ?? { allowLocalEndpoints: true };
  const bindingId =
    typeof agentConfig.model.connectionId === "string"
      ? agentConfig.model.connectionId.trim()
      : "";
  let preset: ModelProviderPreset | undefined;
  let catalogue: ReturnType<typeof cataloguePreset>;
  let baseUrl: string;
  let apiKey: string | undefined;
  let settings: Record<string, string> = {};
  let fallbackModel: string;
  let cacheScope: string;

  if (bindingId) {
    const row = await getProviderConnectionRow(exec, tenantId, bindingId).catch(() => undefined);
    if (!row || row.status !== "active") return { source: "none" };
    catalogue = cataloguePreset(row.preset_id);
    preset = resolveRuntimePreset(row.preset_id);
    if (!catalogue || !preset) return { source: "none" };
    baseUrl = row.base_url || catalogue.defaultBaseUrl;
    try {
      const material = await resolveConnectionCredentialMaterial(exec, row, secret);
      apiKey = material.apiKey;
    } catch {
      return { source: "none" };
    }
    settings =
      row.settings && typeof row.settings === "object" && !Array.isArray(row.settings)
        ? (Object.fromEntries(
            Object.entries(row.settings as Record<string, unknown>).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          ) as Record<string, string>)
        : {};
    fallbackModel = settings.deployment ?? "";
    cacheScope = `${row.id}:${row.credential_version}`;
  } else {
    const credential = await resolveDefaultCredential(exec, tenantId, secret).catch(() => undefined);
    if (!credential) return { source: "none" };
    catalogue = cataloguePreset(credential.provider);
    preset = resolveRuntimePreset(credential.provider);
    if (!catalogue || !preset) return { source: "none" };
    baseUrl = credential.baseUrl;
    apiKey = credential.apiKey;
    fallbackModel = credential.model;
    cacheScope = `${credential.connectionId ?? credential.provider}:${credential.credentialVersion ?? 0}`;
  }
  const model = agentConfig.model.model || fallbackModel;
  if (!model) {
    return preset.capabilities
      ? { capabilities: preset.capabilities, source: "preset" }
      : { source: "none" };
  }
  const key = `${tenantId}:${cacheScope}:${catalogue.id}:${baseUrl}:${model}`;
  const cached = capabilityCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return { capabilities: cached.capabilities, source: "catalog" };
  }
  try {
    const fetched = await fetchProviderModelsForPreset({
      preset,
      catalogue,
      baseUrl,
      ...(apiKey ? { apiKey } : {}),
      settings,
      policy,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    const match = fetched.models.find((entry) => entry.id === model);
    if (match?.contextLength) {
      const capabilities: ModelCapabilities = {
        ...preset.capabilities,
        contextWindow: match.contextLength,
        ...(match.maxOutputTokens !== undefined ? { maxOutputTokens: match.maxOutputTokens } : {}),
      };
      capabilityCache.set(key, {
        expiresAt: Date.now() + CAPABILITY_TTL_MS,
        capabilities,
      });
      return { capabilities, source: "catalog" };
    }
  } catch {
    // Fall through to preset capabilities.
  }
  if (preset.capabilities) {
    return { capabilities: preset.capabilities, source: "preset" };
  }
  const warningKey = `${tenantId}:${catalogue.id}:${model}`;
  if (!capabilityWarnings.has(warningKey)) {
    capabilityWarnings.add(warningKey);
    console.warn(
      JSON.stringify({
        level: "warn",
        msg: "model_context_window_unknown",
        tenantId,
        provider: catalogue.id,
        model,
        fallback: "runtime_default",
      }),
    );
  }
  return { source: "none" };
}

export async function listProviderModels(
  credential: {
    provider: string;
    baseUrl: string;
    model: string;
    apiKey: string;
    connectionId?: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderModel[]> {
  const catalogue = cataloguePreset(credential.provider);
  const preset = resolveRuntimePreset(credential.provider);
  if (!catalogue || !preset) throw new Error(`unsupported provider ${credential.provider}`);
  const fetched = await fetchProviderModelsForPreset({
    preset,
    catalogue,
    baseUrl: credential.baseUrl || catalogue.defaultBaseUrl,
    ...(credential.apiKey ? { apiKey: credential.apiKey } : {}),
    settings: {},
    policy: { allowLocalEndpoints: true },
    fetchImpl,
  });
  return fetched.models;
}

export async function getMaskedProvider(
  db: Database,
  tenantId: string,
): Promise<MaskedProvider | null> {
  const view = await legacyMaskedProviderView(executorFor(db), tenantId);
  if (!view) return null;
  return {
    provider: view.provider,
    name: view.name,
    protocol: view.protocol,
    baseUrl: view.baseUrl,
    model: view.model,
    hasApiKey: view.hasApiKey,
    updatedAt: view.updatedAt,
  };
}

export async function testProviderConnection(input: {
  provider: string;
  baseUrl: string;
  apiKey: string;
}): Promise<{ ok: true; models: number }> {
  const catalogue = cataloguePreset(input.provider);
  const preset = resolveRuntimePreset(input.provider);
  if (!catalogue || !preset) throw new Error(`unsupported provider ${input.provider}`);
  const result = await fetchProviderModelsForPreset({
    preset,
    catalogue,
    baseUrl: input.baseUrl,
    apiKey: input.apiKey,
    settings: {},
    policy: { allowLocalEndpoints: true },
    context: "test",
  });
  return { ok: true, models: result.models.length };
}

function guardedProviderFetch(policy: ProviderEndpointPolicy): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return providerFetch(url, {
      ...(init?.method ? { method: init.method } : {}),
      ...(init?.headers ? { headers: init.headers } : {}),
      ...(init?.body !== undefined && init?.body !== null ? { body: init.body } : {}),
      ...(init?.signal ? { signal: init.signal } : {}),
      policy,
      timeoutMs: 120_000,
      context: "inference",
    });
  }) as typeof fetch;
}

interface ProviderBindingMetadata {
  connectionId: string | null;
  presetId: string;
  protocol: string;
  model: string;
  credentialVersion: number | null;
}

/**
 * Model factory used by the API and all workers. Explicit agent bindings
 * (`config.model.connectionId`) resolve only that tenant-owned connection and
 * never silently fall back to another provider, the environment credential or
 * the deterministic adapter. Unbound legacy agents keep the documented default
 * resolution path.
 */
export function createProviderAwareModelFactory(
  db: Database,
  config: ServerConfig,
): ModelFactory {
  const secret = secretsKeyFor(config);
  const policy = resolveProviderEndpointPolicy(config);
  const deterministic = createDeterministicModelFactory();
  const fallback = createDefaultModelFactory(config);
  const exec = executorFor(db);

  const createManagedModel = async (
    resolved: ResolvedProviderConnection,
    model: string,
    agentConfig: Parameters<ModelFactory>[0],
    tenantId: string,
  ): Promise<ModelProviderPort> => {
    const configuredEndpoint = config.managedInference?.endpointUrl;
    if (!configuredEndpoint) {
      throw new ProviderError(
        "MANAGED_INFERENCE_NOT_CONFIGURED",
        "Nexus Default is not enabled on this Agent Server. Set KASITEK_INFERENCE_URL and opt in from hosted Nexus.",
        { details: { fieldPath: "baseUrl", presetId: MANAGED_INFERENCE_PRESET_ID } },
      );
    }
    const normalize = (value: string) => value.replace(/\/+$/, "");
    if (normalize(configuredEndpoint) !== normalize(resolved.baseUrl)) {
      throw new ProviderError(
        "ENDPOINT_NOT_ALLOWED",
        "Nexus Default must use the endpoint fixed by the Agent Server operator configuration",
        { details: { fieldPath: "baseUrl", reason: "managed_endpoint_mismatch" } },
      );
    }
    let managedModelAllowed = isManagedInferenceModelAllowed(
      resolved.row.preset_id,
      model,
      managedInferenceModelAllowlist(resolved.baseUrl),
    );
    if (!managedModelAllowed && isManagedInferencePreset(resolved.row.preset_id)) {
      try {
        await fetchManagedInferenceModels({
          baseUrl: resolved.baseUrl,
          ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
        });
        managedModelAllowed = isManagedInferenceModelAllowed(
          resolved.row.preset_id,
          model,
          managedInferenceModelAllowlist(resolved.baseUrl),
        );
      } catch {
        managedModelAllowed = false;
      }
    }
    if (!managedModelAllowed) {
      throw new ProviderError(
        "MODEL_NOT_ALLOWED",
        "This model is not offered by Nexus Default for this workspace",
        { details: { fieldPath: "model", allowedModel: MANAGED_INFERENCE_MODEL } },
      );
    }
    const managedPolicy: ProviderEndpointPolicy = { allowLocalEndpoints: true };
    await assertProviderEndpoint(resolved.baseUrl, managedPolicy);
    const discoveryCacheKey = `${normalize(resolved.baseUrl)}::${resolved.row.credential_version ?? 0}::${Boolean(resolved.apiKey)}`;
    const captureState: { lastServedModel?: string } = {};
    const baseFetch = guardedProviderFetch(managedPolicy);
    const capturingFetch: typeof fetch = async (input, init) => {
      captureState.lastServedModel = undefined;
      const response = await baseFetch(input, init);
      if (response.status === 413) {
        managedDiscoveryCache.delete(discoveryCacheKey);
      }
      const served = response.headers.get("x-kasitek-model");
      if (served && served.trim()) captureState.lastServedModel = served.trim();
      return response;
    };
    const adapter = createProviderModelAdapter({
      provider: resolved.preset,
      ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
      baseUrl: resolved.baseUrl,
      fetchImpl: capturingFetch,
    });
    Object.defineProperty(adapter, "lastServedModel", {
      get: () => captureState.lastServedModel,
      set: (value: unknown) => {
        captureState.lastServedModel = typeof value === "string" && value.trim() ? value.trim() : undefined;
      },
      configurable: true,
      enumerable: false,
    });
    // Discover against the verified connection even for an explicit model
    // window. The gateway can enforce a smaller independent input ceiling.
    const cachedDiscovery = managedDiscoveryCache.get(discoveryCacheKey);
    const discovery =
      cachedDiscovery && Date.now() < cachedDiscovery.expiresAt
        ? cachedDiscovery.discovery
        : await fetchManagedInferenceModels({
            baseUrl: resolved.baseUrl,
            ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
            timeoutMs: 3000,
          });
    if ((!cachedDiscovery || Date.now() >= cachedDiscovery.expiresAt) && discovery.available) {
      managedDiscoveryCache.set(discoveryCacheKey, {
        expiresAt: Date.now() + MANAGED_DISCOVERY_TTL_MS,
        discovery,
      });
    }
    const limits = managedLimits(discovery.constraints, model, agentConfig.model,
      discovery.models.find(entry => entry.id === model)?.contextLength);
    Object.defineProperty(adapter, "capabilities", {
      value: { ...resolved.preset.capabilities, ...adapter.capabilities, ...limits },
      configurable: true,
    });
    const binding: ProviderBindingMetadata = {
      connectionId: resolved.row.id || null,
      presetId: resolved.row.preset_id,
      protocol: resolved.catalogue.protocol,
      model,
      credentialVersion: Number(resolved.row.credential_version),
    };
    Object.defineProperty(adapter, "providerBinding", {
      value: binding,
      configurable: true,
      enumerable: false,
    });
    const resilient = createResilientModelProvider(adapter, {
      timeoutMs: config.model.timeoutMs,
      maxRetries: config.model.maxRetries,
      circuitFailureThreshold: config.model.circuitFailureThreshold,
      circuitCooldownMs: config.model.circuitCooldownMs,
    });
    Object.defineProperty(resilient, "providerBinding", {
      value: binding,
      configurable: true,
      enumerable: false,
    });
    return resilient;
  };

  return async (agentConfig, tenantId) => {
    const bindingId =
      typeof agentConfig.model.connectionId === "string"
        ? agentConfig.model.connectionId.trim()
        : "";
    const agentFallbacks = (agentConfig.model.fallbacks ?? [])
      .map((entry) => (typeof entry === "string" ? entry : entry.model))
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);

    if (bindingId) {
      const resolved = await resolveProviderConnectionForRuntime(exec, tenantId, bindingId, secret);
      if (isManagedInferencePreset(resolved.row.preset_id)) {
        const model = (agentConfig.model.model || "").trim();
        return createManagedModel(resolved, model, agentConfig, tenantId);
      }
      await assertProviderEndpoint(resolved.baseUrl, policy);
      const adapter = createProviderModelAdapter({
        provider: resolved.preset,
        ...(resolved.apiKey !== undefined ? { apiKey: resolved.apiKey } : {}),
        baseUrl: resolved.baseUrl,
        ...(resolved.settings.apiVersion
          ? { queryParams: { "api-version": resolved.settings.apiVersion } }
          : {}),
        fetchImpl: guardedProviderFetch(policy),
      });
      const capabilities = await resolveModelCapabilities(db, tenantId, agentConfig, secret, {
        policy,
      });
      if (capabilities.capabilities) {
        Object.defineProperty(adapter, "capabilities", {
          value: { ...(adapter.capabilities ?? {}), ...capabilities.capabilities },
          configurable: true,
          enumerable: false,
        });
      }
      const binding: ProviderBindingMetadata = {
        connectionId: resolved.row.id,
        presetId: resolved.row.preset_id,
        protocol: resolved.catalogue.protocol,
        model: agentConfig.model.model || resolved.settings.deployment || "",
        credentialVersion: Number(resolved.row.credential_version),
      };
      Object.defineProperty(adapter, "providerBinding", {
        value: binding,
        configurable: true,
        enumerable: false,
      });
      const resilient = createResilientModelProvider(adapter, {
        timeoutMs: config.model.timeoutMs,
        maxRetries: config.model.maxRetries,
        ...(agentFallbacks.length ? { fallbackModels: agentFallbacks } : {}),
        circuitFailureThreshold: config.model.circuitFailureThreshold,
        circuitCooldownMs: config.model.circuitCooldownMs,
      });
      Object.defineProperty(resilient, "providerBinding", {
        value: binding,
        configurable: true,
        enumerable: false,
      });
      return resilient;
    }

    if (config.model.mode === "deterministic") return deterministic(agentConfig, tenantId);

    const credential = await resolveDefaultCredential(exec, tenantId, secret);
    if (!credential) {
      const adapter = await fallback(agentConfig, tenantId);
      const existingBinding = (adapter as { providerBinding?: ProviderBindingMetadata }).providerBinding;
      Object.defineProperty(adapter, "providerBinding", {
        value: existingBinding ?? {
          connectionId: null,
          presetId: "environment",
          protocol: "openai-chat",
          model: agentConfig.model.model || config.model.model,
          credentialVersion: null,
        } satisfies ProviderBindingMetadata,
        configurable: true,
        enumerable: false,
      });
      return adapter;
    }
    const catalogue = cataloguePreset(credential.provider);
    const preset = resolveRuntimePreset(credential.provider);
    if (!catalogue || !preset) {
      throw new ProviderError(
        "UNSUPPORTED_PROVIDER",
        `provider credential uses unsupported provider "${credential.provider}"`,
        { details: { presetId: credential.provider } },
      );
    }
    if (isManagedInferencePreset(credential.provider)) {
      const model = (agentConfig.model.model || credential.model || "").trim();
      return createManagedModel(
        {
          row: {
            id: credential.connectionId ?? "",
            tenant_id: tenantId,
            name: "Nexus Default",
            preset_id: credential.provider,
            protocol: catalogue.protocol,
            base_url: credential.baseUrl,
            settings: {},
            encrypted_api_key: null,
            secret_ref_id: null,
            credential_version: credential.credentialVersion ?? 1,
            status: "active",
            legacy_managed: false,
            review_reason: null,
            version: 1,
            created_by_principal_id: null,
            updated_by_principal_id: null,
            created_at: new Date(0),
            updated_at: new Date(0),
          },
          catalogue,
          preset,
          baseUrl: credential.baseUrl,
          ...(credential.apiKey ? { apiKey: credential.apiKey } : {}),
          settings: {},
        },
        model,
        agentConfig,
        tenantId,
      );
    }
    await assertProviderEndpoint(credential.baseUrl, policy);
    const adapter = createProviderModelAdapter({
      provider: preset,
      ...(credential.apiKey ? { apiKey: credential.apiKey } : {}),
      baseUrl: credential.baseUrl,
      fetchImpl: guardedProviderFetch(policy),
    });
    const capabilities = await resolveModelCapabilities(db, tenantId, agentConfig, secret, {
      policy,
    });
    if (capabilities.capabilities) {
      Object.defineProperty(adapter, "capabilities", {
        value: { ...(adapter.capabilities ?? {}), ...capabilities.capabilities },
        configurable: true,
        enumerable: false,
      });
    }
    const binding: ProviderBindingMetadata = {
      connectionId: credential.connectionId ?? null,
      presetId: credential.provider,
      protocol: catalogue.protocol,
      model: agentConfig.model.model || credential.model,
      credentialVersion: credential.credentialVersion ?? null,
    };
    Object.defineProperty(adapter, "providerBinding", {
      value: binding,
      configurable: true,
      enumerable: false,
    });
    const agentFallbackModels = [
      ...(config.model.fallbackModel ? [config.model.fallbackModel] : []),
      ...agentFallbacks,
    ];
    const resilient = createResilientModelProvider(adapter, {
      timeoutMs: config.model.timeoutMs,
      maxRetries: config.model.maxRetries,
      ...(agentFallbackModels.length ? { fallbackModels: agentFallbackModels } : {}),
      circuitFailureThreshold: config.model.circuitFailureThreshold,
      circuitCooldownMs: config.model.circuitCooldownMs,
    });
    Object.defineProperty(resilient, "providerBinding", {
      value: binding,
      configurable: true,
      enumerable: false,
    });
    return resilient;
  };
}

// Re-export the policy-aware test helper under the legacy name used by callers.
export async function testLegacyProviderConnection(params: {
  db: Database;
  tenantId: string;
  secret: string;
  policy: ProviderEndpointPolicy;
  input: {
    connectionId?: string;
    presetId?: string;
    baseUrl?: string;
    apiKey?: string;
    secretRefId?: string;
    settings?: unknown;
  };
  fetchImpl?: typeof fetch;
}) {
  return testProviderConnectionConfig({
    exec: executorFor(params.db),
    tenantId: params.tenantId,
    secret: params.secret,
    policy: params.policy,
    input: params.input,
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
  });
}
