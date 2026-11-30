import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { freeze, submitSchema, type ReviewInput, type Reviewer, type Submit } from "./contract.js";
import { aggregate, type AggregationJob, type StoredResult } from "../phase2/aggregate.js";
import { decide } from "../phase2/policy.js";

type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "timed_out";
type SessionStatus = JobStatus | "incomplete";
type Outcome = Exclude<JobStatus, "queued" | "running">;

export interface Attempt {
  id: string;
  worker_id: string;
  started_at: string;
  process_group?: number;
  process_started_at?: string;
  process_observed_at?: string;
  finished_at?: string;
  status: JobStatus | "interrupted";
  reason?: string;
}

interface ReviewRow {
  review_id: string;
  key: string;
  request: string;
  input: string;
  status: SessionStatus;
  decision: string | null;
  created_at: string;
  updated_at: string;
}

interface JobRow {
  job_id: string;
  review_id: string;
  reviewer: string;
  status: JobStatus;
  attempt_id: string | null;
  attempts: string;
  result: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

interface LegacyRow {
  review_id: string;
  key: string;
  request: string;
  input: string;
  status: string;
  job_id?: string;
  attempt_id?: string | null;
  attempts?: string;
  result?: string | null;
  reason?: string | null;
  created_at: string;
  updated_at: string;
}

export function workerLock(state: string): DatabaseSync {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(state, "worker-lock.sqlite"));
  try {
    db.exec("BEGIN EXCLUSIVE");
    return db;
  } catch (error) {
    db.close();
    if (String(error).includes("locked")) throw new Error("A Worker already owns this workspace");
    throw error;
  }
}

function validateRequest(request: Submit) {
  if (new Set(request.members).size !== request.members.length) {
    throw new Error("Members must be distinct");
  }
  if (request.review_mode === "cross_review") {
    if (request.members.length !== 1) throw new Error("cross_review requires exactly one reviewer");
    if (request.members[0] === request.generator) throw new Error("Generator and reviewer must differ");
  } else if (request.members.length < 2) {
    throw new Error("parallel_review requires at least two distinct reviewers");
  }
}

export class Queue {
  private readonly db: DatabaseSync;

  constructor(state: string, private readonly workspace: string) {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(state, "queue.sqlite"));
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    this.migrate();
  }

  close() { this.db.close(); }

  private tableNames(): Set<string> {
    const rows = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as unknown as Array<{ name: string }>;
    return new Set(rows.map((row) => row.name));
  }

  private columns(table: string): string[] {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  private migrate() {
    this.transaction(() => {
      const tables = this.tableNames();
      if (tables.has("reviews") && this.columns("reviews").includes("job_id")) {
        this.db.exec("ALTER TABLE reviews RENAME TO reviews_v1");
        tables.delete("reviews");
        tables.add("reviews_v1");
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS reviews (
          review_id TEXT PRIMARY KEY,
          key TEXT NOT NULL UNIQUE,
          request TEXT NOT NULL,
          input TEXT NOT NULL,
          status TEXT NOT NULL,
          decision TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS jobs (
          job_id TEXT PRIMARY KEY,
          review_id TEXT NOT NULL,
          reviewer TEXT NOT NULL,
          status TEXT NOT NULL,
          attempt_id TEXT,
          attempts TEXT NOT NULL DEFAULT '[]',
          result TEXT,
          reason TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS jobs_review_status ON jobs(review_id, status);
      `);
      if (tables.has("reviews_v1")) this.migrateLegacy();
    });
  }

  private migrateLegacy() {
    const legacy = this.db.prepare("SELECT * FROM reviews_v1").all() as unknown as LegacyRow[];
    for (const row of legacy) {
      const request = JSON.parse(row.request) as Submit;
      const reviewer = request.members[0];
      this.db.prepare(`INSERT INTO reviews
        (review_id, key, request, input, status, decision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`)
        .run(row.review_id, row.key, row.request, row.input, row.status, row.created_at, row.updated_at);
      this.db.prepare(`INSERT INTO jobs
        (job_id, review_id, reviewer, status, attempt_id, attempts, result, reason, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          row.job_id ?? randomUUID(), row.review_id, reviewer, row.status,
          row.attempt_id ?? null, row.attempts ?? "[]", row.result ?? null, row.reason ?? null,
          row.created_at, row.updated_at,
        );
    }
    this.db.exec("DROP TABLE reviews_v1");
  }

  private transaction<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = action();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private reviewRow(id: string): ReviewRow | undefined {
    return this.db.prepare("SELECT * FROM reviews WHERE review_id = ?").get(id) as unknown as ReviewRow | undefined;
  }

  private jobRows(reviewId: string): JobRow[] {
    return this.db.prepare("SELECT * FROM jobs WHERE review_id = ? ORDER BY rowid").all(reviewId) as unknown as JobRow[];
  }

  private jobRow(id: string): JobRow | undefined {
    return this.db.prepare("SELECT * FROM jobs WHERE job_id = ?").get(id) as unknown as JobRow | undefined;
  }

  private relationship(request: Submit, reviewer: string): "same_tool" | "heterogeneous" {
    return reviewer === request.generator ? "same_tool" : "heterogeneous";
  }

  private handle(row: ReviewRow) {
    const request = JSON.parse(row.request) as Submit;
    return {
      review_id: row.review_id,
      status: row.status,
      jobs: this.jobRows(row.review_id).map((job) => ({
        job_id: job.job_id,
        reviewer: job.reviewer,
        job_status: job.status,
        relationship: this.relationship(request, job.reviewer),
      })),
    };
  }

  submit(value: unknown) {
    const request = submitSchema.parse(value);
    validateRequest(request);
    const canonical = JSON.stringify(request);
    const lookup = () => this.db.prepare("SELECT * FROM reviews WHERE key = ?")
      .get(request.idempotency_key) as unknown as ReviewRow | undefined;
    const replay = (row: ReviewRow) => {
      if (row.request !== canonical) throw new Error("Idempotency key already used for a different request");
      return { ...this.handle(row), poll_after_ms: 3000 };
    };
    const existing = lookup();
    if (existing) return replay(existing);

    let input: ReviewInput;
    try {
      input = freeze(this.workspace, request);
    } catch (error) {
      const concurrent = lookup();
      if (concurrent) return replay(concurrent);
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw new Error("The selected diff exceeds the 512 KiB review input limit");
      }
      throw error instanceof Error ? error : new Error(String(error));
    }

    return this.transaction(() => {
      const concurrent = lookup();
      if (concurrent) return replay(concurrent);
      const id = randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO reviews
        (review_id, key, request, input, status, decision, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'queued', NULL, ?, ?)`)
        .run(id, request.idempotency_key, canonical, JSON.stringify(input), now, now);
      for (const reviewer of request.members) {
        this.db.prepare(`INSERT INTO jobs
          (job_id, review_id, reviewer, status, attempt_id, attempts, result, reason, created_at, updated_at)
          VALUES (?, ?, ?, 'queued', NULL, '[]', NULL, NULL, ?, ?)`)
          .run(randomUUID(), id, reviewer, now, now);
      }
      return { ...this.handle(this.reviewRow(id)!), poll_after_ms: 3000 };
    });
  }

  get(id: string) {
    const row = this.reviewRow(id);
    if (!row) throw new Error("Unknown review ID");
    const request = JSON.parse(row.request) as Submit;
    const jobs = this.jobRows(id).map((job) => ({
      job_id: job.job_id,
      reviewer: job.reviewer,
      job_status: job.status,
      relationship: this.relationship(request, job.reviewer),
      attempts: JSON.parse(job.attempts) as Attempt[],
      result: job.result ? JSON.parse(job.result) as unknown : null,
      reason: job.reason,
      created_at: job.created_at,
      updated_at: job.updated_at,
    }));
    const single = jobs.length === 1 ? jobs[0] : undefined;
    return {
      ...this.handle(row),
      generator: request.generator,
      review_mode: request.review_mode,
      artifact_revisions: request.artifact,
      input: JSON.parse(row.input) as ReviewInput,
      jobs,
      attempts: single?.attempts ?? [],
      result: single?.result ?? null,
      reason: single?.reason ?? null,
      decision: row.decision ? JSON.parse(row.decision) as unknown : null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  cancel(id: string) {
    return this.transaction(() => {
      const row = this.reviewRow(id);
      if (!row) throw new Error("Unknown review ID");
      if (row.status === "queued" || row.status === "running") {
        const jobs = this.jobRows(id);
        for (const job of jobs) {
          if (job.status === "queued" || job.status === "running") {
            this.updateJob(job, "cancelled", "CANCELLED");
          }
        }
        this.db.prepare("UPDATE reviews SET status = 'cancelled', decision = NULL, updated_at = ? WHERE review_id = ?")
          .run(new Date().toISOString(), id);
      }
      return this.handle(this.reviewRow(id)!);
    });
  }

  claim(worker: string) {
    return this.transaction(() => {
      const job = this.db.prepare(`SELECT j.* FROM jobs j JOIN reviews r ON r.review_id = j.review_id
        WHERE j.status = 'queued' AND r.status IN ('queued', 'running') ORDER BY j.rowid LIMIT 1`)
        .get() as unknown as JobRow | undefined;
      if (!job) return undefined;
      const now = new Date().toISOString();
      const attempt: Attempt = {
        id: randomUUID(), worker_id: worker, started_at: now, status: "running",
      };
      this.db.prepare(`UPDATE jobs SET status = 'running', attempt_id = ?, attempts = ?,
        result = NULL, reason = NULL, updated_at = ? WHERE job_id = ?`)
        .run(attempt.id, JSON.stringify([...JSON.parse(job.attempts) as Attempt[], attempt]), now, job.job_id);
      this.db.prepare("UPDATE reviews SET status = 'running', updated_at = ? WHERE review_id = ?")
        .run(now, job.review_id);
      const review = this.reviewRow(job.review_id)!;
      return {
        id: job.review_id,
        job_id: job.job_id,
        attempt: attempt.id,
        input: JSON.parse(review.input) as ReviewInput,
        reviewer: job.reviewer as Reviewer,
      };
    });
  }

  recordProcess(jobId: string, attemptId: string, group: number, processStartedAt?: string) {
    this.transaction(() => {
      const job = this.jobRow(jobId);
      if (!job || job.attempt_id !== attemptId) return;
      const attempts: Attempt[] = JSON.parse(job.attempts);
      Object.assign(attempts.at(-1)!, {
        process_group: group,
        process_started_at: processStartedAt,
        process_observed_at: new Date().toISOString(),
      });
      this.db.prepare("UPDATE jobs SET attempts = ? WHERE job_id = ?").run(JSON.stringify(attempts), jobId);
    });
  }

  running(jobId: string, attempt: string): boolean {
    return this.db.prepare("SELECT 1 FROM jobs WHERE job_id = ? AND status = 'running' AND attempt_id = ?")
      .get(jobId, attempt) !== undefined;
  }

  finish(jobId: string, attempt: string, status: Outcome, reason: string | null, result?: unknown) {
    this.transaction(() => {
      const job = this.jobRow(jobId);
      if (!job || job.status !== "running" || job.attempt_id !== attempt) return;
      this.updateJob(job, status, reason, result);
      this.refreshReview(job.review_id);
    });
  }

  recover(groupGone: (group: number, startedAt?: string) => boolean) {
    this.transaction(() => {
      const jobs = this.db.prepare("SELECT * FROM jobs WHERE status = 'running'").all() as unknown as JobRow[];
      const reviews = new Set<string>();
      for (const job of jobs) {
        const attempt = (JSON.parse(job.attempts) as Attempt[]).at(-1);
        if (attempt?.process_group && groupGone(attempt.process_group, attempt.process_started_at)) {
          const attempts = JSON.parse(job.attempts) as Attempt[];
          Object.assign(attempts.at(-1)!, {
            status: "interrupted", finished_at: new Date().toISOString(), reason: "WORKER_INTERRUPTED",
          });
          this.db.prepare(`UPDATE jobs SET status = 'queued', attempts = ?, result = NULL,
            reason = 'WORKER_INTERRUPTED', updated_at = ? WHERE job_id = ?`)
            .run(JSON.stringify(attempts), new Date().toISOString(), job.job_id);
        } else {
          this.updateJob(job, "failed", "RECOVERY_PROCESS_NOT_CONFIRMED");
        }
        reviews.add(job.review_id);
      }
      for (const reviewId of reviews) this.refreshReview(reviewId);
    });
  }

  private updateJob(job: JobRow, status: Outcome, reason: string | null, result?: unknown) {
    const attempts = JSON.parse(job.attempts) as Attempt[];
    const now = new Date().toISOString();
    if (job.status === "running" && attempts.length > 0) {
      Object.assign(attempts.at(-1)!, {
        status, finished_at: now, reason: reason ?? undefined,
      });
    }
    this.db.prepare(`UPDATE jobs SET status = ?, attempts = ?, reason = ?, result = ?, updated_at = ?
      WHERE job_id = ?`)
      .run(status, JSON.stringify(attempts), reason, result === undefined ? null : JSON.stringify(result), now, job.job_id);
  }

  private refreshReview(reviewId: string) {
    const jobs = this.jobRows(reviewId);
    if (jobs.length === 0) return;
    let status: SessionStatus;
    if (jobs.some((job) => job.status === "running")) status = "running";
    else if (jobs.some((job) => job.status === "queued")) status = "queued";
    else {
      const statuses = new Set(jobs.map((job) => job.status));
      status = statuses.size === 1 ? [...statuses][0] as JobStatus : "incomplete";
    }

    let decision: string | null = null;
    if (status !== "queued" && status !== "running" && status !== "cancelled") {
      const aggregationJobs: AggregationJob[] = jobs.map((job) => ({
        job_id: job.job_id,
        reviewer: job.reviewer,
        status: job.status,
        result: job.result ? JSON.parse(job.result) as StoredResult : null,
      }));
      const aggregation = aggregate(aggregationJobs);
      decision = JSON.stringify({ ...decide(aggregation), aggregation });
    }
    this.db.prepare("UPDATE reviews SET status = ?, decision = ?, updated_at = ? WHERE review_id = ?")
      .run(status, decision, new Date().toISOString(), reviewId);
  }
}
