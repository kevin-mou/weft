import { z } from "zod";
import type { AggregatedFinding, FindingRef, PriorFindingSummary, Severity } from "../review/aggregate.js";
import type { PriorResolutionSummary } from "../review/policy.js";
import type { ReviewRecord } from "./record.js";

export const compareSchema = z.strictObject({
  base_review_id: z.uuid(),
  target_review_id: z.uuid(),
});

export type ComparisonStatus = "persisting" | "new" | "resolved" | "uncertain" | "not_reported";

export interface ComparisonFinding {
  title: string;
  category: string;
  rule_id: string | null;
  severity: Severity;
  path: string | null;
  start_line: number | null;
  end_line: number | null;
  verified: boolean;
  agreement: AggregatedFinding["type"];
  refs: FindingRef[];
}

export interface ComparisonEntry {
  status: ComparisonStatus;
  base: ComparisonFinding | null;
  target: ComparisonFinding | null;
  prior_finding_id?: string;
  prior_status?: PriorFindingSummary["status"];
  severity_changed?: boolean;
  verification_changed?: boolean;
}

export interface ComparisonReview {
  review_id: string;
  status: string;
  review_type: string;
  review_profile: string;
  previous_review_id: string | null;
  artifact: ReviewRecord["artifact"];
  decision: string | null;
  final_decision: string | null;
  reason_codes: string[];
  findings_total: number;
  human_resolution: boolean;
  created_at: string;
  updated_at: string;
}

export interface VersionComparison {
  comparison_version: "1.0";
  base: ComparisonReview;
  target: ComparisonReview;
  decision: {
    base: string | null;
    target: string | null;
    base_final: string | null;
    target_final: string | null;
    changed: boolean;
    final_changed: boolean;
  };
  findings: {
    entries: ComparisonEntry[];
    summary: {
      base_total: number;
      target_total: number;
      persisting: number;
      new: number;
      resolved: number;
      uncertain: number;
      not_reported: number;
    };
  };
  prior_resolution?: PriorResolutionSummary;
}

function view(finding: AggregatedFinding): ComparisonFinding {
  return {
    title: finding.title,
    category: finding.category,
    rule_id: finding.rule_id,
    severity: finding.severity,
    path: finding.path,
    start_line: finding.start_line,
    end_line: finding.end_line,
    verified: finding.verified,
    agreement: finding.type,
    refs: finding.refs,
  };
}

function matchScore(base: AggregatedFinding, target: AggregatedFinding): number | null {
  if (base.path && target.path && base.path !== target.path) return null;
  if (base.rule_id && target.rule_id && base.rule_id !== target.rule_id) return null;
  if ((!base.rule_id || !target.rule_id) && base.category !== target.category) return null;
  let score = base.rule_id && target.rule_id ? 100 : 60;
  if (base.path && target.path) score += 10;
  if (base.start_line != null && base.end_line != null && target.start_line != null && target.end_line != null) {
    if (base.start_line <= target.end_line && target.start_line <= base.end_line) score += 20;
    else score -= Math.min(15, Math.abs(base.start_line - target.start_line));
  }
  if (base.title.trim().toLowerCase() === target.title.trim().toLowerCase()) score += 10;
  if (base.severity === target.severity) score += 5;
  return score;
}

function matchFindings(base: AggregatedFinding[], target: AggregatedFinding[]) {
  const pairs: Array<{ base: number; target: number; score: number }> = [];
  for (let i = 0; i < base.length; i++) {
    for (let j = 0; j < target.length; j++) {
      const score = matchScore(base[i], target[j]);
      if (score !== null) pairs.push({ base: i, target: j, score });
    }
  }
  pairs.sort((a, b) => b.score - a.score || a.base - b.base || a.target - b.target);
  const baseMatches = new Map<number, number>();
  const targetMatched = new Set<number>();
  for (const pair of pairs) {
    if (baseMatches.has(pair.base) || targetMatched.has(pair.target)) continue;
    baseMatches.set(pair.base, pair.target);
    targetMatched.add(pair.target);
  }
  return { baseMatches, targetMatched };
}

function refKey(ref: FindingRef): string {
  return `${ref.job_id}:${ref.finding_id}`;
}

function priorFor(finding: AggregatedFinding, priors: PriorFindingSummary[]): PriorFindingSummary | undefined {
  const keys = new Set(finding.refs.map(refKey));
  return priors.find((prior) => prior.refs.some((ref) => keys.has(refKey(ref))));
}

function reviewView(record: ReviewRecord): ComparisonReview {
  return {
    review_id: record.review_id,
    status: record.status,
    review_type: record.review_type,
    review_profile: record.review_profile,
    previous_review_id: record.previous_review_id,
    artifact: record.artifact,
    decision: record.decision,
    final_decision: record.final_decision,
    reason_codes: record.reason_codes,
    findings_total: record.findings.length,
    human_resolution: record.human_resolution,
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

export function compareReviews(base: ReviewRecord, target: ReviewRecord): VersionComparison {
  if (!base.decision || !target.decision) throw new Error("Both reviews need a decision");
  const { baseMatches, targetMatched } = matchFindings(base.findings, target.findings);
  const direct = target.previous_review_id === base.review_id;
  const entries: ComparisonEntry[] = [];

  for (let index = 0; index < base.findings.length; index++) {
    const finding = base.findings[index];
    const targetIndex = baseMatches.get(index);
    const prior = direct ? priorFor(finding, target.prior_findings) : undefined;
    if (targetIndex !== undefined) {
      const matched = target.findings[targetIndex];
      entries.push({
        status: "persisting",
        base: view(finding),
        target: view(matched),
        ...(prior ? { prior_finding_id: prior.prior_finding_id, prior_status: prior.status } : {}),
        severity_changed: finding.severity !== matched.severity,
        verification_changed: finding.verified !== matched.verified,
      });
      continue;
    }
    if (prior) {
      entries.push({
        status: prior.status === "fixed" ? "resolved" : prior.status === "open" ? "persisting" : "uncertain",
        base: view(finding),
        target: null,
        prior_finding_id: prior.prior_finding_id,
        prior_status: prior.status,
      });
      continue;
    }
    entries.push({ status: "not_reported", base: view(finding), target: null });
  }

  for (let index = 0; index < target.findings.length; index++) {
    if (!targetMatched.has(index)) {
      entries.push({ status: "new", base: null, target: view(target.findings[index]) });
    }
  }

  const count = (status: ComparisonStatus) => entries.filter((entry) => entry.status === status).length;
  return {
    comparison_version: "1.0",
    base: reviewView(base),
    target: reviewView(target),
    decision: {
      base: base.decision,
      target: target.decision,
      base_final: base.final_decision,
      target_final: target.final_decision,
      changed: base.decision !== target.decision,
      final_changed: base.final_decision !== target.final_decision,
    },
    findings: {
      entries,
      summary: {
        base_total: base.findings.length,
        target_total: target.findings.length,
        persisting: count("persisting"),
        new: count("new"),
        resolved: count("resolved"),
        uncertain: count("uncertain"),
        not_reported: count("not_reported"),
      },
    },
    ...(direct && target.prior_resolution ? { prior_resolution: target.prior_resolution } : {}),
  };
}
