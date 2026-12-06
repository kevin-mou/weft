import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { call } from "../../src/v1/client.js";
import { writeContext } from "../../src/v1/context.js";
import { startServer, type ServerHandle } from "../../src/v1/server.js";
import { createUiServer, type UiHandle } from "../../src/v1/ui.js";

const homes: string[] = [];
const servers: ServerHandle[] = [];
const uis: UiHandle[] = [];

function tempHome(): string {
  const home = mkdtempSync(path.join(os.tmpdir(), "weft-ui-"));
  homes.push(home);
  return home;
}

async function start(home: string): Promise<ServerHandle> {
  const handle = await startServer({ home });
  servers.push(handle);
  return handle;
}

afterEach(async () => {
  for (const ui of uis.splice(0)) await ui.close().catch(() => {});
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

type Context = { context_id: string; credential: string };

async function newContext(socket: string): Promise<Context> {
  return (await call("context.create", { socket })) as Context;
}

async function api(socket: string, context: Context, command: string, payload: object = {}): Promise<any> {
  return await call(command, { socket, auth: { context_id: context.context_id, credential: context.credential }, payload });
}

async function get(ui: UiHandle, route: string, token = ui.token): Promise<{ status: number; body: any }> {
  const response = await fetch(`http://127.0.0.1:${ui.port}${route}`, {
    headers: { "x-weft-token": token },
  });
  const text = await response.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

async function fixture() {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const codex = await newContext(socket);
  const claude = await newContext(socket);
  const dave = await newContext(socket);
  const goal = await api(socket, codex, "goal.create", { title: "UI 观察目标", name: "codex", key: "g1" });
  await api(socket, claude, "goal.join", { goal_id: goal.goal_id, name: "claude", session_id: "claude-session-1" });
  const sent = await api(socket, codex, "task.send", {
    goal_id: goal.goal_id, to: "claude", instruction: "写一段结果", key: "t1",
  });
  const claim = await api(socket, claude, "task.claim", { goal_id: goal.goal_id, step_id: sent.step_id });
  await api(socket, claude, "task.submit", {
    goal_id: goal.goal_id, attempt_id: claim.attempt_id, markdown: "# 结果\n完成",
  });
  const codexFile = path.join(home, "codex.context");
  writeContext(codexFile, { version: 1, ...codex, current_goal_id: goal.goal_id });
  const daveFile = path.join(home, "dave.context");
  writeContext(daveFile, { version: 1, ...dave, current_goal_id: goal.goal_id });
  return { home, socket, goalId: goal.goal_id as string, taskId: sent.task_id as string, codexFile, daveFile };
}

test("v1 ui: 只读 API 提供 goals、成员、任务与事件", async () => {
  const f = await fixture();
  const ui = await createUiServer({ contextPath: f.codexFile, socket: f.socket });
  uis.push(ui);

  const page = await fetch(`http://127.0.0.1:${ui.port}/`);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("Weft 观察台");

  expect((await get(ui, "/api/goals", "wrong-token")).status).toBe(401);
  const goals = await get(ui, "/api/goals");
  expect(goals.status).toBe(200);
  expect(goals.body.goals).toEqual([{
    goal_id: f.goalId, title: "UI 观察目标", joined: true, member_name: "codex",
  }]);

  const members = await get(ui, `/api/goals/${f.goalId}/members`);
  expect(members.status).toBe(200);
  expect(members.body.viewer).toMatchObject({ name: "codex" });
  expect(members.body.members.map((entry: any) => entry.name).sort()).toEqual(["claude", "codex"]);
  expect(members.body.members.find((entry: any) => entry.name === "codex")).toMatchObject({ creator: true, session_id: null });
  expect(members.body.members.find((entry: any) => entry.name === "claude")).toMatchObject({
    creator: false, session_id: "claude-session-1",
  });

  const tasks = await get(ui, `/api/goals/${f.goalId}/tasks`);
  expect(tasks.status).toBe(200);
  expect(tasks.body.tasks).toHaveLength(1);
  expect(tasks.body.tasks[0]).toMatchObject({
    task_id: f.taskId, status: "completed", sender: "codex",
    steps: [{ status: "submitted", assignee: "claude", decision: false }],
  });

  const events = await get(ui, `/api/goals/${f.goalId}/events`);
  expect(events.status).toBe(200);
  expect(events.body.events.some((event: any) => event.kind === "ready" && event.recipient.name === "claude")).toBe(true);
  expect(events.body.events.some((event: any) => event.kind === "result" && event.recipient.name === "codex")).toBe(true);
  expect(events.body.next_cursor).toBeGreaterThan(0);
  const after = await get(ui, `/api/goals/${f.goalId}/events?after=${events.body.next_cursor}`);
  expect(after.body.events).toEqual([]);

  const detail = await get(ui, `/api/goals/${f.goalId}/tasks/${f.taskId}`);
  expect(detail.status).toBe(200);
  expect(detail.body.task.status).toBe("completed");
  expect(detail.body.steps[0].attempts[0].status).toBe("submitted");
  expect(detail.body.artifacts).toHaveLength(1);

  expect((await get(ui, "/api/unknown")).status).toBe(400);
});

test("v1 ui: 非成员只能看到 Goal 列表，读取明细被拒绝", async () => {
  const f = await fixture();
  const ui = await createUiServer({ contextPath: f.daveFile, socket: f.socket });
  uis.push(ui);

  const goals = await get(ui, "/api/goals");
  expect(goals.body.goals).toEqual([{
    goal_id: f.goalId, title: "UI 观察目标", joined: false, member_name: null,
  }]);

  const members = await get(ui, `/api/goals/${f.goalId}/members`);
  expect(members.status).toBe(403);
  expect(members.body.error.code).toBe("NOT_A_MEMBER");
  const tasks = await get(ui, `/api/goals/${f.goalId}/tasks`);
  expect(tasks.status).toBe(403);
  const events = await get(ui, `/api/goals/${f.goalId}/events`);
  expect(events.status).toBe(403);
});

test("v1 ui: 未初始化的上下文给出明确错误", async () => {
  const f = await fixture();
  await expect(createUiServer({ contextPath: path.join(f.home, "missing.context") }))
    .rejects.toMatchObject({ code: "NO_CONTEXT" });
});
