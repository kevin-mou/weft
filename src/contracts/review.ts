import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import { criteriaProfile, type CriteriaProfile, type Criterion } from "../catalog/builtin.js";

export const reviewerSchema = z.enum(["claude", "codex"]);
export type Reviewer = z.infer<typeof reviewerSchema>;
export const severitySchema = z.enum(["critical", "major", "minor"]);
export const revisionSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i).transform((value) => value.toLowerCase());
export const artifactSchema = z.strictObject({
  type: z.literal("git_diff"),
  base_revision: revisionSchema,
  target_revision: revisionSchema,
});
export const evidenceSchema = z.strictObject({
  type: z.string().min(1).max(100),
  status: z.enum(["pass", "fail", "error", "skipped"]),
  tool: z.string().min(1).max(200),
  version: z.string().max(200).default("unknown"),
  artifact_digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  executed_at: z.string().min(1).max(100),
  details: z.string().max(4000).optional(),
});
export type Evidence = z.infer<typeof evidenceSchema>;
const reviewModeSchema = z.enum(["cross_review", "parallel_review"]);
const baseReviewFields = {
  review_mode: reviewModeSchema,
  generator: reviewerSchema,
  members: z.array(reviewerSchema).min(1).max(2),
  artifact: artifactSchema,
  requirements: z.array(z.string().max(4000)).max(20).default([]),
  constraints: z.array(z.string().max(4000)).max(20).default([]),
  evidence: z.array(evidenceSchema).max(20).default([]),
  idempotency_key: z.string().min(1).max(200),
};
export const submitSchema = z.strictObject({
  action: z.literal("review"),
  review_profile: z.string().min(1).max(100).default("code_review"),
  ...baseReviewFields,
});
export const rereviewSchema = z.strictObject({
  previous_review_id: z.uuid(),
  review_profile: z.string().min(1).max(100).optional(),
  ...baseReviewFields,
});
export type Submit = z.infer<typeof submitSchema>;
export type Rereview = z.infer<typeof rereviewSchema>;
export type ReviewMode = z.infer<typeof reviewModeSchema>;
export type Severity = z.infer<typeof severitySchema>;
export type PreviousFindingRef = { job_id: string; reviewer: string; finding_id: string };
export interface PreviousFinding {
  prior_finding_id: string;
  severity: Severity;
  category: string;
  rule_id: string | null;
  title: string;
  issue: string;
  suggestion: string;
  path: string | null;
  start_line: number | null;
  end_line: number | null;
  evidence: Array<{ type: "source_reference"; reference: string }>;
  verified: boolean;
  refs: PreviousFindingRef[];
}
export interface PreviousReview {
  review_id: string;
  review_mode: ReviewMode;
  review_profile: string;
  artifact: Submit["artifact"];
  resolution: { decision: string | null; note: string } | null;
  findings: PreviousFinding[];
}

export interface ReviewArtifact {
  type: "git_diff";
  snapshot_id: string;
  content_digest: string;
  content: string;
}

export interface ProposalArtifact {
  proposal_id: string;
  label: string;
  artifact: ReviewArtifact;
}

export interface ReviewInput {
  schema_version: string;
  review_type: "code_review" | "targeted_review" | "proposal_comparison";
  review_profile: string;
  requirements: string[];
  constraints: string[];
  artifact: ReviewArtifact;
  evidence: Evidence[];
  criteria: Criterion[];
  criteria_version: string;
  criteria_digest: string;
  previous_review?: PreviousReview;
  proposals?: ProposalArtifact[];
  base_revision?: string;
}
export const resolutionSchema = z.strictObject({
  review_id: z.uuid(),
  decision: z.enum(["pass", "pass_with_notes", "warn", "require_review", "block"]).optional(),
  note: z.string().max(4000).default(""),
  verified_findings: z.array(z.strictObject({
    job_id: z.uuid(),
    finding_id: z.string().min(1).max(100),
  })).max(100).default([]),
});
export const retrySchema = z.strictObject({
  review_id: z.uuid(),
  job_id: z.uuid().optional(),
});
export type Resolution = z.infer<typeof resolutionSchema>;
export type Retry = z.infer<typeof retrySchema>;

const digest = (text: string) => "sha256:" + createHash("sha256").update(text).digest("hex");

function git(workspace: string, args: string[], maxBuffer = 512 * 1024): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return execFileSync("/usr/bin/git", ["--no-replace-objects", "-C", workspace, ...args], {
    env, encoding: "utf8", maxBuffer, timeout: 10_000, stdio: ["ignore", "pipe", "pipe"],
  });
}

export function diffArtifact(workspace: string, artifact: Submit["artifact"]) {
  const { base_revision: base, target_revision: target } = artifact;
  for (const sha of [base, target]) {
    if (git(workspace, ["cat-file", "-t", sha]).trim() !== "commit") {
      throw new Error("base_revision and target_revision must identify commits");
    }
  }
  const content = git(workspace, [
    "-c", "core.quotePath=true", "diff", "--no-ext-diff", "--no-textconv", "--no-color",
    "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "-U3", base, target, "--",
  ]);
  if (!content.trim()) throw new Error("The selected commits have no diff");
  return { content, content_digest: digest(content) };
}

type FreezeRequest = {
  artifact: Submit["artifact"];
  review_profile: string;
  requirements: string[];
  constraints: string[];
  evidence: Evidence[];
};

export function freeze(
  workspace: string,
  request: FreezeRequest,
  previous?: PreviousReview,
  profile: CriteriaProfile = criteriaProfile(request.review_profile),
): ReviewInput {
  const artifact = diffArtifact(workspace, request.artifact);
  return {
    schema_version: "1.0",
    review_type: previous ? "targeted_review" : "code_review",
    review_profile: request.review_profile,
    requirements: request.requirements,
    constraints: request.constraints,
    artifact: {
      type: "git_diff",
      snapshot_id: randomUUID(),
      content_digest: artifact.content_digest,
      content: artifact.content,
    },
    evidence: request.evidence,
    ...(previous ? { previous_review: previous } : {}),
    criteria: profile.criteria,
    criteria_version: profile.version,
    criteria_digest: digest(JSON.stringify(profile.criteria)),
  };
}

const location = z.strictObject({
  path: z.string().min(1),
  start_line: z.number().int().positive().nullable(),
  end_line: z.number().int().positive().nullable(),
});
const sourceReferenceSchema = z.strictObject({
  type: z.literal("source_reference"),
  reference: z.string().min(1),
});
const finding = z.strictObject({
  category: z.string().min(1),
  rule_id: z.string().nullable(),
  severity: severitySchema,
  location: location.nullable(),
  title: z.string().min(1),
  issue: z.string().min(1),
  evidence: z.array(sourceReferenceSchema).min(1),
  confidence: z.enum(["high", "medium", "low"]),
  suggestion: z.string(),
});
export const resultSchema = z.strictObject({
  verdict: z.enum(["pass", "fail", "inconclusive", "abstain"]),
  coverage: z.strictObject({
    checked_criteria: z.array(z.string()),
    unchecked_criteria: z.array(z.string()),
    inspected_artifacts: z.array(z.string()),
    limitations: z.array(z.string()),
  }),
  findings: z.array(finding),
  scope_note: z.string(),
});
const priorAssessmentSchema = z.strictObject({
  prior_finding_id: z.string().min(1).max(100),
  status: z.enum(["fixed", "open", "uncertain"]),
  note: z.string().max(2000).default(""),
  evidence: z.array(sourceReferenceSchema).max(10).default([]),
});
export const rereviewResultSchema = resultSchema.extend({
  prior_findings: z.array(priorAssessmentSchema).default([]),
});

// Git C-quotes unusual paths and emits UTF-8 bytes as octal escapes.
function patchPath(header: string): string {
  if (!header.startsWith('"')) return header.split("\t", 1)[0].slice(2);
  const escapes: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };
  const bytes: number[] = [];
  for (const token of header.slice(1, header.lastIndexOf('"')).match(/\\[0-7]{3}|\\.|./g) ?? []) {
    if (/^\\[0-7]{3}$/.test(token)) bytes.push(parseInt(token.slice(1), 8));
    else bytes.push(...Buffer.from(token.startsWith("\\") ? escapes[token[1]] ?? token[1] : token));
  }
  return Buffer.from(bytes).toString("utf8").slice(2);
}

export function normalizeResult(input: ReviewInput, output: unknown) {
  if (input.review_type === "proposal_comparison") {
    throw new Error("Proposal comparisons require normalizeProposalResult");
  }
  const targeted = input.review_type === "targeted_review";
  const parsed = targeted ? rereviewResultSchema.parse(output) : resultSchema.parse(output);
  const { prior_findings: rawPriorFindings = [], ...result } = parsed as z.infer<typeof rereviewResultSchema>;
  if (targeted) {
    const expected = input.previous_review?.findings ?? [];
    const expectedIds = new Set(expected.map(({ prior_finding_id }) => prior_finding_id));
    const seen = new Set<string>();
    for (const assessment of rawPriorFindings) {
      if (!expectedIds.has(assessment.prior_finding_id)) {
        throw new Error(`Unknown prior finding: ${assessment.prior_finding_id}`);
      }
      if (seen.has(assessment.prior_finding_id)) {
        throw new Error(`Duplicate prior finding assessment: ${assessment.prior_finding_id}`);
      }
      if (assessment.status === "fixed" && assessment.evidence.length === 0) {
        throw new Error(`A fixed prior finding requires source_reference evidence: ${assessment.prior_finding_id}`);
      }
      seen.add(assessment.prior_finding_id);
    }
    if (seen.size !== expectedIds.size) {
      throw new Error("A targeted review must assess every prior finding");
    }
  }
  const paths = new Map<string, Array<[number, number]>>();
  let current: Array<[number, number]> | undefined;
  let previousPath: string | undefined;
  let headers = false;
  for (const line of input.artifact.content.split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = undefined;
      previousPath = undefined;
      headers = true;
    } else if (headers && line.startsWith("--- ") && line !== "--- /dev/null") {
      previousPath = patchPath(line.slice(4));
    } else if (headers && line.startsWith("+++ ")) {
      const path = line === "+++ /dev/null" ? previousPath : patchPath(line.slice(4));
      if (path) {
        current = [];
        paths.set(path, current);
      }
      headers = false;
    } else if (current && line.startsWith("@@ ")) {
      const match = / \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) continue;
      const start = Number(match[1]);
      const length = Number(match[2] ?? 1);
      if (length) current.push([start, start + length - 1]);
    }
  }

  const inspected = result.coverage.inspected_artifacts.filter((path) => paths.has(path));
  const checked = input.criteria.map(({ id }) => id).filter((id) => result.coverage.checked_criteria.includes(id));
  const insufficient = result.verdict === "pass" && (inspected.length === 0 || checked.length !== input.criteria.length);
  if (result.verdict === "pass" && result.findings.length) throw new Error("A pass result cannot contain findings");

  const findings = result.findings.map(({ location, ...item }, index) => {
    const spans = location && paths.get(location.path);
    const start = location?.start_line;
    const end = location?.end_line;
    const validLines = start != null && end != null && start <= end && spans &&
      spans.some(([first, last]) => start >= first && end <= last);
    return {
      ...item,
      rule_id: input.criteria.some(({ id }) => id === item.rule_id) ? item.rule_id : null,
      finding_id: "F-" + (index + 1),
      location: location && spans ? {
        artifact_id: input.artifact.snapshot_id,
        path: location.path,
        start_line: validLines ? start : null,
        end_line: validLines ? end : null,
      } : null,
      verification_status: "unverified",
    };
  });
  return {
    ...result,
    verdict: insufficient ? "inconclusive" : result.verdict,
    verdict_raw: result.verdict,
    reason_codes: insufficient ? ["INSUFFICIENT_COVERAGE"] : [],
    ...(targeted ? { prior_assessments: rawPriorFindings } : {}),
    coverage: {
      ...result.coverage,
      checked_criteria: checked,
      unchecked_criteria: input.criteria.map(({ id }) => id).filter((id) => !checked.includes(id)),
      inspected_artifacts: inspected,
    },
    findings,
  };
}
