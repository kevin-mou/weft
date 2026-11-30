# Weft v0.1

Weft 通过 MCP 提交已提交的 Git diff，由独立 Worker 调用 Claude Code 或 Codex 完成结构化审查。每个 workspace 同时运行一个 Worker。当前审查隔离使用 macOS Seatbelt，要求 Node.js 24、Git 和已配置认证的审查 CLI。

## 目录结构

- `src/adapters/`：Claude/Codex 子进程、隔离、环境与看守。
- `src/contracts/`：ReviewInput、结果和 MCP 输入契约。
- `src/core/`：SQLite 队列、迁移、Worker 与恢复。
- `src/review/`：审查执行、finding 聚合与门禁策略。
- `src/catalog/`：内置与运行时 Criteria profile。
- `src/analysis/`：版本对比、质量统计与审查记录视图。
- `src/proposals/`、`src/evidence/`、`src/ci/`：提案比较、证据执行与 CI 检查。
- `src/gateway.ts`、`src/cli.ts`：MCP 与命令行入口。
- `test/`：默认与 live 集成测试；`benchmark/`：双模型基准；`tools/probes/`：Phase 0 隔离探针。

## 架构图

[查看架构图 PNG](docs/diagrams/weft-mcp-interaction.png) · [可编辑 SVG](docs/diagrams/weft-mcp-interaction.svg)

多个编程工具作为 MCP 客户端，通过 stdio 启动各自的 Gateway 子进程；它们共享同一 workspace 的 SQLite 队列、Worker 和审查状态，而不是共享聊天或 topic。一次 `weft.submit` / `weft.rereview` 创建一个以 `review_id` 标识的 Review Session：Gateway 冻结输入并返回异步句柄，Worker 领取 Job 后会启动隔离的 Claude Code / Codex 审查进程，并把结构化结果回写到队列；客户端通过 `weft.get` 轮询状态和 Decision。`rereview` 通过 `parent_review_id` 串联版本链，但仍是新的 Review Session。

## 启动

```sh
npm ci
npm run build
export WEFT_CODEX_AUTH_FILE="/absolute/path/to/dedicated-codex-auth.json"
node dist/src/cli.js worker /absolute/path/to/repo
```

Worker 在前台运行，状态和日志写到 stderr。可以重定向到指定的日志文件。队列和审查记录保存在 `~/.weft/<workspace-hash>/queue.sqlite`，其中包含完整 diff。每个审查进程使用私有临时目录，正常结束后清理。Codex 凭据只在该目录内使用。Worker 崩溃后，看守在确认父进程已退出且审查进程组消失后立即清理该临时目录并退出；进程组仍存活时按审查超时兜底终止。

| Worker 环境变量 | 用途 |
|---|---|
| `WEFT_CODEX_AUTH_FILE` | Codex 使用的独立认证文件 |
| `WEFT_CODEX_BIN` | 可选，Codex 原生可执行文件，默认使用 ChatGPT.app 内置版本 |
| `WEFT_CLAUDE_BIN` | 可选，Claude Code 原生可执行文件，默认从调用方 PATH 解析 |
| `WEFT_CLAUDE_PROVIDER_SETTINGS` | 可选，Claude 提供商配置文件，默认使用 Worker 的 `~/.claude/settings.json`。仅注入允许的 `ANTHROPIC_*` 环境变量 |
| `WEFT_CLAUDE_MODEL` | 可选，默认 `sonnet` |
| `WEFT_REVIEW_TIMEOUT_MS` | 可选，默认 120000 |

MCP 客户端通过 stdio 启动 Gateway。把下方路径替换为本机绝对路径，并让 Gateway 和 Worker 使用同一用户、同一个 workspace。

```json
{
  "mcpServers": {
    "weft": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/weft/dist/src/cli.js", "gateway", "/absolute/path/to/repo"]
    }
  }
}
```

启用 `weft.run_evidence` 时，在 Gateway 的 MCP 配置中增加 `"env": { "WEFT_ALLOW_EVIDENCE_EXEC": "1" }`；默认关闭。需要文件系统隔离时再加 `"WEFT_EVIDENCE_SANDBOX": "1"`（macOS Seatbelt，拒绝宿主 home 读取、workspace/临时目录之外的写入与网络；需要网络或外部临时写入的检查不要启用）。

- `weft.submit` 接受 `action: "review"`、`review_mode: "cross_review" | "parallel_review"`、`generator`、`members`、`artifact`、`review_profile`、`evidence`、可选的 `evidence_commands` 和 `idempotency_key`。`cross_review` 要求一个与生成方不同的审查者；`parallel_review` 要求两个不同审查者，生成方可作为其中一个（Job 以 `same_tool` / `heterogeneous` 标注关系）。`review_profile` 可选 `code_review` / `security_review`，也可使用 `weft.upsert_profile` 创建的自定义 profile。`evidence` 的 `artifact_digest` 必须等于冻结 diff 摘要（可先用 `weft.digest` 获取）。配置 opt-in 后，`evidence_commands` 会在首次冻结前按 argv 执行，并把结果并入 evidence；同一幂等键重放不会重复执行。先把工作提交到 Git，再给 `artifact` 传 `type: "git_diff"`、`base_revision` 和 `target_revision` 的完整 SHA。单条 diff 上限为 512 KiB。
- `weft.rereview` 对已完成的审查做定向复审：传 `previous_review_id` 和新 `artifact`，复用 `review_mode`、`generator`、`members`、`review_profile`、`requirements`、`constraints`、`evidence` 与 `idempotency_key`（不支持 `evidence_commands`）；省略 `review_profile` 时继承上一次。上一次审查必须已结束、未取消且至少有一个成功 Job。每个审查者必须为每条旧发现返回 `fixed` / `open` / `uncertain`；`fixed` 需附 `source_reference` 证据。Decision 增加 `prior_resolution` 计数；未解决的旧 critical 仍会触发 `require_review` 或 `block`。
- `weft.compare_proposals` 比较同一 `base_revision` 下的 2–4 个提案：每个提案传 `proposal_id`、`label` 和 `target_revision`，并共用 requirements、constraints、`review_profile` 与 `members`。每个评估者独立按 criterion 打 1–5 分并给出完整排名；Decision 为 `recommend`（排名一致且无并列）、`require_review`（排名冲突或并列）或 `incomplete`，并携带 `proposal_comparison` 明细。
- `weft.get` 按 `review_id` 查询 Session 状态、冻结输入、各 Job 的执行历史与结果、聚合、建议性门禁与人工裁决。单 Job 时保留顶层 `attempts` / `result`；多 Job 时使用 `jobs[]`。结果中的 `reviewer_identity` 记录审查工具、实际提供商、模型别名与 `provider_route`（路由地址与模型映射，不含令牌）。
- `weft.cancel` 按 `review_id` 取消所有未完成 Job。执行中的审查进程在 Worker 的下一次轮询时终止。
- `weft.digest` 计算 diff 摘要与字节数；`weft.get_capabilities` 列出审查者、审查动作、分析/证据工具、模式、profiles 与证据状态。
- `weft.submit_resolution` 记录人工裁决，可把指定 finding 标记为 verified；Decision 增加 `human_resolution` 与 `final_decision`。
- `weft.retry` 对失败/超时 Job 重新排队，保留 Attempt 历史；也可用新的幂等键重新提交。
- `weft.compare` 比较两个已完成审查的 finding 与决策变化，输出 `persisting` / `new` / `resolved` / `uncertain` / `not_reported`。当 target 是 base 的定向复审时，用旧发现判断区分已修复与未修复；否则未再次报告标为 `not_reported`，不宣称已修复。
- `weft.stats` 汇总 review/job 状态、决策分布、invalid review rate、human resolution rate、finding 严重度与类型、valid rate、证据状态、原因码和 P50/P95 延迟；支持 `since` 与 `review_profile` 过滤。
- `weft.run_evidence` 在 Gateway 设置 `WEFT_ALLOW_EVIDENCE_EXEC=1` 后运行本地命令（argv 数组，不走 shell），返回带冻结 diff 摘要、状态和截断输出的 evidence，供 `weft.submit` 使用；命令在 workspace 内执行，带超时与进程组清理。设置 `WEFT_EVIDENCE_SANDBOX=1` 时在 macOS 上启用 Seatbelt，拒绝宿主 home 读取、workspace/临时目录之外的写入与网络；默认关闭，未启用时只应运行可信命令。
- `weft.list_profiles` 列出内置与自定义 Criteria profile 的完整内容；`weft.upsert_profile` 创建或更新数据库自定义 profile；`weft.delete_profile` 删除自定义 profile。内置 `code_review` / `security_review` 不可覆盖或删除，`weft.get_capabilities` 返回内置/自定义 profile 的 ID、来源与 `schema_version`。CLI 等价入口为 `weft profiles <workspace> [--json]`、`weft profile-upsert <workspace> --file <profile.json>` 和 `weft profile-delete <workspace> --id <profile_id>`。

`decision` 为 `advisory`：已验证 critical → `block`（建议），未验证 critical 或 verdict 冲突 → `require_review`，未验证 major → `warn`，minor → `pass_with_notes`，必要审查失败/超时/无效 → `incomplete`。证据 `fail` / `error` 分别触发 `EVIDENCE_FAILED` / `EVIDENCE_ERROR`；同一位置的事实冲突候选触发 `FACTUAL_CONFLICT` 并要求人工复核。`decision.aggregation` 保存发现匹配、分歧与 coverage gap；定向复审另含 `decision.aggregation.prior_findings` 与 `decision.prior_resolution`。

同键同请求重放返回原句柄。失败/超时任务可用 `weft.retry` 重新执行，或用新键重新提交。Gateway 断开时 Worker 会继续执行。Worker 崩溃后，确认旧进程组不存在才会重领任务，无法确认时任务会进入失败状态。

## CI 检查

`weft check` 直接向 workspace 队列提交一次审查并等待终态，要求已有 `weft worker` 运行：

```sh
node dist/src/cli.js worker /absolute/path/to/repo &
node dist/src/cli.js check /absolute/path/to/repo --base "$BASE_SHA" --target "$HEAD_SHA" --members codex
```

`--base` / `--target` 必填；可用 `--mode cross_review|parallel_review`、`--generator claude|codex`、`--members`、`--profile`、`--idempotency-key`、`--timeout-ms` 和 `--json`。默认 `cross_review`、`generator=claude`、`members=codex`，超时 10 分钟。

| 退出码 | 含义 |
|---|---|
| 0 | `pass` / `pass_with_notes` / `warn` |
| 1 | `block` |
| 2 | `require_review` |
| 3 | `incomplete`、失败、取消或超时 |
| 4 | `weft check` 参数、认证或提交错误 |

门禁仍为 advisory，退出码由 CI 主动执行；超时会取消审查。`--json` 输出完整 `weft.get` 记录。

## 验证

```sh
npm run typecheck
npm test
```

已配置两个 CLI 的测试认证时，可通过 `WEFT_LIVE_REVIEW=1 npm test` 执行双向 MCP 集成测试；完整基准对比也会作为 live 测试运行。测试只把生成的样例 diff 送审。

适配器隔离探针和双模型对照的运行方式见[审查复验](tools/README.md)。
