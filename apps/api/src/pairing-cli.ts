#!/usr/bin/env node
/**
 * Agent Server administrator CLI for Nexus secure pairing.
 *
 * Usage:
 *   pnpm pairing create --cloud-issuer <https-origin> --cloud-workspace <id> \
 *     --server-url <this-server-origin> (--preset <full|operator|readonly> | --permissions <csv>) [--ttl-seconds 300] [--yes]
 *   pnpm pairing list
 *   pnpm pairing revoke <pairingId>
 *   pnpm pairing rotate-key
 *
 * The CLI authenticates to the local Agent Server with an administrator API
 * key (AGENTS_ADMIN_API_KEY or SERVER_API_KEY). Pairing codes are printed once
 * and never stored in plaintext.
 */
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { PAIRING_PERMISSION_PRESETS } from "../../../packages/core/src/nexus-pairing.js";

const baseUrl = (process.env.AGENTS_API_URL ?? process.env.NEXUS_LOCAL_URL ?? "http://127.0.0.1:3100").replace(/\/+$/, "");
const adminKey = process.env.AGENTS_ADMIN_API_KEY ?? process.env.SERVER_API_KEY ?? "";

function usage(): never {
  process.stderr.write(
    [
      "Usage:",
      "  pairing create --cloud-issuer <url> --cloud-workspace <id> --server-url <origin> (--preset <full|operator|readonly> | --permissions <csv>) [--ttl-seconds <1-300>] [--yes]",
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
    if (arg === "--yes") {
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
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
