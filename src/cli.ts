#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { goalGateway } from "./goals/gateway.js";
import { gateway } from "./gateway.js";
import { Queue } from "./core/queue.js";
import { worker } from "./core/worker.js";
import { checkSummary, parseCheckArgs, runCheck } from "./ci/index.js";
import { isV1Command, runV1 } from "./v1/commands.js";

const PROFILE_MODES = ["profiles", "profile-upsert", "profile-delete"];

async function main() {
  const [mode, workspaceArg, ...rest] = process.argv.slice(2);
  if (isV1Command(mode)) {
    process.exitCode = await runV1(process.argv.slice(2));
    return;
  }
  if (mode === "goals") {
    if (rest.length || (workspaceArg && !["--channel", "--chatgpt"].includes(workspaceArg))) {
      throw new Error("Usage: weft goals [--channel|--chatgpt]");
    }
    return goalGateway(workspaceArg === "--channel" ? "channel" : workspaceArg === "--chatgpt" ? "chatgpt" : "local");
  }
  const allowsOptions = mode === "check" || PROFILE_MODES.includes(mode);
  if (!["gateway", "worker", "check", ...PROFILE_MODES].includes(mode) || !workspaceArg || (!allowsOptions && rest.length)) {
    throw new Error("Usage: weft goals [--channel|--chatgpt] | weft <gateway|worker> <workspace> | weft check <workspace> [options] | weft <profiles|profile-upsert|profile-delete> <workspace> [options]");
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const workspace = realpathSync(execFileSync("/usr/bin/git", ["-C", workspaceArg, "rev-parse", "--show-toplevel"], {
    env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
  }).trim());
  const state = path.join(os.homedir(), ".weft", createHash("sha256").update(workspace).digest("hex"));
  if (PROFILE_MODES.includes(mode)) {
    const queue = new Queue(state, workspace);
    try {
      if (mode === "profiles") {
        if (rest.length > 1 || (rest.length === 1 && rest[0] !== "--json")) {
          throw new Error("Usage: weft profiles <workspace> [--json]");
        }
        const profiles = queue.listProfiles();
        if (rest[0] === "--json") {
          process.stdout.write(JSON.stringify({ profiles }, null, 2) + "\n");
        } else {
          for (const profile of profiles) {
            process.stdout.write(`${profile.id}\t${profile.version}\t${profile.source}\t${profile.criteria.map((criterion) => criterion.id).join(",")}\n`);
          }
        }
      } else if (mode === "profile-upsert") {
        if (rest.length !== 2 || rest[0] !== "--file") {
          throw new Error("Usage: weft profile-upsert <workspace> --file <profile.json>");
        }
        const request = JSON.parse(readFileSync(path.resolve(rest[1]), "utf8"));
        process.stdout.write(JSON.stringify(queue.upsertProfile(request), null, 2) + "\n");
      } else {
        if (rest.length !== 2 || rest[0] !== "--id") {
          throw new Error("Usage: weft profile-delete <workspace> --id <profile_id>");
        }
        process.stdout.write(JSON.stringify(queue.deleteProfile({ profile_id: rest[1] }), null, 2) + "\n");
      }
    } finally {
      queue.close();
    }
    return;
  }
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
