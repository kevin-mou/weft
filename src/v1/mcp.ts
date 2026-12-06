import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { call } from "./client.js";
import { ensureContext, readContext, requireContextPath, resolveContextPath, writeContext, type ContextFile } from "./context.js";
import { WeftError } from "./errors.js";
import type { Auth } from "./protocol.js";

const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const goalArg = z.string().min(1).max(120).optional().describe("Goal ID; defaults to this context's current goal.");
const memberName = z.string().min(1).max(64).describe("Member name inside the goal (letters, digits, _ or -).");
const requestKey = z.string().min(1).max(100).describe("Idempotency key: reuse it when retrying the same request.");
const sessionArg = z.string().min(1).max(200).optional()
  .describe("Host session id to record on this membership; defaults to WEFT_SESSION_ID.");

function envSessionId(): string | undefined {
  const value = process.env.WEFT_SESSION_ID?.trim();
  return value ? value : undefined;
}

const planStep = z.strictObject({
  id: z.string().min(1).max(64).describe("Step key, unique within the plan; later steps reference it in inputs/onReject/independentOf."),
  to: memberName,
  instruction: z.string().min(1),
  role: z.string().min(1).max(64).optional(),
  inputs: z.array(z.string().min(1).max(64)).optional().describe("Earlier step keys whose artifacts this step receives."),
  decision: z.boolean().optional().describe("True for review steps that must submit approve or changes_requested."),
  onReject: z.string().min(1).max(64).optional().describe("Earlier step key to rework when this decision step rejects."),
  independentOf: z.string().min(1).max(64).optional().describe("Input step key whose author must differ from this reviewer."),
});
const planSchema = z.strictObject({
  title: z.string().min(1),
  steps: z.array(planStep).min(1).max(50),
});

export type McpOptions = {
  /** Explicit context file from `weft mcp --context PATH`; falls back to WEFT_CONTEXT. */
  contextPath?: string;
  channel?: boolean;
};

/**
 * Stdio MCP facade over the same application commands the CLI uses: every tool
 * call goes through the service socket, so MCP hosts (ChatGPT desktop, Claude,
 * Codex, or a tunnel in front of this server) never become a second writer.
 */
export async function runMcp(options: McpOptions = {}): Promise<void> {
  const configured = options.channel ? requireContextPath(options.contextPath) : options.contextPath;

  function contextFile(): string {
    return requireContextPath(configured);
  }

  async function ensure(): Promise<{ file: string; data: ContextFile }> {
    const file = contextFile();
    const { data } = await ensureContext(file);
    return { file, data };
  }

  function existing(): { file: string; auth: Auth; data: ContextFile } {
    const file = contextFile();
    const data = readContext(file);
    if (!data) {
      throw new WeftError(
        "NO_CONTEXT",
        "此聊天尚未初始化 Weft 上下文：先调用 weft_goal_create 或 weft_goal_join，并确认 MCP 服务使用该聊天的 WEFT_CONTEXT（或 --context）",
      );
    }
    return { file, auth: authOf(data), data };
  }

  function goalId(data: ContextFile, explicit?: string): string {
    const id = explicit ?? data.current_goal_id;
    if (!id) {
      throw new WeftError("NO_CURRENT_GOAL", "没有当前 Goal：先 weft_goal_create / weft_goal_join，或用 weft_goal_use 切换，或传入 goal_id");
    }
    return id;
  }

  const server = new McpServer({ name: "weft", version: "1.0.0" }, {
    ...(options.channel && { capabilities: { experimental: { "claude/channel": {} } } }),
    instructions:
      "Weft is a persistent goal-collaboration service. Create or join a goal, watch weft_inbox for ready steps and results, claim a step before working, and submit Markdown with weft_task_submit. Read inputs with weft_artifact_read. Reuse the same key when retrying a send or create. Decision steps require decision approve or changes_requested plus the review opinion as markdown. Errors return {error:{code,message}}; on NO_CONTEXT the host must be configured with this chat's WEFT_CONTEXT."
      + (options.channel ? " On a Weft channel notification, use weft_task_claim with its goal_id and step_id. Use the returned instruction and input_ids, then submit or report a blocker with the same goal_id. If the step is no longer ready or accessible, stop." : ""),
  });
  if (options.channel) watchChannel(server, contextFile());

  server.registerTool("weft_status", {
    description: "Show this context's member, current goal and todo counts.",
    inputSchema: z.strictObject({ goal_id: goalArg }),
    annotations: read,
  }, (args) => toolCall(async () => {
    const { auth, data } = existing();
    return await call("status", { auth, payload: { goal_id: goalId(data, args.goal_id) } });
  }));

  server.registerTool("weft_goal_list", {
    description: "List goals on this machine and whether this context has joined them.",
    inputSchema: z.strictObject({}),
    annotations: read,
  }, () => toolCall(async () => {
    const file = resolveContextPath(configured);
    const data = file ? readContext(file) : undefined;
    return await call("goal.list", data ? { auth: authOf(data) } : {});
  }));

  server.registerTool("weft_goal_create", {
    description: "Create a goal and join it as `name`. Reuse `key` on retry; the same key and title return the original goal.",
    inputSchema: z.strictObject({
      title: z.string().min(1), name: memberName, key: requestKey, session_id: sessionArg,
    }),
    annotations: write,
  }, (args) => toolCall(async () => {
    const { file, data } = await ensure();
    const sessionId = args.session_id ?? envSessionId();
    const result = await call("goal.create", {
      auth: authOf(data),
      payload: {
        title: args.title, name: args.name, key: args.key,
        ...(sessionId !== undefined && { session_id: sessionId }),
      },
    }) as { goal_id: string };
    writeContext(file, { ...data, current_goal_id: result.goal_id });
    return result;
  }));

  server.registerTool("weft_goal_join", {
    description: "Join an existing goal as `name` and make it current. Use recover only to take back a name whose context was lost; it revokes the old context.",
    inputSchema: z.strictObject({
      goal_id: z.string().min(1), name: memberName, recover: z.boolean().optional(), session_id: sessionArg,
    }),
    annotations: write,
  }, (args) => toolCall(async () => {
    const { file, data } = await ensure();
    const sessionId = args.session_id ?? envSessionId();
    const result = await call("goal.join", {
      auth: authOf(data),
      payload: {
        goal_id: args.goal_id, name: args.name, recover: args.recover === true,
        ...(sessionId !== undefined && { session_id: sessionId }),
      },
    }) as { goal_id: string };
    writeContext(file, { ...data, current_goal_id: result.goal_id });
    return result;
  }));

  server.registerTool("weft_goal_use", {
    description: "Switch this context's current goal.",
    inputSchema: z.strictObject({ goal_id: z.string().min(1) }),
    annotations: write,
  }, (args) => toolCall(async () => {
    const { file, auth, data } = existing();
    const result = await call("goal.use", { auth, payload: { goal_id: args.goal_id } }) as { goal_id: string };
    writeContext(file, { ...data, current_goal_id: result.goal_id });
    return result;
  }));

  server.registerTool("weft_inbox", {
    description: "Read this member's inbox: ready steps, claimed attempts and unread results. Read-only. With after plus wait, long-poll for changes.",
    inputSchema: z.strictObject({
      goal_id: goalArg,
      after: z.number().int().min(0).optional().describe("Cursor from a previous inbox response."),
      wait: z.boolean().optional().describe("With after: wait until something changes or timeout_ms elapses."),
      timeout_ms: z.number().int().min(1).max(120_000).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    annotations: read,
  }, (args) => toolCall(async () => {
    const { auth, data } = existing();
    if (args.wait === true && args.after === undefined) {
      throw new WeftError("INVALID_REQUEST", "wait 需要配合 after 游标使用");
    }
    return await call("inbox", {
      auth,
      payload: {
        goal_id: goalId(data, args.goal_id),
        ...(args.after !== undefined && { after: args.after }),
        ...(args.wait === true && { wait: true }),
        ...(args.timeout_ms !== undefined && { timeout_ms: args.timeout_ms }),
        ...(args.limit !== undefined && { limit: args.limit }),
      },
    });
  }));

  server.registerTool("weft_task_send", {
    description: "Assign a single-step task to a goal member. Reuse key when retrying; the same key and content return the original task.",
    inputSchema: z.strictObject({
      goal_id: goalArg,
      to: memberName,
      instruction: z.string().min(1),
      key: requestKey,
      input_id: z.string().min(1).optional().describe("Artifact ID handed to the recipient when it claims."),
    }),
    annotations: write,
  }, (args) => toolCall(async () => {
    const { auth, data } = existing();
    return await call("task.send", {
      auth,
      payload: {
        goal_id: goalId(data, args.goal_id),
        to: args.to,
        instruction: args.instruction,
        key: args.key,
        ...(args.input_id !== undefined && { input_id: args.input_id }),
      },
    });
  }));

  server.registerTool("weft_task_create", {
    description: "Create a multi-step task from a frozen plan. Steps run in order; inputs receive earlier steps' artifacts. Decision steps need onReject; independentOf enforces a different author for that input. Reuse key on retry.",
    inputSchema: z.strictObject({ goal_id: goalArg, plan: planSchema, key: requestKey }),
    annotations: write,
  }, (args) => toolCall(async () => {
    const { auth, data } = existing();
    return await call("task.create", { auth, payload: { goal_id: goalId(data, args.goal_id), plan: args.plan, key: args.key } });
  }));

  server.registerTool("weft_task_show", {
    description: "Show a task: status, steps, attempts, artifacts and the reason it is stuck.",
    inputSchema: z.strictObject({ goal_id: goalArg, task_id: z.string().min(1) }),
    annotations: read,
  }, (args) => toolCall(async () => {
    const { auth, data } = existing();
    return await call("task.show", { auth, payload: { goal_id: goalId(data, args.goal_id), task_id: args.task_id } });
  }));

  server.registerTool("weft_task_claim", {
    description: "Claim a ready step assigned to this member. Returns the attempt_id and fixed input artifact IDs. Claim before doing the work.",
    inputSchema: z.strictObject({ goal_id: goalArg, step_id: z.string().min(1) }),
    annotations: write,
  }, (args) => toolCall(async () => {
    const { auth, data } = existing();
    return await call("task.claim", { auth, payload: { goal_id: goalId(data, args.goal_id), step_id: args.step_id } });
  }));

  server.registerTool("weft_task_submit", {
    description: "Submit the result of a claimed attempt: Markdown or a git repo + commit SHA, and on decision steps decision approve or changes_requested with the opinion as markdown. Replays return the original receipt.",
    inputSchema: z.strictObject({
      goal_id: goalArg,
      attempt_id: z.string().min(1),
      markdown: z.string().min(1).optional().describe("Deliverable body, or the review opinion on a decision step."),
      repo: z.string().min(1).optional().describe("Repository identifier; requires commit_sha and no markdown."),
      commit_sha: z.string().min(1).optional(),
      decision: z.enum(["approve", "changes_requested"]).optional(),
    }),
    annotations: write,
  }, (args) => toolCall(async () => {
    const { auth, data } = existing();
    return await call("task.submit", {
      auth,
      payload: {
        goal_id: goalId(data, args.goal_id),
        attempt_id: args.attempt_id,
        ...contentOf(args.markdown, args.repo, args.commit_sha),
        ...(args.decision !== undefined && { decision: args.decision }),
      },
    });
  }));

  server.registerTool("weft_task_block", {
    description: "Report why this member cannot finish a claimed attempt. After resolving it, call weft_task_resume with the step_id.",
    inputSchema: z.strictObject({ goal_id: goalArg, attempt_id: z.string().min(1), reason: z.string().min(1) }),
    annotations: write,
  }, (args) => toolCall(async () => {
    const { auth, data } = existing();
    return await call("task.block", {
      auth,
      payload: { goal_id: goalId(data, args.goal_id), attempt_id: args.attempt_id, reason: args.reason },
    });
  }));

  server.registerTool("weft_task_resume", {
    description: "Make a blocked step ready again after the blocker is resolved.",
    inputSchema: z.strictObject({ goal_id: goalArg, step_id: z.string().min(1) }),
    annotations: write,
  }, (args) => toolCall(async () => {
    const { auth, data } = existing();
    return await call("task.resume", { auth, payload: { goal_id: goalId(data, args.goal_id), step_id: args.step_id } });
  }));

  server.registerTool("weft_task_retry", {
    description: "Task sender only: reopen the round that a decision step rejected. The service derives the rework step from the frozen plan.",
    inputSchema: z.strictObject({ goal_id: goalArg, task_id: z.string().min(1), round: z.number().int().min(0) }),
    annotations: write,
  }, (args) => toolCall(async () => {
    const { auth, data } = existing();
    return await call("task.retry", {
      auth,
      payload: { goal_id: goalId(data, args.goal_id), task_id: args.task_id, round: args.round },
    });
  }));

  server.registerTool("weft_task_cancel", {
    description: "Task sender or goal creator: cancel a task that has not completed.",
    inputSchema: z.strictObject({ goal_id: goalArg, task_id: z.string().min(1) }),
    annotations: write,
  }, (args) => toolCall(async () => {
    const { auth, data } = existing();
    return await call("task.cancel", { auth, payload: { goal_id: goalId(data, args.goal_id), task_id: args.task_id } });
  }));

  server.registerTool("weft_task_bind", {
    description: "Goal creator only: assign a receiver to an imported step that shows as unassigned (待指定成员) after a legacy migration.",
    inputSchema: z.strictObject({ goal_id: goalArg, step_id: z.string().min(1), to: memberName }),
    annotations: write,
  }, (args) => toolCall(async () => {
    const { auth, data } = existing();
    return await call("task.bind", {
      auth,
      payload: { goal_id: goalId(data, args.goal_id), step_id: args.step_id, to: args.to },
    });
  }));

  server.registerTool("weft_artifact_put", {
    description: "Save an immutable artifact (Markdown or a git repo + commit SHA) in the current goal and return its artifact_id.",
    inputSchema: z.strictObject({
      goal_id: goalArg,
      markdown: z.string().min(1).optional(),
      repo: z.string().min(1).optional(),
      commit_sha: z.string().min(1).optional(),
    }),
    annotations: write,
  }, (args) => toolCall(async () => {
    const { auth, data } = existing();
    return await call("artifact.put", {
      auth,
      payload: { goal_id: goalId(data, args.goal_id), ...contentOf(args.markdown, args.repo, args.commit_sha) },
    });
  }));

  server.registerTool("weft_artifact_read", {
    description: "Read an artifact by ID, including the Markdown body or git reference.",
    inputSchema: z.strictObject({ artifact_id: z.string().min(1) }),
    annotations: read,
  }, (args) => toolCall(async () => {
    const { auth } = existing();
    return await call("artifact.read", { auth, payload: { artifact_id: args.artifact_id } });
  }));

  await server.connect(new StdioServerTransport());
  process.stdin.once("end", () => { void server.close(); });
}

function watchChannel(server: McpServer, file: string): void {
  const controller = new AbortController();
  const notified = new Map<string, string>();
  let timer: NodeJS.Timeout | undefined;
  let lastError: string | undefined;

  async function poll() {
    try {
      const context = readContext(file);
      const goalId = context?.current_goal_id;
      if (!context || !goalId) {
        notified.clear();
        return;
      }
      const inbox = await call("inbox", {
        auth: authOf(context), payload: { goal_id: goalId }, signal: controller.signal,
      }) as { ready: Array<{ step_id: string; ready_at: string }>; claimed: unknown[] };
      const current = readContext(file);
      if (controller.signal.aborted || current?.context_id !== context.context_id || current.current_goal_id !== goalId) return;

      const ready = new Set(inbox.ready.map((step) => step.step_id));
      for (const stepId of notified.keys()) {
        if (!ready.has(stepId)) notified.delete(stepId);
      }
      lastError = undefined;
      if (inbox.claimed.length) return;
      const next = inbox.ready.find((step) => notified.get(step.step_id) !== step.ready_at);
      if (!next) return;
      await server.server.notification({
        method: "notifications/claude/channel",
        params: {
          content: "A Weft step is ready. Claim it with weft_task_claim using the goal_id and step_id below.",
          meta: { goal_id: goalId, step_id: next.step_id },
        },
      });
      notified.set(next.step_id, next.ready_at);
    } catch (error) {
      const message = (error as Error).message;
      if (!controller.signal.aborted && lastError !== message) {
        process.stderr.write(`weft channel: ${message}\n`);
        lastError = message;
      }
    } finally {
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 1_000);
    }
  }

  server.server.oninitialized = () => { void poll(); };
  server.server.onclose = () => {
    controller.abort();
    clearTimeout(timer);
  };
}

function authOf(data: ContextFile): Auth {
  return { context_id: data.context_id, credential: data.credential };
}

function contentOf(markdown?: string, repo?: string, commit_sha?: string): { markdown?: string; repo?: string; commit_sha?: string } {
  if (markdown !== undefined && (repo !== undefined || commit_sha !== undefined)) {
    throw new WeftError("INVALID_REQUEST", "markdown 与 repo/commit_sha 只能二选一");
  }
  if (markdown === undefined && (repo === undefined || commit_sha === undefined)) {
    throw new WeftError("INVALID_REQUEST", "需要 markdown，或同时提供 repo 与 commit_sha");
  }
  return {
    ...(markdown !== undefined && { markdown }),
    ...(repo !== undefined && { repo }),
    ...(commit_sha !== undefined && { commit_sha }),
  };
}

async function toolCall(run: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return reply(await run());
  } catch (error) {
    const code = error instanceof WeftError ? error.code : "INTERNAL";
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: "text", text: JSON.stringify({ error: { code, message } }) }],
      isError: true,
    };
  }
}

function reply(data: unknown): CallToolResult {
  const structured = data !== null && typeof data === "object" && !Array.isArray(data)
    ? { structuredContent: data as Record<string, unknown> }
    : {};
  return { content: [{ type: "text", text: JSON.stringify(data) }], ...structured };
}
