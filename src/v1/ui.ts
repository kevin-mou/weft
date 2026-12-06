import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { call } from "./client.js";
import { readContext, requireContextPath } from "./context.js";
import { WeftError } from "./errors.js";
import type { Auth } from "./protocol.js";

export type UiOptions = {
  /** Context file from --context or WEFT_CONTEXT; the UI acts read-only as this member. */
  contextPath?: string;
  /** Service socket; defaults to the client's WEFT_HOME socket. */
  socket?: string;
  /** Fixed port; 0 (default) picks a free one. */
  port?: number;
  /** Interface to bind; loopback only by default. */
  host?: string;
};

export type UiHandle = {
  /** Full URL including the access token. */
  url: string;
  token: string;
  port: number;
  close: () => Promise<void>;
};

const UI_FILE = fileURLToPath(new URL("./ui/index.html", import.meta.url));

/**
 * Read-only local observer. It reuses the same application commands the CLI
 * calls over the service socket, so the UI can never become a second writer.
 * Every API request needs the per-process token printed in the URL; the HTTP
 * layer holds the context credential and never exposes it to the page.
 */
export async function createUiServer(options: UiOptions = {}): Promise<UiHandle> {
  const file = requireContextPath(options.contextPath);
  const data = readContext(file);
  if (!data) {
    throw new WeftError(
      "NO_CONTEXT",
      "此聊天尚未初始化 Weft 上下文：先执行 weft goal create/join（检查 WEFT_CONTEXT 是否指向该聊天的上下文文件）",
    );
  }
  const auth: Auth = { context_id: data.context_id, credential: data.credential };
  const token = randomBytes(16).toString("hex");
  const page = readFileSync(UI_FILE, "utf8");
  const host = options.host ?? "127.0.0.1";
  const socket = options.socket;
  const service = (command: string, payload?: object) => call(command, {
    auth,
    ...(socket !== undefined && { socket }),
    ...(payload !== undefined && { payload }),
  });

  async function route(url: URL): Promise<unknown> {
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    // ["api", "goals"] | ["api", "goals", goalId, resource] | ["api", "goals", goalId, "tasks", taskId]
    if (parts[0] !== "api") throw new WeftError("INVALID_REQUEST", "未知路径");
    if (parts.length === 2 && parts[1] === "goals") {
      return await service("goal.list");
    }
    if (parts.length >= 4 && parts[1] === "goals") {
      const goalId = parts[2];
      if (parts[3] === "members" && parts.length === 4) {
        return await service("goal.members", { goal_id: goalId });
      }
      if (parts[3] === "tasks" && parts.length === 4) {
        return await service("goal.tasks", { goal_id: goalId });
      }
      if (parts[3] === "tasks" && parts.length === 5) {
        return await service("task.show", { goal_id: goalId, task_id: parts[4] });
      }
      if (parts[3] === "events" && parts.length === 4) {
        const after = numeric(url.searchParams.get("after"));
        const limit = numeric(url.searchParams.get("limit"));
        return await service("goal.events", {
          goal_id: goalId,
          ...(after !== undefined && { after }),
          ...(limit !== undefined && { limit }),
        });
      }
    }
    throw new WeftError("INVALID_REQUEST", "未知路径");
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      sendError(response, error);
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method !== "GET") {
      send(response, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "只读接口只支持 GET" } });
      return;
    }
    if (url.pathname === "/") {
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      response.end(page);
      return;
    }
    if (!url.pathname.startsWith("/api/")) {
      send(response, 404, { error: { code: "NOT_FOUND", message: "未知路径" } });
      return;
    }
    const supplied = request.headers["x-weft-token"] ?? url.searchParams.get("token");
    if (supplied !== token) {
      send(response, 401, { error: { code: "UNAUTHORIZED", message: "缺少或错误的管理令牌；请使用 weft ui 打印的完整 URL" } });
      return;
    }
    send(response, 200, await route(url));
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://${host}:${port}/?token=${token}`,
    token,
    port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Foreground `weft ui`; prints the tokenized URL and waits for Ctrl-C. */
export async function runUi(options: UiOptions = {}): Promise<void> {
  const handle = await createUiServer(options);
  process.stderr.write(`weft ui: ${handle.url}\n（按 Ctrl-C 停止）\n`);
  await new Promise<void>((resolve) => {
    const stop = () => {
      void handle.close().finally(resolve);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

function numeric(value: string | null): number | undefined {
  if (value === null || value === "") return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function send(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) return;
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

function sendError(response: ServerResponse, error: unknown): void {
  const weft = error instanceof WeftError
    ? error
    : new WeftError("INTERNAL", error instanceof Error ? error.message : String(error));
  const status = weft.code === "NOT_A_MEMBER" ? 403
    : weft.code === "UNKNOWN_GOAL" ? 404
      : weft.code === "NO_CONTEXT" ? 401
        : weft.code === "INVALID_REQUEST" ? 400
          : 500;
  send(response, status, { error: { code: weft.code, message: weft.message } });
}
