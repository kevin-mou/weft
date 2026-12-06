import { readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { call } from "./client.js";
import { ensureContext, readContext, requireContextPath, resolveContextPath, writeContext, type ContextFile } from "./context.js";
import { WeftError } from "./errors.js";
import { runExecutor } from "./executor.js";
import { migrateLegacy, type MigrationReport } from "./migrate.js";
import { runMcp } from "./mcp.js";
import { runUi } from "./ui.js";
import type { Auth } from "./protocol.js";
import { startServer } from "./server.js";

const V1_COMMANDS = new Set(["serve", "run", "mcp", "ui", "migrate", "status", "goal", "task", "inbox", "artifact", "help"]);
const GLOBAL_VALUE_FLAGS = ["context", "goal"];
const GLOBAL_BOOL_FLAGS = ["json"];

const USAGE = `用法：
  weft serve
  weft run --command "<无头命令>" [--member <名称>] [--goal GOAL_ID] [--timeout MS] [--cwd DIR] [--poll MS] [--once] [--json]
  weft mcp [--context PATH] [--channel]
  weft ui [--port N] [--host HOST] [--context PATH]
  weft migrate legacy --db <旧库路径> [--source-id <标识>] [--dry-run] [--json]
  weft status [--goal GOAL_ID] [--json]
  weft goal list [--json]
  weft goal create "<title>" --as <name> --key <key> [--session <id>] [--json]
  weft goal join <goal_id> --as <name> [--session <id>] [--recover] [--json]
  weft goal use <goal_id> [--json]
  weft task send --to <name> --text <指令> --key <key> [--input ARTIFACT_ID] [--json]
  weft task create --file <计划.json> --key <key> [--json]
  weft task retry <task_id> --round N [--json]
  weft inbox [--after CURSOR] [--wait] [--timeout MS] [--limit N] [--json]
  weft task claim <step_id> [--json]
  weft task submit <attempt_id> (--file <路径|-> | --text <内容>) [--decision approve|changes_requested] [--json]
  weft task submit <attempt_id> --git-repo <仓库> --git-sha <40位SHA> [--decision approve|changes_requested] [--json]
  weft task show <task_id> [--json]
  weft task wait <task_id> [--timeout MS] [--json]
  weft task block <attempt_id> --reason <原因> [--json]
  weft task resume <step_id> [--json]
  weft task bind <step_id> --to <名称> [--json]
  weft task cancel <task_id> [--json]
  weft artifact put (--file <路径|-> | --text <内容>) [--json]
  weft artifact put --git-repo <仓库> --git-sha <40位SHA> [--json]
  weft artifact read <artifact_id> [--json]

全局选项：--context PATH（或环境变量 WEFT_CONTEXT）、--goal GOAL_ID、--json`;

export function isV1Command(name: string | undefined): boolean {
  return !!name && V1_COMMANDS.has(name);
}

type Parsed = {
  positional: string[];
  values: Map<string, string>;
  flags: Set<string>;
};

function parse(args: string[], options: { values?: string[]; flags?: string[] } = {}): Parsed {
  const valueFlags = new Set([...GLOBAL_VALUE_FLAGS, ...(options.values ?? [])]);
  const boolFlags = new Set([...GLOBAL_BOOL_FLAGS, ...(options.flags ?? [])]);
  const parsed: Parsed = { positional: [], values: new Map(), flags: new Set() };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith("--")) {
      parsed.positional.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const name = (equals >= 0 ? arg.slice(0, equals) : arg).slice(2);
    if (boolFlags.has(name)) {
      if (equals >= 0) throw new WeftError("INVALID_REQUEST", `开关 --${name} 不接受取值`);
      parsed.flags.add(name);
      continue;
    }
    if (valueFlags.has(name)) {
      let value: string | undefined;
      if (equals >= 0) {
        value = arg.slice(equals + 1);
      } else {
        value = args[++index];
        if (value === undefined) throw new WeftError("INVALID_REQUEST", `选项 --${name} 缺少取值`);
      }
      parsed.values.set(name, value);
      continue;
    }
    throw new WeftError("INVALID_REQUEST", `未知选项 --${name}\n\n${USAGE}`);
  }
  return parsed;
}

function requirePositional(parsed: Parsed, count: number, usage: string): string[] {
  if (parsed.positional.length !== count) throw new WeftError("INVALID_REQUEST", `用法：${usage}`);
  return parsed.positional;
}

function requireNoPositional(parsed: Parsed, usage: string) {
  if (parsed.positional.length) throw new WeftError("INVALID_REQUEST", `用法：${usage}`);
}

function required(parsed: Parsed, name: string, usage: string): string {
  const value = parsed.values.get(name);
  if (value === undefined || !value.trim()) throw new WeftError("INVALID_REQUEST", `缺少 --${name}\n用法：${usage}`);
  return value;
}

function integerValue(parsed: Parsed, name: string): number | undefined {
  const raw = parsed.values.get(name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new WeftError("INVALID_REQUEST", `--${name} 必须是 ≥0 的整数`);
  }
  return value;
}

function contentFrom(parsed: Parsed, usage: string): { markdown?: string; repo?: string; commit_sha?: string } {
  const file = parsed.values.get("file");
  const text = parsed.values.get("text");
  const repo = parsed.values.get("git-repo");
  const commit = parsed.values.get("git-sha");
  if (file !== undefined && text !== undefined) {
    throw new WeftError("INVALID_REQUEST", `--file 与 --text 只能二选一\n用法：${usage}`);
  }
  let markdown: string | undefined;
  if (file !== undefined) markdown = readInputFile(file);
  else if (text !== undefined) markdown = text;
  if (markdown !== undefined && (repo !== undefined || commit !== undefined)) {
    throw new WeftError("INVALID_REQUEST", `Markdown 与 Git 引用只能二选一\n用法：${usage}`);
  }
  if (markdown === undefined && (repo === undefined || commit === undefined)) {
    throw new WeftError("INVALID_REQUEST", `需要 --file/--text 提供 Markdown，或 --git-repo 与 --git-sha 提供仓库引用\n用法：${usage}`);
  }
  return {
    ...(markdown !== undefined && { markdown }),
    ...(repo !== undefined && { repo }),
    ...(commit !== undefined && { commit_sha: commit }),
  };
}

function readInputFile(file: string): string {
  if (file === "-") return readFileSync(0, "utf8");
  return readFileSync(path.resolve(file), "utf8");
}

function authOf(data: ContextFile): Auth {
  return { context_id: data.context_id, credential: data.credential };
}

async function authFrom(contextFile: string): Promise<{ auth: Auth; data: ContextFile }> {
  const data = readContext(contextFile);
  if (!data) {
    throw new WeftError(
      "NO_CONTEXT",
      "此聊天尚未初始化 Weft 上下文：先执行 weft goal create <title> --as <name> --key <key>，或 weft goal join <goal_id> --as <name>（检查 WEFT_CONTEXT 是否指向该聊天的上下文文件）",
    );
  }
  return { auth: authOf(data), data };
}

function goalOf(parsed: Parsed, data: ContextFile): string {
  const goalId = parsed.values.get("goal") ?? data.current_goal_id;
  if (!goalId) {
    throw new WeftError("NO_CURRENT_GOAL", "没有当前 Goal：先 goal create/join，或用 goal use <goal_id> 切换，或传 --goal");
  }
  return goalId;
}

function emitJson(value: unknown) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

function firstLine(text: string): string {
  const line = text.split("\n", 1)[0]?.trim() ?? "";
  return line.length > 80 ? line.slice(0, 77) + "…" : line;
}

export async function runV1(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "serve":
        return await serveCommand(rest);
      case "run":
        return await runCommand(rest);
      case "mcp":
        return await mcpCommand(rest);
      case "ui":
        return await uiCommand(rest);
      case "migrate":
        return await migrateCommand(rest);
      case "help":
        return helpCommand(rest);
      case "status":
        return await statusCommand(rest);
      case "goal":
        return await goalCommand(rest);
      case "task":
        return await taskCommand(rest);
      case "inbox":
        return await inboxCommand(rest);
      case "artifact":
        return await artifactCommand(rest);
      default:
        throw new WeftError("INVALID_REQUEST", `未知命令 ${String(command)}\n\n${USAGE}`);
    }
  } catch (error) {
    return reportError(error, json);
  }
}

function reportError(error: unknown, json: boolean): number {
  const weftError = error instanceof WeftError
    ? error
    : new WeftError("INTERNAL", error instanceof Error ? error.message : String(error));
  if (json) {
    process.stdout.write(JSON.stringify({ error: { code: weftError.code, message: weftError.message } }) + "\n");
  } else {
    process.stderr.write(`weft: ${weftError.message}\n`);
  }
  return weftError.exitCode;
}

function helpCommand(args: string[]): number {
  const [topic] = args;
  if (!topic) {
    process.stdout.write(USAGE + "\n");
    return 0;
  }
  const lines = USAGE.split("\n").filter((line) => line.includes(`weft ${topic}`));
  process.stdout.write((lines.length ? lines.join("\n") : USAGE) + "\n");
  return 0;
}

async function serveCommand(args: string[]): Promise<number> {
  if (args.length) throw new WeftError("INVALID_REQUEST", "用法：weft serve");
  const handle = await startServer();
  if (handle.alreadyRunning) {
    process.stdout.write("服务已运行\n");
    return 0;
  }
  process.stderr.write(`weft serve: listening on ${handle.socketPath}（Ctrl-C 停止）\n`);
  const stop = () => {
    void handle.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await new Promise<void>(() => {});
  return 0;
}

async function mcpCommand(args: string[]): Promise<number> {
  const parsed = parse(args, { flags: ["channel"] });
  requireNoPositional(parsed, "weft mcp [--context PATH] [--channel]");
  const context = parsed.values.get("context");
  const channel = parsed.flags.has("channel");
  await runMcp({ ...(context !== undefined && { contextPath: context }), channel });
  return 0;
}

async function uiCommand(args: string[]): Promise<number> {
  const usage = "weft ui [--port N] [--host HOST] [--context PATH]";
  const parsed = parse(args, { values: ["port", "host"] });
  requireNoPositional(parsed, usage);
  const context = parsed.values.get("context");
  const port = integerValue(parsed, "port");
  const host = parsed.values.get("host");
  await runUi({
    ...(context !== undefined && { contextPath: context }),
    ...(port !== undefined && { port }),
    ...(host !== undefined && { host }),
  });
  return 0;
}

async function runCommand(args: string[]): Promise<number> {
  const usage = 'weft run --command "<无头命令>" [--member <名称>] [--goal GOAL_ID] [--timeout MS] [--cwd DIR] [--poll MS] [--once] [--json]';
  const parsed = parse(args, { values: ["command", "member", "timeout", "cwd", "poll"], flags: ["once"] });
  requireNoPositional(parsed, usage);
  const command = required(parsed, "command", usage);
  const contextFile = requireContextPath(parsed.values.get("context"));
  const member = parsed.values.get("member");
  const goalId = parsed.values.get("goal");
  const timeoutMs = integerValue(parsed, "timeout");
  const pollMs = integerValue(parsed, "poll");
  const cwd = parsed.values.get("cwd");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const report = await runExecutor({
      contextFile,
      command,
      ...(member !== undefined && { member }),
      ...(goalId !== undefined && { goalId }),
      ...(timeoutMs !== undefined && { timeoutMs }),
      ...(pollMs !== undefined && { pollMs }),
      ...(cwd !== undefined && { cwd: path.resolve(cwd) }),
      once: parsed.flags.has("once"),
      signal: controller.signal,
    });
    if (parsed.flags.has("json")) emitJson(report);
    return 0;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

type Membership = { goal_id: string; title: string; member_id: string; member_name: string };
type StatusResult = {
  memberships: Membership[];
  goal: Membership | null;
  counts: { ready: number; running: number; blocked: number; results: number } | null;
};

async function migrateCommand(args: string[]): Promise<number> {
  const usage = "weft migrate legacy --db <旧库路径> [--source-id <标识>] [--dry-run] [--json]";
  const [sub, ...rest] = args;
  if (sub !== "legacy") throw new WeftError("INVALID_REQUEST", `用法：${usage}`);
  const parsed = parse(rest, { values: ["db", "source-id"], flags: ["dry-run"] });
  requireNoPositional(parsed, usage);
  const sourcePath = required(parsed, "db", usage);
  const sourceId = parsed.values.get("source-id");
  const report = await migrateLegacy({
    sourcePath,
    ...(sourceId !== undefined && { sourceId }),
    dryRun: parsed.flags.has("dry-run"),
  });
  if (parsed.flags.has("json")) {
    emitJson(report);
  } else {
    printMigrationReport(report);
  }
  // A dry run reports conflicts instead of throwing; surface them as exit 3.
  return report.conflicts.length ? 3 : 0;
}

function printMigrationReport(report: MigrationReport) {
  const mode = report.source.dry_run ? "预演" : "导入";
  process.stdout.write(`${mode}旧库 ${report.source.path}（来源 ${report.source.source_id}）\n`);
  for (const goal of report.goals) {
    const shortcut = goal.shortcut === "imported" ? "快捷流程已导入" : "快捷流程占位未导入";
    process.stdout.write(
      `Goal ${goal.goal_id}「${goal.title}」：成员 ${goal.members} · 具名任务 ${goal.named_tasks} · ${shortcut}` +
      ` · 未读结果 ${goal.unread_results} · 新增 ${goal.imported} / 跳过 ${goal.skipped}\n`,
    );
    for (const warning of goal.warnings) process.stdout.write(`  注意：${warning}\n`);
  }
  const totals = report.totals;
  process.stdout.write(
    `合计：Goal ${totals.goals} · 成员 ${totals.members} · 任务 ${totals.tasks} · 步骤 ${totals.steps} · 产物 ${totals.artifacts}` +
    ` · 未读通知 ${totals.unread_results} · 新增实体 ${totals.imported_entities} · 跳过 ${totals.skipped_entities}\n`,
  );
  if (report.conflicts.length) {
    process.stdout.write(`冲突 ${report.conflicts.length}：\n`);
    for (const conflict of report.conflicts.slice(0, 20)) {
      process.stdout.write(`  ${conflict.entity_type} ${conflict.old_id}：${conflict.message}\n`);
    }
  } else if (report.source.dry_run) {
    process.stdout.write("预演未写入；确认后停止 weft serve，去掉 --dry-run 执行导入。\n");
  } else {
    process.stdout.write("导入完成。各成员用 weft goal join <goal_id> --as <名称> --recover 恢复绑定。\n");
  }
}

async function statusCommand(args: string[]): Promise<number> {
  const parsed = parse(args);
  requireNoPositional(parsed, "weft status [--goal GOAL_ID] [--json]");
  const file = requireContextPath(parsed.values.get("context"));
  const { auth, data } = await authFrom(file);
  const goalId = parsed.values.get("goal") ?? data.current_goal_id;
  const result = (await call("status", { auth, payload: goalId ? { goal_id: goalId } : {} })) as StatusResult;
  if (parsed.flags.has("json")) {
    emitJson(result);
    return 0;
  }
  if (!result.memberships.length) {
    process.stdout.write("尚未加入任何 Goal。用 weft goal list 查看可加入的 Goal，然后 weft goal join <goal_id> --as <name>。\n");
    return 0;
  }
  if (!result.goal || !result.counts) {
    for (const membership of result.memberships) {
      process.stdout.write(`${membership.goal_id}  ${membership.title}（成员 ${membership.member_name}）\n`);
    }
    process.stdout.write("用 weft goal use <goal_id> 选择当前 Goal。\n");
    return 0;
  }
  const { goal, counts } = result;
  process.stdout.write(
    `成员 ${goal.member_name} · Goal ${goal.title}（${goal.goal_id}）\n` +
    `可领取 ${counts.ready} · 进行中 ${counts.running} · 阻塞 ${counts.blocked} · 待处理结果 ${counts.results}\n`,
  );
  return 0;
}

async function goalCommand(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "list":
      return await goalList(rest);
    case "create":
      return await goalCreate(rest);
    case "join":
      return await goalJoin(rest);
    case "use":
      return await goalUse(rest);
    case "help":
    case undefined:
      return helpCommand(["goal"]);
    default:
      throw new WeftError("INVALID_REQUEST", `用法：weft goal <list|create|join|use> ...\n\n${USAGE}`);
  }
}

async function goalList(args: string[]): Promise<number> {
  const parsed = parse(args);
  requireNoPositional(parsed, "weft goal list [--json]");
  const contextFile = resolveContextPath(parsed.values.get("context"));
  let auth: Auth | undefined;
  if (contextFile) {
    const data = readContext(contextFile);
    if (data) auth = authOf(data);
  }
  const result = (await call("goal.list", auth ? { auth } : {})) as {
    goals: Array<{ goal_id: string; title: string; joined: boolean; member_name: string | null }>;
  };
  if (parsed.flags.has("json")) {
    emitJson(result);
    return 0;
  }
  if (!result.goals.length) {
    process.stdout.write("本机还没有 Goal。用 weft goal create \"<title>\" --as <name> --key <key> 创建。\n");
    return 0;
  }
  for (const goal of result.goals) {
    const suffix = goal.joined ? `（已加入，成员 ${goal.member_name}）` : "";
    process.stdout.write(`${goal.goal_id}  ${goal.title}${suffix}\n`);
  }
  return 0;
}

function sessionIdOf(parsed: Parsed): string | undefined {
  const explicit = parsed.values.get("session");
  const text = (explicit !== undefined ? explicit : process.env.WEFT_SESSION_ID)?.trim();
  return text ? text : undefined;
}

async function goalCreate(args: string[]): Promise<number> {
  const usage = 'weft goal create "<title>" --as <name> --key <key> [--session <id>] [--json]';
  const parsed = parse(args, { values: ["as", "key", "session"] });
  const [title] = requirePositional(parsed, 1, usage);
  const name = required(parsed, "as", usage);
  const key = required(parsed, "key", usage);
  const sessionId = sessionIdOf(parsed);
  const file = requireContextPath(parsed.values.get("context"));
  const { data } = await ensureContext(file);
  const result = (await call("goal.create", {
    auth: authOf(data),
    payload: { title, name, key, ...(sessionId !== undefined && { session_id: sessionId }) },
  })) as { goal_id: string; member_id: string; member_name: string; title: string; session_id: string | null };
  writeContext(file, { ...data, current_goal_id: result.goal_id });
  if (parsed.flags.has("json")) {
    emitJson(result);
  } else {
    const session = result.session_id ? `，会话 ${result.session_id}` : "";
    process.stdout.write(`已创建 Goal ${result.goal_id}「${result.title}」，成员 ${result.member_name}${session}。\n`);
  }
  return 0;
}

async function goalJoin(args: string[]): Promise<number> {
  const usage = "weft goal join <goal_id> --as <name> [--session <id>] [--recover] [--json]";
  const parsed = parse(args, { values: ["as", "session"], flags: ["recover"] });
  const [goalId] = requirePositional(parsed, 1, usage);
  const name = required(parsed, "as", usage);
  const sessionId = sessionIdOf(parsed);
  const file = requireContextPath(parsed.values.get("context"));
  const { data } = await ensureContext(file);
  const result = (await call("goal.join", {
    auth: authOf(data),
    payload: {
      goal_id: goalId, name, recover: parsed.flags.has("recover"),
      ...(sessionId !== undefined && { session_id: sessionId }),
    },
  })) as { goal_id: string; member_id: string; member_name: string; session_id: string | null };
  writeContext(file, { ...data, current_goal_id: result.goal_id });
  if (parsed.flags.has("json")) {
    emitJson(result);
  } else {
    const session = result.session_id ? `，会话 ${result.session_id}` : "";
    process.stdout.write(`已加入 Goal ${result.goal_id}，成员 ${result.member_name}${session}。\n`);
  }
  return 0;
}

async function goalUse(args: string[]): Promise<number> {
  const usage = "weft goal use <goal_id> [--json]";
  const parsed = parse(args);
  const [goalId] = requirePositional(parsed, 1, usage);
  const file = requireContextPath(parsed.values.get("context"));
  const { auth, data } = await authFrom(file);
  const result = (await call("goal.use", { auth, payload: { goal_id: goalId } })) as {
    goal_id: string; title: string; member_id: string; member_name: string;
  };
  writeContext(file, { ...data, current_goal_id: result.goal_id });
  if (parsed.flags.has("json")) {
    emitJson(result);
  } else {
    process.stdout.write(`当前 Goal：${result.title}（${result.goal_id}），成员 ${result.member_name}。\n`);
  }
  return 0;
}

type InboxReady = {
  step_id: string; task_id: string; instruction: string; from_name: string;
  created_at: string; ready_at: string; input_ids: string[];
};
type InboxClaimed = {
  step_id: string; task_id: string; instruction: string; from_name: string;
  attempt_id: string; claimed_at: string; input_ids: string[];
};
type InboxResult = {
  step_id: string; task_id: string; instruction: string; from_name: string;
  submitted_at: string; artifact_id: string;
};
type InboxSnapshot = { cursor: number; ready: InboxReady[]; claimed: InboxClaimed[]; results: InboxResult[] };
type InboxChanges = {
  changes: Array<{
    seq: number; kind: string; task_id: string | null; step_id: string | null;
    artifact_id: string | null; message: string | null; created_at: string;
  }>;
  next_cursor: number;
};

async function inboxCommand(args: string[]): Promise<number> {
  const usage = "weft inbox [--after CURSOR] [--wait] [--timeout MS] [--limit N] [--json]";
  const parsed = parse(args, { values: ["after", "timeout", "limit"], flags: ["wait"] });
  requireNoPositional(parsed, usage);
  const file = requireContextPath(parsed.values.get("context"));
  const { auth, data } = await authFrom(file);
  const after = integerValue(parsed, "after");
  const timeout = integerValue(parsed, "timeout");
  const limit = integerValue(parsed, "limit");
  const wait = parsed.flags.has("wait");
  if (wait && after === undefined) throw new WeftError("INVALID_REQUEST", `${usage}\n--wait 需要配合 --after <cursor>`);
  const result = await call("inbox", {
    auth,
    payload: {
      goal_id: goalOf(parsed, data),
      ...(after !== undefined && { after }),
      ...(wait && { wait: true }),
      ...(timeout !== undefined && { timeout_ms: timeout }),
      ...(limit !== undefined && { limit }),
    },
  });
  if (parsed.flags.has("json")) {
    emitJson(result);
    return 0;
  }
  if (after === undefined) {
    const snapshot = result as InboxSnapshot;
    process.stdout.write(`游标 ${snapshot.cursor}\n`);
    process.stdout.write(`可领取 ${snapshot.ready.length}：\n`);
    for (const item of snapshot.ready) {
      process.stdout.write(`  ${item.step_id}  ${firstLine(item.instruction)}（来自 ${item.from_name}）\n`);
    }
    process.stdout.write(`进行中 ${snapshot.claimed.length}：\n`);
    for (const item of snapshot.claimed) {
      process.stdout.write(`  ${item.step_id}  attempt ${item.attempt_id}  ${firstLine(item.instruction)}（来自 ${item.from_name}）\n`);
    }
    process.stdout.write(`结果 ${snapshot.results.length}：\n`);
    for (const item of snapshot.results) {
      process.stdout.write(`  ${item.task_id}  产物 ${item.artifact_id}（来自 ${item.from_name}）\n`);
    }
    return 0;
  }
  const changes = result as InboxChanges;
  process.stdout.write(`新变化 ${changes.changes.length}，下一游标 ${changes.next_cursor}\n`);
  for (const change of changes.changes) {
    const refs = [change.task_id && `任务 ${change.task_id}`, change.step_id && `步骤 ${change.step_id}`, change.artifact_id && `产物 ${change.artifact_id}`]
      .filter(Boolean).join(" · ");
    process.stdout.write(`  [${change.kind}] ${refs}${change.message ? ` — ${firstLine(change.message)}` : ""}\n`);
  }
  return 0;
}

async function taskCommand(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "send":
      return await taskSend(rest);
    case "create":
      return await taskCreateCommand(rest);
    case "retry":
      return await taskRetryCommand(rest);
    case "claim":
      return await taskClaim(rest);
    case "submit":
      return await taskSubmit(rest);
    case "show":
    case "wait":
      return await taskShow(rest, sub === "wait");
    case "block":
      return await taskBlock(rest);
    case "resume":
      return await taskResume(rest);
    case "bind":
      return await taskBind(rest);
    case "cancel":
      return await taskCancel(rest);
    case "help":
    case undefined:
      return helpCommand(["task"]);
    default:
      throw new WeftError("INVALID_REQUEST", `用法：weft task <send|create|retry|claim|submit|show|wait|block|resume|bind|cancel> ...\n\n${USAGE}`);
  }
}

async function taskCreateCommand(args: string[]): Promise<number> {
  const usage = "weft task create --file <计划.json> --key <key> [--json]";
  const parsed = parse(args, { values: ["file", "key"] });
  requireNoPositional(parsed, usage);
  const file = required(parsed, "file", usage);
  const key = required(parsed, "key", usage);
  const text = readInputFile(file);
  let plan: unknown;
  try {
    plan = JSON.parse(text);
  } catch {
    throw new WeftError("INVALID_REQUEST", `计划文件不是合法 JSON：${file}`);
  }
  const context = requireContextPath(parsed.values.get("context"));
  const { auth, data } = await authFrom(context);
  const result = (await call("task.create", {
    auth,
    payload: { goal_id: goalOf(parsed, data), plan, key },
  })) as {
    task_id: string; round: number; title: string; ready_step_id: string;
    steps: Array<{ step_id: string; key: string; seq: number; status: string }>;
  };
  if (parsed.flags.has("json")) {
    emitJson(result);
  } else {
    process.stdout.write(`已创建任务 ${result.task_id}「${result.title}」（${result.steps.length} 个步骤），首步 ${result.ready_step_id} 等待领取。\n`);
  }
  return 0;
}

async function taskRetryCommand(args: string[]): Promise<number> {
  const usage = "weft task retry <task_id> --round N [--json]";
  const parsed = parse(args, { values: ["round"] });
  const [taskId] = requirePositional(parsed, 1, usage);
  const round = integerValue(parsed, "round");
  if (round === undefined) throw new WeftError("INVALID_REQUEST", `缺少 --round\n用法：${usage}`);
  const file = requireContextPath(parsed.values.get("context"));
  const { auth, data } = await authFrom(file);
  const result = (await call("task.retry", {
    auth,
    payload: { goal_id: goalOf(parsed, data), task_id: taskId, round },
  })) as {
    task_id: string; round: number; rework_from: string; step_id: string; replay?: boolean;
  };
  if (parsed.flags.has("json")) {
    emitJson(result);
  } else {
    process.stdout.write(`已重开第 ${result.round} 轮（从步骤 ${result.rework_from} 开始），新步骤 ${result.step_id} 等待领取。\n`);
  }
  return 0;
}

async function taskSend(args: string[]): Promise<number> {
  const usage = "weft task send --to <name> --text <指令> --key <key> [--input ARTIFACT_ID] [--json]";
  const parsed = parse(args, { values: ["to", "text", "file", "input", "key"] });
  requireNoPositional(parsed, usage);
  const to = required(parsed, "to", usage);
  const key = required(parsed, "key", usage);
  const file = requireContextPath(parsed.values.get("context"));
  const { auth, data } = await authFrom(file);
  const content = parsed.values.get("file");
  const text = parsed.values.get("text");
  if (content !== undefined && text !== undefined) {
    throw new WeftError("INVALID_REQUEST", `--file 与 --text 只能二选一\n用法：${usage}`);
  }
  const instruction = text ?? (content !== undefined ? readInputFile(content) : undefined);
  if (instruction === undefined) throw new WeftError("INVALID_REQUEST", `需要使用 --text 或 --file 提供任务指令\n用法：${usage}`);
  const inputId = parsed.values.get("input");
  const result = (await call("task.send", {
    auth,
    payload: {
      goal_id: goalOf(parsed, data), to, instruction, key,
      ...(inputId !== undefined && { input_id: inputId }),
    },
  })) as { task_id: string; step_id: string; status: string };
  if (parsed.flags.has("json")) {
    emitJson(result);
  } else {
    process.stdout.write(`已派工任务 ${result.task_id}，步骤 ${result.step_id} 等待 ${to} 领取。\n`);
  }
  return 0;
}

async function taskClaim(args: string[]): Promise<number> {
  const usage = "weft task claim <step_id> [--json]";
  const parsed = parse(args);
  const [stepId] = requirePositional(parsed, 1, usage);
  const file = requireContextPath(parsed.values.get("context"));
  const { auth, data } = await authFrom(file);
  const result = (await call("task.claim", { auth, payload: { goal_id: goalOf(parsed, data), step_id: stepId } })) as {
    attempt_id: string; step_id: string; task_id: string; instruction: string;
    input_ids: string[]; inputs: Array<{ artifact_id: string; kind: string; digest: string }>;
  };
  if (parsed.flags.has("json")) {
    emitJson(result);
    return 0;
  }
  process.stdout.write(`已领取 attempt ${result.attempt_id}（步骤 ${result.step_id}，任务 ${result.task_id}）\n`);
  process.stdout.write(`指令：${result.instruction}\n`);
  if (result.input_ids.length) process.stdout.write(`输入：${result.input_ids.join("、")}\n`);
  process.stdout.write(`完成后运行：weft task submit ${result.attempt_id} --file <结果文件>\n`);
  return 0;
}

async function taskSubmit(args: string[]): Promise<number> {
  const usage = "weft task submit <attempt_id> (--file <路径|-> | --text <内容>) [--decision approve|changes_requested] [--json]";
  const parsed = parse(args, { values: ["file", "text", "git-repo", "git-sha", "decision"] });
  const [attemptId] = requirePositional(parsed, 1, usage);
  const decision = parsed.values.get("decision");
  if (decision !== undefined && decision !== "approve" && decision !== "changes_requested") {
    throw new WeftError("INVALID_REQUEST", "--decision 必须是 approve 或 changes_requested");
  }
  const file = requireContextPath(parsed.values.get("context"));
  const { auth, data } = await authFrom(file);
  const content = contentFrom(parsed, usage);
  const result = (await call("task.submit", {
    auth,
    payload: {
      goal_id: goalOf(parsed, data), attempt_id: attemptId, ...content,
      ...(decision !== undefined && { decision }),
    },
  })) as {
    artifact_id: string; task_id: string; step_id: string; status: string;
    decision: string | null; replay?: boolean;
  };
  if (parsed.flags.has("json")) {
    emitJson(result);
  } else {
    const suffix = result.decision ? `（${result.decision === "approve" ? "通过" : "退回"}）` : "";
    process.stdout.write(`已提交产物 ${result.artifact_id}，任务 ${result.task_id} ${result.status === "completed" ? "完成" : result.status}${suffix}。\n`);
  }
  return 0;
}

type TaskShowResult = {
  task: {
    task_id: string; goal_id: string; title: string | null; instruction: string;
    status: string; round: number; created_at: string; completed_at: string | null;
    sender: { member_id: string; name: string };
  };
  steps: Array<{
    step_id: string; seq: number; key: string | null; role: string; status: string; round: number;
    decision: boolean; on_reject: string | null; independent_of: string | null;
    assignee: { member_id: string; name: string } | null; instruction: string; reason: string | null;
    input_ids: string[]; created_at: string; ready_at: string | null; updated_at: string;
    attempts: Array<{
      attempt_id: string; member: { member_id: string; name: string }; status: string;
      decision: string | null; created_at: string; ended_at: string | null; artifact_id: string | null;
    }>;
  }>;
  artifacts: Array<{
    artifact_id: string; kind: string; digest: string; author: { member_id: string; name: string };
    source_step_id: string | null; repo: string | null; commit_sha: string | null;
    size: number | null; created_at: string;
  }>;
  hint: string;
};

async function taskShow(args: string[], wait: boolean): Promise<number> {
  const usage = wait ? "weft task wait <task_id> [--timeout MS] [--json]" : "weft task show <task_id> [--json]";
  const parsed = parse(args, wait ? { values: ["timeout"] } : undefined);
  const [taskId] = requirePositional(parsed, 1, usage);
  const file = requireContextPath(parsed.values.get("context"));
  const { auth, data } = await authFrom(file);
  const payload = { goal_id: goalOf(parsed, data), task_id: taskId };
  const read = async () => (await call("task.show", { auth, payload })) as TaskShowResult;
  const timeout = wait ? integerValue(parsed, "timeout") ?? 30_000 : 0;
  const deadline = performance.now() + timeout;
  let result = await read();
  let waitStatus = wait ? taskWaitStatus(result) : undefined;
  while (waitStatus === "waiting" && performance.now() < deadline) {
    await sleep(Math.min(1_000, Math.max(0, deadline - performance.now())));
    result = await read();
    waitStatus = taskWaitStatus(result);
  }
  if (waitStatus === "waiting") waitStatus = "timeout";
  const exitCode = waitStatus === undefined || waitStatus === "completed" ? 0 : waitStatus === "timeout" ? 5 : 3;
  if (parsed.flags.has("json")) {
    emitJson(waitStatus === undefined ? result : { ...result, wait_status: waitStatus });
    return exitCode;
  }
  const title = result.task.title ? `「${result.task.title}」` : "";
  process.stdout.write(`任务 ${result.task.task_id}${title} · ${result.task.status} · 第 ${result.task.round} 轮 · 发起者 ${result.task.sender.name}\n`);
  process.stdout.write(`指令：${firstLine(result.task.instruction)}\n`);
  for (const step of result.steps) {
    const key = step.key ? `${step.key} ` : "";
    const decision = step.decision ? " · 决定步骤" : "";
    process.stdout.write(`步骤 ${step.seq + 1} ${key}[${step.status}] R${step.round} → ${step.assignee?.name ?? "待指定成员"}${decision}：${firstLine(step.instruction)}\n`);
    if (step.reason) process.stdout.write(`  原因：${step.reason}\n`);
    for (const attempt of step.attempts) {
      const verdict = attempt.decision ? `/${attempt.decision}` : "";
      process.stdout.write(`  尝试 ${attempt.attempt_id} ${attempt.status}${verdict}（${attempt.member.name}）${attempt.artifact_id ? ` → ${attempt.artifact_id}` : ""}\n`);
    }
  }
  for (const artifact of result.artifacts) {
    process.stdout.write(`产物 ${artifact.artifact_id}（${artifact.kind}，${artifact.digest.slice(0, 12)}，作者 ${artifact.author.name}）\n`);
  }
  process.stdout.write(`提示：${result.hint}\n`);
  if (waitStatus === "timeout") process.stdout.write("等待已超时。可用同一个任务 ID 继续等待。\n");
  return exitCode;
}

function taskWaitStatus(result: TaskShowResult): string {
  if (result.task.status !== "active") return result.task.status;
  return result.steps.some((step) => step.round === result.task.round && step.status === "unassigned")
    ? "unassigned"
    : "waiting";
}

async function taskBlock(args: string[]): Promise<number> {
  const usage = "weft task block <attempt_id> --reason <原因> [--json]";
  const parsed = parse(args, { values: ["reason"] });
  const [attemptId] = requirePositional(parsed, 1, usage);
  const reason = required(parsed, "reason", usage);
  const file = requireContextPath(parsed.values.get("context"));
  const { auth, data } = await authFrom(file);
  const result = (await call("task.block", { auth, payload: { goal_id: goalOf(parsed, data), attempt_id: attemptId, reason } })) as {
    task_id: string; step_id: string; status: string;
  };
  if (parsed.flags.has("json")) {
    emitJson(result);
  } else {
    process.stdout.write(`已报告阻塞：任务 ${result.task_id} 步骤 ${result.step_id}。解决后运行 weft task resume ${result.step_id}。\n`);
  }
  return 0;
}

async function taskResume(args: string[]): Promise<number> {
  const usage = "weft task resume <step_id> [--json]";
  const parsed = parse(args);
  const [stepId] = requirePositional(parsed, 1, usage);
  const file = requireContextPath(parsed.values.get("context"));
  const { auth, data } = await authFrom(file);
  const result = (await call("task.resume", { auth, payload: { goal_id: goalOf(parsed, data), step_id: stepId } })) as {
    task_id: string; step_id: string; status: string;
  };
  if (parsed.flags.has("json")) {
    emitJson(result);
  } else {
    process.stdout.write(`步骤 ${result.step_id} 已恢复为可领取（任务 ${result.task_id}）。\n`);
  }
  return 0;
}

async function taskBind(args: string[]): Promise<number> {
  const usage = "weft task bind <step_id> --to <名称> [--json]";
  const parsed = parse(args, { values: ["to"] });
  const [stepId] = requirePositional(parsed, 1, usage);
  const to = required(parsed, "to", usage);
  const file = requireContextPath(parsed.values.get("context"));
  const { auth, data } = await authFrom(file);
  const result = (await call("task.bind", { auth, payload: { goal_id: goalOf(parsed, data), step_id: stepId, to } })) as {
    task_id: string; step_id: string; status: string; assignee: { member_id: string; name: string };
  };
  if (parsed.flags.has("json")) {
    emitJson(result);
  } else {
    process.stdout.write(`步骤 ${result.step_id} 已指定给 ${result.assignee.name}（${result.status === "ready" ? "可领取" : "等待前序步骤"}）。\n`);
  }
  return 0;
}

async function taskCancel(args: string[]): Promise<number> {
  const usage = "weft task cancel <task_id> [--json]";
  const parsed = parse(args);
  const [taskId] = requirePositional(parsed, 1, usage);
  const file = requireContextPath(parsed.values.get("context"));
  const { auth, data } = await authFrom(file);
  const result = (await call("task.cancel", { auth, payload: { goal_id: goalOf(parsed, data), task_id: taskId } })) as {
    task_id: string; status: string;
  };
  if (parsed.flags.has("json")) {
    emitJson(result);
  } else {
    process.stdout.write(`任务 ${result.task_id} 已取消。\n`);
  }
  return 0;
}

async function artifactCommand(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "put":
      return await artifactPut(rest);
    case "read":
      return await artifactRead(rest);
    case "help":
    case undefined:
      return helpCommand(["artifact"]);
    default:
      throw new WeftError("INVALID_REQUEST", `用法：weft artifact <put|read> ...\n\n${USAGE}`);
  }
}

async function artifactPut(args: string[]): Promise<number> {
  const usage = "weft artifact put (--file <路径|-> | --text <内容>) [--json]";
  const parsed = parse(args, { values: ["file", "text", "git-repo", "git-sha"] });
  requireNoPositional(parsed, usage);
  const file = requireContextPath(parsed.values.get("context"));
  const { auth, data } = await authFrom(file);
  const content = contentFrom(parsed, usage);
  const result = (await call("artifact.put", { auth, payload: { goal_id: goalOf(parsed, data), ...content } })) as {
    artifact_id: string; kind: string; digest: string;
  };
  if (parsed.flags.has("json")) {
    emitJson(result);
  } else {
    process.stdout.write(`已保存产物 ${result.artifact_id}（${result.kind}）。\n`);
  }
  return 0;
}

async function artifactRead(args: string[]): Promise<number> {
  const usage = "weft artifact read <artifact_id> [--json]";
  const parsed = parse(args);
  const [artifactId] = requirePositional(parsed, 1, usage);
  const file = requireContextPath(parsed.values.get("context"));
  const { auth } = await authFrom(file);
  const result = (await call("artifact.read", { auth, payload: { artifact_id: artifactId } })) as {
    artifact_id: string; goal_id: string; kind: string; markdown: string | null;
    repo: string | null; commit_sha: string | null; digest: string;
    author: { member_id: string; name: string }; source_step_id: string | null; created_at: string;
  };
  if (parsed.flags.has("json")) {
    emitJson(result);
    return 0;
  }
  if (result.kind === "markdown" && result.markdown !== null) {
    process.stdout.write(result.markdown.endsWith("\n") ? result.markdown : result.markdown + "\n");
  } else {
    process.stdout.write(`${result.repo}@${result.commit_sha}\n`);
  }
  return 0;
}
