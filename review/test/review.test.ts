import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { diffArtifact, freeze, normalizeResult, submitSchema, type PreviousFinding } from "../../src/contracts/review.js";
import { Queue, workerLock } from "../../src/core/queue.js";
import { reviewProfile } from "../../src/review/runner.js";
import { runProcess } from "../../src/adapters/spawn.js";
import { aggregate, type StoredResult } from "../../src/review/aggregate.js";
import { decide } from "../../src/review/policy.js";
import { normalizeProposalResult } from "../../src/proposals/index.js";
import { checkExitCode, parseCheckArgs } from "../../src/ci/index.js";
import { evidenceSandboxSupported, runEvidence } from "../../src/evidence/index.js";
import { cases } from "../benchmark/cases.js";
import { cleanupFixtures, fixture } from "./support.js";

afterEach(cleanupFixtures);

test("parallel review aggregates severities and issues an advisory decision", () => {
  const { workspace, state, request } = fixture();
  const queue = new Queue(state, workspace);
  try {
    const submitted = queue.submit({
      ...request, review_mode: "parallel_review", members: ["claude", "codex"],
      idempotency_key: "parallel",
    });
    expect(submitted.jobs).toHaveLength(2);

    const first = queue.claim("w1")!;
    const coverage = {
      checked_criteria: first.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    const makeFinding = (severity: "critical" | "major") => ({
      category: "correctness", rule_id: "correctness", severity,
      location: { path: "example.txt", start_line: 1, end_line: 1 },
      title: "same defect", issue: "same defect",
      evidence: [{ type: "source_reference" as const, reference: "example.txt:1" }],
      confidence: "high" as const, suggestion: "fix",
    });
    const firstResult = normalizeResult(first.input, {
      verdict: "fail", coverage, findings: [makeFinding("critical")], scope_note: "",
    });
    queue.finish(first.job_id, first.attempt, "succeeded", null, firstResult);

    const second = queue.claim("w2")!;
    const secondResult = normalizeResult(second.input, {
      verdict: "fail", coverage, findings: [makeFinding("major")], scope_note: "",
    });
    queue.finish(second.job_id, second.attempt, "succeeded", null, secondResult);

    const record = queue.get(submitted.review_id);
    expect(record.status).toBe("succeeded");
    expect(record.jobs).toHaveLength(2);
    expect(record.jobs.map((job) => job.relationship).sort()).toEqual(["heterogeneous", "same_tool"]);
    const decision = record.decision as {
      decision: string; enforcement_mode: string; reason_codes: string[];
      aggregation: { findings: Array<{ type: string; severity: string; match: string }> };
    };
    expect(decision).toMatchObject({
      decision: "require_review",
      enforcement_mode: "advisory",
      reason_codes: ["UNVERIFIED_CRITICAL_FINDING"],
    });
    expect(decision.aggregation.findings).toEqual([
      expect.objectContaining({ type: "SEVERITY_CONFLICT", severity: "critical", match: "rule_id" }),
    ]);
  } finally {
    queue.close();
  }
}, 10_000);

test("policy drives pass, verdict conflict, and incomplete decisions", () => {
  const clean: StoredResult = {
    verdict: "pass",
    coverage: {
      checked_criteria: ["correctness", "regression"],
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    },
    findings: [],
  };
  const cleanReview = aggregate([
    { job_id: "a", reviewer: "claude", status: "succeeded", result: clean },
    { job_id: "b", reviewer: "codex", status: "succeeded", result: clean },
  ]);
  expect(decide(cleanReview)).toMatchObject({ decision: "pass", reason_codes: ["NO_FINDINGS"] });
  const priorFinding = (status: "fixed" | "open" | "uncertain" | "conflicted", verified = false) => ({
    prior_finding_id: "PF-1",
    status,
    statuses: (status === "conflicted" ? ["fixed", "open"] : [status]) as Array<"fixed" | "open" | "uncertain">,
    severity: "critical" as const,
    verified,
    title: "prior defect",
    path: "example.txt",
    refs: [],
    assessments: [],
  });
  expect(decide({ ...cleanReview, prior_findings: [priorFinding("open")] })).toMatchObject({
    decision: "require_review", reason_codes: ["PRIOR_CRITICAL_OPEN"],
    prior_resolution: { total: 1, fixed: 0, open: 1, uncertain: 0, conflicted: 0 },
  });
  expect(decide({ ...cleanReview, prior_findings: [priorFinding("open", true)] })).toMatchObject({
    decision: "block", reason_codes: ["PRIOR_CRITICAL_OPEN"],
  });
  expect(decide({ ...cleanReview, prior_findings: [priorFinding("conflicted")] })).toMatchObject({
    decision: "require_review", reason_codes: ["PRIOR_CRITICAL_CONFLICT"],
  });
  expect(decide({ ...cleanReview, prior_findings: [priorFinding("fixed", true)] })).toMatchObject({
    decision: "pass", reason_codes: ["NO_FINDINGS", "PRIOR_FINDINGS_FIXED"],
  });

  const previous: PreviousFinding = {
    prior_finding_id: "PF-1", severity: "critical", category: "correctness",
    rule_id: "correctness", title: "prior defect", issue: "prior defect", suggestion: "",
    path: "example.txt", start_line: 1, end_line: 1,
    evidence: [{ type: "source_reference", reference: "example.txt:1" }],
    verified: false, refs: [{ job_id: "old", reviewer: "claude", finding_id: "F-1" }],
  };
  const priorAggregation = aggregate([
    { job_id: "a", reviewer: "claude", status: "succeeded", result: { ...clean, prior_assessments: [{
      prior_finding_id: "PF-1", status: "fixed", note: "", evidence: [{ type: "source_reference", reference: "example.txt:1" }],
    }] } },
    { job_id: "b", reviewer: "codex", status: "succeeded", result: { ...clean, prior_assessments: [{
      prior_finding_id: "PF-1", status: "open", note: "", evidence: [],
    }] } },
  ], [previous]);
  expect(priorAggregation.prior_findings).toEqual([
    expect.objectContaining({
      prior_finding_id: "PF-1", status: "conflicted", statuses: ["fixed", "open"],
    }),
  ]);
  expect(decide(priorAggregation)).toMatchObject({
    decision: "require_review", reason_codes: ["PRIOR_CRITICAL_CONFLICT"],
    prior_resolution: { total: 1, conflicted: 1 },
  });
  const evidence = (status: "pass" | "fail" | "error") => [{
    type: "type_check", status, tool: "tsc", version: "1.0",
    artifact_digest: "sha256:" + "0".repeat(64), executed_at: new Date().toISOString(),
  }];
  expect(decide(cleanReview, evidence("pass"))).toMatchObject({ decision: "pass" });
  expect(decide(cleanReview, evidence("fail"))).toMatchObject({
    decision: "require_review", reason_codes: expect.arrayContaining(["EVIDENCE_FAILED"]),
  });
  expect(decide(cleanReview, evidence("error"))).toMatchObject({
    decision: "incomplete", reason_codes: expect.arrayContaining(["EVIDENCE_ERROR"]),
  });

  const conflict = aggregate([
    { job_id: "a", reviewer: "claude", status: "succeeded", result: clean },
    { job_id: "b", reviewer: "codex", status: "succeeded", result: { ...clean, verdict: "fail" } },
  ]);
  expect(decide(conflict)).toMatchObject({ decision: "require_review", reason_codes: ["VERDICT_CONFLICT"] });

  const invalid = aggregate([{ job_id: "a", reviewer: "claude", status: "failed", result: null }]);
  expect(decide(invalid)).toMatchObject({ decision: "incomplete", reason_codes: ["INVALID_REVIEW"] });
});

test("semantic matches and factual conflicts remain explicit", () => {
  const finding = (title: string, issue: string, start: number) => ({
    finding_id: `${title}:${start}`,
    category: "correctness",
    rule_id: "correctness",
    severity: "major" as const,
    location: { artifact_id: "snap", path: "example.txt", start_line: start, end_line: start },
    title,
    issue,
    evidence: [{ type: "source_reference" as const, reference: `example.txt:${start}` }],
    confidence: "high" as const,
    suggestion: "",
    verification_status: "unverified",
  });
  const result = (findings: ReturnType<typeof finding>[]) => ({
    verdict: "fail" as const,
    coverage: {
      checked_criteria: ["correctness", "regression"],
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    },
    findings,
  });
  const semantic = aggregate([
    { job_id: "a", reviewer: "claude", status: "succeeded",
      result: result([finding("missing input validation", "external input is not validated", 1)]) },
    { job_id: "b", reviewer: "codex", status: "succeeded",
      result: result([finding("missing input validation", "external input is not validated", 10)]) },
  ]);
  expect(semantic.findings).toHaveLength(1);
  expect(semantic.findings[0]).toMatchObject({ type: "CONSENSUS", match: "semantic" });
  expect(semantic.factual_conflicts).toEqual([]);

  const conflict = aggregate([
    { job_id: "a", reviewer: "claude", status: "succeeded",
      result: result([finding("missing input validation", "external input is not validated", 1)]) },
    { job_id: "b", reviewer: "codex", status: "succeeded",
      result: result([finding("race condition in cache", "concurrent writes corrupt the cache", 1)]) },
  ]);
  expect(conflict.findings).toHaveLength(2);
  expect(conflict.factual_conflicts).toHaveLength(1);
  expect(conflict.factual_conflicts[0]).toMatchObject({
    path: "example.txt", start_line: 1, similarity: 0,
  });
  expect(decide(conflict)).toMatchObject({
    decision: "require_review", reason_codes: ["FACTUAL_CONFLICT"],
  });
});

test("semantic matching corpus separates paraphrases from factual conflicts", () => {
  const finding = (title: string, issue: string, line: number, category = "correctness") => ({
    finding_id: `${title}:${line}`,
    category,
    rule_id: category,
    severity: "major" as const,
    location: { artifact_id: "snap", path: "example.txt", start_line: line, end_line: line },
    title,
    issue,
    evidence: [{ type: "source_reference" as const, reference: `example.txt:${line}` }],
    confidence: "high" as const,
    suggestion: "",
    verification_status: "unverified",
  });
  const result = (findings: ReturnType<typeof finding>[]) => ({
    verdict: "fail" as const,
    coverage: {
      checked_criteria: ["correctness", "regression"],
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    },
    findings,
  });
  const pair = (left: ReturnType<typeof finding>, right: ReturnType<typeof finding>) => aggregate([
    { job_id: "a", reviewer: "claude", status: "succeeded", result: result([left]) },
    { job_id: "b", reviewer: "codex", status: "succeeded", result: result([right]) },
  ]);

  const paraphrases = [
    pair(
      finding("missing input validation", "external input is not validated", 1),
      finding("unvalidated external input", "input validation missing", 10),
    ),
    pair(
      finding("权限校验缺失", "外部输入缺少校验", 1),
      finding("权限校验缺失", "外部输入未校验", 10),
    ),
    pair(
      finding("zero-denominator null guard removed",
        "the zero denominator guard is removed and division returns infinity instead of null", 1),
      finding("zero denominators no longer return null",
        "the zero check is removed so division returns infinity instead of null", 10),
    ),
    pair(
      finding("validation accepts negative and fractional values",
        "negative numbers and fractional values are accepted as valid", 1),
      finding("function accepts negative numbers",
        "negative and fractional values are accepted without validation", 10),
    ),
    pair(
      finding("sparse array holes become NaN values",
        "the loop converts sparse array holes to NaN entries", 1),
      finding("sparse arrays now produce NaN entries",
        "holes in sparse arrays are converted into NaN entries", 10),
    ),
  ];
  for (const match of paraphrases) {
    expect(match.findings).toHaveLength(1);
    expect(match.findings[0]).toMatchObject({ type: "CONSENSUS", match: "semantic" });
    expect(match.factual_conflicts).toEqual([]);
  }

  const conflicts = [
    pair(
      finding("missing input validation", "external input is not validated", 1),
      finding("race condition in cache", "concurrent writes corrupt the cache", 1),
    ),
    pair(
      finding("权限校验缺失", "外部输入缺少校验", 1),
      finding("缓存并发写入", "并发更新破坏缓存", 1),
    ),
    pair(
      finding("zero-denominator null guard removed",
        "the zero denominator guard is removed and division returns infinity instead of null", 1),
      finding("sparse array holes become NaN values",
        "the loop converts sparse array holes to NaN entries", 1),
    ),
    pair(
      finding("missing authorization check", "the operation does not check authorization", 1),
      finding("SQL injection risk", "untrusted SQL is concatenated into the query", 1),
    ),
  ];
  for (const conflict of conflicts) {
    expect(conflict.findings).toHaveLength(2);
    expect(conflict.factual_conflicts).toHaveLength(1);
    expect(decide(conflict)).toMatchObject({
      decision: "require_review", reason_codes: ["FACTUAL_CONFLICT"],
    });
  }

  const differentCategory = pair(
    finding("missing input validation", "external input is not validated", 1, "correctness"),
    finding("cache race", "concurrent writes corrupt the cache", 1, "regression"),
  );
  expect(differentCategory.findings).toHaveLength(2);
  expect(differentCategory.factual_conflicts).toEqual([]);
});

test("targeted re-review assesses prior findings and gates unresolved ones", () => {
  const { workspace, state, request } = fixture();
  const queue = new Queue(state, workspace);
  try {
    const initial = queue.submit({ ...request, idempotency_key: "initial" });
    const first = queue.claim("w1")!;
    const coverage = {
      checked_criteria: first.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    const initialResult = normalizeResult(first.input, {
      verdict: "fail", coverage, scope_note: "",
      findings: [{
        category: "correctness", rule_id: "correctness", severity: "critical",
        location: { path: "example.txt", start_line: 1, end_line: 1 },
        title: "defect", issue: "defect", suggestion: "fix",
        evidence: [{ type: "source_reference" as const, reference: "example.txt:1" }],
        confidence: "high" as const,
      }],
    }) as { findings: Array<{ finding_id: string }> };
    queue.finish(first.job_id, first.attempt, "succeeded", null, initialResult);
    queue.resolve({
      review_id: initial.review_id,
      note: "confirmed",
      verified_findings: [{ job_id: first.job_id, finding_id: initialResult.findings[0].finding_id }],
    });

    writeFileSync(path.join(workspace, "example.txt"), "after\nfixed\n");
    execFileSync("/usr/bin/git", ["-C", workspace, "commit", "-qam", "fix"], { stdio: "ignore" });
    const fixedRevision = execFileSync("/usr/bin/git", ["-C", workspace, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const artifact = {
      type: "git_diff" as const,
      base_revision: request.artifact.target_revision,
      target_revision: fixedRevision,
    };
    const rereview = queue.rereview({
      previous_review_id: initial.review_id,
      review_mode: "cross_review", generator: "claude", members: ["codex"],
      artifact, idempotency_key: "rereview-fixed",
    });
    expect(rereview).toMatchObject({
      review_type: "targeted_review", previous_review_id: initial.review_id,
    });
    const second = queue.claim("w2")!;
    expect(second.input.review_type).toBe("targeted_review");
    expect(second.input.previous_review?.findings).toEqual([
      expect.objectContaining({ prior_finding_id: "PF-1", severity: "critical", verified: true }),
    ]);
    const secondCoverage = {
      checked_criteria: second.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    const assessment = (
      status: "fixed" | "open" | "uncertain",
      evidence: Array<{ type: "source_reference"; reference: string }> = [],
    ) => ({
      prior_findings: [{ prior_finding_id: "PF-1", status, note: status, evidence }],
    });
    expect(() => normalizeResult(second.input, {
      verdict: "pass", coverage: secondCoverage, findings: [], scope_note: "", prior_findings: [],
    })).toThrow("must assess every prior finding");
    expect(() => normalizeResult(second.input, {
      verdict: "pass", coverage: secondCoverage, findings: [], scope_note: "", ...assessment("fixed"),
    })).toThrow("requires source_reference evidence");
    expect(() => normalizeResult(second.input, {
      verdict: "pass", coverage: secondCoverage, findings: [], scope_note: "",
      prior_findings: [{ prior_finding_id: "PF-2", status: "open", note: "", evidence: [] }],
    })).toThrow("Unknown prior finding");
    const fixedResult = normalizeResult(second.input, {
      verdict: "pass", coverage: secondCoverage, findings: [], scope_note: "",
      ...assessment("fixed", [{ type: "source_reference", reference: "example.txt:2" }]),
    });
    queue.finish(second.job_id, second.attempt, "succeeded", null, fixedResult);
    const fixedDecision = queue.get(rereview.review_id).decision as {
      decision: string;
      reason_codes: string[];
      prior_resolution: { fixed: number; open: number };
    };
    expect(fixedDecision).toMatchObject({
      decision: "pass",
      reason_codes: expect.arrayContaining(["NO_FINDINGS", "PRIOR_FINDINGS_FIXED"]),
      prior_resolution: { fixed: 1, open: 0 },
    });
    const fixedComparison = queue.compare({
      base_review_id: initial.review_id, target_review_id: rereview.review_id,
    });
    expect(fixedComparison).toMatchObject({
      comparison_version: "1.0",
      base: { review_id: initial.review_id },
      target: { review_id: rereview.review_id },
      decision: { base: "block", target: "pass", changed: true },
      findings: { summary: {
        base_total: 1, target_total: 0, persisting: 0, new: 0,
        resolved: 1, uncertain: 0, not_reported: 0,
      } },
      prior_resolution: { total: 1, fixed: 1, open: 0 },
    });
    expect(fixedComparison.findings.entries).toEqual([
      expect.objectContaining({
        status: "resolved", prior_finding_id: "PF-1", prior_status: "fixed",
        base: expect.objectContaining({ severity: "critical" }), target: null,
      }),
    ]);

    const openReview = queue.rereview({
      previous_review_id: initial.review_id,
      review_mode: "cross_review", generator: "claude", members: ["codex"],
      artifact, idempotency_key: "rereview-open",
    });
    const third = queue.claim("w3")!;
    const openCoverage = {
      checked_criteria: third.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    const openResult = normalizeResult(third.input, {
      verdict: "fail", coverage: openCoverage, scope_note: "",
      findings: [{
        category: "regression", rule_id: "regression", severity: "minor",
        location: { path: "example.txt", start_line: 2, end_line: 2 },
        title: "new issue", issue: "new issue", suggestion: "check",
        evidence: [{ type: "source_reference" as const, reference: "example.txt:2" }],
        confidence: "medium" as const,
      }],
      ...assessment("open"),
    });
    queue.finish(third.job_id, third.attempt, "succeeded", null, openResult);
    expect(queue.get(openReview.review_id).decision).toMatchObject({
      decision: "block",
      reason_codes: expect.arrayContaining(["PRIOR_CRITICAL_OPEN"]),
      prior_resolution: { open: 1 },
    });
    const openComparison = queue.compare({
      base_review_id: initial.review_id, target_review_id: openReview.review_id,
    });
    expect(openComparison.findings.summary).toMatchObject({
      base_total: 1, target_total: 1, persisting: 1, new: 1, resolved: 0, not_reported: 0,
    });
    expect(openComparison.findings.entries).toEqual([
      expect.objectContaining({
        status: "persisting", prior_status: "open", target: null,
        base: expect.objectContaining({ severity: "critical" }),
      }),
      expect.objectContaining({
        status: "new", base: null,
        target: expect.objectContaining({ rule_id: "regression", severity: "minor" }),
      }),
    ]);

    const chained = queue.rereview({
      previous_review_id: openReview.review_id,
      review_mode: "cross_review", generator: "claude", members: ["codex"],
      artifact, idempotency_key: "rereview-chained",
    });
    const fourth = queue.claim("w4")!;
    expect(fourth.input.previous_review?.review_id).toBe(openReview.review_id);
    expect(fourth.input.previous_review?.findings).toEqual([
      expect.objectContaining({ prior_finding_id: "PF-1", rule_id: "regression", severity: "minor" }),
      expect.objectContaining({
        prior_finding_id: "PF-2", rule_id: "correctness", severity: "critical", verified: true,
      }),
    ]);
    queue.cancel(chained.review_id);
  } finally {
    queue.close();
  }
}, 10_000);

test("proposal comparison ranks independent proposals without consensus aggregation", () => {
  const { workspace, state, request } = fixture();
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-C", workspace, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("checkout", "-q", request.artifact.base_revision);
  writeFileSync(path.join(workspace, "example.txt"), "proposal-b\n");
  git("commit", "-qam", "proposal-b");
  const proposalB = git("rev-parse", "HEAD");
  const queue = new Queue(state, workspace);
  try {
    const baseRequest = {
      base_revision: request.artifact.base_revision,
      proposals: [
        { proposal_id: "A", label: "after", target_revision: request.artifact.target_revision },
        { proposal_id: "B", label: "proposal-b", target_revision: proposalB },
      ],
      members: ["claude", "codex"],
      idempotency_key: "proposals",
    };
    const submitted = queue.compareProposals(baseRequest);
    expect(submitted).toMatchObject({ review_type: "proposal_comparison" });
    expect(submitted.jobs).toHaveLength(2);
    expect(submitted.jobs.map((job) => job.relationship)).toEqual(["independent", "independent"]);
    const first = queue.claim("p1")!;
    const second = queue.claim("p2")!;
    expect(first.input.proposals).toHaveLength(2);
    const output = (input: { criteria: Array<{ id: string }> }, order: string[]) => ({
      ranking: order,
      proposals: [
        {
          proposal_id: "A",
          scores: input.criteria.map((criterion) => ({
            criterion_id: criterion.id, score: 5, rationale: "A is stronger",
          })),
          strengths: ["clear"], weaknesses: [], summary: "A",
        },
        {
          proposal_id: "B",
          scores: input.criteria.map((criterion) => ({
            criterion_id: criterion.id, score: 3, rationale: "B is simpler",
          })),
          strengths: [], weaknesses: ["less complete"], summary: "B",
        },
      ],
      coverage: { evaluated_criteria: input.criteria.map((criterion) => criterion.id), limitations: [] },
      summary: "comparison",
    });
    const firstResult = normalizeProposalResult(first.input, output(first.input, ["A", "B"]));
    const secondResult = normalizeProposalResult(second.input, output(second.input, ["A", "B"]));
    queue.finish(first.job_id, first.attempt, "succeeded", null, firstResult);
    queue.finish(second.job_id, second.attempt, "succeeded", null, secondResult);

    const record = queue.get(submitted.review_id);
    expect(record).toMatchObject({
      review_type: "proposal_comparison", generator: null, review_mode: null,
    });
    const decision = record.decision as {
      decision: string;
      recommended_proposal_id: string | null;
      reason_codes: string[];
      proposal_comparison: {
        ranking: string[];
        proposals: Array<{ proposal_id: string; rank_mean: number; overall_mean: number }>;
        invalid_jobs: string[];
      };
    };
    expect(decision).toMatchObject({
      decision: "recommend",
      recommended_proposal_id: "A",
      reason_codes: ["UNANIMOUS_RECOMMENDATION"],
      proposal_comparison: { ranking: ["A", "B"], invalid_jobs: [] },
    });
    expect(decision.proposal_comparison.proposals[0]).toMatchObject({
      proposal_id: "A", rank_mean: 1, overall_mean: 5,
    });
    expect(decision.proposal_comparison.proposals[1]).toMatchObject({
      proposal_id: "B", rank_mean: 2, overall_mean: 3,
    });

    expect(() => normalizeProposalResult(first.input, {
      ...output(first.input, ["A", "B"]), ranking: ["A"],
    })).toThrow(/Ranking/);
    const missing = output(first.input, ["A", "B"]);
    missing.proposals = missing.proposals.slice(0, 1);
    expect(() => normalizeProposalResult(first.input, missing)).toThrow(/Every proposal/);
    expect(() => normalizeProposalResult(first.input, {
      ...output(first.input, ["A", "B"]),
      coverage: { evaluated_criteria: ["correctness"], limitations: [] },
    })).toThrow(/coverage/);
    expect(() => queue.rereview({
      previous_review_id: submitted.review_id,
      review_mode: request.review_mode,
      generator: request.generator,
      members: request.members,
      artifact: request.artifact,
      idempotency_key: "rereview-proposal",
    })).toThrow(/cannot be re-reviewed/);

    const conflict = queue.compareProposals({ ...baseRequest, idempotency_key: "proposals-conflict" });
    const third = queue.claim("p3")!;
    const fourth = queue.claim("p4")!;
    queue.finish(third.job_id, third.attempt, "succeeded", null,
      normalizeProposalResult(third.input, output(third.input, ["A", "B"])));
    queue.finish(fourth.job_id, fourth.attempt, "succeeded", null,
      normalizeProposalResult(fourth.input, output(fourth.input, ["B", "A"])));
    expect(queue.get(conflict.review_id).decision).toMatchObject({
      decision: "require_review", recommended_proposal_id: null, reason_codes: ["RANKING_CONFLICT"],
    });

    const failedReview = queue.compareProposals({ ...baseRequest, idempotency_key: "proposals-failed" });
    const failedJob = queue.claim("p5")!;
    queue.finish(failedJob.job_id, failedJob.attempt, "failed", "ADAPTER_EXECUTION_FAILED");
    expect(queue.stats({}).jobs.invalid).toBe(1);
    expect(queue.get(failedReview.review_id).status).toBe("queued");
    queue.cancel(failedReview.review_id);

    queue.upsertProfile({
      profile_id: "proposal_review",
      version: "proposal-v1",
      criteria: [{ id: "FIT", text: "Check that the proposal fits the requirements." }],
    });
    const customProposal = queue.compareProposals({
      ...baseRequest, review_profile: "proposal_review", idempotency_key: "proposals-custom",
    });
    const customJob = queue.claim("p6")!;
    expect(customJob.input.criteria.map(({ id }) => id)).toEqual(["FIT"]);
    expect(customJob.input.criteria_version).toBe("proposal-v1");
    queue.cancel(customProposal.review_id);
  } finally {
    queue.close();
  }
}, 10_000);

test("stats summarize decisions, findings, evidence, and latency", () => {
  const { workspace, state, request } = fixture();
  const queue = new Queue(state, workspace);
  try {
    const completed = queue.submit({
      ...request, review_profile: "security_review", idempotency_key: "stats-completed",
      evidence: [{
        type: "type_check", status: "pass", tool: "tsc", version: "1.0",
        artifact_digest: diffArtifact(workspace, request.artifact).content_digest,
        executed_at: new Date().toISOString(),
      }],
    });
    const job = queue.claim("w1")!;
    const coverage = {
      checked_criteria: job.input.criteria.map(({ id }) => id),
      unchecked_criteria: [],
      inspected_artifacts: ["example.txt"],
      limitations: [],
    };
    const result = normalizeResult(job.input, {
      verdict: "fail", coverage, scope_note: "",
      findings: [{
        category: "security", rule_id: job.input.criteria[0].id, severity: "major",
        location: { path: "example.txt", start_line: 1, end_line: 1 },
        title: "issue", issue: "issue", suggestion: "fix",
        evidence: [{ type: "source_reference" as const, reference: "example.txt:1" }],
        confidence: "medium" as const,
      }],
    });
    queue.finish(job.job_id, job.attempt, "succeeded", null, result);
    const queued = queue.submit({ ...request, idempotency_key: "stats-queued" });

    const stats = queue.stats({});
    expect(stats.window).toMatchObject({ reviews: 2, completed: 1, since: null });
    expect(stats.reviews).toMatchObject({
      by_status: { succeeded: 1, queued: 1 },
      by_type: { code_review: 2 },
      by_profile: { security_review: 1, code_review: 1 },
      by_decision: { warn: 1, none: 1 },
      by_final_decision: { warn: 1, none: 1 },
      human_resolved: 0,
      human_resolution_rate: 0,
    });
    expect(stats.jobs).toMatchObject({
      total: 2, by_status: { succeeded: 1, queued: 1 }, invalid: 0, invalid_rate: 0,
    });
    expect(stats.findings).toMatchObject({
      total: 1, by_severity: { major: 1 }, by_type: { UNILATERAL: 1 }, verified: 0,
      unilateral_valid_rate: 0, consensus_valid_rate: null,
    });
    expect(stats.evidence).toMatchObject({
      reviews_with_evidence: 1, items: 1, by_status: { pass: 1 },
    });
    expect(stats.latency_ms.samples).toBe(1);
    expect(stats.latency_ms.p95).toEqual(expect.any(Number));

    expect(queue.stats({ review_profile: "security_review" }).window).toMatchObject({
      reviews: 1, completed: 1,
    });
    const future = new Date(Date.now() + 60_000).toISOString();
    expect(queue.stats({ since: future }).window.reviews).toBe(0);
    expect(() => queue.stats({ since: "not-a-date" })).toThrow(/valid timestamp/);
    expect(() => queue.compare({
      base_review_id: completed.review_id, target_review_id: completed.review_id,
    })).toThrow(/itself/);
    expect(() => queue.compare({
      base_review_id: completed.review_id, target_review_id: queued.review_id,
    })).toThrow(/has not completed/);
  } finally {
    queue.close();
  }
}, 10_000);


test("uncertain verdicts cannot release CI and verification stays at its reported severity", () => {
  const baseFinding = {
    finding_id: "F-1", category: "correctness", rule_id: "correctness",
    location: { artifact_id: "snapshot", path: "example.txt", start_line: 1, end_line: 1 },
    title: "Same finding", issue: "Same finding", severity: "minor" as const,
    verification_status: "unverified" as const,
  };
  const job = (id: string, verdict: StoredResult["verdict"], findings: StoredResult["findings"]) => ({
    job_id: id, reviewer: id, status: "succeeded", result: {
      verdict, findings, coverage: { checked_criteria: [], unchecked_criteria: [], inspected_artifacts: [], limitations: [] },
    },
  });
  for (const verdict of ["inconclusive", "abstain"] as const) {
    const decision = decide(aggregate([job("one", verdict, []), job("two", "fail", [baseFinding])]));
    expect(decision).toMatchObject({ decision: "incomplete", reason_codes: expect.arrayContaining(["INCONCLUSIVE_REVIEW"]) });
    expect(checkExitCode({ status: "succeeded", decision })).toBe(3);
  }
  const aggregation = aggregate([
    job("one", "fail", [{ ...baseFinding, severity: "critical" }]),
    job("two", "fail", [{ ...baseFinding, verification_status: "verified" }]),
  ]);
  expect(aggregation.findings).toMatchObject([{ severity: "critical", verified: false }]);
  expect(decide(aggregation)).toMatchObject({ decision: "require_review", reason_codes: ["UNVERIFIED_CRITICAL_FINDING"] });
});
