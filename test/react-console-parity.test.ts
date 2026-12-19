import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

interface OpenApiSpec {
  paths: Record<string, Record<string, unknown>>;
}

function normalizePath(raw: string): string {
  const withoutQuery = raw.split("?")[0] ?? raw;
  return withoutQuery
    .replace(/\$\{[^}]+\}/g, "{id}")
    .replace(/\{id\}/g, "{param}");
}

function contractPattern(path: string): string {
  return path.replace(/\{[^}]+\}/g, "{}");
}

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(full)));
    else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
  }
  return files;
}

describe("React console API/SDK parity", () => {
  it("maps every typed /v1 call in apps/console to a documented public operation", async () => {
    const spec = JSON.parse(await readFile(join(repoRoot, "docs/openapi.json"), "utf8")) as OpenApiSpec;
    const documented = new Set<string>();
    for (const [path, operations] of Object.entries(spec.paths)) {
      for (const method of Object.keys(operations)) {
        if (["get", "post", "put", "patch", "delete"].includes(method)) {
          documented.add(`${method.toUpperCase()} ${contractPattern(path)}`);
        }
      }
    }
    const files = [
      ...(await sourceFiles(join(repoRoot, "apps/console/src"))),
      ...(await sourceFiles(join(repoRoot, "packages/ui/src"))),
    ];
    const calls = new Map<string, string>();
    const pattern = /apiV1(?:<[^>]*>)?\(\s*["'](GET|POST|PUT|PATCH|DELETE)["']\s*,\s*(`[^`]+`|"[^"]+"|'[^']+')/g;
    for (const file of files) {
      const source = await readFile(file, "utf8");
      for (const match of source.matchAll(pattern)) {
        const raw = match[2]!.slice(1, -1);
        const normalized = normalizePath(raw);
        const key = `${match[1]!} ${contractPattern(normalized)}`;
        calls.set(key, `${file.replace(repoRoot, "")}: ${match[1]} ${raw}`);
      }
    }
    expect(calls.size).toBeGreaterThan(10);
    const undocumented = [...calls.entries()].filter(([key]) => !documented.has(key));
    expect(undocumented, "every React console apiV1 call must map to OpenAPI").toEqual([]);
  });

  it("documents session/account/stream transport exceptions outside /v1", async () => {
    const source = await readFile(join(repoRoot, "packages/ui/src/store.tsx"), "utf8");
    const apiSource = await readFile(join(repoRoot, "packages/ui/src/api.ts"), "utf8");
    // Session/account endpoints use the cookie adapter directly (no public SDK method).
    for (const endpoint of [
      "/ui/auth/config",
      "/ui/session",
      "/ui/login",
      "/ui/register",
      "/ui/account/password",
      "/ui/account/forgot-password",
      "/ui/account/reset-password",
    ]) {
      expect(source).toContain(endpoint);
    }
    // Only /v1 paths are allowed through the /ui/api adapter.
    expect(apiSource).toContain("/ui/api");
    expect(apiSource).toContain("startsWith(\"/v1/\")");
    // The React console must not import the server-only SDK module in browser code.
    const files = [
      ...(await sourceFiles(join(repoRoot, "apps/console/src"))),
      ...(await sourceFiles(join(repoRoot, "packages/ui/src"))),
    ];
    for (const file of files) {
      const source = await readFile(file, "utf8");
      // Strip code-sample template literals (documentation strings) before checking imports.
      const code = source.replace(/`[\s\S]*?`/g, "``");
      expect(code).not.toMatch(/from\s+["']@kasitek\/agents-client["']/);
      expect(code).not.toContain("AgentServerClient");
    }
  });
});
