import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { call, clientHome } from "./client.js";
import { readContext } from "./context.js";
import { WeftError } from "./errors.js";
import type { Auth } from "./protocol.js";

const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_POLL_MS = 15_000;
// A claim without any local launch record can belong to another adapter that
// has not inserted its intent yet; only flag it after this grace period.
const ORPHAN_GRACE_MS = 30_000;
const MAX_DRAIN_PASSES = 100;

export type RunnerReport = {
  member: string;
  member_id: string;
  goal_id: string;
  processed: Array<{ attempt_id: string; step_id: string; status: string; reason?: string }>;
};

export type RunnerOptions = {
  contextFile: string;
  command: string;
  member?: string;
  goalId?: string;
  timeoutMs?: number;
  pollMs?: number;
  cwd?: string;
  once?: boolean;
  socket?: string;
  /** Root of the adapter state (defaults to WEFT_HOME or ~/.weft). */
  home?: string;
  signal?: AbortSignal;
  /** Defaults to writing human-readable lines to stderr. */
  log?: (line: string) => void;
};

export type ExecutionStatus =
  | "launched"
  | "starting"
  | "running"
  | "submitted"
  | "blocked"
  | "review"
  | "error";

export type ExecutionRecord = {
  attempt_id: string;
  goal_id: string;
  step_id: string;
  task_id: string;
  decision: number;
  status: ExecutionStatus;
  pid: number | null;
  exit_code: number | null;
  stdout_path: string | null;
  stderr_path: string | null;
  exit_path: string | null;
  prompt_path: string | null;
  reason: string | null;
  receipt: string | null;
  started_at: string | null;
  updated_at: string;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS executions (
  attempt_id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  decision INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  pid INTEGER,
  exit_code INTEGER,
  stdout_path TEXT,
  stderr_path TEXT,
  exit_path TEXT,
  prompt_path TEXT,
  reason TEXT,
  receipt TEXT,
  started_at TEXT,
  updated_at TEXT NOT NULL
);
`;

/**
 * Durable per-member launch record shared by every adapter process that
 * serves the same member. The primary key is the server attempt ID: claiming
 * an attempt twice, from a duplicate notification, a second adapter or a
 * restart, converges on this one row, and only the row writer may spawn.
 */
export class ExecutorState {
  readonly directory: string;
  private readonly db: DatabaseSync;

  constructor(root: string, memberId: string) {
    this.directory = path.join(root, "executors", memberId);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(this.directory, "executions.sqlite"));
    this.db.exec("PRAGMA busy_timeout=5000");
    this.db.exec("PRAGMA journal_mode=WAL");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  runDir(attemptId: string): string {
    const directory = path.join(this.directory, "runs", attemptId);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    return directory;
  }

  get(attemptId: string): ExecutionRecord | undefined {
    return this.db.prepare("SELECT * FROM executions WHERE attempt_id=?")
      .get(attemptId) as unknown as ExecutionRecord | undefined;
  }

  unfinished(): ExecutionRecord[] {
    return this.db.prepare(
      "SELECT * FROM executions WHERE status IN ('launched','starting','running','review') ORDER BY updated_at ASC",
    ).all() as unknown as ExecutionRecord[];
  }

  insertIntent(record: ExecutionRecord): boolean {
    const result = this.db.prepare(`INSERT OR IGNORE INTO executions
      (attempt_id, goal_id, step_id, task_id, decision, status, pid, exit_code,
       stdout_path, stderr_path, exit_path, prompt_path, reason, receipt, started_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.attempt_id, record.goal_id, record.step_id, record.task_id, record.decision, record.status,
      record.pid, record.exit_code, record.stdout_path, record.stderr_path, record.exit_path, record.prompt_path,
      record.reason, record.receipt, record.started_at, record.updated_at,
    );
    return Number(result.changes) === 1;
  }

  insertReview(goalId: string, taskId: string, stepId: string, attemptId: string, reason: string): boolean {
    const result = this.db.prepare(`INSERT OR IGNORE INTO executions
      (attempt_id, goal_id, step_id, task_id, decision, status, reason, updated_at)
      VALUES (?, ?, ?, ?, 0, 'review', ?, ?)`).run(attemptId, goalId, stepId, taskId, reason, nowISO());
    return Number(result.changes) === 1;
  }

  /** Atomic hand-over from "intent written" to "about to spawn". */
  beginLaunch(attemptId: string): boolean {
    const result = this.db.prepare(
      "UPDATE executions SET status='starting', updated_at=? WHERE attempt_id=? AND status='launched' AND pid IS NULL",
    ).run(nowISO(), attemptId);
    return Number(result.changes) === 1;
  }

  markRunning(attemptId: string, pid: number): void {
    const now = nowISO();
    this.db.prepare("UPDATE executions SET status='running', pid=?, started_at=?, updated_at=? WHERE attempt_id=?")
      .run(pid, now, now, attemptId);
  }

  settle(
    attemptId: string,
    status: ExecutionStatus,
    extra: { exitCode?: number | null; reason?: string | null; receipt?: string | null } = {},
  ): void {
    this.db.prepare(`UPDATE executions SET status=?, exit_code=COALESCE(?, exit_code),
      reason=COALESCE(?, reason), receipt=COALESCE(?, receipt), updated_at=? WHERE attempt_id=?`)
      .run(status, extra.exitCode ?? null, extra.reason ?? null, extra.receipt ?? null, nowISO(), attemptId);
  }
}

type Membership = { goal_id: string; title: string; member_id: string; member_name: string };
type StatusResult = { goal: Membership | null };

type ClaimView = {
  attempt_id: string;
  step_id: string;
  task_id: string;
  decision: boolean;
  instruction: string;
  input_ids: string[];
};

type InboxReady = {
  step_id: string; task_id: string; instruction: string; from_name: string;
  ready_at: string; input_ids: string[];
};

type InboxClaimed = {
  step_id: string; task_id: string; instruction: string; from_name: string;
  attempt_id: string; claimed_at: string; input_ids: string[];
};

type InboxSnapshot = { cursor: number; ready: InboxReady[]; claimed: InboxClaimed[]; results: unknown[] };

type ArtifactView = {
  artifact_id: string;
  kind: string;
  markdown: string | null;
  repo: string | null;
  commit_sha: string | null;
  author: { member_id: string; name: string };
};

type ShowResult = {
  steps: Array<{
    step_id: string;
    attempts: Array<{ attempt_id: string; status: string; artifact_id: string | null }>;
  }>;
};

type RunnerContext = {
  auth: Auth;
  goalId: string;
  memberName: string;
  memberId: string;
  command: string;
  timeoutMs: number;
  cwd?: string;
  socket?: string;
  signal?: AbortSignal;
  log: (line: string) => void;
  state: ExecutorState;
};

type Outcome = { code: number | null; signal: string | null; timedOut: boolean; spawnError?: string };

/**
 * Serve one member: recover interrupted launches, consume ready steps, run
 * the configured headless command per attempt and submit or report blocking.
 * With `once` it drains what is currently ready and returns; otherwise it
 * long-polls the inbox until the signal aborts.
 */
export async function runExecutor(options: RunnerOptions): Promise<RunnerReport> {
  const data = readContext(options.contextFile);
  if (!data) {
    throw new WeftError("NO_CONTEXT", `此聊天尚未初始化 Weft 上下文：${options.contextFile}`);
  }
  const auth: Auth = { context_id: data.context_id, credential: data.credential };
  const goalId = options.goalId ?? data.current_goal_id;
  if (!goalId) {
    throw new WeftError("NO_CURRENT_GOAL", "没有当前 Goal：先 goal create/join，或用 goal use 切换，或传 --goal");
  }
  const status = (await call("status", {
    auth, socket: options.socket, signal: options.signal, payload: { goal_id: goalId },
  })) as StatusResult;
  if (!status.goal) {
    throw new WeftError("NOT_A_MEMBER", `当前上下文不是 Goal ${goalId} 的成员`);
  }
  const memberName = status.goal.member_name;
  const memberId = status.goal.member_id;
  if (options.member && options.member !== memberName) {
    throw new WeftError("INVALID_REQUEST", `上下文的成员是 ${memberName}，与 --member ${options.member} 不一致`);
  }

  const log = options.log ?? ((line: string) => process.stderr.write(line + "\n"));
  const pollMs = Math.max(250, options.pollMs ?? DEFAULT_POLL_MS);
  const state = new ExecutorState(options.home ?? clientHome(), memberId);
  const ctx: RunnerContext = {
    auth, goalId, memberName, memberId,
    command: options.command,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    ...(options.cwd !== undefined && { cwd: options.cwd }),
    ...(options.socket !== undefined && { socket: options.socket }),
    ...(options.signal !== undefined && { signal: options.signal }),
    log, state,
  };
  const report: RunnerReport = { member: memberName, member_id: memberId, goal_id: goalId, processed: [] };
  const warned = new Set<string>();
  try {
    if (options.once) {
      for (let pass = 0; pass < MAX_DRAIN_PASSES; pass++) {
        const result = await tick(ctx, report, warned);
        if (result.ready === 0) break;
      }
      log(`weft run: 本轮处理 ${report.processed.length} 个执行`);
      return report;
    }
    log(`weft run: 成员 ${memberName}（${memberId}）监听 Goal ${goalId}`);
    while (!options.signal?.aborted) {
      let cursor: number;
      try {
        cursor = (await tick(ctx, report, warned)).cursor;
      } catch (error) {
        if (options.signal?.aborted) break;
        log(`weft run: 巡检失败：${(error as Error).message}`);
        await delay(pollMs, options.signal);
        continue;
      }
      try {
        await call("inbox", {
          auth,
          ...(options.socket !== undefined && { socket: options.socket }),
          ...(options.signal !== undefined && { signal: options.signal }),
          payload: { goal_id: goalId, after: cursor, wait: true, timeout_ms: pollMs },
        });
      } catch (error) {
        if (options.signal?.aborted) break;
        log(`weft run: 等待变化失败：${(error as Error).message}`);
        await delay(pollMs, options.signal);
      }
    }
    log("weft run: 已停止");
    return report;
  } finally {
    state.close();
  }
}

async function tick(
  ctx: RunnerContext,
  report: RunnerReport,
  warned: Set<string>,
): Promise<{ cursor: number; ready: number }> {
  await recover(ctx, report, warned);
  const snapshot = (await call("inbox", {
    auth: ctx.auth,
    ...(ctx.socket !== undefined && { socket: ctx.socket }),
    ...(ctx.signal !== undefined && { signal: ctx.signal }),
    payload: { goal_id: ctx.goalId },
  })) as InboxSnapshot;
  for (const item of snapshot.ready) {
    await processReady(ctx, item, report);
  }
  flagOrphans(ctx, snapshot, warned);
  return { cursor: snapshot.cursor, ready: snapshot.ready.length };
}

async function processReady(ctx: RunnerContext, item: InboxReady, report: RunnerReport): Promise<void> {
  let claim: ClaimView;
  try {
    claim = (await call("task.claim", {
      auth: ctx.auth,
      ...(ctx.socket !== undefined && { socket: ctx.socket }),
      ...(ctx.signal !== undefined && { signal: ctx.signal }),
      payload: { goal_id: ctx.goalId, step_id: item.step_id },
    })) as ClaimView;
  } catch (error) {
    if (error instanceof WeftError && ["NOT_READY", "NOT_A_MEMBER", "STALE_ATTEMPT", "INVALID_REQUEST"].includes(error.code)) {
      ctx.log(`weft run: 步骤 ${item.step_id} 已不可领取：${error.message}`);
      return;
    }
    throw error;
  }
  let prompt: string;
  try {
    prompt = await buildPrompt(ctx, claim);
  } catch (error) {
    if (error instanceof WeftError && error.code === "SERVICE_UNAVAILABLE") throw error;
    const reason = `执行器无法读取输入：${(error as Error).message}`;
    ctx.log(`weft run: attempt ${claim.attempt_id} ${reason}`);
    await blockAttempt(ctx, claim.attempt_id, reason);
    return;
  }
  const record = prepareRecord(ctx, claim, prompt);
  if (!ctx.state.insertIntent(record)) {
    ctx.log(`weft run: attempt ${claim.attempt_id} 已有执行记录，跳过`);
    return;
  }
  await launch(ctx, record, report);
}

function prepareRecord(ctx: RunnerContext, claim: ClaimView, prompt: string): ExecutionRecord {
  const directory = ctx.state.runDir(claim.attempt_id);
  const promptPath = path.join(directory, "prompt.md");
  writeFileSync(promptPath, prompt, { mode: 0o600 });
  return {
    attempt_id: claim.attempt_id,
    goal_id: ctx.goalId,
    step_id: claim.step_id,
    task_id: claim.task_id,
    decision: claim.decision ? 1 : 0,
    status: "launched",
    pid: null,
    exit_code: null,
    stdout_path: path.join(directory, "stdout.md"),
    stderr_path: path.join(directory, "stderr.log"),
    exit_path: path.join(directory, "exit"),
    prompt_path: promptPath,
    reason: null,
    receipt: null,
    started_at: null,
    updated_at: nowISO(),
  };
}

async function buildPrompt(ctx: RunnerContext, claim: ClaimView): Promise<string> {
  const parts: string[] = [];
  parts.push(`你是 Weft 的独立执行器成员「${ctx.memberName}」，正在执行一个任务步骤。`);
  parts.push(`## 任务指令\n\n${claim.instruction.trim()}`);
  if (claim.input_ids.length) {
    const section: string[] = ["## 输入产物（不可变版本）"];
    for (const artifactId of claim.input_ids) {
      const artifact = (await call("artifact.read", {
        auth: ctx.auth,
        ...(ctx.socket !== undefined && { socket: ctx.socket }),
        ...(ctx.signal !== undefined && { signal: ctx.signal }),
        payload: { artifact_id: artifactId },
      })) as ArtifactView;
      const content = artifact.kind === "markdown"
        ? artifact.markdown ?? ""
        : `${artifact.repo ?? ""}@${artifact.commit_sha ?? ""}`;
      section.push(`### ${artifactId}（作者 ${artifact.author.name}，类型 ${artifact.kind}）\n\n${content}`);
    }
    parts.push(section.join("\n\n"));
  }
  parts.push("## 输出要求\n\n直接输出该步骤的交付物 Markdown 正文，供任务发起者与协作者阅读；不要输出工具调用过程或与交付物无关的说明。");
  if (claim.decision) {
    parts.push("这是一个决定步骤：正文是你的审核意见；最后单独一行输出 `DECISION: approve` 或 `DECISION: changes_requested`，此行之后不要有其他内容。");
  }
  parts.push(`## 上下文\n\ngoal_id: ${ctx.goalId}\ntask_id: ${claim.task_id}\nstep_id: ${claim.step_id}\nattempt_id: ${claim.attempt_id}`);
  return parts.join("\n\n") + "\n";
}

async function launch(ctx: RunnerContext, record: ExecutionRecord, report: RunnerReport): Promise<void> {
  if (!ctx.state.beginLaunch(record.attempt_id)) return;
  const current = ctx.state.get(record.attempt_id);
  if (!current) return;
  ctx.log(`weft run: 启动 attempt ${current.attempt_id}（步骤 ${current.step_id}）`);
  const outcome = await spawnAndWait(ctx, current);
  await settle(ctx, current, outcome, report);
}

async function spawnAndWait(ctx: RunnerContext, record: ExecutionRecord): Promise<Outcome> {
  const { prompt_path: promptPath, stdout_path: stdoutPath, stderr_path: stderrPath, exit_path: exitPath } = record;
  if (!promptPath || !stdoutPath || !stderrPath || !exitPath) {
    return { code: null, signal: null, timedOut: false, spawnError: "执行记录缺少文件路径" };
  }
  let promptFd: number | undefined;
  let stdoutFd: number | undefined;
  let stderrFd: number | undefined;
  let child: ChildProcess | undefined;
  try {
    promptFd = openSync(promptPath, "r");
    stdoutFd = openSync(stdoutPath, "w", 0o600);
    stderrFd = openSync(stderrPath, "w", 0o600);
    child = spawn("/bin/sh", ["-c", wrapper(ctx.command, exitPath)], {
      stdio: [promptFd, stdoutFd, stderrFd],
      ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}),
      env: {
        ...process.env,
        WEFT_GOAL_ID: ctx.goalId,
        WEFT_TASK_ID: record.task_id,
        WEFT_STEP_ID: record.step_id,
        WEFT_ATTEMPT_ID: record.attempt_id,
        WEFT_MEMBER: ctx.memberName,
      },
      // A restart of the adapter must not take the child down with it; the
      // exit marker below lets the next adapter settle it without relaunching.
      detached: true,
    });
  } catch (error) {
    return { code: null, signal: null, timedOut: false, spawnError: (error as Error).message };
  } finally {
    for (const fd of [promptFd, stdoutFd, stderrFd]) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* descriptor already closed */ }
      }
    }
  }
  const pid = child?.pid;
  if (!child || pid === undefined) {
    return { code: null, signal: null, timedOut: false, spawnError: "spawn 未返回进程 PID" };
  }
  ctx.state.markRunning(record.attempt_id, pid);
  return await new Promise<Outcome>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout;
    const finish = (outcome: Outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    timer = setTimeout(() => {
      try { process.kill(-pid, "SIGKILL"); } catch { try { child!.kill("SIGKILL"); } catch { /* already gone */ } }
      finish({ code: null, signal: "SIGKILL", timedOut: true });
    }, ctx.timeoutMs);
    child.once("exit", (code, signal) => finish({ code, signal, timedOut: false }));
    child.once("error", (error) => finish({ code: null, signal: null, timedOut: false, spawnError: error.message }));
  });
}

function wrapper(command: string, exitPath: string): string {
  const target = shellQuote(exitPath);
  const temporary = shellQuote(exitPath + ".tmp");
  return `( ${command} ); status=$?; printf '%s' "$status" > ${temporary} && mv ${temporary} ${target}; exit $status`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function settle(
  ctx: RunnerContext,
  record: ExecutionRecord,
  outcome: Outcome,
  report: RunnerReport,
): Promise<void> {
  const exitFileCode = readExitCode(record.exit_path);
  const code = outcome.code ?? exitFileCode ?? null;
  let status: ExecutionStatus;
  let reason: string | null = null;
  let receipt: string | null = null;
  if (outcome.spawnError) {
    status = "blocked";
    reason = `执行器启动失败：${outcome.spawnError}`;
    await blockAttempt(ctx, record.attempt_id, reason);
  } else if (outcome.timedOut) {
    status = "blocked";
    reason = `执行器超时（${ctx.timeoutMs}ms）`;
    await blockAttempt(ctx, record.attempt_id, reason);
  } else if (code !== 0) {
    const stderr = tail(readText(record.stderr_path), 300);
    status = "blocked";
    reason = `执行器退出码 ${code ?? outcome.signal ?? "未知"}${stderr ? `：${stderr}` : ""}`;
    await blockAttempt(ctx, record.attempt_id, reason);
  } else {
    const parsed = parseResult(record, readText(record.stdout_path));
    if (parsed.error) {
      status = "blocked";
      reason = parsed.error;
      await blockAttempt(ctx, record.attempt_id, reason);
    } else {
      try {
        const result = await call("task.submit", {
          auth: ctx.auth,
          ...(ctx.socket !== undefined && { socket: ctx.socket }),
          ...(ctx.signal !== undefined && { signal: ctx.signal }),
          payload: {
            goal_id: ctx.goalId,
            attempt_id: record.attempt_id,
            markdown: parsed.body,
            ...(parsed.decision ? { decision: parsed.decision } : {}),
          },
        });
        status = "submitted";
        receipt = JSON.stringify(result);
        ctx.log(`weft run: 已提交 attempt ${record.attempt_id}`);
      } catch (error) {
        if (error instanceof WeftError && error.code === "INVALID_REQUEST") {
          // The server rejected the produced result itself (for example an
          // oversized deliverable). That is deterministic but recoverable:
          // report a block so the step can be resumed, and keep the captured
          // stdout on disk for the operator.
          status = "blocked";
          reason = `提交被拒：${error.message}（输出保留在 ${record.stdout_path}）`;
          await blockAttempt(ctx, record.attempt_id, reason);
        } else if (error instanceof WeftError
          && ["STALE_ATTEMPT", "SUBMISSION_CONFLICT", "NOT_READY", "NOT_A_MEMBER"].includes(error.code)) {
          status = "error";
          reason = error.message;
          ctx.log(`weft run: attempt ${record.attempt_id} 提交被拒：${error.message}`);
        } else {
          throw error;
        }
      }
    }
  }
  ctx.state.settle(record.attempt_id, status, { exitCode: code, reason, receipt });
  ctx.log(`weft run: attempt ${record.attempt_id} → ${status}${reason ? `（${reason}）` : ""}`);
  report.processed.push({ attempt_id: record.attempt_id, step_id: record.step_id, status, ...(reason ? { reason } : {}) });
}

function parseResult(
  record: ExecutionRecord,
  raw: string,
): { body: string; decision?: "approve" | "changes_requested"; error?: string } {
  const text = raw.replace(/\r\n/g, "\n").trimEnd();
  if (!text.trim()) return { body: "", error: "执行器未产生结果（stdout 为空）" };
  if (!record.decision) return { body: text };
  const match = /(?:^|\n)DECISION:[ \t]*(approve|changes_requested)[ \t]*$/i.exec(text);
  if (!match) return { body: "", error: "决定步骤输出缺少最后一行 DECISION: approve|changes_requested" };
  const body = text.slice(0, match.index).trimEnd();
  if (!body.trim()) return { body: "", error: "决定步骤输出缺少审核意见正文" };
  return { body, decision: match[1].toLowerCase() as "approve" | "changes_requested" };
}

async function blockAttempt(ctx: RunnerContext, attemptId: string, reason: string): Promise<void> {
  try {
    await call("task.block", {
      auth: ctx.auth,
      ...(ctx.socket !== undefined && { socket: ctx.socket }),
      ...(ctx.signal !== undefined && { signal: ctx.signal }),
      payload: { goal_id: ctx.goalId, attempt_id: attemptId, reason },
    });
  } catch (error) {
    if (error instanceof WeftError
      && ["STALE_ATTEMPT", "NOT_A_MEMBER", "NOT_READY", "INVALID_REQUEST"].includes(error.code)) {
      ctx.log(`weft run: attempt ${attemptId} 无法报告阻塞（${error.message}）`);
      return;
    }
    throw error;
  }
}

async function recover(ctx: RunnerContext, report: RunnerReport, warned: Set<string>): Promise<void> {
  for (const record of ctx.state.unfinished()) {
    const remote = await remoteAttempt(ctx, record.task_id, record.attempt_id);
    if (remote === undefined) {
      ctx.state.settle(record.attempt_id, "review", { reason: "服务端查不到该任务或 attempt" });
      warnOnce(ctx, warned, `missing:${record.attempt_id}`,
        `weft run: attempt ${record.attempt_id} 在服务端查不到，已标记待人工核对`);
      continue;
    }
    // The server receipt decides: never advance or relaunch a settled attempt.
    if (remote.status !== "running") {
      ctx.state.settle(record.attempt_id, remote.status === "submitted" ? "submitted" : "blocked", {
        reason: `服务端状态 ${remote.status}`,
        receipt: remote.artifact_id,
      });
      continue;
    }
    if (record.status === "launched" && record.pid === null) {
      // Certain that no child was ever spawned: completing the launch is safe.
      ctx.log(`weft run: 接管尚未启动的执行 attempt ${record.attempt_id}`);
      await launch(ctx, record, report);
      continue;
    }
    if (record.status === "starting") {
      ctx.state.settle(record.attempt_id, "review", {
        reason: "适配器在启动子进程的窗口内退出，无法确认是否已启动",
      });
      warnOnce(ctx, warned, `starting:${record.attempt_id}`,
        `weft run: attempt ${record.attempt_id} 无法确认是否已启动，已标记待人工核对；请核对工作区后用 weft task submit ${record.attempt_id} --file <文件> 提交，或 weft task block/cancel 处理`);
      continue;
    }
    if (record.status === "running") {
      const exitCode = readExitCode(record.exit_path);
      if (exitCode !== undefined) {
        await settle(ctx, record, { code: exitCode, signal: null, timedOut: false }, report);
        continue;
      }
      if (record.pid !== null && processAlive(record.pid)) continue;
      ctx.state.settle(record.attempt_id, "review", { reason: "子进程已退出但没有退出码，无法确认执行结果" });
      warnOnce(ctx, warned, `running:${record.attempt_id}`,
        `weft run: attempt ${record.attempt_id} 无法确认执行结果（没有退出码），已标记待人工核对；输出位于 ${record.stdout_path ?? "-"}，核对后用 weft task submit ${record.attempt_id} --file <文件> 提交，或 weft task cancel 处理`);
      continue;
    }
    if (record.status === "review") {
      warnOnce(ctx, warned, `review:${record.attempt_id}`,
        `weft run: attempt ${record.attempt_id} 待人工核对（${record.reason ?? "无法确认执行状态"}），不会自动重试`);
    }
  }
}

async function remoteAttempt(
  ctx: RunnerContext,
  taskId: string,
  attemptId: string,
): Promise<{ status: string; artifact_id: string | null } | undefined> {
  try {
    const show = (await call("task.show", {
      auth: ctx.auth,
      ...(ctx.socket !== undefined && { socket: ctx.socket }),
      ...(ctx.signal !== undefined && { signal: ctx.signal }),
      payload: { goal_id: ctx.goalId, task_id: taskId },
    })) as ShowResult;
    for (const step of show.steps) {
      for (const attempt of step.attempts) {
        if (attempt.attempt_id === attemptId) {
          return { status: attempt.status, artifact_id: attempt.artifact_id };
        }
      }
    }
    return undefined;
  } catch (error) {
    if (error instanceof WeftError && ["UNKNOWN_TASK", "NOT_A_MEMBER", "INVALID_REQUEST"].includes(error.code)) {
      return undefined;
    }
    throw error;
  }
}

function flagOrphans(ctx: RunnerContext, snapshot: InboxSnapshot, warned: Set<string>): void {
  for (const item of snapshot.claimed) {
    if (ctx.state.get(item.attempt_id)) continue;
    const claimedAt = Date.parse(item.claimed_at);
    if (!Number.isFinite(claimedAt) || Date.now() - claimedAt < ORPHAN_GRACE_MS) continue;
    if (!ctx.state.insertReview(ctx.goalId, item.task_id, item.step_id, item.attempt_id, "领取后没有本机启动记录")) continue;
    warnOnce(ctx, warned, `orphan:${item.attempt_id}`,
      `weft run: attempt ${item.attempt_id} 没有本机启动记录，无法确认执行状态，已标记待人工核对`);
  }
}

function warnOnce(ctx: RunnerContext, warned: Set<string>, key: string, line: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  ctx.log(line);
}

function readExitCode(file: string | null): number | undefined {
  if (!file) return undefined;
  try {
    const value = Number.parseInt(readFileSync(file, "utf8").trim(), 10);
    return Number.isSafeInteger(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function readText(file: string | null): string {
  if (!file) return "";
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function tail(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : "…" + trimmed.slice(-max);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    let timer: NodeJS.Timeout;
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function nowISO(): string {
  return new Date().toISOString();
}
