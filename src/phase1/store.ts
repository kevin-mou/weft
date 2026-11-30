import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { freeze, submitSchema, type ReviewInput, type Submit } from "./contract.js";

type Status = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "timed_out";
type Outcome = Exclude<Status, "queued" | "running">;
export interface Attempt {
  id: string;
  worker_id: string;
  started_at: string;
  process_group?: number;
  process_started_at?: string;
  process_observed_at?: string;
  finished_at?: string;
  status: Status | "interrupted";
  reason?: string;
}
interface Row {
  review_id: string;
  job_id: string;
  request: string;
  input: string;
  attempts: string;
  status: Status;
  attempt_id: string | null;
  result: string | null;
  reason: string | null;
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

export class Queue {
  private readonly db: DatabaseSync;

  constructor(state: string, private readonly workspace: string) {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(state, "queue.sqlite"));
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS reviews (
        review_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, key TEXT NOT NULL UNIQUE,
        request TEXT NOT NULL, input TEXT NOT NULL, attempts TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL, attempt_id TEXT, result TEXT, reason TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
    `);
  }

  close() { this.db.close(); }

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

  private row(id: string): Row | undefined {
    return this.db.prepare("SELECT * FROM reviews WHERE review_id = ?").get(id) as unknown as Row | undefined;
  }

  private handle(row: Row) {
    const request: Submit = JSON.parse(row.request);
    return {
      review_id: row.review_id,
      status: row.status,
      jobs: [{ job_id: row.job_id, reviewer: request.members[0], job_status: row.status }],
    };
  }

  submit(value: unknown) {
    const request = submitSchema.parse(value);
    if (request.generator === request.members[0]) throw new Error("Generator and reviewer must differ");
    const canonical = JSON.stringify(request);
    const lookup = () => this.db.prepare("SELECT * FROM reviews WHERE key = ?")
      .get(request.idempotency_key) as unknown as Row | undefined;
    const replay = (row: Row) => {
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
        (review_id, job_id, key, request, input, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`)
        .run(id, randomUUID(), request.idempotency_key, canonical, JSON.stringify(input), now, now);
      return { ...this.handle(this.row(id)!), poll_after_ms: 3000 };
    });
  }

  get(id: string) {
    const row = this.row(id);
    if (!row) throw new Error("Unknown review ID");
    const request: Submit = JSON.parse(row.request);
    return {
      ...this.handle(row),
      generator: request.generator,
      artifact_revisions: request.artifact,
      input: JSON.parse(row.input) as ReviewInput,
      attempts: JSON.parse(row.attempts) as Attempt[],
      result: row.result ? JSON.parse(row.result) as unknown : null,
      reason: row.reason,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  cancel(id: string) {
    return this.transaction(() => {
      const row = this.row(id);
      if (!row) throw new Error("Unknown review ID");
      if (row.status === "queued" || row.status === "running") {
        this.update(row, "cancelled", "CANCELLED");
      }
      return this.handle(this.row(id)!);
    });
  }

  claim(worker: string) {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM reviews WHERE status = 'queued' ORDER BY rowid LIMIT 1")
        .get() as unknown as Row | undefined;
      if (!row) return undefined;
      const attempt: Attempt = { id: randomUUID(), worker_id: worker, started_at: new Date().toISOString(), status: "running" };
      this.db.prepare(`UPDATE reviews SET status = 'running', attempt_id = ?, attempts = ?, updated_at = ?, reason = NULL
        WHERE review_id = ?`).run(attempt.id, JSON.stringify([...JSON.parse(row.attempts), attempt]), attempt.started_at, row.review_id);
      return { id: row.review_id, attempt: attempt.id, input: JSON.parse(row.input) as ReviewInput,
        reviewer: (JSON.parse(row.request) as Submit).members[0] };
    });
  }

  recordProcess(id: string, attemptId: string, group: number, processStartedAt?: string) {
    this.transaction(() => {
      const row = this.row(id);
      if (!row || row.attempt_id !== attemptId) return;
      const attempts: Attempt[] = JSON.parse(row.attempts);
      Object.assign(attempts.at(-1)!, {
        process_group: group,
        process_started_at: processStartedAt,
        process_observed_at: new Date().toISOString(),
      });
      this.db.prepare("UPDATE reviews SET attempts = ? WHERE review_id = ?").run(JSON.stringify(attempts), id);
    });
  }

  running(id: string, attempt: string): boolean {
    return this.db.prepare("SELECT 1 FROM reviews WHERE review_id = ? AND status = 'running' AND attempt_id = ?")
      .get(id, attempt) !== undefined;
  }

  finish(id: string, attempt: string, status: Outcome, reason: string | null, result?: unknown) {
    this.transaction(() => {
      const row = this.row(id);
      if (row?.status === "running" && row.attempt_id === attempt) this.update(row, status, reason, result);
    });
  }

  recover(groupGone: (group: number, startedAt?: string) => boolean) {
    this.transaction(() => {
      const rows = this.db.prepare("SELECT * FROM reviews WHERE status = 'running'").all() as unknown as Row[];
      for (const row of rows) {
        const attempt = (JSON.parse(row.attempts) as Attempt[]).at(-1);
        if (attempt?.process_group && groupGone(attempt.process_group, attempt.process_started_at)) {
          this.update(row, "queued", "WORKER_INTERRUPTED");
        } else {
          this.update(row, "failed", "RECOVERY_PROCESS_NOT_CONFIRMED");
        }
      }
    });
  }

  private update(row: Row, status: Status, reason: string | null, result?: unknown) {
    const attempts: Attempt[] = JSON.parse(row.attempts);
    const now = new Date().toISOString();
    if (row.status === "running") {
      Object.assign(attempts.at(-1)!, { status: status === "queued" ? "interrupted" : status, finished_at: now,
        reason: reason ?? undefined });
    }
    this.db.prepare(`UPDATE reviews SET status = ?, attempts = ?, updated_at = ?, reason = ?, result = ?
      WHERE review_id = ?`).run(status, JSON.stringify(attempts), now, reason, result === undefined ? null : JSON.stringify(result), row.review_id);
  }
}
