import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test } from "vitest";
import { openWeftDatabase } from "../../src/v1/app.js";
import { call } from "../../src/v1/client.js";
import { ensureContext } from "../../src/v1/context.js";
import { startServer, type ServerHandle } from "../../src/v1/server.js";

const homes: string[] = [];
const servers: ServerHandle[] = [];
const children: ChildProcess[] = [];

function tempHome() {
  const home = mkdtempSync(path.join(os.tmpdir(), "weft-v1-"));
  homes.push(home);
  return home;
}

async function start(home: string) {
  const handle = await startServer({ home });
  servers.push(handle);
  return handle;
}

async function stop(handle: ServerHandle) {
  const index = servers.indexOf(handle);
  if (index >= 0) servers.splice(index, 1);
  await handle.close();
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

type Context = { context_id: string; credential: string };

async function newContext(socket: string): Promise<Context> {
  return (await call("context.create", { socket })) as Context;
}

function authOf(context: Context) {
  return { context_id: context.context_id, credential: context.credential };
}

async function api(socket: string, context: Context, command: string, payload: object = {}): Promise<any> {
  return await call(command, { socket, auth: authOf(context), payload });
}

async function expectError(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ code });
}

async function waitForSocket(file: string, timeout = 8000) {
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
    const timer = setTimeout(() => reject(new Error("process did not exit")), timeout);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

test("v1: Goal 创建、发现、加入与身份恢复", async () => {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const a = await newContext(socket);
  const b = await newContext(socket);
  const c = await newContext(socket);

  const created = await api(socket, a, "goal.create", { title: "登录功能", name: "codex", key: "g1" });
  expect(created.goal_id).toBeTruthy();
  expect(created.member_name).toBe("codex");

  const replay = await api(socket, a, "goal.create", { title: "登录功能", name: "codex", key: "g1" });
  expect(replay.goal_id).toBe(created.goal_id);
  await expectError(api(socket, a, "goal.create", { title: "另一个目标", name: "codex", key: "g1" }), "KEY_CONFLICT");

  const anonymous = (await call("goal.list", { socket })) as any;
  expect(anonymous.goals).toHaveLength(1);
  expect(anonymous.goals[0]).toMatchObject({ goal_id: created.goal_id, joined: false });

  const joinedB = await api(socket, b, "goal.join", { goal_id: created.goal_id, name: "claude" });
  const joinedList = (await call("goal.list", { socket, auth: authOf(b) })) as any;
  expect(joinedList.goals[0]).toMatchObject({ joined: true, member_name: "claude" });

  // Same context joins again: existing member wins, even with another name.
  const repeat = await api(socket, b, "goal.join", { goal_id: created.goal_id, name: "other-name" });
  expect(repeat.member_id).toBe(joinedB.member_id);

  // A different session cannot take over a name without explicit recovery.
  await expectError(api(socket, c, "goal.join", { goal_id: created.goal_id, name: "claude" }), "NAME_IN_USE");

  // The same chat also created another goal; recovering this one must not
  // invalidate the context or its other memberships.
  const otherGoal = await api(socket, b, "goal.create", { title: "另一个目标", name: "claude", key: "g2" });
  // Explicit local recovery keeps the immutable member ID and moves only this
  // Goal's binding.
  const recovered = await api(socket, c, "goal.join", { goal_id: created.goal_id, name: "claude", recover: true });
  expect(recovered.member_id).toBe(joinedB.member_id);
  await expectError(api(socket, b, "status", { goal_id: created.goal_id }), "NOT_A_MEMBER");
  const otherStatus = await api(socket, b, "status", { goal_id: otherGoal.goal_id });
  expect(otherStatus.goal).toMatchObject({ goal_id: otherGoal.goal_id, member_name: "claude" });

  // Unknown goal and invalid names are rejected.
  await expectError(api(socket, c, "goal.join", { goal_id: "missing", name: "claude" }), "UNKNOWN_GOAL");
  await expectError(
    api(socket, c, "goal.join", { goal_id: created.goal_id, name: "bad name!" }),
    "INVALID_REQUEST",
  );
});

test("v1: 加入与创建登记宿主会话 ID", async () => {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const a = await newContext(socket);
  const b = await newContext(socket);
  const c = await newContext(socket);

  const created = await api(socket, a, "goal.create", {
    title: "会话登记", name: "codex", key: "g1", session_id: "sess-codex-1",
  });
  expect(created.session_id).toBe("sess-codex-1");

  const joined = await api(socket, b, "goal.join", {
    goal_id: created.goal_id, name: "claude", session_id: "sess-claude-1",
  });
  expect(joined.session_id).toBe("sess-claude-1");

  // Re-joining the same context refreshes the recorded session id.
  const rejoined = await api(socket, b, "goal.join", {
    goal_id: created.goal_id, name: "claude", session_id: "sess-claude-2",
  });
  expect(rejoined.member_id).toBe(joined.member_id);
  expect(rejoined.session_id).toBe("sess-claude-2");

  const members = await api(socket, a, "goal.members", { goal_id: created.goal_id });
  const byName = new Map(members.members.map((entry: any) => [entry.name, entry]));
  expect(byName.get("codex")).toMatchObject({ session_id: "sess-codex-1" });
  expect(byName.get("claude")).toMatchObject({ session_id: "sess-claude-2" });

  // Recovery moves the binding and records the new session id.
  const recovered = await api(socket, c, "goal.join", {
    goal_id: created.goal_id, name: "claude", recover: true, session_id: "sess-claude-3",
  });
  expect(recovered.session_id).toBe("sess-claude-3");
  const after = await api(socket, a, "goal.members", { goal_id: created.goal_id });
  expect(after.members.find((entry: any) => entry.name === "claude")).toMatchObject({ session_id: "sess-claude-3" });

  await expectError(
    api(socket, a, "goal.join", { goal_id: created.goal_id, name: "x", session_id: 42 }),
    "INVALID_REQUEST",
  );
  await expectError(
    api(socket, a, "goal.join", { goal_id: created.goal_id, name: "x", session_id: "s".repeat(201) }),
    "INVALID_REQUEST",
  );
});

test("v1: 离线派工、收件箱不领取、claim 重放与提交", async () => {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const a = await newContext(socket);
  const b = await newContext(socket);
  const c = await newContext(socket);
  const goal = await api(socket, a, "goal.create", { title: "登录功能", name: "codex", key: "g1" });
  await api(socket, b, "goal.join", { goal_id: goal.goal_id, name: "claude" });

  const sent = await api(socket, a, "task.send", {
    goal_id: goal.goal_id, to: "claude", instruction: "写一份登录方案", key: "t1",
  });
  const sentReplay = await api(socket, a, "task.send", {
    goal_id: goal.goal_id, to: "claude", instruction: "写一份登录方案", key: "t1",
  });
  expect(sentReplay).toMatchObject({ task_id: sent.task_id, step_id: sent.step_id });
  await expectError(api(socket, a, "task.send", {
    goal_id: goal.goal_id, to: "claude", instruction: "写一份不同的登录方案", key: "t1",
  }), "KEY_CONFLICT");
  await expectError(api(socket, a, "task.send", {
    goal_id: goal.goal_id, to: "nobody", instruction: "无人领取", key: "t2",
  }), "INVALID_REQUEST");
  await expectError(api(socket, c, "task.send", {
    goal_id: goal.goal_id, to: "claude", instruction: "未加入不能派工", key: "t3",
  }), "NOT_A_MEMBER");

  const snapshot = await api(socket, b, "inbox", { goal_id: goal.goal_id });
  expect(snapshot.ready).toHaveLength(1);
  expect(snapshot.ready[0]).toMatchObject({ step_id: sent.step_id, task_id: sent.task_id, from_name: "codex" });
  expect(snapshot.results).toHaveLength(0);

  // Reading the inbox must not claim; only task.claim does.
  await expectError(api(socket, a, "task.claim", { goal_id: goal.goal_id, step_id: sent.step_id }), "NOT_A_MEMBER");
  const claim = await api(socket, b, "task.claim", { goal_id: goal.goal_id, step_id: sent.step_id });
  expect(claim.attempt_id).toBeTruthy();
  expect(claim.instruction).toContain("登录方案");
  const claimReplay = await api(socket, b, "task.claim", { goal_id: goal.goal_id, step_id: sent.step_id });
  expect(claimReplay.attempt_id).toBe(claim.attempt_id);

  const snapshot2 = await api(socket, b, "inbox", { goal_id: goal.goal_id });
  expect(snapshot2.claimed).toHaveLength(1);
  expect(snapshot2.claimed[0].attempt_id).toBe(claim.attempt_id);

  const markdown = "# 登录方案\n\n- 会话\n- 口令";
  const submitted = await api(socket, b, "task.submit", {
    goal_id: goal.goal_id, attempt_id: claim.attempt_id, markdown,
  });
  expect(submitted.status).toBe("completed");
  const submitReplay = await api(socket, b, "task.submit", {
    goal_id: goal.goal_id, attempt_id: claim.attempt_id, markdown,
  });
  expect(submitReplay).toMatchObject({ artifact_id: submitted.artifact_id, replay: true });
  await expectError(api(socket, b, "task.submit", {
    goal_id: goal.goal_id, attempt_id: claim.attempt_id, markdown: "被覆盖的内容",
  }), "SUBMISSION_CONFLICT");
  await expectError(api(socket, b, "task.claim", { goal_id: goal.goal_id, step_id: sent.step_id }), "NOT_READY");

  const senderInbox = await api(socket, a, "inbox", { goal_id: goal.goal_id });
  expect(senderInbox.results).toHaveLength(1);
  expect(senderInbox.results[0]).toMatchObject({
    task_id: sent.task_id, artifact_id: submitted.artifact_id, from_name: "claude",
  });

  const artifact = await api(socket, a, "artifact.read", { artifact_id: submitted.artifact_id });
  expect(artifact.markdown).toBe(markdown);

  const show = await api(socket, a, "task.show", { goal_id: goal.goal_id, task_id: sent.task_id });
  expect(show.task.status).toBe("completed");
  expect(show.steps[0].status).toBe("submitted");
  expect(show.steps[0].attempts[0]).toMatchObject({ attempt_id: claim.attempt_id, status: "submitted" });

  await expectError(api(socket, c, "artifact.read", { artifact_id: submitted.artifact_id }), "NOT_A_MEMBER");
  await expectError(api(socket, c, "task.show", { goal_id: goal.goal_id, task_id: sent.task_id }), "NOT_A_MEMBER");
});

test("v1: 预绑定输入产物与跨 Goal 引用", async () => {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const a = await newContext(socket);
  const b = await newContext(socket);
  const goal = await api(socket, a, "goal.create", { title: "设计评审", name: "codex", key: "g1" });
  await api(socket, b, "goal.join", { goal_id: goal.goal_id, name: "claude" });

  const design = await api(socket, a, "artifact.put", { goal_id: goal.goal_id, markdown: "# 设计 v1" });
  const sent = await api(socket, a, "task.send", {
    goal_id: goal.goal_id, to: "claude", instruction: "审核设计", input_id: design.artifact_id, key: "t1",
  });
  const claim = await api(socket, b, "task.claim", { goal_id: goal.goal_id, step_id: sent.step_id });
  expect(claim.input_ids).toEqual([design.artifact_id]);
  const read = await api(socket, b, "artifact.read", { artifact_id: design.artifact_id });
  expect(read.markdown).toBe("# 设计 v1");

  const other = await api(socket, a, "goal.create", { title: "另一个 Goal", name: "codex", key: "g2" });
  await expectError(api(socket, a, "task.send", {
    goal_id: other.goal_id, to: "codex", instruction: "引用跨 Goal 产物", input_id: design.artifact_id, key: "t2",
  }), "UNKNOWN_ARTIFACT");
});

test("v1: 收件箱游标、增量事件、分页与等待", async () => {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const a = await newContext(socket);
  const b = await newContext(socket);
  const goal = await api(socket, a, "goal.create", { title: "游标", name: "codex", key: "g1" });
  await api(socket, b, "goal.join", { goal_id: goal.goal_id, name: "claude" });

  const initial = await api(socket, b, "inbox", { goal_id: goal.goal_id });
  expect(initial.cursor).toBe(0);

  const waiting = api(socket, b, "inbox", { goal_id: goal.goal_id, after: initial.cursor, wait: true, timeout_ms: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const first = await api(socket, a, "task.send", { goal_id: goal.goal_id, to: "claude", instruction: "任务一", key: "t1" });
  const changes = await waiting;
  expect(changes.changes).toHaveLength(1);
  expect(changes.changes[0]).toMatchObject({ kind: "ready", task_id: first.task_id, step_id: first.step_id });
  expect(changes.next_cursor).toBeGreaterThan(initial.cursor);

  // Old cursors stay readable and pagination only advances to the last returned row.
  const reread = await api(socket, b, "inbox", { goal_id: goal.goal_id, after: initial.cursor });
  expect(reread.changes).toHaveLength(1);
  await api(socket, a, "task.send", { goal_id: goal.goal_id, to: "claude", instruction: "任务二", key: "t2" });
  const page = await api(socket, b, "inbox", { goal_id: goal.goal_id, after: initial.cursor, limit: 1 });
  expect(page.changes).toHaveLength(1);
  expect(page.next_cursor).toBe(page.changes[0].seq);
  const rest = await api(socket, b, "inbox", { goal_id: goal.goal_id, after: page.next_cursor });
  expect(rest.changes).toHaveLength(1);
  expect(rest.next_cursor).toBe(rest.changes[0].seq);

  // Timeout returns an empty page and the original cursor.
  const empty = await api(socket, b, "inbox", {
    goal_id: goal.goal_id, after: rest.next_cursor, wait: true, timeout_ms: 100,
  });
  expect(empty.changes).toHaveLength(0);
  expect(empty.next_cursor).toBe(rest.next_cursor);

  // Submission produces a result event for the sender.
  const claim = await api(socket, b, "task.claim", { goal_id: goal.goal_id, step_id: first.step_id });
  const senderCursor = (await api(socket, a, "inbox", { goal_id: goal.goal_id })).cursor;
  await api(socket, b, "task.submit", { goal_id: goal.goal_id, attempt_id: claim.attempt_id, markdown: "# 结果" });
  const resultChanges = await api(socket, a, "inbox", { goal_id: goal.goal_id, after: senderCursor });
  expect(resultChanges.changes.some((change: any) => change.kind === "result")).toBe(true);
});

test("v1: 阻塞与恢复产生新 attempt", async () => {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const a = await newContext(socket);
  const b = await newContext(socket);
  const goal = await api(socket, a, "goal.create", { title: "阻塞", name: "codex", key: "g1" });
  await api(socket, b, "goal.join", { goal_id: goal.goal_id, name: "claude" });
  const sent = await api(socket, a, "task.send", { goal_id: goal.goal_id, to: "claude", instruction: "执行", key: "t1" });

  const claim = await api(socket, b, "task.claim", { goal_id: goal.goal_id, step_id: sent.step_id });
  const blocked = await api(socket, b, "task.block", {
    goal_id: goal.goal_id, attempt_id: claim.attempt_id, reason: "等待仓库权限",
  });
  expect(blocked.status).toBe("blocked");
  await expectError(api(socket, b, "task.submit", {
    goal_id: goal.goal_id, attempt_id: claim.attempt_id, markdown: "迟到的结果",
  }), "STALE_ATTEMPT");
  await expectError(api(socket, b, "task.claim", { goal_id: goal.goal_id, step_id: sent.step_id }), "NOT_READY");

  const show = await api(socket, a, "task.show", { goal_id: goal.goal_id, task_id: sent.task_id });
  expect(show.hint).toContain("等待仓库权限");

  const resumed = await api(socket, b, "task.resume", { goal_id: goal.goal_id, step_id: sent.step_id });
  expect(resumed.status).toBe("ready");
  const second = await api(socket, b, "task.claim", { goal_id: goal.goal_id, step_id: sent.step_id });
  expect(second.attempt_id).not.toBe(claim.attempt_id);
  const submitted = await api(socket, b, "task.submit", {
    goal_id: goal.goal_id, attempt_id: second.attempt_id, markdown: "# 恢复后完成",
  });
  expect(submitted.status).toBe("completed");
});

test("v1: 取消后旧尝试失效，重复取消收敛", async () => {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const a = await newContext(socket);
  const b = await newContext(socket);
  const c = await newContext(socket);
  const goal = await api(socket, a, "goal.create", { title: "取消", name: "codex", key: "g1" });
  await api(socket, b, "goal.join", { goal_id: goal.goal_id, name: "claude" });
  const sent = await api(socket, a, "task.send", { goal_id: goal.goal_id, to: "claude", instruction: "执行", key: "t1" });
  const claim = await api(socket, b, "task.claim", { goal_id: goal.goal_id, step_id: sent.step_id });

  await expectError(api(socket, c, "task.cancel", { goal_id: goal.goal_id, task_id: sent.task_id }), "NOT_A_MEMBER");
  const cancelled = await api(socket, a, "task.cancel", { goal_id: goal.goal_id, task_id: sent.task_id });
  expect(cancelled.status).toBe("cancelled");
  const replay = await api(socket, a, "task.cancel", { goal_id: goal.goal_id, task_id: sent.task_id });
  expect(replay).toMatchObject({ status: "cancelled", replay: true });
  await expectError(api(socket, b, "task.submit", {
    goal_id: goal.goal_id, attempt_id: claim.attempt_id, markdown: "取消后的提交",
  }), "STALE_ATTEMPT");
  await expectError(api(socket, b, "task.claim", { goal_id: goal.goal_id, step_id: sent.step_id }), "NOT_READY");
});

test("v1: 服务重启后任务、产物与游标保持有效", async () => {
  const home = tempHome();
  const first = await start(home);
  const socket = first.socketPath;
  const a = await newContext(socket);
  const b = await newContext(socket);
  const goal = await api(socket, a, "goal.create", { title: "重启", name: "codex", key: "g1" });
  await api(socket, b, "goal.join", { goal_id: goal.goal_id, name: "claude" });
  const sent = await api(socket, a, "task.send", { goal_id: goal.goal_id, to: "claude", instruction: "执行", key: "t1" });
  const claim = await api(socket, b, "task.claim", { goal_id: goal.goal_id, step_id: sent.step_id });
  const submitted = await api(socket, b, "task.submit", {
    goal_id: goal.goal_id, attempt_id: claim.attempt_id, markdown: "# 重启前完成",
  });
  const events = await api(socket, a, "inbox", { goal_id: goal.goal_id, after: 0 });
  // A claimed-but-unfinished attempt must be recoverable with the same ID after a restart.
  const pending = await api(socket, a, "task.send", { goal_id: goal.goal_id, to: "claude", instruction: "重启后进行中", key: "t2" });
  const pendingClaim = await api(socket, b, "task.claim", { goal_id: goal.goal_id, step_id: pending.step_id });

  await stop(first);
  const second = await start(home);

  const show = await api(second.socketPath, a, "task.show", { goal_id: goal.goal_id, task_id: sent.task_id });
  expect(show.task.status).toBe("completed");
  const artifact = await api(second.socketPath, a, "artifact.read", { artifact_id: submitted.artifact_id });
  expect(artifact.markdown).toBe("# 重启前完成");
  const reread = await api(second.socketPath, a, "inbox", { goal_id: goal.goal_id, after: 0 });
  expect(reread.changes).toEqual(events.changes);
  const replayClaim = await api(second.socketPath, b, "task.claim", { goal_id: goal.goal_id, step_id: pending.step_id });
  expect(replayClaim.attempt_id).toBe(pendingClaim.attempt_id);
  await expectError(api(second.socketPath, b, "task.claim", { goal_id: goal.goal_id, step_id: sent.step_id }), "NOT_READY");
});

test("v1: Git 引用产物、输入校验与缺失上下文", async () => {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const a = await newContext(socket);
  const goal = await api(socket, a, "goal.create", { title: "Git 引用", name: "codex", key: "g1" });

  const sha = "a".repeat(40);
  const artifact = await api(socket, a, "artifact.put", { goal_id: goal.goal_id, repo: "org/repo", commit_sha: sha });
  expect(artifact.kind).toBe("git_ref");
  const read = await api(socket, a, "artifact.read", { artifact_id: artifact.artifact_id });
  expect(read).toMatchObject({ kind: "git_ref", repo: "org/repo", commit_sha: sha, markdown: null });
  await expectError(
    api(socket, a, "artifact.put", { goal_id: goal.goal_id, repo: "org/repo", commit_sha: "abc" }),
    "INVALID_REQUEST",
  );
  await expectError(
    api(socket, a, "artifact.put", { goal_id: goal.goal_id, markdown: "x", repo: "org/repo", commit_sha: sha }),
    "INVALID_REQUEST",
  );
  await expectError(
    call("goal.create", { socket, payload: { title: "x", name: "a", key: "k" } }),
    "NO_CONTEXT",
  );
});

test("v1: 单实例锁与失效 socket 清理", async () => {
  const home = tempHome();
  const first = await start(home);
  const second = await startServer({ home });
  try {
    expect(first.alreadyRunning).toBe(false);
    expect(second.alreadyRunning).toBe(true);
    await call("goal.list", { socket: first.socketPath });
  } finally {
    await second.close();
  }

  await stop(first);
  // A dead PID plus a stale socket file must not block the next start.
  writeFileSync(path.join(home, "v1", "serve.pid"), "2147483646");
  writeFileSync(path.join(home, "v1", "weft.sock"), "");
  const third = await start(home);
  expect(third.alreadyRunning).toBe(false);
  await call("goal.list", { socket: third.socketPath });
});

test("v1: 关闭服务立即断开长轮询", async () => {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const a = await newContext(socket);
  const b = await newContext(socket);
  const goal = await api(socket, a, "goal.create", { title: "关闭", name: "codex", key: "g1" });
  await api(socket, b, "goal.join", { goal_id: goal.goal_id, name: "claude" });

  const pending = api(socket, b, "inbox", { goal_id: goal.goal_id, after: 0, wait: true, timeout_ms: 60_000 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const started = Date.now();
  await stop(server);
  expect(Date.now() - started).toBeLessThan(2_000);
  await expect(pending).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
});

test("v1 CLI: 两个独立上下文的真实进程闭环", async () => {
  const home = tempHome();
  const env = { ...process.env, HOME: home, WEFT_HOME: home };
  const cli = path.resolve("dist/src/cli.js");
  const serve = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(serve);
  const socketFile = path.join(home, "v1", "weft.sock");
  await waitForSocket(socketFile);
  try {
    const contextA = path.join(home, "contexts", "wmg-a");
    const contextB = path.join(home, "contexts", "wmg-b");
    const run = (args: string[], context: string) => JSON.parse(execFileSync(
      process.execPath, [cli, ...args],
      { env: { ...env, WEFT_CONTEXT: context }, encoding: "utf8" },
    ).trim());

    const created = run(["goal", "create", "登录功能", "--as", "codex", "--key", "g1", "--json"], contextA);
    const joined = run(["goal", "join", created.goal_id, "--as", "claude", "--json"], contextB);
    expect(joined.member_name).toBe("claude");

    const sent = run(["task", "send", "--to", "claude", "--text", "写登录方案", "--key", "t1", "--json"], contextA);
    const checkWait = (taskId: string, timeout: number) => spawnSync(
      process.execPath, [cli, "task", "wait", taskId, "--timeout", String(timeout), "--json"],
      { env: { ...env, WEFT_CONTEXT: contextA }, encoding: "utf8" },
    );
    const timedOut = checkWait(sent.task_id, 10);
    expect(timedOut.status).toBe(5);
    expect(JSON.parse(timedOut.stdout)).toMatchObject({ wait_status: "timeout", task: { status: "active" } });
    const waiting = promisify(execFile)(process.execPath, [cli, "task", "wait", sent.task_id, "--timeout", "5000", "--json"], {
      env: { ...env, WEFT_CONTEXT: contextA }, encoding: "utf8",
    });
    const inbox = run(["inbox", "--json"], contextB);
    expect(inbox.ready[0].step_id).toBe(sent.step_id);

    const claim = run(["task", "claim", sent.step_id, "--json"], contextB);
    const review = JSON.parse(execFileSync(
      process.execPath, [cli, "task", "submit", claim.attempt_id, "--file", "-", "--json"],
      { env: { ...env, WEFT_CONTEXT: contextB }, input: "# 登录方案\n实现与测试通过\n", encoding: "utf8" },
    ).trim());
    expect(review.status).toBe("completed");
    expect(JSON.parse((await waiting).stdout)).toMatchObject({
      wait_status: "completed", artifacts: [{ artifact_id: review.artifact_id }],
    });

    const senderInbox = run(["inbox", "--json"], contextA);
    expect(senderInbox.results[0]).toMatchObject({ task_id: sent.task_id, artifact_id: review.artifact_id });

    const text = execFileSync(
      process.execPath, [cli, "artifact", "read", review.artifact_id],
      { env: { ...env, WEFT_CONTEXT: contextA }, encoding: "utf8" },
    );
    expect(text).toContain("实现与测试通过");

    const next = run(["task", "send", "--to", "claude", "--text", "复核", "--key", "t2", "--json"], contextA);
    const nextClaim = run(["task", "claim", next.step_id, "--json"], contextB);
    run(["task", "block", nextClaim.attempt_id, "--reason", "等待权限", "--json"], contextB);
    const blocked = checkWait(next.task_id, 5000);
    expect(blocked.status).toBe(3);
    expect(JSON.parse(blocked.stdout)).toMatchObject({ wait_status: "blocked", steps: [{ reason: "等待权限" }] });

    // Context files are private to the user.
    expect(statSync(contextA).mode & 0o777).toBe(0o600);

    // Human-readable status answers identity, goal and pending counts.
    const humanStatus = execFileSync(
      process.execPath, [cli, "status"],
      { env: { ...env, WEFT_CONTEXT: contextA }, encoding: "utf8" },
    );
    expect(humanStatus).toContain("成员 codex");

    // Exit code 3 for identity/name conflicts.
    const contextC = path.join(home, "contexts", "wmg-c");
    let conflict: { status?: number; stdout?: string } | undefined;
    try {
      execFileSync(process.execPath, [cli, "goal", "join", created.goal_id, "--as", "codex", "--json"], {
        env: { ...env, WEFT_CONTEXT: contextC }, encoding: "utf8",
      });
    } catch (error) {
      conflict = error as { status?: number; stdout?: string };
    }
    expect(conflict?.status).toBe(3);
    expect(JSON.parse(String(conflict?.stdout)).error.code).toBe("NAME_IN_USE");

    // Exit code 2 for invalid declarations.
    let invalid: { status?: number; stdout?: string } | undefined;
    try {
      execFileSync(process.execPath, [cli, "task", "send", "--to", "claude", "--json"], {
        env: { ...env, WEFT_CONTEXT: contextA }, encoding: "utf8",
      });
    } catch (error) {
      invalid = error as { status?: number; stdout?: string };
    }
    expect(invalid?.status).toBe(2);
    expect(JSON.parse(String(invalid?.stdout)).error.code).toBe("INVALID_REQUEST");

    // Service offline: exit code 4 with a machine-readable error.
    let failure: { status?: number; stdout?: string } | undefined;
    try {
      execFileSync(process.execPath, [cli, "status", "--json"], {
        env: { ...env, WEFT_HOME: path.join(home, "elsewhere"), WEFT_CONTEXT: contextA },
        encoding: "utf8",
      });
    } catch (error) {
      failure = error as { status?: number; stdout?: string };
    }
    expect(failure?.status).toBe(4);
    expect(JSON.parse(String(failure?.stdout)).error.code).toBe("SERVICE_UNAVAILABLE");
  } finally {
    serve.kill("SIGTERM");
    await waitForExit(serve);
  }
});

test("v1 schema: 阶段①旧库的步骤表在原位升级为可空接收者", () => {
  const home = tempHome();
  const data = path.join(home, "v1");
  mkdirSync(data, { recursive: true });
  // Phase ① shape: no key/independent_of, NOT NULL receiver, no plan/title.
  const legacy = new DatabaseSync(path.join(data, "weft.sqlite"));
  legacy.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, creator_member_id TEXT NOT NULL,
      instruction TEXT NOT NULL, status TEXT NOT NULL, round INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, completed_at TEXT
    );
    CREATE TABLE steps (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      seq INTEGER NOT NULL,
      role TEXT NOT NULL DEFAULT 'task',
      assignee_member_id TEXT NOT NULL,
      status TEXT NOT NULL,
      instruction TEXT NOT NULL,
      decision INTEGER NOT NULL DEFAULT 0,
      on_reject TEXT,
      round INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      created_at TEXT NOT NULL,
      ready_at TEXT,
      updated_at TEXT NOT NULL
    );
    INSERT INTO tasks VALUES ('t1','g1','m1','做点事','active',0,'then',NULL);
    INSERT INTO steps VALUES ('s1','t1',1,'task','m1','running','执行中',0,NULL,0,NULL,'then','then','then');
  `);
  legacy.close();

  const db = openWeftDatabase(home);
  try {
    const columns = db.prepare("PRAGMA table_info(steps)").all() as unknown as Array<{ name: string; notnull: number }>;
    expect(Object.fromEntries(columns.map((entry) => [entry.name, Number(entry.notnull)]))).toMatchObject({
      assignee_member_id: 0, key: 0, independent_of: 0,
    });
    const indexes = (db.prepare("PRAGMA index_list(steps)").all() as unknown as Array<{ name: string }>)
      .map((entry) => entry.name);
    expect(indexes).toContain("steps_assignee_status");
    expect(indexes).toContain("steps_task_round");
    expect(db.prepare("SELECT task_id, assignee_member_id, status, instruction FROM steps WHERE id='s1'").get())
      .toMatchObject({ task_id: "t1", assignee_member_id: "m1", status: "running", instruction: "执行中" });
    db.prepare(`INSERT INTO steps (id, task_id, seq, role, assignee_member_id, status, instruction, created_at, updated_at)
      VALUES ('s2','t1',2,'review',NULL,'unassigned','等待指定成员','now','now')`).run();
    expect((db.prepare("SELECT assignee_member_id FROM steps WHERE id='s2'").get() as any).assignee_member_id).toBeNull();
    expect(Number((db.prepare("PRAGMA foreign_keys").get() as any).foreign_keys)).toBe(1);
  } finally {
    db.close();
  }

  // Opening again is a no-op, not a second rebuild.
  const reopened = openWeftDatabase(home);
  try {
    expect(Number((reopened.prepare("SELECT COUNT(*) AS n FROM steps").get() as any).n)).toBe(2);
  } finally {
    reopened.close();
  }
});

test("v1: 并发首次初始化同一上下文只产生一个身份", async () => {
  const home = tempHome();
  const server = await start(home);
  const file = path.join(home, "contexts", "race");
  const [first, second] = await Promise.all([
    ensureContext(file, server.socketPath),
    ensureContext(file, server.socketPath),
  ]);
  expect(first.data.context_id).toBe(second.data.context_id);
  expect(JSON.parse(readFileSync(file, "utf8")).context_id).toBe(first.data.context_id);
});

test("v1: 服务端跨分片解码请求中的多字节字符", async () => {
  const home = tempHome();
  const server = await start(home);
  const context = await newContext(server.socketPath);
  const request = Buffer.from(JSON.stringify({
    command: "goal.create",
    auth: authOf(context),
    payload: { title: "中文标题测试", name: "codex", key: "utf8-1" },
  }) + "\n");
  // Split inside the first three-byte character so neither read is valid UTF-8.
  const split = request.indexOf(Buffer.from("中")) + 1;
  const response = await new Promise<string>((resolve, reject) => {
    const socket = net.connect(server.socketPath, () => {
      socket.write(request.subarray(0, split));
      setTimeout(() => socket.write(request.subarray(split)), 20);
    });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
  const parsed = JSON.parse(response.trim());
  expect(parsed.ok).toBe(true);
  expect(parsed.result.title).toBe("中文标题测试");
});

test("v1: 客户端跨分片解码服务端响应中的多字节字符", async () => {
  const home = tempHome();
  const socketFile = path.join(home, "mock.sock");
  const payload = Buffer.from(JSON.stringify({
    ok: true,
    result: { title: "服务端中文响应" },
  }) + "\n");
  const split = payload.indexOf(Buffer.from("服")) + 1;
  const mock = net.createServer((connection) => {
    connection.once("data", () => {
      connection.write(payload.subarray(0, split));
      setTimeout(() => {
        connection.write(payload.subarray(split));
        connection.end();
      }, 20);
    });
    connection.on("error", () => {});
  });
  await new Promise<void>((resolve) => mock.listen(socketFile, resolve));
  try {
    const result = await call("anything", { socket: socketFile });
    expect((result as { title: string }).title).toBe("服务端中文响应");
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
  }
});
