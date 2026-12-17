import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const root = new URL("../examples/memory-host/", import.meta.url);

describe("MEM-25 standalone memory host example", () => {
  it("uses only the public Agents SDK and never imports Memory, Runtime, server internals or database drivers", async () => {
    const [backend, run, pkg] = await Promise.all([
      readFile(new URL("backend.mjs", root), "utf8"),
      readFile(new URL("run.mjs", root), "utf8"),
      readFile(new URL("package.json", root), "utf8"),
    ]);
    const source = `${backend}\n${run}`;
    expect(source).toContain('from "@kasitek/agents-client"');
    for (const forbidden of [
      "@kasitek/memory",
      "@kasitek/runtime",
      "node:sqlite",
      "node:pg",
      "from \"pg\"",
      "packages/core",
      "apps/api",
      "DATABASE_URL",
      "MEMORY_DATABASE_URL",
    ]) {
      expect(source).not.toContain(forbidden);
    }
    expect(source).not.toMatch(/from\s+["']@kasitek\/memory/);
    expect(source).not.toMatch(/from\s+["']\.\.\/\.\.\/packages/);
    const parsed = JSON.parse(pkg) as { dependencies?: Record<string, string> };
    expect(Object.keys(parsed.dependencies ?? {})).toEqual(["@kasitek/agents-client"]);
  });

  it("routes list, recall, correction, deletion status and temporary session selection through Agents SDK methods", async () => {
    const backend = await readFile(new URL("backend.mjs", root), "utf8");
    for (const method of [
      "listMemoryRecords",
      "recallMemory",
      "correctMemoryRecord",
      "forgetMemoryRecord",
      "getMemoryDeletionStatus",
      "createAgentSession",
    ]) {
      expect(backend).toContain(`.${method}(`);
    }
    expect(backend).toContain("memorySubject: subject");
    expect(backend).toContain("memoryTemporary: true");
    expect(backend).not.toMatch(/listMemoryRecords\([^)]*\)[\s\S]{0,200}DATABASE/);
  });
});
