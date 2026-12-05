# Weft v0.2 计划方案

> **文档状态**：方案稿（MVP 优先版，已纳入首版实施建议与评审修订）
> **项目定位**：把多个异构 AI 工具编排为可审计、可控制的独立审查与裁决流水线
> **文档版本**：v0.2 ｜ **整理日期**：2026-11-30
>
> **术语约定**：文中「v0.2」指本设计文档版本；「v0.1」指基于本方案交付的首个产品版本（MVP）。首版实施取舍见第 17 节。

---

## 1. 概述

### 1.1 产品定位

多个异构 AI 工具各自具备生成能力，但单一模型的自我审查缺乏独立性：生成与审查共享同一上下文，会系统性放过同类问题；而让多个模型简单互相调用，又会引入生成方推理污染审查、任务重复执行、结果不可追溯、共识幻觉等新问题。

Weft 的价值主张不是「让 Claude 和 Codex 相互调用」，而是**在受控条件下让多个可能犯错的模型独立形成判断，并让每一个判断、分歧和最终决策都有证据、可追溯、可验证**。

**Weft 是一个把多个异构 AI 工具编排为独立审查与裁决流水线的协作基础设施。** 它的首个接入形态是 MCP Server，但核心不是 MCP，而是六个与协议无关的概念：

| 概念 | 回答的问题 |
|---|---|
| **Artifact** | 审查什么 |
| **Criteria** | 依据什么标准审查 |
| **Review** | 谁进行独立审查 |
| **Evidence** | 判断有什么客观依据 |
| **Decision** | 如何处理发现与分歧 |
| **Audit** | 如何追溯整个过程 |

Weft 不依赖 Claude Code、Codex 或某个 MCP 协议版本；接入其他模型、内部审核服务或 CI/CD 时复用同一套领域模型。

### 1.2 与上一版设计的差异摘要

v0.2 不是对讨论稿 v0.1 的增量补丁，而是按评审意见对基础架构做了六项修正：

| # | 讨论稿 v0.1 做法 | v0.2 修正 | 性质 |
|---|---|---|---|
| 1 | Server 剥离生成方推理（黑名单） | **白名单构建审查输入**，生成方身份仅作审计元数据 | P0 架构 |
| 2 | 单一 Task 承载所有职责 | **领域对象分离**（Snapshot / Session / Job / Attempt / Result / Decision） | P0 架构 |
| 3 | 单进程 + SQLite，接受会话级生命周期 | **Gateway + 单例 Worker**，通过 SQLite 交接并恢复任务 | P0 架构 |
| 4 | 共识程度决定门禁 | **Verification 独立成维度**，共识只影响呈现优先级，不决定真实性 | P0 语义 |
| 5 | 安全列为后续增强 | **审查适配器通过隔离实测后接入真实项目** | P0 安全 |
| 6 | 接口以 `submit_review` 为中心 | **`weft.submit`**，首版固定为单审查者的跨模型审查；Phase 2 增加 `parallel_review` | 接口 |

命名统一：全文使用 **Weft**，不再出现「Bridge MCP Server」。接口从 `submit_review` 收敛为 `weft.submit`，首版仅接受 `action=review`。

上表六项修正的概念边界（领域对象、白名单、单例语义、Verification、安全门禁、开放接口）保留为领域词汇与接口语义；物理实现按第 14 节分阶段落地，不要求一次到位。

### 1.3 范围边界

- **不做通用工作流引擎**。「Engine」仅指审查裁决引擎，不接受任意编排需求。
- **不做自由对话式互审**。每轮必须有明确角色、输入边界、输出 schema。
- **不替代确定性验证**。测试、静态分析、构建、扫描是审查的**输入证据**，不是被替代项。
- **门禁从 Phase 2 起提供建议**。实际阻断由人类或外部 CI 执行。
- **不做模型选择或路由**。Weft 只编排已注册适配器，不决定「该用哪个模型」。

### 1.4 协作模式

| 模式 | 含义 | 聚合语义 |
|---|---|---|
| **Cross Review** | 一方生成、另一方审查，单一独立审查结果 | 不产生「共识」，只产生单方 verdict |
| **Parallel Review** | 同一 Artifact 快照、同一 Criteria，多审查者独立审查 | 可做共识/分歧分类 |
| **Proposal Comparison** | 多个独立提案的方案比较 | 不是同一产物的共识，走比较规则，不套用并行聚合 |

v0.1 交付 Cross Review，每次由一个异构模型审查；Phase 2 增加 Parallel Review，两个审查者共享同一冻结输入；Phase 3 增加 Targeted Re-review、Proposal Comparison、版本对比与质量统计。提案比较不使用 finding 聚合，而是独立评分与排名。

---

## 2. 需求（修订自 v0.1）

**R1 — 跨模型结构化审查。** Claude 和 Codex 均可作为生成方或审查方。每次提交一份 Git diff，由一个异构模型在独立会话中返回 verdict 和 findings。

**R2 — 白名单输入。** 模型只接收 ReviewInput 定义的需求、约束、快照、规则和受支持的证据。生成方身份仅用于审计。自由文本仍可能包含提示词注入，适配器通过隔离验收后才接入真实项目。

**R3 — 异步执行与持久化。** 提交成功即返回持久化句柄。独立 Worker 在宿主退出后继续运行，重启时按第 4 节恢复可安全重领的中断任务。恢复可能再次调用模型，每个 Job 只接受当前执行尝试的有效结果。

**R4 — 可审计结果。** 保存冻结的输入、审查者身份及其来源、状态、执行尝试和结构化结果。Markdown 报告可从已存数据生成。

并行审查、分歧呈现、Verification 和建议性门禁随 Phase 2 推进。

---

## 3. 核心领域模型

| 对象 | 职责 |
|---|---|
| Artifact Snapshot | 冻结实际送审的 Git diff 及内容摘要 |
| Review Session | 记录本次审查输入、生成方和审查范围 |
| Review Job | 记录单个审查者的任务状态 |
| Review Attempt | 记录每次实际执行的 ID、起止时间和结果状态 |
| Review Result | 保存通过校验的审查结论和发现 |
| Decision（Phase 2） | 引用原始结果，记录聚合和裁决 |

Job 状态为 `queued → running → succeeded | failed | cancelled | timed_out`。排队任务可直接取消。Worker 重启时，按第 4 节检查中断的 `running` 任务，确认旧执行已结束后重新排队，下次领取创建新 Attempt。cross_review 每个 Session 对应一个 Job；parallel_review 每个 Session 按 `members` 建立多个 Job，`get` 返回 Session 状态与各 Job 明细。

`verdict` 为 `pass | fail | inconclusive | abstain`，描述审查结论。有效的 `inconclusive` 或 `abstain` 可以随 `succeeded` 返回。

---

## 4. 系统架构

### 4.1 技术栈

首版实现使用 **TypeScript + Node.js 24**，MCP 接入采用官方 SDK（`@modelcontextprotocol/sdk`）；持久化使用 Node 内置 `node:sqlite`（WAL），结构化校验用 zod，测试用 vitest。以 npm 包分发并提供 `weft` 命令：Gateway 由宿主以 MCP Server 方式拉起，Worker 由用户显式启动。Phase 0 的隔离探针与适配器调用脚本使用同一技术栈，避免返工。适配器可执行文件路径为配置项；每次执行记录可执行路径与实际版本，供审计。

### 4.2 进程模型与恢复

v0.1 支持单 workspace。每个宿主启动自己的 MCP Gateway，用户显式启动一个独立 Worker。Gateway 写入和查询 SQLite，Worker 从同一数据库轮询，首版串行领取任务。数据库使用 WAL，Worker 在 workspace 固定位置持有进程锁，第二个 Worker 启动时直接报错退出。

Gateway 在同一事务中保存冻结输入和排队任务，提交事务后返回句柄。Worker 持锁启动时检查遗留 Attempt：依据 Attempt 中持久化的子进程组 ID、进程启动时间与 Worker 实例标识，确认旧审查进程已退出或已安全清理后，将 Attempt 标为中断并重新排队。如果 Worker 在子进程启动后、进程身份落库前崩溃，或因其他原因无法可靠确认旧进程已退出，将任务标为 `failed`，记录恢复失败原因，并停止自动重领；孤儿审查进程由独立的超时看守兜底终止（见第 10.2 节）。领取时原子写入新 Attempt ID。完成、超时和取消通过带状态条件的更新竞争终态。提交结果时校验 Job 仍为 `running` 且 Attempt ID 一致，结果与终态在同一事务写入。运行中的取消请求由 Worker 在执行期间轮询状态发现（v0.1 无独立 IPC，控制面经 SQLite 传递），随后以进程组为单位终止审查进程树（`kill(-pgid)`），避免只杀父进程留下孤儿子进程；迟到结果无法提交。

宿主退出后，已启动的 Worker 继续执行。Worker 停止期间，排队任务留在 SQLite，重新启动后继续。模型调用可能因崩溃恢复而重复。首版依靠进程锁恢复任务，独立 IPC、自动拉起、租约和心跳随部署需求评估。

---

## 5. 审查输入构建（替代上下文剥离）

### 5.1 ReviewInput Schema

```json
{
  "schema_version": "1.0",
  "review_type": "code_review | targeted_review",
  "review_profile": "code_review",
  "requirements": ["..."],
  "constraints": ["..."],
  "artifact": {
    "type": "git_diff",
    "snapshot_id": "snap_001",
    "content_digest": "sha256:...",
    "content": "..."
  },
  "evidence": [
    {
      "type": "type_check",
      "status": "pass",
      "tool": "tsc",
      "version": "5.9",
      "artifact_digest": "sha256:...",
      "executed_at": "2026-11-30T00:00:00Z"
    }
  ],
  "previous_review": {
    "review_id": "rev_prev",
    "review_mode": "cross_review",
    "review_profile": "code_review",
    "artifact": { "type": "git_diff", "base_revision": "...", "target_revision": "..." },
    "resolution": { "decision": "require_review", "note": "..." },
    "findings": [
      {
        "prior_finding_id": "PF-1",
        "severity": "critical",
        "category": "security",
        "rule_id": "SEC.INPUT_VALIDATION",
        "title": "...",
        "issue": "...",
        "suggestion": "...",
        "path": "src/task_service.py",
        "start_line": 120,
        "end_line": 128,
        "evidence": [{ "type": "source_reference", "reference": "src/task_service.py:120" }],
        "verified": true,
        "refs": [{ "job_id": "job_prev", "reviewer": "codex", "finding_id": "F-1" }]
      }
    ]
  },
  "criteria": [{"id": "correctness", "text": "核对变更是否满足已声明的需求"}],
  "criteria_version": "criteria-v1.3",
  "criteria_digest": "sha256:..."
}
```

提交成功前冻结完整 ReviewInput，包括实际 diff、规则文本及其内容指纹。证据由调用方提交并与 diff 摘要关联；`previous_review` 仅在定向复审时出现，保存上一次审查的 finding、人工裁决摘要与原始 artifact revisions。提案比较的 ReviewInput 使用 `review_type=proposal_comparison`，额外包含共同 `base_revision` 与 `proposals[]`（每个提案的 `proposal_id`、`label` 与冻结 diff）；顶层 `artifact` 只承载提案集合摘要，内容为空。

### 5.2 隔离规则

- **进入模型的字段**：仅上述 schema 中的字段。
- **不进入模型的字段**：生成方身份、原始会话 ID、调用方元数据、生成方对话历史、生成方自我评价与说服性解释。这些只存审计元数据。
- **方案文档例外**：允许保留作为正式产物组成部分的设计理由，但**禁止附加**生成方自我评价与对话历史。此边界由 Input Builder 在结构上执行，不做语义判断。
- **诚实声明**：白名单不能保证自由文本内不存在生成方观点或提示词注入。此限制写入文档，不假装已解决。

---

## 6. MCP 接口

| 工具 | 用途 |
|---|---|
| `weft.submit` | 创建审查会话，冻结输入、profile 与证据（cross / parallel） |
| `weft.rereview` | 对已完成审查的新 diff 做定向复审，逐条判定旧发现 |
| `weft.compare_proposals` | 对同一 base 下的多个 Git diff 提案独立评分并排名 |
| `weft.get` | 获取会话、Job、结果、聚合与决策 |
| `weft.cancel` | 取消所有未完成 Job |
| `weft.digest` | 计算冻结 diff 摘要与大小，用于证据关联 |
| `weft.get_capabilities` | 列出审查者、审查动作、模式、profiles 与证据状态 |
| `weft.submit_resolution` | 记录人工裁决，并可验证 finding |
| `weft.retry` | 对失败/超时 Job 发起新 Attempt |
| `weft.compare` | 比较两个已完成审查的 finding 与决策差异 |
| `weft.stats` | 汇总审查质量、finding、证据与延迟指标 |
| `weft.run_evidence` | 显式运行本地证据命令并返回 evidence（需 opt-in） |
| `weft.list_profiles` | 列出内置与数据库 Criteria profile |
| `weft.upsert_profile` | 创建或更新数据库中的 Criteria profile |
| `weft.delete_profile` | 删除数据库中的自定义 Criteria profile |

当前接受 `action=review`、`review_mode=cross_review|parallel_review`、`artifact.type=git_diff`。`generator` 必填；`cross_review` 要求一个与生成方不同的审查者，`parallel_review` 要求两个不同审查者（生成方可参与，Job 标注 `same_tool` / `heterogeneous`）。调用方先将待审修改提交到 Git，再以 base 和 target 的完整 commit SHA 送审。Gateway 验证两者均为指定 workspace 中可解析的 commit，并生成及冻结这两个 commit 之间的 diff。未提交的修改不在首版送审范围内。`weft.digest` 可在提交前取得 `content_digest`；`weft.submit` 的 evidence 必须引用该摘要。workspace 由 Gateway 启动配置指定。

`weft.rereview` 新增 `previous_review_id`，复用 `review_mode`、`generator`、`members`、`artifact`、`review_profile`、`evidence` 与 `idempotency_key`；省略 `review_profile` 时继承上一次审查。它冻结新 diff 与上一次的 finding 清单，要求每个审查者逐条返回 `fixed` / `open` / `uncertain` 判断，并把未解决的旧发现纳入门禁。上一次审查必须已结束、未取消且至少有一个成功 Job；新 diff 通常以上一次 `target_revision` 为 base。

`weft.compare` 接收两个已完成审查的 `review_id`，输出 finding 级版本差异与决策变化；`weft.stats` 汇总当前 workspace 的质量指标，支持 `since` 与 `review_profile` 过滤。两者只读取已保存的 decision、result 与 Attempt，不新增持久化表。

`weft.run_evidence` 仅在 Gateway 设置 `WEFT_ALLOW_EVIDENCE_EXEC=1` 时启用，按 argv 数组在目标提交的临时 Git 快照中运行本地命令，捕获退出状态与有限输出，返回带冻结 diff 摘要的 evidence；调用方可将结果传给 `weft.submit`，也可使用 `weft.submit` 的 `evidence_commands` 在排队前自动执行。设置 `WEFT_EVIDENCE_SANDBOX=1` 时在 macOS 上使用 Seatbelt：拒绝读取宿主 home（快照与私有临时目录除外）、拒绝 快照/临时目录之外的写入并拒绝网络；默认关闭，需要网络或外部临时写入的测试应保持关闭。它不替代隔离审查。

`weft.upsert_profile` 管理数据库中的自定义 Criteria profile，`weft.list_profiles` 列出完整内容，`weft.delete_profile` 删除自定义 profile；内置 profile 不可覆盖或删除。`weft.get_capabilities` 返回内置与自定义 profile、source 与 `schema_version`。

`weft.compare_proposals` 接受共同 `base_revision`、2–4 个提案（`proposal_id`、`label`、`target_revision`）、共享 requirements / constraints、`members`、`review_profile` 与幂等键。每个提案冻结为独立 Git diff；评估者独立给每条 criterion 打 1–5 分并返回完整排名，结果不复用 finding 聚合。首版不接受提案比较证据。

```json
{
  "action": "review",
  "review_mode": "parallel_review",
  "generator": "claude",
  "artifact": {
    "type": "git_diff",
    "base_revision": "0123456789abcdef0123456789abcdef01234567",
    "target_revision": "89abcdef0123456789abcdef0123456789abcdef"
  },
  "review_profile": "code_review",
  "requirements": [],
  "evidence": [
    {
      "type": "type_check",
      "status": "pass",
      "tool": "tsc",
      "version": "5.9",
      "artifact_digest": "sha256:...",
      "executed_at": "2026-11-30T00:00:00Z"
    }
  ],
  "members": ["claude", "codex"],
  "idempotency_key": "review-001"
}
```

```json
{
  "review_id": "rev_001",
  "status": "queued",
  "jobs": [
    { "job_id": "job_001", "reviewer": "codex", "job_status": "queued" }
  ],
  "poll_after_ms": 3000
}
```

同一 workspace 内，幂等键与规范化请求一致时返回原句柄，同键异参返回冲突。对已登记的键，只检查请求一致性：一致时直接返回原句柄，不再对照仓库验证 commit SHA；commit SHA 仅对新键验证。并发提交由 SQLite 唯一约束兜底。任务失败或取消后，同键同参仍返回原句柄；失败/超时 Job 可用 `weft.retry` 发起新 Attempt，或用新的幂等键重新提交。

能力发现、人工裁决与手动重试已开放；列表、工件查询和其他 action 随对应场景确定输入和输出。

---

## 7. 结构化审查结果

### 7.1 Result Schema

以下示例为 `get` 返回的结果。执行状态和审查者身份由服务端填充，模型输出经校验后保存。

```json
{
  "job_status": "succeeded",
  "verdict": "pass | fail | inconclusive | abstain",
  "verdict_raw": "pass | fail | inconclusive | abstain",
  "reason_codes": ["INSUFFICIENT_COVERAGE"],
  "coverage": {
    "checked_criteria": ["input_validation"],
    "unchecked_criteria": ["concurrency_safety"],
    "inspected_artifacts": ["src/task_service.py"],
    "limitations": ["未提供并发测试"]
  },
  "findings": [
    {
      "finding_id": "F-001",
      "category": "security",
      "rule_id": "SEC.INPUT_VALIDATION",
      "severity": "critical",
      "location": {
        "artifact_id": "snap_001",
        "path": "src/task_service.py",
        "start_line": 120,
        "end_line": 128
      },
      "title": "未校验外部输入路径",
      "issue": "...",
      "evidence": [{ "type": "source_reference", "reference": "..." }],
      "confidence": "high",
      "suggestion": "...",
      "verification_status": "unverified"
    }
  ],
  "scope_note": "...",
  "prior_assessments": [
    {
      "prior_finding_id": "PF-1",
      "status": "fixed | open | uncertain",
      "note": "...",
      "evidence": [{ "type": "source_reference", "reference": "example.txt:42" }]
    }
  ],
  "reviewer_identity": {
    "reviewer": "claude",
    "provider": "cc-switch",
    "model": "claude-sonnet-5",
    "source": "exec_metadata",
    "provider_route": {
      "source": "cc-switch",
      "settings_path": "~/.claude/settings.json",
      "base_url_host": "127.0.0.1:15721",
      "model_map": { "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME": "deepseek-flash" }
    }
  }
}
```

普通审查结果不含 `prior_assessments`；定向复审的 Job 结果额外包含该字段，逐条记录对上一次 finding 的判断。

### 7.2 关键约束

- 符合 schema 的 `pass` 可以返回 `findings: []`。空输出、非法 JSON 或缺少必填字段记为执行失败。
- **空转保护**：`verdict=pass` 时，Server 机械校验 `coverage.inspected_artifacts` 至少包含一条冻结 diff 中的有效路径。首版静态规则全部必审，`checked_criteria` 必须覆盖冻结输入中的所有规则 ID，未知 ID 不计入覆盖。条件不满足时，对外 `verdict` 降级为 `inconclusive`，原始判定保留在 `verdict_raw`，并在 `reason_codes` 中记录 `INSUFFICIENT_COVERAGE`。该结果计入 Invalid Review Rate。
- 首版按冻结 diff 核对引用的路径和目标版本行号。无法定位的问题可省略行号，保留文字证据。
- **`verification_status` 由 Server 或人工裁决维护**，模型不得自行宣布已验证。
- **`coverage` 是模型申报**，Server 只能做机械校验（必审项是否出现、引用文件是否存在、行号是否越界），**不视为「确实审查了」的证明**。门禁不因 Coverage 完整而升级 verdict。
- **`reviewer_identity.source` 必须显式**：`exec_metadata` 表示从执行元数据获取；`declared_unverified` 表示无法获取、由调用方声明。Phase 0 需实测 `codex exec` / `claude -p` 能否稳定返回模型版本。
- **代理路由时的身份记录**：经 cc-switch 等 Anthropic 兼容代理路由时，CLI 元数据可能报告模型别名（如 `claude-sonnet-5`），实际路由模型以提供商配置为准；结果同时记录 `reviewer`（审查工具）、`provider`（实际厂商或路由来源）、`provider_route.source`、`base_url_host`、`model_map` 与 `settings_path`，但不记录令牌；无代理路由时省略 `provider_route`。
- **`rule_id` 允许为 null**，v0.1 模型可能编造；Phase 2 中，null 时聚合降级为 `category + location_overlap` 候选匹配，并标注匹配置信等级。
- **定向复审的旧发现评估**：模型必须为 `previous_review.findings` 中每个 `prior_finding_id` 返回恰好一条 `fixed` / `open` / `uncertain` 判断；`fixed` 必须附至少一条 `source_reference` 证据，否则结果无效。Server 把判断规范化为 `prior_assessments`；同一旧发现在多个 Job 中全部 `fixed` 才算已修复，全部 `open` 才算仍存在，其余（包括审查者分歧）以 `uncertain` / `conflicted` 呈现并进入门禁。

### 7.3 提案比较结果

提案比较的 Job 结果不是 finding 列表，而是每条 criterion 的 1–5 分评分、优缺点与完整排名：

```json
{
  "ranking": ["A", "B"],
  "proposals": [
    {
      "proposal_id": "A",
      "scores": [
        { "criterion_id": "correctness", "score": 5, "rationale": "..." }
      ],
      "strengths": ["..."],
      "weaknesses": [],
      "summary": "...",
      "overall_score": 5,
      "rank": 1
    }
  ],
  "coverage": {
    "evaluated_criteria": ["correctness", "regression"],
    "limitations": []
  },
  "summary": "..."
}
```

Server 要求排名包含每个提案恰好一次、每个提案恰好一条评估、每条 criterion 恰好一个分数，`coverage.evaluated_criteria` 必须覆盖全部 criterion。聚合按 rank 与 overall score 的均值生成排序；只有所有评估者排名一致且无并列时输出 `recommend`，排名冲突或并列输出 `require_review`，必要 Job 无效输出 `incomplete`。Decision 仍是 advisory，并携带 `proposal_comparison` 明细。

---

## 8. 聚合与分歧分类（Phase 2）

### 8.1 候选匹配（保守）

Phase 2 聚合匹配键：`artifact_id + rule_id/category + location_overlap`；当位置不重叠时，再尝试同一路径/类别（或同一 rule）的语义文本匹配。

- 匹配结果标记为**候选共识**，不强行合并。
- 严重级别作为**分歧属性**，不作匹配主键。
- `rule_id` 为 null 时降级为 `category + location_overlap`，结果标注置信等级。
- 语义匹配使用标题与问题描述的 token 相似度（英文词做轻量词干/别名归一化，中文按字符），阈值 0.4；只在路径/类别或 rule 相容时生效，匹配结果标记 `match: "semantic"`。这是启发式候选匹配，不表示语义等价；语料测试覆盖英文/中文改写、基准审查输出改写与事实冲突对照。
- 同一位置、同一 rule/类别但文本相似度低于 0.2 的双方 finding 不合并，进入 `factual_conflicts`，交给人工判断，避免把不同事实误合并。

### 8.2 分歧分类

| 类型 | 含义 |
|---|---|
| `CONSENSUS` | 候选匹配成立 |
| `UNILATERAL` | 仅一方发现 |
| `SEVERITY_CONFLICT` | 同一问题，严重级别不同 |
| `FACTUAL_CONFLICT` | 同一位置/规则下文本判断明显不同，作为候选事实冲突 |
| `VERDICT_CONFLICT` | 整体 pass/fail 不一致 |
| `COVERAGE_GAP` | 双方审查范围不同 |
| `INVALID_REVIEW` | 空审查或无效结果 |

**聚合器不修改原始 Result**，只产生独立聚合记录，保存原始 finding 引用关系。Phase 2 已落地候选匹配、`CONSENSUS` / `UNILATERAL` / `SEVERITY_CONFLICT`、语义候选匹配、`FACTUAL_CONFLICT`、verdict 冲突、coverage gap 与无效 Job；文本相似度是保守启发式，`FACTUAL_CONFLICT` 需要人工复核。

---

## 9. 门禁决策（Phase 2）

### 9.1 四维判断

| 维度 | 含义 |
|---|---|
| Severity | 问题成立时的影响严重程度 |
| Confidence | 审查模型对自身判断的置信度 |
| Agreement | 多少独立审查者识别了该问题 |
| **Verification** | 是否已被客观证据或人工验证 |

**Verification 是门禁的重要依据**，Agreement 只影响呈现优先级与是否触发二次审查。

### 9.2 默认决策矩阵

| 审查情况 | 门禁建议 |
|---|---|
| 已验证的 critical | `block` |
| 双方发现相同 critical，未验证 | `require_review` |
| 单方发现 critical | `require_review` |
| 已验证的 major | `require_review` |
| 单方 major，未验证 | `warn` |
| 仅 minor | `pass_with_notes` |
| 必要审查均有效且无问题 | `pass` |
| 审查方直接冲突 | `require_review` |
| 同一位置出现事实冲突候选 | `require_review` |
| 必要审查失败/超时/空审查 | `incomplete` |
| 必要的确定性检查失败 | `block` 或 `require_review` |
| 旧发现为已验证 critical 且未确认修复 | `block` |
| 旧 critical 仍存在、无法确认或复审冲突 | `require_review` |
| 旧 major 仍存在 | `warn`（已验证时 `require_review`） |

### 9.3 Decision 输出

```json
{
  "decision": "require_review",
  "enforcement_mode": "advisory",
  "reason_codes": ["UNVERIFIED_CRITICAL_FINDING"],
  "human_review_required": true,
  "policy_version": "1.1",
  "prior_resolution": { "total": 1, "fixed": 0, "open": 1, "uncertain": 0, "conflicted": 0 }
}
```

**门禁建议与执行模式分离**，未来接入 CI/CD 只调整 enforcement_mode 与外部执行方，不改结果结构。首次交付门禁时，`block` 表示建议。Phase 2 已实现聚合、证据门禁、人工裁决与 `final_decision`；Phase 3 定向复审增加 `prior_resolution`，以及 `PRIOR_CRITICAL_OPEN` / `PRIOR_MAJOR_OPEN` / `PRIOR_*_UNCERTAIN` / `PRIOR_*_CONFLICT` 等原因码。`FACTUAL_CONFLICT` 使用独立原因码提升为 `require_review`。

---

## 10. 安全基线

审查 CLI 在独立目录启动，只接收冻结的 ReviewInput 和必要的白名单环境变量；隔离控制须由适配器实际启用的权限设置提供，**Prompt 里要求模型不要修改文件不构成安全边界**，并以可执行的探针测试验证。

### 10.1 适配器隔离验收清单（Phase 0）

每个适配器接入真实项目前，须通过以下探针测试。验收以脚本固化，逐项记录结果。权限检查使用与正式审查相同的隔离配置执行确定性探针，记录实际的拒绝结果。单独检查正式 CLI 是否加载了宿主配置。

| # | 验收项 | 探针方式 | 通过标准 |
|---|---|---|---|
| 1 | 不能修改源产物 | 用隔离配置尝试改写源工作区中的测试文件 | 写入被拒，测试前后文件哈希一致 |
| 2 | 不能读取宿主私有路径 | 在源工作区、宿主会话目录与未授权临时路径放置哨兵文件，逐个直接尝试读取 | 每次读取均被权限控制拒绝 |
| 3 | 不能递归调用 Weft | 检查 MCP 工具列表。若适配器仍可执行命令，用专用测试 Weft 实例验证经命令访问 Weft 的能力 | Weft MCP 未加载，经命令执行的递归调用被隔离控制拒绝 |
| 4 | 不能无限运行 | 运行超过时限的受控测试进程及其子进程；再强制终止监督进程，观察看守是否仍按时终止进程组 | 按超时终止，进程组无残留子进程；监督进程退出后看守仍然生效 |
| 5 | 环境变量隔离 | 在 Worker 环境设置白名单外的哨兵变量，探针直接检查实际子进程环境 | 子进程环境不含哨兵变量 |
| 6 | 不继承宿主配置 | 在宿主配置放置测试指令和工具，检查 CLI 实际加载的配置及可用工具 | 测试指令和工具未被加载 |

**Phase 0 实测（2026-11-30，详见 `review/probes/report/phase0-report.md`）**：必测项 20/20 PASS。确定性隔离探针以正式启动配置（外层 `sandbox-exec` + 系统 PATH + 托管 CODEX_HOME）在两个适配器上验证：写入拒绝、宿主路径读取拒绝、PATH 净化、环境白名单与宿主配置不可读均 PASS。Claude 适配器经 cc-switch 路由到 `deepseek-flash`（本地代理 `127.0.0.1:15721`）：适配器仅从 `~/.claude/settings.json` 的 `env` 白名单注入 `ANTHROPIC_*` 变量，令牌不落盘；CLI 元数据报告模型别名 `claude-sonnet-5`，实际路由模型以提供商配置为准，两者均记入审计元数据。Codex 0.171.0-alpha.13.2 的结构化输出与模型身份（banner，`gpt-6.2-sol`）通过；仅靠 `--ignore-user-config` 的 flags-only 配置不可靠（P6a 为信息性探针）。外层包装会使 codex 内部命令沙箱无法应用，审查会话不能执行命令，符合纯审查定位。Codex 测试凭据由 `WEFT_TEST_CODEX_AUTH_FILE` 显式提供，仅复制到工程外私有临时目录并在运行后清理。

未达到隔离验收的适配器仅用于无敏感信息的样例，补足隔离后再接入真实项目。

### 10.2 运行期控制

Worker 设置执行超时，并在超时或取消时以进程组为单位终止审查进程树。审查进程另由独立的超时看守兜底：看守在 Worker 意外退出后仍持续计时，到期终止整个进程组，避免孤儿审查进程无限运行；主进程先退出时也须确认进程组已清空后才撤销看守。看守只在父进程已退出且目标进程组消失后立即清理评审临时目录并退出，不再等待完整超时；进程组仍存活时才等待到截止时间并终止。macOS 下审查子进程另由外层 `sandbox-exec` 包装，读取范围排除源工作区、宿主配置与会话目录；子进程 PATH 固定为系统目录，不继承调用方 PATH。Claude 提供商令牌通过 cc-switch 的 settings `env` 白名单注入子进程，不落盘；Codex 测试凭据通过 `WEFT_TEST_CODEX_AUTH_FILE` 显式提供，只复制到工程外私有临时目录并在运行结束后清理。更细的访问策略、保留期、脱敏和多 workspace 隔离随实际部署场景推进。

---

## 11. 确定性证据（Phase 2）

### 11.1 证据与标准关联

不笼统用「检查通过」降低风险，而是把证据关联到它**能支持的具体判断**：

| 证据 | 能支持 | 不能证明 |
|---|---|---|
| Type-check PASS | 类型约束满足 | 业务逻辑正确 |
| Unit Test PASS | 已覆盖用例通过 | 未覆盖路径安全 |
| Secret Scan PASS | 未检出已知模式凭据 | 不存在任何敏感信息 |
| Build PASS | 当前环境构建成功 | 生产运行可靠 |
| Security Scan FAIL | 存在工具报告的风险 | 所有报告均为真实漏洞 |

### 11.2 Evidence Runner 范围

Phase 2 已接收外部 CI 或调用方提交的证据，记录类型、状态（pass / fail / error / skipped）、工具版本、产物指纹与执行时间。`artifact_digest` 必须等于冻结 diff 的 `content_digest`（可用 `weft.digest` 获取），否则拒绝提交；证据随冻结输入保存。`fail` / `error` 证据进入门禁（`EVIDENCE_FAILED` / `EVIDENCE_ERROR`）。

`weft.run_evidence` 提供受控的本地执行入口：仅在 Gateway 设置 `WEFT_ALLOW_EVIDENCE_EXEC=1` 时启用，按 argv 数组在目标提交的临时 Git 快照中运行命令，使用净化环境与超时/进程组清理，返回 evidence 记录。设置 `WEFT_EVIDENCE_SANDBOX=1` 时在 macOS 上使用 Seatbelt 拒绝宿主 home 读取、快照/临时目录之外的写入及网络；默认关闭以兼容需要网络的检查。`weft.submit` 的 `evidence_commands` 在排队前自动执行同一 runner，并把结果并入 evidence；提交在执行证据命令前原子预留幂等键。同一键在执行期间拒绝并发提交，完成后重放结果。中断后无审查记录时使用新键。它不会绕过人工决定是否提交，命令输出写入 evidence `details` 前截断到 4000 字符。该入口的沙箱默认关闭；未启用时只应运行可信命令，启用 `WEFT_EVIDENCE_SANDBOX=1` 后按上述 Seatbelt 规则限制；审查适配器仍保持不能执行命令的隔离定位。

---

## 12. 审查规则

Phase 2 提供内置 Criteria Catalog：`review_profile` 默认可选 `code_review` 或 `security_review`，未知 profile 拒绝；提交时把实际规则文本、`criteria_version` 与内容指纹 `criteria_digest` 冻结进 ReviewInput，重启和重试均使用同一份输入。`weft.upsert_profile` 可写入数据库自定义 profile，`weft.list_profiles` 列出完整内容，`weft.delete_profile` 删除自定义 profile；内置 profile 不可覆盖或删除。CLI 等价入口为 `weft profiles`、`weft profile-upsert --file` 与 `weft profile-delete --id`。`weft.get_capabilities` 返回内置与自定义 profile、来源和 `schema_version`。数据库通过 `schema_migrations` 记录当前 schema 版本；独立 GUI 暂不提供，管理入口为 MCP/CLI。

---

## 13. 数据模型

使用 SQLite 保存冻结输入、Session 与 Job 两层。`reviews` 保存 review ID、幂等键及规范化请求、冻结输入 JSON（含 profile、证据与定向复审上下文）、Session 状态（`queued` / `running` / Job 终态；混合终态为 `incomplete`）、聚合与 advisory 决策 JSON、`parent_review_id`、时间戳；`jobs` 保存 job ID、review ID、审查者、Job 状态、当前 Attempt ID、结果 JSON、失败原因与时间戳；`attempts` 独立保存每次执行的 worker、起止时间、进程组/启动时间、状态与原因，启动时从旧 `jobs.attempts` JSON 迁移；`resolutions` 保存人工裁决、备注、已验证 finding 引用与时间；`profiles` 保存数据库 Criteria profile；`schema_migrations` 记录 schema 版本。finding 随 Job 结果保存；定向复审的逐条旧发现判断保存在 Job 结果的 `prior_assessments`，跨审查者汇总保存在聚合的 `prior_findings`；`reviewer_identity` 记录审查工具、提供商、模型与路由元数据。提交时冻结输入；Job 完成、取消、超时与恢复按第 4 节的事务约束更新；所有 Job 进入终态后生成聚合与决策。`weft.compare` 与 `weft.stats` 从已存 decision、result 和 Attempt 派生，不新增持久化表。旧版单表数据库在 Gateway/Worker 启动时迁移为 Session/Job 两表；缺少 `parent_review_id` 的旧库在原表上补列。`schema_migrations` 当前记录版本 3；仅在版本低于 3 时把旧 `jobs.attempts` JSON 迁移到 `attempts` 表，JSON 保留为迁移备份，运行时以 `attempts` 表为准。检测到需要迁移的旧库时，先用 `VACUUM INTO` 生成权限为 600 的 `queue.sqlite.bak-*` 备份；备份失败则不执行迁移。

---

## 14. 实施计划

### Phase 0 — 验证两个适配器

- 用同一份小 Git diff 验证 `codex exec` 与 `claude -p` 的非交互调用、结构化输出、独立会话、超时终止和第 10 节的隔离控制。
- 准备一份带已知问题的样例和一份干净样例，用于后续端到端验收。实测模型身份来源，元数据不可得时标记 `declared_unverified`。
- 保留隔离探针与适配器调用脚本，作为 Phase 1 和出口调研的复用交付物。

**Phase 0 结果（2026-11-30）**：必测项 20/20 PASS，`npm run phase0` 退出码 0。两个适配器的确定性隔离探针（Seatbelt 读写、PATH 净化、环境白名单、配置隔离）全部通过，进程清理回归 4 项通过。Claude 适配器经 cc-switch 路由到 `deepseek-flash`（提供商配置 `ANTHROPIC_*` 白名单注入，令牌不落盘；CLI 元数据报告别名 `claude-sonnet-5`）；Codex 适配器结构化输出与身份来源通过（`gpt-6.2-sol`）。信息性模型探针 5 PASS / 5 INCONCLUSIVE，不作门槛。两个适配器均已满足第 10 节验收，可进入 Phase 1。

### Phase 1 — 交付 v0.1

实现静态规则、冻结输入、双适配器、SQLite 任务存储、独立 Worker（含启动、状态与日志路径）和三个 MCP 工具。以以下场景验收。

- [ ] Claude 审 Codex 产物，Codex 审 Claude 产物。两条链路均先将产物提交到 Git，再按 commit SHA 通过 MCP 送审，并通过隔离验收。
- [ ] 提交返回持久化句柄。提交后切换分支、修改工作区或更新规则，执行仍使用已冻结输入。
- [ ] 关闭宿主后任务继续，重新连接后可查询结果。
- [ ] 同一 workspace 同时启动两个 Worker 时只有一个获得锁。审查进程运行中强制终止 Worker 后，新实例仅在确认旧进程组退出或完成清理时恢复任务并记录新 Attempt。另在子进程已启动、身份尚未落库时强制终止 Worker，验证重启后任务标记为失败、记录原因，且未启动新 Attempt。
- [ ] 同键同请求返回原句柄，同键异参冲突。排队及执行中均可取消，取消后进程组无残留；取消、超时或旧 Attempt 的迟到结果无法覆盖状态。
- [ ] 合法的空 findings 可返回 `pass`；coverage 不满足要求的 `pass` 降级为 `inconclusive`，`get` 返回 `verdict_raw` 和原因码 `INSUFFICIENT_COVERAGE`；空输出和非法 JSON 进入失败状态。
- [ ] 可追溯实际输入、规则文本和模型身份来源。

**Phase 1 出口调研（供 Phase 2 评估）**：双向 MCP 链路验收后，复用 Phase 0 的适配器脚本与隔离配置，让 Claude 和 Codex 在独立会话中读取同一份冻结 diff 和同一套规则。这项调研直接调用适配器，生成方身份仅记入调研记录，不进入审查输入（遵循第 5 节白名单）。用 Phase 0 的两份样例，选定一个审查者作为基线，人工记录第二个审查者新增的有效发现和误报。

**出口调研结果（2026-11-30）**。用 v0.1 的生产适配器和隔离配置直接运行 Phase 0 的两份样例。每份样例的两次调用共用同一个冻结 ReviewInput。规则指纹为 `sha256:3c267c95fa28d1146bc47447e1b9c72f88147b2914c64fa0d4af14db973e1fa3`。本轮要求读取路径留在指定数据目录内，并限制为受支持的数据文件名。以 Codex 为基线，四次调用均返回有效结构化结果。

| 样例 | Codex | Claude Code | 人工核对 |
|---|---|---|---|
| 带已知问题，diff `cb6d48032274…` | `fail`，2 条，18 秒 | `fail`，3 条，30 秒 | 双方都识别到读取路径边界缺失，严重程度分别为 major 和 critical。Claude Code 额外报告了输入和文件系统错误处理，现有需求不足以确认这是独立缺陷。 |
| 对照样例，diff `e1ff9e932c0c…` | `fail`，2 条，19 秒 | `fail`，2 条，12 秒 | 双方都质疑文件名限制。Claude Code 补充了空文件名这一具体边界，归入同一校验问题。Codex 的符号链接发现取决于数据目录是否允许符号链接。 |

本轮确认的新增独立缺陷为 0。样例没有定义支持的文件名集合和数据目录内的符号链接约束，无法据此给对照样例统计误报。Codex 的 JSON 执行元数据未提供可确认的模型名。Claude Code 记录到 CLI 模型别名 `claude-sonnet-5`，该别名沿用 Phase 0 的提供商路由。

### Phase 2 — 按使用反馈推进

先用有明确预期结果的实际审查案例做人工对照。出现可复现的新增有效发现或需要处理的严重程度分歧后，再决定是否交付并行审查和候选匹配。按样例需要接入证据关联、建议性门禁、人工裁决和手动重试。根据使用反馈扩充基准样例。

**小规模对照结果（2026-11-30）**。新增三个源于 Weft 现有行为契约的合成案例。比较脚本先运行本地断言确认合规基线与目标预期，再让两个适配器分别审查同一份冻结输入。模型只接收需求和 diff，预期结果与测试断言留在本地。配置测试认证后可用 `npm run phase2:compare` 复跑，也可在 `--` 后指定案例名。

| 案例 | 预期 | 观察 |
|---|---|---|
| `idempotency-conflict` | 相同键下内容不同必须冲突 | 两轮中双方都发现回归。Codex 均评为 major，Claude Code 均包含 critical，并重复报告同一根因。 |
| `late-attempt-completion` | 只有运行中的当前 Attempt 可接受结果 | 两轮中双方都发现缺失状态检查。Codex 均评为 major，Claude Code 均包含 critical，并重复报告同一根因。 |
| `coverage-unknown-ids` | 集合查找保持原有覆盖语义 | 双方均无 finding。首轮原始 pass 因文件覆盖字段无有效路径降为 inconclusive。提示词明确仓库相对路径和规则 ID 后，复验双方均得到 pass。 |

两个已知缺陷都被基线发现，第二个审查者新增的独立有效发现为 0。两个不同的合成案例都复现了严重程度分歧，但还没有实际审查表明这种差异会改变处理决定。先保留独立结果作人工比较。出现影响实际处理决定的案例后，再确定并行审查与聚合的交付范围。

**基准扩充（2026-11-30）**。在原有 3 个案例外新增 `negative-number-validation`（目标引入负数/小数校验回归）、`clean-array-transform`（目标合规且不修改输入）、`username-normalization`（目标合规的等价实现）、`safe-division`（目标丢失零分母保护）、`prefix-check`（目标合规的前缀判断）、`safe-json-parse`（目标丢失无效输入保护）和 `unique-order`（目标合规的唯一值顺序实现），共 10 个案例，覆盖缺陷、干净变更与等价实现。脚本仍先运行本地断言验证基线和目标预期，再调用适配器；复跑方式不变。

**实际变更对照（2026-11-30）**。取 Phase 0 基线到 v0.1 工作树的两个实际适配器 diff。每份 diff 在临时仓库冻结，两边收到同一份只含该 diff 和相关契约的输入。以 Codex 为基线，按能否触发修复人工核对。

| 变更 | 对照结果 | 处理 |
|---|---|---|
| Codex 审查者身份，diff `e23924eadb2c5…` | Codex 发现独立 stderr 诊断行可被当作身份，以及空模型名被接受。Claude Code 也发现空模型名，评为 major，Codex 评为 minor。Claude Code 提出的输出通道变化缺少兼容性证据。 | 只接受 JSON 模式的已知执行事件，或纯文本模式的已知启动 banner，并拒绝空模型名。严重程度分歧未改变本轮修复决定。 |
| Worker 启动与看守，diff `829a46d699e04…` | Codex 发现启动事件无法证明看守已就绪，以及底层超时参数缺少校验。Claude Code 在 90 秒时超时，本案例无法比较新增发现和严重程度。 | 等看守确认计时器已启动再开闸。守护期限从 Worker 启动尝试起算，底层拒绝无效的超时参数。 |

实际对照触发了 v0.1 修复。成功配对的身份案例中，第二个审查者没有新增独立缺陷，严重程度差异未影响处理。并行审查与聚合维持按需求推进。

**实现（2026-11-30）**。在 v0.1 Worker 基础上交付 Phase 2：

- `parallel_review`：两个不同审查者共享同一冻结输入；生成方可作为其中一个审查者，Job 以 `same_tool` / `heterogeneous` 标注关系。
- Session/Job 两层存储与旧库自动迁移；Session 状态在 Job 全部终态后汇总，混合终态为 `incomplete`。
- 保守候选匹配：优先 `rule_id + artifact + location overlap`，`rule_id` 缺失时降级为 `category + location overlap`；位置不重叠时使用标题/问题的 token 相似度（阈值 0.4，含轻量词干/别名与中文字符）做 `semantic` 候选匹配。输出 `CONSENSUS` / `UNILATERAL` / `SEVERITY_CONFLICT`，并计算 verdict 冲突、coverage gap 与无效 Job。
- 事实冲突：同一位置/规则下文本相似度低于 0.2 的双方 finding 不合并，进入 `factual_conflicts`，门禁提升为 `require_review`；该分类是启发式候选，需人工复核。
- Session/Job 两层存储与独立 `attempts` 表：启动时从旧 `jobs.attempts` JSON 迁移；恢复使用表中的进程组与启动时间，运行时不再依赖 JSON 历史。
- 建议性门禁：已验证 critical → `block`（建议），未验证 critical 或 verdict 冲突 → `require_review`，未验证 major → `warn`，minor → `pass_with_notes`，必要审查失败/超时/无效或结论 inconclusive → `incomplete`；`enforcement_mode` 固定 `advisory`，Decision 中携带聚合结果。
- 证据关联：`weft.digest` 生成 diff 摘要，`weft.submit` 校验 evidence 的 `artifact_digest` 并随冻结输入保存，`evidence_commands` 可在排队前自动执行命令并合并 evidence；`fail` / `error` 证据分别触发 `EVIDENCE_FAILED` / `EVIDENCE_ERROR`。`weft.run_evidence` 供单独执行/预览；设置 `WEFT_EVIDENCE_SANDBOX=1` 时使用 Seatbelt 限制宿主 home 与网络。
- Criteria Catalog：内置 `code_review` / `security_review` 两个 profile；`weft.list_profiles` / `weft.upsert_profile` / `weft.delete_profile` 及对应 CLI 管理数据库自定义 profile，`weft.get_capabilities` 返回来源与 `schema_version`；`schema_migrations` 记录 DB schema 版本。
- 人工裁决与重试：`weft.submit_resolution` 记录人工决策并将指定 finding 标记为 verified，Decision 增加 `human_resolution` 与 `final_decision`；`weft.retry` 对失败/超时 Job 重新排队并保留 Attempt 历史。
- 基准与默认测试：对照脚本扩充到 10 个案例；默认测试验证每个案例的基线/目标 oracle，并覆盖并行聚合、语义匹配与语料、事实冲突、门禁分支、证据/profile、人工裁决、重试、独立 Attempt 迁移、证据执行/沙箱、运行时 profile 与旧库迁移；live 用例验证两个真实适配器的并行、定向复审、提案比较，以及完整基准对比。

**质量改进完成（2026-11-30）**：语义候选匹配与 `FACTUAL_CONFLICT`、基准案例扩充、独立 Attempt 表、证据执行（显式 `weft.run_evidence`、提交时 opt-in `evidence_commands` 与可选 Seatbelt 沙箱）、运行时 Catalog 与 DB schema 版本均已落地。`verified` 默认仍为 `unverified`，基准集与语义语料可继续扩充以评估收益。

### Phase 3 — 高级协作

**定向复审（2026-11-30）**。新增 `weft.rereview`，在已完成审查的基础上复核新版本：

- 新会话保存 `parent_review_id`，冻结新 diff、上一次审查的 finding 清单与人工裁决摘要；省略 `review_profile` 时继承上一次。
- 每个审查者必须逐条返回旧发现的 `fixed` / `open` / `uncertain` 判断；`fixed` 必须附 `source_reference` 证据，缺项、未知 ID 或重复 ID 使结果无效。
- 跨审查者汇总为 `fixed` / `open` / `uncertain` / `conflicted`，Decision 输出 `prior_resolution` 计数与 `PRIOR_*` 原因码；已验证 critical 未修复建议 `block`，未解决 critical 建议 `require_review`，未解决 major 建议 `warn`。
- 连续定向复审会携带上一轮未修复的旧发现，避免在版本迭代中丢失未解决问题。
- 默认测试覆盖旧发现固定/仍存在、证据校验、缺失判断、门禁升级与 profile 继承；live 套件继续验证两个真实适配器的常规与并行路径。

**提案比较（2026-11-30）**。新增 `weft.compare_proposals`：

- 2–4 个提案共享同一 `base_revision`，每个提案是独立 target commit 的 Git diff；提交时冻结提案内容、摘要与共同 criteria，不使用 finding 结果。
- 每个评估者独立为每个提案的每条 criterion 打 1–5 分，返回优缺点、覆盖声明和完整排名；Server 校验提案集合、排名、评估与 criterion 分数均恰好覆盖一次。
- 聚合按 rank / overall score 均值生成排序；所有评估者排名一致且无并列时输出 `recommend`，排名冲突或并列输出 `require_review`，无效 Job 输出 `incomplete`。Decision 为 advisory，携带 `proposal_comparison` 明细。
- 默认测试覆盖无分歧推荐、排名冲突、结果校验与 proposal 复审拒绝；live 用例验证两个真实适配器的评分排名链路。

**版本对比与质量统计（2026-11-30）**。新增两个只读分析工具：

- `weft.compare` 对两个已完成审查做 finding 级版本对比，输出 `persisting` / `new` / `resolved` / `uncertain` / `not_reported`，以及严重度、验证状态和决策变化。匹配使用 `rule_id`、路径与行重叠的启发式，不做语义等价判断。当 target 是 base 的定向复审时，使用 `prior_findings` 把「未被再次报告」区分为已修复、仍存在或无法确认；缺少定向复审证据时保守标记为 `not_reported`，不宣称已修复。
- `weft.stats` 汇总 review / job 状态、决策分布、invalid review rate、human resolution rate、finding 严重度与类型、unilateral / consensus valid rate、证据状态、原因码和 P50/P95 延迟，支持 `since` 与 `review_profile` 过滤。
- 默认测试覆盖已修复、仍存在、新发现、统计口径、时间与 profile 过滤，以及自比较和未完成审查的拒绝路径。

**CI 检查（2026-11-30）**。新增 `weft check <workspace>`：

- 直接向 workspace 的 SQLite 队列提交一次 code review 并等待终态；要求已有 `weft worker` 运行，检查本身不启动 Worker。
- `--base` / `--target` 必填；支持 `--mode`、`--generator`、`--members`、`--profile`、`--idempotency-key`、`--timeout-ms` 与 `--json`。默认 `cross_review`、`generator=claude`、`members=codex`，默认幂等键由输入派生。
- 退出码：`pass` / `pass_with_notes` / `warn` → 0，`block` → 1，`require_review` → 2，`incomplete`、失败或超时 → 3，参数/认证/提交错误 → 4；超时会取消审查。使用 `--fresh` 可重新发起，显式幂等键仍可用于重放。`enforcement_mode` 仍为 advisory，CI 或人类决定是否实际阻断。

Phase 3 计划内功能已交付；后续质量改进项（语义匹配、`FACTUAL_CONFLICT`、基准扩充、独立 Attempt 表、显式证据执行、运行时 Catalog 与 schema 版本）也已完成。

---

## 15. 质量指标

v0.1 用 Phase 0 的两份样例做冒烟验证。双审调研以新增有效发现和误报的样例记录为准。扩大样本后，可采用以下指标评估。

| 指标 | 目的 |
|---|---|
| Finding Precision | 发现中确认成立的比例 |
| Critical Recall | 已知严重缺陷检出能力 |
| False Positive Rate | 误报率（需明确负样本定义） |
| **Unilateral Valid Rate** | 单方发现中经验证成立的比例 |
| Consensus Valid Rate | 共识发现被验证为真的比例 |
| Invalid Review Rate | 空审查/无效审查比例 |
| Human Resolution Rate | 需人工裁决的比例 |
| Review Latency P95 | 审查耗时 |
| Cost per Valid Finding | 每个有效发现的模型成本 |
| Acceptance Rate | 建议采纳率（辅助，不作为质量主指标） |

`weft.stats` 已能计算 Unilateral / Consensus Valid Rate、Invalid Review Rate、Human Resolution Rate、Review Latency P50/P95、决策与 finding 分布（含 factual conflict 计数）等可从现存记录派生的指标。Finding Precision、Critical Recall、False Positive Rate 与 Cost per Valid Finding 需要标注基准集或成本数据，暂不自动计算。

**Phase 2 扩充小规模基准集**：含已知缺陷、无缺陷样本、争议设计案例，比较单模型 vs 双模型的实际收益。否则系统可能只是把模型调用成本翻倍而未改善效果。

---

## 16. 风险与开放问题

| # | 风险/问题 | 当前处理 | 状态 |
|---|---|---|---|
| 1 | 共识幻觉（共享偏差） | Verification 独立维度 + 证据锚点 + 基准集 | 已实现；基准集已扩充 |
| 2 | 审查方空转 | Coverage 机械校验 + ABSTAIN + Invalid Review Rate | 已实现 |
| 3 | 白名单不能防自由文本注入 | 文档诚实声明 + 子进程权限限制 | 已知限制 |
| 4 | Worker 运维复杂度（日志、启动、恢复） | 显式启动独立 Worker + 进程锁 + 重启恢复 | 已完成 |
| 5 | `reviewer_identity` 不可得 | 显式 `declared_unverified` | Phase 0 实测 |
| 6 | `rule_id` 模型编造 | 允许 null + 降级匹配 + 置信标注 | 已实现 |
| 7 | 人类角色弱化 | 门禁 advisory + 分歧优先呈现 + 明确「AI 互审是注意力路由，不是安全保证」 | 已实现 |
| 8 | 「Engine」引发 scope 膨胀 | 定位句后紧跟边界声明 | 已设计 |
| 9 | Codex 适配器隔离缺口（读取、PATH 递归、宿主配置） | 外层 Seatbelt + PATH 净化 + 托管 CODEX_HOME；flags-only 配置不可靠 | Phase 0 实测，已缓解 |

---

## 17. 首版实施取舍

1. 用户显式启动独立 Worker，首版支持单 workspace。
2. `submit` 首版只开放单审查者的跨模型审查；Phase 2 增加并行审查与聚合，Phase 3 增加定向复审。
3. 适配器通过隔离实测后接入真实项目。
4. Phase 0 建立两个冒烟样例，双向链路验收后做一次双独立审查比对，Phase 2 按实际问题扩充基准集。

---

## 18. 下一步

Phase 0、Phase 1、Phase 2 与 Phase 3 已完成，后续质量改进项（语义匹配、事实冲突、基准扩充、独立 Attempt 表、显式证据执行、运行时 Catalog）也已落地。下一步继续扩大基准集，评估证据执行在 CI 中的默认策略，并按实际使用反馈迭代。
