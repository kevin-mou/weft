import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { criteriaProfile, type CriteriaProfile } from "../catalog/builtin.js";
import {
  diffArtifact, reviewerSchema, revisionSchema,
  type ReviewInput, type ProposalArtifact,
} from "../contracts/review.js";

export const proposalComparisonSchema = z.strictObject({
  base_revision: revisionSchema,
  proposals: z.array(z.strictObject({
    proposal_id: z.string().min(1).max(100),
    label: z.string().max(200).default(""),
    target_revision: revisionSchema,
  })).min(2).max(4),
  review_profile: z.string().min(1).max(100).default("code_review"),
  requirements: z.array(z.string().max(4000)).max(20).default([]),
  constraints: z.array(z.string().max(4000)).max(20).default([]),
  members: z.array(reviewerSchema).min(1).max(2),
  idempotency_key: z.string().min(1).max(200),
});

export type ProposalComparison = z.infer<typeof proposalComparisonSchema>;

const digest = (text: string) => "sha256:" + createHash("sha256").update(text).digest("hex");

export function freezeProposals(
  workspace: string,
  request: ProposalComparison,
  profile: CriteriaProfile = criteriaProfile(request.review_profile),
): ReviewInput {
  const proposalIds = new Set(request.proposals.map(({ proposal_id }) => proposal_id));
  if (proposalIds.size !== request.proposals.length) {
    throw new Error("Proposal IDs must be distinct");
  }
  const targetRevisions = new Set(request.proposals.map(({ target_revision }) => target_revision));
  if (targetRevisions.size !== request.proposals.length) {
    throw new Error("Proposal target revisions must be distinct");
  }
  const proposals: ProposalArtifact[] = request.proposals.map((proposal) => {
    const frozen = diffArtifact(workspace, {
      type: "git_diff",
      base_revision: request.base_revision,
      target_revision: proposal.target_revision,
    });
    return {
      proposal_id: proposal.proposal_id,
      label: proposal.label,
      artifact: {
        type: "git_diff",
        snapshot_id: randomUUID(),
        content_digest: frozen.content_digest,
        content: frozen.content,
      },
    };
  });
  const combinedDigest = digest(JSON.stringify(proposals.map(({ proposal_id, artifact }) => ({
    proposal_id,
    content_digest: artifact.content_digest,
  }))));
  return {
    schema_version: "1.0",
    review_type: "proposal_comparison",
    review_profile: request.review_profile,
    requirements: request.requirements,
    constraints: request.constraints,
    artifact: {
      type: "git_diff",
      snapshot_id: randomUUID(),
      content_digest: combinedDigest,
      content: "",
    },
    evidence: [],
    proposals,
    base_revision: request.base_revision,
    criteria: profile.criteria,
    criteria_version: profile.version,
    criteria_digest: digest(JSON.stringify(profile.criteria)),
  };
}

const scoreSchema = z.strictObject({
  criterion_id: z.string().min(1).max(100),
  score: z.number().min(1).max(5),
  rationale: z.string().max(2000).default(""),
});
const proposalAssessmentSchema = z.strictObject({
  proposal_id: z.string().min(1).max(100),
  scores: z.array(scoreSchema).min(1),
  strengths: z.array(z.string().max(1000)).max(10).default([]),
  weaknesses: z.array(z.string().max(1000)).max(10).default([]),
  summary: z.string().max(4000).default(""),
});
export const proposalResultSchema = z.strictObject({
  ranking: z.array(z.string().min(1).max(100)).min(1),
  proposals: z.array(proposalAssessmentSchema).min(1),
  coverage: z.strictObject({
    evaluated_criteria: z.array(z.string()),
    limitations: z.array(z.string()),
  }),
  summary: z.string().max(4000).default(""),
});

export interface ProposalAssessment {
  proposal_id: string;
  scores: Array<{ criterion_id: string; score: number; rationale: string }>;
  strengths: string[];
  weaknesses: string[];
  summary: string;
  overall_score: number;
  rank: number;
}

export interface ProposalJobResult {
  ranking: string[];
  proposals: ProposalAssessment[];
  coverage: { evaluated_criteria: string[]; limitations: string[] };
  summary: string;
}

export function normalizeProposalResult(input: ReviewInput, output: unknown): ProposalJobResult {
  if (input.review_type !== "proposal_comparison" || !input.proposals) {
    throw new Error("Proposal results require a proposal comparison input");
  }
  const result = proposalResultSchema.parse(output);
  const expected = new Map(input.proposals.map((proposal) => [proposal.proposal_id, proposal]));
  const criterionIds = input.criteria.map((criterion) => criterion.id);
  const criterionSet = new Set(criterionIds);
  if (result.ranking.length !== expected.size || new Set(result.ranking).size !== expected.size) {
    throw new Error("Ranking must include every proposal exactly once");
  }
  for (const proposalId of result.ranking) {
    if (!expected.has(proposalId)) throw new Error(`Unknown proposal in ranking: ${proposalId}`);
  }
  const coverageIds = new Set(result.coverage.evaluated_criteria);
  if (coverageIds.size !== criterionIds.length || criterionIds.some((id) => !coverageIds.has(id))) {
    throw new Error("Proposal coverage must include every criterion exactly once");
  }
  const seen = new Set<string>();
  const rank = new Map(result.ranking.map((proposalId, index) => [proposalId, index + 1]));
  const proposals = result.proposals.map((assessment) => {
    if (!expected.has(assessment.proposal_id)) {
      throw new Error(`Unknown proposal assessment: ${assessment.proposal_id}`);
    }
    if (seen.has(assessment.proposal_id)) {
      throw new Error(`Duplicate proposal assessment: ${assessment.proposal_id}`);
    }
    const scores = new Map<string, number>();
    for (const score of assessment.scores) {
      if (!criterionSet.has(score.criterion_id)) {
        throw new Error(`Unknown criterion in proposal assessment: ${score.criterion_id}`);
      }
      if (scores.has(score.criterion_id)) {
        throw new Error(`Duplicate criterion score: ${score.criterion_id}`);
      }
      scores.set(score.criterion_id, score.score);
    }
    if (scores.size !== criterionIds.length) {
      throw new Error("Every criterion must be scored for each proposal");
    }
    seen.add(assessment.proposal_id);
    const overall = assessment.scores.reduce((total, score) => total + score.score, 0) / assessment.scores.length;
    return {
      ...assessment,
      overall_score: Number(overall.toFixed(3)),
      rank: rank.get(assessment.proposal_id)!,
    };
  });
  if (seen.size !== expected.size) throw new Error("Every proposal must be assessed");
  return { ...result, proposals };
}

export interface ProposalJob {
  job_id: string;
  reviewer: string;
  status: string;
  result: ProposalJobResult | null;
}

export interface ProposalCriterionSummary {
  criterion_id: string;
  mean: number | null;
  min: number | null;
  max: number | null;
}

export interface ProposalSummary {
  proposal_id: string;
  label: string;
  rank_mean: number | null;
  rank_min: number | null;
  rank_max: number | null;
  overall_mean: number | null;
  overall_min: number | null;
  overall_max: number | null;
  criteria: ProposalCriterionSummary[];
}

export interface ProposalAggregation {
  proposals: ProposalSummary[];
  ranking: string[];
  evaluators: Array<{ job_id: string; reviewer: string; status: string; ranking: string[] }>;
  invalid_jobs: string[];
  ranking_conflict: boolean;
  ranking_tie: boolean;
}

function stats(values: number[]) {
  if (values.length === 0) return { mean: null, min: null, max: null };
  const mean = values.reduce((total, value) => total + value, 0) / values.length;
  return {
    mean: Number(mean.toFixed(3)),
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

export function aggregateProposals(jobs: ProposalJob[], input: ReviewInput): ProposalAggregation {
  const successful = jobs.filter((job) => job.status === "succeeded" && job.result);
  const proposals = input.proposals ?? [];
  const criteria = input.criteria.map((criterion) => criterion.id);
  const summaries = proposals.map((proposal) => {
    const assessments = successful
      .map((job) => job.result!.proposals.find((assessment) => assessment.proposal_id === proposal.proposal_id))
      .filter((assessment): assessment is ProposalAssessment => Boolean(assessment));
    const ranks = assessments.map((assessment) => assessment.rank);
    const overall = assessments.map((assessment) => assessment.overall_score);
    const rankStats = stats(ranks);
    const overallStats = stats(overall);
    return {
      proposal_id: proposal.proposal_id,
      label: proposal.label,
      rank_mean: rankStats.mean,
      rank_min: rankStats.min,
      rank_max: rankStats.max,
      overall_mean: overallStats.mean,
      overall_min: overallStats.min,
      overall_max: overallStats.max,
      criteria: criteria.map((criterionId) => {
        const values = assessments.flatMap((assessment) => {
          const score = assessment.scores.find((item) => item.criterion_id === criterionId);
          return score ? [score.score] : [];
        });
        return { criterion_id: criterionId, ...stats(values) };
      }),
    };
  });
  const ranking = [...summaries]
    .filter((proposal) => proposal.rank_mean !== null)
    .sort((left, right) =>
      (left.rank_mean ?? Number.POSITIVE_INFINITY) - (right.rank_mean ?? Number.POSITIVE_INFINITY) ||
      (right.overall_mean ?? Number.NEGATIVE_INFINITY) - (left.overall_mean ?? Number.NEGATIVE_INFINITY) ||
      left.proposal_id.localeCompare(right.proposal_id))
    .map((proposal) => proposal.proposal_id);
  const signatures = new Set(successful.map((job) => job.result!.ranking.join(">")));
  const top = summaries.find((proposal) => proposal.proposal_id === ranking[0]);
  const second = summaries.find((proposal) => proposal.proposal_id === ranking[1]);
  return {
    proposals: summaries,
    ranking,
    evaluators: successful.map((job) => ({
      job_id: job.job_id,
      reviewer: job.reviewer,
      status: job.status,
      ranking: job.result!.ranking,
    })),
    invalid_jobs: jobs.filter((job) => job.status !== "succeeded" || !job.result).map((job) => job.job_id),
    ranking_conflict: signatures.size > 1,
    ranking_tie: Boolean(top && second &&
      top.rank_mean === second.rank_mean && top.overall_mean === second.overall_mean),
  };
}

export type ProposalDecisionValue = "recommend" | "require_review" | "incomplete";

export interface ProposalDecision {
  decision: ProposalDecisionValue;
  enforcement_mode: "advisory";
  reason_codes: string[];
  human_review_required: boolean;
  policy_version: "1.0";
  recommended_proposal_id: string | null;
  proposal_comparison: ProposalAggregation;
}

export function decideProposals(aggregation: ProposalAggregation): ProposalDecision {
  const base = {
    enforcement_mode: "advisory" as const,
    policy_version: "1.0" as const,
    proposal_comparison: aggregation,
  };
  if (aggregation.invalid_jobs.length > 0) {
    return {
      ...base, decision: "incomplete", reason_codes: ["INVALID_REVIEW"],
      human_review_required: true, recommended_proposal_id: null,
    };
  }
  if (aggregation.evaluators.length === 0) {
    return {
      ...base, decision: "incomplete", reason_codes: ["NO_EVALUATORS"],
      human_review_required: true, recommended_proposal_id: null,
    };
  }
  if (aggregation.ranking_conflict) {
    return {
      ...base, decision: "require_review", reason_codes: ["RANKING_CONFLICT"],
      human_review_required: true, recommended_proposal_id: null,
    };
  }
  if (aggregation.ranking_tie) {
    return {
      ...base, decision: "require_review", reason_codes: ["RANKING_TIE"],
      human_review_required: true, recommended_proposal_id: null,
    };
  }
  const recommended = aggregation.ranking[0] ?? null;
  if (!recommended) {
    return {
      ...base, decision: "incomplete", reason_codes: ["NO_RANKING"],
      human_review_required: true, recommended_proposal_id: null,
    };
  }
  return {
    ...base, decision: "recommend", reason_codes: ["UNANIMOUS_RECOMMENDATION"],
    human_review_required: false, recommended_proposal_id: recommended,
  };
}
