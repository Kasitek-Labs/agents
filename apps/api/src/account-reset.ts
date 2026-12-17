import { AccountError, resetAccountPassword } from "../../../packages/core/src/accounts.js";
import type { Database } from "../../../packages/db/src/db.js";

export class AccountResetCliError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AccountResetCliError";
  }
}

export interface AccountResetArgs {
  help: true;
}

export interface AccountResetRunArgs {
  help?: false;
  email: string;
  tenantId?: string;
  passwordStdin: boolean;
}

export type ParsedAccountResetArgs = AccountResetArgs | AccountResetRunArgs;

export const ACCOUNT_RESET_USAGE = `Usage: pnpm account:reset-password --email <email> [--tenant <id>] [--password-stdin]

Reset a local account password and revoke its browser sessions and ui-login keys.
Programmatic and OAuth API keys are not revoked.

Options:
  --email <email>      Account email to reset (required)
  --tenant <id>        Tenant id (defaults to SERVER_TENANT_ID)
  --password-stdin     Read one password line from stdin instead of prompting on a TTY
  --help               Show this help

Passwords are never accepted as command-line arguments.
Exit codes: 0 success, 1 unexpected/database error, 2 invalid input/password, 3 account not found.`;

function optionValue(argv: readonly string[], index: number, name: string): { value: string; next: number } {
  const current = argv[index]!;
  if (current.startsWith(`${name}=`)) {
    return { value: current.slice(name.length + 1), next: index + 1 };
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new AccountResetCliError("INVALID_ARGUMENT", `${name} requires a value`);
  }
  return { value, next: index + 2 };
}

export function parseAccountResetArgs(argv: readonly string[]): ParsedAccountResetArgs {
  let email = "";
  let tenantId: string | undefined;
  let passwordStdin = false;
  let help = false;
  for (let index = 0; index < argv.length; ) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      index += 1;
      continue;
    }
    if (arg === "--password-stdin") {
      passwordStdin = true;
      index += 1;
      continue;
    }
    if (arg === "--password" || arg.startsWith("--password=")) {
      throw new AccountResetCliError(
        "PASSWORD_ARGUMENT_FORBIDDEN",
        "Passwords are not accepted on the command line; use --password-stdin or the interactive prompt",
      );
    }
    if (arg === "--email" || arg.startsWith("--email=")) {
      const parsed = optionValue(argv, index, "--email");
      email = parsed.value.trim();
      index = parsed.next;
      continue;
    }
    if (arg === "--tenant" || arg.startsWith("--tenant=")) {
      const parsed = optionValue(argv, index, "--tenant");
      tenantId = parsed.value.trim();
      index = parsed.next;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new AccountResetCliError("INVALID_ARGUMENT", `Unknown option: ${arg.split("=")[0]}`);
    }
    throw new AccountResetCliError("INVALID_ARGUMENT", "Unexpected positional argument");
  }
  if (help) return { help: true };
  if (!email) throw new AccountResetCliError("INVALID_ARGUMENT", "--email is required");
  if (tenantId !== undefined && !tenantId) {
    throw new AccountResetCliError("INVALID_ARGUMENT", "--tenant must not be empty");
  }
  return {
    help: false,
    email,
    ...(tenantId ? { tenantId } : {}),
    passwordStdin,
  };
}

async function readAllStdin(stdin: NodeJS.ReadableStream): Promise<string> {
  let data = "";
  for await (const chunk of stdin) {
    data += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
  }
  return data;
}

export async function readPasswordFromStdin(stdin: NodeJS.ReadableStream): Promise<string> {
  const input = await readAllStdin(stdin);
  const newline = input.indexOf("\n");
  const line = newline >= 0 ? input.slice(0, newline) : input;
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/**
 * Read one line from a TTY without echoing characters to the terminal.
 * Intended for password entry only.
 */
export async function readHiddenLine(
  prompt: string,
  input: NodeJS.ReadStream = process.stdin,
  output: NodeJS.WriteStream = process.stderr,
): Promise<string> {
  if (typeof input.setRawMode !== "function") {
    throw new AccountResetCliError(
      "PASSWORD_REQUIRED",
      "Interactive password input requires a TTY; use --password-stdin",
    );
  }
  const wasRaw = input.isRaw ?? false;
  return new Promise<string>((resolve, reject) => {
    let value = "";
    let settled = false;
    const restore = () => {
      input.off("data", onData);
      input.setRawMode?.(wasRaw);
      input.pause();
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      restore();
      output.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const character of text) {
        if (character === "\u0003") {
          finish(new AccountResetCliError("CANCELLED", "Password entry cancelled"));
          return;
        }
        if (character === "\r" || character === "\n") {
          finish();
          return;
        }
        if (character === "\u007f" || character === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        if (character === "\u0015") {
          value = "";
          continue;
        }
        if (character === "\u0004") {
          finish();
          return;
        }
        if (character >= " ") value += character;
      }
    };
    output.write(prompt);
    input.setRawMode?.(true);
    input.resume();
    input.on("data", onData);
  });
}

export interface AccountResetCliOptions {
  argv: readonly string[];
  getDatabase: () => { db: Database; tenantId: string } | Promise<{ db: Database; tenantId: string }>;
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  readSecret?: (prompt: string) => Promise<string>;
}

function writeJson(stream: Pick<NodeJS.WriteStream, "write">, value: unknown): void {
  stream.write(`${JSON.stringify(value)}\n`);
}

export async function runAccountResetCli(options: AccountResetCliOptions): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const stdin = options.stdin ?? process.stdin;
  const readSecret =
    options.readSecret ??
    ((prompt: string) => readHiddenLine(prompt, stdin as NodeJS.ReadStream, stderr as NodeJS.WriteStream));
  try {
    const parsed = parseAccountResetArgs(options.argv);
    if (parsed.help) {
      stdout.write(`${ACCOUNT_RESET_USAGE}\n`);
      return 0;
    }
    const context = await options.getDatabase();
    const tenantId = parsed.tenantId ?? context.tenantId;
    let newPassword: string;
    if (parsed.passwordStdin) {
      if (stdin.isTTY) {
        newPassword = await readSecret("New password: ");
      } else {
        newPassword = await readPasswordFromStdin(stdin);
      }
    } else {
      if (!stdin.isTTY) {
        throw new AccountResetCliError(
          "PASSWORD_REQUIRED",
          "Interactive password input requires a TTY; use --password-stdin for scripted recovery",
        );
      }
      const first = await readSecret("New password: ");
      const second = await readSecret("Confirm new password: ");
      if (first !== second) {
        throw new AccountResetCliError("PASSWORD_MISMATCH", "Passwords did not match");
      }
      newPassword = first;
    }
    if (!newPassword) {
      throw new AccountResetCliError("INVALID_PASSWORD", "Password must not be empty");
    }
    const result = await resetAccountPassword(context.db, {
      tenantId,
      email: parsed.email,
      newPassword,
    });
    writeJson(stdout, {
      ok: true,
      tenantId: result.tenantId,
      email: result.email,
      principalId: result.principalId,
      status: result.status,
      revokedUiSessions: result.revokedSessions,
      revokedUiLoginKeys: result.revokedLoginKeys,
    });
    return 0;
  } catch (error) {
    if (error instanceof AccountError) {
      const exitCode = error.code === "ACCOUNT_NOT_FOUND" || error.code === "ACCOUNT_AMBIGUOUS" ? 3 : 2;
      writeJson(stderr, { error: { code: error.code, message: error.message } });
      return exitCode;
    }
    if (error instanceof AccountResetCliError) {
      writeJson(stderr, { error: { code: error.code, message: error.message } });
      return 2;
    }
    writeJson(stderr, {
      error: {
        code: "ACCOUNT_RESET_FAILED",
        message: "Password reset failed due to an unexpected or database error",
      },
    });
    return 1;
  }
}
