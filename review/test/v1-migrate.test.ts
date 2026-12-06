import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test } from "vitest";
import { Goals } from "../../src/goals/store.js";
import { call } from "../../src/v1/client.js";
import { migrateLegacy } from "../../src/v1/migrate.js";
import { startServer, type ServerHandle } from "../../src/v1/server.js";

const directories: string[] = [];
const servers: ServerHandle[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

async function start(home: string): Promise<ServerHandle> {
  const handle = await startServer({ home });
  servers.push(handle);
  return handle;
}

async function stop(handle: ServerHandle): Promise<void> {
  const index = servers.indexOf(handle);
  if (index >= 0) servers.splice(index, 1);
  await handle.close();
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Context = { context_id: string; credential: string };

async function newContext(socket: string): Promise<Context> {
  return (await call("context.create", { socket })) as Context;
}

async function api(socket: string, context: Context, command: string, payload: object = {}): Promise<any> {
  return await call(command, { socket, auth: { context_id: context.context_id, credential: context.credential }, payload });
}

type LegacyFixture = {
  dir: string;
  dbPath: string;
  goals: { placeholder: string; named: string; flow: string; unassigned: string };
  tasks: {
    pending: string; running: string; blocked: string; done: string; doneRead: string;
    input: string; flowNamed: string;
  };
};

/**
 * Builds a WMG-like v0.2 database through the real legacy store: a pure
 * placeholder goal, a goal with named tasks in every state (including unread
 * and read results), a finished draft/review flow plus a coexisting named
 * task, and a real draft whose review seat was never taken.
 */
function buildLegacy(): LegacyFixture {
  const dir = tempDir("weft-legacy-");
  const goals = new Goals(dir);
  const alice = goals.localIdentity("alice");
  const bob = goals.localIdentity("bob");
  const carol = goals.localIdentity("carol");
  const dave = goals.localIdentity("dave");
  const erin = goals.localIdentity("erin");

  const placeholder = goals.create(alice, "纯占位目标", "coordinator", "k1").goal_id;

  const named = goals.create(alice, "具名任务目标", "coordinator", "k2").goal_id;
  goals.join(bob, named);
  const pending = goals.assign(alice, named, { to: "bob", instruction: "待领取任务", request_key: "p" }).task_id;
  const running = goals.assign(alice, named, { to: "bob", instruction: "进行中任务", request_key: "r" }).task_id;
  goals.next(bob, named, running);
  const blocked = goals.assign(alice, named, { to: "bob", instruction: "阻塞任务", request_key: "b" }).task_id;
  goals.next(bob, named, blocked);
  goals.report(bob, named, blocked, { reason: "缺少权限" });
  const done = goals.assign(alice, named, { to: "bob", instruction: "已完成任务", request_key: "d" }).task_id;
  goals.next(bob, named, done);
  goals.report(bob, named, done, { markdown: "# 完成\n结果正文" });
  const doneRead = goals.assign(alice, named, { to: "bob", instruction: "已读任务", request_key: "dr" }).task_id;
  goals.next(bob, named, doneRead);
  goals.report(bob, named, doneRead, { markdown: "# 已读\n结果" });
  goals.next(alice, named, doneRead);
  const input = goals.assign(bob, named, {
    to: "alice",
    instruction: "基于结果继续",
    request_key: "i",
    input_id: `${named}/${done}/v1`,
    independent: true,
  }).task_id;
  goals.next(alice, named, input);
  goals.report(alice, named, input, { markdown: "# 后续\n基于结果" });

  const flow = goals.create(carol, "审核流程目标", "draft", "k3").goal_id;
  goals.join(dave, flow, "review");
  goals.next(carol, flow);
  goals.submit(carol, flow, { role: "draft", markdown: "# 草案\n设计正文" });
  goals.next(dave, flow);
  goals.submit(dave, flow, {
    role: "review", markdown: "# 审核意见\n通过", verdict: "approved", input_id: `${flow}/draft/v1`,
  });
  const flowNamed = goals.assign(carol, flow, { to: "dave", instruction: "额外任务", request_key: "x" }).task_id;
  goals.next(dave, flow, flowNamed);
  goals.report(dave, flow, flowNamed, { markdown: "# 额外\n完成" });

  const unassigned = goals.create(erin, "无人审核目标", "draft", "k4").goal_id;
  goals.next(erin, unassigned);
  goals.submit(erin, unassigned, { role: "draft", markdown: "# 待审核草案\n正文" });

  goals.close();
  return {
    dir,
    dbPath: path.join(dir, "goals.sqlite"),
    goals: { placeholder, named, flow, unassigned },
    tasks: { pending, running, blocked, done, doneRead, input, flowNamed },
  };
}

function v1Database(home: string): DatabaseSync {
  return new DatabaseSync(path.join(home, "v1", "weft.sqlite"), { readOnly: true });
}

function mappedId(home: string, entityType: string, oldId: string): string {
  const db = v1Database(home);
  try {
    const row = db.prepare("SELECT new_id FROM migrations WHERE entity_type=? AND old_id=?")
      .get(entityType, oldId) as unknown as { new_id: string } | undefined;
    if (!row) throw new Error(`missing mapping ${entityType} ${oldId}`);
    return row.new_id;
  } finally {
    db.close();
  }
}

function scalar(home: string, sql: string, ...params: Array<string | number>): number {
  const db = v1Database(home);
  try {
    const row = db.prepare(sql).get(...params) as unknown as { n: number } | undefined;
    return Number(row?.n ?? 0);
  } finally {
    db.close();
  }
}

function mutateLegacyTask(dbPath: string, taskId: string, instruction: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    const rows = db.prepare("SELECT id, record FROM goals").all() as unknown as Array<{ id: string; record: string }>;
    for (const row of rows) {
      const record = JSON.parse(row.record) as { tasks?: Array<{ task_id: string; instruction: string }> };
      const task = record.tasks?.find((entry) => entry.task_id === taskId);
      if (!task) continue;
      task.instruction = instruction;
      db.prepare("UPDATE goals SET record=? WHERE id=?").run(JSON.stringify(record), row.id);
      return;
    }
  } finally {
    db.close();
  }
  throw new Error(`legacy task not found: ${taskId}`);
}

test("v1 迁移: 导入旧库后对账、恢复成员并继续真实工作", async () => {
  const f = buildLegacy();
  const home = tempDir("weft-migrate-home-");

  const report = await migrateLegacy({ home, sourcePath: f.dbPath });
  expect(report.source.dry_run).toBe(false);
  // The importer shares the serve lock and must release it before returning.
  expect(existsSync(path.join(home, "v1", "serve.pid"))).toBe(false);
  expect(report.totals).toMatchObject({
    goals: 4, members: 6, tasks: 9, steps: 11, artifacts: 7, attempts: 9, unread_results: 3,
  });
  expect(report.totals.imported_entities).toBeGreaterThan(0);
  expect(report.conflicts).toEqual([]);

  const placeholder = report.goals.find((goal) => goal.old_goal_id === f.goals.placeholder);
  expect(placeholder?.shortcut).toBe("placeholder-skipped");
  expect(placeholder?.named_tasks).toBe(0);
  const placeholderTaskCount = scalar(
    home,
    "SELECT COUNT(*) AS n FROM tasks WHERE goal_id=?",
    mappedId(home, "goal", f.goals.placeholder),
  );
  expect(placeholderTaskCount).toBe(0);
  expect(scalar(home, "SELECT COUNT(*) AS n FROM mailbox WHERE kind='result'")).toBe(3);

  // A second import is a no-op: mapping and content both match.
  const replay = await migrateLegacy({ home, sourcePath: f.dbPath });
  expect(replay.totals.imported_entities).toBe(0);
  expect(replay.totals.skipped_entities).toBeGreaterThan(0);
  expect(scalar(home, "SELECT COUNT(*) AS n FROM tasks")).toBe(9);

  const server = await start(home);
  const socket = server.socketPath;
  const namedGoal = mappedId(home, "goal", f.goals.named);
  const flowGoal = mappedId(home, "goal", f.goals.flow);
  const unassignedGoal = mappedId(home, "goal", f.goals.unassigned);
  try {
    const alice = await newContext(socket);
    const bob = await newContext(socket);
    const aliceJoin = await api(socket, alice, "goal.join", { goal_id: namedGoal, name: "alice", recover: true });
    expect(aliceJoin.member_name).toBe("alice");
    const bobJoin = await api(socket, bob, "goal.join", { goal_id: namedGoal, name: "bob", recover: true });
    expect(bobJoin.member_name).toBe("bob");

    const show = async (context: Context, goalId: string, oldTaskId: string) =>
      await api(socket, context, "task.show", { goal_id: goalId, task_id: mappedId(home, "task", oldTaskId) });

    const pendingShow = await show(alice, namedGoal, f.tasks.pending);
    expect(pendingShow.task.status).toBe("active");
    expect(pendingShow.steps[0]).toMatchObject({ status: "ready", assignee: { name: "bob" } });

    const blockedShow = await show(alice, namedGoal, f.tasks.blocked);
    expect(blockedShow.task.status).toBe("blocked");
    expect(blockedShow.steps[0].status).toBe("blocked");
    expect(blockedShow.steps[0].reason).toBe("缺少权限");

    const doneShow = await show(alice, namedGoal, f.tasks.done);
    expect(doneShow.task.status).toBe("completed");
    const doneArtifactId = doneShow.steps[0].attempts[0].artifact_id;
    const doneArtifact = await api(socket, alice, "artifact.read", { artifact_id: doneArtifactId });
    expect(doneArtifact.markdown).toContain("结果正文");

    const inputShow = await show(bob, namedGoal, f.tasks.input);
    expect(inputShow.steps[0].input_ids).toContain(doneArtifactId);

    // The imported running attempt is only resumable through the original
    // member's explicit rebinding: claim replays the same attempt id.
    const runningShow = await show(bob, namedGoal, f.tasks.running);
    const importedAttempt = runningShow.steps[0].attempts[0];
    expect(importedAttempt.status).toBe("running");
    const claim = await api(socket, bob, "task.claim", { goal_id: namedGoal, step_id: runningShow.steps[0].step_id });
    expect(claim.attempt_id).toBe(importedAttempt.attempt_id);
    const submitted = await api(socket, bob, "task.submit", {
      goal_id: namedGoal, attempt_id: claim.attempt_id, markdown: "# 恢复完成\n继续交付",
    });
    expect(submitted.status).toBe("completed");

    // An operationally blocked import resumes in place.
    await api(socket, bob, "task.resume", { goal_id: namedGoal, step_id: blockedShow.steps[0].step_id });
    const resumed = await api(socket, bob, "task.claim", { goal_id: namedGoal, step_id: blockedShow.steps[0].step_id });
    await api(socket, bob, "task.submit", {
      goal_id: namedGoal, attempt_id: resumed.attempt_id, markdown: "# 解除阻塞\n完成",
    });

    // The finished draft/review flow keeps its verdict and artifacts.
    const carol = await newContext(socket);
    await api(socket, carol, "goal.join", { goal_id: flowGoal, name: "carol", recover: true });
    const flowShow = await api(socket, carol, "task.show", {
      goal_id: flowGoal, task_id: mappedId(home, "flow", `${f.goals.flow}#shortcut`),
    });
    expect(flowShow.task.status).toBe("completed");
    const reviewStep = flowShow.steps.find((step: any) => step.key === "review");
    expect(reviewStep.attempts[0]).toMatchObject({ status: "submitted", decision: "approve" });
    const opinion = await api(socket, carol, "artifact.read", { artifact_id: reviewStep.attempts[0].artifact_id });
    expect(opinion.markdown).toContain("通过");
    const coexisting = await api(socket, carol, "task.show", {
      goal_id: flowGoal, task_id: mappedId(home, "task", f.tasks.flowNamed),
    });
    expect(coexisting.task.status).toBe("completed");

    // The real draft with an unclaimed review seat: bind, then continue.
    const erin = await newContext(socket);
    await api(socket, erin, "goal.join", { goal_id: unassignedGoal, name: "erin", recover: true });
    const dave = await newContext(socket);
    await api(socket, dave, "goal.join", { goal_id: unassignedGoal, name: "dave" });
    const unassignedShow = await api(socket, erin, "task.show", {
      goal_id: unassignedGoal, task_id: mappedId(home, "flow", `${f.goals.unassigned}#shortcut`),
    });
    const waitingReview = unassignedShow.steps.find((step: any) => step.key === "review");
    expect(waitingReview.status).toBe("unassigned");
    expect(waitingReview.assignee).toBeNull();
    const draftArtifactId = unassignedShow.steps.find((step: any) => step.key === "draft").attempts[0].artifact_id;
    expect(waitingReview.input_ids).toEqual([draftArtifactId]);

    await expect(
      api(socket, dave, "task.bind", { goal_id: unassignedGoal, step_id: waitingReview.step_id, to: "dave" }),
    ).rejects.toMatchObject({ code: "NOT_A_MEMBER" });
    const bound = await api(socket, erin, "task.bind", {
      goal_id: unassignedGoal, step_id: waitingReview.step_id, to: "dave",
    });
    expect(bound).toMatchObject({ status: "ready", assignee: { name: "dave" } });
    const claimed = await api(socket, dave, "task.claim", { goal_id: unassignedGoal, step_id: waitingReview.step_id });
    const receipt = await api(socket, dave, "task.submit", {
      goal_id: unassignedGoal, attempt_id: claimed.attempt_id,
      markdown: "# 审核意见\n通过", decision: "approve",
    });
    expect(receipt.status).toBe("completed");
  } finally {
    await stop(server);
  }

  // v1-side progress never disappears when the same source is imported again.
  const after = await migrateLegacy({ home, sourcePath: f.dbPath });
  expect(after.totals.imported_entities).toBe(0);
  expect(scalar(home, "SELECT COUNT(*) AS n FROM tasks WHERE id=? AND status='completed'",
    mappedId(home, "task", f.tasks.running))).toBe(1);
}, 30_000);

test("v1 迁移: 预演不写库，来源变化时中止且不覆盖 v1", async () => {
  const f = buildLegacy();
  const home = tempDir("weft-migrate-dry-");

  const dry = await migrateLegacy({ home, sourcePath: f.dbPath, dryRun: true });
  expect(dry.source.dry_run).toBe(true);
  expect(dry.totals.imported_entities).toBeGreaterThan(0);
  expect(existsSync(path.join(home, "v1", "weft.sqlite"))).toBe(false);

  const imported = await migrateLegacy({ home, sourcePath: f.dbPath, sourceId: "wmg-legacy" });
  expect(imported.source.source_id).toBe("wmg-legacy");
  expect(imported.totals.imported_entities).toBeGreaterThan(0);

  mutateLegacyTask(f.dbPath, f.tasks.done, "被修改的指令");
  await expect(migrateLegacy({ home, sourcePath: f.dbPath, sourceId: "wmg-legacy" }))
    .rejects.toMatchObject({ code: "KEY_CONFLICT" });

  const conflicted = await migrateLegacy({ home, sourcePath: f.dbPath, sourceId: "wmg-legacy", dryRun: true });
  expect(conflicted.conflicts.some((entry) => entry.entity_type === "task" && entry.old_id === f.tasks.done)).toBe(true);

  // The failed import did not touch what was already imported.
  expect(scalar(home, "SELECT COUNT(*) AS n FROM tasks WHERE id=? AND instruction='已完成任务'",
    mappedId(home, "task", f.tasks.done))).toBe(1);
}, 20_000);

test("v1 迁移 CLI: 预演输出、真实导入与冲突退出码", async () => {
  const f = buildLegacy();
  const home = tempDir("weft-migrate-cli-");
  const cli = path.resolve("dist/src/cli.js");
  const env = { ...process.env, HOME: home, WEFT_HOME: home };

  const dry = JSON.parse(execFileSync(
    process.execPath, [cli, "migrate", "legacy", "--db", f.dbPath, "--dry-run", "--json"],
    { env, encoding: "utf8" },
  ).trim());
  expect(dry.source.dry_run).toBe(true);
  expect(dry.totals.goals).toBe(4);
  expect(existsSync(path.join(home, "v1", "weft.sqlite"))).toBe(false);

  const imported = JSON.parse(execFileSync(
    process.execPath, [cli, "migrate", "legacy", "--db", f.dbPath, "--json"],
    { env, encoding: "utf8" },
  ).trim());
  expect(imported.totals.imported_entities).toBeGreaterThan(0);

  mutateLegacyTask(f.dbPath, f.tasks.pending, "变化后的指令");
  let failure: { status?: number; stdout?: string } | undefined;
  try {
    execFileSync(process.execPath, [cli, "migrate", "legacy", "--db", f.dbPath, "--dry-run", "--json"], {
      env, encoding: "utf8",
    });
  } catch (error) {
    failure = error as { status?: number; stdout?: string };
  }
  expect(failure?.status).toBe(3);
  const conflicted = JSON.parse(String(failure?.stdout));
  expect(conflicted.conflicts.length).toBeGreaterThan(0);
}, 20_000);

test("v1 迁移: 服务运行中拒绝导入，无法识别的旧库明确报错", async () => {
  const f = buildLegacy();
  const home = tempDir("weft-migrate-lock-");
  const server = await start(home);
  try {
    await expect(migrateLegacy({ home, sourcePath: f.dbPath }))
      .rejects.toMatchObject({ code: "INVALID_REQUEST" });
  } finally {
    await stop(server);
  }

  const bogus = path.join(tempDir("weft-migrate-bogus-"), "not-a-database.sqlite");
  writeFileSync(bogus, "this is not a sqlite database\n");
  await expect(migrateLegacy({ home: tempDir("weft-migrate-bogus-home-"), sourcePath: bogus }))
    .rejects.toMatchObject({ code: "INVALID_REQUEST" });
});
