import { spawnSync } from "node:child_process";

/** Resolves a bare command name to an absolute path without inheriting PATH into the child. */
export function resolveCommand(bin: string): string {
  if (bin.includes("/")) return bin;
  const which = spawnSync("/usr/bin/which", [bin], {
    encoding: "utf8",
    env: process.env,
  });
  if (which.status === 0) {
    const resolved = which.stdout.trim().split("\n")[0];
    if (resolved) return resolved;
  }
  return bin;
}
