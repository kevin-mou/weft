import { z } from "zod";
import type { ReviewRecord } from "./record.js";

export const statsSchema = z.strictObject({
  since: z.string().min(1).max(100)
    .refine((value) => !Number.isNaN(Date.parse(value)), "since must be a valid timestamp")
    .optional(),
  review_profile: z.string().min(1).max(100).optional(),
});

export type StatsRequest = z.infer<typeof statsSchema>;

type Counts = Record<string, number>;

function count(values: string[]): Counts {
  return values.reduce<Counts>((result, value) => {
    result[value] = (result[value] ?? 0) + 1;
    return result;
  }, {});
}

function rate(numerator: number, denominator: number): number | null {
  return denominator > 0 ? Number((numerator / denominator).toFixed(4)) : null;
}

function percentile(sorted: number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index];
}

function reviewLatency(record: ReviewRecord): number | undefined {
  const attempts = record.jobs.flatMap((job) => job.attempts);
  const starts = attempts
    .map((attempt) => attempt.started_at ? Date.parse(attempt.started_at) : Number.NaN)
    .filter((value) => Number.isFinite(value));
  const finishes = attempts
    .map((attempt) => attempt.finished_at ? Date.parse(attempt.finished_at) : Number.NaN)
    .filter((value) => Number.isFinite(value));
  if (starts.length === 0 || finishes.length === 0) return undefined;
  const latency = Math.max(...finishes) - Math.min(...starts);
  return latency >= 0 ? latency : undefined;
}

export function summarize(records: ReviewRecord[], request: StatsRequest) {
  const since = request.since ? Date.parse(request.since) : null;
  const selected = records.filter((record) =>
    (since === null || Date.parse(record.created_at) >= since) &&
    (!request.review_profile || record.review_profile === request.review_profile));

  const completed = selected.filter((record) =>
    !["queued", "running", "cancelled"].includes(record.status));
  const jobs = selected.flatMap((record) => record.jobs);
  const findings = selected.flatMap((record) => record.findings);
  const priors = selected.flatMap((record) => record.prior_findings);
  const evidence = selected.flatMap((record) => record.evidence);
  const reasonCodes = selected.flatMap((record) => record.reason_codes);
  const invalidJobs = selected.reduce((total, record) => total + record.invalid_jobs.length, 0);
  const humanResolved = completed.filter((record) => record.human_resolution).length;
  const latencies = selected
    .map(reviewLatency)
    .filter((value): value is number => value !== undefined)
    .sort((left, right) => left - right);

  const unilateral = findings.filter((finding) => finding.type === "UNILATERAL");
  const consensus = findings.filter((finding) => finding.type === "CONSENSUS");
  const jobStatuses = jobs.map((job) => job.status);

  return {
    generated_at: new Date().toISOString(),
    window: {
      since: request.since ?? null,
      review_profile: request.review_profile ?? null,
      reviews: selected.length,
      completed: completed.length,
    },
    reviews: {
      by_status: count(selected.map((record) => record.status)),
      by_type: count(selected.map((record) => record.review_type)),
      by_profile: count(selected.map((record) => record.review_profile)),
      by_decision: count(selected.map((record) => record.decision ?? "none")),
      by_final_decision: count(selected.map((record) => record.final_decision ?? record.decision ?? "none")),
      human_resolved: humanResolved,
      human_resolution_rate: rate(humanResolved, completed.length),
    },
    jobs: {
      total: jobs.length,
      by_status: count(jobStatuses),
      invalid: invalidJobs,
      invalid_rate: rate(invalidJobs, jobs.length),
    },
    findings: {
      total: findings.length,
      by_severity: count(findings.map((finding) => finding.severity)),
      by_type: count(findings.map((finding) => finding.type)),
      verified: findings.filter((finding) => finding.verified).length,
      factual_conflicts: selected.reduce((total, record) => total + record.factual_conflicts.length, 0),
      severity_conflicts: findings.filter((finding) => finding.type === "SEVERITY_CONFLICT").length,
      unilateral_valid_rate: rate(unilateral.filter((finding) => finding.verified).length, unilateral.length),
      consensus_valid_rate: rate(consensus.filter((finding) => finding.verified).length, consensus.length),
    },
    prior_findings: {
      total: priors.length,
      by_status: count(priors.map((finding) => finding.status)),
    },
    evidence: {
      reviews_with_evidence: selected.filter((record) => record.evidence.length > 0).length,
      items: evidence.length,
      by_status: count(evidence.map((item) => item.status)),
    },
    latency_ms: {
      samples: latencies.length,
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
    },
    reason_codes: count(reasonCodes),
  };
}
