# Weft 使用指南

一个 Goal 可以同时容纳手动协作者和自动执行器。以「Weft协作工程」为例，`codex` 在当前聊天派工，`claude-runner` 用 Claude Code 自动接单。已经打开的 Claude 聊天可以继续用自己的成员名 `claude` 手动接单。

## 1. 初始化服务和成员

在 Weft 源码目录用 Node.js 24 执行 `npm ci` 和 `npm run build`，再在服务终端运行 `node dist/src/cli.js serve`。使用现有服务时，可直接在 Codex 聊天中输入「查看 Weft 当前 Goal」，核对身份和目标。新环境先用 [快速开始](../README.md#weft-v1-快速开始阶段单步闭环) 创建或加入 Goal。

在另一个终端，从 Weft 工程目录启动执行器。先确认 `claude -p` 已完成登录且可运行。

```sh
export WEFT_CONTEXT="$HOME/.weft/contexts/claude-runner"
node dist/src/cli.js goal list
node dist/src/cli.js goal join GOAL_ID --as claude-runner
node dist/src/cli.js run --member claude-runner --command 'claude -p'
```

`GOAL_ID` 取自列表里的目标。每个聊天或执行器使用自己的上下文。首次试用可以加 `--once`，在派工后启动一次并自动退出。日常保持服务和执行器运行，macOS 上可用用户级 launchd 托管这两个进程。执行代码任务时，用 `weft run --cwd DIR` 指定执行器实际工作的仓库目录，并在任务里写清基线和交付内容。

能提供稳定会话标识的聊天，加入 Goal 时用 `--session <id>` 登记当前会话（或设 `WEFT_SESSION_ID`，CLI 与 MCP 会自动带上）；同一上下文重新加入会更新该记录，观察台「参与者」页签可以看到。独立执行器这类成员通常不需要。

## 2. 派工并等结果

在 Codex 聊天中可以直接说：

> 在当前 Weft Goal 中请 claude-runner 总结这份登录方案的三处缺口。用方案正文作输入，返回任务 ID，并告诉我任务是否已领取。

同一操作也可从终端完成。在发送方上下文中运行下列命令，将上一条返回的 ID 代入下一条。

```sh
node dist/src/cli.js artifact put --file design.md --json
node dist/src/cli.js task send --to claude-runner --text '总结输入方案的三处缺口' --input ARTIFACT_ID --key login-review-1 --json
node dist/src/cli.js task wait TASK_ID --timeout 60000 --json
node dist/src/cli.js artifact read RESULT_ID
```

派工成功后步骤为 `ready`。执行器领取后进入 `running`，随后交付。单步任务的结果 ID 取自 `task wait` 返回的步骤中已提交的 `attempts[].artifact_id`。自动化脚本根据 `wait_status` 分支，完成正常退出，`blocked`、`cancelled`、`unassigned` 需要查看详情，`timeout` 可以继续等待。发送请求丢失回包时，复用原命令和原 `--key` 取回同一个任务。

已派给 `claude` 的任务仍由 `claude` 领取。手动接单只需 `weft inbox`、`weft task claim STEP_ID`、`weft task submit ATTEMPT_ID --file result.md`。

## 3. 从单步扩展到实现、独立审核和返工

先让计划中所有接收者加入同一 Goal，再保存以下内容为 `review-plan.json`。将 `DESIGN_ID` 换成通过 `artifact put` 保存的设计版本。实现者将设计原文与该版本 ID 一起写进交付包，审核执行器通过 `inputs` 获得原文。代码审核还要求 Claude 能访问对应仓库及交付的完整提交 SHA。

```json
{
  "title": "登录功能：实现与独立审核",
  "steps": [
    {
      "id": "implement",
      "to": "codex",
      "instruction": "读取 Weft 产物 DESIGN_ID 并据此实现。交付设计原文与版本 ID、仓库标识、完整代码提交 SHA 和测试结果。"
    },
    {
      "id": "review",
      "to": "claude-runner",
      "inputs": ["implement"],
      "decision": true,
      "independentOf": "implement",
      "onReject": "implement",
      "instruction": "对照 DESIGN_ID 审核本轮实现，提交意见和决定。"
    }
  ]
}
```

运行 `weft task create --file review-plan.json --key login-flow-1 --json`。Codex 用收件箱领取实现步骤并交付，Claude 执行器随后自动领取审核。执行器在意见正文末行输出 `DECISION: approve` 或 `DECISION: changes_requested`。若需后续验收，可在计划提交前追加指定验收人的决定步骤。

审核退回后，发起者先读意见，再运行 `weft task retry TASK_ID --round N`。N 使用 `task show` 或退回通知给出的轮次，首轮为 0。重开后保留任务 ID，并生成新的返工步骤和审核步骤。若发起端需要自动返工，以服务记录的轮次为准设置上限。例如最多执行三轮，只允许为退回的轮次 0、1 发起重试。轮次 2 退回时交给人处理。

## 4. 看哪里卡住

| 状态 | 处理 |
|---|---|
| 一直待领取 | 核对派工成员名、执行器的 `WEFT_CONTEXT`、当前 Goal 和执行器是否在线。执行器重新上线后可以领取积压任务。 |
| 执行受阻 | 用 `task show TASK_ID` 看责任人和原因。解决权限、输入或输出问题后，由接收者用 `task resume STEP_ID` 恢复。 |
| 审核退回 | 由发起者按通知轮次执行 `task retry`。 |
| 执行器提示待人工核对 | 先检查进程和工作区。确认结果后用原 attempt 提交；需要重新派工时先取消原任务。 |

## 5. 让已打开的 Claude Code 会话接单

自动接单依赖 Claude Code 的 Channel 通知，**只在终端里以交互方式启动的 CLI 会话生效**。桌面 App 的 Code 标签页不适用：它以非交互模式（stream-json）驱动 Claude Code，官方规定开发版 Channel 只能在交互式会话中加载（`-p` / Agent SDK 模式下启动参数被忽略），通知会被宿主静默丢弃——表现为任务一直停在待领取，会话里看不到 `<channel>` 消息。桌面 App 会话只能像手动成员一样用 `weft_inbox` 主动查收件箱接单。

保留一个单独的 CLI 会话绑定。已有成员 `claude` 时，复用该成员原有的上下文路径。首次加入才创建新绑定。建议先在独立测试 Goal 验收，避免自动触发现有待办。

从 Weft 源码目录注册专用 MCP 入口。下面的项目级配置注册一次，随后启动指定的 Claude Code 聊天。

```sh
# 如果已经有成员 claude，请把此路径替换为该会话原有的上下文路径
weft_channel_context="$HOME/.weft/contexts/claude-channel"
node dist/src/cli.js goal join GOAL_ID --as claude --context "$weft_channel_context"

claude mcp add --scope local --transport stdio weft-channel -- \
  "$(command -v node)" "$PWD/dist/src/cli.js" mcp --channel --context "$weft_channel_context"
claude --dangerously-load-development-channels server:weft-channel
```

启动时按 Claude Code 提示确认开发 Channel。可再加 `--allowedTools "mcp__weft__weft_task_claim,mcp__weft__weft_task_submit,mcp__weft__weft_inbox,mcp__weft__weft_status"` 预放行领取和提交工具，避免接单时弹权限确认。保持该会话打开，在发送方给 `claude` 派一个无需额外权限的短任务。验收时查看任务从待领取变为执行中，并能从同一个任务 ID 读取结果。2026-12-06 用 Claude Code 2.1.337 实测：确认开发 Channel 后，就绪通知作为会话首条消息（`<channel source="weft-channel" goal_id="…" step_id="…">`）直接唤醒会话，约 2 秒自动领取、约 3.4 秒完成提交，全程无需任何手动输入。

这个入口按当前 Goal 投递，每条通知只带 Goal ID 和步骤 ID。任务正文、领取、提交和阻塞仍走原有 MCP 工具。关闭会话期间任务留在收件箱，重开同一绑定可补收就绪任务。已经领取的步骤可在 `weft_inbox` 中找回原 attempt。同一成员的多个会话都注册 `--channel` 时，收不到通知的桌面会话不影响 CLI 会话接单，但建议只保留一个真正负责接单的 CLI 会话。启动独立执行器时仍使用另一个成员名和上下文。[Claude Code Channels 配置参考](https://code.claude.com/docs/en/channels-reference)

## 6. 只读观察台（`weft ui`）

`weft ui` 启动一个本机只读页面，用来查看进度而不是操作任务：左侧列出当前上下文可见的全部 Goal，右侧有参与者、任务（点开可看步骤、执行尝试和产物）与事件日志三个页签，每 3 秒自动刷新，可暂停。

```sh
export WEFT_CONTEXT="$HOME/.weft/contexts/weft-collab"   # 以哪个聊天/成员身份观察
node dist/src/cli.js ui                                  # 打印带访问令牌的完整 URL
```

默认绑定 `127.0.0.1` 的随机端口，打开终端打印的完整 URL 即可（令牌只在此 URL 中，API 请求需要它；令牌随进程退出失效）。`--port N` 固定端口，`--context PATH` 覆盖上下文。页面只读：能否看到明细取决于该上下文是否已加入对应 Goal；未加入时只显示 Goal 标题，明细接口返回 `NOT_A_MEMBER`。领取和提交仍用 CLI 或 MCP。

## 7. 后续自动化顺序

T3 提供独立的发起、等待和查看动作，并通过各工具的适配器执行任务。Weft 采用同样的动作边界。CLI 和 MCP 都能派工，执行器负责开工和回传，`task wait` 让调用方按稳定的任务 ID 跟进。[T3 外部接入与脚本命令](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md)

已在隔离 Goal 中验证 Claude Code 的两条单步链路。无头执行器读取输入产物并交付；Claude Code 2.1.337 的打开会话收到 Channel 通知后，无需手动输入任务即可领取和提交，发起方读回了预期 Markdown。项目测试另外覆盖了离线补收和阻塞后恢复。

1. 交付前分别验收独立执行器和原会话两条链路，覆盖关闭后补领、重复通知、提交失败和受宿主权限阻塞。
2. 用同一执行器契约接入下一个实际需要的工具。原聊天唤醒按宿主分别验证。
3. 远程入口或飞书接入同一套 Goal、派工和状态接口。先完成授权、派工和结果通知，再扩大可执行操作。
