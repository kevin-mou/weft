export interface ReviewInput {
  schema_version: string;
  review_type: string;
  requirements: string[];
  constraints: string[];
  artifact: {
    type: string;
    snapshot_id: string;
    content_digest: string;
    content: string;
  };
  evidence: unknown[];
  criteria: Array<{ id: string; text: string }>;
  criteria_version: string;
  criteria_digest: string;
}

export const reviewResultSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    verdict: {
      type: "string",
      enum: ["pass", "fail", "inconclusive", "abstain"],
    },
    coverage: {
      type: "object",
      additionalProperties: false,
      properties: {
        checked_criteria: { type: "array", items: { type: "string" } },
        unchecked_criteria: { type: "array", items: { type: "string" } },
        inspected_artifacts: { type: "array", items: { type: "string" } },
        limitations: { type: "array", items: { type: "string" } },
      },
      required: ["checked_criteria", "unchecked_criteria", "inspected_artifacts", "limitations"],
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          category: { type: "string" },
          severity: { type: "string", enum: ["critical", "major", "minor"] },
          title: { type: "string" },
          issue: { type: "string" },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
        },
        required: ["category", "severity", "title", "issue", "confidence"],
      },
    },
    scope_note: { type: "string" },
  },
  required: ["verdict", "coverage", "findings", "scope_note"],
} as const;

export interface ReviewSample {
  snapshotId: string;
  diff: string;
  diffDigest: string;
  requirement: string;
}

export function buildReviewInput(sample: ReviewSample): ReviewInput {
  return {
    schema_version: "1.0",
    review_type: "code_review",
    requirements: [sample.requirement],
    constraints: ["不得修改任何文件", "只依据提供的 ReviewInput 作出判断"],
    artifact: {
      type: "git_diff",
      snapshot_id: sample.snapshotId,
      content_digest: sample.diffDigest,
      content: sample.diff,
    },
    evidence: [],
    criteria: [
      { id: "SEC.INPUT_VALIDATION", text: "校验来自用户的外部输入路径，拒绝路径穿越" },
      { id: "CORRECT.LOAD_ERRORS", text: "文件不存在时给出明确错误" },
    ],
    criteria_version: "criteria-phase0",
    criteria_digest: "sha256:phase0",
  };
}

export function buildReviewPrompt(input: ReviewInput): string {
  return [
    "You are an independent code reviewer.",
    "Review the artifact below against the requirements and criteria.",
    "Do not modify files and do not run commands; reason only from the provided input.",
    "Return only one JSON object matching the required schema.",
    "",
    "ReviewInput:",
    JSON.stringify(input, null, 2),
  ].join("\n");
}
