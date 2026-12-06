import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { call } from "../../src/v1/client.js";
import { startServer, type ServerHandle } from "../../src/v1/server.js";

const homes: string[] = [];
const servers: ServerHandle[] = [];

function tempHome() {
  const home = mkdtempSync(path.join(os.tmpdir(), "weft-v1-flow-"));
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

async function expectError(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ code });
}

const PLAN4 = {
  title: "登录功能",
  steps: [
    { id: "design", role: "author", to: "codex", instruction: "提交设计稿" },
    {
      id: "review", role: "reviewer", to: "claude", inputs: ["design"], decision: true,
      onReject: "design", independentOf: "design", instruction: "审核设计稿",
    },
    { id: "implement", role: "implementer", to: "qoder", inputs: ["design", "review"], instruction: "实现已批准版本" },
    {
      id: "accept", role: "acceptor", to: "codex", inputs: ["design", "implement"], decision: true,
      onReject: "implement", instruction: "按设计验收实现",
    },
  ],
};

const PLAN2 = {
  title: "实现与审核",
  steps: [
    { id: "implement", role: "implementer", to: "claude", instruction: "实现功能" },
    {
      id: "review", role: "reviewer", to: "codex", inputs: ["implement"], decision: true,
      onReject: "implement", independentOf: "implement", instruction: "审核实现",
    },
  ],
};

async function setupGoal(socket: string, names: string[]) {
  const contexts: Record<string, Context> = {};
  for (const name of names) contexts[name] = await newContext(socket);
  const creator = names[0];
  const goal = await api(socket, contexts[creator], "goal.create", { title: "测试目标", name: creator, key: "g1" });
  for (const name of names.slice(1)) {
    await api(socket, contexts[name], "goal.join", { goal_id: goal.goal_id, name });
  }
  return { goalId: goal.goal_id as string, contexts };
}

async function show(socket: string, viewer: Context, goalId: string, taskId: string) {
  return await api(socket, viewer, "task.show", { goal_id: goalId, task_id: taskId });
}

function stepOf(task: any, key: string, round: number) {
  const step = task.steps.find((entry: any) => entry.key === key && entry.round === round);
  if (!step) throw new Error(`missing step ${key} R${round}`);
  return step;
}

async function submitStep(
  socket: string, context: Context, goalId: string, stepId: string,
  markdown: string, decision?: "approve" | "changes_requested",
) {
  const claim = await api(socket, context, "task.claim", { goal_id: goalId, step_id: stepId });
  return await api(socket, context, "task.submit", {
    goal_id: goalId, attempt_id: claim.attempt_id, markdown,
    ...(decision && { decision }),
  });
}

test("v1 阶段②: 四步计划 A→B→C→A 完成一轮", async () => {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const { goalId, contexts } = await setupGoal(socket, ["codex", "claude", "qoder"]);
  const codex = contexts.codex;
  const claude = contexts.claude;
  const qoder = contexts.qoder;

  const created = await api(socket, codex, "task.create", { goal_id: goalId, plan: PLAN4, key: "p1" });
  expect(created.steps.map((step: any) => step.status)).toEqual(["ready", "pending", "pending", "pending"]);

  // design (codex)
  const designRun = await submitStep(socket, codex, goalId, created.ready_step_id, "# 设计 v1");
  expect(designRun.status).toBe("active");

  let task = await show(socket, codex, goalId, created.task_id);
  const reviewStep = stepOf(task, "review", 0);
  expect(reviewStep.status).toBe("ready");
  const reviewClaim = await api(socket, claude, "task.claim", { goal_id: goalId, step_id: reviewStep.step_id });
  expect(reviewClaim.input_ids).toEqual([designRun.artifact_id]);

  const reviewRun = await submitStep(socket, claude, goalId, reviewStep.step_id, "# 审核通过", "approve");
  expect(reviewRun.status).toBe("active");

  task = await show(socket, codex, goalId, created.task_id);
  const implementStep = stepOf(task, "implement", 0);
  expect(implementStep.status).toBe("ready");
  const implementClaim = await api(socket, qoder, "task.claim", { goal_id: goalId, step_id: implementStep.step_id });
  expect([...implementClaim.input_ids].sort()).toEqual([designRun.artifact_id, reviewRun.artifact_id].sort());

  const implementRun = await submitStep(socket, qoder, goalId, implementStep.step_id, "# 实现 v1");
  expect(implementRun.status).toBe("active");

  task = await show(socket, codex, goalId, created.task_id);
  const acceptStep = stepOf(task, "accept", 0);
  expect(acceptStep.status).toBe("ready");
  const acceptClaim = await api(socket, codex, "task.claim", { goal_id: goalId, step_id: acceptStep.step_id });
  expect([...acceptClaim.input_ids].sort()).toEqual([designRun.artifact_id, implementRun.artifact_id].sort());

  const acceptRun = await submitStep(socket, codex, goalId, acceptStep.step_id, "# 验收通过", "approve");
  expect(acceptRun.status).toBe("completed");
  task = await show(socket, codex, goalId, created.task_id);
  expect(task.task.status).toBe("completed");
  await expectError(api(socket, codex, "task.claim", { goal_id: goalId, step_id: acceptStep.step_id }), "NOT_READY");

  // Replaying the final decision returns the historical receipt without advancing again.
  const replay = await api(socket, codex, "task.submit", {
    goal_id: goalId, attempt_id: acceptClaim.attempt_id, markdown: "# 验收通过", decision: "approve",
  });
  expect(replay).toMatchObject({ artifact_id: acceptRun.artifact_id, status: "completed", replay: true });
});

test("v1 阶段②: 审核退回、并发重开与按意见返工", async () => {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const { goalId, contexts } = await setupGoal(socket, ["codex", "claude", "qoder"]);
  const codex = contexts.codex;
  const claude = contexts.claude;
  const qoder = contexts.qoder;

  const created = await api(socket, codex, "task.create", { goal_id: goalId, plan: PLAN4, key: "p1" });
  const designRun = await submitStep(socket, codex, goalId, created.ready_step_id, "# 设计 v1");
  let task = await show(socket, codex, goalId, created.task_id);
  const reviewStep = stepOf(task, "review", 0);
  const cursor = (await api(socket, codex, "inbox", { goal_id: goalId })).cursor;
  const opinion = "# 退回意见\n请补充登录细节";
  const reviewRun = await submitStep(socket, claude, goalId, reviewStep.step_id, opinion, "changes_requested");
  expect(reviewRun.status).toBe("blocked");

  // Later steps stay locked while blocked; only the decision step has a record.
  task = await show(socket, codex, goalId, created.task_id);
  expect(stepOf(task, "implement", 0).status).toBe("pending");
  expect(task.hint).toContain("--round 0");
  const reviewAttemptId = stepOf(task, "review", 0).attempts[0].attempt_id;
  await expectError(api(socket, qoder, "task.claim", { goal_id: goalId, step_id: stepOf(task, "implement", 0).step_id }), "NOT_READY");

  const events = await api(socket, codex, "inbox", { goal_id: goalId, after: cursor });
  const blockedEvent = events.changes.find((change: any) => change.kind === "blocked");
  expect(blockedEvent).toMatchObject({ round: 0, artifact_id: reviewRun.artifact_id, task_id: created.task_id });

  // Only the initiator may reopen a rejected round.
  await expectError(api(socket, claude, "task.retry", { goal_id: goalId, task_id: created.task_id, round: 0 }), "NOT_A_MEMBER");
  await expectError(api(socket, qoder, "task.retry", { goal_id: goalId, task_id: created.task_id, round: 0 }), "NOT_A_MEMBER");

  // Concurrent retries converge on one successor round.
  const [firstRetry, secondRetry] = await Promise.all([
    api(socket, codex, "task.retry", { goal_id: goalId, task_id: created.task_id, round: 0 }),
    api(socket, codex, "task.retry", { goal_id: goalId, task_id: created.task_id, round: 0 }),
  ]);
  expect(firstRetry.round).toBe(1);
  expect(secondRetry.round).toBe(1);
  expect(secondRetry.step_id).toBe(firstRetry.step_id);

  task = await show(socket, codex, goalId, created.task_id);
  expect(task.task.round).toBe(1);
  expect(stepOf(task, "implement", 0).status).toBe("cancelled");
  expect(stepOf(task, "accept", 0).status).toBe("cancelled");
  const designRound1 = stepOf(task, "design", 1);
  expect(designRound1.status).toBe("ready");
  expect(designRound1.input_ids.sort()).toEqual([designRun.artifact_id, reviewRun.artifact_id].sort());

  // Replaying the rejected submission (by its original submitter) returns the
  // receipt but never advances state.
  const replay = await api(socket, claude, "task.submit", {
    goal_id: goalId, attempt_id: reviewAttemptId, markdown: opinion, decision: "changes_requested",
  });
  expect(replay.replay).toBe(true);
  task = await show(socket, codex, goalId, created.task_id);
  expect(task.task.round).toBe(1);
  expect(task.steps.filter((step: any) => step.key === "design" && step.round === 1)).toHaveLength(1);
  // Steps from the rejected round can no longer be claimed.
  await expectError(api(socket, qoder, "task.claim", {
    goal_id: goalId, step_id: stepOf(task, "implement", 0).step_id,
  }), "NOT_READY");

  // Rework uses the rejected version plus the opinion; re-approval moves C forward.
  const design2 = await submitStep(socket, codex, goalId, designRound1.step_id, "# 设计 v2");
  task = await show(socket, codex, goalId, created.task_id);
  const reviewRound1 = stepOf(task, "review", 1);
  const reviewClaim = await api(socket, claude, "task.claim", { goal_id: goalId, step_id: reviewRound1.step_id });
  expect(reviewClaim.input_ids).toEqual([design2.artifact_id]);
  const review2 = await submitStep(socket, claude, goalId, reviewRound1.step_id, "# 审核通过 v2", "approve");
  task = await show(socket, codex, goalId, created.task_id);
  const implementRound1 = stepOf(task, "implement", 1);
  const implementClaim = await api(socket, qoder, "task.claim", { goal_id: goalId, step_id: implementRound1.step_id });
  expect([...implementClaim.input_ids].sort()).toEqual([design2.artifact_id, review2.artifact_id].sort());
  await submitStep(socket, qoder, goalId, implementRound1.step_id, "# 实现 v2");
  task = await show(socket, codex, goalId, created.task_id);
  const acceptRun = await submitStep(socket, codex, goalId, stepOf(task, "accept", 1).step_id, "# 验收通过", "approve");
  expect(acceptRun.status).toBe("completed");
});

test("v1 阶段②: 验收退回实现时沿用已批准设计与审核的原版本", async () => {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const { goalId, contexts } = await setupGoal(socket, ["codex", "claude", "qoder"]);
  const codex = contexts.codex;
  const claude = contexts.claude;
  const qoder = contexts.qoder;

  const created = await api(socket, codex, "task.create", { goal_id: goalId, plan: PLAN4, key: "p1" });
  const designRun = await submitStep(socket, codex, goalId, created.ready_step_id, "# 设计 v1");
  let task = await show(socket, codex, goalId, created.task_id);
  const reviewRun = await submitStep(socket, claude, goalId, stepOf(task, "review", 0).step_id, "# 审核通过", "approve");
  task = await show(socket, codex, goalId, created.task_id);
  const implementRun = await submitStep(socket, qoder, goalId, stepOf(task, "implement", 0).step_id, "# 实现 v1");
  task = await show(socket, codex, goalId, created.task_id);
  const opinion = "# 验收退回\n实现与设计不符";
  const acceptRun = await submitStep(socket, codex, goalId, stepOf(task, "accept", 0).step_id, opinion, "changes_requested");
  expect(acceptRun.status).toBe("blocked");

  const retry = await api(socket, codex, "task.retry", { goal_id: goalId, task_id: created.task_id, round: 0 });
  expect(retry.rework_from).toBe("implement");
  task = await show(socket, codex, goalId, created.task_id);
  expect(task.steps.filter((step: any) => step.round === 1).map((step: any) => step.key)).toEqual(["implement", "accept"]);
  const implementRound1 = stepOf(task, "implement", 1);
  expect(implementRound1.input_ids.sort()).toEqual([
    designRun.artifact_id, reviewRun.artifact_id, implementRun.artifact_id, acceptRun.artifact_id,
  ].sort());
  // The approved design and its review keep their original version IDs.
  expect(implementRound1.input_ids).toContain(designRun.artifact_id);
  expect(implementRound1.input_ids).toContain(reviewRun.artifact_id);

  const implementClaim = await api(socket, qoder, "task.claim", { goal_id: goalId, step_id: implementRound1.step_id });
  expect(implementClaim.input_ids.sort()).toEqual(implementRound1.input_ids.sort());
  const implement2 = await submitStep(socket, qoder, goalId, implementRound1.step_id, "# 实现 v2");
  task = await show(socket, codex, goalId, created.task_id);
  const acceptRound1 = stepOf(task, "accept", 1);
  const acceptClaim = await api(socket, codex, "task.claim", { goal_id: goalId, step_id: acceptRound1.step_id });
  expect([...acceptClaim.input_ids].sort()).toEqual([designRun.artifact_id, implement2.artifact_id].sort());
  const final = await submitStep(socket, codex, goalId, acceptRound1.step_id, "# 验收通过", "approve");
  expect(final.status).toBe("completed");
});

test("v1 阶段②: 决定校验与计划冻结规则", async () => {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const { goalId, contexts } = await setupGoal(socket, ["codex", "claude"]);
  const codex = contexts.codex;
  const claude = contexts.claude;

  const created = await api(socket, codex, "task.create", { goal_id: goalId, plan: PLAN2, key: "p1" });
  const replayCreate = await api(socket, codex, "task.create", { goal_id: goalId, plan: PLAN2, key: "p1" });
  expect(replayCreate.task_id).toBe(created.task_id);
  await expectError(api(socket, codex, "task.create", {
    goal_id: goalId, key: "p1",
    plan: { title: "另一个计划", steps: [{ id: "only", to: "claude", instruction: "x" }] },
  }), "KEY_CONFLICT");

  const claim = await api(socket, claude, "task.claim", { goal_id: goalId, step_id: created.ready_step_id });
  await expectError(api(socket, claude, "task.submit", {
    goal_id: goalId, attempt_id: claim.attempt_id, markdown: "# 越权决定", decision: "approve",
  }), "INVALID_REQUEST");
  const implementRun = await api(socket, claude, "task.submit", {
    goal_id: goalId, attempt_id: claim.attempt_id, markdown: "# 实现 v1",
  });
  expect(implementRun.status).toBe("active");

  let task = await show(socket, codex, goalId, created.task_id);
  const reviewStep = stepOf(task, "review", 0);
  const reviewClaim = await api(socket, codex, "task.claim", { goal_id: goalId, step_id: reviewStep.step_id });
  await expectError(api(socket, codex, "task.submit", {
    goal_id: goalId, attempt_id: reviewClaim.attempt_id, markdown: "# 缺少决定",
  }), "INVALID_REQUEST");
  await expectError(api(socket, codex, "task.submit", {
    goal_id: goalId, attempt_id: reviewClaim.attempt_id, markdown: "# 决定无效", decision: "maybe",
  }), "INVALID_REQUEST");
  const approved = await api(socket, codex, "task.submit", {
    goal_id: goalId, attempt_id: reviewClaim.attempt_id, markdown: "# 通过", decision: "approve",
  });
  expect(approved.status).toBe("completed");

  const invalid = async (plan: unknown) =>
    await expectError(api(socket, codex, "task.create", { goal_id: goalId, plan, key: `k-${Math.random()}` }), "INVALID_REQUEST");
  await invalid({ title: "重复键", steps: [{ id: "a", to: "claude", instruction: "x" }, { id: "a", to: "codex", instruction: "y" }] });
  await invalid({ title: "未知输入", steps: [{ id: "a", to: "claude", instruction: "x", inputs: ["later"] }, { id: "later", to: "codex", instruction: "y" }] });
  await invalid({ title: "缺 onReject", steps: [{ id: "a", to: "claude", instruction: "x" }, { id: "b", to: "codex", decision: true, inputs: ["a"], instruction: "y" }] });
  await invalid({ title: "普通步骤带 onReject", steps: [{ id: "a", to: "claude", instruction: "x" }, { id: "b", to: "codex", onReject: "a", instruction: "y" }] });
  await invalid({ title: "独立字段不在输入中", steps: [{ id: "a", to: "claude", instruction: "x" }, { id: "b", to: "codex", decision: true, onReject: "a", inputs: ["a"], independentOf: "b", instruction: "y" }] });
  await invalid({ title: "审核者即作者", steps: [{ id: "a", to: "codex", instruction: "x" }, { id: "b", to: "codex", decision: true, onReject: "a", inputs: ["a"], independentOf: "a", instruction: "y" }] });
  await invalid({ title: "接收者未加入", steps: [{ id: "a", to: "nobody", instruction: "x" }] });
});

test("v1 阶段②: 第三方发起、冻结设计与跨轮审阅", async () => {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const { goalId, contexts } = await setupGoal(socket, ["codex", "claude", "gpt"]);
  const codex = contexts.codex;
  const claude = contexts.claude;
  const gpt = contexts.gpt;

  const design = await api(socket, codex, "artifact.put", { goal_id: goalId, markdown: "# 已批准设计 v1" });
  const plan = {
    title: "Weft 阶段①实现与评审",
    steps: [
      {
        id: "implement", role: "implementer", to: "claude",
        instruction: `按设计版本 ${design.artifact_id} 实现。交付时注明该设计 ID、代码版本与测试结果。`,
      },
      {
        id: "review", role: "reviewer", to: "gpt", inputs: ["implement"], decision: true,
        onReject: "implement", independentOf: "implement",
        instruction: `对照设计版本 ${design.artifact_id} 审核本轮交付的代码与测试，提交决定和意见。`,
      },
    ],
  };
  const created = await api(socket, codex, "task.create", { goal_id: goalId, plan, key: "p1" });
  // Uploading a newer design after the freeze must not change the frozen plan.
  const newer = await api(socket, codex, "artifact.put", { goal_id: goalId, markdown: "# 设计 v2（冻结后上传）" });
  expect(newer.artifact_id).not.toBe(design.artifact_id);

  const implement1 = await submitStep(socket, claude, goalId, created.ready_step_id, "# 实现 v1，依据 " + design.artifact_id);
  let task = await show(socket, codex, goalId, created.task_id);
  const reviewRun1 = await submitStep(socket, gpt, goalId, stepOf(task, "review", 0).step_id, "# 退回：请补充测试", "changes_requested");

  await expectError(api(socket, claude, "task.retry", { goal_id: goalId, task_id: created.task_id, round: 0 }), "NOT_A_MEMBER");
  const retry = await api(socket, codex, "task.retry", { goal_id: goalId, task_id: created.task_id, round: 0 });
  expect(retry.round).toBe(1);

  task = await show(socket, codex, goalId, created.task_id);
  expect(stepOf(task, "implement", 1).instruction).toContain(design.artifact_id);
  expect(stepOf(task, "implement", 1).instruction).toBe(stepOf(task, "implement", 0).instruction);
  const implementClaim = await api(socket, claude, "task.claim", { goal_id: goalId, step_id: stepOf(task, "implement", 1).step_id });
  expect([...implementClaim.input_ids].sort()).toEqual([implement1.artifact_id, reviewRun1.artifact_id].sort());

  const implement2 = await submitStep(socket, claude, goalId, stepOf(task, "implement", 1).step_id, "# 实现 v2，依据 " + design.artifact_id);
  task = await show(socket, codex, goalId, created.task_id);
  const reviewClaim = await api(socket, gpt, "task.claim", { goal_id: goalId, step_id: stepOf(task, "review", 1).step_id });
  expect(reviewClaim.input_ids).toEqual([implement2.artifact_id]);
  const approved = await submitStep(socket, gpt, goalId, stepOf(task, "review", 1).step_id, "# 通过 v2", "approve");
  expect(approved.status).toBe("completed");
});

test("v1 阶段②: 返工步骤阻塞恢复后保留被拒版本与审核意见", async () => {
  const home = tempHome();
  const server = await start(home);
  const socket = server.socketPath;
  const { goalId, contexts } = await setupGoal(socket, ["codex", "claude"]);
  const { codex, claude } = contexts;

  const created = await api(socket, codex, "task.create", { goal_id: goalId, plan: PLAN2, key: "p-rework" });
  const implement1 = await submitStep(socket, claude, goalId, created.ready_step_id, "# 实现 v1");
  let task = await show(socket, codex, goalId, created.task_id);
  const review1 = await submitStep(socket, codex, goalId, stepOf(task, "review", 0).step_id, "# 退回：补测试", "changes_requested");
  await api(socket, codex, "task.retry", { goal_id: goalId, task_id: created.task_id, round: 0 });

  task = await show(socket, codex, goalId, created.task_id);
  const rework = stepOf(task, "implement", 1);
  const expected = [implement1.artifact_id, review1.artifact_id].sort();
  expect([...rework.input_ids].sort()).toEqual(expected);

  const claim = await api(socket, claude, "task.claim", { goal_id: goalId, step_id: rework.step_id });
  expect([...claim.input_ids].sort()).toEqual(expected);
  await api(socket, claude, "task.block", { goal_id: goalId, attempt_id: claim.attempt_id, reason: "等待测试环境" });
  await api(socket, claude, "task.resume", { goal_id: goalId, step_id: rework.step_id });

  // Resuming must not shrink the fixed rework inputs back to the plan's own list.
  const again = await api(socket, claude, "task.claim", { goal_id: goalId, step_id: rework.step_id });
  expect([...again.input_ids].sort()).toEqual(expected);
  task = await show(socket, codex, goalId, created.task_id);
  expect([...stepOf(task, "implement", 1).input_ids].sort()).toEqual(expected);
});

test("v1 阶段②: 三轮退回后重放通知不产生第 4 轮", async () => {
  const home = tempHome();
  const first = await start(home);
  const socket = first.socketPath;
  const { goalId, contexts } = await setupGoal(socket, ["codex", "claude"]);
  const codex = contexts.codex;
  const claude = contexts.claude;

  const created = await api(socket, codex, "task.create", { goal_id: goalId, plan: PLAN2, key: "p1" });
  for (let round = 0; round < 3; round++) {
    if (round > 0) {
      const retry = await api(socket, codex, "task.retry", { goal_id: goalId, task_id: created.task_id, round: round - 1 });
      expect(retry.round).toBe(round);
    }
    let task = await show(socket, codex, goalId, created.task_id);
    await submitStep(socket, claude, goalId, stepOf(task, "implement", round).step_id, `# 实现 R${round}`);
    task = await show(socket, codex, goalId, created.task_id);
    const review = await submitStep(socket, codex, goalId, stepOf(task, "review", round).step_id, `# 退回 R${round}`, "changes_requested");
    expect(review.status).toBe("blocked");
  }

  let task = await show(socket, codex, goalId, created.task_id);
  expect(task.task.round).toBe(2);
  expect(task.task.status).toBe("blocked");
  expect(task.steps.filter((step: any) => step.round === 3)).toHaveLength(0);

  // Restarting and replaying the notification stream must not create round 4.
  await stop(first);
  const second = await start(home);
  const reread = await api(second.socketPath, codex, "inbox", { goal_id: goalId, after: 0 });
  expect(reread.changes.filter((change: any) => change.round === 3)).toHaveLength(0);
  task = await show(second.socketPath, codex, goalId, created.task_id);
  expect(task.task.round).toBe(2);
  expect(task.task.status).toBe("blocked");
  expect(task.steps.filter((step: any) => step.round === 3)).toHaveLength(0);
  // The cap is the caller's policy: the service only advances on an explicit retry.
  await expectError(api(second.socketPath, codex, "task.retry", {
    goal_id: goalId, task_id: created.task_id, round: 3,
  }), "INVALID_REQUEST");
});

test("v1 阶段②: 重启后 blocked 轮次与通知不被重放推进", async () => {
  const home = tempHome();
  const first = await start(home);
  const socket = first.socketPath;
  const { goalId, contexts } = await setupGoal(socket, ["codex", "claude"]);
  const codex = contexts.codex;
  const claude = contexts.claude;

  const created = await api(socket, codex, "task.create", { goal_id: goalId, plan: PLAN2, key: "p1" });
  await submitStep(socket, claude, goalId, created.ready_step_id, "# 实现 v1");
  let task = await show(socket, codex, goalId, created.task_id);
  await submitStep(socket, codex, goalId, stepOf(task, "review", 0).step_id, "# 退回", "changes_requested");
  task = await show(socket, codex, goalId, created.task_id);
  const cursor = (await api(socket, codex, "inbox", { goal_id: goalId })).cursor;
  const stepsBefore = task.steps.length;

  await stop(first);
  const second = await start(home);

  const reread = await api(second.socketPath, codex, "inbox", { goal_id: goalId, after: 0 });
  expect(reread.changes.some((change: any) => change.kind === "blocked" && change.round === 0)).toBe(true);
  const snapshot = await api(second.socketPath, codex, "inbox", { goal_id: goalId });
  expect(snapshot.cursor).toBeGreaterThanOrEqual(cursor);
  task = await show(second.socketPath, codex, goalId, created.task_id);
  expect(task.task.status).toBe("blocked");
  expect(task.task.round).toBe(0);
  expect(task.steps).toHaveLength(stepsBefore);
  expect(task.steps.some((step: any) => step.round === 1)).toBe(false);

  // Nothing advances on replay; only an explicit retry opens the next round.
  const retry = await api(second.socketPath, codex, "task.retry", { goal_id: goalId, task_id: created.task_id, round: 0 });
  expect(retry.round).toBe(1);
  // Repeating the retry converges on the same successor round.
  const replayRetry = await api(second.socketPath, codex, "task.retry", { goal_id: goalId, task_id: created.task_id, round: 0 });
  expect(replayRetry).toMatchObject({ round: 1, step_id: retry.step_id, replay: true });
  // The task is active now; it cannot be reopened again.
  await expectError(api(second.socketPath, codex, "task.retry", { goal_id: goalId, task_id: created.task_id, round: 1 }), "INVALID_REQUEST");
});
