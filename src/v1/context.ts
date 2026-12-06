import { chmodSync, closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { call } from "./client.js";
import { WeftError } from "./errors.js";

export type ContextFile = {
  version: 1;
  context_id: string;
  credential: string;
  current_goal_id?: string;
};

export function resolveContextPath(explicit?: string): string | undefined {
  const value = (explicit ?? process.env.WEFT_CONTEXT)?.trim();
  return value ? path.resolve(value) : undefined;
}

export function requireContextPath(explicit?: string): string {
  const resolved = resolveContextPath(explicit);
  if (!resolved) {
    throw new WeftError(
      "NO_CONTEXT",
      "未设置上下文：为每个聊天设置独立的 WEFT_CONTEXT（例如 export WEFT_CONTEXT=\"$HOME/.weft/contexts/my-chat\"），或在命令中传 --context PATH",
    );
  }
  return resolved;
}

export function readContext(file: string): ContextFile | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new WeftError("NO_CONTEXT", `无法读取上下文文件 ${file}：${(error as Error).message}`);
  }
  try {
    const data = JSON.parse(text) as Partial<ContextFile>;
    if (data.version === 1 && typeof data.context_id === "string" && typeof data.credential === "string") {
      return {
        version: 1,
        context_id: data.context_id,
        credential: data.credential,
        ...(typeof data.current_goal_id === "string" && { current_goal_id: data.current_goal_id }),
      };
    }
  } catch {
    // Fall through to the corruption error below.
  }
  throw new WeftError("NO_CONTEXT", `上下文文件已损坏：${file}（可删除后重新 goal create/join）`);
}

export function writeContext(file: string, data: ContextFile): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const fd = openSync(temporary, "w", 0o600);
  try {
    writeSync(fd, JSON.stringify(data, null, 2) + "\n");
  } finally {
    closeSync(fd);
  }
  chmodSync(temporary, 0o600);
  renameSync(temporary, file);
}

/**
 * Publishes a first context without overwriting one that another process
 * created concurrently. The temp file is fully written before the hard link,
 * so a reader can never observe a partial file; link() fails with EEXIST when
 * a winner already exists.
 */
function publishContext(file: string, data: ContextFile): boolean {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const fd = openSync(temporary, "w", 0o600);
  try {
    writeSync(fd, JSON.stringify(data, null, 2) + "\n");
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(temporary, 0o600);
    linkSync(temporary, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      // The winner may already have cleaned up its temp file.
    }
  }
}

/**
 * First use of a per-chat context: the service issues the credential, the CLI
 * persists it atomically with 0600 permissions. The file is the only place a
 * credential lives; every short-lived CLI process reuses it. Concurrent first
 * calls agree on one identity: only the process that publishes the file wins,
 * and every caller returns the published context.
 */
export async function ensureContext(file: string, socket?: string): Promise<{ path: string; data: ContextFile }> {
  const existing = readContext(file);
  if (existing) return { path: file, data: existing };
  const created = (await call("context.create", { socket })) as { context_id: string; credential: string };
  const data: ContextFile = { version: 1, context_id: created.context_id, credential: created.credential };
  if (publishContext(file, data)) return { path: file, data };
  // Another process published first; its credential is the one in effect.
  const winner = readContext(file);
  if (!winner) {
    throw new WeftError("NO_CONTEXT", `上下文文件发布失败：${file}（可删除后重试）`);
  }
  return { path: file, data: winner };
}
