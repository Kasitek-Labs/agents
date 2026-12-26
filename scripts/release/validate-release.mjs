#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const SUPPORTED_EXECUTION = "Kasitek Execution 0.1.x (engine protocol v1)";
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function parseSemver(value, label) {
  const match = typeof value === "string" ? SEMVER.exec(value) : null;
  if (!match) {
    throw new Error(`${label} must be plain semver X.Y.Z without prerelease/build metadata; found ${JSON.stringify(value)}`);
  }
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function compareSemver(left, right) {
  for (const field of ["major", "minor", "patch"]) {
    if (left[field] !== right[field]) return left[field] - right[field];
  }
  return 0;
}

export function validateTag(tag, serverVersion) {
  const errors = [];
  if (typeof tag !== "string" || !tag.startsWith("v")) {
    errors.push(`release tag must start with "v" (got ${JSON.stringify(tag)})`);
    return errors;
  }
  let tagVersion;
  try {
    tagVersion = parseSemver(tag.slice(1), "release tag");
  } catch (error) {
    errors.push(error.message);
    return errors;
  }
  let server;
  try {
    server = parseSemver(serverVersion, "server package.json version");
  } catch (error) {
    errors.push(error.message);
    return errors;
  }
  if (compareSemver(tagVersion, server) !== 0) {
    errors.push(`release tag ${tag} does not match server package.json version ${serverVersion}`);
  }
  return errors;
}

export function validateSdkRelationship(serverVersion, sdkVersion) {
  const errors = [];
  let server;
  let sdk;
  try {
    server = parseSemver(serverVersion, "server package.json version");
  } catch (error) {
    errors.push(error.message);
  }
  try {
    sdk = parseSemver(sdkVersion, "SDK package.json version");
  } catch (error) {
    errors.push(error.message);
  }
  if (!server || !sdk) return errors;

  if (server.major === 0) {
    if (sdk.major !== server.major || sdk.minor !== server.minor) {
      errors.push(
        `SDK version ${sdkVersion} is incompatible with server ${serverVersion}: before 1.0, SDK major.minor must match the server major.minor`,
      );
    }
  } else if (sdk.major !== server.major) {
    errors.push(
      `SDK version ${sdkVersion} is incompatible with server ${serverVersion}: SDK major must match the server major`,
    );
  }
  if (compareSemver(sdk, server) > 0) {
    errors.push(`SDK version ${sdkVersion} cannot be newer than server version ${serverVersion}`);
  }
  return errors;
}

export function parseChangelogSection(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const headings = [];
  const headingPattern = /^##\s+\[([^\]]+)\]\s*(?:-\s*(\d{4}-\d{2}-\d{2}))?\s*$/;
  for (let index = 0; index < lines.length; index += 1) {
    const match = headingPattern.exec(lines[index]);
    if (match) headings.push({ version: match[1], date: match[2], index });
  }
  const matches = headings.filter((heading) => heading.version === version);
  if (matches.length === 0) {
    const error = new Error(
      `CHANGELOG.md is missing a dated entry "## [${version}] - YYYY-MM-DD" for release version ${version}`,
    );
    error.code = "MISSING_CHANGELOG_ENTRY";
    throw error;
  }
  if (matches.length > 1) {
    const error = new Error(`CHANGELOG.md has duplicate entries for version ${version}`);
    error.code = "DUPLICATE_CHANGELOG_ENTRY";
    throw error;
  }
  const heading = matches[0];
  if (!heading.date) {
    const error = new Error(
      `CHANGELOG.md entry for ${version} must include a date in the form "## [${version}] - YYYY-MM-DD"`,
    );
    error.code = "UNDATED_CHANGELOG_ENTRY";
    throw error;
  }
  const parsedDate = new Date(`${heading.date}T00:00:00Z`);
  if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== heading.date) {
    const error = new Error(`CHANGELOG.md entry for ${version} has an invalid calendar date: ${heading.date}`);
    error.code = "INVALID_CHANGELOG_DATE";
    throw error;
  }
  const nextHeading = headings.find((candidate) => candidate.index > heading.index);
  let end = nextHeading ? nextHeading.index : lines.length;
  for (let index = heading.index + 1; index < end; index += 1) {
    if (/^\[[^\]]+\]:\s/.test(lines[index])) {
      end = index;
      break;
    }
  }
  const body = lines.slice(heading.index + 1, end).join("\n").trim();
  if (!/^-\s+\S/m.test(body)) {
    const error = new Error(`CHANGELOG.md entry for ${version} must contain at least one bullet under the dated heading`);
    error.code = "EMPTY_CHANGELOG_ENTRY";
    throw error;
  }
  return { version, date: heading.date, body };
}

function dependencyVersion(packageJson, name, filename, errors) {
  const spec = packageJson.dependencies?.[name];
  const expectedPrefix = `file:vendor/kasitek-${filename}-`;
  if (typeof spec !== "string" || !spec.startsWith(expectedPrefix) || !spec.endsWith(".tgz")) {
    errors.push(
      `package.json must pin ${name} to file:vendor/kasitek-${filename}-X.Y.Z.tgz (found ${JSON.stringify(spec)})`,
    );
    return null;
  }
  const version = spec.slice(expectedPrefix.length, -".tgz".length);
  try {
    parseSemver(version, `${name} vendored package version`);
  } catch (error) {
    errors.push(error.message);
    return null;
  }
  return version;
}

export function readProjectMetadata(root) {
  const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const sdkPackageJson = JSON.parse(readFileSync(join(root, "sdk/typescript/package.json"), "utf8"));
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  const dependencyErrors = [];
  const runtimeVersion = dependencyVersion(packageJson, "@kasitek/runtime", "runtime", dependencyErrors);
  const memoryVersion = dependencyVersion(packageJson, "@kasitek/memory", "memory", dependencyErrors);
  return {
    packageJson,
    serverVersion: packageJson.version,
    sdkVersion: sdkPackageJson.version,
    changelog,
    runtimeVersion,
    memoryVersion,
    dependencyErrors,
  };
}

export function validateReleaseMetadata({
  tag,
  serverVersion,
  sdkVersion,
  changelog,
  runtimeVersion,
  memoryVersion,
  dependencyErrors = [],
  changedFiles = [],
  compatibilityPinsChanged = false,
}) {
  const errors = [...dependencyErrors];
  errors.push(...validateTag(tag, serverVersion));
  errors.push(...validateSdkRelationship(serverVersion, sdkVersion));
  if (!runtimeVersion) errors.push("could not determine bundled @kasitek/runtime version from package.json");
  if (!memoryVersion) errors.push("could not determine bundled @kasitek/memory version from package.json");

  let section = null;
  try {
    section = parseChangelogSection(changelog, typeof tag === "string" && tag.startsWith("v") ? tag.slice(1) : "");
  } catch (error) {
    errors.push(error.message);
  }

  if (section) {
    const migrationsChanged = changedFiles.some((file) => /^packages\/db\/migrations\/.+\.sql$/.test(file));
    if ((migrationsChanged || compatibilityPinsChanged) && !/^###\s+Upgrade notes\s*$/m.test(section.body)) {
      errors.push(
        `CHANGELOG.md entry for ${tag.slice(1)} must include "### Upgrade notes" because database migrations or bundled Runtime/Memory compatibility changed`,
      );
    }
    if (/^###\s+Upgrade notes\s*$/m.test(section.body) && !/^###\s+Upgrade notes\s*\n+(?:.+\n)*?-\s+\S/m.test(section.body)) {
      errors.push(`CHANGELOG.md "### Upgrade notes" for ${tag.slice(1)} must include at least one bullet`);
    }
  }

  if (errors.length > 0) {
    const error = new Error(["Release validation failed:", ...errors.map((item) => `- ${item}`)].join("\n"));
    error.code = "RELEASE_VALIDATION_FAILED";
    throw error;
  }
  return {
    tag,
    version: tag.slice(1),
    majorMinor: `${parseSemver(tag.slice(1), "release tag").major}.${parseSemver(tag.slice(1), "release tag").minor}`,
    sdk_version: sdkVersion,
    changelog_date: section.date,
    runtime_version: runtimeVersion,
    memory_version: memoryVersion,
    supported_execution: SUPPORTED_EXECUTION,
  };
}

function git(root, args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

export function validateSourceCommit(root, tag) {
  const head = git(root, ["rev-parse", "HEAD"]);
  let tagCommit;
  try {
    tagCommit = git(root, ["rev-parse", `${tag}^{commit}`]);
  } catch {
    throw new Error(`release tag ${tag} does not exist; check out and push the validated tag before running the release`);
  }
  if (tagCommit !== head) {
    throw new Error(
      `release tag ${tag} points to ${tagCommit}, but HEAD is ${head}; manual release execution must check out the validated tagged source`,
    );
  }
  let previousTag;
  try {
    previousTag = git(root, ["describe", "--tags", "--abbrev=0", `${tag}^{commit}^`]);
  } catch {
    previousTag = null;
  }
  let changedFiles = [];
  let compatibilityPinsChanged = false;
  if (previousTag) {
    changedFiles = git(root, ["diff", "--name-only", `${previousTag}..${head}`])
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    try {
      const previousPackage = JSON.parse(git(root, ["show", `${previousTag}:package.json`]));
      const currentPackage = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      for (const name of ["@kasitek/runtime", "@kasitek/memory"]) {
        if (previousPackage.dependencies?.[name] !== currentPackage.dependencies?.[name]) {
          compatibilityPinsChanged = true;
        }
      }
    } catch {
      // Missing previous package metadata does not block validation; migration checks still apply.
    }
  }
  return { head, tagCommit, previousTag, changedFiles, compatibilityPinsChanged };
}

function parseArgs(argv) {
  const args = { root: process.cwd(), tag: null, skipSourceCheck: false, output: null };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--root") args.root = resolve(argv[++index]);
    else if (token === "--tag") args.tag = argv[++index];
    else if (token === "--skip-source-check") args.skipSourceCheck = true;
    else if (token === "--output") args.output = argv[++index];
    else if (token === "--help" || token === "-h") {
      console.log("Usage: node scripts/release/validate-release.mjs --tag vX.Y.Z [--root DIR] [--skip-source-check] [--output FILE]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  if (!args.tag) throw new Error("--tag vX.Y.Z is required");
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = args.root;
  const metadata = readProjectMetadata(root);
  let source = { head: "", previousTag: null, changedFiles: [], compatibilityPinsChanged: false };
  if (!args.skipSourceCheck) source = validateSourceCommit(root, args.tag);
  else {
    try {
      source.head = git(root, ["rev-parse", "HEAD"]);
    } catch {
      source.head = "unknown";
    }
  }
  const result = validateReleaseMetadata({
    tag: args.tag,
    serverVersion: metadata.serverVersion,
    sdkVersion: metadata.sdkVersion,
    changelog: metadata.changelog,
    runtimeVersion: metadata.runtimeVersion,
    memoryVersion: metadata.memoryVersion,
    dependencyErrors: metadata.dependencyErrors,
    changedFiles: source.changedFiles,
    compatibilityPinsChanged: source.compatibilityPinsChanged,
  });
  result.source_sha = source.head;
  if (args.output) {
    const lines = Object.entries({
      tag: result.tag,
      version: result.version,
      major_minor: result.majorMinor,
      sdk_version: result.sdk_version,
      changelog_date: result.changelog_date,
      runtime_version: result.runtime_version,
      memory_version: result.memory_version,
      supported_execution: result.supported_execution,
      source_sha: source.head,
    }).map(([key, value]) => `${key}=${value}`);
    appendFileSync(args.output, `${lines.join("\n")}\n`);
  }
  console.log(
    `Release validated: ${result.tag} at ${source.head} (server ${result.version}, SDK ${result.sdk_version}, Runtime ${result.runtime_version}, Memory ${result.memory_version}, changelog ${result.changelog_date})`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
