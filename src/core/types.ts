import type { ProposalComparison } from "../proposals/index.js";
import type { Rereview, Submit } from "../contracts/review.js";
import type { Aggregation } from "../review/aggregate.js";
import type { PriorResolutionSummary } from "../review/policy.js";

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "timed_out";
export type SessionStatus = JobStatus | "incomplete";
export type Outcome = Exclude<JobStatus, "queued" | "running">;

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

export interface ReviewRow {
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

export interface JobRow {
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

export interface AttemptRow {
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

export interface ResolutionRow {
  resolution_id: string;
  review_id: string;
  decision: string | null;
  note: string;
  verified_findings: string;
  invalidated_at: string | null;
  created_at: string;
}

export interface StoredDecision {
  decision?: string;
  final_decision?: string;
  reason_codes?: string[];
  human_resolution?: unknown;
  prior_resolution?: PriorResolutionSummary;
  aggregation?: Aggregation;
  proposal_comparison?: { invalid_jobs?: string[] };
}

export type StoredRequest =
  | Submit
  | (Omit<Rereview, "review_profile"> & { review_profile: string })
  | ProposalComparison;
