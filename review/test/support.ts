import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { submitSchema } from "../../src/contracts/review.js";

const temps: string[] = [];

export function fixture() {
  const temp = mkdtempSync(path.join(os.tmpdir(), "weft-test-"));
  temps.push(temp);
  const workspace = path.join(temp, "repo");
  const home = path.join(temp, "home");
  mkdirSync(workspace);
  mkdirSync(home);
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-C", workspace, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Weft Test");
  writeFileSync(path.join(workspace, "example.txt"), "before\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(path.join(workspace, "example.txt"), "after\n");
  git("commit", "-qam", "target");
  return {
    workspace,
    home,
    state: path.join(temp, "state"),
    request: submitSchema.parse({
      action: "review", review_mode: "cross_review", generator: "claude", members: ["codex"],
      artifact: { type: "git_diff", base_revision: base, target_revision: git("rev-parse", "HEAD") },
      idempotency_key: "request",
    }),
  };
}

export function cleanupFixtures() {
  for (const temp of temps.splice(0)) rmSync(temp, { recursive: true, force: true });
}
