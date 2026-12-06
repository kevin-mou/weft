# Weft

Weft v1 是一个常驻的 Goal 协作服务：工作在所有聊天窗口关闭后继续保存和推进，agent 通过短命 CLI 收发任务。工程中同时保留 v0.x 的 MCP 协作入口与 Git 审查链路（见下文）。

Weft 支持跨 App 的目标协作，也支持通过 MCP 提交已提交的 Git diff，由独立 Worker 调用 Claude Code 或 Codex 完成结构化审查。每个 workspace 同时运行一个 Worker。当前审查隔离使用 macOS Seatbelt，要求 Node.js 24、Git 和已配置认证的审查 CLI。

## Weft v1 快速开始（阶段①：单步闭环）

首次从源码运行时，使用 Node.js 24，在工程目录执行 `npm ci` 和 `npm run build`。已有 Goal 可以直接复用。[从派工到自动交付的完整路径](docs/weft-使用指南.md)

`weft serve` 独占业务写入口，短命 CLI 通过 `~/.weft/v1/weft.sock` 收发任务。每个聊天使用**独立的上下文文件**——同一台机器上两个聊天可以各自绑定不同的成员名，工作目录相同不会共享状态。

```sh
# 终端 1：启动服务（前台运行，Ctrl-C 停止；也可由用户级 launchd 托管）
node dist/src/cli.js serve

# 聊天 A：初始化自己的上下文并创建 Goal
export WEFT_CONTEXT="$HOME/.weft/contexts/wmg-a"
node dist/src/cli.js goal create "WMG 智能体协作工程" --as codex --key wmg-1 --json
node dist/src/cli.js artifact put --file design.md --json

# 聊天 B：独立上下文，发现并加入同一个 Goal
export WEFT_CONTEXT="$HOME/.weft/contexts/wmg-b"
node dist/src/cli.js goal list --json
node dist/src/cli.js goal join GOAL_ID --as claude --json

# 聊天 A 派工（返回 task_id 与 step_id）
node dist/src/cli.js task send --to claude --text "审核登录方案" --input ARTIFACT_ID --key login-review-1 --json

# 聊天 B 查看收件箱（只读）、领取、提交
node dist/src/cli.js inbox --json
node dist/src/cli.js task claim STEP_ID --json
node dist/src/cli.js task submit ATTEMPT_ID --file review.md --json

# 聊天 A 找回结果
node dist/src/cli.js task wait TASK_ID --timeout 30000 --json
node dist/src/cli.js artifact read RESULT_ID
```

`npm link` 或全局安装后可直接使用 `weft` 命令。约定：

- `--json` 在 stdout 输出单个 JSON 值；错误返回 `{"error":{"code","message"}}`；运行日志进 stderr。
- 退出码：0 成功；2 参数或声明无效；3 身份、成员或状态冲突；4 服务不可用。
- `task wait` 按任务 ID 等待，默认 30 秒。完成返回 0，阻塞、取消或待指定成员返回 3，超时返回 5。JSON 保留 `task show` 的内容并附上 `wait_status`，可用同一个任务 ID 继续等待。
- `inbox` 只读；`task claim` 才领取，重放领取返回原 attempt；`task submit` 以 attempt 为幂等单位。
- 多步计划：`weft task create --file plan.json --key <键>`（步骤含 `to`、`inputs`、`decision`、`onReject`、`independentOf`）；决定步骤用 `task submit --decision approve|changes_requested` 并附意见；退回后由发起者 `task retry <task_id> --round N` 重开，N 取通知或 `task show` 里的被退回轮次（首次退回为 0）。
- 旧库导入的步骤可暂无接收者（`待指定成员`），由 Goal 创建者用 `weft task bind <step_id> --to <名称>` 补全后才会开放领取；新任务不经过这一步。
- `inbox --after CURSOR --wait` 长轮询新变化；游标在服务重启后仍有效。
- 服务未运行时命令报错并提示 `weft serve`，不会悄悄写入另一份状态。
- `WEFT_CONTEXT` 之外可用 `--context PATH` 逐命令指定；两者都缺失时有状态命令拒绝执行。
- 加入或创建 Goal 时可登记宿主会话 ID：CLI 用 `--session <id>`，MCP 工具用 `session_id`，未显式传时读取 `WEFT_SESSION_ID`；同一上下文重新加入会更新该记录，旧库迁移保留原会话标识。

### 独立执行器（`weft run`，阶段③首个交付）

执行器是一个以独立成员身份运行的本机适配器：监听发给该成员的步骤，领取后把任务指令与输入产物拼成提示词，经 stdin 交给无头 CLI，再把 stdout 作为交付物提交。它只在用户显式启动时运行，执行的命令由用户指定。

```sh
# 为执行器单独建一个聊天上下文，以独立成员身份加入 Goal
export WEFT_CONTEXT="$HOME/.weft/contexts/claude-runner"
node dist/src/cli.js goal join GOAL_ID --as claude-runner

# 前台常驻监听（Ctrl-C 停止；处理中的子进程不会被连带终止）
node dist/src/cli.js run --command "claude -p"

# 或只处理当前就绪步骤后退出，便于脚本与测试
node dist/src/cli.js run --once --command "claude -p"
```

命令契约：

- 子进程的 stdin 是完整提示词（任务指令 + 固定版本的输入产物）；stdout 的 Markdown 正文作为交付物；stderr 是命令自己的日志，不影响提交。
- 普通步骤直接提交正文；决定步骤须在最后单独一行输出 `DECISION: approve` 或 `DECISION: changes_requested`，此前的正文是审核意见。
- 退出码非 0、超时（`--timeout`，默认 30 分钟）、输出为空或缺少决定行时，执行器用 `task block` 报告原因；解决后 `task resume` 重新领取。服务端拒收交付内容（例如 Markdown 超过长度上限）时同样报告可恢复阻塞，stdout 保留在执行记录的运行目录中。
- 执行器只把任务内容作为 stdin 数据传入，不会把它拼进 shell；`--command` 本身由用户提供并承担其权限。

可靠性：同一成员的多个适配器共用 `~/.weft/executors/<member_id>/` 下的持久记录。领取后先以 `attempt_id` 为唯一键原子写入启动意图，只有写入成功的一方启动子进程；重复通知、并发监听和重启都复用这条记录。子进程的 stdout/stderr 与退出码写入磁盘，适配器重启后先查服务端收据：仍在运行则继续跟踪，已有退出码则直接结算而不二次启动；无法确认进程是否已启动或产生过副作用时，保留原 attempt、标记待人工核对并停止自动拉起——核对工作区后手动 `task submit`/`task block` 或由发起者 `task cancel`。

### 旧库迁移（`weft migrate legacy`）

把 v0.2 的 `goals.sqlite`（单表 JSON record）导入 v1 库，保留 Goal、身份、具名任务、状态、阻塞原因、产物内容与引用、未读结果标记。导入是离线操作：先停止 `weft serve`，服务运行期间导入会被拒绝。

```sh
# 预演：只读旧库，不创建 v1 库；冲突时退出码 3 并列出旧 ID
node dist/src/cli.js migrate legacy --db "$HOME/.weft/goals/goals.sqlite" --dry-run

# 确认后导入；默认来源标识为 legacy:<路径摘要>，可用 --source-id 固定（如 wmg-legacy）
node dist/src/cli.js migrate legacy --db "$HOME/.weft/goals/goals.sqlite" --source-id wmg-legacy
```

- 导入前用 SQLite 一致性备份读取快照，旧库不被修改；v1 库写入在一个事务内完成，失败不留半成品。
- 每个旧实体按来源标识生成确定性的新 ID，`migrations` 表记录旧 ID → 新 ID 的映射与内容摘要。重复导入只有映射与内容都吻合才跳过；旧库内容变化时报冲突并中止，不覆盖 v1 中已推进的工作。
- 纯占位的 draft/review Goal 只迁移 Goal 与真实具名任务；已启用的审核快捷流程连同版本、决定和退回结论一起导入，`changes_requested` 保持原终态，不会自动重开。
- 旧记录中无人接收的步骤保持「待指定成员」；由该 Goal 的创建者执行 `weft task bind <step_id> --to <名称>` 补全，满足前序条件和原流程的独立审核约束后才可领取。已运行的执行尝试仅登记状态，原成员用 `goal join --recover` 恢复绑定后显式认领才能继续，服务不会自动重派。
- 导入完成后，各成员在自己的上下文里用 `weft goal join <goal_id> --as <名称> --recover` 恢复原身份。

### MCP 接入（`weft mcp`）

`weft mcp` 启动一个 stdio MCP 服务，把 v1 应用命令暴露给支持 MCP 的宿主（ChatGPT 桌面版、Claude、Codex 等）。它和 CLI 一样通过服务 socket 调用同一组命令，不是第二写入口；身份仍来自该聊天独立的上下文文件。

Claude Code 如需在已打开的聊天里自动接单，可以为该聊天单独启用 `weft mcp --channel`。[Claude Code 原会话配置](docs/weft-使用指南.md#5-让已打开的-claude-code-会话接单)

```sh
# 每个聊天一个上下文；MCP 服务启动时读取它
export WEFT_CONTEXT="$HOME/.weft/contexts/chatgpt-a"
node dist/src/cli.js mcp
# 也可以显式指定：node dist/src/cli.js mcp --context "$HOME/.weft/contexts/chatgpt-a"
```

宿主侧把该命令配置为 MCP server（stdio），例如：

```json
{
  "mcpServers": {
    "weft": {
      "command": "node",
      "args": ["/path/to/weft/dist/src/cli.js", "mcp"],
      "env": { "WEFT_CONTEXT": "/Users/you/.weft/contexts/chatgpt-a" }
    }
  }
}
```

工具一览：

- 身份与 Goal：`weft_status`、`weft_goal_list`、`weft_goal_create`、`weft_goal_join`、`weft_goal_use`
- 收发：`weft_inbox`（只读，支持 `after`+`wait` 长轮询）、`weft_task_send`、`weft_task_create`（多步计划）、`weft_task_show`
- 执行：`weft_task_claim`、`weft_task_submit`（Markdown 或 repo+SHA，决定步骤带 `decision`）、`weft_task_block`、`weft_task_resume`
- 流程管理：`weft_task_retry`、`weft_task_cancel`、`weft_task_bind`（旧库导入的空缺接收者）
- 产物：`weft_artifact_put`、`weft_artifact_read`

约定：`goal_id` 省略时用上下文的当前 Goal；发送/创建复用同一个 `key` 保证幂等；错误以 `{"error":{"code","message"}}` 返回，`NO_CONTEXT` 表示该 MCP 进程没有绑定聊天上下文。云端 ChatGPT 要通过官方 Secure MCP Tunnel（或 ngrok 等）把本机 MCP 服务暴露为 HTTPS 端点后才能添加为连接器；手机版不支持自定义 MCP，个人 Pro 计划通常只允许只读工具。

### 只读观察台（`weft ui`）

`weft ui` 在本机启动一个只读 Web 页面：左侧列出当前上下文可见的所有 Goal，右侧查看所选 Goal 的参与者、任务与步骤明细、事件日志（收件箱投递记录）。它和 CLI、MCP 一样通过服务 socket 调用同一组应用命令，不写任何数据，不会成为第二个写入口；页面能看到的明细与当前上下文绑定的成员身份一致——未加入的 Goal 只显示标题，明细接口返回 `NOT_A_MEMBER`。

- 默认只绑定 `127.0.0.1` 的随机端口。启动时打印带一次性访问令牌的完整 URL；API 请求必须携带该令牌，令牌随进程退出失效。
- `--port N` 固定端口；`--host HOST` 改绑定地址（会暴露给局域网，谨慎使用）；`--context PATH` 或 `WEFT_CONTEXT` 指定以哪个聊天/成员身份观察。
- 页面每 3 秒自动刷新，可暂停；点击任务行可查看指令、步骤、执行尝试与产物。
- 页面只读：领取、提交等写操作仍走 CLI 或 MCP。

```sh
# 以当前聊天上下文启动观察台
export WEFT_CONTEXT="$HOME/.weft/contexts/weft-collab"
node dist/src/cli.js ui
# 固定端口：node dist/src/cli.js ui --port 8317
```

## 跨 App 协作目标

多个会话可以加入同一目标，按协作者名称派工、交接 Markdown 文档和接收结果。协作数据保存在运行服务的本机账号下的 `~/.weft/goals/goals.sqlite`。各入口使用同一台机器和同一系统用户即可交接，纯文本协作可以从任意目录启动。安装 Node.js 24 后，在 Weft 工程执行 `npm ci` 和 `npm run build`。

| 入口 | 用法 |
|---|---|
| 已配置的本地 Weft | 重启原有 `gateway <workspace>` MCP 连接，刷新工具列表，即可手动创建目标、领取任务和提交结果 |
| 独立本地会话 | 将 stdio 命令配置为 `node /绝对路径/weft/dist/src/cli.js goals`，即可只加载协作工具 |
| Claude Code 原会话通知 | 用 `goals --channel` 启动服务，并在 Claude Code 中启用该 Channel |
| ChatGPT 网页对话 | 将 Private Secure MCP Tunnel 的 stdio 命令配置为 `node /绝对路径/weft/dist/src/cli.js goals --chatgpt`，通过插件领取任务 |

### 注册协作者名称

每个 agent 工具的 weft MCP 注册都必须设置 `WEFT_AGENT_NAME`。加入目标时无需再指定名称：服务端以该配置作为协作者身份，通过 `@weft name` 查看实际名称。例如，在工程根目录给 Codex 配置协作入口：

```sh
codex mcp add weft --env WEFT_AGENT_NAME=codex -- "$(command -v node)" "$PWD/dist/src/cli.js" goals
```

Claude Code 的注册示例见下节（`WEFT_AGENT_NAME=claude`）。Claude Desktop 在 `claude_desktop_config.json` 的 weft 条目中设置 `"env": { "WEFT_AGENT_NAME": "claude-desktop" }`。

已有 `gateway <workspace>` 的用户也可以在原注册配置中增加同一环境变量，保留 Git 审查工具。本机 stdio 使用固定名称恢复成员身份；同一个名称同一时间只能被一个本机连接使用，重复时会提示名称占用，多个独立并行会话请配置不同名称。未配置名称的本地连接调用协作工具会返回配置错误，不再回退为派生名称。ChatGPT 的 Tunnel 可设置名称前缀，每个对话自动附加独立后缀，用 `name` 查询完整收件人名称。

### Claude Code 接入

在工程根目录执行一次以下命令，注册单独的协作服务。已有名为 `weft` 的代码审查服务可继续使用。

```sh
claude mcp add --scope user --transport stdio weft-goals -e WEFT_AGENT_NAME=claude -- "$(command -v node)" "$PWD/dist/src/cli.js" goals --channel
```

在终端启动一个审核会话。以下命令为本次会话分配标识。恢复时沿用同一个值；同时运行的不同会话分别生成自己的标识。

```sh
weft_session=$(uuidgen)
WEFT_SESSION_ID="$weft_session" claude --session-id "$weft_session" --dangerously-load-development-channels server:weft-goals
# 退出后，在同一终端恢复
WEFT_SESSION_ID="$weft_session" claude --resume "$weft_session" --dangerously-load-development-channels server:weft-goals
```

按照 Claude Code 交互提示启用本地开发 Channel，Team/Enterprise 需管理员启用 Channels。会话保持打开时可接收通知。已关闭的会话恢复后，会收到尚未领取或此前领取但未完成的任务。启动时没有固定会话标识的 stdio 客户端，可在重连时用之前工具结果里的私有 `resume_key` 调用 `join_goal` 恢复原角色。普通 stdio 模式按客户端进程区分会话，适用于每个会话单独启动 MCP 子进程的客户端。[Claude Code Channels 接入说明](https://code.claude.com/docs/en/channels-reference)

### ChatGPT 接入

在支持自定义 MCP 的 ChatGPT 网页工作区，给私人连接选择 Secure MCP Tunnel，限制插件为预期的使用者。在本机按官方说明安装 `tunnel-client` 并配置运行凭据；拿到工作区关联的 tunnel ID 后，可在 Weft 工程目录创建 stdio 配置。

```sh
tunnel-client init --sample sample_mcp_stdio_local --profile weft-goals \
  --tunnel-id "$WEFT_TUNNEL_ID" \
  --mcp-command "$(command -v node) $PWD/dist/src/cli.js goals --chatgpt"
tunnel-client doctor --profile weft-goals --explain
tunnel-client run --profile weft-goals
```

在 ChatGPT 的 Plugins 中添加自定义 MCP，选择这个 Tunnel，将插件命名为 Weft。在对话中输入 `@` 并选择 Weft。此模式依据 ChatGPT 工具调用携带的 `openai/subject` 和 `openai/session` 区分用户与对话。只提供会话标识时，可列出该对话创建或参与的目标。普通对话通过 `next` 领取。此入口只供受控的私人 Tunnel 使用，身份元数据用于关联对话。工作区接入权限与 Tunnel 运行权限需分别配置。[Secure MCP Tunnel 官方配置](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) · [ChatGPT 工具调用元数据](https://developers.openai.com/plugins/reference)

### 第一个目标

1. 在 Codex 输入 `@weft create_goal WMG智能体协作工程`。创建者自动成为成员。
2. 在 Claude 输入 `用 weft-goals 加入 <目标 ID>`。加入结果包括成员名称和自己可领取的工作。
3. 在 Codex 输入 `@weft 请 claude 在这个目标中起草接入方案`。Claude 的 Channel 收到通知后用 `next` 领取。普通 MCP 客户端手动调用 `next`。
4. Claude 用 `submit_step` 返回 Markdown。Codex 用 `next` 取得结果，可以用交付物 ID 继续向任意成员派工。只有任务显式要求独立审核时，接收者才必须与输入作者不同。

| 工具 | 用法 |
|---|---|
| `name` | 查询当前连接的协作者名称 |
| `create_goal`、`join_goal`、`list_goals` | 创建目标、以协作者身份加入、查看成员和任务状态 |
| `assign_task` | 传入 `goal_id`、接收人 `to`、`instruction`、`request_key`。可附同一目标的 `input_id`；`independent=true` 要求输入来自其他作者 |
| `next` | 领取任务并查看发回的结果；指定 `task_id` 可领取指定任务或重读自己收到的结果 |
| `submit_step`、`block_step` | 按 `goal_id` 和 `task_id` 提交 Markdown 或受阻原因。只有接收者可以操作，同一结果可以安全重交 |

旧目标沿用原 ID、原交付物和原步骤。显式传入 `role=draft` 或 `role=review` 可继续使用原两步快捷流程，同一目标也支持向成员另行派工。

`delivery=manual_next` 表示手动领取；`channel_requested` 表示 Weft 配置为向该 Claude Code 会话发送通知。Claude Code 不回执通知，Weft 以任务领取作为执行开始的依据。Channel 被宿主禁用时仍可调用 `next`。

## 目录结构

- `src/v1/`：v1 Goal 服务（常驻 serve、socket、应用命令）、CLI 客户端与每聊天上下文。
- `src/adapters/`：Claude/Codex 子进程、隔离、环境与看守。
- `src/contracts/`：ReviewInput、结果和 MCP 输入契约。
- `src/goals/`：协作目标、交付物、MCP 工具与会话通知。
- `src/core/`：SQLite 队列、迁移、Worker 与恢复。
- `src/review/`：审查执行、finding 聚合与门禁策略。
- `src/catalog/`：内置与运行时 Criteria profile。
- `src/analysis/`：版本对比、质量统计与审查记录视图。
- `src/proposals/`、`src/evidence/`、`src/ci/`：提案比较、证据执行与 CI 检查。
- `src/gateway.ts`、`src/cli.ts`：MCP 与命令行入口。
- `review/`：统一复验目录，下设自动化测试、双模型基准与隔离探针。

## Git 审查架构图

[查看架构图 PNG](docs/diagrams/weft-mcp-interaction.png) · [可编辑 SVG](docs/diagrams/weft-mcp-interaction.svg)

多个编程工具作为 MCP 客户端，通过 stdio 启动各自的 Gateway 子进程；它们共享同一 workspace 的 SQLite 队列、Worker 和审查状态，而不是共享聊天或 topic。一次 `weft.submit` / `weft.rereview` 创建一个以 `review_id` 标识的 Review Session：Gateway 冻结输入并返回异步句柄，Worker 领取 Job 后会启动隔离的 Claude Code / Codex 审查进程，并把结构化结果回写到队列；客户端通过 `weft.get` 轮询状态和 Decision。`rereview` 通过 `parent_review_id` 串联版本链，但仍是新的 Review Session。

## 启动 Git 审查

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

启用 `weft.run_evidence` 时，在 Gateway 的 MCP 配置中增加 `"env": { "WEFT_ALLOW_EVIDENCE_EXEC": "1" }`；默认关闭。需要文件系统隔离时再加 `"WEFT_EVIDENCE_SANDBOX": "1"`（macOS Seatbelt，拒绝宿主 home 读取、快照/临时目录之外的写入与网络；需要网络或外部临时写入的检查不要启用）。

- `weft.submit` 接受 `action: "review"`、`review_mode: "cross_review" | "parallel_review"`、`generator`、`members`、`artifact`、`review_profile`、`evidence`、可选的 `evidence_commands` 和 `idempotency_key`。`cross_review` 要求一个与生成方不同的审查者；`parallel_review` 要求两个不同审查者，生成方可作为其中一个（Job 以 `same_tool` / `heterogeneous` 标注关系）。`review_profile` 可选 `code_review` / `security_review`，也可使用 `weft.upsert_profile` 创建的自定义 profile。`evidence` 的 `artifact_digest` 必须等于冻结 diff 摘要（可先用 `weft.digest` 获取）。配置 opt-in 后，`evidence_commands` 会在排队前按 argv 执行，并把结果并入 evidence；同一幂等键只允许一次执行。并发调用若收到执行中提示，可在首个请求完成后重放。若执行中断且没有形成审查记录，请使用新键。先把工作提交到 Git，再给 `artifact` 传 `type: "git_diff"`、`base_revision` 和 `target_revision` 的完整 SHA。单条 diff 上限为 512 KiB。
- `weft.rereview` 对已完成的审查做定向复审：传 `previous_review_id` 和新 `artifact`，复用 `review_mode`、`generator`、`members`、`review_profile`、`requirements`、`constraints`、`evidence` 与 `idempotency_key`（不支持 `evidence_commands`）；省略 `review_profile` 时继承上一次。上一次审查必须已结束、未取消且至少有一个成功 Job。每个审查者必须为每条旧发现返回 `fixed` / `open` / `uncertain`；`fixed` 需附 `source_reference` 证据。Decision 增加 `prior_resolution` 计数；未解决的旧 critical 仍会触发 `require_review` 或 `block`。
- `weft.compare_proposals` 比较同一 `base_revision` 下的 2–4 个提案：每个提案传 `proposal_id`、`label` 和 `target_revision`，并共用 requirements、constraints、`review_profile` 与 `members`。每个评估者独立按 criterion 打 1–5 分并给出完整排名；Decision 为 `recommend`（排名一致且无并列）、`require_review`（排名冲突或并列）或 `incomplete`，并携带 `proposal_comparison` 明细。
- `weft.get` 按 `review_id` 查询 Session 状态、冻结输入、各 Job 的执行历史与结果、聚合、建议性门禁与人工裁决。单 Job 时保留顶层 `attempts` / `result`；多 Job 时使用 `jobs[]`。结果中的 `reviewer_identity` 记录审查工具、实际提供商、模型别名与 `provider_route`（路由地址与模型映射，不含令牌）。
- `weft.cancel` 按 `review_id` 取消所有未完成 Job。执行中的审查进程在 Worker 的下一次轮询时终止。
- `weft.digest` 计算 diff 摘要与字节数；`weft.get_capabilities` 列出审查者、审查动作、分析/证据工具、模式、profiles 与证据状态。
- `weft.submit_resolution` 记录人工裁决，可把指定 finding 标记为 verified。Decision 增加 `human_resolution` 与 `final_decision`，`weft.get` 返回 `resolution_history`。
- `weft.retry` 对失败/超时 Job 重新排队，保留 Attempt 历史、未重试 Job 的已验证 finding 与人工裁决记录。旧裁决标记为失效，重试后可重新裁决。
- `weft.compare` 比较两个已完成审查的 finding 与决策变化，输出 `persisting` / `new` / `resolved` / `uncertain` / `not_reported`。当 target 是 base 的定向复审时，用旧发现判断区分已修复与未修复；否则未再次报告标为 `not_reported`，不宣称已修复。
- `weft.stats` 汇总 review/job 状态、决策分布、invalid review rate、human resolution rate、finding 严重度与类型、valid rate、证据状态、原因码和 P50/P95 延迟；支持 `since` 与 `review_profile` 过滤。
- `weft.run_evidence` 在 Gateway 设置 `WEFT_ALLOW_EVIDENCE_EXEC=1` 后运行本地命令（argv 数组，不走 shell），返回带冻结 diff 摘要、状态和截断输出的 evidence，供 `weft.submit` 使用；命令在目标提交的临时 Git 快照内执行，带超时与进程组清理。快照为浅检出，只含目标提交。依赖与子模块需由检查流程自行准备。升级前由本地命令生成的证据应重新执行后再用于门禁。设置 `WEFT_EVIDENCE_SANDBOX=1` 时在 macOS 上启用 Seatbelt，拒绝宿主 home 读取、快照/临时目录之外的写入与网络；默认关闭，未启用时只应运行可信命令。
- `weft.list_profiles` 列出内置与自定义 Criteria profile 的完整内容；`weft.upsert_profile` 创建或更新数据库自定义 profile；`weft.delete_profile` 删除自定义 profile。内置 `code_review` / `security_review` 不可覆盖或删除，`weft.get_capabilities` 返回内置/自定义 profile 的 ID、来源与 `schema_version`。CLI 等价入口为 `weft profiles <workspace> [--json]`、`weft profile-upsert <workspace> --file <profile.json>` 和 `weft profile-delete <workspace> --id <profile_id>`。

`decision` 为 `advisory`：已验证 critical → `block`（建议），未验证 critical 或 verdict 冲突 → `require_review`，未验证 major → `warn`，minor → `pass_with_notes`，必要审查失败/超时/无效 → `incomplete`。证据 `fail` / `error` 分别触发 `EVIDENCE_FAILED` / `EVIDENCE_ERROR`；同一位置的事实冲突候选触发 `FACTUAL_CONFLICT` 并要求人工复核。`decision.aggregation` 保存发现匹配、分歧与 coverage gap；定向复审另含 `decision.aggregation.prior_findings` 与 `decision.prior_resolution`。

同键同请求重放返回原句柄。失败/超时任务可用 `weft.retry` 重新执行，或用新键重新提交。Gateway 断开时 Worker 会继续执行。Worker 崩溃后，确认旧进程组不存在才会重领任务，无法确认时任务会进入失败状态。

## CI 检查

`weft check` 直接向 workspace 队列提交一次审查并等待终态，要求已有 `weft worker` 运行：

```sh
node dist/src/cli.js worker /absolute/path/to/repo &
node dist/src/cli.js check /absolute/path/to/repo --base "$BASE_SHA" --target "$HEAD_SHA" --members codex
```

`--base` / `--target` 必填；可用 `--mode cross_review|parallel_review`、`--generator claude|codex`、`--members`、`--profile`、`--idempotency-key`、`--timeout-ms` 和 `--json`。默认 `cross_review`、`generator=claude`、`members=codex`，超时 10 分钟。默认同参数重放现有任务。超时取消后，加 `--fresh` 开始新任务，或传入新的 `--idempotency-key`。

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

适配器隔离探针和双模型对照的运行方式见[审查复验](review/README.md)。
