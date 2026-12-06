import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Weft } from "./app.js";
import { WeftError } from "./errors.js";
import type { WireRequest, WireResponse } from "./protocol.js";

export function weftHome(): string {
  const configured = process.env.WEFT_HOME?.trim();
  return configured ? path.resolve(configured) : path.join(os.homedir(), ".weft");
}

export function servicePaths(home = weftHome()) {
  const data = path.join(home, "v1");
  return {
    data,
    database: path.join(data, "weft.sqlite"),
    socket: path.join(data, "weft.sock"),
    lock: path.join(data, "serve.pid"),
  };
}

export type ServerHandle = {
  alreadyRunning: boolean;
  socketPath: string;
  close: () => Promise<void>;
};

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The lock file is created with O_EXCL. A set-but-dead PID means the previous
 * server crashed; only the process that wins the lock retry may remove the
 * stale socket it finds.
 */
export function acquireLock(lockPath: string): boolean {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let pid = 0;
    try {
      pid = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
    } catch {
      pid = 0;
    }
    if (Number.isSafeInteger(pid) && pid > 0 && processAlive(pid)) return false;
    try {
      unlinkSync(lockPath);
    } catch {
      // Another starter already removed it; the next attempt races fairly.
    }
  }
  throw new WeftError("SERVICE_UNAVAILABLE", "无法取得服务单实例锁，请稍后重试");
}

export function releaseLock(lockPath: string) {
  try {
    if (readFileSync(lockPath, "utf8").trim() === String(process.pid)) unlinkSync(lockPath);
  } catch {
    // Already gone; nothing to release.
  }
}

export async function startServer(options: { home?: string } = {}): Promise<ServerHandle> {
  const home = options.home ?? weftHome();
  const paths = servicePaths(home);
  mkdirSync(paths.data, { recursive: true, mode: 0o700 });
  if (!acquireLock(paths.lock)) {
    return { alreadyRunning: true, socketPath: paths.socket, close: async () => {} };
  }
  try {
    unlinkSync(paths.socket);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      releaseLock(paths.lock);
      throw error;
    }
  }
  const app = new Weft(home);
  const connections = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    socket.on("error", () => {});
    let buffer = "";
    const decoder = new StringDecoder("utf8");
    socket.on("data", (chunk) => {
      // A TCP read can split a multi-byte character; decode across chunks so
      // a valid JSON line is never assembled from replacement characters.
      buffer += decoder.write(chunk);
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      void respond(socket, line);
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once("error", onError);
      server.listen(paths.socket, () => {
        server.off("error", onError);
        resolve();
      });
    });
  } catch (error) {
    app.close();
    releaseLock(paths.lock);
    throw error;
  }
  chmodSync(paths.socket, 0o600);

  async function respond(socket: net.Socket, line: string) {
    let response: WireResponse;
    try {
      const request = JSON.parse(line) as WireRequest;
      if (!request || typeof request.command !== "string") {
        throw new WeftError("INVALID_REQUEST", "请求缺少命令");
      }
      response = { ok: true, result: await app.handle(request) };
    } catch (error) {
      if (error instanceof WeftError) {
        response = { ok: false, error: { code: error.code, message: error.message } };
      } else {
        process.stderr.write(`weft serve: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
        response = { ok: false, error: { code: "INTERNAL", message: "服务内部错误" } };
      }
    }
    socket.end(JSON.stringify(response) + "\n");
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    const drained = new Promise<void>((resolve) => server.close(() => resolve()));
    // Long-polling inbox requests would otherwise keep the server open until
    // their timeout; drop them before waiting for the listener to drain.
    for (const socket of connections) socket.destroy();
    connections.clear();
    await drained;
    app.close();
    try {
      unlinkSync(paths.socket);
    } catch {
      // Socket already removed.
    }
    releaseLock(paths.lock);
  };

  return { alreadyRunning: false, socketPath: paths.socket, close };
}
