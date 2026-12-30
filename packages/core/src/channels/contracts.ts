import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { redactSecrets } from "../security.js";
import {
  MESSAGING_CHANNEL_KINDS,
  parseMessagingRoutingConfig,
  type MessagingChannelKind,
  type MessagingRoutingConfig,
} from "./adapters/contracts.js";
import {
  defaultWebsiteAppearance,
  websiteAppearancePatchSchema,
  websiteAppearanceSchema,
  type WebsiteAppearance,
  type WebsiteAppearancePatch,
} from "./website/appearance.js";

export {
  defaultWebsiteAppearance,
  websiteAppearancePatchSchema,
  websiteAppearanceSchema,
  type WebsiteAppearance,
  type WebsiteAppearancePatch,
};

export const CHANNEL_KINDS = ["website", "whatsapp", "facebook", "instagram", "telegram"] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

/** Kinds whose inbound/outbound path is actually implemented and exposed. */
export const IMPLEMENTED_CHANNEL_KINDS = [
  "website",
  "whatsapp",
  "facebook",
  "instagram",
  "telegram",
] as const satisfies readonly ChannelKind[];
export type ImplementedChannelKind = (typeof IMPLEMENTED_CHANNEL_KINDS)[number];

export const CHANNEL_STATUSES = ["active", "paused"] as const;
export type ChannelStatus = (typeof CHANNEL_STATUSES)[number];

export const CHANNEL_CONVERSATION_STATUSES = ["active", "paused_handoff"] as const;
export type ChannelConversationStatus = (typeof CHANNEL_CONVERSATION_STATUSES)[number];

export const CHANNEL_READINESS_REASONS = [
  "AGENT_NOT_DEPLOYED",
  "CHANNEL_PAUSED",
  "MISSING_CREDENTIALS",
  "MISSING_ORIGINS",
  "PUBLIC_URL_UNSET",
] as const;
export type ChannelReadinessReason = (typeof CHANNEL_READINESS_REASONS)[number];

export const MAX_ALLOWED_ORIGINS = 20;
export const MAX_CHANNEL_CREDENTIALS = 32;
export const MAX_CHANNEL_CREDENTIAL_LENGTH = 8192;

export interface ChannelFieldError {
  fieldPath: string;
  message: string;
}

export interface ChannelErrorOptions {
  fieldPath?: string;
  fieldErrors?: ChannelFieldError[];
  details?: Record<string, unknown>;
  retryable?: boolean;
}

/**
 * Structured core error for channel management. `statusCode`, `code`,
 * `fieldPath`, `details` and `retryable` match ApiHttpError so the API layer
 * can translate it directly with `new ApiHttpError(...)`.
 */
export class ChannelError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly fieldPath?: string;
  readonly fieldErrors: ChannelFieldError[];
  readonly details: Record<string, unknown>;
  readonly retryable: boolean;

  constructor(statusCode: number, code: string, message: string, options: ChannelErrorOptions = {}) {
    const fieldErrors = (options.fieldErrors ?? []).map((entry) => ({
      fieldPath: entry.fieldPath,
      message: redactSecrets(entry.message),
    }));
    super(redactSecrets(message));
    this.name = "ChannelError";
    this.statusCode = statusCode;
    this.code = code;
    const fieldPath = options.fieldPath ?? fieldErrors[0]?.fieldPath;
    if (fieldPath !== undefined) this.fieldPath = fieldPath;
    this.fieldErrors = fieldErrors;
    this.details = {
      ...(options.details ?? {}),
      ...(fieldErrors.length > 0 ? { fieldErrors } : {}),
    };
    this.retryable = options.retryable ?? false;
  }
}

export interface ChannelUsageLimits {
  requestsPerMinutePerIp: number;
  requestsPerMinutePerKey: number;
  maxVisitorMessagesPerConversation: number;
  maxMessageChars: number;
  maxConcurrentRuns: number;
  monthlySpendCapUsd: number | null;
}

export interface ChannelUsageLimitBound {
  min: number;
  max: number;
  default: number | null;
  nullable?: boolean;
}

export const CHANNEL_LIMIT_BOUNDS: Record<keyof ChannelUsageLimits, ChannelUsageLimitBound> = {
  requestsPerMinutePerIp: { min: 1, max: 600, default: 60 },
  requestsPerMinutePerKey: { min: 1, max: 3600, default: 120 },
  maxVisitorMessagesPerConversation: { min: 1, max: 1000, default: 100 },
  maxMessageChars: { min: 1, max: 32768, default: 4000 },
  maxConcurrentRuns: { min: 1, max: 20, default: 2 },
  monthlySpendCapUsd: { min: 0, max: 100000, default: null, nullable: true },
};

const limitBase = {
  requestsPerMinutePerIp: z.number().int().min(1).max(600),
  requestsPerMinutePerKey: z.number().int().min(1).max(3600),
  maxVisitorMessagesPerConversation: z.number().int().min(1).max(1000),
  maxMessageChars: z.number().int().min(1).max(32768),
  maxConcurrentRuns: z.number().int().min(1).max(20),
  monthlySpendCapUsd: z.number().min(0).max(100000).nullable(),
};

export const channelUsageLimitsSchema = z.strictObject({
  requestsPerMinutePerIp: limitBase.requestsPerMinutePerIp.default(60),
  requestsPerMinutePerKey: limitBase.requestsPerMinutePerKey.default(120),
  maxVisitorMessagesPerConversation: limitBase.maxVisitorMessagesPerConversation.default(100),
  maxMessageChars: limitBase.maxMessageChars.default(4000),
  maxConcurrentRuns: limitBase.maxConcurrentRuns.default(2),
  monthlySpendCapUsd: limitBase.monthlySpendCapUsd.default(null),
});

export const channelUsageLimitsPatchSchema = z.strictObject({
  requestsPerMinutePerIp: limitBase.requestsPerMinutePerIp.optional(),
  requestsPerMinutePerKey: limitBase.requestsPerMinutePerKey.optional(),
  maxVisitorMessagesPerConversation: limitBase.maxVisitorMessagesPerConversation.optional(),
  maxMessageChars: limitBase.maxMessageChars.optional(),
  maxConcurrentRuns: limitBase.maxConcurrentRuns.optional(),
  monthlySpendCapUsd: limitBase.monthlySpendCapUsd.optional(),
});

export const defaultChannelUsageLimits: ChannelUsageLimits = channelUsageLimitsSchema.parse({});

export interface ChannelConfigView {
  appearance?: WebsiteAppearance;
  allowedOrigins: string[];
  limits: ChannelUsageLimits;
  /** Validated provider account routing for messaging channels. */
  routing?: MessagingRoutingConfig;
}

export type MessagingCredentialKey = "appSecret" | "accessToken" | "botToken";
export type MessagingVerifyTokenInputKey = "verifyToken" | "webhookSecret";

export interface MessagingCredentialField {
  key: MessagingCredentialKey | "verifyToken";
  label: string;
  required: boolean;
  secret: boolean;
  /** True when accepted input names include a provider-specific alias. */
  aliases?: string[];
}

export const MESSAGING_REQUIRED_CREDENTIALS: Record<
  MessagingChannelKind,
  readonly MessagingCredentialKey[]
> = {
  whatsapp: ["appSecret", "accessToken"],
  facebook: ["appSecret", "accessToken"],
  instagram: ["appSecret", "accessToken"],
  telegram: ["botToken"],
};

export const MESSAGING_CREDENTIAL_FIELDS: Record<
  MessagingChannelKind,
  readonly MessagingCredentialField[]
> = {
  whatsapp: [
    { key: "appSecret", label: "App secret", required: true, secret: true },
    { key: "accessToken", label: "Access token", required: true, secret: true },
    {
      key: "verifyToken",
      label: "Webhook verify token",
      required: false,
      secret: true,
      aliases: [],
    },
  ],
  facebook: [
    { key: "appSecret", label: "App secret", required: true, secret: true },
    { key: "accessToken", label: "Page access token", required: true, secret: true },
    {
      key: "verifyToken",
      label: "Webhook verify token",
      required: false,
      secret: true,
      aliases: [],
    },
  ],
  instagram: [
    { key: "appSecret", label: "App secret", required: true, secret: true },
    { key: "accessToken", label: "Access token", required: true, secret: true },
    {
      key: "verifyToken",
      label: "Webhook verify token",
      required: false,
      secret: true,
      aliases: [],
    },
  ],
  telegram: [
    { key: "botToken", label: "Bot token", required: true, secret: true },
    {
      key: "verifyToken",
      label: "Webhook secret token",
      required: false,
      secret: true,
      aliases: ["webhookSecret"],
    },
  ],
};

const MESSAGING_SECRET_KEYS: ReadonlySet<string> = new Set([
  "appSecret",
  "accessToken",
  "botToken",
]);
const VERIFY_TOKEN_PATTERN = /^[A-Za-z0-9_.-]{1,256}$/;
const BOT_TOKEN_PATTERN = /^(\d{1,32}):[A-Za-z0-9_-]{1,256}$/;

export function isMessagingChannelKind(value: unknown): value is MessagingChannelKind {
  return (
    typeof value === "string" &&
    (MESSAGING_CHANNEL_KINDS as readonly string[]).includes(value)
  );
}

/** Generate a high-entropy webhook verify token; only its hash is persisted. */
export function generateChannelVerifyToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashChannelVerifyToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Constant-time comparison of a presented verify token against a stored hash. */
export function verifyChannelVerifyTokenHash(
  presented: string,
  expectedHash: string | null | undefined,
): boolean {
  if (!presented || !expectedHash || !/^[a-f0-9]{64}$/.test(expectedHash)) return false;
  const actual = Buffer.from(hashChannelVerifyToken(presented), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function validateMessagingCredentialValue(
  kind: MessagingChannelKind,
  key: string,
  value: string,
): string | undefined {
  if (key === "botToken") {
    if (!BOT_TOKEN_PATTERN.test(value)) {
      return "Telegram bot token must use the <bot id>:<token> format.";
    }
    return undefined;
  }
  if (key === "appSecret" || key === "accessToken") {
    if (!value.trim()) {
      return `${key} must be a non-empty string.`;
    }
    if (hasControlCharacter(value)) {
      return `${key} must not contain control characters.`;
    }
    return undefined;
  }
  if (key === "verifyToken" || key === "webhookSecret") {
    if (!VERIFY_TOKEN_PATTERN.test(value)) {
      return "Webhook verify token must be 1-256 characters using letters, numbers, dot, underscore or hyphen.";
    }
    return undefined;
  }
  return `Unknown credential field "${key}".`;
}

export function maskChannelCredentialHint(value: string): string {
  const suffix = value.length > 4 ? value.slice(-4) : "";
  return `••••${suffix}`;
}

export interface ChannelReadiness {
  ready: boolean;
  reason: ChannelReadinessReason | null;
  credentialsConfigured: boolean;
  lastEventAt: string | null;
}

export interface ChannelMetaOAuthStatus {
  configured: boolean;
  source: "workspace" | "deployment" | "none";
  appId: string | null;
  embeddedSignupConfigId: string | null;
  embeddedSignupReady: boolean;
  oauthReady: boolean;
  oauthCallbackUrl: string | null;
  webhookUrl: string | null;
}

export interface MetaChannelOAuthAsset {
  assetId: string;
  pageId: string;
  name: string;
  subtitle?: string | null;
  alreadyConnected: boolean;
}

export interface MetaChannelOAuthSessionView {
  state: string;
  kind: "facebook" | "instagram";
  agentId: string;
  status: "pending" | "ready" | "completed" | "failed";
  assets: MetaChannelOAuthAsset[];
  errorMessage: string | null;
  expiresAt: string;
}

export interface ChannelView {
  id: string;
  tenantId: string;
  projectId: string | null;
  environmentId: string | null;
  agentId: string;
  agentName?: string;
  kind: ChannelKind;
  name: string;
  status: ChannelStatus;
  publicKey: string;
  revision: number;
  config: ChannelConfigView;
  oauthAppSource?: "deployment" | "workspace" | null;
  credentialsConfigured: boolean;
  webhookSecretConfigured: boolean;
  /** Masked hints for stored credential fields; raw values are never returned. */
  credentialHints: Record<string, string>;
  lastEventAt: string | null;
  readiness: ChannelReadiness;
  scriptUrl?: string;
  embedSnippet?: string;
  webhookUrl?: string;
  /** Present only in the create/rotation response for a newly generated token. */
  webhookVerifyToken?: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ChannelWebhookSecretRotationView {
  channel: ChannelView;
  webhookVerifyToken: string;
}

export interface ChannelCatalogueEntry {
  kind: ImplementedChannelKind;
  name: string;
  label: string;
  description: string;
  implemented: true;
  setup: string;
  assetLabel: string;
  requiresCredentials: boolean;
  requiresOrigins: boolean;
  supportsAppearance: boolean;
  capabilities: {
    inboundText: boolean;
    inboundAttachments: string[];
    outboundText: boolean;
    outboundAttachments: string[];
    receipts: string[];
    templates: boolean;
    callbacks: boolean;
  };
  restrictions: string[];
  configurableLimits: Record<keyof ChannelUsageLimits, ChannelUsageLimitBound>;
  credentialFields: MessagingCredentialField[];
  requiresRouting: boolean;
}

export interface ChannelCatalogue {
  kinds: ChannelCatalogueEntry[];
  defaultWebsiteAppearance: WebsiteAppearance;
  defaultAppearance: WebsiteAppearance;
  defaultLimits: ChannelUsageLimits;
  limits: {
    defaults: ChannelUsageLimits;
    bounds: Record<keyof ChannelUsageLimits, ChannelUsageLimitBound>;
  };
  allowedOrigins: {
    max: number;
    exactOnly: true;
    schemes: string[];
  };
  oauthApps?: {
    meta: ChannelMetaOAuthStatus;
  };
}

export const WEBSITE_CHANNEL_CAPABILITIES: ChannelCatalogueEntry["capabilities"] = {
  inboundText: true,
  inboundAttachments: [],
  outboundText: true,
  outboundAttachments: [],
  receipts: ["accepted"],
  templates: false,
  callbacks: false,
};

export const WHATSAPP_CHANNEL_CAPABILITIES: ChannelCatalogueEntry["capabilities"] = {
  inboundText: true,
  inboundAttachments: ["image", "audio", "video", "document"],
  outboundText: true,
  outboundAttachments: ["image", "audio", "video", "document"],
  receipts: ["accepted", "sent", "delivered", "read", "failed"],
  templates: true,
  callbacks: false,
};

export const FACEBOOK_CHANNEL_CAPABILITIES: ChannelCatalogueEntry["capabilities"] = {
  inboundText: true,
  inboundAttachments: ["image", "audio", "video", "document"],
  outboundText: true,
  outboundAttachments: ["image", "audio", "video", "document"],
  receipts: ["accepted", "delivered", "read", "failed"],
  templates: false,
  callbacks: false,
};

export const INSTAGRAM_CHANNEL_CAPABILITIES: ChannelCatalogueEntry["capabilities"] = {
  inboundText: true,
  inboundAttachments: ["image", "audio", "video", "document"],
  outboundText: true,
  outboundAttachments: ["image", "audio", "video"],
  receipts: ["accepted", "read", "failed"],
  templates: false,
  callbacks: false,
};

export const TELEGRAM_CHANNEL_CAPABILITIES: ChannelCatalogueEntry["capabilities"] = {
  inboundText: true,
  inboundAttachments: ["image", "audio", "video", "document"],
  outboundText: true,
  outboundAttachments: ["image", "audio", "video", "document"],
  receipts: ["accepted"],
  templates: false,
  callbacks: true,
};

function cloneCapabilities(
  capabilities: ChannelCatalogueEntry["capabilities"],
): ChannelCatalogueEntry["capabilities"] {
  return {
    ...capabilities,
    inboundAttachments: [...capabilities.inboundAttachments],
    outboundAttachments: [...capabilities.outboundAttachments],
    receipts: [...capabilities.receipts],
  };
}

function cloneCredentialFields(kind: MessagingChannelKind): MessagingCredentialField[] {
  return MESSAGING_CREDENTIAL_FIELDS[kind].map((field) => ({
    ...field,
    ...(field.aliases ? { aliases: [...field.aliases] } : {}),
  }));
}

export function channelCatalogue(): ChannelCatalogue {
  const appearance = websiteAppearanceSchema.parse({});
  const limits = channelUsageLimitsSchema.parse({});
  const bounds: Record<keyof ChannelUsageLimits, ChannelUsageLimitBound> = {
    ...CHANNEL_LIMIT_BOUNDS,
    requestsPerMinutePerIp: { ...CHANNEL_LIMIT_BOUNDS.requestsPerMinutePerIp },
    requestsPerMinutePerKey: { ...CHANNEL_LIMIT_BOUNDS.requestsPerMinutePerKey },
    maxVisitorMessagesPerConversation: {
      ...CHANNEL_LIMIT_BOUNDS.maxVisitorMessagesPerConversation,
    },
    maxMessageChars: { ...CHANNEL_LIMIT_BOUNDS.maxMessageChars },
    maxConcurrentRuns: { ...CHANNEL_LIMIT_BOUNDS.maxConcurrentRuns },
    monthlySpendCapUsd: { ...CHANNEL_LIMIT_BOUNDS.monthlySpendCapUsd },
  };
  return {
    kinds: [
      {
        kind: "website",
        name: "Website",
        label: "Website Widget",
        description:
          "Embed an accessible chat widget on an allowed customer website and connect it to this agent's Live deployment.",
        implemented: true,
        setup: "website",
        assetLabel: "Website",
        requiresCredentials: false,
        requiresOrigins: true,
        supportsAppearance: true,
        capabilities: {
          ...WEBSITE_CHANNEL_CAPABILITIES,
          inboundAttachments: [...WEBSITE_CHANNEL_CAPABILITIES.inboundAttachments],
          outboundAttachments: [...WEBSITE_CHANNEL_CAPABILITIES.outboundAttachments],
          receipts: [...WEBSITE_CHANNEL_CAPABILITIES.receipts],
        },
        restrictions: [
          "Allowed origin and visitor session required",
          "Speech and vision require separate authorized backends",
        ],
        configurableLimits: bounds,
        credentialFields: [],
        requiresRouting: false,
      },
      {
        kind: "whatsapp",
        name: "WhatsApp",
        label: "WhatsApp Cloud API",
        description:
          "Connect a WhatsApp Business phone number through the WhatsApp Cloud API with your own Meta app credentials.",
        implemented: true,
        setup: "cloud_api",
        assetLabel: "Phone number",
        requiresCredentials: true,
        requiresOrigins: false,
        supportsAppearance: false,
        capabilities: cloneCapabilities(WHATSAPP_CHANNEL_CAPABILITIES),
        restrictions: [
          "Customer service window and approved template eligibility apply",
          "Connection grants no business action authority",
        ],
        configurableLimits: bounds,
        credentialFields: cloneCredentialFields("whatsapp"),
        requiresRouting: true,
      },
      {
        kind: "facebook",
        name: "Facebook Messenger",
        label: "Facebook Messenger",
        description:
          "Connect a Facebook Page for Messenger conversations using your own Meta app and Page access token.",
        implemented: true,
        setup: "meta",
        assetLabel: "Page",
        requiresCredentials: true,
        requiresOrigins: false,
        supportsAppearance: false,
        capabilities: cloneCapabilities(FACEBOOK_CHANNEL_CAPABILITIES),
        restrictions: [
          "Explicit Page selection and messaging permission required",
          "Messaging window and human response permissions apply",
        ],
        configurableLimits: bounds,
        credentialFields: cloneCredentialFields("facebook"),
        requiresRouting: true,
      },
      {
        kind: "instagram",
        name: "Instagram DM",
        label: "Instagram DM",
        description:
          "Connect an Instagram professional account for direct messages through the Page-linked or direct Instagram login API.",
        implemented: true,
        setup: "meta",
        assetLabel: "Professional account",
        requiresCredentials: true,
        requiresOrigins: false,
        supportsAppearance: false,
        capabilities: cloneCapabilities(INSTAGRAM_CHANNEL_CAPABILITIES),
        restrictions: [
          "Direct Instagram and Page-linked credentials are not interchangeable",
          "Messaging window and human response permissions apply",
          "No automatic cross-channel customer identity merge",
        ],
        configurableLimits: bounds,
        credentialFields: cloneCredentialFields("instagram"),
        requiresRouting: true,
      },
      {
        kind: "telegram",
        name: "Telegram",
        label: "Telegram Bot",
        description:
          "Connect a Telegram bot using its bot token and a generated webhook secret token.",
        implemented: true,
        setup: "bot_token",
        assetLabel: "Bot",
        requiresCredentials: true,
        requiresOrigins: false,
        supportsAppearance: false,
        capabilities: cloneCapabilities(TELEGRAM_CHANNEL_CAPABILITIES),
        restrictions: [
          "Existing bot webhook requires explicit ownership confirmation",
          "Provider acceptance does not prove delivered or read",
          "Unknown callback actions are rejected",
        ],
        configurableLimits: bounds,
        credentialFields: cloneCredentialFields("telegram"),
        requiresRouting: true,
      },
    ],
    defaultWebsiteAppearance: appearance,
    defaultAppearance: websiteAppearanceSchema.parse({}),
    defaultLimits: limits,
    limits: {
      defaults: channelUsageLimitsSchema.parse({}),
      bounds,
    },
    allowedOrigins: {
      max: MAX_ALLOWED_ORIGINS,
      exactOnly: true,
      schemes: ["https", "http (localhost only)"],
    },
  };
}

export function channelRequiresCredentials(kind: ChannelKind): boolean {
  return kind !== "website";
}

export function channelRequiresOrigins(kind: ChannelKind): boolean {
  return kind === "website";
}

export function channelSupportsAppearance(kind: ChannelKind): boolean {
  return kind === "website";
}

export function channelRequiresRouting(kind: ChannelKind): boolean {
  return isMessagingChannelKind(kind);
}

export function isChannelKind(value: unknown): value is ChannelKind {
  return typeof value === "string" && (CHANNEL_KINDS as readonly string[]).includes(value);
}

export function isImplementedChannelKind(value: unknown): value is ImplementedChannelKind {
  return (
    typeof value === "string" &&
    (IMPLEMENTED_CHANNEL_KINDS as readonly string[]).includes(value)
  );
}

export function isChannelStatus(value: unknown): value is ChannelStatus {
  return typeof value === "string" && (CHANNEL_STATUSES as readonly string[]).includes(value);
}

function formatPath(prefix: string, path: readonly (string | number | symbol)[]): string {
  let output = prefix;
  for (const segment of path) {
    if (typeof segment === "number") {
      output = `${output}[${segment}]`;
    } else {
      const key = String(segment);
      output = output ? `${output}.${key}` : key;
    }
  }
  return output || "body";
}

export function zodFieldErrors(
  error: z.ZodError,
  prefix = "",
): ChannelFieldError[] {
  const errors: ChannelFieldError[] = [];
  for (const issue of error.issues) {
    const candidate = issue as { code?: string; keys?: unknown };
    if (candidate.code === "unrecognized_keys" && Array.isArray(candidate.keys)) {
      for (const key of candidate.keys) {
        errors.push({
          fieldPath: formatPath(prefix, [String(key)]),
          message: `Unknown field "${String(key)}".`,
        });
      }
      continue;
    }
    errors.push({
      fieldPath: formatPath(prefix, issue.path),
      message: issue.message,
    });
  }
  return errors;
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  return false;
}

export function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Validate and normalize an exact HTTP(S) origin for the widget allowlist. */
export function normalizeAllowedOrigin(raw: unknown, fieldPath = "allowedOrigins"): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new ChannelError(400, "INVALID_CHANNEL_ORIGINS", "Allowed origin must be a non-empty URL.", {
      fieldPath,
    });
  }
  const trimmed = raw.trim();
  if (trimmed === "*" || trimmed.includes("*") || hasControlCharacter(trimmed)) {
    throw new ChannelError(
      400,
      "INVALID_CHANNEL_ORIGINS",
      "Allowed origin must be an exact HTTP(S) origin without wildcards.",
      { fieldPath },
    );
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ChannelError(400, "INVALID_CHANNEL_ORIGINS", "Allowed origin must be a valid URL.", {
      fieldPath,
    });
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ChannelError(400, "INVALID_CHANNEL_ORIGINS", "Allowed origin must use http or https.", {
      fieldPath,
    });
  }
  if (url.username || url.password) {
    throw new ChannelError(
      400,
      "INVALID_CHANNEL_ORIGINS",
      "Allowed origin must not include credentials.",
      { fieldPath },
    );
  }
  if (url.search || url.hash) {
    throw new ChannelError(
      400,
      "INVALID_CHANNEL_ORIGINS",
      "Allowed origin must not include a query string or fragment.",
      { fieldPath },
    );
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new ChannelError(
      400,
      "INVALID_CHANNEL_ORIGINS",
      "Allowed origin must be an origin without a path.",
      { fieldPath },
    );
  }
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
    throw new ChannelError(
      400,
      "INVALID_CHANNEL_ORIGINS",
      "Allowed origins must use https (http is allowed only for localhost).",
      { fieldPath },
    );
  }
  return url.origin;
}

export function validateAllowedOriginsInput(
  raw: unknown,
  fieldPrefix = "allowedOrigins",
): { origins: string[]; errors: ChannelFieldError[] } {
  const errors: ChannelFieldError[] = [];
  if (!Array.isArray(raw)) {
    return {
      origins: [],
      errors: [{ fieldPath: fieldPrefix, message: "allowedOrigins must be an array of origins." }],
    };
  }
  if (raw.length > MAX_ALLOWED_ORIGINS) {
    errors.push({
      fieldPath: fieldPrefix,
      message: `allowedOrigins supports at most ${MAX_ALLOWED_ORIGINS} entries.`,
    });
  }
  const origins: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const fieldPath = `${fieldPrefix}[${index}]`;
    try {
      const normalized = normalizeAllowedOrigin(raw[index], fieldPath);
      if (!seen.has(normalized)) {
        seen.add(normalized);
        origins.push(normalized);
      }
    } catch (error) {
      if (error instanceof ChannelError) {
        errors.push({
          fieldPath: error.fieldPath ?? fieldPath,
          message: error.message,
        });
      } else {
        errors.push({ fieldPath, message: "Allowed origin is invalid." });
      }
    }
  }
  return { origins: errors.length === 0 ? origins : [], errors };
}

/**
 * Validate the server's externally reachable public base URL. Returns undefined
 * when unset or invalid so callers can report PUBLIC_URL_UNSET instead of
 * emitting an unsafe embed snippet.
 */
export function normalizeChannelPublicBaseUrl(
  raw: string | null | undefined,
): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (hasControlCharacter(trimmed)) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) return undefined;
  if (url.username || url.password || url.search || url.hash) return undefined;
  const pathname = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  return `${url.origin}${pathname}`;
}

export interface ChannelCreateInput {
  kind?: unknown;
  name?: unknown;
  status?: unknown;
  config?: unknown;
  appearance?: unknown;
  allowedOrigins?: unknown;
  limits?: unknown;
  routing?: unknown;
  credentials?: unknown;
}

export interface ChannelUpdateInput {
  name?: unknown;
  status?: unknown;
  config?: unknown;
  appearance?: unknown;
  allowedOrigins?: unknown;
  limits?: unknown;
  routing?: unknown;
  credentials?: unknown;
  rotateWebhookSecret?: unknown;
  expectedRevision?: unknown;
  revision?: unknown;
}

export type ChannelCredentialsPatch = Record<string, string | null>;
