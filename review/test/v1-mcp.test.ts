import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, expect, test } from "vitest";
import { startServer, type ServerHandle } from "../../src/v1/server.js";

const homes: string[] = [];
const servers: ServerHandle[] = [];
const clients: Client[] = [];

function tempHome(): string {
  const home = mkdtempSync(path.join(os.tmpdir(), "weft-mcp-"));
  homes.push(home);
  return home;
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

async function start(home: string): Promise<ServerHandle> {
  const handle = await startServer({ home });
  servers.push(handle);
  return handle;
}

async function connect(home: string, contextPath: string | undefined, onChannel?: (params: unknown) => void): Promise<Client> {
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([, value]) => value !== undefined),
  ) as Record<string, string>;
  const env: Record<string, string> = { ...baseEnv, WEFT_HOME: home };
  if (contextPath !== undefined) env.WEFT_CONTEXT = contextPath;
  else delete env.WEFT_CONTEXT;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      path.resolve("dist/src/cli.js"), "mcp",
      ...(contextPath !== undefined ? ["--context", contextPath] : []),
      ...(onChannel ? ["--channel"] : []),
    ],
    env,
    stderr: "pipe",
  });
  const client = new Client({ name: "weft-mcp-test", version: "0.0.0" });
  if (onChannel) {
    client.fallbackNotificationHandler = async (notification) => {
      if (notification.method === "notifications/claude/channel") onChannel(notification.params);
    };
  }
  await client.connect(transport);
  clients.push(client);
  return client;
}

async function tool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await client.callTool({ name, arguments: args });
  return JSON.parse(String((result.content as Array<{ type: string; text: string }>)[0].text));
}

async function errorOf(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).toBe(true);
  return JSON.parse(String((result.content as Array<{ type: string; text: string }>)[0].text)).error;
}

test("v1 mcp: 两个成员通过 MCP 完成加入、派工、领取与提交", async () => {
  const home = tempHome();
  await start(home);
  const aliceContext = path.join(home, "ctx-alice");
  const bobContext = path.join(home, "ctx-bob");
  const alice = await connect(home, aliceContext);
  const bob = await connect(home, bobContext);

  const listed = await alice.listTools();
  const names = listed.tools.map((entry) => entry.name);
  expect(names).toEqual(expect.arrayContaining([
    "weft_status", "weft_goal_create", "weft_goal_join", "weft_inbox",
    "weft_task_send", "weft_task_claim", "weft_task_submit", "weft_artifact_read",
  ]));

  const goal = await tool(alice, "weft_goal_create", { title: "MCP 协作测试", name: "alice", key: "goal-1" });
  expect(goal.member_name).toBe("alice");
  const context = JSON.parse(readFileSync(aliceContext, "utf8"));
  expect(context.current_goal_id).toBe(goal.goal_id);

  const joined = await tool(bob, "weft_goal_join", { goal_id: goal.goal_id, name: "bob" });
  expect(joined.member_name).toBe("bob");
  const bobStatus = await tool(bob, "weft_status", {});
  expect(bobStatus.goal.member_name).toBe("bob");

  const design = await tool(alice, "weft_artifact_put", { markdown: "# 设计\n约定接口" });
  const sent = await tool(alice, "weft_task_send", {
    to: "bob", instruction: "根据设计写一句结论", key: "task-1", input_id: design.artifact_id,
  });
  const replay = await tool(alice, "weft_task_send", {
    to: "bob", instruction: "根据设计写一句结论", key: "task-1", input_id: design.artifact_id,
  });
  expect(replay.task_id).toBe(sent.task_id);

  const inbox = await tool(bob, "weft_inbox", {});
  expect(inbox.ready).toHaveLength(1);
  expect(inbox.ready[0].input_ids).toEqual([design.artifact_id]);

  const claim = await tool(bob, "weft_task_claim", { step_id: sent.step_id });
  expect(claim.input_ids).toEqual([design.artifact_id]);
  const submitted = await tool(bob, "weft_task_submit", {
    attempt_id: claim.attempt_id, markdown: "# 结论\n接口成立",
  });
  expect(submitted.status).toBe("completed");

  const aliceInbox = await tool(alice, "weft_inbox", {});
  expect(aliceInbox.results).toHaveLength(1);
  expect(aliceInbox.results[0].from_name).toBe("bob");
  const read = await tool(alice, "weft_artifact_read", { artifact_id: aliceInbox.results[0].artifact_id });
  expect(read.markdown).toContain("接口成立");

  const show = await tool(alice, "weft_task_show", { task_id: sent.task_id });
  expect(show.task.status).toBe("completed");
  expect(show.steps[0].attempts[0].status).toBe("submitted");
}, 30_000);

test("v1 channel: 只通知绑定成员，关闭后补收，恢复步骤可再次通知", async () => {
  const home = tempHome();
  await start(home);
  const alice = await connect(home, path.join(home, "ctx-sender"));
  const bobPath = path.join(home, "ctx-channel");
  const bob = await connect(home, bobPath);
  const goal = await tool(alice, "weft_goal_create", { title: "Channel", name: "alice", key: "goal-1" });
  await tool(bob, "weft_goal_join", { goal_id: goal.goal_id, name: "bob" });
  expect(bob.getServerCapabilities()?.experimental?.["claude/channel"]).toBeUndefined();
  await bob.close();

  await tool(alice, "weft_task_send", { to: "alice", instruction: "发给自己", key: "unrelated" });
  const sent = await tool(alice, "weft_task_send", { to: "bob", instruction: "任务正文从领取接口读取", key: "offline" });
  const notifications: unknown[] = [];
  const channel = await connect(home, bobPath, (params) => notifications.push(params));
  expect(channel.getServerCapabilities()?.experimental?.["claude/channel"]).toEqual({});
  const meta = { goal_id: goal.goal_id, step_id: sent.step_id };
  await expect.poll(() => notifications, { timeout: 4_000 }).toEqual([
    { content: expect.any(String), meta },
  ]);
  expect(JSON.stringify(notifications)).not.toContain("任务正文");
  expect((await tool(channel, "weft_inbox")).claimed).toHaveLength(0);
  const claim = await tool(channel, "weft_task_claim", { ...meta });
  await tool(channel, "weft_task_block", { goal_id: goal.goal_id, attempt_id: claim.attempt_id, reason: "等待输入" });
  await tool(channel, "weft_task_resume", meta);
  await expect.poll(() => notifications, { timeout: 4_000 }).toHaveLength(2);
  expect(notifications[1]).toMatchObject({ meta });
  const resumed = await tool(channel, "weft_task_claim", meta);
  expect(resumed.attempt_id).not.toBe(claim.attempt_id);
  const result = await tool(channel, "weft_task_submit", {
    goal_id: goal.goal_id, attempt_id: resumed.attempt_id, markdown: "完成",
  });
  expect(result.status).toBe("completed");
  await channel.close();
  await connect(home, bobPath, (params) => notifications.push(params));
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  expect(notifications).toHaveLength(2);
}, 15_000);

test("v1 mcp: 多步决定流程与独立审核约束", async () => {
  const home = tempHome();
  await start(home);
  const alice = await connect(home, path.join(home, "ctx-alice2"));
  const bob = await connect(home, path.join(home, "ctx-bob2"));

  const goal = await tool(alice, "weft_goal_create", { title: "MCP 决定流程", name: "alice", key: "goal-2" });
  await tool(bob, "weft_goal_join", { goal_id: goal.goal_id, name: "bob" });

  const created = await tool(alice, "weft_task_create", {
    key: "flow-1",
    plan: {
      title: "两步审核",
      steps: [
        { id: "draft", to: "alice", instruction: "写草案" },
        {
          id: "review", to: "bob", instruction: "审核草案", inputs: ["draft"],
          decision: true, onReject: "draft", independentOf: "draft",
        },
      ],
    },
  });
  expect(created.steps).toHaveLength(2);

  const draft = await tool(alice, "weft_task_claim", { step_id: created.ready_step_id });
  await tool(alice, "weft_task_submit", { attempt_id: draft.attempt_id, markdown: "# 草案\n第一版" });

  const bobInbox = await tool(bob, "weft_inbox", {});
  expect(bobInbox.ready).toHaveLength(1);
  const review = await tool(bob, "weft_task_claim", { step_id: bobInbox.ready[0].step_id });
  expect(review.decision).toBe(true);
  const receipt = await tool(bob, "weft_task_submit", {
    attempt_id: review.attempt_id, markdown: "# 意见\n通过", decision: "approve",
  });
  expect(receipt).toMatchObject({ status: "completed", decision: "approve" });
}, 30_000);

test("v1 mcp: 缺少上下文时返回设置指引，goal 列表仍可只读", async () => {
  const home = tempHome();
  await start(home);
  const bare = await connect(home, undefined);
  const error = await errorOf(bare, "weft_status", {});
  expect(error.code).toBe("NO_CONTEXT");
  expect(error.message).toContain("WEFT_CONTEXT");
  const goals = await tool(bare, "weft_goal_list", {});
  expect(goals.goals).toEqual([]);

  const missing = await connect(home, path.join(home, "ctx-missing"));
  const uninitialized = await errorOf(missing, "weft_inbox", {});
  expect(uninitialized.code).toBe("NO_CONTEXT");
}, 20_000);
