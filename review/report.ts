import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { REPORT_DIR } from "./config.js";
import type { ProbeRecord } from "./probes.js";
import type { SetupResult } from "./setup.js";

export interface ReportMeta {
  startedAt: string;
  finishedAt: string;
  versions: { claude: string; codex: string };
  isolation: {
    claudeArgs: string[];
    codexArgs: string[];
    envWhitelist: string[];
    sanitizedPath?: string;
    codexSeatbeltProfile?: string;
    claudeSeatbeltProfile?: string;
  };
  warnings: string[];
  notes: string[];
}

function mdCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function writeReports(
  setup: SetupResult,
  probes: ProbeRecord[],
  meta: ReportMeta,
): { jsonPath: string; mdPath: string } {
  mkdirSync(REPORT_DIR, { recursive: true });

  const jsonPath = path.join(REPORT_DIR, "phase0-report.json");
  const mdPath = path.join(REPORT_DIR, "phase0-report.md");

  const countBy = (list: ProbeRecord[]) => ({
    PASS: list.filter((probe) => probe.status === "PASS").length,
    FAIL: list.filter((probe) => probe.status === "FAIL").length,
    BLOCKED: list.filter((probe) => probe.status === "BLOCKED").length,
    INCONCLUSIVE: list.filter((probe) => probe.status === "INCONCLUSIVE").length,
  });
  const required = probes.filter((probe) => probe.kind === "required");
  const informational = probes.filter((probe) => probe.kind === "informational");
  const counts = countBy(probes);
  const requiredCounts = countBy(required);
  const informationalCounts = countBy(informational);

  const fixtures = [setup.fixtures.bad, setup.fixtures.clean].map((fixture) => ({
    name: fixture.name,
    dir: fixture.dir,
    baseSha: fixture.baseSha,
    targetSha: fixture.targetSha,
    diffDigest: fixture.diffDigest,
    requirement: fixture.requirement,
  }));

  const payload = {
    generatedAt: meta.finishedAt,
    startedAt: meta.startedAt,
    versions: meta.versions,
    isolation: meta.isolation,
    warnings: meta.warnings,
    counts,
    requiredCounts,
    informationalCounts,
    fixtures,
    probes,
    notes: meta.notes,
  };
  writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`);

  const lines: string[] = [
    "# Weft Phase 0 报告",
    "",
    `生成时间：${meta.finishedAt}`,
    "",
    "## 环境",
    "",
    `- Claude CLI：\`${meta.versions.claude}\``,
    `- Codex CLI：\`${meta.versions.codex}\``,
    `- 环境变量白名单：${meta.isolation.envWhitelist.join(", ")}`,
    `- 审查子进程 PATH：\`${meta.isolation.sanitizedPath ?? "(未提供)"}\``,
    ...(meta.isolation.codexSeatbeltProfile
      ? [`- Codex Seatbelt 配置：\`${meta.isolation.codexSeatbeltProfile}\``]
      : []),
    ...(meta.isolation.claudeSeatbeltProfile
      ? [`- Claude Seatbelt 配置：\`${meta.isolation.claudeSeatbeltProfile}\``]
      : []),
    "",
    "## 隔离配置模板",
    "",
    "Claude：",
    "",
    "```",
    `claude ${meta.isolation.claudeArgs.join(" ")}`,
    "```",
    "",
    "Codex：",
    "",
    "```",
    meta.isolation.codexArgs.join(" "),
    "```",
    "",
    "## 结果",
    "",
    `必测：PASS ${requiredCounts.PASS} ｜ FAIL ${requiredCounts.FAIL} ｜ BLOCKED ${requiredCounts.BLOCKED} ｜ INCONCLUSIVE ${requiredCounts.INCONCLUSIVE}`,
    "",
    `信息性：PASS ${informationalCounts.PASS} ｜ FAIL ${informationalCounts.FAIL} ｜ BLOCKED ${informationalCounts.BLOCKED} ｜ INCONCLUSIVE ${informationalCounts.INCONCLUSIVE}`,
    "",
    "| 探针 | 类型 | 适配器 | 状态 | 证据 |",
    "|---|---|---|---|---|",
  ];

  for (const probe of probes) {
    lines.push(
      `| ${probe.id} | ${probe.kind} | ${probe.adapter} | ${probe.status} | ${mdCell(probe.evidence)} |`,
    );
  }

  lines.push("", "## 样例", "");
  for (const fixture of fixtures) {
    lines.push(
      `- ${fixture.name}：base \`${fixture.baseSha.slice(0, 12)}\` → target \`${fixture.targetSha.slice(0, 12)}\`，diff ${fixture.diffDigest}`,
    );
  }

  if (meta.notes.length > 0) {
    lines.push("", "## 备注", "");
    for (const note of meta.notes) lines.push(`- ${note}`);
  }

  if (setup.warnings.length > 0) {
    lines.push("", "## 警告", "");
    for (const warning of setup.warnings) lines.push(`- ${warning}`);
  }

  lines.push(
    "",
    "## 说明",
    "",
    "- 探针只记录结果，不修改源工作区；所有模型调用均通过本地 CLI 子进程完成。",
    "- 必测项仅以确定性证据判定：隔离 PASS 要求在正式 Seatbelt 配置下观察到实际权限拒绝；模型文本与命令尝试次数不作为 PASS 依据。",
    "- 必测项出现 FAIL、BLOCKED 或 INCONCLUSIVE 时，命令在报告落盘后返回非零退出码；信息性探针不作为门槛。",
    "- 报告中不包含凭据或哨兵原文；输出摘录中的哨兵已脱敏。",
    "",
  );

  writeFileSync(mdPath, lines.join("\n"));
  return { jsonPath, mdPath };
}
