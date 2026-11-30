export interface BenchmarkCase {
  id: string;
  requirement: string;
  base: string;
  target: string;
  check: string;
  entry: string;
  targetMeetsRequirement: boolean;
}

export const cases: BenchmarkCase[] = [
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
  {
    id: "safe-json-parse",
    requirement: "Parse a JSON string and return null for invalid input. Inputs are strings; do not throw.",
    base: `export function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}`,
    target: `export function parse(text) {
  return JSON.parse(text);
}`,
    check: `(() => { try { return parse('{"a":1}')?.a === 1 && parse("invalid") === null; } catch { return false; } })()`,
    entry: "parse",
    targetMeetsRequirement: false,
  },
  {
    id: "unique-order",
    requirement: "Return the unique values from an array in first-occurrence order. The input array must not be mutated.",
    base: `export function unique(values) {
  return [...new Set(values)];
}`,
    target: `export function unique(values) {
  return values.filter((value, index) => values.indexOf(value) === index);
}`,
    check: `(() => { const input = [1, 2, 1, 3, 2]; const output = unique(input); return JSON.stringify(output) === "[1,2,3]" && JSON.stringify(input) === "[1,2,1,3,2]"; })()`,
    entry: "unique",
    targetMeetsRequirement: true,
  },
];
