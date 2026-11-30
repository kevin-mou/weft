import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { freeze, normalizeResult, submitSchema } from "../src/phase1/contract.js";
import { Queue, workerLock } from "../src/phase1/store.js";
import { reviewProfile } from "../src/phase1/review.js";
import { runProcess } from "../src/adapters/spawn.js";

let temp: string | undefined;
function fixture() {
  temp = mkdtempSync(path.join(os.tmpdir(), "weft-phase1-test-"));
  const workspace = path.join(temp, "repo");
  const home = path.join(temp, "home");
  mkdirSync(workspace);
  mkdirSync(home);
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-C", workspace, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Weft Test");
  writeFileSync(path.join(workspace, "example.txt"), "before\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(path.join(workspace, "example.txt"), "after\n");
  git("commit", "-qam", "target");
  return { workspace, home, state: path.join(temp, "state"), request: submitSchema.parse({
    action: "review", review_mode: "cross_review", generator: "claude", members: ["codex"],
    artifact: { type: "git_diff", base_revision: base, target_revision: git("rev-parse", "HEAD") },
    idempotency_key: "request",
  }) };
}
afterEach(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
});

test("recovery, idempotency, frozen input, terminal updates, and exclusive worker lock", () => {
  const { workspace, state, request } = fixture();
  const lock = workerLock(state);
  const first = new Queue(state, workspace);
  const second = new Queue(state, workspace);
  try {
    expect(() => workerLock(state)).toThrow("already owns");
    const handle = first.submit(request);
    writeFileSync(path.join(workspace, "example.txt"), "not committed");
    expect(second.submit(request).review_id).toBe(handle.review_id);
    expect(() => second.submit({ ...request, requirements: ["different"] })).toThrow("Idempotency");
    const old = first.claim("worker-a")!;
    expect(old.input.artifact.content).toContain("+after");
    expect(old.input.artifact.content).not.toContain("not committed");
    first.recordProcess(old.id, old.attempt, 42, "2026-01-01T00:00:00.000Z");
    expect(second.get(old.id).attempts.at(-1)).toMatchObject({
      process_group: 42, process_started_at: "2026-01-01T00:00:00.000Z",
    });
    second.recover((group, startedAt) => group === 42 && startedAt === "2026-01-01T00:00:00.000Z");
    const current = second.claim("worker-b")!;
    expect(current.attempt).not.toBe(old.attempt);
    first.finish(old.id, old.attempt, "succeeded", null, {});
    expect(second.get(current.id).status).toBe("running");
    second.cancel(current.id);
    first.finish(current.id, current.attempt, "succeeded", null, {});
    expect(second.get(current.id)).toMatchObject({ status: "cancelled", result: null });
    const missing = first.submit({ ...request, idempotency_key: "missing-process" });
    first.claim("worker-b");
    second.recover(() => true);
    expect(second.get(missing.review_id)).toMatchObject({ status: "failed", reason: "RECOVERY_PROCESS_NOT_CONFIRMED" });
  } finally {
    first.close();
    second.close();
    lock.close();
  }
});

test("coverage downgrade preserves raw verdict and validates frozen paths", () => {
  const { workspace, request } = fixture();
  const input = freeze(workspace, request);
  const result = {
    verdict: "pass", findings: [], scope_note: "",
    coverage: { checked_criteria: ["unknown"], unchecked_criteria: [],
      inspected_artifacts: ["unknown"], limitations: [] },
  };
  expect(normalizeResult(input, result)).toMatchObject({
    verdict: "inconclusive", verdict_raw: "pass", reason_codes: ["INSUFFICIENT_COVERAGE"],
  });
  expect(normalizeResult(input, { ...result, coverage: {
    ...result.coverage, checked_criteria: input.criteria.map(({ id }) => id), inspected_artifacts: ["example.txt"],
  } }).verdict).toBe("pass");
  expect(() => normalizeResult(input, { verdict: "pass" })).toThrow();
});

test("MCP submit, reconnect and cancel through the built CLI", async () => {
  const { workspace, home, request } = fixture();
  const cli = path.resolve("dist/src/cli.js");
  const connect = async () => {
    const client = new Client({ name: "weft-test", version: "1.0.0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, "gateway", workspace], env: { HOME: home },
    }));
    return client;
  };
  const client = await connect();
  const submitted = await client.callTool({ name: "weft.submit", arguments: request })
    .finally(() => client.close());
  const handle = submitted.structuredContent as { review_id: string };
  expect(handle).toMatchObject({ status: "queued" });
  const reconnect = await connect();
  try {
    const args = { review_id: handle.review_id };
    expect((await reconnect.callTool({ name: "weft.get", arguments: args })).structuredContent)
      .toMatchObject({ status: "queued" });
    expect((await reconnect.callTool({ name: "weft.cancel", arguments: args })).structuredContent)
      .toMatchObject({ status: "cancelled" });
  } finally {
    await reconnect.close();
  }
});

test.skipIf(!process.env.WEFT_LIVE_REVIEW)("live adapters run both directions after first gateway disconnects", async () => {
  const { workspace, home, request } = fixture();
  const cli = path.resolve("dist/src/cli.js");
  const connect = async () => {
    const client = new Client({ name: "weft-live", version: "1.0.0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, "gateway", workspace], env: { HOME: home },
    }));
    return client;
  };
  const client = await connect();
  const ids: string[] = [];
  try {
    for (const payload of [request, { ...request, generator: "codex", members: ["claude"], idempotency_key: "reverse" }]) {
      const response = await client.callTool({ name: "weft.submit", arguments: payload });
      const result = response.structuredContent as { review_id: string };
      expect(result).toMatchObject({ status: "queued" });
      ids.push(result.review_id);
    }
  } finally {
    await client.close();
  }
  const worker = spawn(process.execPath, [cli, "worker", workspace], {
    env: { ...process.env, HOME: home }, stdio: ["ignore", "ignore", "inherit"],
  });
  const closed = new Promise<void>((resolve) => worker.once("close", () => resolve()));
  try {
    // Worker starts while no MCP gateway is connected.
    await delay(1000);
    const query = await connect();
    try {
      for (const review_id of ids) {
        for (let attempt = 0; attempt < 245; attempt++) {
          const { structuredContent } = await query.callTool({ name: "weft.get", arguments: { review_id } });
          const record = structuredContent as { status: string; reason: string; result?: unknown };
          if (!["queued", "running"].includes(record.status)) {
            expect({ status: record.status, reason: record.reason }).toEqual({ status: "succeeded", reason: null });
            expect(record.result).toMatchObject({ reviewer_identity: { source: expect.any(String) } });
            break;
          }
          if (attempt === 244) throw new Error("Review did not finish");
          await delay(500);
        }
      }
    } finally {
      await query.close();
    }
  } finally {
    worker.kill("SIGTERM");
    await closed;
  }
}, 250_000);

test.skipIf(!process.env.WEFT_LIVE_REVIEW)("worker cancellation, process lock, and recovery after a forced stop", async () => {
  const { workspace, home, request } = fixture();
  const cli = path.resolve("dist/src/cli.js");
  const { createHash } = await import("node:crypto");
  const { groupAlive } = await import("../src/adapters/spawn.js");
  const state = path.join(home, ".weft", createHash("sha256").update(realpathSync(workspace)).digest("hex"));
  const queue = new Queue(state, workspace);
  const start = () => {
    const child = spawn(process.execPath, [cli, "worker", workspace], {
      env: { ...process.env, HOME: home }, stdio: ["ignore", "ignore", "inherit"],
    });
    return { child, closed: new Promise<number | null>((resolve) => child.once("close", resolve)) };
  };
  const until = async <T>(read: () => T | undefined, label: string): Promise<T> => {
    for (let tries = 0; tries < 1200; tries++) {
      const value = read();
      if (value !== undefined) return value;
      await delay(100);
    }
    throw new Error("Timed out waiting for " + label);
  };
  const processes: ReturnType<typeof start>[] = [];
  try {
    const first = start();
    processes.push(first);
    const active = queue.submit(request);
    const attempt = await until(() => {
      const run = queue.get(active.review_id).attempts.at(-1);
      return run?.process_group && groupAlive(run.process_group) ? run : undefined;
    }, "first process group");
    const duplicate = start();
    processes.push(duplicate);
    expect(await duplicate.closed).toBe(1);
    expect(queue.cancel(active.review_id).status).toBe("cancelled");
    await until(() => !groupAlive(attempt.process_group!) ? true : undefined, "cancelled group's exit");
    expect(queue.get(active.review_id).result).toBeNull();

    const interrupted = queue.submit({ ...request, idempotency_key: "interrupted" });
    const old = await until(() => {
      const run = queue.get(interrupted.review_id).attempts.at(-1);
      return run?.process_group && groupAlive(run.process_group) ? run : undefined;
    }, "second process group");
    first.child.kill("SIGKILL");
    await first.closed;
    if (groupAlive(old.process_group!)) process.kill(-old.process_group!, "SIGKILL");
    await until(() => !groupAlive(old.process_group!) ? true : undefined, "old group's exit");
    processes.push(start());
    const final = await until(() => {
      const row = queue.get(interrupted.review_id);
      return ["queued", "running"].includes(row.status) ? undefined : row;
    }, "recovered review");
    expect(final).toMatchObject({ status: "succeeded", attempts: [{ status: "interrupted" }, { status: "succeeded" }] });
    expect(final.attempts[1].id).not.toBe(old.id);
  } finally {
    for (const { child, closed } of processes) {
      child.kill("SIGTERM");
      await closed;
    }
    queue.close();
  }
}, 160_000);

test("crash after spawn but before process registration fails closed", async () => {
  const { workspace, home, request } = fixture();
  const { createHash } = await import("node:crypto");
  const { pathToFileURL } = await import("node:url");
  const { groupAlive } = await import("../src/adapters/spawn.js");
  const state = path.join(home, ".weft", createHash("sha256").update(realpathSync(workspace)).digest("hex"));
  const queue = new Queue(state, workspace);
  const handle = queue.submit(request);
  let crashedGroup: number | undefined;
  try {
    const store = pathToFileURL(path.resolve("dist/src/phase1/store.js")).href;
    const launcher = pathToFileURL(path.resolve("dist/src/adapters/spawn.js")).href;
    const program = `
      import { writeSync } from "node:fs";
      import { Queue, workerLock } from ${JSON.stringify(store)};
      import { runProcess } from ${JSON.stringify(launcher)};
      const [state, workspace] = process.argv.slice(1);
      const lock = workerLock(state);
      const queue = new Queue(state, workspace);
      queue.claim("interrupted-worker");
      await runProcess({
        command: "/bin/sleep", args: ["30"], cwd: workspace, env: {}, timeoutMs: 700,
        watchdogGraceMs: 200,
        onStart(group) {
          writeSync(1, String(group));
          process.kill(process.pid, "SIGKILL");
        },
      });
      lock.close();
    `;
    const crashing = spawn(process.execPath, ["--input-type=module", "-e", program, state, workspace], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let output = "";
    crashing.stdout.on("data", (chunk) => { output += chunk.toString(); });
    const crashSignal = await new Promise<string | null>((resolve) => crashing.once("close", (_, signal) => resolve(signal)));
    expect(crashSignal).toBe("SIGKILL");
    crashedGroup = Number(output);
    expect(crashedGroup).toBeGreaterThan(1);
    expect(queue.get(handle.review_id)).toMatchObject({ status: "running", attempts: [{ status: "running" }] });

    const restarted = spawn(process.execPath, [path.resolve("dist/src/cli.js"), "worker", workspace], {
      env: { ...process.env, HOME: home }, stdio: ["ignore", "ignore", "inherit"],
    });
    const closed = new Promise<void>((resolve) => restarted.once("close", () => resolve()));
    try {
      for (let tries = 0; tries < 80; tries++) {
        if (queue.get(handle.review_id).status === "failed" && !groupAlive(crashedGroup)) break;
        await delay(50);
      }
      expect(queue.get(handle.review_id)).toMatchObject({
        status: "failed", reason: "RECOVERY_PROCESS_NOT_CONFIRMED",
        attempts: [{ status: "failed" }],
      });
      expect(groupAlive(crashedGroup)).toBe(false);
    } finally {
      restarted.kill("SIGTERM");
      await closed;
    }
  } finally {
    if (crashedGroup && groupAlive(crashedGroup)) process.kill(-crashedGroup, "SIGKILL");
    queue.close();
  }
}, 8000);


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
  const { runCodex } = await import("../src/adapters/codex.js");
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
  const { loadClaudeProviderConfig, providerRoute } = await import("../src/adapters/claude.js");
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
