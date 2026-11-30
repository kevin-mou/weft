import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import type { Writable } from "node:stream";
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
  signal?: AbortSignal;
  cleanupDir?: string;
  onStart?: (pgid: number, processStartedAt?: string) => void;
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

export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Reads the group leader's start time so a reused PGID can be told apart. */
export function processStartTime(pid: number): string | undefined {
  try {
    const raw = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!raw) return undefined;
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
  } catch {
    return undefined;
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
  const graceMs = options.watchdogGraceMs ?? GROUP_DRAIN_MS;
  const watchdogMs = options.timeoutMs + graceMs;
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 ||
      !Number.isSafeInteger(graceMs) || graceMs < 0 || watchdogMs > 2_147_483_647) {
    return Promise.reject(new Error("Invalid review process timeout"));
  }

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

    // The review command must not start before the independent watchdog exists.
    // If the Worker dies before opening fd 3, EOF makes the launcher exit.
    const guarded = options.onStart !== undefined;
    const command = guarded ? "/bin/sh" : options.command;
    const args = guarded ? [
      "-c", 'IFS= read -r ready <&3 && [ "$ready" = go ] || exit 125; exec 3<&-; exec "$@"',
      "weft-launch", options.command, ...options.args,
    ] : options.args;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: guarded ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
    });
    const launchGate = child.stdio[3] as Writable | undefined;
    launchGate?.on("error", () => {});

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
      options.signal?.removeEventListener("abort", abort);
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

    const abort = () => {
      if (child.pid) killProcessGroup(child.pid);
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    child.stdin?.on("error", () => {});

    if (options.stdin !== undefined) {
      child.stdin?.end(options.stdin);
    } else {
      child.stdin?.end();
    }

    if (child.pid) {
      const deadline = guarded ? started + watchdogMs : watchdogMs;
      watchdog = spawn(process.execPath, [WATCHDOG_SCRIPT, String(child.pid), String(deadline), String(process.pid), ...(options.cleanupDir ? [options.cleanupDir] : [])], {
        detached: true,
        stdio: guarded ? ["ignore", "pipe", "ignore"] : "ignore",
        env: {
          PATH: options.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
          ...(guarded ? { WEFT_WATCHDOG_ACK: "1" } : {}),
        },
      });
      watchdog.on("error", (error) => {
        spawnError = String(error);
        abort();
      });
      watchdog.unref();
      if (guarded) {
        watchdog.once("exit", () => {
          if (settled || timedOut || options.signal?.aborted) return;
          spawnError = "Watchdog exited before review completed";
          abort();
        });
        let acknowledgement = "";
        watchdog.stdout?.setEncoding("utf8");
        watchdog.stdout?.on("data", (data: string) => {
          if (!launchGate || launchGate.writableEnded || settled || timedOut || options.signal?.aborted) return;
          if (Date.now() - started >= options.timeoutMs) {
            timedOut = true;
            abort();
            return;
          }
          acknowledgement += data;
          if (acknowledgement === "ready\n") {
            const processStartedAt = child.pid ? processStartTime(child.pid) : undefined;
            launchGate.end("go\n");
            try {
              options.onStart?.(child.pid!, processStartedAt);
            } catch (error) {
              spawnError = String(error);
              abort();
            }
          } else if (!"ready\n".startsWith(acknowledgement)) {
            spawnError = "Invalid watchdog acknowledgement";
            abort();
          }
        });
      }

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
