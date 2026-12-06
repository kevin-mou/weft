---
name: weft
description: 用 weft CLI 参与 Goal 协作：查看身份与待办，领取并提交任务。
---

Weft 是常驻的 Goal 协作服务，通过短命 CLI 收发任务。所有命令支持 `--json`。

- 每个聊天使用独立的 `WEFT_CONTEXT` 上下文文件；首次使用时用 `weft goal create "<标题>" --as <名称> --key <键>` 或 `weft goal join <goal_id> --as <名称>` 初始化。
- 查看：`weft status`、`weft goal list`、`weft inbox`。查看只读不领取；`inbox --after <cursor> --wait` 等待新变化。
- 领取与交付：`weft task claim <step_id>` → 执行 → `weft task submit <attempt_id> --file <结果|->`。无法完成时 `weft task block <attempt_id> --reason <原因>`，解决后 `weft task resume <step_id>`。
- 派工：`weft task send --to <成员> --text <指令> --key <键>`；重试必须复用同一个键，同键不同内容会报冲突。
- 多步计划：`weft task create --file <计划.json> --key <键>`。计划步骤包含 `to`、`inputs`、`decision`、`onReject`、`independentOf`。决定步骤提交时加 `--decision approve|changes_requested` 并附意见；退回后任务阻塞，由发起者 `weft task retry <task_id> --round N` 重开，返工步骤自动携带被退版本与审核意见。
- 正文按需读取：`weft artifact read <artifact_id>`；`task show` 给出任务状态、步骤、尝试与卡住原因。
- 独立执行器：`weft run --command "<无头命令>"` 以当前上下文成员身份监听并领取步骤；命令从 stdin 读取提示词（指令与输入产物），把 Markdown 交付物写到 stdout；决定步骤最后单独一行输出 `DECISION: approve|changes_requested`。`--once` 只处理当前就绪步骤后退出。无法确认执行结果的通知按“待人工核对”处理，不要自动重跑。
- MCP 宿主：`weft mcp` 用当前上下文启动 stdio MCP 服务，暴露 `weft_status`、`weft_inbox`、`weft_task_*`、`weft_artifact_*` 等工具；语义与 CLI 相同，仍经服务 socket 调用。
- 旧库导入的步骤：`task show` 里状态为 `unassigned`（「待指定成员」）的步骤尚无接收者，不能领取；只有 Goal 创建者能用 `weft task bind <step_id> --to <成员>` 补全。`weft migrate legacy` 是运维操作，服务运行期间会被拒绝；需要迁移时提示用户先停止服务再执行。
- 服务不可用时提示用户先在终端运行 `weft serve`；不要改用其他方式写入状态。
