import type { Database } from "../../../db/src/db.js";
import type {
  MaskedWebSearchCredential,
  WebSearchCredential,
  WebSearchProviderId,
  WebSearchSettings,
} from "./contracts.js";
import { isWebSearchProviderId, WEB_SEARCH_PROVIDER_PRESETS } from "./presets.js";
import { decryptUiSecret, encryptUiSecret } from "../ui-auth.js";

interface SettingsRow {
  tenant_id: string;
  provider: string;
  enabled: boolean;
  default_limit: number;
  max_limit: number;
  search_context_tokens: number;
  max_snippet_chars: number;
  safe_search: boolean;
  allowed_domains: string[];
  blocked_domains: string[];
  daily_search_quota: number;
  daily_fetch_quota: number;
  cache_ttl_seconds: number;
  fetch_cache_ttl_seconds: number;
}

interface CredentialRow {
  provider: string;
  encrypted_api_key: string;
  base_url: string | null;
}

export interface SaveWebSearchSettingsInput {
  provider?: string;
  apiKey?: string;
  baseUrl?: string | null;
  enabled?: boolean;
  defaultLimit?: number;
  maxLimit?: number;
  searchContextTokens?: number;
  maxSnippetChars?: number;
  safeSearch?: boolean;
  allowedDomains?: string[];
  blockedDomains?: string[];
  dailySearchQuota?: number;
  dailyFetchQuota?: number;
  cacheTtlSeconds?: number;
  fetchCacheTtlSeconds?: number;
}

export const MANAGED_WEB_SEARCH_PROVIDER = "remote" as const;
export const MANAGED_WEB_SEARCH_NAME = "Nexus Search";

export function normalizeWebSearchEndpoint(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("Managed web search endpoint must be a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Managed web search endpoint must use http or https");
  }
  if (url.username || url.password) {
    throw new Error("Managed web search endpoint must not include credentials");
  }
  if (url.search || url.hash) {
    throw new Error("Managed web search endpoint must not include a query or fragment");
  }
  const pathname = url.pathname.replace(/\/+$/, "");
  url.pathname = pathname || "/";
  return url.toString().replace(/\/+$/, "");
}

export const DEFAULT_WEB_SEARCH_SETTINGS: Omit<WebSearchSettings, "tenantId"> = {
  provider: "tavily",
  enabled: false,
  defaultLimit: 5,
  maxLimit: 10,
  searchContextTokens: 4096,
  maxSnippetChars: 800,
  safeSearch: true,
  allowedDomains: [],
  blockedDomains: [],
  dailySearchQuota: 500,
  dailyFetchQuota: 200,
  cacheTtlSeconds: 900,
  fetchCacheTtlSeconds: 86_400,
};

function integerInRange(name: string, value: number | undefined, min: number, max: number): number {
  if (value === undefined) throw new Error(`${name} is required`);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function stringArray(name: string, value: string[] | undefined): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") throw new Error(`${name} must contain only strings`);
    const trimmed = item.trim().toLowerCase();
    if (!trimmed) continue;
    if (trimmed.length > 253 || /[\s/]/.test(trimmed)) {
      throw new Error(`${name} contains an invalid domain: ${item}`);
    }
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  if (out.length > 100) throw new Error(`${name} supports at most 100 domains`);
  return out;
}

function settingsFromRow(row: SettingsRow | undefined, tenantId: string): WebSearchSettings {
  if (!row) return { tenantId, ...DEFAULT_WEB_SEARCH_SETTINGS };
  return {
    tenantId,
    provider: isWebSearchProviderId(row.provider) ? row.provider : "tavily",
    enabled: row.enabled,
    defaultLimit: row.default_limit,
    maxLimit: row.max_limit,
    searchContextTokens: row.search_context_tokens,
    maxSnippetChars: row.max_snippet_chars,
    safeSearch: row.safe_search,
    allowedDomains: Array.isArray(row.allowed_domains) ? row.allowed_domains : [],
    blockedDomains: Array.isArray(row.blocked_domains) ? row.blocked_domains : [],
    dailySearchQuota: row.daily_search_quota,
    dailyFetchQuota: row.daily_fetch_quota,
    cacheTtlSeconds: row.cache_ttl_seconds,
    fetchCacheTtlSeconds: row.fetch_cache_ttl_seconds,
  };
}

export async function getWebSearchSettings(
  db: Database,
  tenantId: string,
): Promise<WebSearchSettings> {
  const row = await db.one<SettingsRow>(
    `select * from web_search_settings where tenant_id = $1`,
    [tenantId],
  );
  return settingsFromRow(row, tenantId);
}

export async function getWebSearchCredential(
  db: Database,
  tenantId: string,
  provider: WebSearchProviderId,
  secret: string,
): Promise<WebSearchCredential | undefined> {
  const row = await db.one<CredentialRow>(
    `select provider, encrypted_api_key, base_url
     from web_search_credentials where tenant_id = $1 and provider = $2`,
    [tenantId, provider],
  );
  if (!row) return undefined;
  try {
    return {
      provider,
      apiKey: decryptUiSecret(secret, row.encrypted_api_key),
      ...(row.base_url ? { baseUrl: row.base_url } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function listWebSearchCredentials(
  db: Database,
  tenantId: string,
): Promise<MaskedWebSearchCredential[]> {
  const rows = await db.query<CredentialRow>(
    `select provider, encrypted_api_key, base_url
     from web_search_credentials where tenant_id = $1`,
    [tenantId],
  );
  const byProvider = new Map(rows.map((row) => [row.provider, row]));
  const providers = (Object.keys(WEB_SEARCH_PROVIDER_PRESETS) as WebSearchProviderId[]).map(
    (provider): MaskedWebSearchCredential => {
      const row = byProvider.get(provider);
      return {
        provider,
        hasApiKey: Boolean(row),
        ...(row?.base_url ? { baseUrl: row.base_url } : {}),
      };
    },
  );
  const remoteRow = byProvider.get(MANAGED_WEB_SEARCH_PROVIDER);
  if (remoteRow) {
    providers.push({
      provider: MANAGED_WEB_SEARCH_PROVIDER,
      hasApiKey: true,
      ...(remoteRow.base_url ? { baseUrl: remoteRow.base_url } : {}),
      managed: true,
    });
  }
  return providers;
}

export async function saveWebSearchSettings(
  db: Database,
  tenantId: string,
  input: SaveWebSearchSettingsInput,
  secret: string,
  options: { managedSearchEndpoint?: string } = {},
): Promise<WebSearchSettings> {
  const existing = await getWebSearchSettings(db, tenantId);
  const provider = input.provider ?? existing.provider;
  if (!isWebSearchProviderId(provider)) {
    throw new Error(`unsupported web search provider ${provider}`);
  }
  const existingCredential = await db.one<{ encrypted_api_key: string; base_url: string | null }>(
    `select encrypted_api_key, base_url from web_search_credentials
     where tenant_id = $1 and provider = $2`,
    [tenantId, provider],
  );
  const apiKey = input.apiKey?.trim();
  if (!existingCredential && !apiKey) {
    throw new Error(`WEB_SEARCH_CREDENTIAL_MISSING: add an API key for ${provider}`);
  }
  const requestedBaseUrl = input.baseUrl?.trim() || null;
  let storedBaseUrl: string | null = requestedBaseUrl;
  if (provider === MANAGED_WEB_SEARCH_PROVIDER) {
    const managedEndpoint = options.managedSearchEndpoint?.trim();
    if (!managedEndpoint) {
      throw new Error(
        "MANAGED_SEARCH_NOT_CONFIGURED: managed web search is not enabled on this Agent Server. Set KASITEK_SEARCH_URL.",
      );
    }
    const fixedEndpoint = normalizeWebSearchEndpoint(managedEndpoint);
    if (requestedBaseUrl && normalizeWebSearchEndpoint(requestedBaseUrl) !== fixedEndpoint) {
      throw new Error(
        "ENDPOINT_NOT_ALLOWED: managed web search uses the endpoint fixed by Agent Server operator configuration",
      );
    }
    // Never persist a caller-supplied destination for the managed provider.
    storedBaseUrl = null;
  } else if (storedBaseUrl === null) {
    storedBaseUrl = existingCredential?.base_url ?? null;
  }
  if (apiKey) {
    await db.query(
      `insert into web_search_credentials(tenant_id, provider, encrypted_api_key, base_url)
       values ($1, $2, $3, $4)
       on conflict (tenant_id, provider) do update
         set encrypted_api_key = excluded.encrypted_api_key,
             base_url = excluded.base_url,
             updated_at = now()`,
      [
        tenantId,
        provider,
        encryptUiSecret(secret, apiKey),
        storedBaseUrl,
      ],
    );
  } else if (provider !== MANAGED_WEB_SEARCH_PROVIDER && input.baseUrl !== undefined) {
    await db.query(
      `update web_search_credentials set base_url = $3, updated_at = now()
       where tenant_id = $1 and provider = $2`,
      [tenantId, provider, requestedBaseUrl],
    );
  }

  const next = {
    provider,
    enabled: input.enabled ?? existing.enabled,
    defaultLimit: integerInRange("defaultLimit", input.defaultLimit ?? existing.defaultLimit, 1, 20),
    maxLimit: integerInRange("maxLimit", input.maxLimit ?? existing.maxLimit, 1, 20),
    searchContextTokens: integerInRange(
      "searchContextTokens",
      input.searchContextTokens ?? existing.searchContextTokens,
      1024,
      32_768,
    ),
    maxSnippetChars: integerInRange(
      "maxSnippetChars",
      input.maxSnippetChars ?? existing.maxSnippetChars,
      100,
      4_000,
    ),
    safeSearch: input.safeSearch ?? existing.safeSearch,
    allowedDomains: stringArray("allowedDomains", input.allowedDomains ?? existing.allowedDomains),
    blockedDomains: stringArray("blockedDomains", input.blockedDomains ?? existing.blockedDomains),
    dailySearchQuota: integerInRange(
      "dailySearchQuota",
      input.dailySearchQuota ?? existing.dailySearchQuota,
      0,
      100_000,
    ),
    dailyFetchQuota: integerInRange(
      "dailyFetchQuota",
      input.dailyFetchQuota ?? existing.dailyFetchQuota,
      0,
      100_000,
    ),
    cacheTtlSeconds: integerInRange(
      "cacheTtlSeconds",
      input.cacheTtlSeconds ?? existing.cacheTtlSeconds,
      0,
      604_800,
    ),
    fetchCacheTtlSeconds: integerInRange(
      "fetchCacheTtlSeconds",
      input.fetchCacheTtlSeconds ?? existing.fetchCacheTtlSeconds,
      0,
      2_592_000,
    ),
  };
  if (next.defaultLimit > next.maxLimit) {
    throw new Error("defaultLimit cannot exceed maxLimit");
  }

  await db.query(
    `insert into web_search_settings(
       tenant_id, provider, enabled, default_limit, max_limit, search_context_tokens,
       max_snippet_chars, safe_search, allowed_domains, blocked_domains,
       daily_search_quota, daily_fetch_quota, cache_ttl_seconds, fetch_cache_ttl_seconds
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14)
     on conflict (tenant_id) do update set
       provider = excluded.provider,
       enabled = excluded.enabled,
       default_limit = excluded.default_limit,
       max_limit = excluded.max_limit,
       search_context_tokens = excluded.search_context_tokens,
       max_snippet_chars = excluded.max_snippet_chars,
       safe_search = excluded.safe_search,
       allowed_domains = excluded.allowed_domains,
       blocked_domains = excluded.blocked_domains,
       daily_search_quota = excluded.daily_search_quota,
       daily_fetch_quota = excluded.daily_fetch_quota,
       cache_ttl_seconds = excluded.cache_ttl_seconds,
       fetch_cache_ttl_seconds = excluded.fetch_cache_ttl_seconds,
       updated_at = now()`,
    [
      tenantId,
      next.provider,
      next.enabled,
      next.defaultLimit,
      next.maxLimit,
      next.searchContextTokens,
      next.maxSnippetChars,
      next.safeSearch,
      JSON.stringify(next.allowedDomains),
      JSON.stringify(next.blockedDomains),
      next.dailySearchQuota,
      next.dailyFetchQuota,
      next.cacheTtlSeconds,
      next.fetchCacheTtlSeconds,
    ],
  );
  return { tenantId, ...next };
}

export async function deleteWebSearchCredential(
  db: Database,
  tenantId: string,
  provider: string,
): Promise<void> {
  if (!isWebSearchProviderId(provider)) throw new Error(`unsupported web search provider ${provider}`);
  await db.tx(async (client) => {
    const settings = await client.query<{ provider: string }>(
      `select provider from web_search_settings where tenant_id = $1 for update`,
      [tenantId],
    );
    if (settings.rows[0]?.provider === provider) {
      await client.query(
        `update web_search_settings set enabled = false, updated_at = now()
         where tenant_id = $1`,
        [tenantId],
      );
    }
    await client.query(
      `delete from web_search_credentials where tenant_id = $1 and provider = $2`,
      [tenantId, provider],
    );
  });
}

export async function webSearchUsageToday(
  db: Database,
  tenantId: string,
): Promise<{ searches: number; fetches: number; bytesFetched: number }> {
  const row = await db.one<{ searches: number; fetches: number; bytes_fetched: string }>(
    `select searches, fetches, bytes_fetched from web_search_usage
     where tenant_id = $1 and day = current_date`,
    [tenantId],
  );
  return {
    searches: row?.searches ?? 0,
    fetches: row?.fetches ?? 0,
    bytesFetched: Number(row?.bytes_fetched ?? 0),
  };
}
