import type { PreviousFinding } from "../phase1/contract.js";

export type Severity = "critical" | "major" | "minor";

export interface StoredFinding {
  finding_id: string;
  category: string;
  rule_id: string | null;
  severity: Severity;
  location: {
    artifact_id: string;
    path: string;
    start_line: number | null;
    end_line: number | null;
  } | null;
  title: string;
  issue?: string;
  confidence?: "high" | "medium" | "low";
  suggestion?: string;
  evidence?: Array<{ type: "source_reference"; reference: string }>;
  verification_status?: string;
}

export interface PriorAssessment {
  prior_finding_id: string;
  status: "fixed" | "open" | "uncertain";
  note: string;
  evidence: Array<{ type: "source_reference"; reference: string }>;
}

export interface StoredResult {
  verdict: "pass" | "fail" | "inconclusive" | "abstain";
  coverage: {
    checked_criteria: string[];
    unchecked_criteria: string[];
    inspected_artifacts: string[];
    limitations: string[];
  };
  findings: StoredFinding[];
  prior_assessments?: PriorAssessment[];
}

export interface AggregationJob {
  job_id: string;
  reviewer: string;
  status: string;
  result: StoredResult | null;
}

export interface FindingRef {
  job_id: string;
  reviewer: string;
  finding_id: string;
}

export interface AggregatedFinding {
  type: "CONSENSUS" | "UNILATERAL" | "SEVERITY_CONFLICT";
  match: "rule_id" | "category_location" | null;
  artifact_id: string | null;
  path: string | null;
  start_line: number | null;
  end_line: number | null;
  category: string;
  rule_id: string | null;
  severity: Severity;
  severities: Severity[];
  verified: boolean;
  title: string;
  issue: string;
  suggestion: string;
  evidence: Array<{ type: "source_reference"; reference: string }>;
  refs: FindingRef[];
}

export interface PriorAssessmentView {
  job_id: string;
  reviewer: string;
  status: PriorAssessment["status"];
  note: string;
}

export interface PriorFindingSummary {
  prior_finding_id: string;
  status: "fixed" | "open" | "uncertain" | "conflicted";
  statuses: Array<PriorAssessment["status"]>;
  severity: Severity;
  verified: boolean;
  title: string;
  path: string | null;
  refs: PreviousFinding["refs"];
  assessments: PriorAssessmentView[];
}

export interface AggregationJobView {
  job_id: string;
  reviewer: string;
  status: string;
  verdict: string | null;
}

export interface Aggregation {
  jobs: AggregationJobView[];
  findings: AggregatedFinding[];
  prior_findings?: PriorFindingSummary[];
  invalid_jobs: string[];
  verdict_conflict: boolean;
  coverage_gap: boolean;
}

interface Entry {
  jobId: string;
  reviewer: string;
  finding: StoredFinding;
}

const SEVERITY_ORDER: Record<Severity, number> = { critical: 3, major: 2, minor: 1 };

function overlaps(a: StoredFinding, b: StoredFinding): boolean {
  const left = a.location;
  const right = b.location;
  if (!left || !right) return false;
  if (left.artifact_id !== right.artifact_id || left.path !== right.path) return false;
  if (left.start_line == null || left.end_line == null || right.start_line == null || right.end_line == null) {
    return false;
  }
  return left.start_line <= right.end_line && right.start_line <= left.end_line;
}

function matchKind(a: StoredFinding, b: StoredFinding): "rule_id" | "category_location" | null {
  if (!overlaps(a, b)) return null;
  if (a.rule_id && b.rule_id) return a.rule_id === b.rule_id ? "rule_id" : null;
  return a.category === b.category ? "category_location" : null;
}

function finalizeGroup(entries: Entry[], match: "rule_id" | "category_location" | null): AggregatedFinding {
  const severities = [...new Set(entries.map((entry) => entry.finding.severity))];
  const jobs = new Set(entries.map((entry) => entry.jobId));
  const severity = severities.reduce((best, current) =>
    SEVERITY_ORDER[current] > SEVERITY_ORDER[best] ? current : best, severities[0]);
  const representative = entries[0].finding;
  const located = entries.find((entry) => entry.finding.location);
  return {
    type: jobs.size > 1 ? (severities.length > 1 ? "SEVERITY_CONFLICT" : "CONSENSUS") : "UNILATERAL",
    match: jobs.size > 1 ? match : null,
    artifact_id: located?.finding.location?.artifact_id ?? null,
    path: located?.finding.location?.path ?? null,
    start_line: located?.finding.location?.start_line ?? null,
    end_line: located?.finding.location?.end_line ?? null,
    category: representative.category,
    rule_id: representative.rule_id,
    severity,
    severities,
    verified: entries.some((entry) => entry.finding.verification_status === "verified"),
    title: representative.title,
    issue: representative.issue ?? "",
    suggestion: representative.suggestion ?? "",
    evidence: representative.evidence ?? [],
    refs: entries.map((entry) => ({
      job_id: entry.jobId,
      reviewer: entry.reviewer,
      finding_id: entry.finding.finding_id,
    })),
  };
}

export function aggregate(jobs: AggregationJob[], previousFindings: PreviousFinding[] = []): Aggregation {
  const entries: Entry[] = [];
  for (const job of jobs) {
    if (job.status !== "succeeded" || !job.result) continue;
    for (const finding of job.result.findings) {
      entries.push({ jobId: job.job_id, reviewer: job.reviewer, finding });
    }
  }

  const parent = entries.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root];
    while (parent[index] !== index) {
      const next = parent[index];
      parent[index] = root;
      index = next;
    }
    return root;
  };
  const union = (a: number, b: number) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[rootB] = rootA;
  };

  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      if (entries[i].jobId === entries[j].jobId) continue;
      if (matchKind(entries[i].finding, entries[j].finding)) union(i, j);
    }
  }

  const groups = new Map<number, Entry[]>();
  entries.forEach((entry, index) => {
    const root = find(index);
    groups.set(root, [...(groups.get(root) ?? []), entry]);
  });

  const findings = [...groups.values()].map((group) => {
    let match: "rule_id" | "category_location" | null = null;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        if (group[i].jobId === group[j].jobId) continue;
        const kind = matchKind(group[i].finding, group[j].finding);
        if (kind === "rule_id") match = "rule_id";
        else if (kind === "category_location" && !match) match = "category_location";
      }
    }
    return finalizeGroup(group, match);
  });

  const successful = jobs.filter((job) => job.status === "succeeded" && job.result);
  const verdicts = new Set(successful.map((job) => job.result!.verdict));
  const coverageSignatures = successful.map((job) => JSON.stringify({
    checked: [...job.result!.coverage.checked_criteria].sort(),
    inspected: [...job.result!.coverage.inspected_artifacts].sort(),
  }));
  const priorSummaries: PriorFindingSummary[] = previousFindings.map((prior) => {
    const assessments: PriorAssessmentView[] = [];
    for (const job of successful) {
      const assessment = job.result!.prior_assessments?.find(
        (candidate) => candidate.prior_finding_id === prior.prior_finding_id,
      );
      if (assessment) {
        assessments.push({
          job_id: job.job_id,
          reviewer: job.reviewer,
          status: assessment.status,
          note: assessment.note,
        });
      }
    }
    const statuses = [...new Set(assessments.map(({ status }) => status))];
    const status: PriorFindingSummary["status"] = statuses.length === 0
      ? "uncertain"
      : statuses.length === 1 ? statuses[0] : "conflicted";
    return {
      prior_finding_id: prior.prior_finding_id,
      status,
      statuses,
      severity: prior.severity,
      verified: prior.verified,
      title: prior.title,
      path: prior.path,
      refs: prior.refs,
      assessments,
    };
  });

  return {
    jobs: jobs.map((job) => ({
      job_id: job.job_id,
      reviewer: job.reviewer,
      status: job.status,
      verdict: job.result?.verdict ?? null,
    })),
    findings,
    ...(previousFindings.length > 0 ? { prior_findings: priorSummaries } : {}),
    invalid_jobs: jobs.filter((job) => job.status !== "succeeded" || !job.result).map((job) => job.job_id),
    verdict_conflict: verdicts.has("pass") && verdicts.has("fail"),
    coverage_gap: new Set(coverageSignatures).size > 1,
  };
}
