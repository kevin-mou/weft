import type { DatabaseSync } from "node:sqlite";
import type { ReviewInput } from "../contracts/review.js";
import type { ReviewRecord } from "../analysis/record.js";
import { aggregate, type AggregationJob, type StoredResult } from "../review/aggregate.js";
import { decide } from "../review/policy.js";
import { aggregateProposals, decideProposals, type ProposalJobResult } from "../proposals/index.js";
import type {
  Attempt, AttemptRow, JobRow, ResolutionRow, ReviewRow, SessionStatus, StoredDecision, StoredRequest,
} from "./types.js";

export function reviewRow(db: DatabaseSync, id: string): ReviewRow | undefined {
  return db.prepare("SELECT * FROM reviews WHERE review_id = ?").get(id) as unknown as ReviewRow | undefined;
}

export function jobRows(db: DatabaseSync, reviewId: string): JobRow[] {
  return db.prepare("SELECT * FROM jobs WHERE review_id = ? ORDER BY rowid").all(reviewId) as unknown as JobRow[];
}

export function jobRow(db: DatabaseSync, id: string): JobRow | undefined {
  return db.prepare("SELECT * FROM jobs WHERE job_id = ?").get(id) as unknown as JobRow | undefined;
}

export function attemptsFor(db: DatabaseSync, jobId: string): Attempt[] {
  const rows = db.prepare("SELECT * FROM attempts WHERE job_id = ? ORDER BY rowid").all(jobId) as unknown as AttemptRow[];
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

function resolutionView(row: ResolutionRow) {
  return {
    resolution_id: row.resolution_id,
    review_id: row.review_id,
    decision: row.decision,
    note: row.note,
    verified_findings: JSON.parse(row.verified_findings) as unknown,
    resolved_at: row.created_at,
    invalidated_at: row.invalidated_at,
  };
}

export function resolutionHistory(db: DatabaseSync, reviewId: string) {
  const rows = db.prepare("SELECT * FROM resolutions WHERE review_id = ? ORDER BY rowid DESC")
    .all(reviewId) as unknown as ResolutionRow[];
  return rows.map(resolutionView);
}

export function latestResolution(db: DatabaseSync, reviewId: string) {
  const row = db.prepare("SELECT * FROM resolutions WHERE review_id = ? AND invalidated_at IS NULL ORDER BY rowid DESC LIMIT 1")
    .get(reviewId) as unknown as ResolutionRow | undefined;
  return row ? resolutionView(row) : null;
}

export function relationship(request: StoredRequest, reviewer: string): "same_tool" | "heterogeneous" | "independent" {
  if (!("generator" in request)) return "independent";
  return reviewer === request.generator ? "same_tool" : "heterogeneous";
}

export function handleRow(db: DatabaseSync, row: ReviewRow) {
  const request = JSON.parse(row.request) as StoredRequest;
  const input = JSON.parse(row.input) as ReviewInput;
  return {
    review_id: row.review_id,
    status: row.status,
    review_type: input.review_type,
    previous_review_id: row.parent_review_id ?? input.previous_review?.review_id ?? null,
    jobs: jobRows(db, row.review_id).map((job) => ({
      job_id: job.job_id,
      reviewer: job.reviewer,
      job_status: job.status,
      relationship: relationship(request, job.reviewer),
    })),
  };
}

export function reviewRecordFromRow(db: DatabaseSync, row: ReviewRow): ReviewRecord {
  const request = JSON.parse(row.request) as StoredRequest;
  const input = JSON.parse(row.input) as ReviewInput;
  const decision = row.decision ? JSON.parse(row.decision) as StoredDecision : null;
  const jobs = jobRows(db, row.review_id);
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
      attempts: attemptsFor(db, job.job_id),
    })),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function reviewRecord(db: DatabaseSync, id: string): ReviewRecord {
  const row = reviewRow(db, id);
  if (!row) throw new Error("Unknown review ID");
  return reviewRecordFromRow(db, row);
}

export function sessionStatus(jobs: JobRow[]): SessionStatus {
  if (jobs.some((job) => job.status === "running")) return "running";
  if (jobs.some((job) => job.status === "queued")) return "queued";
  const statuses = new Set(jobs.map((job) => job.status));
  return statuses.size === 1 ? [...statuses][0] as JobRow["status"] : "incomplete";
}

export function refreshReview(db: DatabaseSync, reviewId: string, updateTimestamp = true) {
  const jobs = jobRows(db, reviewId);
  if (jobs.length === 0) return;
  const status = sessionStatus(jobs);

  let decision: string | null = null;
  if (status !== "queued" && status !== "running" && status !== "cancelled") {
    const row = reviewRow(db, reviewId)!;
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
    const resolution = latestResolution(db, reviewId);
    if (resolution) {
      record.human_resolution = resolution;
      record.final_decision = resolution.decision ?? record.final_decision;
    }
    decision = JSON.stringify(record);
  }
  db.prepare("UPDATE reviews SET status = ?, decision = ?, updated_at = COALESCE(?, updated_at) WHERE review_id = ?")
    .run(status, decision, updateTimestamp ? new Date().toISOString() : null, reviewId);
}
