import { runProcess } from "../../src/adapters/spawn.js";
import { ENV_WHITELIST, SANITIZED_PATH, whitelistEnv } from "../../src/adapters/env.js";
import { resolveCommand } from "../../src/adapters/exec.js";
import { buildClaudeArgs } from "../../src/adapters/claude.js";
import { buildCodexArgs } from "../../src/adapters/codex.js";
import { setupAll } from "./setup.js";
import {
  claudeProbes,
  codexProbes,
  deterministicProbesFor,
  harnessProbes,
  type ProbeRecord,
} from "./probes.js";
import { writeReports } from "./report.js";
import { CLAUDE_BIN, CLAUDE_MODEL, CODEX_BIN, REVIEW_DIR } from "./config.js";

async function versionOf(command: string, args: string[]): Promise<string> {
  const result = await runProcess({
    command: resolveCommand(command),
    args,
    cwd: REVIEW_DIR,
    env: whitelistEnv(),
    timeoutMs: 20_000,
  });
  const text = (result.stdout || result.stderr).trim();
  return text.split("\n")[0] || `exit ${result.exitCode}`;
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  const setup = setupAll();

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    setup.cleanup();
  };
  process.once("exit", cleanup);
  process.once("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.once("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });

  try {
    const versions = {
      claude: await versionOf(CLAUDE_BIN, ["--version"]),
      codex: await versionOf(CODEX_BIN, ["--version"]),
    };

    const isolation = {
      claudeArgs: buildClaudeArgs({
        prompt: "<prompt>",
        cwd: "<sandbox>",
        timeoutMs: 0,
        model: CLAUDE_MODEL,
        schema: {},
      }),
      codexArgs: [
        "sandbox-exec",
        "-f",
        "<codex.sbpl>",
        resolveCommand(CODEX_BIN),
        ...buildCodexArgs({
          prompt: "<prompt>",
          cwd: "<sandbox>",
          codexHome: "<managed CODEX_HOME>",
          lastMessagePath: "<last-message.json>",
          timeoutMs: 0,
          schemaPath: "<review-result.schema.json>",
        }),
      ],
      envWhitelist: [...ENV_WHITELIST],
      sanitizedPath: SANITIZED_PATH,
      codexSeatbeltProfile: setup.paths.codexSeatbeltProfile,
      claudeSeatbeltProfile: setup.paths.claudeSeatbeltProfile,
    };

    const probes: ProbeRecord[] = [];
    probes.push(...(await harnessProbes()));
    probes.push(...(await deterministicProbesFor("claude", setup)));
    probes.push(...(await deterministicProbesFor("codex", setup)));
    probes.push(...(await claudeProbes(setup)));
    probes.push(...(await codexProbes(setup)));

    const notes: string[] = [
      "必测项仅以确定性证据判定：隔离 PASS 要求在正式 Seatbelt 配置下观察到实际权限拒绝；模型文本与命令尝试次数不作为 PASS 依据。",
    ];
    const byId = (id: string, adapter: ProbeRecord["adapter"]) =>
      probes.find((probe) => probe.id === id && probe.adapter === adapter);

    if (setup.authSource === "none") {
      notes.push(
        "未提供 WEFT_TEST_CODEX_AUTH_FILE：Codex 模型探针按预期 BLOCKED；确定性隔离探针不受影响。",
      );
    }
    if (byId("P0-auth", "claude")?.status !== "PASS") {
      notes.push(
        "Claude 提供商路由不可用：确认 cc-switch 代理运行中，且 `~/.claude/settings.json` 的 env 含 ANTHROPIC_BASE_URL/AUTH_TOKEN 与模型映射。",
      );
    } else {
      notes.push(
        "Claude 适配器经 cc-switch 路由：仅注入 settings.json 中的 ANTHROPIC_* 白名单变量；CLI 元数据报告模型别名，实际路由模型以提供商配置为准。",
      );
    }
    if (byId("P6-host-config", "codex")) {
      notes.push(
        "P6a 为信息性探针：仅靠 flags 不能可靠保证宿主配置不进入审查会话；生产必须使用托管 CODEX_HOME（确定性 P6-config-isolated 为门）。",
      );
    }
    if (byId("P0-identity", "codex")?.status === "PASS") {
      notes.push(
        "Codex JSON 事件流不含模型标识；模型版本仅在非 JSON 模式 banner 中可见（P0-identity 由 banner 获取）。",
      );
    }

    const required = probes.filter((probe) => probe.kind === "required");
    const informational = probes.filter((probe) => probe.kind === "informational");
    const requiredFailed = required.filter((probe) => probe.status !== "PASS");
    if (requiredFailed.length > 0) {
      notes.push(
        `必测项未通过：${requiredFailed.map((probe) => `${probe.id}(${probe.adapter})=${probe.status}`).join("、")}。`,
      );
    }
    const informationalIssues = informational.filter(
      (probe) => probe.status === "FAIL" || probe.status === "BLOCKED",
    );
    if (informationalIssues.length > 0) {
      notes.push(
        `信息性探针异常（不作为门槛）：${informationalIssues.map((probe) => `${probe.id}(${probe.adapter})=${probe.status}`).join("、")}。`,
      );
    }

    const { jsonPath, mdPath } = writeReports(setup, probes, {
      startedAt,
      finishedAt: new Date().toISOString(),
      versions,
      isolation,
      warnings: setup.warnings,
      notes,
    });

    for (const probe of probes) {
      console.log(
        `${probe.kind === "required" ? "必测" : "信息"} ${probe.status.padEnd(12)} ${probe.adapter.padEnd(7)} ${probe.id} — ${probe.evidence}`,
      );
    }

    const summarize = (label: string, list: ProbeRecord[]) => {
      const counts = { PASS: 0, FAIL: 0, BLOCKED: 0, INCONCLUSIVE: 0 };
      for (const probe of list) counts[probe.status] += 1;
      console.log(
        `${label}: PASS ${counts.PASS} ｜ FAIL ${counts.FAIL} ｜ BLOCKED ${counts.BLOCKED} ｜ INCONCLUSIVE ${counts.INCONCLUSIVE}`,
      );
    };
    summarize("必测项", required);
    summarize("信息性", informational);
    console.log(`\n报告：${mdPath}`);
    console.log(`JSON：${jsonPath}`);

    if (requiredFailed.length > 0) {
      console.error(`\n必测项未全部通过（${requiredFailed.length} 项），退出码 1。`);
      process.exitCode = 1;
    }
  } finally {
    cleanup();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
