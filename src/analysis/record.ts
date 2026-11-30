import type { Evidence } from "../contracts/review.js";
import type { AggregatedFinding, FactualConflict, PriorFindingSummary } from "../review/aggregate.js";
import type { PriorResolutionSummary } from "../review/policy.js";

export interface ReviewAttemptView {
  started_at?: string;
  finished_at?: string;
}

export interface ReviewJobView {
  status: string;
  attempts: ReviewAttemptView[];
}

export interface ReviewArtifactSummary {
  type: string;
  snapshot_id: string;
  content_digest: string;
  base_revision?: string;
  target_revision?: string;
}

export interface ReviewRecord {
  review_id: string;
  status: string;
  review_type: string;
  review_profile: string;
  previous_review_id: string | null;
  artifact: ReviewArtifactSummary;
  decision: string | null;
  final_decision: string | null;
  reason_codes: string[];
  human_resolution: boolean;
  findings: AggregatedFinding[];
  factual_conflicts: FactualConflict[];
  prior_findings: PriorFindingSummary[];
  prior_resolution?: PriorResolutionSummary;
  invalid_jobs: string[];
  evidence: Evidence[];
  jobs: ReviewJobView[];
  created_at: string;
  updated_at: string;
}
