import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { reviewerSchema, revisionSchema, type Reviewer } from "../contracts/review.js";
import { Queue } from "../core/queue.js";

export type CheckMode = "cross_review" | "parallel_review";

export interface CheckOptions {
  base_revision: string;
  target_revision: string;
  review_mode: CheckMode;
  generator: Reviewer;
  members: Reviewer[];
  review_profile: string;
  idempotency_key: string;
  timeout_ms: number;
  json: boolean;
}

export interface CheckResult {
  record: Record<string, unknown>;
  exitCode: number;
}

function required(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (!value) throw new Error(`${flag} requires a value`);
  return value;
}

export function parseCheckArgs(argv: string[]): CheckOptions {
  const values: Partial<Record<"base" | "target" | "mode" | "generator" | "members" | "profile" | "key" | "timeout", string>> = {};
  let json = false;
  let fresh = false;
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (flag === "--fresh") {
      fresh = true;
      continue;
    }
    if (flag === "--json") {
      json = true;
      continue;
    }
    if (!["--base", "--target", "--mode", "--generator", "--members", "--profile", "--idempotency-key", "--timeout-ms"].includes(flag)) {
      throw new Error(`Unknown check option: ${flag}`);
    }
    const value = required(argv, ++index, flag);
    if (flag === "--base") values.base = value;
    else if (flag === "--target") values.target = value;
    else if (flag === "--mode") values.mode = value;
    else if (flag === "--generator") values.generator = value;
    else if (flag === "--members") values.members = value;
    else if (flag === "--profile") values.profile = value;
    else if (flag === "--idempotency-key") values.key = value;
    else values.timeout = value;
  }
  if (!values.base) throw new Error("--base is required");
  if (!values.target) throw new Error("--target is required");
  const base_revision = revisionSchema.parse(values.base);
  const target_revision = revisionSchema.parse(values.target);
  const review_mode = (values.mode ?? "cross_review") as CheckMode;
  if (review_mode !== "cross_review" && review_mode !== "parallel_review") {
    throw new Error("--mode must be cross_review or parallel_review");
  }
  const generator = reviewerSchema.parse(values.generator ?? "claude");
  const members = (values.members ?? "codex").split(",").map((member) => reviewerSchema.parse(member.trim()));
  if (new Set(members).size !== members.length) throw new Error("--members must be distinct");
  if (members.length < 1 || members.length > 2) throw new Error("--members must contain one or two reviewers");
  if (review_mode === "cross_review") {
    if (members.length !== 1) throw new Error("cross_review requires exactly one member");
    if (members[0] === generator) throw new Error("generator and member must differ");
  } else if (members.length < 2) {
    throw new Error("parallel_review requires at least two members");
  }
  const review_profile = values.profile ?? "code_review";
  if (!review_profile.trim() || review_profile.length > 100) throw new Error("--profile must be 1-100 characters");
  const rawTimeout = values.timeout ?? process.env.WEFT_CHECK_TIMEOUT_MS ?? "600000";
  const timeout_ms = Number(rawTimeout);
  if (!Number.isSafeInteger(timeout_ms) || timeout_ms < 100 || timeout_ms > 3_600_000) {
    throw new Error("--timeout-ms must be between 100 and 3600000");
  }
  if (fresh && values.key !== undefined) throw new Error("--fresh cannot be combined with --idempotency-key");
  const idempotency_key = values.key ?? (fresh ? "ci:run:" + randomUUID() : "ci:" + createHash("sha256").update(JSON.stringify({
    base_revision, target_revision, review_mode, generator, members, review_profile,
  })).digest("hex").slice(0, 32));
  return {
    base_revision, target_revision, review_mode, generator, members,
    review_profile, idempotency_key, timeout_ms, json,
  };
}

export function checkExitCode(record: { status: string; decision?: unknown }): number {
  const decision = record.decision as {
    decision?: string;
    final_decision?: string;
  } | null | undefined;
  const value = decision?.final_decision ?? decision?.decision;
  if (value === "block") return 1;
  if (value === "require_review") return 2;
  if (value === "incomplete") return 3;
  if (value === "pass" || value === "pass_with_notes" || value === "warn") return 0;
  return 3;
}

export async function runCheck(workspace: string, state: string, options: CheckOptions): Promise<CheckResult> {
  const queue = new Queue(state, workspace);
  try {
    const submitted = queue.submit({
      action: "review",
      review_mode: options.review_mode,
      generator: options.generator,
      members: options.members,
      artifact: {
        type: "git_diff",
        base_revision: options.base_revision,
        target_revision: options.target_revision,
      },
      review_profile: options.review_profile,
      idempotency_key: options.idempotency_key,
    });
    const deadline = Date.now() + options.timeout_ms;
    while (true) {
      const record = queue.get(submitted.review_id) as unknown as Record<string, unknown>;
      if (!["queued", "running"].includes(record.status as string)) {
        return { record, exitCode: checkExitCode(record as { status: string; decision?: unknown }) };
      }
      if (Date.now() >= deadline) {
        queue.cancel(submitted.review_id);
        const cancelled = queue.get(submitted.review_id) as unknown as Record<string, unknown>;
        const status = cancelled.status as string;
        return {
          record: cancelled,
          exitCode: status === "cancelled" || status === "queued" || status === "running"
            ? 3
            : checkExitCode(cancelled as { status: string; decision?: unknown }),
        };
      }
      await delay(Math.min(250, Math.max(1, deadline - Date.now())));
    }
  } finally {
    queue.close();
  }
}

export function checkSummary(record: Record<string, unknown>) {
  const decision = record.decision as {
    decision?: string;
    final_decision?: string;
    reason_codes?: string[];
    human_review_required?: boolean;
  } | null | undefined;
  return {
    review_id: record.review_id,
    status: record.status,
    decision: decision?.decision ?? null,
    final_decision: decision?.final_decision ?? null,
    reason_codes: decision?.reason_codes ?? [],
    human_review_required: decision?.human_review_required ?? null,
  };
}
