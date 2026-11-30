import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  freeze, resolutionSchema, rereviewSchema, retrySchema, submitSchema,
  type PreviousFinding, type PreviousReview, type Rereview, type ReviewInput, type Reviewer, type Submit,
} from "../contracts/review.js";
import { aggregate, type Aggregation, type AggregationJob, type StoredResult } from "../review/aggregate.js";
import { allProfiles, criteriaProfile, type CriteriaProfile, type Criterion } from "../catalog/builtin.js";
import { decide, type PriorResolutionSummary } from "../review/policy.js";
import { profileDeleteSchema, profileUpsertSchema, type ProfileDelete, type ProfileUpsert, type RuntimeProfile } from "../catalog/profiles.js";
import { compareSchema, compareReviews } from "../analysis/compare.js";
import type { ReviewRecord } from "../analysis/record.js";
import { statsSchema, summarize } from "../analysis/stats.js";
import {
  aggregateProposals, decideProposals, freezeProposals, proposalComparisonSchema,
  type ProposalComparison, type ProposalJobResult,
} from "../proposals/index.js";

type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "timed_out";
type SessionStatus = JobStatus | "incomplete";
type Outcome = Exclude<JobStatus, "queued" | "running">;
const SCHEMA_VERSION = 3;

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
  parent_review_id: string | null;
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

interface AttemptRow {
  attempt_id: string;
  job_id: string;
  worker_id: string;
  started_at: string;
  process_group: number | null;
  process_started_at: string | null;
  process_observed_at: string | null;
  finished_at: string | null;
  status: string;
  reason: string | null;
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

interface ResolutionRow {
  resolution_id: string;
  review_id: string;
  decision: string | null;
  note: string;
  verified_findings: string;
  created_at: string;
}

interface StoredDecision {
  decision?: string;
  final_decision?: string;
  reason_codes?: string[];
  human_resolution?: unknown;
  prior_resolution?: PriorResolutionSummary;
  aggregation?: Aggregation;
  proposal_comparison?: { invalid_jobs?: string[] };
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

function validateRequest(request: Pick<Submit, "review_mode" | "generator" | "members">) {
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

type StoredRequest =
  | Submit
  | (Omit<Rereview, "review_profile"> & { review_profile: string })
  | ProposalComparison;

export class Queue {
  private readonly db: DatabaseSync;

  constructor(state: string, private readonly workspace: string) {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(state, "queue.sqlite"));
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    this.backupBeforeMigration(state);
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

  private backupBeforeMigration(state: string) {
    const tables = this.tableNames();
    if (!tables.has("reviews")) return;
    let version = 0;
    if (tables.has("schema_migrations")) {
      const row = this.db.prepare("SELECT MAX(version) AS version FROM schema_migrations")
        .get() as unknown as { version: number | null } | undefined;
      version = row?.version ?? 0;
    }
    const needsMigration = version < SCHEMA_VERSION ||
      !tables.has("attempts") ||
      !tables.has("profiles") ||
      !this.columns("reviews").includes("parent_review_id");
    if (!needsMigration) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = path.join(state, `queue.sqlite.bak-${stamp}-${randomUUID().slice(0, 8)}`);
    this.db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
    chmodSync(backup, 0o600);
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
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS resolutions_review ON resolutions(review_id);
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
      const currentVersion = this.schemaVersion();
      if (!this.columns("reviews").includes("parent_review_id")) {
        this.db.exec("ALTER TABLE reviews ADD COLUMN parent_review_id TEXT");
      }
      if (tables.has("reviews_v1")) this.migrateLegacy();
      if (currentVersion < SCHEMA_VERSION) this.migrateAttempts();
      this.db.prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(SCHEMA_VERSION, new Date().toISOString());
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

  private migrateAttempts() {
    const rows = this.db.prepare("SELECT job_id, attempts FROM jobs WHERE attempts != '[]'").all() as unknown as Array<{ job_id: string; attempts: string }>;
    const insert = this.db.prepare(`INSERT OR IGNORE INTO attempts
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

  private attemptsFor(jobId: string): Attempt[] {
    const rows = this.db.prepare("SELECT * FROM attempts WHERE job_id = ? ORDER BY rowid").all(jobId) as unknown as AttemptRow[];
    return rows.map((row) => ({
      id: row.attempt_id,
      worker_id: row.worker_id,
      started_at: row.started_at,
      ...(row.process_group !== null ? { process_group: row.process_group } : {}),
      ...(row.process_started_at !== null ? { process_started_at: row.process_started_at } : {}),
      ...(row.process_observed_at !== null ? { process_observed_at: row.process_observed_at } : {}),
      ...(row.finished_at !== null ? { finished_at: row.finished_at } : {}),
      status: row.status as Attempt["status"],
      ...(row.reason !== null ? { reason: row.reason } : {}),
    }));
  }

  private resolveProfile(id: string): CriteriaProfile {
    const row = this.db.prepare("SELECT version, criteria FROM profiles WHERE profile_id = ?")
      .get(id) as unknown as { version: string; criteria: string } | undefined;
    if (!row) return criteriaProfile(id);
    return { id, version: row.version, criteria: JSON.parse(row.criteria) as Criterion[] };
  }

  listProfiles(): RuntimeProfile[] {
    const builtins: RuntimeProfile[] = allProfiles().map(({ id, version, criteria }) => ({
      id, version, criteria, source: "builtin",
    }));
    const rows = this.db.prepare("SELECT * FROM profiles ORDER BY rowid").all() as unknown as Array<{
      profile_id: string; version: string; criteria: string;
    }>;
    const custom: RuntimeProfile[] = rows.map((row) => ({
      id: row.profile_id,
      version: row.version,
      criteria: JSON.parse(row.criteria) as Criterion[],
      source: "database",
    }));
    return [...builtins, ...custom];
  }

  upsertProfile(value: unknown): RuntimeProfile {
    const request = profileUpsertSchema.parse(value) as ProfileUpsert;
    if (allProfiles().some((profile) => profile.id === request.profile_id)) {
      throw new Error("Built-in profiles cannot be overwritten");
    }
    this.transaction(() => {
      this.db.prepare(`INSERT INTO profiles (profile_id, version, criteria, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(profile_id) DO UPDATE SET version = excluded.version,
          criteria = excluded.criteria, updated_at = excluded.updated_at`)
        .run(request.profile_id, request.version, JSON.stringify(request.criteria), new Date().toISOString());
    });
    return {
      id: request.profile_id,
      version: request.version,
      criteria: request.criteria,
      source: "database",
    };
  }

  deleteProfile(value: unknown) {
    const request = profileDeleteSchema.parse(value) as ProfileDelete;
    if (allProfiles().some((profile) => profile.id === request.profile_id)) {
      throw new Error("Built-in profiles cannot be deleted");
    }
    return this.transaction(() => {
      const result = this.db.prepare("DELETE FROM profiles WHERE profile_id = ?").run(request.profile_id);
      return { profile_id: request.profile_id, deleted: Number(result.changes) > 0 };
    });
  }

  schemaVersion(): number {
    const row = this.db.prepare("SELECT MAX(version) AS version FROM schema_migrations")
      .get() as unknown as { version: number | null } | undefined;
    return row?.version ?? 0;
  }

  private relationship(request: StoredRequest, reviewer: string): "same_tool" | "heterogeneous" | "independent" {
    if (!("generator" in request)) return "independent";
    return reviewer === request.generator ? "same_tool" : "heterogeneous";
  }

  private handle(row: ReviewRow) {
    const request = JSON.parse(row.request) as StoredRequest;
    const input = JSON.parse(row.input) as ReviewInput;
    return {
      review_id: row.review_id,
      status: row.status,
      review_type: input.review_type,
      previous_review_id: row.parent_review_id ?? input.previous_review?.review_id ?? null,
      jobs: this.jobRows(row.review_id).map((job) => ({
        job_id: job.job_id,
        reviewer: job.reviewer,
        job_status: job.status,
        relationship: this.relationship(request, job.reviewer),
      })),
    };
  }

  private replayForKey(key: string, canonical: string) {
    const row = this.db.prepare("SELECT * FROM reviews WHERE key = ?").get(key) as unknown as ReviewRow | undefined;
    if (!row) return undefined;
    if (row.request !== canonical) throw new Error("Idempotency key already used for a different request");
    return { ...this.handle(row), poll_after_ms: 3000 };
  }

  private validateEvidence(input: ReviewInput) {
    for (const evidence of input.evidence) {
      if (evidence.artifact_digest !== input.artifact.content_digest) {
        throw new Error("Evidence artifact_digest does not match the frozen artifact");
      }
    }
  }

  private storeReview(
    request: StoredRequest,
    canonical: string,
    input: ReviewInput,
    members: Reviewer[],
    parentReviewId: string | null,
  ) {
    return this.transaction(() => {
      const concurrent = this.replayForKey(request.idempotency_key, canonical);
      if (concurrent) return concurrent;
      const id = randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO reviews
        (review_id, key, request, input, status, decision, parent_review_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'queued', NULL, ?, ?, ?)`)
        .run(id, request.idempotency_key, canonical, JSON.stringify(input), parentReviewId, now, now);
      for (const reviewer of members) {
        this.db.prepare(`INSERT INTO jobs
          (job_id, review_id, reviewer, status, attempt_id, attempts, result, reason, created_at, updated_at)
          VALUES (?, ?, ?, 'queued', NULL, '[]', NULL, NULL, ?, ?)`)
          .run(randomUUID(), id, reviewer, now, now);
      }
      return { ...this.handle(this.reviewRow(id)!), poll_after_ms: 3000 };
    });
  }

  hasKey(key: string): boolean {
    return this.db.prepare("SELECT 1 FROM reviews WHERE key = ?").get(key) !== undefined;
  }

  submit(value: unknown, canonicalValue?: unknown) {
    const request = submitSchema.parse(value);
    validateRequest(request);
    const canonical = JSON.stringify(canonicalValue ?? request);
    const existing = this.replayForKey(request.idempotency_key, canonical);
    if (existing) return existing;

    let input: ReviewInput;
    try {
      input = freeze(this.workspace, request, undefined, this.resolveProfile(request.review_profile));
    } catch (error) {
      const concurrent = this.replayForKey(request.idempotency_key, canonical);
      if (concurrent) return concurrent;
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw new Error("The selected diff exceeds the 512 KiB review input limit");
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
    this.validateEvidence(input);
    return this.storeReview(request, canonical, input, request.members, null);
  }

  rereview(value: unknown) {
    const request = rereviewSchema.parse(value);
    const previous = this.reviewRow(request.previous_review_id);
    if (!previous) throw new Error("Unknown previous review ID");
    if (previous.status === "queued" || previous.status === "running") {
      throw new Error("Previous review has not completed");
    }
    if (previous.status === "cancelled") throw new Error("Cancelled reviews cannot be re-reviewed");
    const previousJobs = this.jobRows(previous.review_id);
    if (!previousJobs.some((job) => job.status === "succeeded" && job.result)) {
      throw new Error("Previous review has no successful results");
    }
    const previousRequest = JSON.parse(previous.request) as StoredRequest;
    const previousInput = JSON.parse(previous.input) as ReviewInput;
    if (previousInput.review_type === "proposal_comparison") {
      throw new Error("Proposal comparisons cannot be re-reviewed");
    }
    if (!("artifact" in previousRequest) || !("review_mode" in previousRequest)) {
      throw new Error("Previous review has no reviewable artifact");
    }
    const reviewProfile = request.review_profile ?? previousInput.review_profile ?? "code_review";
    const normalized = { ...request, review_profile: reviewProfile };
    validateRequest(normalized);
    const canonical = JSON.stringify(normalized);
    const existing = this.replayForKey(request.idempotency_key, canonical);
    if (existing) return existing;

    const previousAggregation = aggregate(
      previousJobs.map((job) => ({
        job_id: job.job_id,
        reviewer: job.reviewer,
        status: job.status,
        result: job.result ? JSON.parse(job.result) as StoredResult : null,
      })),
      previousInput.previous_review?.findings ?? [],
    );
    const priorReview: PreviousReview = {
      review_id: previous.review_id,
      review_mode: previousRequest.review_mode,
      review_profile: previousInput.review_profile ?? "code_review",
      artifact: previousRequest.artifact,
      resolution: this.previousResolution(previous.review_id),
      findings: this.collectPreviousFindings(previousAggregation, previousInput),
    };

    let input: ReviewInput;
    try {
      input = freeze(this.workspace, normalized, priorReview, this.resolveProfile(reviewProfile));
    } catch (error) {
      const concurrent = this.replayForKey(request.idempotency_key, canonical);
      if (concurrent) return concurrent;
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw new Error("The selected diff exceeds the 512 KiB review input limit");
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
    this.validateEvidence(input);
    return this.storeReview(normalized, canonical, input, normalized.members, previous.review_id);
  }

  private previousResolution(reviewId: string): PreviousReview["resolution"] {
    const resolution = this.latestResolution(reviewId) as { decision?: string | null; note?: string } | null;
    return resolution ? { decision: resolution.decision ?? null, note: resolution.note ?? "" } : null;
  }

  private collectPreviousFindings(aggregation: Aggregation, previousInput: ReviewInput): PreviousFinding[] {
    const current: PreviousFinding[] = aggregation.findings.map((finding) => ({
      prior_finding_id: "",
      severity: finding.severity,
      category: finding.category,
      rule_id: finding.rule_id,
      title: finding.title,
      issue: finding.issue,
      suggestion: finding.suggestion,
      path: finding.path,
      start_line: finding.start_line,
      end_line: finding.end_line,
      evidence: finding.evidence,
      verified: finding.verified,
      refs: finding.refs,
    }));
    const seen = new Set(current.flatMap((finding) =>
      finding.refs.map(({ job_id, finding_id }) => `${job_id}:${finding_id}`)));
    const signature = (finding: PreviousFinding) =>
      `${finding.rule_id ?? ""}|${finding.category}|${finding.path ?? ""}|${finding.title}`;
    const signatures = new Set(current.map(signature));
    const carried = (aggregation.prior_findings ?? [])
      .filter((finding) => finding.status !== "fixed")
      .map((finding) => previousInput.previous_review?.findings.find(
        (prior) => prior.prior_finding_id === finding.prior_finding_id,
      ))
      .filter((finding): finding is PreviousFinding => Boolean(finding))
      .filter((finding) =>
        !finding.refs.every(({ job_id, finding_id }) => seen.has(`${job_id}:${finding_id}`)))
      .filter((finding) => !signatures.has(signature(finding)));
    return [...current, ...carried].map((finding, index) => ({
      ...finding,
      prior_finding_id: `PF-${index + 1}`,
    }));
  }

  compareProposals(value: unknown) {
    const request = proposalComparisonSchema.parse(value);
    if (new Set(request.members).size !== request.members.length) {
      throw new Error("Members must be distinct");
    }
    const canonical = JSON.stringify(request);
    const existing = this.replayForKey(request.idempotency_key, canonical);
    if (existing) return existing;
    let input: ReviewInput;
    try {
      input = freezeProposals(this.workspace, request, this.resolveProfile(request.review_profile));
    } catch (error) {
      const concurrent = this.replayForKey(request.idempotency_key, canonical);
      if (concurrent) return concurrent;
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw new Error("A proposal diff exceeds the 512 KiB review input limit");
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
    return this.storeReview(request, canonical, input, request.members, null);
  }

  get(id: string) {
    const row = this.reviewRow(id);
    if (!row) throw new Error("Unknown review ID");
    const request = JSON.parse(row.request) as StoredRequest;
    const input = JSON.parse(row.input) as ReviewInput;
    const jobs = this.jobRows(id).map((job) => ({
      job_id: job.job_id,
      reviewer: job.reviewer,
      job_status: job.status,
      relationship: this.relationship(request, job.reviewer),
      attempts: this.attemptsFor(job.job_id),
      result: job.result ? JSON.parse(job.result) as unknown : null,
      reason: job.reason,
      created_at: job.created_at,
      updated_at: job.updated_at,
    }));
    const single = jobs.length === 1 ? jobs[0] : undefined;
    return {
      ...this.handle(row),
      generator: "generator" in request ? request.generator : null,
      review_mode: "review_mode" in request ? request.review_mode : null,
      review_profile: request.review_profile ?? "code_review",
      artifact_revisions: "artifact" in request ? request.artifact : null,
      proposals: input.proposals ?? null,
      base_revision: input.base_revision ?? null,
      input,
      jobs,
      attempts: single?.attempts ?? [],
      result: single?.result ?? null,
      reason: single?.reason ?? null,
      decision: row.decision ? JSON.parse(row.decision) as unknown : null,
      resolution: this.latestResolution(id),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private reviewRecordFromRow(row: ReviewRow): ReviewRecord {
    const request = JSON.parse(row.request) as StoredRequest;
    const input = JSON.parse(row.input) as ReviewInput;
    const decision = row.decision ? JSON.parse(row.decision) as StoredDecision : null;
    const jobs = this.jobRows(row.review_id);
    const invalidJobs = decision?.aggregation?.invalid_jobs ??
      decision?.proposal_comparison?.invalid_jobs ??
      jobs.filter((job) => ["failed", "timed_out", "cancelled"].includes(job.status)).map((job) => job.job_id);
    return {
      review_id: row.review_id,
      status: row.status,
      review_type: input.review_type ?? "code_review",
      review_profile: input.review_profile ?? "code_review",
      previous_review_id: row.parent_review_id ?? input.previous_review?.review_id ?? null,
      artifact: {
        type: input.artifact.type,
        snapshot_id: input.artifact.snapshot_id,
        content_digest: input.artifact.content_digest,
        ...("artifact" in request
          ? { base_revision: request.artifact.base_revision, target_revision: request.artifact.target_revision }
          : input.base_revision ? { base_revision: input.base_revision } : {}),
      },
      decision: decision?.decision ?? null,
      final_decision: decision?.final_decision ?? null,
      reason_codes: decision?.reason_codes ?? [],
      human_resolution: Boolean(decision?.human_resolution),
      findings: decision?.aggregation?.findings ?? [],
      factual_conflicts: decision?.aggregation?.factual_conflicts ?? [],
      prior_findings: decision?.aggregation?.prior_findings ?? [],
      prior_resolution: decision?.prior_resolution,
      invalid_jobs: invalidJobs,
      evidence: input.evidence ?? [],
      jobs: jobs.map((job) => ({
        status: job.status,
        attempts: this.attemptsFor(job.job_id),
      })),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private reviewRecord(id: string): ReviewRecord {
    const row = this.reviewRow(id);
    if (!row) throw new Error("Unknown review ID");
    return this.reviewRecordFromRow(row);
  }

  compare(value: unknown) {
    const request = compareSchema.parse(value);
    if (request.base_review_id === request.target_review_id) {
      throw new Error("Cannot compare a review with itself");
    }
    const base = this.reviewRecord(request.base_review_id);
    const target = this.reviewRecord(request.target_review_id);
    for (const record of [base, target]) {
      if (record.status === "queued" || record.status === "running") {
        throw new Error(`Review ${record.review_id} has not completed`);
      }
      if (record.status === "cancelled") {
        throw new Error(`Cancelled review cannot be compared: ${record.review_id}`);
      }
    }
    return compareReviews(base, target);
  }

  stats(value: unknown) {
    const request = statsSchema.parse(value);
    const rows = this.db.prepare("SELECT * FROM reviews ORDER BY created_at").all() as unknown as ReviewRow[];
    return summarize(rows.map((row) => this.reviewRecordFromRow(row)), request);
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
      const attemptId = randomUUID();
      this.db.prepare(`INSERT INTO attempts
        (attempt_id, job_id, worker_id, started_at, status)
        VALUES (?, ?, ?, ?, 'running')`)
        .run(attemptId, job.job_id, worker, now);
      this.db.prepare(`UPDATE jobs SET status = 'running', attempt_id = ?,
        result = NULL, reason = NULL, updated_at = ? WHERE job_id = ?`)
        .run(attemptId, now, job.job_id);
      this.db.prepare("UPDATE reviews SET status = 'running', updated_at = ? WHERE review_id = ?")
        .run(now, job.review_id);
      const review = this.reviewRow(job.review_id)!;
      return {
        id: job.review_id,
        job_id: job.job_id,
        attempt: attemptId,
        input: JSON.parse(review.input) as ReviewInput,
        reviewer: job.reviewer as Reviewer,
      };
    });
  }

  resolve(value: unknown) {
    const resolution = resolutionSchema.parse(value);
    return this.transaction(() => {
      const row = this.reviewRow(resolution.review_id);
      if (!row) throw new Error("Unknown review ID");
      if (row.status === "queued" || row.status === "running") throw new Error("Review has not completed");
      if (row.status === "cancelled") throw new Error("Cancelled reviews cannot be resolved");
      const jobs = this.jobRows(row.review_id);
      for (const ref of resolution.verified_findings) {
        const job = jobs.find((candidate) => candidate.job_id === ref.job_id);
        if (!job) throw new Error(`Unknown job: ${ref.job_id}`);
        if (!job.result) throw new Error(`Job ${ref.job_id} has no result`);
        const result = JSON.parse(job.result) as { findings?: Array<{ finding_id?: string; verification_status?: string }> };
        const finding = result.findings?.find((candidate) => candidate.finding_id === ref.finding_id);
        if (!finding) throw new Error(`Unknown finding: ${ref.finding_id}`);
        finding.verification_status = "verified";
        this.db.prepare("UPDATE jobs SET result = ?, updated_at = ? WHERE job_id = ?")
          .run(JSON.stringify(result), new Date().toISOString(), job.job_id);
      }
      this.db.prepare(`INSERT INTO resolutions
        (resolution_id, review_id, decision, note, verified_findings, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(randomUUID(), row.review_id, resolution.decision ?? null, resolution.note,
          JSON.stringify(resolution.verified_findings), new Date().toISOString());
      this.refreshReview(row.review_id);
      return this.get(row.review_id);
    });
  }

  retry(value: unknown) {
    const request = retrySchema.parse(value);
    return this.transaction(() => {
      const row = this.reviewRow(request.review_id);
      if (!row) throw new Error("Unknown review ID");
      if (row.status === "queued" || row.status === "running") throw new Error("Review is still running");
      if (row.status === "cancelled") throw new Error("Cancelled reviews cannot be retried");
      const jobs = this.jobRows(row.review_id);
      const targets = request.job_id
        ? jobs.filter((job) => job.job_id === request.job_id)
        : jobs.filter((job) => job.status === "failed" || job.status === "timed_out");
      if (request.job_id && targets.length === 0) throw new Error(`Unknown job: ${request.job_id}`);
      if (targets.length === 0) throw new Error("No retryable jobs");
      for (const job of targets) {
        if (job.status !== "failed" && job.status !== "timed_out") {
          throw new Error(`Job ${job.job_id} is not failed or timed out`);
        }
      }
      this.resetVerification(row.review_id);
      const now = new Date().toISOString();
      for (const job of targets) {
        this.db.prepare(`UPDATE jobs SET status = 'queued', attempt_id = NULL,
          reason = NULL, result = NULL, updated_at = ? WHERE job_id = ?`)
          .run(now, job.job_id);
      }
      this.db.prepare("UPDATE reviews SET status = 'queued', decision = NULL, updated_at = ? WHERE review_id = ?")
        .run(now, row.review_id);
      return this.handle(this.reviewRow(row.review_id)!);
    });
  }

  recordProcess(jobId: string, attemptId: string, group: number, processStartedAt?: string) {
    this.transaction(() => {
      const job = this.jobRow(jobId);
      if (!job || job.attempt_id !== attemptId) return;
      this.db.prepare(`UPDATE attempts SET process_group = ?, process_started_at = ?, process_observed_at = ?
        WHERE attempt_id = ? AND job_id = ?`)
        .run(group, processStartedAt ?? null, new Date().toISOString(), attemptId, jobId);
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
        const attempt = this.attemptsFor(job.job_id).at(-1);
        if (attempt?.process_group && groupGone(attempt.process_group, attempt.process_started_at)) {
          const now = new Date().toISOString();
          this.db.prepare(`UPDATE attempts SET status = 'interrupted', finished_at = ?, reason = 'WORKER_INTERRUPTED'
            WHERE attempt_id = ? AND job_id = ?`)
            .run(now, attempt.id, job.job_id);
          this.db.prepare(`UPDATE jobs SET status = 'queued', attempt_id = NULL, result = NULL,
            reason = 'WORKER_INTERRUPTED', updated_at = ? WHERE job_id = ?`)
            .run(now, job.job_id);
        } else {
          this.updateJob(job, "failed", "RECOVERY_PROCESS_NOT_CONFIRMED");
        }
        reviews.add(job.review_id);
      }
      for (const reviewId of reviews) this.refreshReview(reviewId);
    });
  }

  private latestResolution(reviewId: string) {
    const row = this.db.prepare("SELECT * FROM resolutions WHERE review_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(reviewId) as unknown as ResolutionRow | undefined;
    if (!row) return null;
    return {
      resolution_id: row.resolution_id,
      review_id: row.review_id,
      decision: row.decision,
      note: row.note,
      verified_findings: JSON.parse(row.verified_findings) as unknown,
      resolved_at: row.created_at,
    };
  }

  private resetVerification(reviewId: string) {
    for (const job of this.jobRows(reviewId)) {
      if (!job.result) continue;
      const result = JSON.parse(job.result) as { findings?: Array<{ verification_status?: string }> };
      if (!Array.isArray(result.findings)) continue;
      let touched = false;
      for (const finding of result.findings) {
        if (finding.verification_status === "verified") {
          finding.verification_status = "unverified";
          touched = true;
        }
      }
      if (touched) {
        this.db.prepare("UPDATE jobs SET result = ?, updated_at = ? WHERE job_id = ?")
          .run(JSON.stringify(result), new Date().toISOString(), job.job_id);
      }
    }
    this.db.prepare("DELETE FROM resolutions WHERE review_id = ?").run(reviewId);
  }

  private updateJob(job: JobRow, status: Outcome, reason: string | null, result?: unknown) {
    const now = new Date().toISOString();
    if (job.status === "running" && job.attempt_id) {
      this.db.prepare(`UPDATE attempts SET status = ?, finished_at = ?, reason = ?
        WHERE attempt_id = ? AND job_id = ?`)
        .run(status, now, reason, job.attempt_id, job.job_id);
    }
    this.db.prepare(`UPDATE jobs SET status = ?, reason = ?, result = ?, updated_at = ?
      WHERE job_id = ?`)
      .run(status, reason, result === undefined ? null : JSON.stringify(result), now, job.job_id);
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
      const row = this.reviewRow(reviewId)!;
      const input = JSON.parse(row.input) as ReviewInput;
      let record: Record<string, unknown>;
      if (input.review_type === "proposal_comparison") {
        const proposalJobs = jobs.map((job) => ({
          job_id: job.job_id,
          reviewer: job.reviewer,
          status: job.status,
          result: job.result ? JSON.parse(job.result) as ProposalJobResult : null,
        }));
        const comparison = aggregateProposals(proposalJobs, input);
        const advisory = decideProposals(comparison);
        record = { ...advisory, final_decision: advisory.decision };
      } else {
        const aggregationJobs: AggregationJob[] = jobs.map((job) => ({
          job_id: job.job_id,
          reviewer: job.reviewer,
          status: job.status,
          result: job.result ? JSON.parse(job.result) as StoredResult : null,
        }));
        const aggregation = aggregate(aggregationJobs, input.previous_review?.findings ?? []);
        const advisory = decide(aggregation, input.evidence ?? []);
        record = {
          ...advisory,
          aggregation,
          final_decision: advisory.decision,
        };
      }
      const resolution = this.latestResolution(reviewId);
      if (resolution) {
        record.human_resolution = resolution;
        record.final_decision = resolution.decision ?? record.final_decision;
      }
      decision = JSON.stringify(record);
    }
    this.db.prepare("UPDATE reviews SET status = ?, decision = ?, updated_at = ? WHERE review_id = ?")
      .run(status, decision, new Date().toISOString(), reviewId);
  }
}
