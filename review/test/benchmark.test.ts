import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { diffArtifact, freeze, normalizeResult, submitSchema, type PreviousFinding } from "../../src/contracts/review.js";
import { Queue, workerLock } from "../../src/core/queue.js";
import { reviewProfile } from "../../src/review/runner.js";
import { runProcess } from "../../src/adapters/spawn.js";
import { aggregate, type StoredResult } from "../../src/review/aggregate.js";
import { decide } from "../../src/review/policy.js";
import { normalizeProposalResult } from "../../src/proposals/index.js";
import { checkExitCode, parseCheckArgs } from "../../src/ci/index.js";
import { evidenceSandboxSupported, runEvidence } from "../../src/evidence/index.js";
import { cases } from "../benchmark/cases.js";
import { cleanupFixtures, fixture } from "./support.js";

afterEach(cleanupFixtures);

test("benchmark cases preserve their base and target oracles", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "weft-bench-"));
  try {
    for (const sample of cases) {
      const dir = path.join(root, sample.id);
      mkdirSync(dir);
      const file = path.join(dir, "case.mjs");
      const checkFile = path.join(dir, "check.mjs");
      const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-C", dir, ...args], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      git("init", "-q");
      git("config", "user.email", "bench@example.invalid");
      git("config", "user.name", "Weft Benchmark");
      writeFileSync(checkFile, `import { ${sample.entry} } from ${JSON.stringify(pathToFileURL(file).href)};
process.stdout.write(String(Boolean(${sample.check})));\n`);
      const check = () => execFileSync(process.execPath, [checkFile], { encoding: "utf8" }).trim() === "true";
      writeFileSync(file, sample.base + "\n");
      git("add", "case.mjs");
      git("commit", "-qm", "base");
      expect(check(), `${sample.id} base`).toBe(true);
      writeFileSync(file, sample.target + "\n");
      git("commit", "-qam", "target");
      expect(check(), `${sample.id} target`).toBe(sample.targetMeetsRequirement);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(!process.env.WEFT_LIVE_REVIEW)("live benchmark comparison covers every case", () => {
  const tsx = path.resolve("node_modules/tsx/dist/cli.mjs");
  const run = spawnSync(process.execPath, [tsx, "review/benchmark/compare.ts"], {
    cwd: process.cwd(), env: { ...process.env }, encoding: "utf8",
    timeout: 580_000, maxBuffer: 16 * 1024 * 1024,
  });
  expect(run.error).toBeUndefined();
  expect(run.status, run.stderr).toBe(0);
  const lines = run.stdout.trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { status: string });
  expect(lines).toHaveLength(cases.length * 2);
  expect(lines.every((line) => line.status === "succeeded")).toBe(true);
}, 600_000);

