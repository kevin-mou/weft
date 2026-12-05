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

test("crash after spawn but before process registration fails closed", async () => {
  const { workspace, home, request } = fixture();
  const { createHash } = await import("node:crypto");
  const { pathToFileURL } = await import("node:url");
  const { groupAlive } = await import("../../src/adapters/spawn.js");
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


test("custom criteria profiles are versioned and used by reviews", () => {
  const { workspace, state, request } = fixture();
  const queue = new Queue(state, workspace);
  try {
    expect(queue.schemaVersion()).toBe(4);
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

test("retry preserves verification on successful sibling jobs and retains invalidated decisions", () => {
  const { workspace, state, request } = fixture();
  const queue = new Queue(state, workspace);
  try {
    const handle = queue.submit({ ...request, review_mode: "parallel_review", members: ["claude", "codex"] });
    const first = queue.claim("w")!;
    const result = normalizeResult(first.input, {
      verdict: "fail", scope_note: "",
      coverage: { checked_criteria: [], unchecked_criteria: [], inspected_artifacts: [], limitations: [] },
      findings: ["first issue", "second issue"].map((title) => ({
        category: "correctness", rule_id: "correctness", severity: "critical",
        location: null, title, issue: title,
        evidence: [{ type: "source_reference", reference: "example.txt" }],
        confidence: "high", suggestion: "fix",
      })),
    });
    queue.finish(first.job_id, first.attempt, "succeeded", null, result);
    const second = queue.claim("w")!;
    queue.finish(second.job_id, second.attempt, "failed", "TEST_FAILURE");
    queue.resolve({
      review_id: handle.review_id, decision: "warn", note: "Reviewed manually",
      verified_findings: result.findings.map(({ finding_id }) => ({ job_id: first.job_id, finding_id })),
    });
    queue.retry({ review_id: handle.review_id, job_id: second.job_id });
    const record = queue.get(handle.review_id);
    expect(record.resolution).toBeNull();
    expect(record.resolution_history).toMatchObject([{ note: "Reviewed manually", invalidated_at: expect.any(String) }]);
    expect(record.jobs[0].result).toMatchObject({
      findings: [{ verification_status: "verified" }, { verification_status: "verified" }],
    });
    const retried = queue.claim("w")!;
    queue.finish(retried.job_id, retried.attempt, "succeeded", null, {
      verdict: "pass", coverage: { checked_criteria: [], inspected_artifacts: [] }, findings: [],
    });
    expect(queue.get(handle.review_id).decision).toMatchObject({ final_decision: "require_review" });
  } finally {
    queue.close();
  }
});

test("schema upgrade recalculates stored decisions using the corrected policy", async () => {
  const { workspace, state, request } = fixture();
  const queue = new Queue(state, workspace);
  const handle = queue.submit(request);
  const job = queue.claim("w")!;
  queue.finish(job.job_id, job.attempt, "succeeded", null, {
    verdict: "inconclusive", scope_note: "",
    coverage: { checked_criteria: [], unchecked_criteria: [], inspected_artifacts: [], limitations: [] },
    findings: [{ finding_id: "F-1", category: "correctness", severity: "minor", title: "example" }],
  });
  const original = queue.get(handle.review_id);
  queue.close();

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(state, "queue.sqlite"));
  db.exec("DELETE FROM schema_migrations WHERE version = 4; INSERT OR IGNORE INTO schema_migrations VALUES (3, '2026-01-01');");
  db.prepare("UPDATE reviews SET decision = ? WHERE review_id = ?")
    .run(JSON.stringify({ decision: "pass_with_notes", final_decision: "pass_with_notes" }), handle.review_id);
  db.close();

  const upgraded = new Queue(state, workspace);
  try {
    expect(upgraded.schemaVersion()).toBe(4);
    expect(upgraded.get(handle.review_id)).toMatchObject({
      updated_at: original.updated_at,
      decision: { decision: "incomplete", final_decision: "incomplete", policy_version: "1.1" },
    });
  } finally {
    upgraded.close();
  }
});
