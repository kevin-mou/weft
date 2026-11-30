#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { gateway } from "./phase1/gateway.js";
import { worker } from "./phase1/worker.js";
import { checkSummary, parseCheckArgs, runCheck } from "./phase3/ci.js";

async function main() {
  const [mode, workspaceArg, ...rest] = process.argv.slice(2);
  if (!["gateway", "worker", "check"].includes(mode) || !workspaceArg || (mode !== "check" && rest.length)) {
    throw new Error("Usage: weft <gateway|worker> <workspace> | weft check <workspace> [options]");
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const workspace = realpathSync(execFileSync("/usr/bin/git", ["-C", workspaceArg, "rev-parse", "--show-toplevel"], {
    env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
  }).trim());
  const state = path.join(os.homedir(), ".weft", createHash("sha256").update(workspace).digest("hex"));
  if (mode === "gateway") return gateway(workspace, state);
  if (mode === "check") {
    try {
      const options = parseCheckArgs(rest);
      const result = await runCheck(workspace, state, options);
      if (options.json) {
        process.stdout.write(JSON.stringify(result.record, null, 2) + "\n");
      } else {
        const summary = checkSummary(result.record);
        const decision = summary.final_decision ?? summary.decision ?? "none";
        process.stdout.write(`weft check: ${String(summary.status)} decision=${decision} review_id=${String(summary.review_id)}\n`);
      }
      process.exitCode = result.exitCode;
    } catch (error) {
      process.stderr.write(`weft: ${error instanceof Error ? error.message : "unexpected failure"}\n`);
      process.exitCode = 4;
    }
    return;
  }
  const timeoutMs = Number(process.env.WEFT_REVIEW_TIMEOUT_MS ?? 120_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3_600_000) {
    throw new Error("WEFT_REVIEW_TIMEOUT_MS must be between 1000 and 3600000");
  }
  await worker(workspace, state, timeoutMs);
}

main().catch((error: unknown) => {
  process.stderr.write(`weft: ${error instanceof Error ? error.message : "unexpected failure"}\n`);
  process.exitCode = process.argv[2] === "check" ? 4 : 1;
});
