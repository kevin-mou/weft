import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { call } from "../../src/v1/client.js";
import { writeContext } from "../../src/v1/context.js";
import { ExecutorState, runExecutor, type ExecutionRecord } from "../../src/v1/executor.js";
import { startServer, type ServerHandle } from "../../src/v1/server.js";

const homes: string[] = [];
const servers: ServerHandle[] = [];
const children: ChildProcess[] = [];

function tempHome(): string {
  const home = mkdtempSync(path.join(os.tmpdir(), "weft-runner-"));
  homes.push(home);
  return home;
}

async function start(home: string): Promise<ServerHandle> {
  const handle = await startServer({ home });
  servers.push(handle);
  return handle;
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

async function waitForSocket(file: string, timeout = 8000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const ready = await new Promise<boolean>((resolve) => {
      const socket = net.connect(file);
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
    if (ready) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`service socket not ready: ${file}`);
}

function waitForExit(child: ChildProcess, timeout = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => reject(new Error("process did not exit")), timeout);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

type Context = { context_id: string; credential: string };

async function newContext(socket: string): Promise<Context> {
  return (await call("context.create", { socket })) as Context;
}

async function api(socket: string, context: Context, command: string, payload: object = {}): Promise<any> {
  return await call(command, { socket, auth: { context_id: context.context_id, credential: context.credential }, payload });
}

function contextFile(home: string, name: string, context: Context, goalId: string): string {
  const file = path.join(home, `${name}.context`);
  writeContext(file, { version: 1, ...context, current_goal_id: goalId });
  return file;
}

type Fixture = {
  home: string;
  socket: string;
  goalId: string;
  codex: Context;
  claude: Context;
  claudeId: string;
  claudeFile: string;
};

async function fixture(): Promise<Fixture> {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const codex = await newContext(socket);
  const claude = await newContext(socket);
  const goal = await api(socket, codex, "goal.create", { title: "执行器", name: "codex", key: "g1" });
  const joined = await api(socket, claude, "goal.join", { goal_id: goal.goal_id, name: "claude" });
  return {
    home,
    socket,
    goalId: goal.goal_id,
    codex,
    claude,
    claudeId: joined.member_id,
    claudeFile: contextFile(home, "claude", claude, goal.goal_id),
  };
}

function runOnce(
  f: Fixture,
  contextPath: string,
  command: string,
  options: { timeoutMs?: number } = {},
) {
  const logs: string[] = [];
  return runExecutor({
    contextFile: contextPath,
    command,
    socket: f.socket,
    home: f.home,
    once: true,
    log: (line) => logs.push(line),
    ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
  }).then((report) => ({ report, logs }));
}

function deadPid(): number {
  const child = spawnSync("/bin/sh", ["-c", "exit 0"]);
  if (!child.pid) throw new Error("无法取得已退出进程的 PID");
  return child.pid;
}

test("v1 执行器: 单步派工自动领取并提交", async () => {
  const f = await fixture();
  const sent = await api(f.socket, f.codex, "task.send", {
    goal_id: f.goalId, to: "claude", instruction: "输出实现结果", key: "t1",
  });

  const { report } = await runOnce(f, f.claudeFile, "printf '# 实现结果\\n已完成\\n'");
  expect(report.processed).toHaveLength(1);
  expect(report.processed[0]).toMatchObject({ status: "submitted" });

  const show = await api(f.socket, f.codex, "task.show", { goal_id: f.goalId, task_id: sent.task_id });
  expect(show.task.status).toBe("completed");
  const attempt = show.steps[0].attempts[0];
  expect(attempt.status).toBe("submitted");
  const artifact = await api(f.socket, f.codex, "artifact.read", { artifact_id: attempt.artifact_id });
  expect(artifact.markdown).toContain("实现结果");
});

test("v1 执行器: 决定步骤解析 DECISION，输入产物进入提示词", async () => {
  const f = await fixture();
  const gpt = await newContext(f.socket);
  await api(f.socket, gpt, "goal.join", { goal_id: f.goalId, name: "gpt" });
  const gptFile = contextFile(f.home, "gpt", gpt, f.goalId);

  const plan = {
    title: "实现与审核",
    steps: [
      { id: "implement", to: "claude", instruction: "实现登录功能" },
      { id: "review", to: "gpt", inputs: ["implement"], decision: true, onReject: "implement", independentOf: "implement", instruction: "审核实现" },
    ],
  };
  const created = await api(f.socket, f.codex, "task.create", { goal_id: f.goalId, plan, key: "p1" });

  await runOnce(f, f.claudeFile, "printf '# 实现结果\\n已完成\\n'");
  const capture = path.join(f.home, "review-prompt.txt");
  await runOnce(f, gptFile, `cat > '${capture}'; printf '# 审核意见\\n通过\\nDECISION: approve\\n'`);

  const show = await api(f.socket, f.codex, "task.show", { goal_id: f.goalId, task_id: created.task_id });
  expect(show.task.status).toBe("completed");
  const reviewStep = show.steps.find((step: any) => step.key === "review");
  const reviewAttempt = reviewStep.attempts.find((attempt: any) => attempt.status === "submitted");
  expect(reviewAttempt.decision).toBe("approve");
  const opinion = await api(f.socket, f.codex, "artifact.read", { artifact_id: reviewAttempt.artifact_id });
  expect(opinion.markdown).toContain("通过");
  expect(opinion.markdown).not.toContain("DECISION:");

  const prompt = readFileSync(capture, "utf8");
  expect(prompt).toContain("审核实现");
  expect(prompt).toContain("实现结果");
  expect(prompt).toContain("DECISION: approve");
});

test("v1 执行器: 并发消费同一通知只启动一次子进程", async () => {
  const f = await fixture();
  const sent = await api(f.socket, f.codex, "task.send", {
    goal_id: f.goalId, to: "claude", instruction: "并发执行", key: "t1",
  });
  const counter = path.join(f.home, "launch-count.txt");
  const command = `echo run >> '${counter}'; printf '# 并发结果\\n'`;

  const [first, second] = await Promise.all([
    runOnce(f, f.claudeFile, command),
    runOnce(f, f.claudeFile, command),
  ]);
  const processed = first.report.processed.length + second.report.processed.length;
  expect(processed).toBeGreaterThanOrEqual(1);

  const launches = readFileSync(counter, "utf8").trim().split("\n");
  expect(launches).toHaveLength(1);

  const show = await api(f.socket, f.codex, "task.show", { goal_id: f.goalId, task_id: sent.task_id });
  expect(show.task.status).toBe("completed");
  expect(show.steps[0].attempts.filter((attempt: any) => attempt.status === "submitted")).toHaveLength(1);
});

test("v1 执行器: 写入意图后终止适配器，恢复时只补启动一次", async () => {
  const f = await fixture();
  const sent = await api(f.socket, f.codex, "task.send", {
    goal_id: f.goalId, to: "claude", instruction: "恢复执行", key: "t1",
  });
  const claim = await api(f.socket, f.claude, "task.claim", { goal_id: f.goalId, step_id: sent.step_id });

  // Simulate: intent written, adapter died before spawning.
  const state = new ExecutorState(f.home, f.claudeId);
  try {
    const directory = state.runDir(claim.attempt_id);
    writeFileSync(path.join(directory, "prompt.md"), "ignored");
    const record: ExecutionRecord = {
      attempt_id: claim.attempt_id, goal_id: f.goalId, step_id: sent.step_id, task_id: sent.task_id,
      decision: 0, status: "launched", pid: null, exit_code: null,
      stdout_path: path.join(directory, "stdout.md"), stderr_path: path.join(directory, "stderr.log"),
      exit_path: path.join(directory, "exit"), prompt_path: path.join(directory, "prompt.md"),
      reason: null, receipt: null, started_at: null, updated_at: new Date().toISOString(),
    };
    expect(state.insertIntent(record)).toBe(true);
  } finally {
    state.close();
  }

  const counter = path.join(f.home, "launch-count.txt");
  await runOnce(f, f.claudeFile, `echo run >> '${counter}'; printf '# 恢复完成\\n'`);
  expect(readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(1);

  const show = await api(f.socket, f.codex, "task.show", { goal_id: f.goalId, task_id: sent.task_id });
  expect(show.task.status).toBe("completed");
  const verify = new ExecutorState(f.home, f.claudeId);
  try {
    expect(verify.get(claim.attempt_id)?.status).toBe("submitted");
  } finally {
    verify.close();
  }
});

test("v1 执行器: 子进程启动后、回执前终止适配器，恢复时不二次启动", async () => {
  const f = await fixture();
  const sent = await api(f.socket, f.codex, "task.send", {
    goal_id: f.goalId, to: "claude", instruction: "回执恢复", key: "t1",
  });
  const claim = await api(f.socket, f.claude, "task.claim", { goal_id: f.goalId, step_id: sent.step_id });

  const state = new ExecutorState(f.home, f.claudeId);
  try {
    const directory = state.runDir(claim.attempt_id);
    writeFileSync(path.join(directory, "prompt.md"), "ignored");
    writeFileSync(path.join(directory, "stdout.md"), "# 重放结果\n执行已完成\n");
    writeFileSync(path.join(directory, "stderr.log"), "");
    writeFileSync(path.join(directory, "exit"), "0");
    const record: ExecutionRecord = {
      attempt_id: claim.attempt_id, goal_id: f.goalId, step_id: sent.step_id, task_id: sent.task_id,
      decision: 0, status: "launched", pid: null, exit_code: null,
      stdout_path: path.join(directory, "stdout.md"), stderr_path: path.join(directory, "stderr.log"),
      exit_path: path.join(directory, "exit"), prompt_path: path.join(directory, "prompt.md"),
      reason: null, receipt: null, started_at: null, updated_at: new Date().toISOString(),
    };
    expect(state.insertIntent(record)).toBe(true);
    state.markRunning(claim.attempt_id, deadPid());
  } finally {
    state.close();
  }

  const counter = path.join(f.home, "launch-count.txt");
  await runOnce(f, f.claudeFile, `echo run >> '${counter}'; printf '# 不应执行\\n'`);
  expect(existsSync(counter)).toBe(false);

  const show = await api(f.socket, f.codex, "task.show", { goal_id: f.goalId, task_id: sent.task_id });
  expect(show.task.status).toBe("completed");
  const artifact = await api(f.socket, f.codex, "artifact.read", { artifact_id: show.steps[0].attempts[0].artifact_id });
  expect(artifact.markdown).toContain("重放结果");
});

test("v1 执行器: 无法确认执行状态时保留 attempt 并转入人工核对", async () => {
  const f = await fixture();
  const sent = await api(f.socket, f.codex, "task.send", {
    goal_id: f.goalId, to: "claude", instruction: "人工核对", key: "t1",
  });
  const claim = await api(f.socket, f.claude, "task.claim", { goal_id: f.goalId, step_id: sent.step_id });

  const state = new ExecutorState(f.home, f.claudeId);
  try {
    const directory = state.runDir(claim.attempt_id);
    writeFileSync(path.join(directory, "prompt.md"), "ignored");
    const record: ExecutionRecord = {
      attempt_id: claim.attempt_id, goal_id: f.goalId, step_id: sent.step_id, task_id: sent.task_id,
      decision: 0, status: "launched", pid: null, exit_code: null,
      stdout_path: path.join(directory, "stdout.md"), stderr_path: path.join(directory, "stderr.log"),
      exit_path: path.join(directory, "exit"), prompt_path: path.join(directory, "prompt.md"),
      reason: null, receipt: null, started_at: null, updated_at: new Date().toISOString(),
    };
    expect(state.insertIntent(record)).toBe(true);
    // Simulate: adapter died in the window between taking over the launch and
    // recording the child PID.
    expect(state.beginLaunch(claim.attempt_id)).toBe(true);
  } finally {
    state.close();
  }

  const counter = path.join(f.home, "launch-count.txt");
  const { logs } = await runOnce(f, f.claudeFile, `echo run >> '${counter}'; printf '# 不应执行\\n'`);
  expect(existsSync(counter)).toBe(false);
  expect(logs.some((line) => line.includes("人工核对"))).toBe(true);

  const pending = await api(f.socket, f.codex, "task.show", { goal_id: f.goalId, task_id: sent.task_id });
  expect(pending.steps[0].status).toBe("running");

  const verify = new ExecutorState(f.home, f.claudeId);
  try {
    expect(verify.get(claim.attempt_id)?.status).toBe("review");
  } finally {
    verify.close();
  }

  // The operator checks the process/workspace and submits manually; a later
  // recovery observes the server receipt and never relays the old attempt.
  await api(f.socket, f.claude, "task.submit", {
    goal_id: f.goalId, attempt_id: claim.attempt_id, markdown: "# 人工核对结果\n",
  });
  await runOnce(f, f.claudeFile, `echo run >> '${counter}'; printf '# 不应执行\\n'`);
  const show = await api(f.socket, f.codex, "task.show", { goal_id: f.goalId, task_id: sent.task_id });
  expect(show.task.status).toBe("completed");
  const settled = new ExecutorState(f.home, f.claudeId);
  try {
    expect(settled.get(claim.attempt_id)?.status).toBe("submitted");
  } finally {
    settled.close();
  }
});

test("v1 执行器: 子进程失败与超时报告阻塞，resume 后可重新执行", async () => {
  const f = await fixture();
  const sent = await api(f.socket, f.codex, "task.send", {
    goal_id: f.goalId, to: "claude", instruction: "失败恢复", key: "t1",
  });

  await runOnce(f, f.claudeFile, "echo boom >&2; exit 7");
  const blocked = await api(f.socket, f.codex, "task.show", { goal_id: f.goalId, task_id: sent.task_id });
  expect(blocked.task.status).toBe("blocked");
  expect(blocked.steps[0].reason).toContain("退出码 7");

  await api(f.socket, f.claude, "task.resume", { goal_id: f.goalId, step_id: sent.step_id });
  await runOnce(f, f.claudeFile, "printf '# 修复完成\\n'");
  const done = await api(f.socket, f.codex, "task.show", { goal_id: f.goalId, task_id: sent.task_id });
  expect(done.task.status).toBe("completed");

  const second = await api(f.socket, f.codex, "task.send", {
    goal_id: f.goalId, to: "claude", instruction: "超时", key: "t2",
  });
  const startedAt = Date.now();
  await runOnce(f, f.claudeFile, "sleep 5", { timeoutMs: 300 });
  expect(Date.now() - startedAt).toBeLessThan(3_000);
  const timedOut = await api(f.socket, f.codex, "task.show", { goal_id: f.goalId, task_id: second.task_id });
  expect(timedOut.task.status).toBe("blocked");
  expect(timedOut.steps[0].reason).toContain("超时");
});

test("v1 执行器: 提交内容被服务拒绝时报告可恢复阻塞并保留输出", async () => {
  const f = await fixture();
  const sent = await api(f.socket, f.codex, "task.send", {
    goal_id: f.goalId, to: "claude", instruction: "输出超限", key: "t1",
  });

  const { report } = await runOnce(f, f.claudeFile, "node -e 'process.stdout.write(\"x\".repeat(1000001))'");
  expect(report.processed).toHaveLength(1);
  expect(report.processed[0]).toMatchObject({ status: "blocked" });
  expect(report.processed[0].reason).toContain("提交被拒");

  const blocked = await api(f.socket, f.codex, "task.show", { goal_id: f.goalId, task_id: sent.task_id });
  expect(blocked.task.status).toBe("blocked");
  expect(blocked.steps[0].status).toBe("blocked");
  expect(blocked.steps[0].reason).toContain("Markdown");
  expect(blocked.steps[0].attempts[0].status).toBe("blocked");

  // The captured stdout is preserved for the operator.
  const state = new ExecutorState(f.home, f.claudeId);
  try {
    const record = state.get(report.processed[0].attempt_id);
    expect(record).toBeTruthy();
    expect(readFileSync(String(record?.stdout_path), "utf8")).toHaveLength(1_000_001);
  } finally {
    state.close();
  }

  // A blocked (not error) settlement leaves the step resumable.
  await api(f.socket, f.claude, "task.resume", { goal_id: f.goalId, step_id: sent.step_id });
  const resumed = await api(f.socket, f.codex, "task.show", { goal_id: f.goalId, task_id: sent.task_id });
  expect(resumed.task.status).toBe("active");
  expect(resumed.steps[0].status).toBe("ready");
});

test("v1 执行器: 决定步骤输出缺少 DECISION 时报告阻塞", async () => {
  const f = await fixture();
  const gpt = await newContext(f.socket);
  await api(f.socket, gpt, "goal.join", { goal_id: f.goalId, name: "gpt" });
  const gptFile = contextFile(f.home, "gpt", gpt, f.goalId);
  const plan = {
    title: "缺少决定",
    steps: [
      { id: "implement", to: "claude", instruction: "实现" },
      { id: "review", to: "gpt", inputs: ["implement"], decision: true, onReject: "implement", independentOf: "implement", instruction: "审核" },
    ],
  };
  const created = await api(f.socket, f.codex, "task.create", { goal_id: f.goalId, plan, key: "p1" });

  await runOnce(f, f.claudeFile, "printf '# 实现\\n'");
  await runOnce(f, gptFile, "printf '# 只有意见\\n'");

  const show = await api(f.socket, f.codex, "task.show", { goal_id: f.goalId, task_id: created.task_id });
  expect(show.task.status).toBe("blocked");
  const reviewStep = show.steps.find((step: any) => step.key === "review");
  expect(reviewStep.status).toBe("blocked");
  expect(reviewStep.reason).toContain("DECISION");
});

test("v1 执行器 CLI: weft run --once 使用真实进程完成执行", async () => {
  const home = tempHome();
  const env = { ...process.env, HOME: home, WEFT_HOME: home };
  const cli = path.resolve("dist/src/cli.js");
  // The CLI must talk to a separate serve process: execFileSync blocks this
  // process, so an in-process server could never answer the CLI's requests.
  const serve = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(serve);
  const socketFile = path.join(home, "v1", "weft.sock");
  await waitForSocket(socketFile);
  try {
    const codex = await newContext(socketFile);
    const claude = await newContext(socketFile);
    const goal = await api(socketFile, codex, "goal.create", { title: "CLI 执行器", name: "codex", key: "g1" });
    await api(socketFile, claude, "goal.join", { goal_id: goal.goal_id, name: "claude" });
    const file = contextFile(home, "claude", claude, goal.goal_id);
    const sent = await api(socketFile, codex, "task.send", {
      goal_id: goal.goal_id, to: "claude", instruction: "CLI 执行", key: "t1",
    });

    const stdout = execFileSync(
      process.execPath,
      [cli, "run", "--once", "--json", "--command", "printf '# CLI 执行结果\\n'"],
      { env: { ...env, WEFT_CONTEXT: file }, encoding: "utf8", timeout: 20_000 },
    );
    const report = JSON.parse(stdout.trim());
    expect(report.processed).toHaveLength(1);
    expect(report.processed[0].status).toBe("submitted");

    const show = await api(socketFile, codex, "task.show", { goal_id: goal.goal_id, task_id: sent.task_id });
    expect(show.task.status).toBe("completed");
  } finally {
    serve.kill("SIGTERM");
    await waitForExit(serve);
  }
});
