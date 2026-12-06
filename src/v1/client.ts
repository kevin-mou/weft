import net from "node:net";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { WeftError, isErrorCode } from "./errors.js";
import type { Auth, WireRequest, WireResponse } from "./protocol.js";

export function clientHome(): string {
  const configured = process.env.WEFT_HOME?.trim();
  return configured ? path.resolve(configured) : path.join(os.homedir(), ".weft");
}

export function socketPath(home = clientHome()): string {
  return path.join(home, "v1", "weft.sock");
}

/**
 * One request per connection: write a line, read one response line, close.
 * `inbox --wait` simply keeps the connection open until the service answers.
 */
export async function call(
  command: string,
  options: { auth?: Auth; payload?: unknown; socket?: string; signal?: AbortSignal } = {},
): Promise<unknown> {
  const socketFile = options.socket ?? socketPath();
  const request: WireRequest = {
    command,
    ...(options.auth ? { auth: options.auth } : {}),
    ...(options.payload !== undefined ? { payload: options.payload } : {}),
  };
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketFile);
    let buffer = "";
    let settled = false;
    function cleanup() {
      options.signal?.removeEventListener("abort", onAbort);
    }
    function fail(error: WeftError) {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    }
    function onAbort() {
      fail(new WeftError("SERVICE_UNAVAILABLE", "请求已中止"));
    }
    if (options.signal) {
      if (options.signal.aborted) {
        fail(new WeftError("SERVICE_UNAVAILABLE", "请求已中止"));
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    socket.on("connect", () => {
      socket.write(JSON.stringify(request) + "\n");
    });
    const decoder = new StringDecoder("utf8");
    socket.on("data", (chunk) => {
      // Responses can arrive split inside a multi-byte character; decode the
      // stream instead of treating each TCP read as complete UTF-8.
      buffer += decoder.write(chunk);
      if (settled) return;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      settled = true;
      cleanup();
      try {
        const response = JSON.parse(buffer.slice(0, index)) as WireResponse;
        socket.end();
        if (response.ok) {
          resolve(response.result);
        } else {
          const code = isErrorCode(response.error.code) ? response.error.code : "INTERNAL";
          reject(new WeftError(code, response.error.message));
        }
      } catch {
        socket.end();
        reject(new WeftError("INTERNAL", "服务返回了无法解析的响应"));
      }
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED" || error.code === "ENOTDIR" || error.code === "EACCES") {
        fail(new WeftError("SERVICE_UNAVAILABLE", `Weft 服务未运行；请先在终端执行 weft serve（socket: ${socketFile}）`));
      } else {
        fail(new WeftError("SERVICE_UNAVAILABLE", `无法连接 Weft 服务：${error.message}`));
      }
    });
    socket.on("close", () => {
      if (!settled) fail(new WeftError("SERVICE_UNAVAILABLE", "Weft 服务连接中断"));
    });
  });
}
