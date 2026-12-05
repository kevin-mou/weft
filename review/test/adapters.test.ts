import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { diffArtifact, freeze, normalizeResult, submitSchema, type PreviousFinding } from "../../src/contracts/review.js";
import { Queue, workerLock } from "../../src/core/queue.js";
import { reviewProfile } from "../../src/review/runner.js";
import { runProcess } from "../../src/adapters/spawn.js";
import { aggregate, type StoredResult } from "../../src/review/aggregate.js";
import { decide } from "../../src/review/policy.js";
import { normalizeProposalResult } from "../../src/proposals/index.js";
import { checkExitCode, parseCheckArgs } from "../../src/ci/index.js";
import { evidenceSandboxSupported, runEvidence } from "../../src/evidence/index.js";
import { cases } from "../benchmark/cases.js";
import { cleanupFixtures, fixture } from "./support.js";

afterEach(cleanupFixtures);

test.skipIf(process.platform !== "darwin")("production Seatbelt rules deny workspace reads, writes, and unrelated executables", () => {
  const { workspace, home } = fixture();
  const apply = (permitted: string, command: string, args: string[]) => spawnSync(
    "/usr/bin/sandbox-exec", ["-p", reviewProfile(realpathSync(permitted), [realpathSync(workspace)]), command, ...args],
    { encoding: "utf8", cwd: home },
  );
  const control = path.join(home, "control.txt");
  writeFileSync(control, "control");
  expect(apply("/bin/cat", "/bin/cat", [control])).toMatchObject({ status: 0, stdout: "control" });
  const read = apply("/bin/cat", "/bin/cat", [path.join(workspace, "example.txt")]);
  expect(read.status).toBe(1);
  expect(read.stderr).toMatch(/not permitted|permission denied/i);
  const target = path.join(workspace, "blocked.txt");
  const write = apply("/usr/bin/touch", "/usr/bin/touch", [target]);
  expect(write.status).toBe(1);
  expect(write.stderr).toMatch(/not permitted|permission denied/i);
  expect(existsSync(target)).toBe(false);
  expect(apply("/bin/cat", "/bin/echo", ["blocked"]).status).not.toBe(0);
});

test("a guarded command stays closed when the watchdog cannot initialize", async () => {
  const { workspace } = fixture();
  const { copyFileSync } = await import("node:fs");
  const { pathToFileURL } = await import("node:url");
  const isolatedRunner = path.join(workspace, "spawn.mjs");
  copyFileSync(path.resolve("dist/src/adapters/spawn.js"), isolatedRunner);
  const marker = path.join(workspace, "started");
  const code = `
    import { runProcess } from ${JSON.stringify(pathToFileURL(isolatedRunner).href)};
    const [cwd, marker] = process.argv.slice(1);
    const result = await runProcess({
      command: "/usr/bin/touch", args: [marker], cwd, env: {}, timeoutMs: 2000,
      onStart: () => { throw new Error("The gate should stay closed"); },
    });
    process.stdout.write(JSON.stringify(result));
  `;
  const result = JSON.parse(execFileSync(process.execPath, [
    "--input-type=module", "-e", code, workspace, marker,
  ], { encoding: "utf8", timeout: 4500 }));
  expect(result).toMatchObject({ groupGone: true, timedOut: false, error: "Watchdog exited before review completed" });
  expect(existsSync(marker)).toBe(false);
});

test("orphaned watchdog cleans the review directory once parent and group are gone", async () => {
  const { workspace } = fixture();
  const cleanup = path.join(workspace, "cleanup");
  mkdirSync(cleanup);
  writeFileSync(path.join(cleanup, "auth.json"), "secret");
  const group = spawn("/bin/sleep", ["30"], { stdio: "ignore", detached: true });
  const groupPid = group.pid;
  if (!groupPid) throw new Error("failed to spawn the test process group");
  const pidFile = path.join(workspace, "watchdog.pid");
  const supervisor = `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    const [watchdog, pgid, deadline, dir, pidFile] = process.argv.slice(1);
    const child = spawn(process.execPath, [watchdog, pgid, deadline, String(process.pid), dir], {
      detached: true, stdio: "ignore", env: { ...process.env, WEFT_WATCHDOG_ACK: "1" },
    });
    writeFileSync(pidFile, String(child.pid));
    child.unref();
    process.exit(0);
  `;
  const launched = spawn(process.execPath, [
    "--input-type=module", "-e", supervisor,
    path.resolve("dist/src/adapters/watchdog.mjs"), String(groupPid),
    String(Date.now() + 60_000), cleanup, pidFile,
  ], { stdio: "ignore" });
  let watchdogPid: number | undefined;
  try {
    await new Promise<void>((resolve) => launched.once("close", () => resolve()));
    watchdogPid = Number(readFileSync(pidFile, "utf8"));
    expect(watchdogPid).toBeGreaterThan(1);
    process.kill(-groupPid, "SIGKILL");
    let alive = true;
    for (let tries = 0; tries < 100; tries++) {
      alive = (() => { try { process.kill(watchdogPid!, 0); return true; } catch { return false; } })();
      if (!alive && !existsSync(cleanup)) break;
      await delay(50);
    }
    expect(alive).toBe(false);
    expect(existsSync(cleanup)).toBe(false);
  } finally {
    try { process.kill(-groupPid, "SIGKILL"); } catch {}
    if (watchdogPid) { try { process.kill(watchdogPid, "SIGKILL"); } catch {} }
  }
}, 10_000);

test("watchdog keeps the review directory while its parent is alive", async () => {
  const { workspace } = fixture();
  const cleanup = path.join(workspace, "cleanup");
  mkdirSync(cleanup);
  writeFileSync(path.join(cleanup, "result.json"), "{}");
  const group = spawn("/bin/sleep", ["30"], { stdio: "ignore", detached: true });
  const groupPid = group.pid;
  if (!groupPid) throw new Error("failed to spawn the test process group");
  const watchdog = spawn(process.execPath, [
    path.resolve("dist/src/adapters/watchdog.mjs"),
    String(groupPid), String(Date.now() + 60_000), String(process.pid), cleanup,
  ], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, WEFT_WATCHDOG_ACK: "1" } });
  try {
    const ready = await new Promise<string>((resolve, reject) => {
      let buffer = "";
      watchdog.stdout!.setEncoding("utf8");
      watchdog.stdout!.on("data", (chunk: string) => {
        buffer += chunk;
        if (buffer === "ready\n") resolve(buffer);
      });
      watchdog.once("exit", () => reject(new Error("watchdog exited before ready")));
    });
    expect(ready).toBe("ready\n");
    process.kill(-groupPid, "SIGKILL");
    await delay(800);
    expect(existsSync(cleanup)).toBe(true);
  } finally {
    watchdog.kill("SIGKILL");
    await new Promise<void>((resolve) => watchdog.once("exit", () => resolve()));
    try { process.kill(-groupPid, "SIGKILL"); } catch {}
  }
}, 10_000);

test("Codex identity accepts recognized metadata and rejects blank or standalone diagnostics", async () => {
  const { workspace } = fixture();
  const { runCodex } = await import("../../src/adapters/codex.js");
  const bin = path.join(workspace, "codex-stub");
  const invoke = (stdout: string, stderr: string, jsonMode: boolean) => {
    writeFileSync(bin, '#!/bin/sh\nprintf "%b" "$CODEX_STDOUT"\nprintf "%b" "$CODEX_STDERR" >&2\n', { mode: 0o700 });
    return runCodex({
      bin, cwd: workspace, codexHome: workspace, prompt: "", jsonMode, timeoutMs: 1000,
      lastMessagePath: path.join(workspace, "none.json"), extraEnv: { CODEX_STDOUT: stdout, CODEX_STDERR: stderr },
    });
  };
  expect((await invoke('{"type":"thread.started","model":""}', "model: diagnostic\n", true)).identity.source)
    .toBe("declared_unverified");
  expect((await invoke('{"type":"turn.started","model":"test-model"}', "", true)).identity)
    .toMatchObject({ source: "exec_metadata", model: "test-model" });
  expect((await invoke("", "model: diagnostic\n", false)).identity.source).toBe("declared_unverified");
  expect((await invoke("", "Reading additional input from stdin...\nOpenAI Codex v0.1.0\n--------\nworkdir: /example\nmodel: test-model\n", false)).identity)
    .toMatchObject({ source: "exec_metadata", model: "test-model" });
});

test("invalid timeout values are rejected before launch", async () => {
  const { workspace } = fixture();
  const marker = path.join(workspace, "started");
  await expect(runProcess({
    command: "/usr/bin/touch", args: [marker], cwd: workspace, env: {}, timeoutMs: 1000.5,
    onStart() {},
  })).rejects.toThrow("Invalid review process timeout");
  expect(existsSync(marker)).toBe(false);
});

test("guarded launches capture the review process start time", async () => {
  const { workspace } = fixture();
  let captured: { group: number; startedAt?: string } | undefined;
  const result = await runProcess({
    command: "/bin/sleep",
    args: ["0.2"],
    cwd: workspace,
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    timeoutMs: 5000,
    onStart: (group, startedAt) => { captured = { group, startedAt }; },
  });
  expect(result.exitCode).toBe(0);
  expect(captured?.group).toBeGreaterThan(1);
  expect(captured?.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
}, 10_000);

test("Claude provider route metadata excludes the token", async () => {
  const { workspace } = fixture();
  const settings = path.join(workspace, "settings.json");
  writeFileSync(settings, JSON.stringify({ env: {
    ANTHROPIC_BASE_URL: "http://127.0.0.1:9999",
    ANTHROPIC_AUTH_TOKEN: "secret-token",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5",
    ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: "deepseek-flash",
    ANTHROPIC_UNRELATED: "ignored",
  }}));
  const { loadClaudeProviderConfig, providerRoute } = await import("../../src/adapters/claude.js");
  const config = loadClaudeProviderConfig(settings);
  expect(config).toBeDefined();
  const route = providerRoute(config!);
  expect(route).toMatchObject({
    source: "cc-switch",
    settings_path: settings,
    base_url_host: "127.0.0.1:9999",
    model_map: { ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: "deepseek-flash" },
  });
  expect(JSON.stringify(route)).not.toContain("secret-token");
});

test("invalid revisions preserve the Git error instead of the size limit", () => {
  const { workspace, state, request } = fixture();
  const queue = new Queue(state, workspace);
  try {
    let message = "";
    try {
      queue.submit({
        ...request,
        idempotency_key: "bad-revision",
        artifact: { ...request.artifact, base_revision: "0".repeat(40) },
      });
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/fatal|not a valid object/i);
    expect(message).not.toMatch(/512 KiB/);
  } finally {
    queue.close();
  }
}, 10_000);

