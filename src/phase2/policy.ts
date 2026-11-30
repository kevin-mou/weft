import type { Evidence } from "../phase1/contract.js";
import type { Aggregation } from "./aggregate.js";

export type DecisionValue =
  | "pass"
  | "pass_with_notes"
  | "warn"
  | "require_review"
  | "block"
  | "incomplete";

export interface EvidenceSummary {
  total: number;
  passed: number;
  skipped: number;
  failed: string[];
  errors: string[];
}

export interface Decision {
  decision: DecisionValue;
  enforcement_mode: "advisory";
  reason_codes: string[];
  human_review_required: boolean;
  policy_version: "1.0";
  evidence?: EvidenceSummary;
}

function summarize(evidence: Evidence[]): EvidenceSummary | undefined {
  if (evidence.length === 0) return undefined;
  return {
    total: evidence.length,
    passed: evidence.filter((entry) => entry.status === "pass").length,
    skipped: evidence.filter((entry) => entry.status === "skipped").length,
    failed: evidence.filter((entry) => entry.status === "fail").map((entry) => entry.type),
    errors: evidence.filter((entry) => entry.status === "error").map((entry) => entry.type),
  };
}

export function decide(aggregation: Aggregation, evidence: Evidence[] = []): Decision {
  const summary = summarize(evidence);
  const base = { enforcement_mode: "advisory" as const, policy_version: "1.0" as const };

  const finish = (decision: DecisionValue, reasons: string[], human: boolean): Decision => {
    let value = decision;
    let required = human;
    const codes = new Set(reasons);
    if (summary?.errors.length) {
      codes.add("EVIDENCE_ERROR");
      if (["pass", "pass_with_notes", "warn"].includes(value)) {
        value = "incomplete";
        required = true;
      }
    }
    if (summary?.failed.length) {
      codes.add("EVIDENCE_FAILED");
      if (["pass", "pass_with_notes", "warn"].includes(value)) {
        value = "require_review";
        required = true;
      }
    }
    return {
      ...base,
      decision: value,
      reason_codes: [...codes],
      human_review_required: required,
      ...(summary ? { evidence: summary } : {}),
    };
  };

  if (aggregation.invalid_jobs.length > 0) {
    return finish("incomplete", ["INVALID_REVIEW"], true);
  }

  if (aggregation.verdict_conflict) {
    return finish("require_review", ["VERDICT_CONFLICT"], true);
  }

  const critical = aggregation.findings.filter((finding) => finding.severity === "critical");
  if (critical.length > 0) {
    const verified = critical.some((finding) => finding.verified);
    const reasons = [verified ? "VERIFIED_CRITICAL_FINDING" : "UNVERIFIED_CRITICAL_FINDING"];
    if (aggregation.coverage_gap) reasons.push("COVERAGE_GAP");
    return finish(verified ? "block" : "require_review", reasons, true);
  }

  const major = aggregation.findings.filter((finding) => finding.severity === "major");
  if (major.length > 0) {
    const verified = major.some((finding) => finding.verified);
    const reasons = [verified ? "VERIFIED_MAJOR_FINDING" : "UNVERIFIED_MAJOR_FINDING"];
    if (aggregation.coverage_gap) reasons.push("COVERAGE_GAP");
    return finish(verified ? "require_review" : "warn", reasons, verified);
  }

  if (aggregation.findings.length > 0) {
    const reasons = ["MINOR_FINDINGS"];
    if (aggregation.coverage_gap) reasons.push("COVERAGE_GAP");
    return finish("pass_with_notes", reasons, false);
  }

  const verdicts = new Set(aggregation.jobs
    .filter((job) => job.status === "succeeded" && job.verdict)
    .map((job) => job.verdict));
  if (verdicts.has("inconclusive") || verdicts.has("abstain")) {
    return finish("incomplete", ["INCONCLUSIVE_REVIEW"], true);
  }
  if (verdicts.has("fail")) {
    return finish("require_review", ["FAILED_WITHOUT_FINDINGS"], true);
  }

  const reasons = ["NO_FINDINGS"];
  if (aggregation.coverage_gap) reasons.push("COVERAGE_GAP");
  return finish("pass", reasons, false);
}
