import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { artifactSchema, diffArtifact, type Evidence } from "../contracts/review.js";
import { resolveCommand } from "../adapters/exec.js";
import { whitelistEnv } from "../adapters/env.js";
import { runProcess } from "../adapters/spawn.js";
import { SANDBOX_EXEC } from "../adapters/seatbelt.js";

const commandFields = {
  command: z.array(z.string().min(1).max(2000)).min(1).max(32),
  cwd: z.string().min(1).max(1000).optional(),
  timeout_ms: z.number().int().min(100).max(600_000).default(120_000),
  type: z.string().min(1).max(100).optional(),
};

export const evidenceCommandSchema = z.strictObject(commandFields);

export const evidenceExecutionSchema = z.strictObject({
  artifact: artifactSchema,
  ...commandFields,
});

export type EvidenceExecution = z.infer<typeof evidenceExecutionSchema>;

export function evidenceSandboxSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin";
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function sandboxProfile(root: string, temp: string, bin: string, source: string): string {
  const home = realpathSync(os.userInfo().homedir);
  return [
    "(version 1)",
    "(allow default)",
    `(deny file-read* (require-all (subpath ${quote(home)}) (require-not (subpath ${quote(root)})) (require-not (subpath ${quote(temp)})) (require-not (literal ${quote(bin)}))))`,
    `(deny file-write* (require-all (require-not (subpath ${quote(root)})) (require-not (subpath ${quote(temp)})) (require-not (literal "/dev/null"))))`,
    `(deny file-read* (subpath ${quote(source)}))`,
    "(deny network*)",
  ].join("\n") + "\n";
}

export async function runEvidence(workspace: string, request: EvidenceExecution): Promise<Evidence> {
  if (process.env.WEFT_ALLOW_EVIDENCE_EXEC !== "1") {
    throw new Error("Evidence execution is disabled; set WEFT_ALLOW_EVIDENCE_EXEC=1");
  }
  const source = realpathSync(workspace);
  const frozen = diffArtifact(source, request.artifact);
  const sandboxed = process.env.WEFT_EVIDENCE_SANDBOX === "1";
  if (sandboxed && !evidenceSandboxSupported()) {
    throw new Error("Evidence sandbox is only available on macOS");
  }
  const temp = mkdtempSync(path.join(realpathSync(os.tmpdir()), "weft-evidence-"));
  try {
    const root = path.join(temp, "snapshot");
    mkdirSync(root);
    const envForGit = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    Object.assign(envForGit, {
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1",
    });
    const git = (...args: string[]) => execFileSync("/usr/bin/git", [
      "-C", root, "-c", "core.hooksPath=/dev/null", ...args,
    ], { env: envForGit, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
    const target = request.artifact.target_revision;
    git("init", "--quiet", "--object-format=" + (target.length === 64 ? "sha256" : "sha1"));
    git("fetch", "--quiet", "--depth=1", "--no-tags", "--no-recurse-submodules", "--", source, target);
    git("checkout", "--quiet", "--detach", target);
    const candidate = path.resolve(root, request.cwd ?? ".");
    if (candidate !== root && !candidate.startsWith(root + path.sep)) {
      throw new Error("Evidence cwd must stay inside the snapshot workspace");
    }
    const cwd = realpathSync(candidate);
    if (cwd !== root && !cwd.startsWith(root + path.sep)) {
      throw new Error("Evidence cwd must stay inside the snapshot workspace");
    }
    const requestedBin = request.command[0];
    const bin = requestedBin.includes("/") ? path.resolve(cwd, requestedBin) : resolveCommand(requestedBin);
    let command = bin;
    let args = request.command.slice(1);
    let env = whitelistEnv({ TMPDIR: temp });
    if (sandboxed) {
      const home = path.join(temp, "home");
      mkdirSync(home);
      const profile = path.join(temp, "evidence.sbpl");
      writeFileSync(profile, sandboxProfile(root, temp, bin, source));
      command = SANDBOX_EXEC;
      args = ["-f", profile, bin, ...args];
      env = whitelistEnv({ HOME: home, TMPDIR: temp });
    }
    const result = await runProcess({
      command,
      args,
      cwd,
      env,
      timeoutMs: request.timeout_ms,
      cleanupDir: temp,
      killGroupOnClose: true,
    });
    const status: Evidence["status"] = result.error || !result.groupGone
      ? "error"
      : result.timedOut ? "error" : result.exitCode === 0 ? "pass" : "fail";
    const details = [
      `exit=${result.exitCode ?? "null"} signal=${result.signal ?? "none"} duration_ms=${result.durationMs}`,
      result.error ? `error=${result.error}` : "",
      result.stdout ? `stdout:\n${result.stdout.slice(-2000)}` : "",
      result.stderr ? `stderr:\n${result.stderr.slice(-2000)}` : "",
    ].filter(Boolean).join("\n").slice(0, 4000);
    return {
      type: request.type ?? path.basename(request.command[0]).slice(0, 100),
      status,
      tool: request.command[0].slice(0, 200),
      version: "unknown",
      artifact_digest: frozen.content_digest,
      executed_at: new Date().toISOString(),
      details,
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
