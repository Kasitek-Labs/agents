import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  getModelProviderPreset,
  listModelProviderPresets,
  type ModelCapabilities,
  type ModelProviderPreset,
  type ModelWireProtocol,
} from "@kasitek/runtime";
import type { ServerConfig } from "./config.js";

/**
 * Provider catalogue: a versioned, runtime-derived description of every model
 * provider preset the Agent Server can talk to. The runtime preset list is the
 * single source of truth for IDs, protocols, default endpoints, auth quirks and
 * declared capabilities. Adding a preset using an existing protocol requires
 * no changes here or in the Nexus database/rendering: unknown presets receive
 * generic metadata derived from their runtime entry.
 */

export const PROVIDER_CATALOGUE_VERSION = 1;
export const PROVIDER_CONNECTION_API_VERSION = 1;

export const PROVIDER_ERROR_STATUS: Record<string, number> = {
  UNSUPPORTED_PROVIDER: 400,
  INVALID_PROVIDER_CONNECTION: 400,
  INVALID_FIELD: 400,
  CREDENTIAL_REQUIRED: 400,
  CREDENTIAL_REQUIRED_FOR_DESTINATION_CHANGE: 400,
  INVALID_SECRET_REFERENCE: 400,
  ENDPOINT_INVALID: 400,
  ENDPOINT_NOT_ALLOWED: 400,
  ENDPOINT_UNRESOLVED: 400,
  MODEL_REQUIRED: 400,
  MODEL_NOT_ALLOWED: 400,
  INVALID_CURSOR: 400,
  NOT_FOUND: 404,
  CONNECTION_NOT_FOUND: 404,
  CONNECTION_DISABLED: 409,
  CONNECTION_NAME_CONFLICT: 409,
  CONNECTION_IN_USE: 409,
  CONNECTION_IN_USE_DESTINATION_CHANGE: 409,
  DEFAULT_CHANGED: 409,
  STALE_CONNECTION: 409,
  AMBIGUOUS_LEGACY_WRITE: 409,
  INVALID_CREDENTIALS: 401,
  FORBIDDEN: 403,
  MISSING_ENDPOINT: 404,
  UNSUPPORTED_MODEL_LISTING: 422,
  RATE_LIMITED: 429,
  CONNECTIVITY_ERROR: 502,
  PROVIDER_TIMEOUT: 504,
  PROVIDER_REDIRECT_BLOCKED: 502,
  PROVIDER_RESPONSE_INVALID: 502,
  PROVIDER_FORBIDDEN: 403,
  CREDENTIAL_UNAVAILABLE: 503,
  CREDENTIAL_RESOLUTION_FAILED: 503,
  MANAGED_INFERENCE_NOT_CONFIGURED: 503,
};

export type ProviderErrorCode = keyof typeof PROVIDER_ERROR_STATUS;

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly httpStatus: number;
  readonly details: Record<string, unknown>;
  readonly retryable: boolean;

  constructor(
    code: ProviderErrorCode,
    message: string,
    options: { details?: Record<string, unknown>; retryable?: boolean } = {},
  ) {
    super(message);
    this.name = "ProviderError";
    this.code = code;
    this.httpStatus = PROVIDER_ERROR_STATUS[code] ?? 400;
    this.details = options.details ?? {};
    this.retryable =
      options.retryable ??
      (code === "RATE_LIMITED" ||
        code === "CONNECTIVITY_ERROR" ||
        code === "PROVIDER_TIMEOUT");
  }
}

export interface ProviderModel {
  id: string;
  name?: string;
  contextLength?: number;
  maxOutputTokens?: number;
  free?: boolean;
  /** Managed gateway model tier (`free`, `free_credit`, `paid`), when advertised. */
  tier?: "free" | "free_credit" | "paid";
  /**
   * Reasoning effort levels explicitly supported by this model, in the
   * provider's advertised order. Omitted when the provider does not publish
   * per-model effort metadata; callers must not invent options.
   */
  reasoningEfforts?: string[];
  /** Whether the workspace can call this model right now, when advertised. */
  available?: boolean;
  requiresCredits?: boolean;
  requiresUpgrade?: boolean;
  /** Customer-facing price per 1M tokens, when advertised by the gateway. */
  pricing?: {
    inputMicroUsdPerMillion?: number;
    outputMicroUsdPerMillion?: number;
  };
}

export interface ProviderCatalogueCapabilities {
  known: boolean;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  supportsTools: boolean | null;
  supportsStructuredOutput: boolean | null;
  supportsPromptCaching: boolean | null;
}

export type ProviderDiscoveryMethod =
  | "openai-models"
  | "anthropic-models"
  | "google-models"
  | "none";

export interface ProviderCatalogueField {
  key: string;
  label: string;
  type: "url" | "secret" | "text" | "select";
  required: boolean;
  advanced: boolean;
  placeholder?: string;
  default?: string;
  description?: string;
}

export interface ProviderCataloguePreset {
  id: string;
  brandId: string;
  brandName: string;
  variantName: string;
  displayName: string;
  description: string;
  protocol: ModelWireProtocol;
  defaultBaseUrl: string;
  apiKeyOptional: boolean;
  credentialRequirement: "required" | "optional";
  isCustom: boolean;
  hiddenVariant: boolean;
  managedInference?: boolean;
  auth: {
    header: string;
    scheme: string;
  };
  configurableFields: ProviderCatalogueField[];
  discovery: {
    supported: boolean;
    method: ProviderDiscoveryMethod;
    manualModelEntry: boolean;
  };
  capabilities: ProviderCatalogueCapabilities;
  streaming: boolean | null;
  supportsTools: boolean | null;
  supportsStructuredOutput: boolean | null;
  pricing: Record<string, unknown> | null;
}

export interface ProviderCatalogueBrand {
  id: string;
  name: string;
  description: string;
  primaryPresetId: string;
  presetIds: string[];
}

export interface ProviderCatalogueView {
  version: number;
  presets: ProviderCataloguePreset[];
  brands: ProviderCatalogueBrand[];
}

const HIDDEN_VARIANTS = new Set([
  "openai-responses",
  "google-openai",
  "opencode-responses",
  "opencode-anthropic",
  "opencode-google",
  "opencode-go-responses",
  "opencode-go-anthropic",
  "opencode-go-google",
]);

interface BrandOverride {
  brandId: string;
  brandName: string;
  variantName: string;
  description?: string;
}

const BRAND_OVERRIDES: Record<string, BrandOverride> = {
  openai: {
    brandId: "openai",
    brandName: "OpenAI",
    variantName: "Chat Completions",
    description: "GPT models for planning, drafting and tool use.",
  },
  "openai-responses": {
    brandId: "openai",
    brandName: "OpenAI",
    variantName: "Responses API",
  },
  openrouter: {
    brandId: "openrouter",
    brandName: "OpenRouter",
    variantName: "",
    description: "Route requests across compatible hosted models with one key.",
  },
  anthropic: {
    brandId: "anthropic",
    brandName: "Anthropic",
    variantName: "Messages API",
    description: "Claude models for reasoning, writing and tool use.",
  },
  google: {
    brandId: "google",
    brandName: "Google Gemini",
    variantName: "Gemini API",
    description: "Gemini models with very large context windows.",
  },
  "google-openai": {
    brandId: "google",
    brandName: "Google Gemini",
    variantName: "OpenAI-compatible",
  },
  deepseek: {
    brandId: "deepseek",
    brandName: "DeepSeek",
    variantName: "",
  },
  opencode: {
    brandId: "opencode",
    brandName: "OpenCode Console",
    variantName: "Chat Completions",
    description: "OpenCode Console inference using the OpenAI Chat Completions protocol.",
  },
  "opencode-responses": {
    brandId: "opencode",
    brandName: "OpenCode Console",
    variantName: "Responses API",
  },
  "opencode-anthropic": {
    brandId: "opencode",
    brandName: "OpenCode Console",
    variantName: "Anthropic Messages",
  },
  "opencode-google": {
    brandId: "opencode",
    brandName: "OpenCode Console",
    variantName: "Google Gemini",
  },
  "opencode-go": {
    brandId: "opencode-go",
    brandName: "OpenCode Go",
    variantName: "Chat Completions",
    description: "OpenCode Go inference with low-cost hosted models.",
  },
  "opencode-go-responses": {
    brandId: "opencode-go",
    brandName: "OpenCode Go",
    variantName: "Responses API",
  },
  "opencode-go-anthropic": {
    brandId: "opencode-go",
    brandName: "OpenCode Go",
    variantName: "Anthropic Messages",
  },
  "opencode-go-google": {
    brandId: "opencode-go",
    brandName: "OpenCode Go",
    variantName: "Google Gemini",
  },
  groq: { brandId: "groq", brandName: "Groq", variantName: "" },
  together: { brandId: "together", brandName: "Together AI", variantName: "" },
  fireworks: { brandId: "fireworks", brandName: "Fireworks AI", variantName: "" },
  mistral: { brandId: "mistral", brandName: "Mistral AI", variantName: "" },
  xai: { brandId: "xai", brandName: "xAI (Grok)", variantName: "" },
  perplexity: { brandId: "perplexity", brandName: "Perplexity", variantName: "" },
  cerebras: { brandId: "cerebras", brandName: "Cerebras", variantName: "" },
  sambanova: { brandId: "sambanova", brandName: "SambaNova", variantName: "" },
  moonshot: { brandId: "moonshot", brandName: "Moonshot AI (Kimi)", variantName: "" },
  qwen: { brandId: "qwen", brandName: "Alibaba DashScope (Qwen)", variantName: "" },
  zhipu: { brandId: "zhipu", brandName: "Zhipu AI (GLM)", variantName: "" },
  minimax: { brandId: "minimax", brandName: "MiniMax", variantName: "" },
  nvidia: { brandId: "nvidia", brandName: "NVIDIA NIM", variantName: "" },
  nebius: { brandId: "nebius", brandName: "Nebius AI Studio", variantName: "" },
  hyperbolic: { brandId: "hyperbolic", brandName: "Hyperbolic", variantName: "" },
  "azure-openai": {
    brandId: "azure-openai",
    brandName: "Azure OpenAI",
    variantName: "",
    description: "Azure-hosted OpenAI deployments using a resource endpoint and API key.",
  },
  ollama: {
    brandId: "ollama",
    brandName: "Ollama",
    variantName: "Local",
    description: "Local Ollama server on the Agent Server machine or network. API key is optional.",
  },
  vllm: {
    brandId: "vllm",
    brandName: "vLLM",
    variantName: "Local",
    description: "Self-hosted vLLM OpenAI-compatible server. API key is optional.",
  },
  lmstudio: {
    brandId: "lmstudio",
    brandName: "LM Studio",
    variantName: "Local",
    description: "Local LM Studio OpenAI-compatible server. API key is optional.",
  },
  litellm: {
    brandId: "litellm",
    brandName: "LiteLLM",
    variantName: "Proxy",
    description: "LiteLLM proxy exposing many models behind one OpenAI-compatible endpoint.",
  },
};

const CUSTOM_PRESET_ID = "custom";

export const MANAGED_INFERENCE_PRESET_ID = "kasitek-auto";
export const MANAGED_INFERENCE_MODEL = "openrouter/free";

export function isManagedInferencePreset(presetId: string): boolean {
  return presetId === MANAGED_INFERENCE_PRESET_ID;
}

const MANAGED_FREE_MODEL_PATTERN = /^[~a-z0-9][a-z0-9._~/-]*:free$/i;

const managedInferenceAllowlists = new Map<string, ReadonlySet<string>>();

function managedInferenceAllowlistKey(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

/** Caches the model ids advertised by a managed inference gateway catalogue. */
export function rememberManagedInferenceModels(
  baseUrl: string,
  modelIds: Iterable<string>,
): void {
  const key = managedInferenceAllowlistKey(baseUrl);
  if (!key) return;
  const allowlist = new Set<string>();
  for (const id of modelIds) {
    if (typeof id !== "string") continue;
    const candidate = id.trim();
    if (candidate && candidate.length <= 200) allowlist.add(candidate);
  }
  if (allowlist.size > 0) managedInferenceAllowlists.set(key, allowlist);
}

export function managedInferenceModelAllowlist(
  baseUrl: string | null | undefined,
): ReadonlySet<string> | null {
  if (!baseUrl) return null;
  return managedInferenceAllowlists.get(managedInferenceAllowlistKey(baseUrl)) ?? null;
}

export function clearManagedInferenceModelAllowlists(): void {
  managedInferenceAllowlists.clear();
}

export function isManagedInferenceModelAllowed(
  presetId: string,
  model: string | undefined | null,
  allowlist?: ReadonlySet<string> | null,
): boolean {
  if (!isManagedInferencePreset(presetId)) return true;
  if (typeof model !== "string") return false;
  const candidate = model.trim();
  if (!candidate || candidate.length > 200) return false;
  if (candidate === MANAGED_INFERENCE_MODEL || MANAGED_FREE_MODEL_PATTERN.test(candidate))
    return true;
  return allowlist?.has(candidate) === true;
}

export function managedPresetDefinition(): ModelProviderPreset {
  return {
    id: MANAGED_INFERENCE_PRESET_ID,
    name: "Nexus Default",
    protocol: "openai-chat",
    defaultBaseUrl: "",
    apiKeyOptional: false,
    capabilities: {
      supportsTools: true,
      supportsStructuredOutput: false,
      supportsPromptCaching: false,
    },
  };
}

function managedCataloguePreset(): ProviderCataloguePreset {
  return {
    id: MANAGED_INFERENCE_PRESET_ID,
    brandId: "nexus",
    brandName: "Nexus",
    variantName: "Default",
    displayName: "Nexus Default",
    description:
      "KasiTek-hosted free inference through OpenRouter free models, defaulting to openrouter/free with no paid fallback.",
    protocol: "openai-chat",
    defaultBaseUrl: "",
    apiKeyOptional: false,
    credentialRequirement: "required",
    isCustom: false,
    hiddenVariant: false,
    managedInference: true,
    auth: { header: "authorization", scheme: "Bearer" },
    configurableFields: [
      {
        key: "apiKey",
        label: "Workspace grant",
        type: "secret",
        required: true,
        advanced: false,
        description:
          "Scoped, revocable workspace grant created from hosted Nexus. This is never an upstream provider key.",
      },
    ],
    discovery: { supported: false, method: "none", manualModelEntry: false },
    capabilities: {
      known: true,
      contextWindow: null,
      maxOutputTokens: null,
      supportsTools: true,
      supportsStructuredOutput: false,
      supportsPromptCaching: false,
    },
    streaming: true,
    supportsTools: true,
    supportsStructuredOutput: false,
    pricing: null,
  };
}

export function customPresetDefinition(): ModelProviderPreset {
  return {
    id: CUSTOM_PRESET_ID,
    name: "Custom OpenAI-compatible",
    protocol: "openai-chat",
    defaultBaseUrl: "",
    apiKeyOptional: true,
  };
}

function presetNameParts(preset: { id: string; name: string }): { base: string; variant: string } {
  const match = preset.name.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
  if (match) {
    return { base: match[1]!.trim(), variant: match[2]!.trim() };
  }
  return { base: preset.name.trim(), variant: "" };
}

function capabilitiesFor(preset: ModelProviderPreset): ProviderCatalogueCapabilities {
  const declared: ModelCapabilities | undefined = preset.capabilities;
  if (!declared) {
    return {
      known: false,
      contextWindow: null,
      maxOutputTokens: null,
      supportsTools: null,
      supportsStructuredOutput: null,
      supportsPromptCaching: null,
    };
  }
  return {
    known: true,
    contextWindow: declared.contextWindow ?? null,
    maxOutputTokens: declared.maxOutputTokens ?? null,
    supportsTools: declared.supportsTools ?? null,
    supportsStructuredOutput: declared.supportsStructuredOutput ?? null,
    supportsPromptCaching: declared.supportsPromptCaching ?? null,
  };
}

function authFor(preset: ModelProviderPreset): { header: string; scheme: string } {
  if (preset.authHeader !== undefined) {
    return { header: preset.authHeader, scheme: preset.authScheme ?? "" };
  }
  if (preset.protocol === "anthropic-messages") {
    return { header: "x-api-key", scheme: "" };
  }
  if (preset.protocol === "google-gemini") {
    return { header: "x-goog-api-key", scheme: "" };
  }
  return { header: "authorization", scheme: "Bearer" };
}

function discoveryFor(protocol: ModelWireProtocol): ProviderCataloguePreset["discovery"] {
  switch (protocol) {
    case "anthropic-messages":
      return { supported: true, method: "anthropic-models", manualModelEntry: true };
    case "google-gemini":
      return { supported: true, method: "google-models", manualModelEntry: true };
    case "openai-responses":
    case "openai-chat":
      return { supported: true, method: "openai-models", manualModelEntry: true };
    default:
      return { supported: false, method: "none", manualModelEntry: true };
  }
}

function configurableFieldsFor(
  preset: ModelProviderPreset,
  isCustom: boolean,
): ProviderCatalogueField[] {
  const fields: ProviderCatalogueField[] = [
    {
      key: "baseUrl",
      label: isCustom ? "Endpoint URL" : "Endpoint override",
      type: "url",
      required: isCustom,
      advanced: !isCustom,
      ...(preset.defaultBaseUrl ? { placeholder: preset.defaultBaseUrl } : {}),
      ...(preset.defaultBaseUrl ? { default: preset.defaultBaseUrl } : {}),
      description: isCustom
        ? "OpenAI-compatible endpoint including the version path, for example https://host/v1."
        : "Leave blank to use the provider default endpoint.",
    },
    {
      key: "apiKey",
      label: "API key",
      type: "secret",
      required: !preset.apiKeyOptional,
      advanced: false,
      description: preset.apiKeyOptional
        ? "Optional for local or keyless servers. Stored encrypted on the server."
        : "Stored encrypted on the server and never returned to the browser.",
    },
  ];
  if (preset.id === "azure-openai") {
    fields.push({
      key: "deployment",
      label: "Deployment name",
      type: "text",
      required: false,
      advanced: false,
      placeholder: "my-gpt-deployment",
      description: "Azure OpenAI deployment identifier. Use it as the model ID when selecting a model.",
    });
    fields.push({
      key: "apiVersion",
      label: "API version",
      type: "text",
      required: false,
      advanced: true,
      placeholder: "2024-10-21",
      description: "Optional Azure OpenAI api-version query parameter.",
    });
  }
  return fields;
}

function buildCataloguePreset(
  preset: ModelProviderPreset,
  isCustom = false,
): ProviderCataloguePreset {
  const override = BRAND_OVERRIDES[preset.id];
  const parts = presetNameParts(preset);
  const brandId = override?.brandId ?? (isCustom ? CUSTOM_PRESET_ID : preset.id);
  const brandName = override?.brandName ?? (isCustom ? "Custom OpenAI-compatible" : parts.base);
  const variantName = override?.variantName ?? (isCustom ? "" : parts.variant);
  const displayName = isCustom
    ? "Custom OpenAI-compatible"
    : variantName
      ? `${brandName} (${variantName})`
      : brandName;
  const capabilities = capabilitiesFor(preset);
  const discovery = discoveryFor(preset.protocol);
  return {
    id: preset.id,
    brandId,
    brandName,
    variantName,
    displayName,
    description:
      override?.description ??
      (isCustom
        ? "Connect any OpenAI-compatible endpoint, including self-hosted gateways and custom URLs."
        : `${brandName} models over the ${preset.protocol} protocol.`),
    protocol: preset.protocol,
    defaultBaseUrl: preset.defaultBaseUrl,
    apiKeyOptional: Boolean(preset.apiKeyOptional),
    credentialRequirement: preset.apiKeyOptional ? "optional" : "required",
    isCustom,
    hiddenVariant: HIDDEN_VARIANTS.has(preset.id),
    managedInference: false,
    auth: authFor(preset),
    configurableFields: configurableFieldsFor(preset, isCustom),
    discovery,
    capabilities,
    streaming: preset.protocol ? true : null,
    supportsTools: capabilities.supportsTools,
    supportsStructuredOutput: capabilities.supportsStructuredOutput,
    pricing: (preset.pricing as Record<string, unknown> | undefined) ?? null,
  };
}

let cachedCatalogue: ProviderCatalogueView | undefined;

export function providerCatalogue(): ProviderCatalogueView {
  if (cachedCatalogue) return cachedCatalogue;
  const presets: ProviderCataloguePreset[] = listModelProviderPresets().map((preset) =>
    buildCataloguePreset(preset),
  );
  const custom = customPresetDefinition();
  if (!presets.some((preset) => preset.id === custom.id)) {
    presets.push(buildCataloguePreset(custom, true));
  }
  if (!presets.some((preset) => preset.id === MANAGED_INFERENCE_PRESET_ID)) {
    presets.push(managedCataloguePreset());
  }
  const brandsById = new Map<string, ProviderCatalogueBrand>();
  for (const preset of presets) {
    let brand = brandsById.get(preset.brandId);
    if (!brand) {
      brand = {
        id: preset.brandId,
        name: preset.brandName,
        description: preset.description,
        primaryPresetId: preset.id,
        presetIds: [],
      };
      brandsById.set(preset.brandId, brand);
    }
    brand.presetIds.push(preset.id);
  }
  cachedCatalogue = { version: PROVIDER_CATALOGUE_VERSION, presets, brands: [...brandsById.values()] };
  return cachedCatalogue;
}

export function cataloguePreset(presetId: string): ProviderCataloguePreset | undefined {
  return providerCatalogue().presets.find((preset) => preset.id === presetId);
}

export function legacyPresetView(preset: ProviderCataloguePreset): {
  id: string;
  name: string;
  protocol: string;
  defaultBaseUrl: string;
  apiKeyOptional: boolean;
} {
  return {
    id: preset.id,
    name: preset.brandName,
    protocol: preset.protocol,
    defaultBaseUrl: preset.defaultBaseUrl,
    apiKeyOptional: preset.apiKeyOptional,
  };
}

/** Resolve a runtime preset for adapter creation. Custom keeps its identity. */
export function resolveRuntimePreset(presetId: string): ModelProviderPreset | undefined {
  if (presetId === CUSTOM_PRESET_ID) return customPresetDefinition();
  if (presetId === MANAGED_INFERENCE_PRESET_ID) return managedPresetDefinition();
  return getModelProviderPreset(presetId);
}

export function isValidCataloguePreset(presetId: string): boolean {
  return cataloguePreset(presetId) !== undefined && resolveRuntimePreset(presetId) !== undefined;
}

/**
 * Normalized provider settings. Only keys declared in the preset catalogue are
 * accepted; values are bounded, trimmed strings. Secrets never enter settings.
 */
export function validateProviderSettings(
  preset: ProviderCataloguePreset,
  input: unknown,
): Record<string, string> {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new ProviderError("INVALID_FIELD", "settings must be an object", {
      details: { fieldPath: "settings" },
    });
  }
  const allowed = new Map(
    preset.configurableFields
      .filter((field) => field.key !== "baseUrl" && field.key !== "apiKey")
      .map((field) => [field.key, field]),
  );
  const output: Record<string, string> = {};
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    const field = allowed.get(key);
    if (!field) {
      throw new ProviderError(
        "INVALID_FIELD",
        `unsupported setting "${key}" for provider ${preset.id}`,
        { details: { fieldPath: `settings.${key}`, allowed: [...allowed.keys()] } },
      );
    }
    if (raw === undefined || raw === null || raw === "") continue;
    if (typeof raw !== "string") {
      throw new ProviderError("INVALID_FIELD", `setting ${key} must be a string`, {
        details: { fieldPath: `settings.${key}` },
      });
    }
    const value = raw.trim();
    if (value.length > 512) {
      throw new ProviderError("INVALID_FIELD", `setting ${key} is too long`, {
        details: { fieldPath: `settings.${key}` },
      });
    }
    if (key === "deployment" && !/^[A-Za-z0-9._-]{1,128}$/.test(value)) {
      throw new ProviderError("INVALID_FIELD", "deployment must contain only letters, digits, dot, underscore or hyphen", {
        details: { fieldPath: "settings.deployment" },
      });
    }
    if (key === "apiVersion" && !/^[A-Za-z0-9._-]{1,64}$/.test(value)) {
      throw new ProviderError("INVALID_FIELD", "apiVersion contains unsupported characters", {
        details: { fieldPath: "settings.apiVersion" },
      });
    }
    output[key] = value;
  }
  return output;
}

export function normalizeConnectionName(name: unknown): string {
  if (typeof name !== "string") {
    throw new ProviderError("INVALID_FIELD", "name is required", { details: { fieldPath: "name" } });
  }
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 120) {
    throw new ProviderError("INVALID_FIELD", "name must be 1-120 characters", {
      details: { fieldPath: "name" },
    });
  }
  return trimmed;
}

export function normalizeBaseUrl(raw: unknown, preset: ProviderCataloguePreset): string {
  const input = typeof raw === "string" ? raw.trim() : "";
  const base = input || preset.defaultBaseUrl;
  if (!base) {
    throw new ProviderError("ENDPOINT_INVALID", "baseUrl is required for this provider", {
      details: { fieldPath: "baseUrl" },
    });
  }
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new ProviderError("ENDPOINT_INVALID", "baseUrl must be a valid URL", {
      details: { fieldPath: "baseUrl" },
    });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ProviderError("ENDPOINT_INVALID", "baseUrl must use http or https", {
      details: { fieldPath: "baseUrl" },
    });
  }
  if (url.username || url.password) {
    throw new ProviderError("ENDPOINT_INVALID", "baseUrl must not embed credentials", {
      details: { fieldPath: "baseUrl" },
    });
  }
  // Canonical form without trailing slashes for stable destination comparison.
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export interface ProviderEndpointPolicy {
  allowLocalEndpoints: boolean;
}

export function resolveProviderEndpointPolicy(config: Pick<ServerConfig, "providers">): ProviderEndpointPolicy {
  return { allowLocalEndpoints: config.providers?.allowLocalEndpoints === true };
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function ipv4Parts(host: string): [number, number, number, number] | undefined {
  if (isIP(host) !== 4) return undefined;
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return undefined;
  }
  return parts as [number, number, number, number];
}

/** Never allow cloud metadata or link-local targets, even with local approval. */
function isMetadataOrLinkLocal(host: string): boolean {
  const normalized = stripIpv6Brackets(host.toLowerCase());
  if (
    normalized === "metadata.google.internal" ||
    normalized === "metadata" ||
    normalized === "instance-data"
  ) {
    return true;
  }
  const v4 = ipv4Parts(normalized);
  if (v4) {
    const [a, b] = v4;
    // 169.254.0.0/16 link-local (includes 169.254.169.254 metadata); 100.100.100.200 Alibaba metadata.
    return (a === 169 && b === 254) || normalized === "100.100.100.200" || normalized === "192.0.0.192";
  }
  if (isIP(normalized) === 6) {
    if (normalized === "fd00:ec2::254") return true;
    if (normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")) {
      return true;
    }
    if (normalized.startsWith("::ffff:")) {
      return isMetadataOrLinkLocal(normalized.slice("::ffff:".length));
    }
  }
  return false;
}

function isPrivateAddress(host: string): boolean {
  const normalized = stripIpv6Brackets(host.toLowerCase());
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local")
  ) {
    return true;
  }
  const v4 = ipv4Parts(normalized);
  if (v4) {
    const [a, b] = v4;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (isIP(normalized) === 6) {
    if (normalized === "::" || normalized === "::1") return true;
    if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
    if (normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")) {
      return true;
    }
    if (normalized.startsWith("::ffff:")) return isPrivateAddress(normalized.slice("::ffff:".length));
  }
  return false;
}

type LookupResult = Array<{ address: string; family: number }>;

/**
 * Validate a provider endpoint before any connection test, model discovery or
 * inference request. When local endpoints are not operator-approved, private,
 * loopback, link-local and metadata targets are denied and DNS answers are
 * checked. Operator approval allows private/loopback inference targets on the
 * Agent Server network, but metadata and link-local destinations always stay
 * denied.
 */
export async function assertProviderEndpoint(
  rawUrl: string,
  policy: ProviderEndpointPolicy,
  lookupImpl: typeof lookup = lookup,
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ProviderError("ENDPOINT_INVALID", "provider endpoint must be a valid URL", {
      details: { fieldPath: "baseUrl" },
    });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ProviderError("ENDPOINT_INVALID", "provider endpoint must use http or https", {
      details: { fieldPath: "baseUrl" },
    });
  }
  if (url.username || url.password) {
    throw new ProviderError("ENDPOINT_INVALID", "provider endpoint must not embed credentials", {
      details: { fieldPath: "baseUrl" },
    });
  }
  const host = url.hostname.toLowerCase();
  const hostWithoutBrackets = stripIpv6Brackets(host);
  if (isMetadataOrLinkLocal(host) || isMetadataOrLinkLocal(hostWithoutBrackets)) {
    throw new ProviderError("ENDPOINT_NOT_ALLOWED", `provider endpoint target is not allowed: ${host}`, {
      details: { fieldPath: "baseUrl", reason: "metadata_or_link_local" },
    });
  }
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!policy.allowLocalEndpoints) {
    if (isPrivateAddress(host) || isPrivateAddress(hostWithoutBrackets)) {
      throw new ProviderError(
        "ENDPOINT_NOT_ALLOWED",
        `provider endpoint target is private or local (${host}). Ask the server operator to enable PROVIDER_ALLOW_LOCAL_ENDPOINTS for local inference on the Agent Server network.`,
        { details: { fieldPath: "baseUrl", reason: "private_address" } },
      );
    }
    if (port !== 80 && port !== 443) {
      throw new ProviderError(
        "ENDPOINT_NOT_ALLOWED",
        `provider endpoint port ${port} is not allowed by default. Use 80/443 or ask the operator to enable local endpoints.`,
        { details: { fieldPath: "baseUrl", reason: "port_not_allowed" } },
      );
    }
    if (!isIP(hostWithoutBrackets)) {
      let addresses: LookupResult;
      try {
        addresses = (await lookupImpl(hostWithoutBrackets, { all: true, verbatim: true })) as unknown as LookupResult;
      } catch {
        throw new ProviderError("ENDPOINT_UNRESOLVED", `provider endpoint host could not be resolved: ${host}`, {
          details: { fieldPath: "baseUrl", reason: "unresolved" },
        });
      }
      if (!Array.isArray(addresses) || addresses.length === 0) {
        throw new ProviderError("ENDPOINT_UNRESOLVED", `provider endpoint host could not be resolved: ${host}`, {
          details: { fieldPath: "baseUrl", reason: "unresolved" },
        });
      }
      for (const entry of addresses) {
        const address = String(entry.address ?? "").toLowerCase();
        if (isMetadataOrLinkLocal(address) || isPrivateAddress(address)) {
          throw new ProviderError(
            "ENDPOINT_NOT_ALLOWED",
            `provider endpoint host ${host} resolves to a private or local address. Ask the server operator to enable local endpoints if this is intended.`,
            { details: { fieldPath: "baseUrl", reason: "private_resolution" } },
          );
        }
      }
    }
  }
  return url;
}

export function providerAuthHeaders(
  preset: ModelProviderPreset,
  apiKey: string | undefined,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(preset.defaultHeaders ?? {}), ...(extraHeaders ?? {}) };
  if (apiKey) {
    const auth = authFor(preset);
    headers[auth.header] = auth.scheme ? `${auth.scheme} ${apiKey}` : apiKey;
  }
  if (preset.protocol === "anthropic-messages" && !headers["anthropic-version"]) {
    headers["anthropic-version"] = "2023-06-01";
  }
  return headers;
}

export function modelDiscoveryUrl(preset: ModelProviderPreset, baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  if (preset.protocol === "anthropic-messages") {
    return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
  }
  return `${base}/models`;
}

export type ProviderFailureCategory =
  | "invalid_credentials"
  | "forbidden"
  | "missing_endpoint"
  | "unsupported_model_listing"
  | "rate_limited"
  | "connectivity"
  | "timeout"
  | "redirect_blocked"
  | "invalid_response";

export function classifyProviderHttpStatus(
  status: number,
  context: "test" | "discovery" | "inference" = "discovery",
): { code: ProviderErrorCode; category: ProviderFailureCategory; message: string; retryable: boolean } {
  if (status === 400) {
    return {
      code: context === "discovery" ? "UNSUPPORTED_MODEL_LISTING" : "INVALID_FIELD",
      category: context === "discovery" ? "unsupported_model_listing" : "invalid_response",
      message: "provider rejected the request",
      retryable: false,
    };
  }
  if (status === 401) {
    return {
      code: "INVALID_CREDENTIALS",
      category: "invalid_credentials",
      message: "provider rejected the credential (HTTP 401)",
      retryable: false,
    };
  }
  if (status === 403) {
    return {
      code: "FORBIDDEN",
      category: "forbidden",
      message: "provider denied access (HTTP 403). Check key permissions or account access.",
      retryable: false,
    };
  }
  if (status === 404) {
    return context === "discovery"
      ? {
          code: "UNSUPPORTED_MODEL_LISTING",
          category: "unsupported_model_listing",
          message: "provider does not expose a model list at this endpoint (HTTP 404). Enter a model ID manually.",
          retryable: false,
        }
      : {
          code: "MISSING_ENDPOINT",
          category: "missing_endpoint",
          message: "provider endpoint was not found (HTTP 404). Check the base URL.",
          retryable: false,
        };
  }
  if (status === 429) {
    return {
      code: "RATE_LIMITED",
      category: "rate_limited",
      message: "provider rate limit reached (HTTP 429). Retry later.",
      retryable: true,
    };
  }
  if (status >= 500) {
    return {
      code: "CONNECTIVITY_ERROR",
      category: "connectivity",
      message: `provider is unavailable (HTTP ${status})`,
      retryable: true,
    };
  }
  return {
    code: context === "discovery" ? "UNSUPPORTED_MODEL_LISTING" : "PROVIDER_RESPONSE_INVALID",
    category: "invalid_response",
    message: `provider returned HTTP ${status}`,
    retryable: false,
  };
}

export function providerFailureFromError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/abort|timeout|timed out/i.test(message)) {
    return new ProviderError("PROVIDER_TIMEOUT", "provider request timed out", {
      details: { category: "timeout" satisfies ProviderFailureCategory },
    });
  }
  return new ProviderError("CONNECTIVITY_ERROR", "provider could not be reached", {
    details: { category: "connectivity" satisfies ProviderFailureCategory },
  });
}

export interface ProviderHttpOptions {
  headers?: HeadersInit;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  policy?: ProviderEndpointPolicy;
  method?: string;
  body?: RequestInit["body"];
  signal?: AbortSignal;
  context?: "test" | "discovery" | "inference";
}

/**
 * Shared outbound transport for provider tests, discovery and inference:
 * validates the endpoint, never follows redirects (so credentials are never
 * forwarded to another origin) and maps transport failures to classified
 * provider errors without echoing secrets.
 */
export async function providerFetch(
  rawUrl: string,
  options: ProviderHttpOptions = {},
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const policy = options.policy ?? { allowLocalEndpoints: false };
  await assertProviderEndpoint(rawUrl, policy);
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 15_000;
  const timer = setTimeout(() => controller.abort(new Error("provider request timed out")), timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  let response: Response;
  try {
    response = await fetchImpl(rawUrl, {
      method: options.method ?? "GET",
      headers: options.headers,
      ...(options.body !== undefined ? { body: options.body } : {}),
      redirect: "manual",
      signal,
    });
  } catch (error) {
    clearTimeout(timer);
    if (options.signal?.aborted) throw error;
    throw providerFailureFromError(error);
  }
  clearTimeout(timer);
  if (response.status >= 300 && response.status < 400) {
    // Never forward credentials on redirects. Treat any redirect as a blocked
    // outbound request so an operator can fix the configured endpoint.
    const locationHost = (() => {
      try {
        return new URL(response.headers.get("location") ?? "", rawUrl).host;
      } catch {
        return "unknown";
      }
    })();
    throw new ProviderError(
      "PROVIDER_REDIRECT_BLOCKED",
      `provider endpoint redirected to ${locationHost}; redirects are not followed for credential safety`,
      { details: { category: "redirect_blocked" satisfies ProviderFailureCategory, status: response.status } },
    );
  }
  return response;
}
