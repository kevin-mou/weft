import { realpathSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { artifactSchema, diffArtifact, type Evidence } from "../phase1/contract.js";
import { resolveCommand } from "../adapters/exec.js";
import { whitelistEnv } from "../adapters/env.js";
import { runProcess } from "../adapters/spawn.js";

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

export async function runEvidence(workspace: string, request: EvidenceExecution): Promise<Evidence> {
  if (process.env.WEFT_ALLOW_EVIDENCE_EXEC !== "1") {
    throw new Error("Evidence execution is disabled; set WEFT_ALLOW_EVIDENCE_EXEC=1");
  }
  const root = realpathSync(workspace);
  const cwd = realpathSync(path.resolve(root, request.cwd ?? "."));
  if (cwd !== root && !cwd.startsWith(root + path.sep)) {
    throw new Error("Evidence cwd must stay inside the workspace");
  }
  const frozen = diffArtifact(workspace, request.artifact);
  const result = await runProcess({
    command: resolveCommand(request.command[0]),
    args: request.command.slice(1),
    cwd,
    env: whitelistEnv({ TMPDIR: process.env.TMPDIR ?? "/tmp" }),
    timeoutMs: request.timeout_ms,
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
}
