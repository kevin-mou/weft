const BASE_ALLOWED = [
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
] as const;

/**
 * The review child never inherits the caller's PATH: a Weft CLI installed in a
 * user bin directory must not become reachable from inside a review session.
 */
export const SANITIZED_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** Returns a copy of the process environment restricted to an explicit allowlist. */
export function whitelistEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of BASE_ALLOWED) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.PATH = SANITIZED_PATH;
  if (env.HOME === undefined) env.HOME = "";
  return { ...env, ...extra };
}

export const ENV_WHITELIST = ["PATH", ...BASE_ALLOWED];
