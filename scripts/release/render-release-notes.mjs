#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  SUPPORTED_EXECUTION,
  parseChangelogSection,
  readProjectMetadata,
  validateReleaseMetadata,
} from "./validate-release.mjs";

function parseArgs(argv) {
  const args = {
    root: process.cwd(),
    tag: null,
    sha: null,
    dockerDigest: "",
    output: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--root") args.root = resolve(argv[++index]);
    else if (token === "--tag") args.tag = argv[++index];
    else if (token === "--sha") args.sha = argv[++index];
    else if (token === "--docker-digest") args.dockerDigest = argv[++index];
    else if (token === "--output") args.output = resolve(argv[++index]);
    else if (token === "--help" || token === "-h") {
      console.log(
        "Usage: node scripts/release/render-release-notes.mjs --tag vX.Y.Z --sha SHA --docker-digest sha256:... --output FILE [--root DIR]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  if (!args.tag) throw new Error("--tag vX.Y.Z is required");
  if (!args.sha) throw new Error("--sha is required");
  if (!args.output) throw new Error("--output is required");
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const metadata = readProjectMetadata(args.root);
  const validated = validateReleaseMetadata({
    tag: args.tag,
    serverVersion: metadata.serverVersion,
    sdkVersion: metadata.sdkVersion,
    changelog: metadata.changelog,
    runtimeVersion: metadata.runtimeVersion,
    memoryVersion: metadata.memoryVersion,
    dependencyErrors: metadata.dependencyErrors,
  });
  const section = parseChangelogSection(metadata.changelog, validated.version);
  const digest = args.dockerDigest
    ? args.dockerDigest.startsWith("sha256:")
      ? args.dockerDigest
      : `sha256:${args.dockerDigest}`
    : "not published in this dry run";
  const lines = [
    `# KasiTek Agents ${args.tag}`,
    "",
    section.body,
    "",
    "## Release metadata",
    "",
    `- Source commit: \`${args.sha}\``,
    `- Release tag: \`${args.tag}\``,
    `- Server version: \`${validated.version}\``,
    `- TypeScript SDK: \`@kasitek/agents-client@${validated.sdk_version}\``,
    `- Container image: \`ghcr.io/kasitek-labs/agents@${digest}\``,
    `- Bundled Runtime: \`@kasitek/runtime@${validated.runtime_version}\``,
    `- Bundled Memory: \`@kasitek/memory@${validated.memory_version}\``,
    `- Supported Execution: ${SUPPORTED_EXECUTION}`,
    "- Container provenance: GitHub Actions build provenance attestation",
    "",
  ];
  const body = lines.join("\n");
  if (body.includes("{{") || !body.includes(args.sha)) {
    throw new Error("rendered release notes are incomplete");
  }
  writeFileSync(args.output, body);
  console.log(`Rendered release notes to ${args.output} (${readFileSync(args.output, "utf8").length} bytes)`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
