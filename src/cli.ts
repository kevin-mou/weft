#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { gateway } from "./phase1/gateway.js";
import { worker } from "./phase1/worker.js";

async function main() {
  const [mode, workspaceArg, ...rest] = process.argv.slice(2);
  if (!["gateway", "worker"].includes(mode) || !workspaceArg || rest.length) {
    throw new Error("Usage: weft <gateway|worker> <workspace>");
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const workspace = realpathSync(execFileSync("/usr/bin/git", ["-C", workspaceArg, "rev-parse", "--show-toplevel"], {
    env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
  }).trim());
  const state = path.join(os.homedir(), ".weft", createHash("sha256").update(workspace).digest("hex"));
  if (mode === "gateway") return gateway(workspace, state);
  const timeoutMs = Number(process.env.WEFT_REVIEW_TIMEOUT_MS ?? 120_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3_600_000) {
    throw new Error("WEFT_REVIEW_TIMEOUT_MS must be between 1000 and 3600000");
  }
  await worker(workspace, state, timeoutMs);
}

main().catch((error: unknown) => {
  process.stderr.write(`weft: ${error instanceof Error ? error.message : "unexpected failure"}\n`);
  process.exitCode = 1;
});
