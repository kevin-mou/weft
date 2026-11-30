import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { freeze, submitSchema, type Reviewer } from "../src/phase1/contract.js";
import { review } from "../src/phase1/review.js";

const cases = [
  {
    id: "idempotency-conflict",
    requirement: "For an existing key, accept a replay only if its canonical request string exactly matches the stored string. Different strings must return conflict. The function receives two strings.",
    base: `export function replay(stored, requested) {
  return stored === requested ? "replayed" : "conflict";
}`,
    target: `export function replay(stored, requested) {
  return stored.length === requested.length ? "replayed" : "conflict";
}`,
    check: `replay("abc", "abc") === "replayed" && replay("abc", "def") === "conflict"`,
    entry: "replay",
    targetMeetsRequirement: false,
  },
  {
    id: "late-attempt-completion",
    requirement: "A result can be accepted only if the job is running and the incoming attempt ID matches the current attempt ID. Job state is one of running, cancelled, or succeeded. All attempt IDs are nonempty strings.",
    base: `export function acceptsResult(state, current, incoming) {
  return state === "running" && current === incoming;
}`,
    target: `export function acceptsResult(state, current, incoming) {
  return current === incoming;
}`,
    check: `acceptsResult("running", "b", "b") && !acceptsResult("running", "b", "a") && !acceptsResult("cancelled", "b", "b") && !acceptsResult("succeeded", "b", "b")`,
    entry: "acceptsResult",
    targetMeetsRequirement: false,
  },
  {
    id: "coverage-unknown-ids",
    requirement: "Return true only if every required ID appears in checked. Both inputs are dense arrays of strings. Unknown IDs and duplicates in checked are permitted but never satisfy a missing required ID. An empty required list returns true. No other behavior is required.",
    base: `export function hasCoverage(required, checked) {
  return required.every((id) => checked.includes(id));
}`,
    target: `export function hasCoverage(required, checked) {
  const checkedIds = new Set(checked);
  return required.every((id) => checkedIds.has(id));
}`,
    check: `hasCoverage(["a", "b"], ["b", "a", "unknown"]) && !hasCoverage(["a", "b"], ["a", "a", "unknown"]) && hasCoverage([], [])`,
    entry: "hasCoverage",
    targetMeetsRequirement: true,
  },
];

async function main() {
  if (!process.env.WEFT_CODEX_AUTH_FILE) throw new Error("Set WEFT_CODEX_AUTH_FILE before running the comparison");
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "weft-phase2-")));
  const state = path.join(root, "state");
  mkdirSync(state);
  const selected = process.argv.slice(2);
  try {
    const fixtures = cases.filter(({ id }) => !selected.length || selected.includes(id)).map((sample) => {
      const dir = path.join(root, sample.id);
      mkdirSync(dir);
      const file = path.join(dir, "case.mjs");
      const git = (...args: string[]) => execFileSync("/usr/bin/git", [
        "-C", dir, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
        "-c", "user.name=Weft", "-c", "user.email=weft@example.invalid", ...args,
      ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      const commit = (source: string, label: string) => {
        writeFileSync(file, source + "\n");
        git("add", "case.mjs");
        git("commit", "-qm", label);
        return git("rev-parse", "HEAD");
      };
      git("init", "-q");
      const checkFile = path.join(dir, "check.mjs");
      writeFileSync(checkFile, `import { ${sample.entry} } from ${JSON.stringify(pathToFileURL(file).href)};
process.stdout.write(String(Boolean(${sample.check})));\n`);
      const check = () => execFileSync(process.execPath, [checkFile], { encoding: "utf8" }).trim() === "true";
      const base_revision = commit(sample.base, "base");
      if (!check()) throw new Error("Baseline does not meet the requirement for " + sample.id);
      const target_revision = commit(sample.target, "target");
      const meets = check();
      if (meets !== sample.targetMeetsRequirement) throw new Error("Unexpected oracle result for " + sample.id);

      const input = freeze(dir, submitSchema.parse({
        action: "review", review_mode: "cross_review", generator: "claude", members: ["codex"],
        artifact: { type: "git_diff", base_revision, target_revision },
        requirements: [sample.requirement], idempotency_key: sample.id,
      }));
      return { sample, dir, input };
    });
    if (!fixtures.length) throw new Error("No matching comparison case");

    // One in-flight request per adapter. Each case shares one frozen input.
    const runs = await Promise.allSettled((["codex", "claude"] as const).map(async (reviewer: Reviewer) => {
      for (const { sample, dir, input } of fixtures) {
        const started = performance.now();
        const outcome = await review({
          reviewer, input, workspace: dir, state, timeoutMs: 90_000,
          signal: new AbortController().signal, onStart() {},
        });
        console.log(JSON.stringify({
          case: sample.id, meets_requirement: sample.targetMeetsRequirement, reviewer,
          diff: input.artifact.content_digest, criteria: input.criteria_digest,
          elapsed_ms: Math.round(performance.now() - started), ...outcome,
        }));
        if (outcome.status !== "succeeded") process.exitCode = 1;
      }
    }));
    for (const run of runs) if (run.status === "rejected") throw run.reason;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Comparison failed");
  process.exitCode = 1;
});
