import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { BraveSearchProvider } from "../packages/core/src/web-search/brave.js";
import { ExaSearchProvider } from "../packages/core/src/web-search/exa.js";
import { createWebSearchProvider } from "../packages/core/src/web-search/providers.js";
import { RemoteSearchProvider } from "../packages/core/src/web-search/remote.js";
import { TavilySearchProvider } from "../packages/core/src/web-search/tavily.js";
import { WebSearchService, WebSearchError } from "../packages/core/src/web-search/service.js";
import { getWebSearchSettings } from "../packages/core/src/web-search/settings.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for web search tests");

let db: Database;

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-web",
    principalId: "principal-web",
    apiKey: "web-key",
  });
});

afterAll(async () => {
  if (db) await db.pool.end();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("web search provider adapters", () => {
  it("maps Tavily results and request options", async () => {
    let seen: Record<string, unknown> = {};
    const adapter = new TavilySearchProvider(async (_url, init) => {
      seen = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        request_id: "req-1",
        results: [
          {
            title: "PostgreSQL 18",
            url: "https://postgresql.org/18",
            content: "PostgreSQL 18 is available.",
            published_date: "2026-09-25",
            score: 0.94,
          },
        ],
      });
    });
    const result = await adapter.search(
      {
        query: "postgres 18",
        limit: 3,
        freshness: "month",
        includeDomains: ["postgresql.org"],
        safeSearch: true,
        contextTokens: 4096,
        maxSnippetChars: 800,
      },
      { apiKey: "tvly-test", safeSearch: true, contextTokens: 4096 },
    );
    expect(seen).toMatchObject({
      query: "postgres 18",
      search_depth: "basic",
      include_answer: false,
      include_raw_content: false,
      include_published_date: true,
      max_results: 3,
      safe_search: true,
      time_range: "month",
      include_domains: ["postgresql.org"],
    });
    expect(result.results).toEqual([
      {
        title: "PostgreSQL 18",
        url: "https://postgresql.org/18",
        snippet: "PostgreSQL 18 is available.",
        publishedAt: "2026-09-25",
        score: 0.94,
        provider: "tavily",
      },
    ]);
    expect(result.requestId).toBe("req-1");
  });

  it("maps Brave LLM Context results and falls back to Web Search", async () => {
    let lastBody: Record<string, unknown> = {};
    const adapter = new BraveSearchProvider(async (_url, init) => {
      lastBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return jsonResponse({
        grounding: {
          generic: [
            {
              url: "https://example.com/guide",
              title: "Guide",
              snippets: ["First chunk", "Second chunk"],
            },
          ],
        },
        sources: {
          "https://example.com/guide": { fetched_content_timestamp: "2026-12-01T00:00:00Z" },
        },
      });
    });
    const result = await adapter.search(
      {
        query: "agent guide",
        limit: 2,
        freshness: "week",
        safeSearch: true,
        contextTokens: 2048,
        maxSnippetChars: 800,
      },
      { apiKey: "brave-test", safeSearch: true, contextTokens: 2048 },
    );
    expect(lastBody).toMatchObject({
      q: "agent guide",
      count: 2,
      maximum_number_of_tokens: 2048,
      maximum_number_of_urls: 2,
      safesearch: "strict",
      freshness: "pw",
    });
    expect(result.results[0]).toMatchObject({
      title: "Guide",
      url: "https://example.com/guide",
      snippet: "First chunk Second chunk",
      publishedAt: "2026-12-01T00:00:00Z",
      provider: "brave",
    });

    let fallbackCalls = 0;
    const fallback = new BraveSearchProvider(async () => {
      fallbackCalls += 1;
      if (fallbackCalls === 1) return jsonResponse({ error: "OPTION_NOT_IN_PLAN" }, 400);
      return jsonResponse({
        web: {
          results: [
            {
              title: "Fallback",
              url: "https://example.com/fallback",
              description: "Web search fallback",
              page_age: "2026-12-02",
            },
          ],
        },
      });
    });
    const fallbackResult = await fallback.search(
      {
        query: "fallback",
        limit: 1,
        safeSearch: false,
        contextTokens: 1024,
        maxSnippetChars: 800,
      },
      { apiKey: "brave-test", safeSearch: false, contextTokens: 1024 },
    );
    expect(fallbackResult.results[0]).toMatchObject({
      title: "Fallback",
      url: "https://example.com/fallback",
      snippet: "Web search fallback",
      provider: "brave",
    });
  });

  it("maps Exa results with moderation and livecrawl options", async () => {
    let seen: Record<string, unknown> = {};
    const adapter = new ExaSearchProvider(async (_url, init) => {
      seen = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        results: [
          {
            title: "Semantic result",
            url: "https://example.com/semantic",
            highlights: ["Relevant excerpt"],
            publishedDate: "2026-12-03",
            score: 0.88,
          },
        ],
      });
    });
    const result = await adapter.search(
      {
        query: "pages like this",
        limit: 2,
        freshness: "day",
        safeSearch: true,
        contextTokens: 4096,
        maxSnippetChars: 800,
      },
      { apiKey: "exa-test", safeSearch: true, contextTokens: 4096 },
    );
    expect(seen).toMatchObject({
      query: "pages like this",
      type: "auto",
      numResults: 2,
      moderation: true,
      contents: { highlights: true, livecrawl: "always" },
    });
    expect(result.results[0]).toMatchObject({
      title: "Semantic result",
      url: "https://example.com/semantic",
      snippet: "Relevant excerpt",
      provider: "exa",
    });
  });
});

describe("remote web search provider", () => {
  const baseInput = {
    query: "agent gateway",
    limit: 2,
    safeSearch: true,
    contextTokens: 2048,
    maxSnippetChars: 800,
  } as const;

  it("maps normalized gateway results with bearer auth and forwarded options", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const adapter = new RemoteSearchProvider(async (input, init) => {
      seenUrl = String(input);
      seenInit = init;
      return jsonResponse({
        requestId: "gw-request-1",
        results: [
          {
            title: "Gateway result",
            url: "https://example.com/gateway",
            snippet: "Gateway snippet",
            publishedAt: "2026-12-01",
            score: 0.87,
          },
          {
            title: "Content fallback",
            url: "https://example.com/content",
            content: "Content fallback snippet",
          },
        ],
      });
    });

    const result = await adapter.search(
      {
        ...baseInput,
        includeDomains: ["example.com"],
        excludeDomains: ["spam.example"],
        safeSearch: false,
      },
      {
        apiKey: "gateway-token",
        baseUrl: "https://gateway.test/",
        safeSearch: false,
        contextTokens: 2048,
      },
    );

    expect(seenUrl).toBe("https://gateway.test/v1/search");
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.redirect).toBe("manual");
    const headers = new Headers(seenInit?.headers);
    expect(headers.get("authorization")).toBe("Bearer gateway-token");
    expect(JSON.parse(String(seenInit?.body))).toEqual({
      query: "agent gateway",
      maxResults: 2,
      allowedDomains: ["example.com"],
      blockedDomains: ["spam.example"],
      safeSearch: false,
    });
    expect(result.requestId).toBe("gw-request-1");
    expect(result.results).toEqual([
      {
        title: "Gateway result",
        url: "https://example.com/gateway",
        snippet: "Gateway snippet",
        publishedAt: "2026-12-01",
        score: 0.87,
        provider: "remote",
      },
      {
        title: "Content fallback",
        url: "https://example.com/content",
        snippet: "Content fallback snippet",
        provider: "remote",
      },
    ]);
  });

  it("accepts an explicit endpoint URL and is created by the provider registry", async () => {
    let seenUrl = "";
    const adapter = new RemoteSearchProvider({
      fetchImpl: async (input) => {
        seenUrl = String(input);
        return jsonResponse({ results: [] });
      },
      endpointUrl: "https://gateway.test/custom/search",
      apiKey: "constructor-token",
      timeoutMs: 5000,
      safeSearch: true,
      contextTokens: 1024,
    });
    const result = await adapter.search({
      query: "constructor config",
      limit: 1,
      safeSearch: true,
      contextTokens: 1024,
      maxSnippetChars: 800,
    });
    expect(seenUrl).toBe("https://gateway.test/custom/search");
    expect(result.results).toEqual([]);
    expect(createWebSearchProvider("remote", async () => jsonResponse({ results: [] }))).toBeInstanceOf(
      RemoteSearchProvider,
    );
  });

  it("rejects non-HTTP gateway URLs before calling fetch", async () => {
    let called = false;
    const adapter = new RemoteSearchProvider(async () => {
      called = true;
      return jsonResponse({ results: [] });
    });
    const config = {
      apiKey: "gateway-token",
      safeSearch: true,
      contextTokens: 2048,
    };
    await expect(
      adapter.search(baseInput, { ...config, baseUrl: "ftp://gateway.test" }),
    ).rejects.toMatchObject({ code: "WEB_SEARCH_PROVIDER_ERROR" });
    await expect(
      adapter.search(baseInput, { ...config, endpointUrl: "not a valid url" }),
    ).rejects.toThrow(/not a valid URL/i);
    expect(called).toBe(false);
  });

  it("rejects gateway redirects without following them", async () => {
    let seenInit: RequestInit | undefined;
    const adapter = new RemoteSearchProvider(async (_input, init) => {
      seenInit = init;
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/search" },
      });
    });
    await expect(
      adapter.search(baseInput, {
        apiKey: "gateway-token",
        baseUrl: "https://gateway.test",
        safeSearch: true,
        contextTokens: 2048,
      }),
    ).rejects.toMatchObject({
      code: "WEB_SEARCH_PROVIDER_ERROR",
      status: 302,
      retryable: false,
      message: expect.stringMatching(/redirect/i),
    });
    expect(seenInit?.redirect).toBe("manual");
  });

  it("preserves non-retryable gateway error messages for 401/402/403/429 bodies", async () => {
    const cases = [
      {
        status: 401,
        code: "WEB_SEARCH_AUTH_FAILED",
        body: { error: { code: "INVALID_TOKEN", message: "Gateway token is invalid" } },
        expected: ["INVALID_TOKEN", "Gateway token is invalid"],
      },
      {
        status: 402,
        code: "WEB_SEARCH_PROVIDER_ERROR",
        body: { error: { code: "SEARCH_QUOTA_REQUIRED", message: "Gateway search allowance is unavailable" } },
        expected: ["SEARCH_QUOTA_REQUIRED", "Gateway search allowance is unavailable"],
      },
      {
        status: 403,
        code: "WEB_SEARCH_AUTH_FAILED",
        body: { code: "FORBIDDEN", message: "Gateway access is not permitted" },
        expected: ["FORBIDDEN", "Gateway access is not permitted"],
      },
      {
        status: 429,
        code: "WEB_SEARCH_RATE_LIMITED",
        body: { error: { code: "QUOTA_EXCEEDED", message: "Gateway search quota exhausted" } },
        expected: ["QUOTA_EXCEEDED", "Gateway search quota exhausted"],
      },
      {
        status: 429,
        code: "WEB_SEARCH_RATE_LIMITED",
        body: { code: "RATE_LIMITED", message: "Gateway asks clients to slow down" },
        expected: ["RATE_LIMITED", "Gateway asks clients to slow down"],
      },
    ];
    for (const entry of cases) {
      const adapter = new RemoteSearchProvider(async () => jsonResponse(entry.body, entry.status));
      const error = await adapter
        .search(baseInput, {
          apiKey: "gateway-token",
          baseUrl: "https://gateway.test",
          safeSearch: true,
          contextTokens: 2048,
        })
        .then(
          () => undefined,
          (caught: unknown) => caught,
        );
      expect(error).toMatchObject({
        code: entry.code,
        status: entry.status,
        retryable: false,
      });
      for (const expected of entry.expected) {
        expect((error as Error).message).toContain(expected);
      }
    }
  });
});

describe("web search service", () => {
  it("caches searches, scopes the cache by provider, and enforces quotas", async () => {
    let calls = 0;
    let seenBody: Record<string, unknown> = {};
    const service = new WebSearchService(db, "test-secret", {
      fetchImpl: async (_url, init) => {
        calls += 1;
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          results: [
            {
              title: "Result",
              url: "https://example.com/result",
              content: "Result content",
            },
          ],
        });
      },
    });
    await service.save("tenant-web", {
      provider: "tavily",
      apiKey: "tvly-test",
      enabled: true,
      defaultLimit: 2,
      maxLimit: 5,
      dailySearchQuota: 2,
      allowedDomains: ["example.com"],
    });

    const first = await service.search("tenant-web", { query: "cache me" });
    expect(first.cached).toBe(false);
    expect(first.results).toHaveLength(1);
    expect(seenBody).toMatchObject({ max_results: 2, include_domains: ["example.com"] });

    const second = await service.search("tenant-web", { query: "cache me" });
    expect(second.cached).toBe(true);
    expect(calls).toBe(1);

    await service.search("tenant-web", { query: "second query" });
    expect(calls).toBe(2);
    await expect(service.search("tenant-web", { query: "third query" })).rejects.toMatchObject({
      code: "WEB_SEARCH_QUOTA_EXCEEDED",
    });

    const settings = await getWebSearchSettings(db, "tenant-web");
    expect(settings.provider).toBe("tavily");
    expect(settings.allowedDomains).toEqual(["example.com"]);
  });

  it("stores independent provider keys and switches without re-entry", async () => {
    const service = new WebSearchService(db, "test-secret");
    await service.save("tenant-web", {
      provider: "tavily",
      apiKey: "tvly-test",
      enabled: true,
    });
    await service.save("tenant-web", { provider: "brave", apiKey: "brave-test" });
    await service.save("tenant-web", { provider: "exa", apiKey: "exa-test" });
    const view = await service.masked("tenant-web");
    expect(view.settings.provider).toBe("exa");
    expect(view.providers.map((provider) => [provider.id, provider.hasApiKey])).toEqual([
      ["tavily", true],
      ["brave", true],
      ["exa", true],
    ]);
    const afterDelete = await service.deleteCredential("tenant-web", "exa");
    expect(afterDelete.settings.enabled).toBe(false);
    expect(afterDelete.providers.find((provider) => provider.id === "exa")?.hasApiKey).toBe(false);
    expect(afterDelete.providers.find((provider) => provider.id === "tavily")?.hasApiKey).toBe(true);
  });

  it("tests the saved provider key", async () => {
    const service = new WebSearchService(db, "test-secret", {
      fetchImpl: async () =>
        jsonResponse({
          results: [{ title: "Kasitek", url: "https://example.com/kasitek", content: "ok" }],
        }),
    });
    await service.save("tenant-web", {
      provider: "tavily",
      apiKey: "tvly-test",
      enabled: true,
    });
    const result = await service.test("tenant-web");
    expect(result).toMatchObject({ ok: true, provider: "tavily", resultCount: 1 });
  });

  it("rejects disabled tenants and missing credentials", async () => {
    const service = new WebSearchService(db, "test-secret");
    await expect(service.search("tenant-web", { query: "x" })).rejects.toBeInstanceOf(
      WebSearchError,
    );
    await db.query(
      `insert into web_search_settings(tenant_id, provider, enabled)
       values ('tenant-web', 'tavily', true)`,
    );
    await expect(service.search("tenant-web", { query: "x" })).rejects.toMatchObject({
      code: "WEB_SEARCH_CREDENTIAL_MISSING",
    });
  });
});
