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

test.skipIf(!process.env.WEFT_LIVE_REVIEW)("live adapters run both directions after first gateway disconnects", async () => {
  const { workspace, home, request } = fixture();
  const cli = path.resolve("dist/src/cli.js");
  const connect = async () => {
    const client = new Client({ name: "weft-live", version: "1.0.0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, "gateway", workspace], env: { HOME: home },
    }));
    return client;
  };
  const client = await connect();
  const ids: string[] = [];
  try {
    for (const payload of [request, { ...request, generator: "codex", members: ["claude"], idempotency_key: "reverse" }]) {
      const response = await client.callTool({ name: "weft.submit", arguments: payload });
      const result = response.structuredContent as { review_id: string };
      expect(result).toMatchObject({ status: "queued" });
      ids.push(result.review_id);
    }
  } finally {
    await client.close();
  }
  const worker = spawn(process.execPath, [cli, "worker", workspace], {
    env: { ...process.env, HOME: home }, stdio: ["ignore", "ignore", "inherit"],
  });
  const closed = new Promise<void>((resolve) => worker.once("close", () => resolve()));
  try {
    // Worker starts while no MCP gateway is connected.
    await delay(1000);
    const query = await connect();
    try {
      for (const review_id of ids) {
        for (let attempt = 0; attempt < 245; attempt++) {
          const { structuredContent } = await query.callTool({ name: "weft.get", arguments: { review_id } });
          const record = structuredContent as { status: string; reason: string; result?: unknown };
          if (!["queued", "running"].includes(record.status)) {
            expect({ status: record.status, reason: record.reason }).toEqual({ status: "succeeded", reason: null });
            expect(record.result).toMatchObject({ reviewer_identity: { source: expect.any(String) } });
            break;
          }
          if (attempt === 244) throw new Error("Review did not finish");
          await delay(500);
        }
      }
    } finally {
      await query.close();
    }
  } finally {
    worker.kill("SIGTERM");
    await closed;
  }
}, 250_000);

test.skipIf(!process.env.WEFT_LIVE_REVIEW)("parallel review session aggregates real adapter results", async () => {
  const { workspace, home, request } = fixture();
  const cli = path.resolve("dist/src/cli.js");
  const connect = async () => {
    const client = new Client({ name: "weft-parallel", version: "1.0.0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, "gateway", workspace], env: { ...process.env, HOME: home },
    }));
    return client;
  };
  const client = await connect();
  let reviewId: string;
  try {
    const response = await client.callTool({ name: "weft.submit", arguments: {
      ...request, review_mode: "parallel_review", members: ["claude", "codex"], idempotency_key: "parallel-live",
    }});
    reviewId = (response.structuredContent as { review_id: string }).review_id;
    expect((response.structuredContent as { jobs: unknown[] }).jobs).toHaveLength(2);
  } finally {
    await client.close();
  }
  const worker = spawn(process.execPath, [cli, "worker", workspace], {
    env: { ...process.env, HOME: home }, stdio: ["ignore", "ignore", "inherit"],
  });
  const closed = new Promise<void>((resolve) => worker.once("close", () => resolve()));
  try {
    await delay(1000);
    const query = await connect();
    try {
      for (let attempt = 0; attempt < 245; attempt++) {
        const { structuredContent } = await query.callTool({ name: "weft.get", arguments: { review_id: reviewId } });
        const record = structuredContent as {
          status: string; jobs: unknown[];
          decision?: { enforcement_mode?: string; aggregation?: { jobs?: unknown[] } };
        };
        if (!["queued", "running"].includes(record.status)) {
          expect(record.status).toBe("succeeded");
          expect(record.jobs).toHaveLength(2);
          expect(record.decision).toMatchObject({ enforcement_mode: "advisory" });
          expect(record.decision?.aggregation?.jobs).toHaveLength(2);
          break;
        }
        if (attempt === 244) throw new Error("Parallel review did not finish");
        await delay(500);
      }
    } finally {
      await query.close();
    }
  } finally {
    worker.kill("SIGTERM");
    await closed;
  }
}, 250_000);

test.skipIf(!process.env.WEFT_LIVE_REVIEW)("live targeted re-review assesses a prior finding", async () => {
  const { workspace, home, request } = fixture();
  const cli = path.resolve("dist/src/cli.js");
  const { createHash } = await import("node:crypto");
  const state = path.join(home, ".weft", createHash("sha256").update(realpathSync(workspace)).digest("hex"));
  const setup = new Queue(state, workspace);
  let previousReviewId: string;
  try {
    const initial = setup.submit({ ...request, idempotency_key: "rereview-live-initial" });
    previousReviewId = initial.review_id;
    const claimed = setup.claim("setup")!;
    const coverage = {
      checked_criteria: claimed.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    const result = normalizeResult(claimed.input, {
      verdict: "fail", coverage, scope_note: "",
      findings: [{
        category: "correctness", rule_id: "correctness", severity: "major",
        location: { path: "example.txt", start_line: 1, end_line: 1 },
        title: "unexpected value", issue: "The value is not validated.",
        suggestion: "validate the value",
        evidence: [{ type: "source_reference" as const, reference: "example.txt:1" }],
        confidence: "high" as const,
      }],
    });
    setup.finish(claimed.job_id, claimed.attempt, "succeeded", null, result);
  } finally {
    setup.close();
  }

  writeFileSync(path.join(workspace, "example.txt"), "after\nfollow-up\n");
  execFileSync("/usr/bin/git", ["-C", workspace, "commit", "-qam", "follow-up"], { stdio: "ignore" });
  const target = execFileSync("/usr/bin/git", ["-C", workspace, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const artifact = {
    type: "git_diff", base_revision: request.artifact.target_revision, target_revision: target,
  };
  const connect = async () => {
    const client = new Client({ name: "weft-rereview", version: "1.0.0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, "gateway", workspace], env: { ...process.env, HOME: home },
    }));
    return client;
  };
  const client = await connect();
  let reviewId: string;
  try {
    const response = await client.callTool({ name: "weft.rereview", arguments: {
      previous_review_id: previousReviewId,
      review_mode: "cross_review", generator: "claude", members: ["codex"],
      artifact, idempotency_key: "rereview-live",
    }});
    reviewId = (response.structuredContent as { review_id: string }).review_id;
    expect(response.structuredContent).toMatchObject({
      review_type: "targeted_review", previous_review_id: previousReviewId,
    });
  } finally {
    await client.close();
  }

  const worker = spawn(process.execPath, [cli, "worker", workspace], {
    env: { ...process.env, HOME: home }, stdio: ["ignore", "ignore", "inherit"],
  });
  const closed = new Promise<void>((resolve) => worker.once("close", () => resolve()));
  try {
    await delay(1000);
    const query = await connect();
    try {
      for (let attempt = 0; attempt < 245; attempt++) {
        const { structuredContent } = await query.callTool({ name: "weft.get", arguments: { review_id: reviewId } });
        const record = structuredContent as {
          status: string;
          result?: { prior_assessments?: Array<{ prior_finding_id: string; status: string }> };
          decision?: { prior_resolution?: { total?: number } };
        };
        if (!["queued", "running"].includes(record.status)) {
          expect(record.status).toBe("succeeded");
          expect(record.result?.prior_assessments).toEqual([
            expect.objectContaining({
              prior_finding_id: "PF-1",
              status: expect.stringMatching(/^(fixed|open|uncertain)$/),
            }),
          ]);
          expect(record.decision?.prior_resolution?.total).toBe(1);
          break;
        }
        if (attempt === 244) throw new Error("Targeted review did not finish");
        await delay(500);
      }
    } finally {
      await query.close();
    }
  } finally {
    worker.kill("SIGTERM");
    await closed;
  }
}, 250_000);

test.skipIf(!process.env.WEFT_LIVE_REVIEW)("live proposal comparison ranks real adapter assessments", async () => {
  const { workspace, home, request } = fixture();
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-C", workspace, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("checkout", "-q", request.artifact.base_revision);
  writeFileSync(path.join(workspace, "example.txt"), "proposal-b\n");
  git("commit", "-qam", "proposal-b");
  const proposalB = git("rev-parse", "HEAD");
  const cli = path.resolve("dist/src/cli.js");
  const connect = async () => {
    const client = new Client({ name: "weft-proposals", version: "1.0.0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, "gateway", workspace], env: { ...process.env, HOME: home },
    }));
    return client;
  };
  const client = await connect();
  let reviewId: string;
  try {
    const response = await client.callTool({ name: "weft.compare_proposals", arguments: {
      base_revision: request.artifact.base_revision,
      proposals: [
        { proposal_id: "A", label: "direct change", target_revision: request.artifact.target_revision },
        { proposal_id: "B", label: "alternative", target_revision: proposalB },
      ],
      requirements: ["Preserve the example file semantics."],
      constraints: [],
      members: ["claude", "codex"],
      idempotency_key: "proposals-live",
    }});
    reviewId = (response.structuredContent as { review_id: string }).review_id;
    expect(response.structuredContent).toMatchObject({ review_type: "proposal_comparison" });
  } finally {
    await client.close();
  }

  const worker = spawn(process.execPath, [cli, "worker", workspace], {
    env: { ...process.env, HOME: home }, stdio: ["ignore", "ignore", "inherit"],
  });
  const closed = new Promise<void>((resolve) => worker.once("close", () => resolve()));
  try {
    await delay(1000);
    const query = await connect();
    try {
      for (let attempt = 0; attempt < 245; attempt++) {
        const { structuredContent } = await query.callTool({ name: "weft.get", arguments: { review_id: reviewId } });
        const record = structuredContent as {
          status: string;
          jobs: Array<{ result?: { ranking?: unknown[]; proposals?: unknown[] } }>;
          decision?: {
            decision?: string;
            proposal_comparison?: {
              ranking?: unknown[];
              proposals?: unknown[];
              invalid_jobs?: unknown[];
            };
          };
        };
        if (!["queued", "running"].includes(record.status)) {
          expect(record.status).toBe("succeeded");
          expect(record.jobs).toHaveLength(2);
          for (const job of record.jobs) {
            expect(job.result?.ranking).toHaveLength(2);
            expect(job.result?.proposals).toHaveLength(2);
          }
          expect(record.decision?.decision).toMatch(/^(recommend|require_review)$/);
          expect(record.decision?.proposal_comparison?.ranking).toHaveLength(2);
          expect(record.decision?.proposal_comparison?.proposals).toHaveLength(2);
          expect(record.decision?.proposal_comparison?.invalid_jobs).toEqual([]);
          break;
        }
        if (attempt === 244) throw new Error("Proposal comparison did not finish");
        await delay(500);
      }
    } finally {
      await query.close();
    }
  } finally {
    worker.kill("SIGTERM");
    await closed;
  }
}, 250_000);

test.skipIf(!process.env.WEFT_LIVE_REVIEW)("worker cancellation, process lock, and recovery after a forced stop", async () => {
  const { workspace, home, request } = fixture();
  const cli = path.resolve("dist/src/cli.js");
  const { createHash } = await import("node:crypto");
  const { groupAlive } = await import("../../src/adapters/spawn.js");
  const state = path.join(home, ".weft", createHash("sha256").update(realpathSync(workspace)).digest("hex"));
  const queue = new Queue(state, workspace);
  const start = () => {
    const child = spawn(process.execPath, [cli, "worker", workspace], {
      env: { ...process.env, HOME: home }, stdio: ["ignore", "ignore", "inherit"],
    });
    return { child, closed: new Promise<number | null>((resolve) => child.once("close", resolve)) };
  };
  const until = async <T>(read: () => T | undefined, label: string): Promise<T> => {
    for (let tries = 0; tries < 1200; tries++) {
      const value = read();
      if (value !== undefined) return value;
      await delay(100);
    }
    throw new Error("Timed out waiting for " + label);
  };
  const processes: ReturnType<typeof start>[] = [];
  try {
    const first = start();
    processes.push(first);
    const active = queue.submit(request);
    const attempt = await until(() => {
      const run = queue.get(active.review_id).attempts.at(-1);
      return run?.process_group && groupAlive(run.process_group) ? run : undefined;
    }, "first process group");
    const duplicate = start();
    processes.push(duplicate);
    expect(await duplicate.closed).toBe(1);
    expect(queue.cancel(active.review_id).status).toBe("cancelled");
    await until(() => !groupAlive(attempt.process_group!) ? true : undefined, "cancelled group's exit");
    expect(queue.get(active.review_id).result).toBeNull();

    const interrupted = queue.submit({ ...request, idempotency_key: "interrupted" });
    const old = await until(() => {
      const run = queue.get(interrupted.review_id).attempts.at(-1);
      return run?.process_group && groupAlive(run.process_group) ? run : undefined;
    }, "second process group");
    first.child.kill("SIGKILL");
    await first.closed;
    if (groupAlive(old.process_group!)) process.kill(-old.process_group!, "SIGKILL");
    await until(() => !groupAlive(old.process_group!) ? true : undefined, "old group's exit");
    processes.push(start());
    const final = await until(() => {
      const row = queue.get(interrupted.review_id);
      return ["queued", "running"].includes(row.status) ? undefined : row;
    }, "recovered review");
    expect(final).toMatchObject({ status: "succeeded", attempts: [{ status: "interrupted" }, { status: "succeeded" }] });
    expect(final.attempts[1].id).not.toBe(old.id);
  } finally {
    for (const { child, closed } of processes) {
      child.kill("SIGTERM");
      await closed;
    }
    queue.close();
  }
}, 160_000);

