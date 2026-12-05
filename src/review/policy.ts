import type { Evidence } from "../contracts/review.js";
import type { Aggregation, Severity } from "./aggregate.js";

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

export interface PriorResolutionSummary {
  total: number;
  fixed: number;
  open: number;
  uncertain: number;
  conflicted: number;
}

export interface Decision {
  decision: DecisionValue;
  enforcement_mode: "advisory";
  reason_codes: string[];
  human_review_required: boolean;
  policy_version: "1.1";
  evidence?: EvidenceSummary;
  prior_resolution?: PriorResolutionSummary;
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
  const prior = aggregation.prior_findings ?? [];
  const factualConflicts = aggregation.factual_conflicts ?? [];
  const priorResolution: PriorResolutionSummary | undefined = prior.length > 0 ? {
    total: prior.length,
    fixed: prior.filter((finding) => finding.status === "fixed").length,
    open: prior.filter((finding) => finding.status === "open").length,
    uncertain: prior.filter((finding) => finding.status === "uncertain").length,
    conflicted: prior.filter((finding) => finding.status === "conflicted").length,
  } : undefined;
  const base = {
    enforcement_mode: "advisory" as const,
    policy_version: "1.1" as const,
    ...(priorResolution ? { prior_resolution: priorResolution } : {}),
  };
  const unresolved = (severity: Severity) =>
    prior.filter((finding) => finding.severity === severity && finding.status !== "fixed");
  const priorReasons = (severity: Severity): string[] => {
    const findings = unresolved(severity);
    const codes = new Set<string>();
    const prefix = `PRIOR_${severity.toUpperCase()}`;
    if (findings.some((finding) => finding.status === "open")) codes.add(prefix + "_OPEN");
    if (findings.some((finding) => finding.status === "uncertain")) codes.add(prefix + "_UNCERTAIN");
    if (findings.some((finding) => finding.status === "conflicted")) codes.add(prefix + "_CONFLICT");
    return [...codes];
  };

  const verdicts = new Set(aggregation.jobs
    .filter((job) => job.status === "succeeded" && job.verdict)
    .map((job) => job.verdict));
  const finish = (decision: DecisionValue, reasons: string[], human: boolean): Decision => {
    let value = decision;
    let required = human;
    const codes = new Set(reasons);
    if ((verdicts.has("inconclusive") || verdicts.has("abstain")) &&
        ["pass", "pass_with_notes", "warn"].includes(value)) {
      codes.add("INCONCLUSIVE_REVIEW");
      value = "incomplete";
      required = true;
    }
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
    const reasons = ["VERDICT_CONFLICT"];
    if (factualConflicts.length > 0) reasons.push("FACTUAL_CONFLICT");
    return finish("require_review", reasons, true);
  }

  const critical = aggregation.findings.filter((finding) => finding.severity === "critical");
  const priorCritical = unresolved("critical");
  if (critical.length > 0 || priorCritical.length > 0) {
    const verified = critical.some((finding) => finding.verified) || priorCritical.some((finding) => finding.verified);
    const reasons: string[] = [];
    if (critical.length > 0) {
      reasons.push(critical.some((finding) => finding.verified)
        ? "VERIFIED_CRITICAL_FINDING" : "UNVERIFIED_CRITICAL_FINDING");
    }
    reasons.push(...priorReasons("critical"));
    if (factualConflicts.length > 0) reasons.push("FACTUAL_CONFLICT");
    if (aggregation.coverage_gap) reasons.push("COVERAGE_GAP");
    return finish(verified ? "block" : "require_review", reasons, true);
  }

  if (factualConflicts.length > 0) {
    const reasons = ["FACTUAL_CONFLICT"];
    if (aggregation.coverage_gap) reasons.push("COVERAGE_GAP");
    return finish("require_review", reasons, true);
  }

  const major = aggregation.findings.filter((finding) => finding.severity === "major");
  const priorMajor = unresolved("major");
  if (major.length > 0 || priorMajor.length > 0) {
    const verified = major.some((finding) => finding.verified) || priorMajor.some((finding) => finding.verified);
    const reasons: string[] = [];
    if (major.length > 0) {
      reasons.push(major.some((finding) => finding.verified)
        ? "VERIFIED_MAJOR_FINDING" : "UNVERIFIED_MAJOR_FINDING");
    }
    reasons.push(...priorReasons("major"));
    if (aggregation.coverage_gap) reasons.push("COVERAGE_GAP");
    return finish(verified ? "require_review" : "warn", reasons, verified);
  }

  const priorMinor = unresolved("minor");
  if (aggregation.findings.length > 0 || priorMinor.length > 0) {
    const reasons: string[] = [];
    if (aggregation.findings.length > 0) reasons.push("MINOR_FINDINGS");
    reasons.push(...priorReasons("minor"));
    if (aggregation.coverage_gap) reasons.push("COVERAGE_GAP");
    return finish("pass_with_notes", reasons, false);
  }

  if (verdicts.has("fail")) {
    return finish("require_review", ["FAILED_WITHOUT_FINDINGS"], true);
  }

  const reasons = ["NO_FINDINGS"];
  if (prior.length > 0) reasons.push("PRIOR_FINDINGS_FIXED");
  if (aggregation.coverage_gap) reasons.push("COVERAGE_GAP");
  return finish("pass", reasons, false);
}
