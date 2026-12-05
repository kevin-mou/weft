import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Submit } from "../contracts/review.js";
import type { Attempt } from "./types.js";
import { refreshReview } from "./rows.js";

export const SCHEMA_VERSION = 4;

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

export function openDatabase(state: string): DatabaseSync {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(state, "queue.sqlite"));
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
  try {
    backupBeforeMigration(db, state);
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = action();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function schemaVersion(db: DatabaseSync): number {
  const row = db.prepare("SELECT MAX(version) AS version FROM schema_migrations")
    .get() as unknown as { version: number | null } | undefined;
  return row?.version ?? 0;
}

function tableNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as unknown as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function columns(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function backupBeforeMigration(db: DatabaseSync, state: string) {
  const tables = tableNames(db);
  if (!tables.has("reviews")) return;
  let version = 0;
  if (tables.has("schema_migrations")) version = schemaVersion(db);
  const needsMigration = version < SCHEMA_VERSION ||
    !tables.has("attempts") ||
    !tables.has("profiles") ||
    !columns(db, "reviews").includes("parent_review_id");
  if (!needsMigration) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = path.join(state, `queue.sqlite.bak-${stamp}-${randomUUID().slice(0, 8)}`);
  db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  chmodSync(backup, 0o600);
}

function migrate(db: DatabaseSync) {
  transaction(db, () => {
    const tables = tableNames(db);
    if (tables.has("reviews") && columns(db, "reviews").includes("job_id")) {
      db.exec("ALTER TABLE reviews RENAME TO reviews_v1");
      tables.delete("reviews");
      tables.add("reviews_v1");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS reviews (
        review_id TEXT PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        request TEXT NOT NULL,
        input TEXT NOT NULL,
        status TEXT NOT NULL,
        decision TEXT,
        parent_review_id TEXT,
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
      CREATE TABLE IF NOT EXISTS attempts (
        attempt_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        process_group INTEGER,
        process_started_at TEXT,
        process_observed_at TEXT,
        finished_at TEXT,
        status TEXT NOT NULL,
        reason TEXT
      );
      CREATE INDEX IF NOT EXISTS attempts_job_started ON attempts(job_id, started_at);
      CREATE TABLE IF NOT EXISTS resolutions (
        resolution_id TEXT PRIMARY KEY,
        review_id TEXT NOT NULL,
        decision TEXT,
        note TEXT NOT NULL DEFAULT '',
        verified_findings TEXT NOT NULL DEFAULT '[]',
        invalidated_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS resolutions_review ON resolutions(review_id);
      CREATE TABLE IF NOT EXISTS evidence_submissions (
        key TEXT PRIMARY KEY,
        request TEXT NOT NULL,
        token TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS profiles (
        profile_id TEXT PRIMARY KEY,
        version TEXT NOT NULL,
        criteria TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
    const currentVersion = schemaVersion(db);
    if (!columns(db, "reviews").includes("parent_review_id")) {
      db.exec("ALTER TABLE reviews ADD COLUMN parent_review_id TEXT");
    }
    if (tables.has("reviews_v1")) migrateLegacy(db);
    if (currentVersion < 3) migrateAttempts(db);
    if (!columns(db, "resolutions").includes("invalidated_at")) {
      db.exec("ALTER TABLE resolutions ADD COLUMN invalidated_at TEXT");
    }
    if (currentVersion < 4) {
      const completed = db.prepare("SELECT review_id FROM reviews WHERE decision IS NOT NULL").all();
      for (const { review_id } of completed) refreshReview(db, String(review_id), false);
    }
    db.prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
      .run(SCHEMA_VERSION, new Date().toISOString());
  });
}

function migrateLegacy(db: DatabaseSync) {
  const legacy = db.prepare("SELECT * FROM reviews_v1").all() as unknown as LegacyRow[];
  for (const row of legacy) {
    const request = JSON.parse(row.request) as Submit;
    const reviewer = request.members[0];
    db.prepare(`INSERT INTO reviews
      (review_id, key, request, input, status, decision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`)
      .run(row.review_id, row.key, row.request, row.input, row.status, row.created_at, row.updated_at);
    db.prepare(`INSERT INTO jobs
      (job_id, review_id, reviewer, status, attempt_id, attempts, result, reason, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        row.job_id ?? randomUUID(), row.review_id, reviewer, row.status,
        row.attempt_id ?? null, row.attempts ?? "[]", row.result ?? null, row.reason ?? null,
        row.created_at, row.updated_at,
      );
  }
  db.exec("DROP TABLE reviews_v1");
}

function migrateAttempts(db: DatabaseSync) {
  const rows = db.prepare("SELECT job_id, attempts FROM jobs WHERE attempts != '[]'").all() as unknown as Array<{ job_id: string; attempts: string }>;
  const insert = db.prepare(`INSERT OR IGNORE INTO attempts
    (attempt_id, job_id, worker_id, started_at, process_group, process_started_at, process_observed_at, finished_at, status, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of rows) {
    let attempts: Attempt[];
    try {
      attempts = JSON.parse(row.attempts) as Attempt[];
    } catch {
      continue;
    }
    if (!Array.isArray(attempts)) continue;
    for (const attempt of attempts) {
      if (!attempt.id) continue;
      insert.run(
        attempt.id, row.job_id, attempt.worker_id ?? "legacy",
        attempt.started_at ?? new Date().toISOString(),
        attempt.process_group ?? null, attempt.process_started_at ?? null,
        attempt.process_observed_at ?? null, attempt.finished_at ?? null,
        attempt.status ?? "interrupted", attempt.reason ?? null,
      );
    }
  }
}
