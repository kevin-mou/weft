import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  freeze, rereviewSchema, resolutionSchema, retrySchema, submitSchema,
  type PreviousFinding, type PreviousReview, type ReviewInput, type Reviewer, type Submit,
} from "../contracts/review.js";
import { aggregate, type Aggregation, type StoredResult } from "../review/aggregate.js";
import { compareSchema, compareReviews } from "../analysis/compare.js";
import type { ReviewRecord } from "../analysis/record.js";
import { statsSchema, summarize } from "../analysis/stats.js";
import { freezeProposals, proposalComparisonSchema, type ProposalComparison } from "../proposals/index.js";
import { openDatabase, schemaVersion, transaction } from "./database.js";
import {
  deleteProfile as deleteStoredProfile,
  listProfiles as listStoredProfiles,
  resolveProfile as resolveStoredProfile,
  upsertProfile as upsertStoredProfile,
} from "./profiles.js";
import {
  attemptsFor as loadAttempts,
  handleRow,
  jobRow as loadJobRow,
  jobRows as loadJobRows,
  latestResolution as loadLatestResolution,
  refreshReview as refreshReviewRow,
  relationship,
  resolutionHistory,
  reviewRecord as loadReviewRecord,
  reviewRecordFromRow as loadReviewRecordFromRow,
  reviewRow as loadReviewRow,
} from "./rows.js";
import type { JobRow, Outcome, ReviewRow, StoredRequest } from "./types.js";

export { workerLock } from "./database.js";
export type { Attempt } from "./types.js";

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

export class Queue {
  private readonly db: DatabaseSync;

  constructor(state: string, private readonly workspace: string) {
    this.db = openDatabase(state);
  }

  close() { this.db.close(); }

  private transaction<T>(action: () => T): T {
    return transaction(this.db, action);
  }

  private reviewRow(id: string): ReviewRow | undefined {
    return loadReviewRow(this.db, id);
  }

  private jobRows(reviewId: string): JobRow[] {
    return loadJobRows(this.db, reviewId);
  }

  private jobRow(id: string): JobRow | undefined {
    return loadJobRow(this.db, id);
  }

  private attemptsFor(jobId: string) {
    return loadAttempts(this.db, jobId);
  }

  private handle(row: ReviewRow) {
    return handleRow(this.db, row);
  }

  private relationship(request: StoredRequest, reviewer: string) {
    return relationship(request, reviewer);
  }

  private reviewRecord(id: string): ReviewRecord {
    return loadReviewRecord(this.db, id);
  }

  private latestResolution(reviewId: string) {
    return loadLatestResolution(this.db, reviewId);
  }

  private refreshReview(reviewId: string) {
    refreshReviewRow(this.db, reviewId);
  }

  private resolveProfile(id: string) {
    return resolveStoredProfile(this.db, id);
  }

  listProfiles() {
    return listStoredProfiles(this.db);
  }

  upsertProfile(value: unknown) {
    return upsertStoredProfile(this.db, value);
  }

  deleteProfile(value: unknown) {
    return deleteStoredProfile(this.db, value);
  }

  schemaVersion(): number {
    return schemaVersion(this.db);
  }
  private replayForKey(key: string, canonical: string, token?: string) {
    const row = this.db.prepare("SELECT * FROM reviews WHERE key = ?").get(key) as unknown as ReviewRow | undefined;
    if (!row) {
      const pending = this.db.prepare("SELECT request, token FROM evidence_submissions WHERE key = ?")
        .get(key) as { request: string; token: string } | undefined;
      if (pending && pending.request !== canonical) {
        throw new Error("Idempotency key already used for a different request");
      }
      if (token !== undefined && pending?.token !== token) {
        throw new Error("Evidence submission reservation is no longer active");
      }
      if (pending && token === undefined) {
        throw new Error("Evidence submission is already reserved. Query again later; use a new key after an interrupted run.");
      }
      return undefined;
    }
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
    token?: string,
  ) {
    return this.transaction(() => {
      const concurrent = this.replayForKey(request.idempotency_key, canonical, token);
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
      if (token) {
        this.db.prepare("DELETE FROM evidence_submissions WHERE key = ? AND token = ?")
          .run(request.idempotency_key, token);
      }
      return { ...this.handle(this.reviewRow(id)!), poll_after_ms: 3000 };
    });
  }

  reserveEvidence(value: unknown, canonicalValue: unknown) {
    const request = submitSchema.parse(value);
    validateRequest(request);
    const canonical = JSON.stringify(canonicalValue);
    return this.transaction(() => {
      const existing = this.replayForKey(request.idempotency_key, canonical);
      if (existing) return { existing };
      if (process.env.WEFT_ALLOW_EVIDENCE_EXEC !== "1") {
        throw new Error("Evidence execution is disabled; set WEFT_ALLOW_EVIDENCE_EXEC=1");
      }
      const input = freeze(this.workspace, request, undefined, this.resolveProfile(request.review_profile));
      this.validateEvidence(input);
      const token = randomUUID();
      this.db.prepare("INSERT INTO evidence_submissions (key, request, token) VALUES (?, ?, ?)")
        .run(request.idempotency_key, canonical, token);
      return { token, input };
    });
  }

  submit(value: unknown) {
    const request = submitSchema.parse(value);
    validateRequest(request);
    const canonical = JSON.stringify(request);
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

  completeEvidence(value: unknown, canonicalValue: unknown, reservation: { token: string; input: ReviewInput }) {
    const request = submitSchema.parse(value);
    const input = { ...reservation.input, evidence: request.evidence };
    this.validateEvidence(input);
    return this.storeReview(request, JSON.stringify(canonicalValue), input, request.members, null, reservation.token);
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
      resolution_history: resolutionHistory(this.db, id),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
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
    return summarize(rows.map((row) => loadReviewRecordFromRow(this.db, row)), request);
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
        job.result = JSON.stringify(result);
        this.db.prepare("UPDATE jobs SET result = ?, updated_at = ? WHERE job_id = ?")
          .run(job.result, new Date().toISOString(), job.job_id);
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
      const now = new Date().toISOString();
      this.db.prepare("UPDATE resolutions SET invalidated_at = ? WHERE review_id = ? AND invalidated_at IS NULL")
        .run(now, row.review_id);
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

}
