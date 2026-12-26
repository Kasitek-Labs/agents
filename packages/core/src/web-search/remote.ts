import type {
  WebSearchInput,
  WebSearchProvider,
  WebSearchProviderConfig,
  WebSearchProviderResult,
  WebSearchResult,
} from "./contracts.js";
import {
  WebSearchProviderError,
  arrayValue,
  numberValue,
  objectValue,
  stringValue,
  trimSnippet,
} from "./http.js";

const DEFAULT_TIMEOUT_MS = 10_000;

export interface RemoteSearchProviderOptions {
  fetchImpl?: typeof fetch;
  endpointUrl?: string;
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  safeSearch?: boolean;
  contextTokens?: number;
}

interface GatewayErrorDetail {
  code?: string;
  message?: string;
  text?: string;
}

function validateHttpUrl(raw: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebSearchProviderError(
      `Remote web search ${label} is not a valid URL: ${raw}`,
      "WEB_SEARCH_PROVIDER_ERROR",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new WebSearchProviderError(
      `Remote web search ${label} must use http or https: ${raw}`,
      "WEB_SEARCH_PROVIDER_ERROR",
    );
  }
  return url;
}

function resolveEndpoint(config: {
  endpointUrl?: string;
  baseUrl?: string;
}): URL {
  const endpointUrl = config.endpointUrl?.trim();
  if (endpointUrl) return validateHttpUrl(endpointUrl, "endpoint URL");
  const baseUrl = config.baseUrl?.trim();
  if (!baseUrl) {
    throw new WebSearchProviderError(
      "Remote web search requires a baseUrl or endpointUrl",
      "WEB_SEARCH_PROVIDER_ERROR",
    );
  }
  validateHttpUrl(baseUrl, "base URL");
  const normalized = baseUrl.replace(/\/+$/, "");
  const endpoint = normalized.endsWith("/v1/search")
    ? normalized
    : `${normalized}/v1/search`;
  return validateHttpUrl(endpoint, "endpoint URL");
}

function errorDetail(body: unknown, rawText: string): GatewayErrorDetail {
  const data = objectValue(body);
  const nested = objectValue(data.error);
  const code =
    stringValue(nested.code) ||
    stringValue(data.code) ||
    stringValue(data.error) ||
    undefined;
  const message =
    stringValue(nested.message) ||
    stringValue(data.message) ||
    stringValue(nested.error) ||
    stringValue(data.detail) ||
    undefined;
  const fallback = rawText.trim().slice(0, 500) || undefined;
  return {
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
    ...(fallback ? { text: fallback } : {}),
  };
}

function gatewayErrorMessage(prefix: string, status: number, detail: GatewayErrorDetail): string {
  const explanation =
    detail.code && detail.message
      ? `${detail.code}: ${detail.message}`
      : detail.message || detail.code || detail.text;
  return explanation
    ? `${prefix} (HTTP ${status}): ${explanation}`
    : `${prefix} (HTTP ${status})`;
}

function statusError(status: number, detail: GatewayErrorDetail): WebSearchProviderError {
  if (status === 401 || status === 403) {
    return new WebSearchProviderError(
      gatewayErrorMessage("Remote web search gateway rejected the API key", status, detail),
      "WEB_SEARCH_AUTH_FAILED",
      status,
      false,
    );
  }
  if (status === 402) {
    return new WebSearchProviderError(
      gatewayErrorMessage("Remote web search gateway rejected the request", status, detail),
      "WEB_SEARCH_PROVIDER_ERROR",
      status,
      false,
    );
  }
  if (status === 429) {
    return new WebSearchProviderError(
      gatewayErrorMessage("Remote web search gateway quota limit exceeded", status, detail),
      "WEB_SEARCH_RATE_LIMITED",
      status,
      false,
    );
  }
  if (status >= 500) {
    return new WebSearchProviderError(
      gatewayErrorMessage("Remote web search gateway failed", status, detail),
      "WEB_SEARCH_PROVIDER_ERROR",
      status,
      true,
    );
  }
  return new WebSearchProviderError(
    gatewayErrorMessage("Remote web search gateway returned an error", status, detail),
    "WEB_SEARCH_PROVIDER_ERROR",
    status,
    false,
  );
}

function resultsFrom(body: unknown, maxSnippetChars: number): WebSearchResult[] {
  const data = objectValue(body);
  return arrayValue(data.results)
    .map((entry): WebSearchResult | undefined => {
      const row = objectValue(entry);
      const url = stringValue(row.url);
      if (!url) return undefined;
      const snippet = stringValue(row.snippet) || stringValue(row.content);
      const publishedAt =
        stringValue(row.publishedAt) || stringValue(row.published_at);
      const score = numberValue(row.score);
      return {
        title: stringValue(row.title) || url,
        url,
        snippet: trimSnippet(snippet, maxSnippetChars),
        ...(publishedAt ? { publishedAt } : {}),
        ...(score !== undefined ? { score } : {}),
        provider: "remote",
      };
    })
    .filter((entry): entry is WebSearchResult => entry !== undefined);
}

function requestIdFrom(body: unknown): string | undefined {
  const data = objectValue(body);
  return stringValue(data.requestId) || stringValue(data.request_id) || undefined;
}

export class RemoteSearchProvider implements WebSearchProvider {
  readonly id = "remote" as const;
  readonly displayName = "Remote Web Search";
  readonly defaultBaseUrl = "";
  readonly capabilities = {
    safeSearch: true,
    freshness: false,
    domainFilters: true,
    richSnippets: true,
    tokenBudgetedContext: false,
  };

  private readonly fetchImpl: typeof fetch;
  private readonly defaults: RemoteSearchProviderOptions;

  constructor(
    fetchOrOptions: typeof fetch | RemoteSearchProviderOptions = fetch,
    defaults: RemoteSearchProviderOptions = {},
  ) {
    if (typeof fetchOrOptions === "function") {
      this.fetchImpl = fetchOrOptions;
      this.defaults = defaults;
    } else {
      this.fetchImpl = fetchOrOptions.fetchImpl ?? fetch;
      this.defaults = fetchOrOptions;
    }
  }

  async search(
    input: WebSearchInput,
    config: WebSearchProviderConfig = { apiKey: "" },
  ): Promise<WebSearchProviderResult> {
    const endpoint = resolveEndpoint(
      config.endpointUrl !== undefined || config.baseUrl !== undefined
        ? {
            ...(config.endpointUrl !== undefined ? { endpointUrl: config.endpointUrl } : {}),
            ...(config.baseUrl !== undefined ? { baseUrl: config.baseUrl } : {}),
          }
        : {
            ...(this.defaults.endpointUrl !== undefined
              ? { endpointUrl: this.defaults.endpointUrl }
              : {}),
            ...(this.defaults.baseUrl !== undefined
              ? { baseUrl: this.defaults.baseUrl }
              : {}),
          },
    );
    const apiKey = (config.apiKey || this.defaults.apiKey || "").trim();
    if (!apiKey) {
      throw new WebSearchProviderError(
        "Remote web search requires an API key",
        "WEB_SEARCH_AUTH_FAILED",
      );
    }
    const timeoutMs =
      config.timeoutMs ?? this.defaults.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const safeSearch =
      input.safeSearch ?? config.safeSearch ?? this.defaults.safeSearch;

    let response: Response;
    try {
      response = await this.fetchImpl(endpoint.toString(), {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          query: input.query,
          maxResults: input.limit,
          ...(input.includeDomains?.length
            ? { allowedDomains: [...input.includeDomains] }
            : {}),
          ...(input.excludeDomains?.length
            ? { blockedDomains: [...input.excludeDomains] }
            : {}),
          ...(typeof safeSearch === "boolean" ? { safeSearch } : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        error instanceof Error &&
        (error.name === "TimeoutError" ||
          error.name === "AbortError" ||
          /abort|timeout/i.test(message))
      ) {
        throw new WebSearchProviderError(
          `Remote web search gateway request timed out after ${timeoutMs}ms`,
          "WEB_SEARCH_TIMEOUT",
        );
      }
      throw new WebSearchProviderError(
        `Remote web search gateway request failed: ${message}`,
        "WEB_SEARCH_PROVIDER_ERROR",
        undefined,
        true,
      );
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      throw new WebSearchProviderError(
        `Remote web search gateway redirects are not allowed (HTTP ${response.status}${
          location ? ` to ${location}` : ""
        })`,
        "WEB_SEARCH_PROVIDER_ERROR",
        response.status,
        false,
      );
    }

    const text = await response.text();
    if (!response.ok) {
      let body: unknown;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = undefined;
      }
      throw statusError(response.status, errorDetail(body, text));
    }

    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        throw new WebSearchProviderError(
          "Remote web search gateway returned invalid JSON",
          "WEB_SEARCH_PROVIDER_ERROR",
          response.status,
          false,
        );
      }
    }
    const requestId = requestIdFrom(body);
    return {
      results: resultsFrom(body, input.maxSnippetChars),
      ...(requestId ? { requestId } : {}),
      raw: body,
    };
  }

  async test(config: WebSearchProviderConfig): Promise<{ resultCount: number; latencyMs: number }> {
    const started = Date.now();
    const response = await this.search(
      {
        query: "Kasitek",
        limit: 1,
        safeSearch:
          config.safeSearch ?? this.defaults.safeSearch ?? true,
        contextTokens:
          config.contextTokens ?? this.defaults.contextTokens ?? 4096,
        maxSnippetChars: 800,
      },
      config,
    );
    return { resultCount: response.results.length, latencyMs: Date.now() - started };
  }
}
