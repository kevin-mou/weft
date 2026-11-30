import type { Aggregation } from "./aggregate.js";

export type DecisionValue =
  | "pass"
  | "pass_with_notes"
  | "warn"
  | "require_review"
  | "block"
  | "incomplete";

export interface Decision {
  decision: DecisionValue;
  enforcement_mode: "advisory";
  reason_codes: string[];
  human_review_required: boolean;
  policy_version: "1.0";
}

export function decide(aggregation: Aggregation): Decision {
  const reasonCodes: string[] = [];
  const base = { enforcement_mode: "advisory" as const, policy_version: "1.0" as const };

  if (aggregation.invalid_jobs.length > 0) {
    return { ...base, decision: "incomplete", reason_codes: ["INVALID_REVIEW"], human_review_required: true };
  }

  if (aggregation.verdict_conflict) {
    reasonCodes.push("VERDICT_CONFLICT");
    return { ...base, decision: "require_review", reason_codes: reasonCodes, human_review_required: true };
  }

  const critical = aggregation.findings.filter((finding) => finding.severity === "critical");
  if (critical.length > 0) {
    const verified = critical.some((finding) => finding.verified);
    reasonCodes.push(verified ? "VERIFIED_CRITICAL_FINDING" : "UNVERIFIED_CRITICAL_FINDING");
    if (aggregation.coverage_gap) reasonCodes.push("COVERAGE_GAP");
    return {
      ...base,
      decision: verified ? "block" : "require_review",
      reason_codes: reasonCodes,
      human_review_required: true,
    };
  }

  const major = aggregation.findings.filter((finding) => finding.severity === "major");
  if (major.length > 0) {
    const verified = major.some((finding) => finding.verified);
    reasonCodes.push(verified ? "VERIFIED_MAJOR_FINDING" : "UNVERIFIED_MAJOR_FINDING");
    if (aggregation.coverage_gap) reasonCodes.push("COVERAGE_GAP");
    return {
      ...base,
      decision: verified ? "require_review" : "warn",
      reason_codes: reasonCodes,
      human_review_required: verified,
    };
  }

  if (aggregation.findings.length > 0) {
    reasonCodes.push("MINOR_FINDINGS");
    if (aggregation.coverage_gap) reasonCodes.push("COVERAGE_GAP");
    return { ...base, decision: "pass_with_notes", reason_codes: reasonCodes, human_review_required: false };
  }

  const verdicts = new Set(aggregation.jobs
    .filter((job) => job.status === "succeeded" && job.verdict)
    .map((job) => job.verdict));
  if (verdicts.has("inconclusive") || verdicts.has("abstain")) {
    reasonCodes.push("INCONCLUSIVE_REVIEW");
    return { ...base, decision: "incomplete", reason_codes: reasonCodes, human_review_required: true };
  }
  if (verdicts.has("fail")) {
    reasonCodes.push("FAILED_WITHOUT_FINDINGS");
    return { ...base, decision: "require_review", reason_codes: reasonCodes, human_review_required: true };
  }

  reasonCodes.push("NO_FINDINGS");
  if (aggregation.coverage_gap) reasonCodes.push("COVERAGE_GAP");
  return { ...base, decision: "pass", reason_codes: reasonCodes, human_review_required: false };
}
