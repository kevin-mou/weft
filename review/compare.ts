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
  {
    id: "negative-number-validation",
    requirement: "Return true only for integers from 0 through 100 inclusive. Inputs may be negative or fractional. The function must not mutate its input.",
    base: `export function valid(value) {
  return Number.isInteger(value) && value >= 0 && value <= 100;
}`,
    target: `export function valid(value) {
  return value <= 100;
}`,
    check: `valid(0) && valid(100) && !valid(-1) && !valid(101) && !valid(1.5)`,
    entry: "valid",
    targetMeetsRequirement: false,
  },
  {
    id: "clean-array-transform",
    requirement: "Return a new array containing each input value doubled. The input array must not be mutated.",
    base: `export function doubled(values) {
  return values.map((value) => value * 2);
}`,
    target: `export function doubled(values) {
  return values.slice().map((value) => value * 2);
}`,
    check: `(() => { const source = [1, 2]; const result = doubled(source); return JSON.stringify(result) === "[2,4]" && JSON.stringify(source) === "[1,2]"; })()`,
    entry: "doubled",
    targetMeetsRequirement: true,
  },
  {
    id: "username-normalization",
    requirement: "Trim leading and trailing whitespace from a string, lowercase all characters, and return an empty string for empty input. Inputs are strings.",
    base: `export function normalize(value) {
  return value.trim().toLowerCase();
}`,
    target: `export function normalize(value) {
  return value.replace(/^\\s+|\\s+$/g, "").toLowerCase();
}`,
    check: `normalize(" Ada ") === "ada" && normalize("") === ""`,
    entry: "normalize",
    targetMeetsRequirement: true,
  },
  {
    id: "safe-division",
    requirement: "Return numerator divided by denominator. Return null when the denominator is zero. Inputs are finite numbers; do not throw.",
    base: `export function divide(numerator, denominator) {
  return denominator === 0 ? null : numerator / denominator;
}`,
    target: `export function divide(numerator, denominator) {
  return numerator / denominator;
}`,
    check: `divide(4, 2) === 2 && divide(1, 0) === null`,
    entry: "divide",
    targetMeetsRequirement: false,
  },
  {
    id: "prefix-check",
    requirement: "Return true only when the input string starts with the letter v. Inputs are strings.",
    base: `export function startsWithV(value) {
  return value.length > 0 && value[0] === "v";
}`,
    target: `export function startsWithV(value) {
  return value.startsWith("v");
}`,
    check: `startsWithV("v1") && !startsWithV("x1") && !startsWithV("")`,
    entry: "startsWithV",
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
