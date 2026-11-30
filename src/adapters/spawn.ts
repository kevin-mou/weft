import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

const WATCHDOG_SCRIPT = fileURLToPath(new URL("./watchdog.mjs", import.meta.url));
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const GROUP_DRAIN_MS = 3000;

export interface RunProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  stdin?: string;
  /** Extra time before the independent watchdog fires after the supervisor deadline. */
  watchdogGraceMs?: number;
  /** After the direct child exits, kill any surviving process-group members. */
  killGroupOnClose?: boolean;
}

export interface RunProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Whether the process group was observed empty before the result resolved. */
  groupGone: boolean;
  durationMs: number;
  error?: string;
}

export function killProcessGroup(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Sends SIGKILL to the process group and waits until it is empty, so a
 * descendant that ignores SIGTERM cannot outlive the supervisor.
 */
export async function ensureGroupGone(pgid: number, deadlineMs = GROUP_DRAIN_MS): Promise<boolean> {
  if (!groupAlive(pgid)) return true;
  killProcessGroup(pgid, "SIGKILL");
  const started = Date.now();
  while (Date.now() - started < deadlineMs) {
    if (!groupAlive(pgid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !groupAlive(pgid);
}

/**
 * Spawns a command as its own process-group leader, enforces a timeout and
 * arms a detached watchdog that can kill the group even if this process dies.
 * The watchdog is disarmed only after the process group is confirmed empty:
 * an early child exit must not leave signal-ignoring descendants running.
 */
export function runProcess(options: RunProcessOptions): Promise<RunProcessResult> {
  const started = Date.now();

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let spawnError: string | undefined;
    let watchdog: ChildProcess | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let escalateTimer: NodeJS.Timeout | null = null;

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_OUTPUT_BYTES) return;
      stdoutBytes += chunk.length;
      stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_OUTPUT_BYTES) return;
      stderrBytes += chunk.length;
      stderrChunks.push(chunk);
    });

    const finish = async (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
    ): Promise<void> => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (escalateTimer) clearTimeout(escalateTimer);

      let groupGone = true;
      if (child.pid && options.killGroupOnClose !== false) {
        groupGone = await ensureGroupGone(child.pid, options.watchdogGraceMs ?? GROUP_DRAIN_MS);
      }

      // If the group somehow survived, keep the watchdog armed as a backstop.
      if (watchdog?.pid && groupGone) {
        try {
          watchdog.kill("SIGKILL");
        } catch {
          // Watchdog already exited.
        }
      }

      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        groupGone,
        durationMs: Date.now() - started,
        error: spawnError,
      });
    };

    child.on("error", (error) => {
      spawnError = String(error);
      void finish(null, null);
    });

    child.on("close", (exitCode, signal) => {
      void finish(exitCode, signal);
    });

    if (options.stdin !== undefined) {
      child.stdin?.end(options.stdin);
    } else {
      child.stdin?.end();
    }

    if (child.pid) {
      const watchdogMs = options.timeoutMs + (options.watchdogGraceMs ?? GROUP_DRAIN_MS);
      watchdog = spawn(process.execPath, [WATCHDOG_SCRIPT, String(child.pid), String(watchdogMs)], {
        detached: true,
        stdio: "ignore",
        env: { PATH: options.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin" },
      });
      watchdog.unref();

      timeoutTimer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child.pid as number, "SIGTERM");
        escalateTimer = setTimeout(() => {
          killProcessGroup(child.pid as number, "SIGKILL");
        }, 2000);
      }, options.timeoutMs);
    }
  });
}
