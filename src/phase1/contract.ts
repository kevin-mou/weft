import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { z } from "zod";

export const reviewerSchema = z.enum(["claude", "codex"]);
export type Reviewer = z.infer<typeof reviewerSchema>;
const revision = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i).transform((value) => value.toLowerCase());
export const submitSchema = z.strictObject({
  action: z.literal("review"),
  review_mode: z.enum(["cross_review", "parallel_review"]),
  generator: reviewerSchema,
  members: z.array(reviewerSchema).min(1).max(2),
  artifact: z.strictObject({
    type: z.literal("git_diff"),
    base_revision: revision,
    target_revision: revision,
  }),
  requirements: z.array(z.string().max(4000)).max(20).default([]),
  constraints: z.array(z.string().max(4000)).max(20).default([]),
  idempotency_key: z.string().min(1).max(200),
});

export type Submit = z.infer<typeof submitSchema>;
const criteria = [
  { id: "correctness", text: "核对变更是否满足需求，并检查边界条件和错误处理。" },
  { id: "regression", text: "识别有 diff 证据支持的行为回归及其影响。" },
];
const digest = (text: string) => "sha256:" + createHash("sha256").update(text).digest("hex");

function git(workspace: string, args: string[], maxBuffer = 512 * 1024): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return execFileSync("/usr/bin/git", ["--no-replace-objects", "-C", workspace, ...args], {
    env, encoding: "utf8", maxBuffer, timeout: 10_000, stdio: ["ignore", "pipe", "pipe"],
  });
}

export function freeze(workspace: string, request: Submit) {
  const { base_revision: base, target_revision: target } = request.artifact;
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
  return {
    schema_version: "1.0",
    review_type: "code_review",
    requirements: request.requirements,
    constraints: request.constraints,
    artifact: { type: "git_diff", snapshot_id: randomUUID(), content_digest: digest(content), content },
    evidence: [],
    criteria,
    criteria_version: "weft-code-review-v1",
    criteria_digest: digest(JSON.stringify(criteria)),
  };
}

export type ReviewInput = ReturnType<typeof freeze>;
const location = z.strictObject({
  path: z.string().min(1),
  start_line: z.number().int().positive().nullable(),
  end_line: z.number().int().positive().nullable(),
});
const finding = z.strictObject({
  category: z.string().min(1),
  rule_id: z.string().nullable(),
  severity: z.enum(["critical", "major", "minor"]),
  location: location.nullable(),
  title: z.string().min(1),
  issue: z.string().min(1),
  evidence: z.array(z.strictObject({ type: z.literal("source_reference"), reference: z.string().min(1) })).min(1),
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
  const result = resultSchema.parse(output);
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
    coverage: {
      ...result.coverage,
      checked_criteria: checked,
      unchecked_criteria: input.criteria.map(({ id }) => id).filter((id) => !checked.includes(id)),
      inspected_artifacts: inspected,
    },
    findings,
  };
}
