import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { afterEach, expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { NotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { Goals } from "../../src/goals/store.js";

const homes: string[] = [];
const clients: Client[] = [];
function tempHome() {
  const home = mkdtempSync(path.join(os.tmpdir(), "weft-goals-"));
  homes.push(home);
  return home;
}
afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close()));
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const notice = NotificationSchema.extend({ method: z.literal("notifications/claude/channel"),
  params: z.object({ content: z.string(), meta: z.object({ goal_id: z.string(), role: z.string() }) }) });

async function connect(home: string, args: string[], session?: string, agentName?: string) {
  const client = new Client({ name: "weft-test", version: "1" });
  const received: z.infer<typeof notice>["params"][] = [];
  client.setNotificationHandler(notice, event => { received.push(event.params); });
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [path.resolve("dist/src/cli.js"), "goals", ...args], cwd: home,
    env: { HOME: home, WEFT_SESSION_ID: session ?? "", WEFT_AGENT_NAME: agentName ?? "" } }));
  clients.push(client);
  return { client, received };
}
const meta = { "openai/subject": "owner", "openai/session": "draft-chat" };

test("built MCP: ChatGPT draft → Claude channel notification → reviewed pinned artifact back in original chat", async () => {
  const home = tempHome();
  const { client: remote } = await connect(home, ["--chatgpt"]);
  const reviewer = await connect(home, ["--channel"], "review-chat", "reviewer");
  expect(reviewer.client.getServerCapabilities()?.experimental).toHaveProperty("claude/channel");
  expect(remote.getServerCapabilities()?.experimental).toBeUndefined();
  const call = (name: string, args = {}, _meta = meta) => remote.callTool({ name, arguments: args, _meta });
  expect((await remote.callTool({ name: "list_goals", arguments: {} })).isError).toBe(true);
  const sessionOnly = await remote.callTool({ name: "list_goals", arguments: {}, _meta: { "openai/session": "private-chat" } });
  expect(sessionOnly.structuredContent).toEqual({ goals: [] });
  const create = { objective: "登录方案", role: "draft", request_key: "login" };
  const created = (await call("create_goal", create)).structuredContent!;
  const { goal_id } = z.object({ goal_id: z.uuid() }).parse(created);
  expect(created).toMatchObject({ my_role: "draft", delivery: "manual_next", status: "running" });
  expect((await call("create_goal", create)).structuredContent).toMatchObject({ goal_id });
  expect((await call("create_goal", { ...create, objective: "different" })).isError).toBe(true);
  expect((await call("list_goals", {}, { ...meta, "openai/subject": "other" })).structuredContent).toEqual({ goals: [] });
  expect((await call("next", { goal_id }, { ...meta, "openai/session": "other" })).isError).toBe(true);
  const args = { goal_id, role: "review" };
  const join = await reviewer.client.callTool({ name: "join_goal", arguments: args });
  expect(join.structuredContent).toMatchObject({ delivery: "channel_requested", my_role: "review", task: null });
  const write = { goal_id, role: "draft", markdown: "# 草案\n原文" };
  const draft = (await call("submit_step", write)).structuredContent!;
  const { artifact_id } = z.object({ artifact_id: z.string() }).parse(draft);
  expect((await call("submit_step", write)).structuredContent).toEqual(draft);
  expect((await call("submit_step", { ...write, markdown: "overwrite" })).isError).toBe(true);
  await expect.poll(() => reviewer.received, { timeout: 5000 }).toContainEqual({
    content: expect.any(String), meta: { goal_id, role: "review" } });
  expect((await call("list_goals")).structuredContent).toMatchObject({ goals: [{ status: "pending", current_role: "review" }] });
  await reviewer.client.close();
  const resumed = await connect(home, ["--channel"], "review-chat", "reviewer");
  await expect.poll(() => resumed.received.length).toBe(1);
  const task = await resumed.client.callTool({ name: "next", arguments: { goal_id } });
  expect(task.structuredContent).toMatchObject({ status: "running", task: { input: { artifact_id: artifact_id, markdown: write.markdown } } });
  const review = { ...args, markdown: "请补充注销流程", verdict: "changes_requested", input_id: artifact_id };
  expect((await resumed.client.callTool({ name: "submit_step", arguments: { ...review, input_id: "stale" } })).isError).toBe(true);
  expect((await resumed.client.callTool({ name: "submit_step", arguments: review })).structuredContent).toMatchObject({ status: "completed" });
  const result = (await call("next", { goal_id })).structuredContent!;
  expect(result).toMatchObject({ task: null, verdict: review.verdict,
    artifacts: [{ version: 1, markdown: write.markdown }, { version: 1, input_id: artifact_id, markdown: review.markdown }] });
}, 15000);

test("offline reviewer receives a draft written while disconnected and reconnects after claiming", async () => {
  const home = tempHome();
  const author = await connect(home, [], "writer", "writer");
  const create = await author.client.callTool({ name: "create_goal", arguments: {
    role: "draft", objective: "offline handoff", request_key: "offline-1",
  } });
  const args = z.object({ goal_id: z.uuid() }).parse(create.structuredContent);
  const reviewer = await connect(home, ["--channel"], "auditor", "auditor");
  await reviewer.client.callTool({ name: "join_goal", arguments: { ...args, role: "review" } });
  await reviewer.client.close();
  const draft = await author.client.callTool({ name: "submit_step", arguments: { ...args, role: "draft", markdown: "pinned draft" } });
  const input_id = z.object({ artifact_id: z.string() }).parse(draft.structuredContent).artifact_id;
  const reconnected = await connect(home, ["--channel"], "auditor", "auditor");
  await expect.poll(() => reconnected.received.length).toBe(1);
  await reconnected.client.callTool({ name: "next", arguments: args });
  await reconnected.client.close();
  const resumed = await connect(home, ["--channel"], "auditor", "auditor");
  await expect.poll(() => resumed.received.length).toBe(1);
  expect((await resumed.client.callTool({ name: "next", arguments: args })).structuredContent)
    .toMatchObject({ status: "running", task: { input: { artifact_id: input_id, markdown: "pinned draft" } } });
  const report = { ...args, role: "review", markdown: "Approved", input_id, verdict: "approved" };
  const submissions = await Promise.all([1, 2].map(() => resumed.client.callTool({ name: "submit_step", arguments: report })));
  expect(submissions[0].structuredContent).toMatchObject({ status: "completed" });
  expect(submissions[1].structuredContent).toEqual(submissions[0].structuredContent);
}, 15000);

test("coordinator, blocked work and role recovery after a local process restart", () => {
  const goals = new Goals(tempHome());
  const actor = (session: string) => ({ user: "local", session });
  try {
    const goal = goals.create(actor("owner"), "Design", "coordinator", "example");
    expect(goal.task).toBeNull();
    const id = goal.goal_id;
    const draft = goals.join(actor("writer"), id, "draft");
    expect(() => goals.join(actor("writer"), id, "review")).toThrow(/distinct/);
    expect(() => goals.join(actor("other"), id, "draft")).toThrow(/occupied/);
    expect(goals.block(actor("writer"), id, "draft", "Missing brief").status).toBe("blocked");
    expect(goals.next(actor("owner"), id)).toMatchObject({ reason: "Missing brief", status: "blocked" });
    expect(goals.outstanding(actor("writer"))).toEqual([]);
    expect(goals.join(actor("new"), id, "draft", draft.resume_key)).toMatchObject({ status: "blocked" });
    expect(() => goals.join(actor("third"), id, "draft", draft.resume_key)).toThrow(/occupied/);
    expect(goals.next(actor("new"), id).status).toBe("running");
    expect(() => goals.submit(actor("writer"), id, { role: "draft", markdown: "late" })).toThrow(/belongs/);
    goals.submit(actor("new"), id, { role: "draft", markdown: "ready" });
    expect(goals.join(actor("audit"), id, "review").task?.input?.markdown).toBe("ready");
  } finally { goals.close(); }
});

test("named collaborators join without roles, exchange tasks and results, and reconnect", async () => {
  const home = tempHome();
  const a = await connect(home, ["--channel"], undefined, "codex");
  const b = await connect(home, ["--channel"], undefined, "claude");
  const duplicate = await connect(home, [], undefined, "claude");
  const call = (c: Client, name: string, args = {}) => c.callTool({ name, arguments: args });
  expect((await call(b.client, "name")).structuredContent).toEqual({ name: "claude" });
  expect((await call(duplicate.client, "name")).isError).toBe(true);
  const created = await call(a.client, "create_goal", { objective: "Design", request_key: "goal" });
  const goal = z.object({ goal_id: z.uuid() }).parse(created.structuredContent);
  expect(created.structuredContent).toMatchObject({ members: ["codex"], status: "idle" });
  const work = { ...goal, to: "claude", instruction: "Draft", request_key: "draft" };
  expect((await call(a.client, "assign_task", work)).isError).toBe(true);
  expect((await call(b.client, "join_goal", goal)).structuredContent).toMatchObject({ members: ["codex", "claude"], my_role: null });
  const assigned = await call(a.client, "assign_task", work);
  const task = { ...goal, ...z.object({ task_id: z.uuid() }).parse(assigned.structuredContent) };
  expect((await call(a.client, "assign_task", work)).structuredContent).toEqual(assigned.structuredContent);
  await expect.poll(() => b.received.length).toBe(1);
  expect((await call(a.client, "submit_step", { ...task, markdown: "wrong sender" })).isError).toBe(true);
  expect((await call(b.client, "next", task)).structuredContent).toMatchObject({ task: { sender: "codex", instruction: "Draft" } });
  await b.client.close();
  const result = await call(duplicate.client, "submit_step", { ...task, markdown: "# Draft" });
  const { artifact_id } = z.object({ artifact_id: z.string() }).parse(result.structuredContent);
  await expect.poll(() => a.received.length).toBe(1);
  expect((await call(a.client, "next", task)).structuredContent).toMatchObject({ results: [{ from: "claude", markdown: "# Draft", artifact_id }] });
  expect((await call(a.client, "next", goal)).structuredContent).toMatchObject({ results: [] });
  const audit = { ...work, input_id: artifact_id, instruction: "Review", request_key: "audit", independent: true };
  expect((await call(a.client, "assign_task", audit)).isError).toBe(true);
  expect((await call(duplicate.client, "assign_task", { ...audit, to: "codex" })).isError).toBeFalsy();
  expect((await call(a.client, "next", goal)).structuredContent).toMatchObject({ task: { input: { markdown: "# Draft" } } });
}, 15000);

test("pre-name goal preserves creator, frozen draft and id when a new member is assigned a task", () => {
  const state = tempHome();
  const goals = new Goals(state);
  const id = "previous-goal";
  const creator = { user: "local", session: "local:previous-chat" };
  const artifact_id = id + "/draft/v1";
  const legacy = { goal_id: id, objective: "Existing project", creator, steps: [
    { role: "draft", member: creator, status: "submitted", artifact: { role: "draft", artifact_id, markdown: "original", version: 1 } },
    { role: "review", status: "pending" },
  ] };
  const seed = new DatabaseSync(path.join(state, "goals.sqlite"));
  try {
    seed.prepare("INSERT INTO goals VALUES (?, ?, ?, ?, ?)").run(id, creator.session, "previous", "[]", JSON.stringify(legacy));
    const owner = goals.localIdentity("codex", "previous-chat");
    expect(goals.localIdentity("codex")).toEqual(owner);
    const agent = goals.localIdentity("claude");
    expect(goals.join(agent, id)).toMatchObject({ goal_id: id, members: ["codex", "claude"] });
    const task = goals.assign(owner, id, { to: "claude", instruction: "Check draft", independent: true, input_id: artifact_id, request_key: "audit" });
    expect(goals.next(agent, id, task.task_id).task?.input).toMatchObject({ artifact_id, markdown: "original", author: "codex" });
    expect(goals.list(owner)[0].creator).toBe(true);
  } finally {
    seed.close();
    goals.close();
  }
});

test("local goals tools require a configured collaborator name", async () => {
  const home = tempHome();
  const { client } = await connect(home, [], "unnamed");
  const result = await client.callTool({ name: "name", arguments: {} });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain("WEFT_AGENT_NAME");
}, 15000);

test("channel mode refuses to start without a collaborator name", async () => {
  const home = tempHome();
  await expect(connect(home, ["--channel"], "unnamed")).rejects.toThrow();
});

