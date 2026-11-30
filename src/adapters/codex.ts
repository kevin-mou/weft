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
  cwd: string;
  codexHome: string;
  lastMessagePath: string;
  timeoutMs: number;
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
  args.push("-o", options.lastMessagePath, options.prompt);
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
  });

  let output = "";
  try {
    output = readFileSync(options.lastMessagePath, "utf8");
  } catch {
    // No last-message file; fall back to stdout below.
  }
  if (!output.trim()) output = result.stdout;

  return { result, output, identity: extractIdentity(bin, result.stdout, result.stderr) };
}

function extractIdentity(executable: string, stdout: string, stderr: string): AdapterIdentity {
  const text = `${stdout}\n${stderr}`;
  const bannerModel = text.match(/model:\s*([A-Za-z0-9._-]+)/);
  if (bannerModel) {
    return { executable, model: bannerModel[1], source: "exec_metadata" };
  }

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const event: unknown = JSON.parse(trimmed);
      const model = findModel(event);
      if (model) return { executable, model, source: "exec_metadata", raw: event as Record<string, unknown> };
    } catch {
      // Not a JSON event line.
    }
  }

  return { executable, source: "declared_unverified" };
}

function findModel(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.model === "string" && record.model.length > 0) return record.model;
  for (const child of Object.values(record)) {
    const found = findModel(child);
    if (found) return found;
  }
  return undefined;
}
