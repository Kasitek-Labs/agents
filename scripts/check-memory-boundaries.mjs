import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const pinnedArtifacts = [
  {
    name: "@kasitek/memory",
    dependency: "file:vendor/kasitek-memory-0.1.0.tgz",
    file: "kasitek-memory-0.1.0.tgz",
    sha256: "97da8854df611edae5ab7a47c60a59840c0cbd8a9fb200462cc26d89177ef2aa",
  },
  {
    name: "@kasitek/runtime",
    dependency: "file:vendor/kasitek-runtime-0.1.0.tgz",
    file: "kasitek-runtime-0.1.0.tgz",
    sha256: "7cf5c892f6ff3e29f48dec7b1e87a4669db4dccfa14e4e9fd0b4b2bfbad362a8",
  },
];
const failures = [];

for (const artifact of pinnedArtifacts) {
  if (packageJson.dependencies?.[artifact.name] !== artifact.dependency) {
    failures.push(
      `package.json must pin ${artifact.name} to ${artifact.dependency}; found ${packageJson.dependencies?.[artifact.name] ?? "missing"}`,
    );
  }
  const artifactPath = join(root, "vendor", artifact.file);
  try {
    const bytes = await readFile(artifactPath);
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== artifact.sha256) {
      failures.push(`pinned ${artifact.name} artifact checksum mismatch: ${actual}`);
    }
  } catch {
    failures.push(`pinned ${artifact.name} artifact is missing: ${relative(root, artifactPath)}`);
  }
}

const scanRoots = [
  "packages/core/src",
  "packages/contracts/src",
  "apps/api/src",
  "apps/worker/src",
  "apps/console/src",
  "packages/ui/src",
  "sdk/typescript/src",
];
const publicSubpaths = new Set([
  "@kasitek/memory",
  "@kasitek/memory/sqlite",
  "@kasitek/memory/postgres",
  "@kasitek/memory/pgvector",
  "@kasitek/memory/embeddings",
]);
const allowedMaintenanceFiles = new Set([
  "packages/db/src/db.ts", // isolated database-reset maintenance
  "packages/core/src/memory/legacy-import.ts", // offline MEM-21A legacy import only
]);
const sourceExtensions = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);
let scanned = 0;

async function walk(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await walk(path);
      continue;
    }
    if (!sourceExtensions.has(entry.name.slice(entry.name.lastIndexOf(".")))) continue;
    const rel = relative(root, path).replaceAll("\\", "/");
    const source = await readFile(path, "utf8");
    scanned += 1;
    if (!allowedMaintenanceFiles.has(rel) && /\bmemory_(records|receipts)\b/.test(source)) {
      failures.push(
        `${rel}: direct memory_records/memory_receipts access; use the @kasitek/memory client factory`,
      );
    }
    const imports = source.matchAll(
      /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g,
    );
    for (const match of imports) {
      const specifier = match[1];
      if (specifier.startsWith("@kasitek/memory") && !publicSubpaths.has(specifier)) {
        failures.push(`${rel}: private or unsupported Memory import "${specifier}"`);
      }
      if (
        /(?:^|\/)memory\/(?:src|dist)\//.test(specifier) ||
        /(?:^|\/)\.\.\/memory(?:\/|$)/.test(specifier)
      ) {
        failures.push(`${rel}: sibling checkout or private Memory source import "${specifier}"`);
      }
    }
  }
}

for (const scanRoot of scanRoots) {
  const absolute = join(root, scanRoot);
  try {
    const info = await stat(absolute);
    if (info.isDirectory()) await walk(absolute);
  } catch {
    // Optional source root in a trimmed checkout.
  }
}

if (failures.length > 0) {
  console.error("Memory boundary check failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
console.log(
  `Memory boundary check passed: pinned artifacts verified; ${scanned} source files contain no duplicate record SQL or private Memory imports.`,
);
