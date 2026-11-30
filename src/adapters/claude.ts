import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runProcess, type RunProcessResult } from "./spawn.js";
import { whitelistEnv } from "./env.js";
import { resolveCommand } from "./exec.js";
import { wrapWithSeatbelt } from "./seatbelt.js";

export const DEFAULT_CLAUDE_BIN = process.env.WEFT_CLAUDE_BIN ?? "claude";

const PROVIDER_ENV_RE = /^ANTHROPIC_(BASE_URL|AUTH_TOKEN|API_KEY|MODEL|DEFAULT_[A-Z0-9_]+)$/;

export interface ClaudeProviderConfig {
  settingsPath: string;
  env: Record<string, string>;
  baseUrlHost?: string;
  /** Alias-to-provider-model mapping declared by cc-switch (e.g. sonnet → deepseek). */
  modelMap: Record<string, string>;
}

/** Audit-safe provider summary: route metadata only, never the token. */
export interface ClaudeProviderRoute {
  source: "cc-switch";
  settings_path: string;
  base_url_host?: string;
  model_map: Record<string, string>;
}

export function providerRoute(config: ClaudeProviderConfig): ClaudeProviderRoute {
  return {
    source: "cc-switch",
    settings_path: config.settingsPath,
    base_url_host: config.baseUrlHost,
    model_map: config.modelMap,
  };
}

/**
 * cc-switch routes Claude Code to a third-party provider by writing ANTHROPIC_*
 * variables into ~/.claude/settings.json. Only that allowlisted subset is
 * forwarded to the review child; no token is written to disk by Weft.
 */
export function loadClaudeProviderConfig(
  settingsPath = process.env.WEFT_CLAUDE_PROVIDER_SETTINGS ??
    path.join(os.homedir(), ".claude", "settings.json"),
): ClaudeProviderConfig | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const env = (parsed as Record<string, unknown>).env;
  if (!env || typeof env !== "object") return undefined;

  const providerEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (typeof value === "string" && PROVIDER_ENV_RE.test(key)) providerEnv[key] = value;
  }
  if (Object.keys(providerEnv).length === 0) return undefined;

  let baseUrlHost: string | undefined;
  try {
    baseUrlHost = new URL(providerEnv.ANTHROPIC_BASE_URL ?? "").host;
  } catch {
    // Base URL missing or malformed; the call attempt will surface the error.
  }
  const modelMap: Record<string, string> = {};
  for (const [key, value] of Object.entries(providerEnv)) {
    if (key.endsWith("_MODEL_NAME")) modelMap[key] = value;
  }
  return { settingsPath, env: providerEnv, baseUrlHost, modelMap };
}

export type IdentitySource = "exec_metadata" | "declared_unverified";

export interface AdapterIdentity {
  executable: string;
  version?: string;
  model?: string;
  source: IdentitySource;
  raw?: Record<string, unknown>;
}

export interface ClaudeRunOptions {
  prompt: string;
  promptOnStdin?: boolean;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  cleanupDir?: string;
  onStart?: (pgid: number) => void;
  bin?: string;
  model?: string;
  schema?: object;
  tools?: string;
  restricted?: boolean;
  safeMode?: boolean;
  /** Outer macOS Seatbelt profile applied to the whole adapter process tree. */
  seatbeltProfile?: string;
  /** Disable cc-switch provider env loading (isolation experiments only). */
  useProvider?: boolean;
  providerSettingsPath?: string;
  extraEnv?: Record<string, string>;
}

export interface ClaudeRun {
  result: RunProcessResult;
  output: string;
  json?: Record<string, unknown>;
  identity: AdapterIdentity;
  provider?: ClaudeProviderRoute;
}

export function buildClaudeArgs(options: ClaudeRunOptions): string[] {
  const args = [
    "-p",
    "--output-format",
    "json",
    "--no-session-persistence",
    "--permission-prompts",
    "none",
    "--strict-mcp-config",
    "--tools",
    options.tools ?? "",
  ];
  if (options.safeMode !== false) args.push("--safe-mode");
  if (options.restricted !== false) args.push("--restricted");
  if (options.model) args.push("--model", options.model);
  if (options.schema) args.push("--json-schema", JSON.stringify(options.schema));
  if (!options.promptOnStdin) args.push(options.prompt);
  return args;
}

export async function runClaude(options: ClaudeRunOptions): Promise<ClaudeRun> {
  const bin = resolveCommand(options.bin ?? DEFAULT_CLAUDE_BIN);
  const baseArgs = buildClaudeArgs(options);
  const launched = options.seatbeltProfile
    ? wrapWithSeatbelt(options.seatbeltProfile, bin, baseArgs)
    : { command: bin, args: baseArgs };
  const provider =
    options.useProvider === false
      ? undefined
      : loadClaudeProviderConfig(options.providerSettingsPath);

  const result = await runProcess({
    command: launched.command,
    args: launched.args,
    cwd: options.cwd,
    env: whitelistEnv({ ...(provider?.env ?? {}), ...options.extraEnv }),
    timeoutMs: options.timeoutMs,
    stdin: options.promptOnStdin ? options.prompt : undefined,
    signal: options.signal,
    cleanupDir: options.cleanupDir,
    onStart: options.onStart,
  });

  let json: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    if (parsed && typeof parsed === "object") json = parsed as Record<string, unknown>;
  } catch {
    // Not machine-readable output.
  }

  const output = typeof json?.result === "string" ? (json.result as string) : result.stdout;
  return {
    result, output, json,
    identity: extractIdentity(bin, json),
    provider: provider ? providerRoute(provider) : undefined,
  };
}

function extractIdentity(executable: string, json?: Record<string, unknown>): AdapterIdentity {
  if (!json) return { executable, source: "declared_unverified" };

  const usage = json.modelUsage;
  if (usage && typeof usage === "object") {
    const models = Object.keys(usage as Record<string, unknown>);
    if (models.length > 0) {
      return { executable, model: models[0], source: "exec_metadata", raw: usage as Record<string, unknown> };
    }
  }

  if (typeof json.model === "string") {
    return { executable, model: json.model, source: "exec_metadata" };
  }

  return { executable, source: "declared_unverified", raw: { keys: Object.keys(json) } };
}
