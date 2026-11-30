import { readFileSync } from "node:fs";
import { runProcess, type RunProcessResult } from "./spawn.js";
import { whitelistEnv } from "./env.js";
import { resolveCommand } from "./exec.js";
import { wrapWithSeatbelt } from "./seatbelt.js";
import type { AdapterIdentity } from "./claude.js";

export const DEFAULT_CODEX_BIN =
  process.env.WEFT_CODEX_BIN ??
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";

export interface CodexRunOptions {
  prompt: string;
  promptOnStdin?: boolean;
  cwd: string;
  codexHome: string;
  lastMessagePath: string;
  timeoutMs: number;
  signal?: AbortSignal;
  cleanupDir?: string;
  onStart?: (pgid: number) => void;
  bin?: string;
  schemaPath?: string;
  sandbox?: "read-only" | "workspace-write";
  /** Emit JSONL events on stdout. Model identity is only in the plain banner. */
  jsonMode?: boolean;
  /** Outer macOS Seatbelt profile applied to the whole adapter process tree. */
  seatbeltProfile?: string;
  extraEnv?: Record<string, string>;
}

export interface CodexRun {
  result: RunProcessResult;
  output: string;
  identity: AdapterIdentity;
}

export function buildCodexArgs(options: CodexRunOptions): string[] {
  const args = [
    "exec",
    "--skip-git-repo-check",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--sandbox",
    options.sandbox ?? "read-only",
    "-C",
    options.cwd,
  ];
  if (options.jsonMode !== false) args.push("--json");
  if (options.schemaPath) args.push("--output-schema", options.schemaPath);
  args.push("-o", options.lastMessagePath, options.promptOnStdin ? "-" : options.prompt);
  return args;
}

export async function runCodex(options: CodexRunOptions): Promise<CodexRun> {
  const bin = resolveCommand(options.bin ?? DEFAULT_CODEX_BIN);
  const baseArgs = buildCodexArgs(options);
  const launched = options.seatbeltProfile
    ? wrapWithSeatbelt(options.seatbeltProfile, bin, baseArgs)
    : { command: bin, args: baseArgs };

  const result = await runProcess({
    command: launched.command,
    args: launched.args,
    cwd: options.cwd,
    env: whitelistEnv({ CODEX_HOME: options.codexHome, ...options.extraEnv }),
    timeoutMs: options.timeoutMs,
    stdin: options.promptOnStdin ? options.prompt : undefined,
    signal: options.signal,
    cleanupDir: options.cleanupDir,
    onStart: options.onStart,
  });

  let output = "";
  try {
    output = readFileSync(options.lastMessagePath, "utf8");
  } catch {
    // No last-message file; fall back to stdout below.
  }
  if (!output.trim()) output = result.stdout;

  return { result, output, identity: extractIdentity(bin, result.stdout, result.stderr, options.jsonMode === false) };
}

function extractIdentity(executable: string, stdout: string, stderr: string, plainMode: boolean): AdapterIdentity {
  if (plainMode) {
    // The plain CLI emits a startup banner before review or diagnostics output.
    const banner = /^(?:Reading additional input from stdin\.\.\.\r?\n)?OpenAI Codex v[^\r\n]+\r?\n-+\r?\nworkdir: [^\r\n]+\r?\nmodel: ([A-Za-z0-9._-]+)\r?\n/.exec(stderr);
    if (banner) return { executable, model: banner[1], source: "exec_metadata" };
  } else {
    for (const line of stdout.split("\n")) {
      try {
        const event = JSON.parse(line) as Record<string, unknown> | null;
        if (event && (event.type === "thread.started" || event.type === "turn.started") &&
            typeof event.model === "string" && /^[A-Za-z0-9._-]+$/.test(event.model)) {
          return { executable, model: event.model, source: "exec_metadata" };
        }
      } catch {
        // Not a JSON event line.
      }
    }
  }
  return { executable, source: "declared_unverified" };
}
