#!/usr/bin/env node
/**
 * Agent Server administrator CLI for Nexus secure pairing.
 *
 * Usage:
 *   pnpm pairing create --cloud-issuer <https-origin> --cloud-workspace <id> \
 *     --server-url <this-server-origin> (--preset <full|operator|readonly> | --permissions <csv>) [--ttl-seconds 300] [--yes]
 *   pnpm pairing enroll --cloud-issuer <https-origin> [--server-url <this-server-origin>] \
 *     [--preset <full|operator|readonly> | --permissions <csv>] [--token-stdin] [--yes] [--json]
 *   pnpm pairing list
 *   pnpm pairing revoke <pairingId>
 *   pnpm pairing rotate-key
 *
 * The CLI authenticates to the local Agent Server with an administrator API
 * key (AGENTS_ADMIN_API_KEY or SERVER_API_KEY). Pairing codes are printed once
 * and never stored in plaintext. Enrollment tokens are read from --token-stdin,
 * NEXUS_ENROLL_TOKEN, or a hidden TTY prompt and are never printed or logged.
 */
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { PAIRING_PERMISSION_PRESETS } from "../../../packages/core/src/nexus-pairing.js";

const baseUrl = (process.env.AGENTS_API_URL ?? process.env.NEXUS_LOCAL_URL ?? "http://127.0.0.1:3100").replace(/\/+$/, "");
const adminKey = process.env.AGENTS_ADMIN_API_KEY ?? process.env.SERVER_API_KEY ?? "";
let activeSecret: string | undefined;

function scrubSecret(message: string): string {
  if (!activeSecret) return message;
  return message.split(activeSecret).join("[REDACTED]");
}

function usage(): never {
  process.stderr.write(
    [
      "Usage:",
      "  pairing create --cloud-issuer <url> --cloud-workspace <id> --server-url <origin> (--preset <full|operator|readonly> | --permissions <csv>) [--ttl-seconds <1-300>] [--yes]",
      "  pairing enroll --cloud-issuer <url> [--server-url <origin>] [--preset <full|operator|readonly> | --permissions <csv>] [--token-stdin] [--yes] [--json]",
      "  pairing list",
      "  pairing revoke <pairingId>",
      "  pairing rotate-key",
      "",
    ].join("\n"),
  );
  process.exit(2);
}

function flags(args: string[]): { values: Map<string, string>; booleans: Set<string>; rest: string[] } {
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  const rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--token" || arg.startsWith("--token=")) {
      throw new Error("Never pass enrollment tokens on argv; use --token-stdin, NEXUS_ENROLL_TOKEN, or the hidden prompt");
    }
    if (arg === "--yes" || arg === "--token-stdin" || arg === "--json") {
      booleans.add(arg);
      continue;
    }
    if (arg.startsWith("--")) {
      const next = args[index + 1];
      if (next === undefined || next.startsWith("--")) usage();
      values.set(arg, next);
      index += 1;
      continue;
    }
    rest.push(arg);
  }
  return { values, booleans, rest };
}

async function readStdinToken(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const token = Buffer.concat(chunks).toString("utf8").trim();
  if (!token) throw new Error("No enrollment token received on stdin");
  return token;
}

async function readHiddenToken(promptText: string): Promise<string> {
  if (!input.isTTY) {
    throw new Error("Provide the enrollment token via --token-stdin, NEXUS_ENROLL_TOKEN, or an interactive TTY");
  }
  process.stderr.write(promptText);
  input.resume();
  const wasRaw = input.isRaw;
  input.setRawMode(true);
  let value = "";
  try {
    return await new Promise<string>((resolve, reject) => {
      const onData = (chunk: Buffer | string) => {
        const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        for (const char of str) {
          if (char === "\r" || char === "\n") {
            input.off("data", onData);
            process.stderr.write("\n");
            resolve(value.trim());
            return;
          }
          if (char === "\u0003") {
            input.off("data", onData);
            process.stderr.write("\n");
            reject(new Error("Cancelled"));
            return;
          }
          if (char === "\u007f" || char === "\b") {
            value = value.slice(0, -1);
            continue;
          }
          if (char >= " ") {
            value += char;
          }
        }
      };
      input.on("data", onData);
    });
  } finally {
    input.setRawMode(Boolean(wasRaw));
    input.pause();
  }
}

async function readEnrollmentToken(useStdin: boolean): Promise<string> {
  let token: string;
  if (useStdin) {
    token = await readStdinToken();
  } else if (process.env.NEXUS_ENROLL_TOKEN?.trim()) {
    token = process.env.NEXUS_ENROLL_TOKEN.trim();
  } else {
    token = await readHiddenToken("Enrollment token (hidden): ");
  }
  if (!token || !token.startsWith("nxe_") || /\s/.test(token)) {
    throw new Error("Enrollment token must be a valid nxe_ token");
  }
  return token;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (!adminKey) {
    throw new Error("Set AGENTS_ADMIN_API_KEY (or SERVER_API_KEY) to an Agent Server administrator API key");
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      accept: "application/json",
      authorization: `Bearer ${adminKey}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  let payload: unknown;
  const text = await response.text();
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const error = (payload as { error?: { code?: string; message?: string } } | null)?.error;
    throw new Error(`${error?.code ?? `HTTP_${response.status}`}: ${error?.message ?? "Request failed"}`);
  }
  return payload as T;
}

async function main(): Promise<void> {
  const [command, ...raw] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") usage();
  if (command === "create") {
    const { values, booleans } = flags(raw);
    const cloudIssuer = values.get("--cloud-issuer");
    const cloudWorkspaceId = values.get("--cloud-workspace");
    const serverUrl = values.get("--server-url");
    const presetName = values.get("--preset");
    const presetPermissions: string[] = [];
    if (presetName !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(PAIRING_PERMISSION_PRESETS, presetName)) {
        throw new Error(
          `Invalid --preset "${presetName}". Expected one of: ${Object.keys(PAIRING_PERMISSION_PRESETS).join(", ")}`,
        );
      }
      presetPermissions.push(...PAIRING_PERMISSION_PRESETS[presetName as keyof typeof PAIRING_PERMISSION_PRESETS]);
    }
    const extraPermissions = (values.get("--permissions") ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    const permissions = [...new Set([...presetPermissions, ...extraPermissions])];
    if (!cloudIssuer || !cloudWorkspaceId || !serverUrl || permissions.length === 0) usage();
    const ttlRaw = values.get("--ttl-seconds");
    const ttlSeconds = ttlRaw === undefined ? undefined : Number(ttlRaw);
    if (ttlSeconds !== undefined && (!Number.isFinite(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 300)) {
      throw new Error("--ttl-seconds must be between 1 and 300");
    }
    output.write(
      [
        "Approve this exact Nexus pairing:",
        `  Cloud issuer:    ${cloudIssuer}`,
        `  Cloud workspace: ${cloudWorkspaceId}`,
        `  Server URL:      ${serverUrl}`,
        `  Product:         nexus`,
        `  Permissions:     ${permissions.join(", ")}`,
        `  Code TTL:        ${ttlSeconds ?? 300}s (single use)`,
        "",
      ].join("\n"),
    );
    if (!booleans.has("--yes")) {
      if (!input.isTTY) throw new Error("Refusing to create a pairing code without --yes in a non-interactive shell");
      const rl = createInterface({ input, output });
      const answer = (await rl.question("Create this single-use pairing code? [y/N] ")).trim().toLowerCase();
      rl.close();
      if (answer !== "y" && answer !== "yes") {
        output.write("Cancelled.\n");
        return;
      }
    }
    const result = await call<{
      code: string;
      expiresAt: string;
      serverId: string;
      pairing: { id: string; permissionCeiling: string[] };
    }>("POST", "/v1/pairing/requests", {
      cloudIssuer,
      cloudWorkspaceId,
      serverUrl,
      product: "nexus",
      permissions,
      ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
    });
    output.write(
      [
        "Pairing code (shown once, single use):",
        `  ${result.code}`,
        `Pairing ID: ${result.pairing.id}`,
        `Server ID:  ${result.serverId}`,
        `Expires:    ${result.expiresAt}`,
        `Permissions: ${result.pairing.permissionCeiling.join(", ")}`,
        "",
        "Enter this code in Nexus → Connections → Connect Agent Server before it expires.",
        "",
      ].join("\n"),
    );
    return;
  }
  if (command === "enroll") {
    const { values, booleans } = flags(raw);
    const cloudIssuer = values.get("--cloud-issuer");
    const serverOrigin = values.get("--server-url");
    const preset = values.get("--preset");
    const permissionsRaw = values.get("--permissions");
    const jsonMode = booleans.has("--json");
    const yes = booleans.has("--yes");
    if (!cloudIssuer) usage();
    if (preset !== undefined && permissionsRaw !== undefined) {
      throw new Error("Specify either --preset or --permissions, not both");
    }
    if (preset !== undefined && !Object.prototype.hasOwnProperty.call(PAIRING_PERMISSION_PRESETS, preset)) {
      throw new Error(
        `Invalid --preset "${preset}". Expected one of: ${Object.keys(PAIRING_PERMISSION_PRESETS).join(", ")}`,
      );
    }
    const permissions =
      permissionsRaw !== undefined
        ? permissionsRaw
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean)
        : undefined;
    if (permissionsRaw !== undefined && (!permissions || permissions.length === 0)) {
      throw new Error("--permissions must include at least one permission");
    }
    const token = await readEnrollmentToken(booleans.has("--token-stdin"));
    activeSecret = token;

    const inspected = await call<{
      enrollmentId: string;
      product: string;
      issuer: string;
      workspaceId: string;
      workspaceName: string;
      name: string;
      routingMode: string;
      expectedServerUrl: string | null;
      requestedPermissions: string[];
      expiresAt: string;
      approvalUrl: string;
      serverId: string;
      serverOrigin: string | null;
    }>("POST", "/v1/pairing/enroll", {
      cloudIssuer,
      token,
      inspectOnly: true,
      ...(serverOrigin ? { serverOrigin } : {}),
    });

    const summaryStream = jsonMode ? process.stderr : output;
    if (!jsonMode || !yes) {
      summaryStream.write(
        [
          "Enrollment request:",
          `  Product:         ${inspected.product}`,
          `  Cloud issuer:    ${inspected.issuer}`,
          `  Workspace:       ${inspected.workspaceName} (${inspected.workspaceId})`,
          `  Connection name: ${inspected.name}`,
          `  Routing mode:    ${inspected.routingMode}`,
          `  Server URL:      ${inspected.serverOrigin ?? inspected.expectedServerUrl ?? "(not configured; pass --server-url)"}`,
          `  Requested perms: ${inspected.requestedPermissions.join(", ")}`,
          `  Expires:         ${inspected.expiresAt}`,
          "",
        ].join("\n"),
      );
    }

    if (!yes) {
      if (!input.isTTY) {
        throw new Error("Refusing to approve enrollment without --yes in a non-interactive shell");
      }
      const rl = createInterface({ input, output: summaryStream });
      const answer = (await rl.question("Approve enrollment? [y/N] ")).trim().toLowerCase();
      rl.close();
      if (answer !== "y" && answer !== "yes") {
        summaryStream.write("Cancelled.\n");
        return;
      }
    }

    const claimed = await call<{
      enrollmentId: string;
      status: string;
      pairingId: string;
      serverId: string;
      serverOrigin: string;
      cloudIssuer: string;
      workspaceId: string;
      workspaceName: string;
      name: string;
      approvedPermissions: string[];
      approvalUrl: string;
      expiresAt: string;
      reused: boolean;
    }>("POST", "/v1/pairing/enroll", {
      cloudIssuer,
      token,
      ...(serverOrigin ? { serverOrigin } : {}),
      ...(preset ? { preset } : {}),
      ...(permissions ? { permissions } : {}),
    });

    if (jsonMode) {
      output.write(`${JSON.stringify(claimed, null, 2)}\n`);
      return;
    }
    output.write(
      [
        "Enrollment claimed (awaiting confirmation in Cloud):",
        `  Enrollment ID:   ${claimed.enrollmentId}`,
        `  Pairing ID:      ${claimed.pairingId}`,
        `  Workspace:       ${claimed.workspaceName} (${claimed.workspaceId})`,
        `  Server URL:      ${claimed.serverOrigin}`,
        `  Permissions:     ${claimed.approvedPermissions.join(", ")}`,
        `  Expires:         ${claimed.expiresAt}`,
        `  Approval URL:    ${claimed.approvalUrl}`,
        "",
        "Open the approval URL in Nexus Cloud to finish connecting this server.",
        "",
      ].join("\n"),
    );
    return;
  }
  if (command === "list") {
    const result = await call<{ pairings: unknown[] }>("GET", "/v1/pairing");
    output.write(`${JSON.stringify(result.pairings, null, 2)}\n`);
    return;
  }
  if (command === "revoke") {
    const pairingId = raw[0];
    if (!pairingId) usage();
    const result = await call<{ ok: true; pairingId: string }>(
      "POST",
      `/v1/pairing/${encodeURIComponent(pairingId)}/revoke`,
      {},
    );
    output.write(`Revoked ${result.pairingId}\n`);
    return;
  }
  if (command === "rotate-key") {
    const result = await call<{ kid: string; serverId: string }>("POST", "/v1/pairing/key/rotate", {});
    output.write(`Rotated Agent Server signing key. Server ID ${result.serverId}, kid ${result.kid}\n`);
    return;
  }
  usage();
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${scrubSecret(message)}\n`);
  process.exitCode = 1;
});
