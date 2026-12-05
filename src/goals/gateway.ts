import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { actorName } from "./collaboration.js";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { chatActor, Goals, type Actor } from "./store.js";

type Mode = "local" | "channel" | "chatgpt";
const role = z.enum(["draft", "review"]);
const goalId = { goal_id: z.uuid() };
const memberRole = role.describe("draft writes the proposal; review independently audits it.");
const reply = (data: object) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
  structuredContent: { ...data },
});

export function registerGoals(server: McpServer, mode: Mode) {
  const directory = path.join(os.homedir(), ".weft", "goals");
  const goals = new Goals(directory);
  const configured = process.env.WEFT_AGENT_NAME?.trim();
  if (configured && !/^[\p{L}\p{N}_-]{1,64}$/u.test(configured)) throw new Error("Invalid WEFT_AGENT_NAME (1–64 letters, digits, _ or -)");
  if (mode === "channel" && !configured) {
    throw new Error("WEFT_AGENT_NAME is required for goals --channel: set a collaborator name in the MCP configuration");
  }
  const local: Actor = configured && mode !== "chatgpt"
    ? goals.localIdentity(configured, process.env.WEFT_SESSION_ID)
    : { user: "local", session: "local:" + (process.env.WEFT_SESSION_ID || randomUUID()) };
  let lock: DatabaseSync | undefined;
  function actor(meta?: Record<string, unknown>): Actor {
    if (mode === "chatgpt") {
      const remote = chatActor(meta?.["openai/subject"], meta?.["openai/session"]);
      return { ...remote, name: (configured ?? "chatgpt") + "-" + remote.session.slice(-12) };
    }
    if (!configured) {
      throw new Error("WEFT_AGENT_NAME is required: set a collaborator name in this MCP server's environment");
    }
    if (!lock) {
      const key = createHash("sha256").update(configured).digest("hex");
      const connection = new DatabaseSync(path.join(directory, `name-${key}.sqlite`));
      try {
        connection.exec("BEGIN EXCLUSIVE");
      } catch (error) {
        connection.close();
        if (String(error).includes("locked")) throw new Error("Collaborator name already active: " + configured);
        throw error;
      }
      lock = connection;
    }
    return local;
  }
  const delivery = mode === "channel" ? "channel_requested" : "manual_next";
  const claimedHere = new Set<string>();
  const assignment = (result: ReturnType<Goals["next"]> | ReturnType<Goals["create"]>) => {
    if (mode === "channel" && result.task) claimedHere.add("task_id" in result.task ? result.task.task_id : result.goal_id);
    return reply({ ...result, delivery });
  };
  const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  server.registerTool("name", {
    description: "Show this connection's collaborator name for addressing tasks.",
    inputSchema: z.strictObject({}), annotations: { ...write, readOnlyHint: true },
  }, (_, extra) => reply({ name: actorName(actor(extra._meta)) }));
  server.registerTool("assign_task", {
    description: "Send work or a message to a named goal member. Supply an input artifact ID for a handoff. Reuse request_key on retry.",
    inputSchema: z.strictObject({ ...goalId, to: z.string().min(1).max(100), instruction: z.string().trim().min(1).max(4000),
      request_key: z.string().trim().min(1).max(100), input_id: z.string().min(1).max(160).optional(), independent: z.boolean().optional() }),
    annotations: write,
  }, ({ goal_id, ...task }, extra) => reply(goals.assign(actor(extra._meta), goal_id, task)));
  server.registerTool("create_goal", {
    description: "Create a collaboration goal. Omit role for named collaboration. Explicit draft or review enables the optional shortcut. If task is returned, execute it and call submit_step. Reuse the creation key on retry.",
    inputSchema: z.strictObject({ objective: z.string().trim().min(1).max(4000), role: z.enum(["coordinator", "draft", "review"]).default("coordinator"),
      request_key: z.string().trim().min(1).max(100).describe("Choose a short unique key per new goal within this chat.") }),
    annotations: write,
  }, (v, extra) => assignment(goals.create(actor(extra._meta), v.objective, v.role, v.request_key)));
  server.registerTool("list_goals", {
    description: "List accessible goals, named members, assignments and progress.",
    inputSchema: z.strictObject({}), annotations: { ...write, readOnlyHint: true },
  }, (_, extra) => reply({ goals: goals.list(actor(extra._meta)) }));
  server.registerTool("join_goal", {
    description: "Join the goal by ID as a collaborator. Omit role unless requesting the draft/review shortcut. Execute a returned task now and call submit_step. Otherwise report delivery mode and wait.",
    inputSchema: z.strictObject({ ...goalId, role: memberRole.optional(),
      resume_key: z.uuid().optional().describe("For a restarted local session only: reuse the private key from its earlier join or create result.") }), annotations: write,
  }, (v, extra) => assignment(goals.join(actor(extra._meta), v.goal_id, v.role, v.resume_key)));
  server.registerTool("next", {
    description: "Claim or resume this chat's next step. Execute a returned task and submit it. When complete, return the review to the user. No polling loop.",
    inputSchema: z.strictObject({ ...goalId, task_id: z.uuid().optional() }), annotations: write,
  }, (v, extra) => assignment(goals.next(actor(extra._meta), v.goal_id, v.task_id)));
  server.registerTool("submit_step", {
    description: "Return Markdown to the sender of a claimed task using task_id. Only legacy draft/review steps use role; legacy reviews also require input_id and verdict.",
    inputSchema: z.strictObject({ ...goalId, role: memberRole.optional(), task_id: z.uuid().optional(), markdown: z.string().min(1).max(16000).refine(v => !!v.trim(), "Empty Markdown"),
      input_id: z.string().min(1).max(100).optional(), verdict: z.enum(["approved", "changes_requested"]).optional() }), annotations: write,
  }, ({ goal_id, task_id, role, markdown, input_id, verdict }, extra) => {
    const who = actor(extra._meta);
    if (task_id && !role && !input_id && !verdict) return reply(goals.report(who, goal_id, task_id, { markdown }));
    if (role && !task_id) return reply(goals.submit(who, goal_id, { role, markdown, input_id, verdict }));
    throw new Error("Use task_id and markdown for named work, or role for the draft/review shortcut");
  });
  server.registerTool("block_step", {
    description: "Record why this chat cannot finish its claimed step. Call next once the issue is resolved.",
    inputSchema: z.strictObject({ ...goalId, role: memberRole.optional(), task_id: z.uuid().optional(), reason: z.string().trim().min(1).max(1000) }), annotations: write,
  }, (v, extra) => {
    const who = actor(extra._meta);
    if (v.task_id && !v.role) return reply(goals.report(who, v.goal_id, v.task_id, { reason: v.reason }));
    if (v.role && !v.task_id) return reply(goals.block(who, v.goal_id, v.role, v.reason));
    throw new Error("Specify task_id or a shortcut role");
  });

  const stop = mode === "channel" ? watchChannel(server, goals, local, () => actor(), claimedHere) : undefined;
  return () => { stop?.(); lock?.close(); goals.close(); };
}

function watchChannel(server: McpServer, goals: Goals, local: Actor, acquire: () => Actor, claimedHere: Set<string>) {
  // Claude acknowledges work via next, not by receiving an MCP notification.
  const sent = new Map<string, number>();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  async function poll() {
    try {
      const active = new Set<string>();
      for (const row of goals.outstanding(local)) {
        acquire();
        const id = row.status === "submitted" ? "result:" + row.task_id : String(row.task_id ?? row.id);
        active.add(id);
        if (row.status === "running" && claimedHere.has(id)) continue;
        if (Date.now() - (sent.get(id) ?? 0) < 60_000) continue;
        await server.server.notification({
          method: "notifications/claude/channel",
          params: { content: "Weft has work or a result. Call next with goal_id and task_id when supplied. Execute a returned task and submit_step, or read the returned result.",
            meta: { goal_id: String(row.id), role: String(row.role), ...(row.task_id && { task_id: String(row.task_id) }) } },
        });
        sent.set(id, Date.now());
      }
      for (const id of claimedHere) if (!active.has(id)) claimedHere.delete(id);
      for (const id of sent.keys()) if (!active.has(id)) sent.delete(id);
    } catch (error) {
      if (!closed) process.stderr.write(`weft channel: ${String(error)}\n`);
    } finally {
      if (!closed) timer = setTimeout(() => void poll(), 1000);
    }
  }
  server.server.oninitialized = () => { void poll(); };
  return () => { closed = true; clearTimeout(timer); };
}

export async function goalGateway(mode: Mode) {
  const server = new McpServer({ name: "weft", version: "0.1.0" }, {
    capabilities: mode === "channel" ? { experimental: { "claude/channel": {} } } : {},
    instructions: "Collaborate by name: join goals, assign work to members, and return results to senders. On a Weft channel event call next with its goal_id and task_id if present. Complete a returned task via submit_step or report a blocker via block_step.",
  });
  server.server.onclose = registerGoals(server, mode);
  await server.connect(new StdioServerTransport());
  process.stdin.once("end", () => { void server.close(); });
}
