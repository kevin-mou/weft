import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export interface SeatbeltProfileOptions {
  denyRead?: string[];
  denyWrite?: string[];
}

/** Seatbelt matches the resolved path; /var and /tmp are symlinks on macOS. */
function canonicalPath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function renderSeatbeltProfile(options: SeatbeltProfileOptions): string {
  const rules = ["(version 1)", "(allow default)"];
  for (const target of options.denyRead ?? []) {
    rules.push(`(deny file-read* (subpath ${quote(canonicalPath(target))}))`);
  }
  for (const target of options.denyWrite ?? []) {
    rules.push(`(deny file-write* (subpath ${quote(canonicalPath(target))}))`);
  }
  return `${rules.join("\n")}\n`;
}

export function writeSeatbeltProfile(file: string, options: SeatbeltProfileOptions): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, renderSeatbeltProfile(options));
  return file;
}

export function wrapWithSeatbelt(
  profilePath: string,
  command: string,
  args: string[],
): { command: string; args: string[] } {
  return { command: SANDBOX_EXEC, args: ["-f", profilePath, command, ...args] };
}
