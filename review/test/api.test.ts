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
  const marker = path.join(home, "evidence-marker");
  const submitArgs = {
    ...request,
    evidence_commands: [{
      command: [process.execPath, "-e", 'setTimeout(() => require("node:fs").appendFileSync(process.argv[1], "x"), 450)', marker], timeout_ms: 5000,
    }],
  };
  const concurrentClient = await connect();
  const submissions = await Promise.all([
    client.callTool({ name: "weft.submit", arguments: submitArgs }),
    concurrentClient.callTool({ name: "weft.submit", arguments: submitArgs }),
  ]).finally(() => concurrentClient.close());
  const submitted = submissions.find((result) => !result.isError)!;
  expect(submissions.filter((result) => result.isError)).toHaveLength(1);
  expect(JSON.stringify(submissions.find((result) => result.isError))).toContain("already reserved");
  const handle = submitted.structuredContent as { review_id: string };
  expect(handle).toMatchObject({ status: "queued" });
  const replay = await client.callTool({ name: "weft.submit", arguments: submitArgs });
  expect(replay.structuredContent).toMatchObject({ review_id: handle.review_id });
  expect(readFileSync(marker, "utf8")).toBe("x");
  await client.close();
  const reconnect = await connect();
  try {
    const args = { review_id: handle.review_id };
    expect((await reconnect.callTool({ name: "weft.get", arguments: args })).structuredContent)
      .toMatchObject({
        status: "queued",
        input: { evidence: [expect.objectContaining({ status: "pass", tool: process.execPath })] },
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
    writeFileSync(path.join(workspace, "example.txt"), "dirty working copy\n");
    const passed = await runEvidence(workspace, {
      artifact: request.artifact, command: ["/bin/cat", "example.txt"], timeout_ms: 5000,
    });
    expect(passed).toMatchObject({ status: "pass", tool: "/bin/cat" });
    expect(passed.artifact_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(passed.details).toContain("stdout");
    expect(passed.details).toContain("after\n");
    expect(passed.details).not.toContain("dirty working copy");
    expect(readFileSync(path.join(workspace, "example.txt"), "utf8")).toBe("dirty working copy\n");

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
  const check = (...options: string[]) => spawnSync(process.execPath, [
    cli, "check", workspace,
    "--base", request.artifact.base_revision,
    "--target", request.artifact.target_revision,
    "--timeout-ms", "300", "--json", ...options,
  ], { env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 20_000 });
  const run = check();
  expect(run.status).toBe(3);
  const first = JSON.parse(run.stdout);
  expect(first).toMatchObject({ status: "cancelled", review_type: "code_review" });
  expect(JSON.parse(check().stdout).review_id).toBe(first.review_id);
  const rerun = check("--fresh");
  expect(rerun.status).toBe(3);
  expect(JSON.parse(rerun.stdout).review_id).not.toBe(first.review_id);
  expect(check("--fresh", "--idempotency-key", "explicit").status).toBe(4);
}, 20_000);

