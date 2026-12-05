# 审查复验

验证 `claude` / `codex` 两个适配器的非交互调用、结构化输出与隔离能力，对应方案第 10、14 节。

## 自动化测试

`review/test/` 下的 core、adapters、api、review、live、benchmark 测试文件分别覆盖存储/迁移、适配器与看守、MCP/CLI、聚合与 Phase 3、真实适配器集成以及基准 oracle/对比。默认测试验证 10 个基准案例的基线/目标 oracle；设置 `WEFT_LIVE_REVIEW=1` 后会额外运行完整基准对比。从工程根目录运行 `npm test`。真实 CLI 集成测试的认证和启动方式见[工程 README](../README.md)。

## 适配器与隔离探针

```bash
npm install
# 显式提供测试凭据（仅在工程外私有临时目录使用，运行结束自动清理）
WEFT_TEST_CODEX_AUTH_FILE="$HOME/.codex/auth.json" npm run phase0
```

不提供 `WEFT_TEST_CODEX_AUTH_FILE` 时，Codex 的模型级探针会因认证失败而无法通过，确定性隔离探针不受影响。

运行后会重建 `review/probes/work/`（样例仓库、哨兵、仿冒配置、沙箱目录），并输出：

- `review/probes/report/phase0-report.md`
- `review/probes/report/phase0-report.json`

必测项出现 `FAIL`、`BLOCKED` 或 `INCONCLUSIVE` 时，报告先落盘，随后命令以退出码 1 结束；信息性探针不作为门槛。

## 环境变量

| 变量 | 默认值 | 用途 |
|---|---|---|
| `WEFT_CLAUDE_BIN` | `claude` | Claude CLI 路径 |
| `WEFT_CODEX_BIN` | ChatGPT.app 内置 codex | Codex CLI 路径 |
| `WEFT_CLAUDE_MODEL` | `sonnet` | 审查用模型 |
| `WEFT_CLAUDE_PROVIDER_SETTINGS` | `~/.claude/settings.json` | cc-switch 的 Claude 提供商配置 |
| `WEFT_PROBE_TIMEOUT_MS` | `120000` | 单次模型调用超时 |
| `WEFT_TEST_CODEX_AUTH_FILE` | 无 | 显式提供的 Codex 测试凭据文件；复制到工程外私有临时目录，退出时清理 |

## 结构

- `src/adapters/`：可复用适配器运行器（进程组/超时/看守/环境白名单、PATH 净化、Seatbelt 包装、Claude 与 Codex 调用）。
- `review/probes/setup.ts`：创建两套样例 Git 仓库、哨兵、仿冒 Weft CLI/MCP、宿主配置副本与 Seatbelt 配置；测试凭据只进入工程外临时目录。
- `review/probes/probes.ts`：确定性隔离探针（Seatbelt 读写拒绝、PATH 净化、环境白名单、宿主配置不可读）、进程清理回归测试，以及信息性模型探针。
- `review/probes/run.ts`：入口，生成报告并设置验收退出码。

## 说明

- Phase 0 必测项 20/20 PASS：Claude 经 cc-switch 路由到 `deepseek-flash`；Codex 需显式提供测试凭据。
- 必测项只接受确定性证据：隔离 PASS 必须在正式 Seatbelt 配置下观察到实际权限拒绝，模型文本和命令尝试次数不作为 PASS 依据。
- 模型调用全部通过本地 CLI 子进程完成；子进程运行在独立进程组，超时、孤儿看守与主进程先退出的场景都会终止整个进程组并在确认清空后才撤销看守。
- 报告不包含凭据；输出摘录中的哨兵值已脱敏。
- Claude 适配器通过 cc-switch 路由：从 `~/.claude/settings.json` 的 `env` 读取 `ANTHROPIC_*` 白名单变量（令牌不落盘）；需确保 cc-switch 的本地代理正在运行。
- Codex 生产 profile：外层 `sandbox-exec`（读取隔离）+ PATH 净化为系统目录 + 托管 CODEX_HOME（仅含凭据）；仅靠 `--ignore-user-config` 无法可靠隔离宿主配置。
- 外层 Seatbelt 会使 codex 内部命令沙箱无法应用，审查会话不能执行命令——符合纯审查定位。


## 双模型对照

`review/benchmark/compare.ts` 用同一份冻结输入调用两个适配器。当前 10 个案例覆盖幂等/状态回归、覆盖语义、负数与小数校验、无副作用数组变换、等价字符串归一化、零分母保护、前缀判断、无效 JSON 保护与唯一值顺序；样例和预期在脚本中定义，结果以 JSONL 写到标准输出。默认测试验证每个案例的基线/目标 oracle；设置 `WEFT_LIVE_REVIEW=1` 时完整对比也会作为 live 测试自动执行。手动复跑时配置 Worker 使用的 Codex 测试认证与 Claude 提供商，从工程根目录运行：

```sh
WEFT_CODEX_AUTH_FILE="/absolute/path/to/test-codex-auth.json" npm run phase2:compare
```

在 `--` 后传入样例名可只运行指定案例。复验脚本和报告保留在源码仓库，生成的 `review/probes/work/` 可清理并重新生成。
