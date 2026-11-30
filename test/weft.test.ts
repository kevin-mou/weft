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
import { diffArtifact, freeze, normalizeResult, submitSchema, type PreviousFinding } from "../src/contracts/review.js";
import { Queue, workerLock } from "../src/core/queue.js";
import { reviewProfile } from "../src/review/runner.js";
import { runProcess } from "../src/adapters/spawn.js";
import { aggregate, type StoredResult } from "../src/review/aggregate.js";
import { decide } from "../src/review/policy.js";
import { normalizeProposalResult } from "../src/proposals/index.js";
import { checkExitCode, parseCheckArgs } from "../src/ci/index.js";
import { evidenceSandboxSupported, runEvidence } from "../src/evidence/index.js";
import { cases } from "../benchmark/cases.js";

let temp: string | undefined;
function fixture() {
  temp = mkdtempSync(path.join(os.tmpdir(), "weft-test-"));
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
  return { workspace, home, state: path.join(temp, "state"), request: submitSchema.parse({
    action: "review", review_mode: "cross_review", generator: "claude", members: ["codex"],
    artifact: { type: "git_diff", base_revision: base, target_revision: git("rev-parse", "HEAD") },
    idempotency_key: "request",
  }) };
}
afterEach(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
});

test("recovery, idempotency, frozen input, terminal updates, and exclusive worker lock", () => {
  const { workspace, state, request } = fixture();
  const lock = workerLock(state);
  const first = new Queue(state, workspace);
  const second = new Queue(state, workspace);
  try {
    expect(() => workerLock(state)).toThrow("already owns");
    const handle = first.submit(request);
    writeFileSync(path.join(workspace, "example.txt"), "not committed");
    expect(second.submit(request).review_id).toBe(handle.review_id);
    expect(() => second.submit({ ...request, requirements: ["different"] })).toThrow("Idempotency");
    const old = first.claim("worker-a")!;
    expect(old.input.artifact.content).toContain("+after");
    expect(old.input.artifact.content).not.toContain("not committed");
    first.recordProcess(old.job_id, old.attempt, 42, "2026-01-01T00:00:00.000Z");
    expect(second.get(old.id).attempts.at(-1)).toMatchObject({
      process_group: 42, process_started_at: "2026-01-01T00:00:00.000Z",
    });
    second.recover((group, startedAt) => group === 42 && startedAt === "2026-01-01T00:00:00.000Z");
    const current = second.claim("worker-b")!;
    expect(current.attempt).not.toBe(old.attempt);
    first.finish(old.job_id, old.attempt, "succeeded", null, {});
    expect(second.get(current.id).status).toBe("running");
    second.cancel(current.id);
    first.finish(current.job_id, current.attempt, "succeeded", null, {});
    expect(second.get(current.id)).toMatchObject({ status: "cancelled", result: null });
    const missing = first.submit({ ...request, idempotency_key: "missing-process" });
    first.claim("worker-b");
    second.recover(() => true);
    expect(second.get(missing.review_id)).toMatchObject({ status: "failed", reason: "RECOVERY_PROCESS_NOT_CONFIRMED" });
  } finally {
    first.close();
    second.close();
    lock.close();
  }
});

test("coverage downgrade preserves raw verdict and validates frozen paths", () => {
  const { workspace, request } = fixture();
  const input = freeze(workspace, request);
  const result = {
    verdict: "pass", findings: [], scope_note: "",
    coverage: { checked_criteria: ["unknown"], unchecked_criteria: [],
      inspected_artifacts: ["unknown"], limitations: [] },
  };
  expect(normalizeResult(input, result)).toMatchObject({
    verdict: "inconclusive", verdict_raw: "pass", reason_codes: ["INSUFFICIENT_COVERAGE"],
  });
  expect(normalizeResult(input, { ...result, coverage: {
    ...result.coverage, checked_criteria: input.criteria.map(({ id }) => id), inspected_artifacts: ["example.txt"],
  } }).verdict).toBe("pass");
  expect(() => normalizeResult(input, { verdict: "pass" })).toThrow();
});

test("MCP submit, reconnect and cancel through the built CLI", async () => {
  const { workspace, home, request } = fixture();
  const cli = path.resolve("dist/src/cli.js");
  const connect = async () => {
    const client = new Client({ name: "weft-test", version: "1.0.0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, "gateway", workspace],
      env: { HOME: home, WEFT_ALLOW_EVIDENCE_EXEC: "1" },
    }));
    return client;
  };
  const client = await connect();
  const capabilities = await client.callTool({ name: "weft.get_capabilities", arguments: {} });
  expect(capabilities.structuredContent).toMatchObject({
    reviewers: ["claude", "codex"],
    review_actions: ["review", "rereview", "compare_proposals"],
    analysis_tools: ["weft.compare", "weft.stats"],
    review_modes: ["cross_review", "parallel_review"],
  });
  const stats = await client.callTool({ name: "weft.stats", arguments: {} });
  expect(stats.structuredContent).toMatchObject({ window: { reviews: 0, completed: 0 } });
  const profile = await client.callTool({ name: "weft.upsert_profile", arguments: {
    profile_id: "docs_review",
    version: "docs-v1",
    criteria: [{ id: "DOC.CLARITY", text: "Check documentation clarity." }],
  } });
  expect(profile.structuredContent).toMatchObject({
    id: "docs_review", version: "docs-v1", source: "database",
  });
  const listed = await client.callTool({ name: "weft.list_profiles", arguments: {} });
  expect((listed.structuredContent as { profiles: unknown[] }).profiles).toHaveLength(3);
  const deleted = await client.callTool({ name: "weft.delete_profile", arguments: { profile_id: "docs_review" } });
  expect(deleted.structuredContent).toMatchObject({ profile_id: "docs_review", deleted: true });
  const evidence = await client.callTool({ name: "weft.run_evidence", arguments: {
    artifact: request.artifact, command: ["/bin/echo", "mcp"], timeout_ms: 5000,
  } });
  expect(evidence.structuredContent).toMatchObject({ status: "pass", tool: "/bin/echo" });
  const profiles = (capabilities.structuredContent as { profiles: Array<{ criteria: unknown[] }> }).profiles;
  expect(profiles).toHaveLength(2);
  expect(profiles[0].criteria.every((id) => typeof id === "string")).toBe(true);
  const digest = await client.callTool({ name: "weft.digest", arguments: { artifact: request.artifact } });
  expect((digest.structuredContent as { content_digest: string }).content_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  const submitArgs = {
    ...request,
    evidence_commands: [{
      command: ["/bin/sh", "-c", "printf x >> evidence-marker"], timeout_ms: 5000,
    }],
  };
  const submitted = await client.callTool({ name: "weft.submit", arguments: submitArgs });
  const handle = submitted.structuredContent as { review_id: string };
  expect(handle).toMatchObject({ status: "queued" });
  const replay = await client.callTool({ name: "weft.submit", arguments: submitArgs });
  expect(replay.structuredContent).toMatchObject({ review_id: handle.review_id });
  expect(readFileSync(path.join(workspace, "evidence-marker"), "utf8")).toBe("x");
  await client.close();
  const reconnect = await connect();
  try {
    const args = { review_id: handle.review_id };
    expect((await reconnect.callTool({ name: "weft.get", arguments: args })).structuredContent)
      .toMatchObject({
        status: "queued",
        input: { evidence: [expect.objectContaining({ status: "pass", tool: "/bin/sh" })] },
      });
    expect((await reconnect.callTool({ name: "weft.cancel", arguments: args })).structuredContent)
      .toMatchObject({ status: "cancelled" });

    const parallel = await reconnect.callTool({ name: "weft.submit", arguments: {
      ...request, review_mode: "parallel_review", members: ["claude", "codex"], idempotency_key: "parallel",
    }});
    const parallelHandle = parallel.structuredContent as { review_id: string; jobs: unknown[] };
    expect(parallelHandle.jobs).toHaveLength(2);
    const parallelRecord = await reconnect.callTool({ name: "weft.get", arguments: { review_id: parallelHandle.review_id } });
    expect((parallelRecord.structuredContent as { jobs: unknown[] }).jobs).toHaveLength(2);
    expect((await reconnect.callTool({ name: "weft.cancel", arguments: { review_id: parallelHandle.review_id } })).structuredContent)
      .toMatchObject({ status: "cancelled" });
  } finally {
    await reconnect.close();
  }
});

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
  const { groupAlive } = await import("../src/adapters/spawn.js");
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

test("crash after spawn but before process registration fails closed", async () => {
  const { workspace, home, request } = fixture();
  const { createHash } = await import("node:crypto");
  const { pathToFileURL } = await import("node:url");
  const { groupAlive } = await import("../src/adapters/spawn.js");
  const state = path.join(home, ".weft", createHash("sha256").update(realpathSync(workspace)).digest("hex"));
  const queue = new Queue(state, workspace);
  const handle = queue.submit(request);
  let crashedGroup: number | undefined;
  try {
    const store = pathToFileURL(path.resolve("dist/src/core/queue.js")).href;
    const launcher = pathToFileURL(path.resolve("dist/src/adapters/spawn.js")).href;
    const program = `
      import { writeSync } from "node:fs";
      import { Queue, workerLock } from ${JSON.stringify(store)};
      import { runProcess } from ${JSON.stringify(launcher)};
      const [state, workspace] = process.argv.slice(1);
      const lock = workerLock(state);
      const queue = new Queue(state, workspace);
      queue.claim("interrupted-worker");
      await runProcess({
        command: "/bin/sleep", args: ["30"], cwd: workspace, env: {}, timeoutMs: 700,
        watchdogGraceMs: 200,
        onStart(group) {
          writeSync(1, String(group));
          process.kill(process.pid, "SIGKILL");
        },
      });
      lock.close();
    `;
    const crashing = spawn(process.execPath, ["--input-type=module", "-e", program, state, workspace], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let output = "";
    crashing.stdout.on("data", (chunk) => { output += chunk.toString(); });
    const crashSignal = await new Promise<string | null>((resolve) => crashing.once("close", (_, signal) => resolve(signal)));
    expect(crashSignal).toBe("SIGKILL");
    crashedGroup = Number(output);
    expect(crashedGroup).toBeGreaterThan(1);
    expect(queue.get(handle.review_id)).toMatchObject({ status: "running", attempts: [{ status: "running" }] });

    const restarted = spawn(process.execPath, [path.resolve("dist/src/cli.js"), "worker", workspace], {
      env: { ...process.env, HOME: home }, stdio: ["ignore", "ignore", "inherit"],
    });
    const closed = new Promise<void>((resolve) => restarted.once("close", () => resolve()));
    try {
      for (let tries = 0; tries < 80; tries++) {
        if (queue.get(handle.review_id).status === "failed" && !groupAlive(crashedGroup)) break;
        await delay(50);
      }
      expect(queue.get(handle.review_id)).toMatchObject({
        status: "failed", reason: "RECOVERY_PROCESS_NOT_CONFIRMED",
        attempts: [{ status: "failed" }],
      });
      expect(groupAlive(crashedGroup)).toBe(false);
    } finally {
      restarted.kill("SIGTERM");
      await closed;
    }
  } finally {
    if (crashedGroup && groupAlive(crashedGroup)) process.kill(-crashedGroup, "SIGKILL");
    queue.close();
  }
}, 8000);


test.skipIf(process.platform !== "darwin")("production Seatbelt rules deny workspace reads, writes, and unrelated executables", () => {
  const { workspace, home } = fixture();
  const apply = (permitted: string, command: string, args: string[]) => spawnSync(
    "/usr/bin/sandbox-exec", ["-p", reviewProfile(realpathSync(permitted), [realpathSync(workspace)]), command, ...args],
    { encoding: "utf8", cwd: home },
  );
  const control = path.join(home, "control.txt");
  writeFileSync(control, "control");
  expect(apply("/bin/cat", "/bin/cat", [control])).toMatchObject({ status: 0, stdout: "control" });
  const read = apply("/bin/cat", "/bin/cat", [path.join(workspace, "example.txt")]);
  expect(read.status).toBe(1);
  expect(read.stderr).toMatch(/not permitted|permission denied/i);
  const target = path.join(workspace, "blocked.txt");
  const write = apply("/usr/bin/touch", "/usr/bin/touch", [target]);
  expect(write.status).toBe(1);
  expect(write.stderr).toMatch(/not permitted|permission denied/i);
  expect(existsSync(target)).toBe(false);
  expect(apply("/bin/cat", "/bin/echo", ["blocked"]).status).not.toBe(0);
});

test("a guarded command stays closed when the watchdog cannot initialize", async () => {
  const { workspace } = fixture();
  const { copyFileSync } = await import("node:fs");
  const { pathToFileURL } = await import("node:url");
  const isolatedRunner = path.join(workspace, "spawn.mjs");
  copyFileSync(path.resolve("dist/src/adapters/spawn.js"), isolatedRunner);
  const marker = path.join(workspace, "started");
  const code = `
    import { runProcess } from ${JSON.stringify(pathToFileURL(isolatedRunner).href)};
    const [cwd, marker] = process.argv.slice(1);
    const result = await runProcess({
      command: "/usr/bin/touch", args: [marker], cwd, env: {}, timeoutMs: 2000,
      onStart: () => { throw new Error("The gate should stay closed"); },
    });
    process.stdout.write(JSON.stringify(result));
  `;
  const result = JSON.parse(execFileSync(process.execPath, [
    "--input-type=module", "-e", code, workspace, marker,
  ], { encoding: "utf8", timeout: 4500 }));
  expect(result).toMatchObject({ groupGone: true, timedOut: false, error: "Watchdog exited before review completed" });
  expect(existsSync(marker)).toBe(false);
});

test("orphaned watchdog cleans the review directory once parent and group are gone", async () => {
  const { workspace } = fixture();
  const cleanup = path.join(workspace, "cleanup");
  mkdirSync(cleanup);
  writeFileSync(path.join(cleanup, "auth.json"), "secret");
  const group = spawn("/bin/sleep", ["30"], { stdio: "ignore", detached: true });
  const groupPid = group.pid;
  if (!groupPid) throw new Error("failed to spawn the test process group");
  const pidFile = path.join(workspace, "watchdog.pid");
  const supervisor = `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    const [watchdog, pgid, deadline, dir, pidFile] = process.argv.slice(1);
    const child = spawn(process.execPath, [watchdog, pgid, deadline, String(process.pid), dir], {
      detached: true, stdio: "ignore", env: { ...process.env, WEFT_WATCHDOG_ACK: "1" },
    });
    writeFileSync(pidFile, String(child.pid));
    child.unref();
    process.exit(0);
  `;
  const launched = spawn(process.execPath, [
    "--input-type=module", "-e", supervisor,
    path.resolve("dist/src/adapters/watchdog.mjs"), String(groupPid),
    String(Date.now() + 60_000), cleanup, pidFile,
  ], { stdio: "ignore" });
  let watchdogPid: number | undefined;
  try {
    await new Promise<void>((resolve) => launched.once("close", () => resolve()));
    watchdogPid = Number(readFileSync(pidFile, "utf8"));
    expect(watchdogPid).toBeGreaterThan(1);
    process.kill(-groupPid, "SIGKILL");
    let alive = true;
    for (let tries = 0; tries < 100; tries++) {
      alive = (() => { try { process.kill(watchdogPid!, 0); return true; } catch { return false; } })();
      if (!alive && !existsSync(cleanup)) break;
      await delay(50);
    }
    expect(alive).toBe(false);
    expect(existsSync(cleanup)).toBe(false);
  } finally {
    try { process.kill(-groupPid, "SIGKILL"); } catch {}
    if (watchdogPid) { try { process.kill(watchdogPid, "SIGKILL"); } catch {} }
  }
}, 10_000);

test("watchdog keeps the review directory while its parent is alive", async () => {
  const { workspace } = fixture();
  const cleanup = path.join(workspace, "cleanup");
  mkdirSync(cleanup);
  writeFileSync(path.join(cleanup, "result.json"), "{}");
  const group = spawn("/bin/sleep", ["30"], { stdio: "ignore", detached: true });
  const groupPid = group.pid;
  if (!groupPid) throw new Error("failed to spawn the test process group");
  const watchdog = spawn(process.execPath, [
    path.resolve("dist/src/adapters/watchdog.mjs"),
    String(groupPid), String(Date.now() + 60_000), String(process.pid), cleanup,
  ], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, WEFT_WATCHDOG_ACK: "1" } });
  try {
    const ready = await new Promise<string>((resolve, reject) => {
      let buffer = "";
      watchdog.stdout!.setEncoding("utf8");
      watchdog.stdout!.on("data", (chunk: string) => {
        buffer += chunk;
        if (buffer === "ready\n") resolve(buffer);
      });
      watchdog.once("exit", () => reject(new Error("watchdog exited before ready")));
    });
    expect(ready).toBe("ready\n");
    process.kill(-groupPid, "SIGKILL");
    await delay(800);
    expect(existsSync(cleanup)).toBe(true);
  } finally {
    watchdog.kill("SIGKILL");
    await new Promise<void>((resolve) => watchdog.once("exit", () => resolve()));
    try { process.kill(-groupPid, "SIGKILL"); } catch {}
  }
}, 10_000);

test("Codex identity accepts recognized metadata and rejects blank or standalone diagnostics", async () => {
  const { workspace } = fixture();
  const { runCodex } = await import("../src/adapters/codex.js");
  const bin = path.join(workspace, "codex-stub");
  const invoke = (stdout: string, stderr: string, jsonMode: boolean) => {
    writeFileSync(bin, '#!/bin/sh\nprintf "%b" "$CODEX_STDOUT"\nprintf "%b" "$CODEX_STDERR" >&2\n', { mode: 0o700 });
    return runCodex({
      bin, cwd: workspace, codexHome: workspace, prompt: "", jsonMode, timeoutMs: 1000,
      lastMessagePath: path.join(workspace, "none.json"), extraEnv: { CODEX_STDOUT: stdout, CODEX_STDERR: stderr },
    });
  };
  expect((await invoke('{"type":"thread.started","model":""}', "model: diagnostic\n", true)).identity.source)
    .toBe("declared_unverified");
  expect((await invoke('{"type":"turn.started","model":"test-model"}', "", true)).identity)
    .toMatchObject({ source: "exec_metadata", model: "test-model" });
  expect((await invoke("", "model: diagnostic\n", false)).identity.source).toBe("declared_unverified");
  expect((await invoke("", "Reading additional input from stdin...\nOpenAI Codex v0.1.0\n--------\nworkdir: /example\nmodel: test-model\n", false)).identity)
    .toMatchObject({ source: "exec_metadata", model: "test-model" });
});

test("invalid timeout values are rejected before launch", async () => {
  const { workspace } = fixture();
  const marker = path.join(workspace, "started");
  await expect(runProcess({
    command: "/usr/bin/touch", args: [marker], cwd: workspace, env: {}, timeoutMs: 1000.5,
    onStart() {},
  })).rejects.toThrow("Invalid review process timeout");
  expect(existsSync(marker)).toBe(false);
});

test("guarded launches capture the review process start time", async () => {
  const { workspace } = fixture();
  let captured: { group: number; startedAt?: string } | undefined;
  const result = await runProcess({
    command: "/bin/sleep",
    args: ["0.2"],
    cwd: workspace,
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    timeoutMs: 5000,
    onStart: (group, startedAt) => { captured = { group, startedAt }; },
  });
  expect(result.exitCode).toBe(0);
  expect(captured?.group).toBeGreaterThan(1);
  expect(captured?.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
}, 10_000);

test("Claude provider route metadata excludes the token", async () => {
  const { workspace } = fixture();
  const settings = path.join(workspace, "settings.json");
  writeFileSync(settings, JSON.stringify({ env: {
    ANTHROPIC_BASE_URL: "http://127.0.0.1:9999",
    ANTHROPIC_AUTH_TOKEN: "secret-token",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5",
    ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: "deepseek-flash",
    ANTHROPIC_UNRELATED: "ignored",
  }}));
  const { loadClaudeProviderConfig, providerRoute } = await import("../src/adapters/claude.js");
  const config = loadClaudeProviderConfig(settings);
  expect(config).toBeDefined();
  const route = providerRoute(config!);
  expect(route).toMatchObject({
    source: "cc-switch",
    settings_path: settings,
    base_url_host: "127.0.0.1:9999",
    model_map: { ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: "deepseek-flash" },
  });
  expect(JSON.stringify(route)).not.toContain("secret-token");
});

test("invalid revisions preserve the Git error instead of the size limit", () => {
  const { workspace, state, request } = fixture();
  const queue = new Queue(state, workspace);
  try {
    let message = "";
    try {
      queue.submit({
        ...request,
        idempotency_key: "bad-revision",
        artifact: { ...request.artifact, base_revision: "0".repeat(40) },
      });
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/fatal|not a valid object/i);
    expect(message).not.toMatch(/512 KiB/);
  } finally {
    queue.close();
  }
}, 10_000);

test("parallel review aggregates severities and issues an advisory decision", () => {
  const { workspace, state, request } = fixture();
  const queue = new Queue(state, workspace);
  try {
    const submitted = queue.submit({
      ...request, review_mode: "parallel_review", members: ["claude", "codex"],
      idempotency_key: "parallel",
    });
    expect(submitted.jobs).toHaveLength(2);

    const first = queue.claim("w1")!;
    const coverage = {
      checked_criteria: first.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    const makeFinding = (severity: "critical" | "major") => ({
      category: "correctness", rule_id: "correctness", severity,
      location: { path: "example.txt", start_line: 1, end_line: 1 },
      title: "same defect", issue: "same defect",
      evidence: [{ type: "source_reference" as const, reference: "example.txt:1" }],
      confidence: "high" as const, suggestion: "fix",
    });
    const firstResult = normalizeResult(first.input, {
      verdict: "fail", coverage, findings: [makeFinding("critical")], scope_note: "",
    });
    queue.finish(first.job_id, first.attempt, "succeeded", null, firstResult);

    const second = queue.claim("w2")!;
    const secondResult = normalizeResult(second.input, {
      verdict: "fail", coverage, findings: [makeFinding("major")], scope_note: "",
    });
    queue.finish(second.job_id, second.attempt, "succeeded", null, secondResult);

    const record = queue.get(submitted.review_id);
    expect(record.status).toBe("succeeded");
    expect(record.jobs).toHaveLength(2);
    expect(record.jobs.map((job) => job.relationship).sort()).toEqual(["heterogeneous", "same_tool"]);
    const decision = record.decision as {
      decision: string; enforcement_mode: string; reason_codes: string[];
      aggregation: { findings: Array<{ type: string; severity: string; match: string }> };
    };
    expect(decision).toMatchObject({
      decision: "require_review",
      enforcement_mode: "advisory",
      reason_codes: ["UNVERIFIED_CRITICAL_FINDING"],
    });
    expect(decision.aggregation.findings).toEqual([
      expect.objectContaining({ type: "SEVERITY_CONFLICT", severity: "critical", match: "rule_id" }),
    ]);
  } finally {
    queue.close();
  }
}, 10_000);

test("policy drives pass, verdict conflict, and incomplete decisions", () => {
  const clean: StoredResult = {
    verdict: "pass",
    coverage: {
      checked_criteria: ["correctness", "regression"],
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    },
    findings: [],
  };
  const cleanReview = aggregate([
    { job_id: "a", reviewer: "claude", status: "succeeded", result: clean },
    { job_id: "b", reviewer: "codex", status: "succeeded", result: clean },
  ]);
  expect(decide(cleanReview)).toMatchObject({ decision: "pass", reason_codes: ["NO_FINDINGS"] });
  const priorFinding = (status: "fixed" | "open" | "uncertain" | "conflicted", verified = false) => ({
    prior_finding_id: "PF-1",
    status,
    statuses: (status === "conflicted" ? ["fixed", "open"] : [status]) as Array<"fixed" | "open" | "uncertain">,
    severity: "critical" as const,
    verified,
    title: "prior defect",
    path: "example.txt",
    refs: [],
    assessments: [],
  });
  expect(decide({ ...cleanReview, prior_findings: [priorFinding("open")] })).toMatchObject({
    decision: "require_review", reason_codes: ["PRIOR_CRITICAL_OPEN"],
    prior_resolution: { total: 1, fixed: 0, open: 1, uncertain: 0, conflicted: 0 },
  });
  expect(decide({ ...cleanReview, prior_findings: [priorFinding("open", true)] })).toMatchObject({
    decision: "block", reason_codes: ["PRIOR_CRITICAL_OPEN"],
  });
  expect(decide({ ...cleanReview, prior_findings: [priorFinding("conflicted")] })).toMatchObject({
    decision: "require_review", reason_codes: ["PRIOR_CRITICAL_CONFLICT"],
  });
  expect(decide({ ...cleanReview, prior_findings: [priorFinding("fixed", true)] })).toMatchObject({
    decision: "pass", reason_codes: ["NO_FINDINGS", "PRIOR_FINDINGS_FIXED"],
  });

  const previous: PreviousFinding = {
    prior_finding_id: "PF-1", severity: "critical", category: "correctness",
    rule_id: "correctness", title: "prior defect", issue: "prior defect", suggestion: "",
    path: "example.txt", start_line: 1, end_line: 1,
    evidence: [{ type: "source_reference", reference: "example.txt:1" }],
    verified: false, refs: [{ job_id: "old", reviewer: "claude", finding_id: "F-1" }],
  };
  const priorAggregation = aggregate([
    { job_id: "a", reviewer: "claude", status: "succeeded", result: { ...clean, prior_assessments: [{
      prior_finding_id: "PF-1", status: "fixed", note: "", evidence: [{ type: "source_reference", reference: "example.txt:1" }],
    }] } },
    { job_id: "b", reviewer: "codex", status: "succeeded", result: { ...clean, prior_assessments: [{
      prior_finding_id: "PF-1", status: "open", note: "", evidence: [],
    }] } },
  ], [previous]);
  expect(priorAggregation.prior_findings).toEqual([
    expect.objectContaining({
      prior_finding_id: "PF-1", status: "conflicted", statuses: ["fixed", "open"],
    }),
  ]);
  expect(decide(priorAggregation)).toMatchObject({
    decision: "require_review", reason_codes: ["PRIOR_CRITICAL_CONFLICT"],
    prior_resolution: { total: 1, conflicted: 1 },
  });
  const evidence = (status: "pass" | "fail" | "error") => [{
    type: "type_check", status, tool: "tsc", version: "1.0",
    artifact_digest: "sha256:" + "0".repeat(64), executed_at: new Date().toISOString(),
  }];
  expect(decide(cleanReview, evidence("pass"))).toMatchObject({ decision: "pass" });
  expect(decide(cleanReview, evidence("fail"))).toMatchObject({
    decision: "require_review", reason_codes: expect.arrayContaining(["EVIDENCE_FAILED"]),
  });
  expect(decide(cleanReview, evidence("error"))).toMatchObject({
    decision: "incomplete", reason_codes: expect.arrayContaining(["EVIDENCE_ERROR"]),
  });

  const conflict = aggregate([
    { job_id: "a", reviewer: "claude", status: "succeeded", result: clean },
    { job_id: "b", reviewer: "codex", status: "succeeded", result: { ...clean, verdict: "fail" } },
  ]);
  expect(decide(conflict)).toMatchObject({ decision: "require_review", reason_codes: ["VERDICT_CONFLICT"] });

  const invalid = aggregate([{ job_id: "a", reviewer: "claude", status: "failed", result: null }]);
  expect(decide(invalid)).toMatchObject({ decision: "incomplete", reason_codes: ["INVALID_REVIEW"] });
});

test("semantic matches and factual conflicts remain explicit", () => {
  const finding = (title: string, issue: string, start: number) => ({
    finding_id: `${title}:${start}`,
    category: "correctness",
    rule_id: "correctness",
    severity: "major" as const,
    location: { artifact_id: "snap", path: "example.txt", start_line: start, end_line: start },
    title,
    issue,
    evidence: [{ type: "source_reference" as const, reference: `example.txt:${start}` }],
    confidence: "high" as const,
    suggestion: "",
    verification_status: "unverified",
  });
  const result = (findings: ReturnType<typeof finding>[]) => ({
    verdict: "fail" as const,
    coverage: {
      checked_criteria: ["correctness", "regression"],
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    },
    findings,
  });
  const semantic = aggregate([
    { job_id: "a", reviewer: "claude", status: "succeeded",
      result: result([finding("missing input validation", "external input is not validated", 1)]) },
    { job_id: "b", reviewer: "codex", status: "succeeded",
      result: result([finding("missing input validation", "external input is not validated", 10)]) },
  ]);
  expect(semantic.findings).toHaveLength(1);
  expect(semantic.findings[0]).toMatchObject({ type: "CONSENSUS", match: "semantic" });
  expect(semantic.factual_conflicts).toEqual([]);

  const conflict = aggregate([
    { job_id: "a", reviewer: "claude", status: "succeeded",
      result: result([finding("missing input validation", "external input is not validated", 1)]) },
    { job_id: "b", reviewer: "codex", status: "succeeded",
      result: result([finding("race condition in cache", "concurrent writes corrupt the cache", 1)]) },
  ]);
  expect(conflict.findings).toHaveLength(2);
  expect(conflict.factual_conflicts).toHaveLength(1);
  expect(conflict.factual_conflicts[0]).toMatchObject({
    path: "example.txt", start_line: 1, similarity: 0,
  });
  expect(decide(conflict)).toMatchObject({
    decision: "require_review", reason_codes: ["FACTUAL_CONFLICT"],
  });
});

test("custom criteria profiles are versioned and used by reviews", () => {
  const { workspace, state, request } = fixture();
  const queue = new Queue(state, workspace);
  try {
    expect(queue.schemaVersion()).toBe(3);
    const profile = queue.upsertProfile({
      profile_id: "docs_review",
      version: "docs-v1",
      criteria: [
        { id: "DOC.CLARITY", text: "Check that the change is understandable." },
        { id: "DOC.EXAMPLES", text: "Check that examples match the behavior." },
      ],
    });
    expect(profile).toMatchObject({ source: "database", version: "docs-v1" });
    expect(queue.listProfiles().find(({ id }) => id === "docs_review")).toMatchObject({
      version: "docs-v1", source: "database",
    });
    expect(() => queue.upsertProfile({
      profile_id: "code_review", version: "override",
      criteria: [{ id: "x", text: "x" }],
    })).toThrow(/Built-in/);
    expect(() => queue.upsertProfile({
      profile_id: "docs_review", version: "docs-v2",
      criteria: [
        { id: "DOC.CLARITY", text: "a" },
        { id: "DOC.CLARITY", text: "b" },
      ],
    })).toThrow(/Duplicate/);

    const submitted = queue.submit({ ...request, review_profile: "docs_review", idempotency_key: "custom-profile" });
    const job = queue.claim("custom")!;
    expect(job.input.criteria.map(({ id }) => id)).toEqual(["DOC.CLARITY", "DOC.EXAMPLES"]);
    expect(job.input.criteria_version).toBe("docs-v1");
    const coverage = {
      checked_criteria: job.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    queue.finish(job.job_id, job.attempt, "succeeded", null, normalizeResult(job.input, {
      verdict: "pass", coverage, findings: [], scope_note: "",
    }));
    const rereview = queue.rereview({
      previous_review_id: submitted.review_id,
      review_mode: "cross_review", generator: "claude", members: ["codex"],
      artifact: request.artifact, idempotency_key: "custom-rereview",
    });
    const targeted = queue.claim("custom-rereview")!;
    expect(targeted.input.review_type).toBe("targeted_review");
    expect(targeted.input.review_profile).toBe("docs_review");
    expect(targeted.input.criteria.map(({ id }) => id)).toEqual(["DOC.CLARITY", "DOC.EXAMPLES"]);
    expect(targeted.input.criteria_version).toBe("docs-v1");
    queue.cancel(rereview.review_id);
    expect(() => queue.deleteProfile({ profile_id: "code_review" })).toThrow(/Built-in/);
    expect(queue.deleteProfile({ profile_id: "docs_review" }).deleted).toBe(true);
    expect(queue.listProfiles().find(({ id }) => id === "docs_review")).toBeUndefined();
    expect(queue.deleteProfile({ profile_id: "missing" }).deleted).toBe(false);
  } finally {
    queue.close();
  }
}, 10_000);

test("profile CLI lists, upserts, and deletes custom profiles", () => {
  const { workspace, home } = fixture();
  const cli = path.resolve("dist/src/cli.js");
  const file = path.join(workspace, "profile.json");
  writeFileSync(file, JSON.stringify({
    profile_id: "docs_review",
    version: "docs-v1",
    criteria: [{ id: "DOC.CLARITY", text: "Check documentation clarity." }],
  }));
  const env = { ...process.env, HOME: home };
  const upsert = spawnSync(process.execPath, [
    cli, "profile-upsert", workspace, "--file", file,
  ], { env, encoding: "utf8", timeout: 20_000 });
  expect(upsert.status, upsert.stderr).toBe(0);
  expect(JSON.parse(upsert.stdout)).toMatchObject({
    id: "docs_review", version: "docs-v1", source: "database",
  });

  const listed = spawnSync(process.execPath, [
    cli, "profiles", workspace, "--json",
  ], { env, encoding: "utf8", timeout: 20_000 });
  expect(listed.status, listed.stderr).toBe(0);
  expect((JSON.parse(listed.stdout) as { profiles: unknown[] }).profiles).toHaveLength(3);

  const removed = spawnSync(process.execPath, [
    cli, "profile-delete", workspace, "--id", "docs_review",
  ], { env, encoding: "utf8", timeout: 20_000 });
  expect(removed.status, removed.stderr).toBe(0);
  expect(JSON.parse(removed.stdout)).toMatchObject({ profile_id: "docs_review", deleted: true });

  const after = spawnSync(process.execPath, [
    cli, "profiles", workspace, "--json",
  ], { env, encoding: "utf8", timeout: 20_000 });
  expect((JSON.parse(after.stdout) as { profiles: unknown[] }).profiles).toHaveLength(2);
}, 30_000);

test("evidence sandbox support is platform-gated", () => {
  expect(evidenceSandboxSupported("darwin")).toBe(true);
  expect(evidenceSandboxSupported("linux")).toBe(false);
  expect(evidenceSandboxSupported("win32")).toBe(false);
});

test("evidence execution is opt-in and records command results", async () => {
  const { workspace, request } = fixture();
  const previous = process.env.WEFT_ALLOW_EVIDENCE_EXEC;
  const previousSandbox = process.env.WEFT_EVIDENCE_SANDBOX;
  try {
    delete process.env.WEFT_ALLOW_EVIDENCE_EXEC;
    await expect(runEvidence(workspace, {
      artifact: request.artifact, command: ["/bin/echo", "ok"], timeout_ms: 5000,
    })).rejects.toThrow(/disabled/);

    process.env.WEFT_ALLOW_EVIDENCE_EXEC = "1";
    const passed = await runEvidence(workspace, {
      artifact: request.artifact, command: ["/bin/echo", "ok"], timeout_ms: 5000,
    });
    expect(passed).toMatchObject({ status: "pass", tool: "/bin/echo" });
    expect(passed.artifact_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(passed.details).toContain("stdout");
    expect(passed.details).toContain("ok");

    const failed = await runEvidence(workspace, {
      artifact: request.artifact, command: ["/bin/sh", "-c", "exit 7"], timeout_ms: 5000,
    });
    expect(failed.status).toBe("fail");
    expect(failed.details).toContain("exit=7");
    await expect(runEvidence(workspace, {
      artifact: request.artifact, command: ["/bin/echo", "escape"], cwd: "..", timeout_ms: 5000,
    })).rejects.toThrow(/workspace/);

    if (process.platform === "darwin") {
      process.env.WEFT_EVIDENCE_SANDBOX = "1";
      const sandboxed = await runEvidence(workspace, {
        artifact: request.artifact, command: ["/bin/echo", "sandboxed"], timeout_ms: 5000,
      });
      expect(sandboxed.status).toBe("pass");
      const denied = await runEvidence(workspace, {
        artifact: request.artifact, command: ["/bin/ls", os.userInfo().homedir], timeout_ms: 5000,
      });
      expect(denied.status).toBe("fail");
      expect(denied.details).toMatch(/exit=1|not permitted|denied/i);

      const escape = path.join(os.tmpdir(), `weft-evidence-escape-${process.pid}`);
      try {
        const writeDenied = await runEvidence(workspace, {
          artifact: request.artifact, command: ["/bin/sh", "-c", `touch ${JSON.stringify(escape)}`], timeout_ms: 5000,
        });
        expect(writeDenied.status).toBe("fail");
        expect(existsSync(escape)).toBe(false);
      } finally {
        rmSync(escape, { force: true });
      }
    }
  } finally {
    if (previous === undefined) delete process.env.WEFT_ALLOW_EVIDENCE_EXEC;
    else process.env.WEFT_ALLOW_EVIDENCE_EXEC = previous;
    if (previousSandbox === undefined) delete process.env.WEFT_EVIDENCE_SANDBOX;
    else process.env.WEFT_EVIDENCE_SANDBOX = previousSandbox;
  }
}, 15_000);

test("semantic matching corpus separates paraphrases from factual conflicts", () => {
  const finding = (title: string, issue: string, line: number, category = "correctness") => ({
    finding_id: `${title}:${line}`,
    category,
    rule_id: category,
    severity: "major" as const,
    location: { artifact_id: "snap", path: "example.txt", start_line: line, end_line: line },
    title,
    issue,
    evidence: [{ type: "source_reference" as const, reference: `example.txt:${line}` }],
    confidence: "high" as const,
    suggestion: "",
    verification_status: "unverified",
  });
  const result = (findings: ReturnType<typeof finding>[]) => ({
    verdict: "fail" as const,
    coverage: {
      checked_criteria: ["correctness", "regression"],
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    },
    findings,
  });
  const pair = (left: ReturnType<typeof finding>, right: ReturnType<typeof finding>) => aggregate([
    { job_id: "a", reviewer: "claude", status: "succeeded", result: result([left]) },
    { job_id: "b", reviewer: "codex", status: "succeeded", result: result([right]) },
  ]);

  const paraphrases = [
    pair(
      finding("missing input validation", "external input is not validated", 1),
      finding("unvalidated external input", "input validation missing", 10),
    ),
    pair(
      finding("权限校验缺失", "外部输入缺少校验", 1),
      finding("权限校验缺失", "外部输入未校验", 10),
    ),
    pair(
      finding("zero-denominator null guard removed",
        "the zero denominator guard is removed and division returns infinity instead of null", 1),
      finding("zero denominators no longer return null",
        "the zero check is removed so division returns infinity instead of null", 10),
    ),
    pair(
      finding("validation accepts negative and fractional values",
        "negative numbers and fractional values are accepted as valid", 1),
      finding("function accepts negative numbers",
        "negative and fractional values are accepted without validation", 10),
    ),
    pair(
      finding("sparse array holes become NaN values",
        "the loop converts sparse array holes to NaN entries", 1),
      finding("sparse arrays now produce NaN entries",
        "holes in sparse arrays are converted into NaN entries", 10),
    ),
  ];
  for (const match of paraphrases) {
    expect(match.findings).toHaveLength(1);
    expect(match.findings[0]).toMatchObject({ type: "CONSENSUS", match: "semantic" });
    expect(match.factual_conflicts).toEqual([]);
  }

  const conflicts = [
    pair(
      finding("missing input validation", "external input is not validated", 1),
      finding("race condition in cache", "concurrent writes corrupt the cache", 1),
    ),
    pair(
      finding("权限校验缺失", "外部输入缺少校验", 1),
      finding("缓存并发写入", "并发更新破坏缓存", 1),
    ),
    pair(
      finding("zero-denominator null guard removed",
        "the zero denominator guard is removed and division returns infinity instead of null", 1),
      finding("sparse array holes become NaN values",
        "the loop converts sparse array holes to NaN entries", 1),
    ),
    pair(
      finding("missing authorization check", "the operation does not check authorization", 1),
      finding("SQL injection risk", "untrusted SQL is concatenated into the query", 1),
    ),
  ];
  for (const conflict of conflicts) {
    expect(conflict.findings).toHaveLength(2);
    expect(conflict.factual_conflicts).toHaveLength(1);
    expect(decide(conflict)).toMatchObject({
      decision: "require_review", reason_codes: ["FACTUAL_CONFLICT"],
    });
  }

  const differentCategory = pair(
    finding("missing input validation", "external input is not validated", 1, "correctness"),
    finding("cache race", "concurrent writes corrupt the cache", 1, "regression"),
  );
  expect(differentCategory.findings).toHaveLength(2);
  expect(differentCategory.factual_conflicts).toEqual([]);
});

test("evidence and profiles are validated and influence the advisory decision", () => {
  const { workspace, state, request } = fixture();
  const now = new Date().toISOString();
  const digest = diffArtifact(workspace, request.artifact).content_digest;
  const queue = new Queue(state, workspace);
  try {
    const handle = queue.submit({
      ...request, review_profile: "security_review", idempotency_key: "evidence",
      evidence: [{
        type: "type_check", status: "fail", tool: "tsc", version: "1.0",
        artifact_digest: digest, executed_at: now,
      }],
    });
    const claimed = queue.claim("w1")!;
    expect(claimed.input.criteria.map(({ id }) => id)).toContain("SEC.INPUT_VALIDATION");
    const coverage = {
      checked_criteria: claimed.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    const result = normalizeResult(claimed.input, {
      verdict: "pass", coverage, findings: [], scope_note: "",
    });
    queue.finish(claimed.job_id, claimed.attempt, "succeeded", null, result);
    const decision = queue.get(handle.review_id).decision as {
      decision: string; reason_codes: string[]; evidence?: { failed: string[] };
    };
    expect(decision).toMatchObject({ decision: "require_review" });
    expect(decision.reason_codes).toContain("EVIDENCE_FAILED");
    expect(decision.evidence?.failed).toEqual(["type_check"]);

    let mismatch = "";
    try {
      queue.submit({
        ...request, idempotency_key: "evidence-mismatch",
        evidence: [{
          type: "type_check", status: "pass", tool: "tsc", version: "1.0",
          artifact_digest: "sha256:" + "1".repeat(64), executed_at: now,
        }],
      });
    } catch (error) {
      mismatch = String(error);
    }
    expect(mismatch).toMatch(/artifact_digest/);
    expect(() => queue.submit({ ...request, review_profile: "unknown", idempotency_key: "profile" }))
      .toThrow(/Unknown review profile/);
  } finally {
    queue.close();
  }
}, 10_000);

test("human resolution verifies findings and retry requeues failed jobs", () => {
  const { workspace, state, request } = fixture();
  const queue = new Queue(state, workspace);
  try {
    const resolvedHandle = queue.submit({ ...request, idempotency_key: "resolve" });
    const claimed = queue.claim("w1")!;
    const coverage = {
      checked_criteria: claimed.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    const result = normalizeResult(claimed.input, {
      verdict: "fail", coverage, scope_note: "",
      findings: [{
        category: "correctness", rule_id: "correctness", severity: "critical",
        location: { path: "example.txt", start_line: 1, end_line: 1 },
        title: "defect", issue: "defect",
        evidence: [{ type: "source_reference" as const, reference: "example.txt:1" }],
        confidence: "high" as const, suggestion: "fix",
      }],
    }) as { findings: Array<{ finding_id: string }> };
    queue.finish(claimed.job_id, claimed.attempt, "succeeded", null, result);
    const findingId = result.findings[0].finding_id;
    const resolved = queue.resolve({
      review_id: resolvedHandle.review_id,
      decision: "require_review",
      note: "confirmed by human",
      verified_findings: [{ job_id: claimed.job_id, finding_id: findingId }],
    });
    expect(resolved.decision).toMatchObject({ final_decision: "require_review" });
    expect(resolved.resolution).toMatchObject({ decision: "require_review", note: "confirmed by human" });
    expect((resolved.jobs[0].result as { findings: Array<{ verification_status: string }> })
      .findings[0].verification_status).toBe("verified");

    const retryHandle = queue.submit({ ...request, idempotency_key: "retry" });
    const failedJob = queue.claim("w2")!;
    queue.finish(failedJob.job_id, failedJob.attempt, "failed", "ADAPTER_EXECUTION_FAILED");
    expect(queue.get(retryHandle.review_id).status).toBe("failed");
    expect(queue.retry({ review_id: retryHandle.review_id }).status).toBe("queued");
    const retried = queue.claim("w3")!;
    const retryCoverage = {
      checked_criteria: retried.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    const retryResult = normalizeResult(retried.input, {
      verdict: "pass", coverage: retryCoverage, findings: [], scope_note: "",
    });
    queue.finish(retried.job_id, retried.attempt, "succeeded", null, retryResult);
    expect(queue.get(retryHandle.review_id).status).toBe("succeeded");
    expect(queue.get(retryHandle.review_id).attempts.map(({ status }) => status))
      .toEqual(["failed", "succeeded"]);
  } finally {
    queue.close();
  }
}, 10_000);

test("targeted re-review assesses prior findings and gates unresolved ones", () => {
  const { workspace, state, request } = fixture();
  const queue = new Queue(state, workspace);
  try {
    const initial = queue.submit({ ...request, idempotency_key: "initial" });
    const first = queue.claim("w1")!;
    const coverage = {
      checked_criteria: first.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    const initialResult = normalizeResult(first.input, {
      verdict: "fail", coverage, scope_note: "",
      findings: [{
        category: "correctness", rule_id: "correctness", severity: "critical",
        location: { path: "example.txt", start_line: 1, end_line: 1 },
        title: "defect", issue: "defect", suggestion: "fix",
        evidence: [{ type: "source_reference" as const, reference: "example.txt:1" }],
        confidence: "high" as const,
      }],
    }) as { findings: Array<{ finding_id: string }> };
    queue.finish(first.job_id, first.attempt, "succeeded", null, initialResult);
    queue.resolve({
      review_id: initial.review_id,
      note: "confirmed",
      verified_findings: [{ job_id: first.job_id, finding_id: initialResult.findings[0].finding_id }],
    });

    writeFileSync(path.join(workspace, "example.txt"), "after\nfixed\n");
    execFileSync("/usr/bin/git", ["-C", workspace, "commit", "-qam", "fix"], { stdio: "ignore" });
    const fixedRevision = execFileSync("/usr/bin/git", ["-C", workspace, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const artifact = {
      type: "git_diff" as const,
      base_revision: request.artifact.target_revision,
      target_revision: fixedRevision,
    };
    const rereview = queue.rereview({
      previous_review_id: initial.review_id,
      review_mode: "cross_review", generator: "claude", members: ["codex"],
      artifact, idempotency_key: "rereview-fixed",
    });
    expect(rereview).toMatchObject({
      review_type: "targeted_review", previous_review_id: initial.review_id,
    });
    const second = queue.claim("w2")!;
    expect(second.input.review_type).toBe("targeted_review");
    expect(second.input.previous_review?.findings).toEqual([
      expect.objectContaining({ prior_finding_id: "PF-1", severity: "critical", verified: true }),
    ]);
    const secondCoverage = {
      checked_criteria: second.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    const assessment = (
      status: "fixed" | "open" | "uncertain",
      evidence: Array<{ type: "source_reference"; reference: string }> = [],
    ) => ({
      prior_findings: [{ prior_finding_id: "PF-1", status, note: status, evidence }],
    });
    expect(() => normalizeResult(second.input, {
      verdict: "pass", coverage: secondCoverage, findings: [], scope_note: "", prior_findings: [],
    })).toThrow("must assess every prior finding");
    expect(() => normalizeResult(second.input, {
      verdict: "pass", coverage: secondCoverage, findings: [], scope_note: "", ...assessment("fixed"),
    })).toThrow("requires source_reference evidence");
    expect(() => normalizeResult(second.input, {
      verdict: "pass", coverage: secondCoverage, findings: [], scope_note: "",
      prior_findings: [{ prior_finding_id: "PF-2", status: "open", note: "", evidence: [] }],
    })).toThrow("Unknown prior finding");
    const fixedResult = normalizeResult(second.input, {
      verdict: "pass", coverage: secondCoverage, findings: [], scope_note: "",
      ...assessment("fixed", [{ type: "source_reference", reference: "example.txt:2" }]),
    });
    queue.finish(second.job_id, second.attempt, "succeeded", null, fixedResult);
    const fixedDecision = queue.get(rereview.review_id).decision as {
      decision: string;
      reason_codes: string[];
      prior_resolution: { fixed: number; open: number };
    };
    expect(fixedDecision).toMatchObject({
      decision: "pass",
      reason_codes: expect.arrayContaining(["NO_FINDINGS", "PRIOR_FINDINGS_FIXED"]),
      prior_resolution: { fixed: 1, open: 0 },
    });
    const fixedComparison = queue.compare({
      base_review_id: initial.review_id, target_review_id: rereview.review_id,
    });
    expect(fixedComparison).toMatchObject({
      comparison_version: "1.0",
      base: { review_id: initial.review_id },
      target: { review_id: rereview.review_id },
      decision: { base: "block", target: "pass", changed: true },
      findings: { summary: {
        base_total: 1, target_total: 0, persisting: 0, new: 0,
        resolved: 1, uncertain: 0, not_reported: 0,
      } },
      prior_resolution: { total: 1, fixed: 1, open: 0 },
    });
    expect(fixedComparison.findings.entries).toEqual([
      expect.objectContaining({
        status: "resolved", prior_finding_id: "PF-1", prior_status: "fixed",
        base: expect.objectContaining({ severity: "critical" }), target: null,
      }),
    ]);

    const openReview = queue.rereview({
      previous_review_id: initial.review_id,
      review_mode: "cross_review", generator: "claude", members: ["codex"],
      artifact, idempotency_key: "rereview-open",
    });
    const third = queue.claim("w3")!;
    const openCoverage = {
      checked_criteria: third.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    const openResult = normalizeResult(third.input, {
      verdict: "fail", coverage: openCoverage, scope_note: "",
      findings: [{
        category: "regression", rule_id: "regression", severity: "minor",
        location: { path: "example.txt", start_line: 2, end_line: 2 },
        title: "new issue", issue: "new issue", suggestion: "check",
        evidence: [{ type: "source_reference" as const, reference: "example.txt:2" }],
        confidence: "medium" as const,
      }],
      ...assessment("open"),
    });
    queue.finish(third.job_id, third.attempt, "succeeded", null, openResult);
    expect(queue.get(openReview.review_id).decision).toMatchObject({
      decision: "block",
      reason_codes: expect.arrayContaining(["PRIOR_CRITICAL_OPEN"]),
      prior_resolution: { open: 1 },
    });
    const openComparison = queue.compare({
      base_review_id: initial.review_id, target_review_id: openReview.review_id,
    });
    expect(openComparison.findings.summary).toMatchObject({
      base_total: 1, target_total: 1, persisting: 1, new: 1, resolved: 0, not_reported: 0,
    });
    expect(openComparison.findings.entries).toEqual([
      expect.objectContaining({
        status: "persisting", prior_status: "open", target: null,
        base: expect.objectContaining({ severity: "critical" }),
      }),
      expect.objectContaining({
        status: "new", base: null,
        target: expect.objectContaining({ rule_id: "regression", severity: "minor" }),
      }),
    ]);

    const chained = queue.rereview({
      previous_review_id: openReview.review_id,
      review_mode: "cross_review", generator: "claude", members: ["codex"],
      artifact, idempotency_key: "rereview-chained",
    });
    const fourth = queue.claim("w4")!;
    expect(fourth.input.previous_review?.review_id).toBe(openReview.review_id);
    expect(fourth.input.previous_review?.findings).toEqual([
      expect.objectContaining({ prior_finding_id: "PF-1", rule_id: "regression", severity: "minor" }),
      expect.objectContaining({
        prior_finding_id: "PF-2", rule_id: "correctness", severity: "critical", verified: true,
      }),
    ]);
    queue.cancel(chained.review_id);
  } finally {
    queue.close();
  }
}, 10_000);

test("proposal comparison ranks independent proposals without consensus aggregation", () => {
  const { workspace, state, request } = fixture();
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-C", workspace, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("checkout", "-q", request.artifact.base_revision);
  writeFileSync(path.join(workspace, "example.txt"), "proposal-b\n");
  git("commit", "-qam", "proposal-b");
  const proposalB = git("rev-parse", "HEAD");
  const queue = new Queue(state, workspace);
  try {
    const baseRequest = {
      base_revision: request.artifact.base_revision,
      proposals: [
        { proposal_id: "A", label: "after", target_revision: request.artifact.target_revision },
        { proposal_id: "B", label: "proposal-b", target_revision: proposalB },
      ],
      members: ["claude", "codex"],
      idempotency_key: "proposals",
    };
    const submitted = queue.compareProposals(baseRequest);
    expect(submitted).toMatchObject({ review_type: "proposal_comparison" });
    expect(submitted.jobs).toHaveLength(2);
    expect(submitted.jobs.map((job) => job.relationship)).toEqual(["independent", "independent"]);
    const first = queue.claim("p1")!;
    const second = queue.claim("p2")!;
    expect(first.input.proposals).toHaveLength(2);
    const output = (input: { criteria: Array<{ id: string }> }, order: string[]) => ({
      ranking: order,
      proposals: [
        {
          proposal_id: "A",
          scores: input.criteria.map((criterion) => ({
            criterion_id: criterion.id, score: 5, rationale: "A is stronger",
          })),
          strengths: ["clear"], weaknesses: [], summary: "A",
        },
        {
          proposal_id: "B",
          scores: input.criteria.map((criterion) => ({
            criterion_id: criterion.id, score: 3, rationale: "B is simpler",
          })),
          strengths: [], weaknesses: ["less complete"], summary: "B",
        },
      ],
      coverage: { evaluated_criteria: input.criteria.map((criterion) => criterion.id), limitations: [] },
      summary: "comparison",
    });
    const firstResult = normalizeProposalResult(first.input, output(first.input, ["A", "B"]));
    const secondResult = normalizeProposalResult(second.input, output(second.input, ["A", "B"]));
    queue.finish(first.job_id, first.attempt, "succeeded", null, firstResult);
    queue.finish(second.job_id, second.attempt, "succeeded", null, secondResult);

    const record = queue.get(submitted.review_id);
    expect(record).toMatchObject({
      review_type: "proposal_comparison", generator: null, review_mode: null,
    });
    const decision = record.decision as {
      decision: string;
      recommended_proposal_id: string | null;
      reason_codes: string[];
      proposal_comparison: {
        ranking: string[];
        proposals: Array<{ proposal_id: string; rank_mean: number; overall_mean: number }>;
        invalid_jobs: string[];
      };
    };
    expect(decision).toMatchObject({
      decision: "recommend",
      recommended_proposal_id: "A",
      reason_codes: ["UNANIMOUS_RECOMMENDATION"],
      proposal_comparison: { ranking: ["A", "B"], invalid_jobs: [] },
    });
    expect(decision.proposal_comparison.proposals[0]).toMatchObject({
      proposal_id: "A", rank_mean: 1, overall_mean: 5,
    });
    expect(decision.proposal_comparison.proposals[1]).toMatchObject({
      proposal_id: "B", rank_mean: 2, overall_mean: 3,
    });

    expect(() => normalizeProposalResult(first.input, {
      ...output(first.input, ["A", "B"]), ranking: ["A"],
    })).toThrow(/Ranking/);
    const missing = output(first.input, ["A", "B"]);
    missing.proposals = missing.proposals.slice(0, 1);
    expect(() => normalizeProposalResult(first.input, missing)).toThrow(/Every proposal/);
    expect(() => normalizeProposalResult(first.input, {
      ...output(first.input, ["A", "B"]),
      coverage: { evaluated_criteria: ["correctness"], limitations: [] },
    })).toThrow(/coverage/);
    expect(() => queue.rereview({
      previous_review_id: submitted.review_id,
      review_mode: request.review_mode,
      generator: request.generator,
      members: request.members,
      artifact: request.artifact,
      idempotency_key: "rereview-proposal",
    })).toThrow(/cannot be re-reviewed/);

    const conflict = queue.compareProposals({ ...baseRequest, idempotency_key: "proposals-conflict" });
    const third = queue.claim("p3")!;
    const fourth = queue.claim("p4")!;
    queue.finish(third.job_id, third.attempt, "succeeded", null,
      normalizeProposalResult(third.input, output(third.input, ["A", "B"])));
    queue.finish(fourth.job_id, fourth.attempt, "succeeded", null,
      normalizeProposalResult(fourth.input, output(fourth.input, ["B", "A"])));
    expect(queue.get(conflict.review_id).decision).toMatchObject({
      decision: "require_review", recommended_proposal_id: null, reason_codes: ["RANKING_CONFLICT"],
    });

    const failedReview = queue.compareProposals({ ...baseRequest, idempotency_key: "proposals-failed" });
    const failedJob = queue.claim("p5")!;
    queue.finish(failedJob.job_id, failedJob.attempt, "failed", "ADAPTER_EXECUTION_FAILED");
    expect(queue.stats({}).jobs.invalid).toBe(1);
    expect(queue.get(failedReview.review_id).status).toBe("queued");
    queue.cancel(failedReview.review_id);

    queue.upsertProfile({
      profile_id: "proposal_review",
      version: "proposal-v1",
      criteria: [{ id: "FIT", text: "Check that the proposal fits the requirements." }],
    });
    const customProposal = queue.compareProposals({
      ...baseRequest, review_profile: "proposal_review", idempotency_key: "proposals-custom",
    });
    const customJob = queue.claim("p6")!;
    expect(customJob.input.criteria.map(({ id }) => id)).toEqual(["FIT"]);
    expect(customJob.input.criteria_version).toBe("proposal-v1");
    queue.cancel(customProposal.review_id);
  } finally {
    queue.close();
  }
}, 10_000);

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
  const run = spawnSync(process.execPath, [tsx, "benchmark/compare.ts"], {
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

test("stats summarize decisions, findings, evidence, and latency", () => {
  const { workspace, state, request } = fixture();
  const queue = new Queue(state, workspace);
  try {
    const completed = queue.submit({
      ...request, review_profile: "security_review", idempotency_key: "stats-completed",
      evidence: [{
        type: "type_check", status: "pass", tool: "tsc", version: "1.0",
        artifact_digest: diffArtifact(workspace, request.artifact).content_digest,
        executed_at: new Date().toISOString(),
      }],
    });
    const job = queue.claim("w1")!;
    const coverage = {
      checked_criteria: job.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    const result = normalizeResult(job.input, {
      verdict: "fail", coverage, scope_note: "",
      findings: [{
        category: "security", rule_id: job.input.criteria[0].id, severity: "major",
        location: { path: "example.txt", start_line: 1, end_line: 1 },
        title: "issue", issue: "issue", suggestion: "fix",
        evidence: [{ type: "source_reference" as const, reference: "example.txt:1" }],
        confidence: "medium" as const,
      }],
    });
    queue.finish(job.job_id, job.attempt, "succeeded", null, result);
    const queued = queue.submit({ ...request, idempotency_key: "stats-queued" });

    const stats = queue.stats({});
    expect(stats.window).toMatchObject({ reviews: 2, completed: 1, since: null });
    expect(stats.reviews).toMatchObject({
      by_status: { succeeded: 1, queued: 1 },
      by_type: { code_review: 2 },
      by_profile: { security_review: 1, code_review: 1 },
      by_decision: { warn: 1, none: 1 },
      by_final_decision: { warn: 1, none: 1 },
      human_resolved: 0,
      human_resolution_rate: 0,
    });
    expect(stats.jobs).toMatchObject({
      total: 2, by_status: { succeeded: 1, queued: 1 }, invalid: 0, invalid_rate: 0,
    });
    expect(stats.findings).toMatchObject({
      total: 1, by_severity: { major: 1 }, by_type: { UNILATERAL: 1 }, verified: 0,
      unilateral_valid_rate: 0, consensus_valid_rate: null,
    });
    expect(stats.evidence).toMatchObject({
      reviews_with_evidence: 1, items: 1, by_status: { pass: 1 },
    });
    expect(stats.latency_ms.samples).toBe(1);
    expect(stats.latency_ms.p95).toEqual(expect.any(Number));

    expect(queue.stats({ review_profile: "security_review" }).window).toMatchObject({
      reviews: 1, completed: 1,
    });
    const future = new Date(Date.now() + 60_000).toISOString();
    expect(queue.stats({ since: future }).window.reviews).toBe(0);
    expect(() => queue.stats({ since: "not-a-date" })).toThrow(/valid timestamp/);
    expect(() => queue.compare({
      base_review_id: completed.review_id, target_review_id: completed.review_id,
    })).toThrow(/itself/);
    expect(() => queue.compare({
      base_review_id: completed.review_id, target_review_id: queued.review_id,
    })).toThrow(/has not completed/);
  } finally {
    queue.close();
  }
}, 10_000);

test("Phase 2 review tables gain the parent review column during migration", async () => {
  const { workspace, state, request } = fixture();
  const initial = new Queue(state, workspace);
  const submitted = initial.submit(request);
  initial.close();
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(state, "queue.sqlite"));
  db.exec("ALTER TABLE reviews DROP COLUMN parent_review_id");
  db.close();

  const queue = new Queue(state, workspace);
  try {
    expect(queue.get(submitted.review_id)).toMatchObject({
      review_type: "code_review", previous_review_id: null,
    });
  } finally {
    queue.close();
  }
}, 10_000);

test("CI check parses options and maps advisory decisions to exit codes", () => {
  const base = "a".repeat(40);
  const target = "b".repeat(40);
  const defaults = parseCheckArgs(["--base", base, "--target", target]);
  expect(defaults).toMatchObject({
    base_revision: base, target_revision: target,
    review_mode: "cross_review", generator: "claude", members: ["codex"],
    review_profile: "code_review", timeout_ms: 600_000, json: false,
  });
  expect(defaults.idempotency_key).toMatch(/^ci:[0-9a-f]{32}$/);
  const parallel = parseCheckArgs([
    "--base", base, "--target", target, "--mode", "parallel_review",
    "--generator", "claude", "--members", "claude,codex",
    "--profile", "security_review", "--timeout-ms", "500", "--json",
  ]);
  expect(parallel).toMatchObject({
    review_mode: "parallel_review", members: ["claude", "codex"],
    review_profile: "security_review", timeout_ms: 500, json: true,
  });
  expect(() => parseCheckArgs(["--base", base])).toThrow("--target is required");
  expect(() => parseCheckArgs(["--base", base, "--target", target, "--unknown", "x"]))
    .toThrow(/Unknown check option/);
  expect(() => parseCheckArgs(["--base", base, "--target", target, "--members", "claude,codex"]))
    .toThrow(/exactly one member/);
  expect(() => parseCheckArgs(["--base", base, "--target", target, "--members", "codex,codex"]))
    .toThrow(/distinct/);
  expect(checkExitCode({ status: "succeeded", decision: { decision: "pass" } })).toBe(0);
  expect(checkExitCode({ status: "succeeded", decision: { decision: "warn" } })).toBe(0);
  expect(checkExitCode({ status: "succeeded", decision: { decision: "block" } })).toBe(1);
  expect(checkExitCode({ status: "succeeded", decision: { decision: "require_review" } })).toBe(2);
  expect(checkExitCode({ status: "failed", decision: { decision: "incomplete" } })).toBe(3);
  expect(checkExitCode({ status: "cancelled", decision: null })).toBe(3);
  expect(checkExitCode({ status: "succeeded", decision: { decision: "pass", final_decision: "require_review" } }))
    .toBe(2);
});

test("CI check replays a completed review and exits by its decision", () => {
  const { workspace, home, request } = fixture();
  const state = path.join(home, ".weft", createHash("sha256").update(realpathSync(workspace)).digest("hex"));
  const queue = new Queue(state, workspace);
  try {
    queue.submit({
      action: "review", review_mode: "cross_review", generator: "claude", members: ["codex"],
      artifact: request.artifact, review_profile: "code_review", idempotency_key: "ci-completed",
    });
    const job = queue.claim("ci")!;
    const coverage = {
      checked_criteria: job.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    const result = normalizeResult(job.input, {
      verdict: "pass", coverage, findings: [], scope_note: "",
    });
    queue.finish(job.job_id, job.attempt, "succeeded", null, result);
  } finally {
    queue.close();
  }
  const cli = path.resolve("dist/src/cli.js");
  const run = spawnSync(process.execPath, [
    cli, "check", workspace,
    "--base", request.artifact.base_revision,
    "--target", request.artifact.target_revision,
    "--idempotency-key", "ci-completed", "--json",
  ], { env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 20_000 });
  expect(run.status).toBe(0);
  expect(JSON.parse(run.stdout)).toMatchObject({
    status: "succeeded",
    decision: { decision: "pass", final_decision: "pass" },
  });
}, 20_000);

test("CI check reports usage errors with a distinct exit code", () => {
  const { workspace, home, request } = fixture();
  const cli = path.resolve("dist/src/cli.js");
  const run = spawnSync(process.execPath, [
    cli, "check", workspace, "--target", request.artifact.target_revision,
  ], { env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 20_000 });
  expect(run.status).toBe(4);
  expect(run.stderr).toContain("--base is required");
}, 20_000);

test("CI check reports workspace errors with exit 4", () => {
  const { workspace, home } = fixture();
  const cli = path.resolve("dist/src/cli.js");
  const run = spawnSync(process.execPath, [
    cli, "check", path.join(workspace, "missing"),
  ], { env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 20_000 });
  expect(run.status).toBe(4);
}, 20_000);

test("CI check cancels at timeout when no worker is running", () => {
  const { workspace, home, request } = fixture();
  const cli = path.resolve("dist/src/cli.js");
  const run = spawnSync(process.execPath, [
    cli, "check", workspace,
    "--base", request.artifact.base_revision,
    "--target", request.artifact.target_revision,
    "--timeout-ms", "300", "--json",
  ], { env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 20_000 });
  expect(run.status).toBe(3);
  expect(JSON.parse(run.stdout)).toMatchObject({
    status: "cancelled", review_type: "code_review",
  });
}, 20_000);

test("legacy job attempts migrate into the attempts table", async () => {
  const { workspace, state, request } = fixture();
  const initial = new Queue(state, workspace);
  const submitted = initial.submit(request);
  initial.close();
  const started = new Date().toISOString();
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(state, "queue.sqlite"));
  const legacyAttempt = {
    id: "attempt-legacy", worker_id: "old-worker", started_at: started,
    process_group: 4242, process_started_at: started, status: "running",
  };
  db.prepare("UPDATE jobs SET attempts = ?, attempt_id = ? WHERE review_id = ?")
    .run(JSON.stringify([legacyAttempt]), legacyAttempt.id, submitted.review_id);
  db.exec("DROP TABLE attempts");
  db.exec("DELETE FROM schema_migrations");
  db.close();

  const queue = new Queue(state, workspace);
  try {
    const record = queue.get(submitted.review_id);
    expect(record.jobs[0].attempts).toEqual([
      expect.objectContaining({
        id: "attempt-legacy", worker_id: "old-worker", process_group: 4242, status: "running",
      }),
    ]);
    expect(record.attempts[0]).toMatchObject({ id: "attempt-legacy" });
  } finally {
    queue.close();
  }
}, 10_000);

test("legacy single-job rows migrate to session/job storage", async () => {
  const { workspace, state, request } = fixture();
  mkdirSync(state, { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  const input = freeze(workspace, request);
  const db = new DatabaseSync(path.join(state, "queue.sqlite"));
  db.exec(`CREATE TABLE reviews (
    review_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, key TEXT NOT NULL UNIQUE,
    request TEXT NOT NULL, input TEXT NOT NULL, attempts TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL, attempt_id TEXT, result TEXT, reason TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO reviews
    (review_id, job_id, key, request, input, attempts, status, attempt_id, result, reason, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, '[]', 'queued', NULL, NULL, NULL, ?, ?)`)
    .run("rev_legacy", "job_legacy", request.idempotency_key, JSON.stringify(request), JSON.stringify(input), now, now);
  db.close();

  const queue = new Queue(state, workspace);
  try {
    const backups = readdirSync(state).filter((name) => name.startsWith("queue.sqlite.bak-"));
    expect(backups).toHaveLength(1);
    expect(statSync(path.join(state, backups[0])).mode & 0o777).toBe(0o600);
    const record = queue.get("rev_legacy");
    expect(record.status).toBe("queued");
    expect(record.jobs).toHaveLength(1);
    expect(record.jobs[0]).toMatchObject({ job_id: "job_legacy", reviewer: "codex", job_status: "queued" });
  } finally {
    queue.close();
  }
}, 10_000);
