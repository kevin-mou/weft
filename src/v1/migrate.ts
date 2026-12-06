import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { transaction } from "../core/database.js";
import { openWeftDatabase } from "./app.js";
import { clientHome } from "./client.js";
import { WeftError } from "./errors.js";
import { acquireLock, releaseLock } from "./server.js";

const NAME_PATTERN = /^[\p{L}\p{N}_-]{1,64}$/u;
const MAX_SOURCE_ID = 100;
const DRAFT_INSTRUCTION = "Write a Markdown draft addressing the objective.";
const REVIEW_INSTRUCTION = "Review the referenced draft. Submit Markdown findings and approved or changes_requested.";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const nowISO = () => new Date().toISOString();

export type MigrateOptions = {
  home?: string;
  /** Path of the legacy v0.2 goals.sqlite database. */
  sourcePath: string;
  /** Stable identity of the source; defaults to a hash of its resolved path. */
  sourceId?: string;
  dryRun?: boolean;
};

export type GoalMigrationReport = {
  old_goal_id: string;
  goal_id: string;
  title: string;
  members: number;
  named_tasks: number;
  shortcut: "imported" | "placeholder-skipped";
  unread_results: number;
  imported: number;
  skipped: number;
  warnings: string[];
};

export type MigrationReport = {
  source: { path: string; source_id: string; dry_run: boolean };
  goals: GoalMigrationReport[];
  totals: {
    goals: number;
    members: number;
    tasks: number;
    steps: number;
    artifacts: number;
    attempts: number;
    unread_results: number;
    imported_entities: number;
    skipped_entities: number;
    conflicts: number;
  };
  conflicts: Array<{ entity_type: string; old_id: string; message: string }>;
};

// ------------------------------------------------------------- legacy shapes

type LegacyActor = { user?: string; session: string; name?: string };

type LegacyArtifact = {
  markdown?: string;
  input_id?: string;
  verdict?: string;
  artifact_id?: string;
  version?: number;
};

type LegacyStep = {
  role: "draft" | "review";
  member?: LegacyActor;
  status?: string;
  reason?: string;
  artifact?: LegacyArtifact;
};

type LegacyTask = {
  task_id: string;
  sender: string;
  to: string;
  instruction: string;
  request_key?: string;
  input_id?: string;
  independent?: boolean;
  status?: string;
  reason?: string;
  markdown?: string;
  received?: boolean;
};

type LegacyGoal = {
  goal_id: string;
  objective: string;
  creator: LegacyActor;
  members?: Array<LegacyActor & { name: string }>;
  tasks?: LegacyTask[];
  steps?: LegacyStep[];
};

// ------------------------------------------------------------- planned shape

type PlanMember = {
  oldKey: string;
  id: string;
  contextId: string;
  name: string;
  session: string;
  digest: string;
};

type PlanArtifact = {
  oldId: string;
  id: string;
  author: string;
  markdown: string;
  digest: string;
};

type PlanAttempt = {
  id: string;
  status: "running" | "submitted" | "blocked";
  decision: "approve" | "changes_requested" | null;
  artifactOldId: string | null;
};

type PlanStep = {
  id: string;
  seq: number;
  key: string | null;
  role: string;
  assignee: string | null;
  status: string;
  instruction: string;
  decision: 0 | 1;
  onReject: string | null;
  independentOf: string | null;
  reason: string | null;
  inputOldIds: string[];
  attempt: PlanAttempt | null;
};

type PlanTask = {
  oldId: string;
  id: string;
  kind: "named" | "shortcut";
  sender: string;
  title: string | null;
  instruction: string;
  plan: string | null;
  status: string;
  completed: boolean;
  steps: PlanStep[];
  unread: boolean;
  digest: string;
};

type PlanGoal = {
  oldId: string;
  id: string;
  title: string;
  creator: string;
  members: PlanMember[];
  artifacts: PlanArtifact[];
  tasks: PlanTask[];
  shortcut: "imported" | "placeholder-skipped";
  warnings: string[];
};

type Conflict = { entity_type: string; old_id: string; message: string };
type MappingRow = { new_id: string; digest: string; imported_at: string };
type Registration = (
  entityType: string, oldId: string, newId: string, digest: string, goalOldId: string, insert: () => void,
) => void;

const deriveId = (sourceId: string, type: string, oldId: string): string => {
  const hash = sha256(`${sourceId}\u0000${type}\u0000${oldId}`);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
};

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

const digestOf = (value: unknown): string => sha256(stableJson(value));

// ------------------------------------------------------------- entry point

/**
 * Imports a v0.2 goals database into an offline v1 database. The legacy file
 * is copied through SQLite's online backup API first, so an active legacy
 * writer cannot produce a torn snapshot; the v1 service must be stopped.
 * Re-running the same source is idempotent: entities whose mapping and content
 * still match are skipped, and changed content aborts the import for review.
 */
export async function migrateLegacy(options: MigrateOptions): Promise<MigrationReport> {
  const home = options.home ?? clientHome();
  const sourcePath = path.resolve(options.sourcePath);
  if (!existsSync(sourcePath)) {
    throw new WeftError("INVALID_REQUEST", `旧库不存在：${sourcePath}`);
  }
  if (!statSync(sourcePath).isFile()) {
    throw new WeftError("INVALID_REQUEST", `旧库路径不是文件：${sourcePath}`);
  }
  const sourceId = resolveSourceId(options.sourceId, sourcePath);
  // A real import holds the same single-instance lock as `serve` from before
  // the snapshot until the write transaction commits: a service that tries to
  // start mid-import cannot begin writing behind the importer's back. Dry runs
  // only read, so they keep the cheaper liveness check.
  const lockPath = path.join(home, "v1", "serve.pid");
  let holdsLock = false;
  if (options.dryRun) {
    assertServiceStopped(home);
  } else {
    mkdirSync(path.join(home, "v1"), { recursive: true, mode: 0o700 });
    holdsLock = acquireLock(lockPath);
    if (!holdsLock) {
      throw new WeftError(
        "INVALID_REQUEST",
        "Weft 服务（或另一个迁移进程）正在使用该数据目录：先停止 weft serve（及使用该服务的执行器），再导入旧库",
      );
    }
  }
  try {
    let snapshotPath: string;
    try {
      snapshotPath = await snapshotSource(home, sourcePath);
    } catch (error) {
      throw new WeftError(
        "INVALID_REQUEST",
        `无法备份旧库（可能不是 SQLite 数据库）：${sourcePath}（${(error as Error).message}）`,
      );
    }
    try {
      const snapshot = new DatabaseSync(snapshotPath, { readOnly: true });
      let rows: Array<{ id: string; record: string }>;
      try {
        rows = snapshot.prepare("SELECT id, record FROM goals ORDER BY rowid ASC").all() as unknown as Array<{
          id: string; record: string;
        }>;
      } catch (error) {
        throw new WeftError("INVALID_REQUEST", `不是可识别的 v0.2 goals 数据库：${sourcePath}（${(error as Error).message}）`);
      } finally {
        snapshot.close();
      }

      const conflicts: Conflict[] = [];
      const plans: PlanGoal[] = [];
      for (const row of rows) {
        plans.push(planGoal(sourceId, row, conflicts));
      }

      const v1 = options.dryRun ? openExistingV1(home) : openWeftDatabase(home);
      try {
        const mappings = readMappings(v1);
        const report = buildReport(sourcePath, sourceId, Boolean(options.dryRun), plans);
        const planned = planWrites(plans, v1, conflicts, true, mappings);
        report.conflicts = conflicts;
        report.totals.conflicts = conflicts.length;
        finishCounts(report, planned);
        if (options.dryRun) {
          return report;
        }
        if (conflicts.length) {
          throw new WeftError("KEY_CONFLICT", conflictMessage(conflicts));
        }
        transaction(v1, () => {
          const importedAt = nowISO();
          for (const entry of planned.pending) {
            entry.insert();
            v1.prepare(`INSERT INTO migrations
              (source_id, entity_type, old_id, new_id, digest, imported_at) VALUES (?, ?, ?, ?, ?, ?)`)
              .run(sourceId, entry.entityType, entry.oldId, entry.newId, entry.digest, importedAt);
          }
        });
        report.totals.imported_entities = planned.pending.length;
        return report;
      } finally {
        v1.close();
      }
    } finally {
      cleanupSnapshot(snapshotPath);
    }
  } finally {
    if (holdsLock) releaseLock(lockPath);
  }
}

function resolveSourceId(explicit: string | undefined, sourcePath: string): string {
  const value = explicit?.trim();
  if (value) {
    if (value.length > MAX_SOURCE_ID) {
      throw new WeftError("INVALID_REQUEST", `--source-id 超过长度上限 ${MAX_SOURCE_ID}`);
    }
    return value;
  }
  // The path is the strongest default identity: moving the file requires an
  // explicit --source-id, which is safer than guessing that another database
  // is the same source.
  return `legacy:${sha256(sourcePath).slice(0, 16)}`;
}

function assertServiceStopped(home: string): void {
  const lock = path.join(home, "v1", "serve.pid");
  let pid = 0;
  try {
    pid = Number.parseInt(readFileSync(lock, "utf8").trim(), 10);
  } catch {
    return;
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (error) {
    alive = (error as NodeJS.ErrnoException).code === "EPERM";
  }
  if (alive) {
    throw new WeftError("INVALID_REQUEST", "Weft 服务正在运行：先停止 weft serve（及使用该服务的执行器），再导入旧库");
  }
}

async function snapshotSource(home: string, sourcePath: string): Promise<string> {
  const directory = path.join(home, "v1", "migrations");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const snapshotPath = path.join(directory, `snapshot-${process.pid}-${Date.now().toString(36)}.sqlite`);
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    await backup(source, snapshotPath);
  } finally {
    source.close();
  }
  chmodSync(snapshotPath, 0o600);
  return snapshotPath;
}

function cleanupSnapshot(snapshotPath: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      rmSync(snapshotPath + suffix, { force: true });
    } catch {
      // Best effort: the snapshot is a disposable copy.
    }
  }
}

function openExistingV1(home: string): DatabaseSync {
  const file = path.join(home, "v1", "weft.sqlite");
  if (!existsSync(file)) {
    // Keep the dry-run planner on the same read paths without creating v1
    // state on disk.
    return new DatabaseSync(":memory:");
  }
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec("PRAGMA busy_timeout=5000");
  return db;
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 AS n FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function readMappings(db: DatabaseSync): Map<string, MappingRow> {
  const result = new Map<string, MappingRow>();
  if (!hasTable(db, "migrations")) return result;
  const rows = db.prepare("SELECT entity_type, old_id, new_id, digest, imported_at FROM migrations")
    .all() as unknown as Array<{ entity_type: string; old_id: string; new_id: string; digest: string; imported_at: string }>;
  for (const row of rows) {
    result.set(`${row.entity_type}\u0000${row.old_id}`, row);
  }
  return result;
}

function conflictMessage(conflicts: Conflict[]): string {
  const shown = conflicts.slice(0, 10)
    .map((entry) => `${entry.entity_type} ${entry.old_id}：${entry.message}`)
    .join("\n");
  const more = conflicts.length > 10 ? `\n…另有 ${conflicts.length - 10} 项` : "";
  return `旧库内容与既有导入记录不一致，已中止（未写入）：\n${shown}${more}`;
}

// ------------------------------------------------------------- goal planning

function planGoal(sourceId: string, row: { id: string; record: string }, conflicts: Conflict[]): PlanGoal {
  let record: LegacyGoal;
  try {
    record = JSON.parse(row.record) as LegacyGoal;
  } catch {
    throw new WeftError("INVALID_REQUEST", `旧库记录不是合法 JSON：goal ${row.id}`);
  }
  if (!record || typeof record !== "object") {
    throw new WeftError("INVALID_REQUEST", `旧库记录结构无法识别：goal ${row.id}`);
  }
  const oldId = typeof record.goal_id === "string" && record.goal_id ? record.goal_id : row.id;
  if (oldId !== row.id) {
    conflicts.push({ entity_type: "goal", old_id: row.id, message: `记录内的 goal_id（${oldId}）与行 ID 不一致` });
  }
  const title = typeof record.objective === "string" ? record.objective.trim() : "";
  if (!title) {
    conflicts.push({ entity_type: "goal", old_id: oldId, message: "缺少 objective，无法作为 Goal 标题" });
  }

  const goal: PlanGoal = {
    oldId,
    id: deriveId(sourceId, "goal", oldId),
    title: title || "(未命名目标)",
    creator: "",
    members: [],
    artifacts: [],
    tasks: [],
    shortcut: "placeholder-skipped",
    warnings: [],
  };

  // ---- identities -------------------------------------------------------
  const memberByName = new Map<string, PlanMember>();
  const memberBySession = new Map<string, PlanMember>();
  const addMember = (actor: LegacyActor, where: string, explicitName?: string): PlanMember | undefined => {
    if (!actor || typeof actor.session !== "string" || !actor.session) {
      conflicts.push({ entity_type: "member", old_id: `${oldId}/?`, message: `${where}缺少会话标识` });
      return undefined;
    }
    const name = explicitName
      ?? memberBySession.get(actor.session)?.name
      ?? (typeof actor.name === "string" && actor.name.trim() ? actor.name.trim() : `agent-${sha256(actor.session).slice(0, 12)}`);
    if (!NAME_PATTERN.test(name)) {
      conflicts.push({
        entity_type: "member",
        old_id: `${oldId}/${name}`,
        message: `${where}的名称不符合 v1 成员名规则（1-64 个字母、数字、_ 或 -），无法在 v1 中恢复绑定`,
      });
      return undefined;
    }
    const sameName = memberByName.get(name);
    if (sameName) {
      if (sameName.session !== actor.session) {
        conflicts.push({ entity_type: "member", old_id: `${oldId}/${name}`, message: `${where}存在同名但不同会话的成员，身份存在歧义` });
      }
      return sameName;
    }
    const member: PlanMember = {
      oldKey: `${oldId}#${name}`,
      id: deriveId(sourceId, "member", `${oldId}#${name}`),
      contextId: deriveId(sourceId, "context", `${oldId}#${name}`),
      name,
      session: actor.session,
      digest: digestOf({ name }),
    };
    memberByName.set(name, member);
    memberBySession.set(actor.session, member);
    goal.members.push(member);
    return member;
  };

  for (const member of Array.isArray(record.members) ? record.members : []) {
    if (!member || typeof member.session !== "string" || typeof member.name !== "string") {
      conflicts.push({ entity_type: "member", old_id: `${oldId}/?`, message: "成员记录缺少 session 或 name" });
      continue;
    }
    addMember(member, "成员列表", member.name);
  }

  const creator = record.creator && typeof record.creator.session === "string"
    ? addMember(record.creator, "创建者")
    : undefined;
  if (!creator) {
    conflicts.push({ entity_type: "goal", old_id: oldId, message: "缺少可用的创建者身份" });
  }
  goal.creator = creator?.name ?? "";

  const steps = normalizeShortcutSteps(record, oldId, conflicts);
  const stepMembers: Array<PlanMember | undefined> = [];
  for (const step of steps ?? []) {
    if (!step.member) {
      stepMembers.push(undefined);
      continue;
    }
    stepMembers.push(addMember(step.member, `步骤 ${step.role}`));
  }

  // ---- artifacts --------------------------------------------------------
  const artifacts = new Map<string, PlanArtifact>();
  const addArtifact = (
    oldArtifactId: string,
    author: string,
    markdown: string | undefined,
    where: string,
  ): PlanArtifact | undefined => {
    if (!oldArtifactId) {
      conflicts.push({ entity_type: "artifact", old_id: `${oldId}/${where}`, message: "缺少产物 ID" });
      return undefined;
    }
    if (typeof markdown !== "string" || !markdown.trim()) {
      conflicts.push({ entity_type: "artifact", old_id: oldArtifactId, message: `${where}的产物内容为空，无法导入` });
      return undefined;
    }
    if (artifacts.has(oldArtifactId)) {
      conflicts.push({ entity_type: "artifact", old_id: oldArtifactId, message: "同一 Goal 中出现重复的产物 ID" });
      return undefined;
    }
    const artifact: PlanArtifact = {
      oldId: oldArtifactId,
      id: deriveId(sourceId, "artifact", oldArtifactId),
      author,
      markdown,
      digest: digestOf({ author, content: sha256("markdown\n" + markdown) }),
    };
    artifacts.set(oldArtifactId, artifact);
    goal.artifacts.push(artifact);
    return artifact;
  };

  const draftArtifact = steps?.[0].artifact;
  const reviewArtifact = steps?.[1].artifact;
  if (draftArtifact) {
    const author = stepMembers[0]?.name;
    if (!author) {
      conflicts.push({ entity_type: "artifact", old_id: String(draftArtifact.artifact_id ?? `${oldId}/draft`), message: "草案产物缺少作者（草案步骤没有成员）" });
    } else {
      addArtifact(String(draftArtifact.artifact_id ?? ""), author, draftArtifact.markdown, "draft 步骤");
    }
  }
  if (reviewArtifact) {
    const author = stepMembers[1]?.name;
    if (!author) {
      conflicts.push({ entity_type: "artifact", old_id: String(reviewArtifact.artifact_id ?? `${oldId}/review`), message: "审核产物缺少作者（审核步骤没有成员）" });
    } else {
      if (draftArtifact && reviewArtifact.input_id !== draftArtifact.artifact_id) {
        conflicts.push({
          entity_type: "artifact",
          old_id: String(reviewArtifact.artifact_id ?? `${oldId}/review`),
          message: "审核产物引用的草案 ID 与当前草案不一致（旧流程的不可变输入条件不成立）",
        });
      }
      addArtifact(String(reviewArtifact.artifact_id ?? ""), author, reviewArtifact.markdown, "review 步骤");
    }
  }

  // ---- named tasks ------------------------------------------------------
  for (const task of Array.isArray(record.tasks) ? record.tasks : []) {
    if (!task || typeof task.task_id !== "string" || !task.task_id) {
      conflicts.push({ entity_type: "task", old_id: `${oldId}/?`, message: "具名任务缺少 task_id" });
      continue;
    }
    const planned = planNamedTask(sourceId, oldId, task, memberByName, artifacts, goal.artifacts, conflicts);
    if (planned) goal.tasks.push(planned);
  }

  // ---- shortcut flow ----------------------------------------------------
  if (steps) {
    const placeholder = steps.every((step) => step.status === "pending" && !step.member && !step.artifact);
    if (placeholder) {
      goal.warnings.push("快捷流程为纯占位（无成员、无产物），只迁移 Goal 与具名任务");
    } else {
      const planned = planShortcutTask(sourceId, goal, steps, stepMembers, artifacts, conflicts);
      if (planned) {
        goal.tasks.push(planned);
        goal.shortcut = "imported";
        if (planned.steps.some((step) => step.status === "unassigned")) {
          goal.warnings.push("存在待指定成员的快捷流程步骤；导入后由 Goal 创建者运行 weft task bind 补全");
        }
      }
    }
  } else {
    goal.warnings.push("记录中没有可用的 draft/review 步骤，跳过快捷流程");
  }

  return goal;
}

function normalizeShortcutSteps(record: LegacyGoal, oldId: string, conflicts: Conflict[]): [LegacyStep, LegacyStep] | undefined {
  const steps = record.steps;
  if (!Array.isArray(steps) || steps.length !== 2
    || steps[0]?.role !== "draft" || steps[1]?.role !== "review") {
    conflicts.push({ entity_type: "goal", old_id: oldId, message: "快捷流程不是预期的 draft/review 两步结构" });
    return undefined;
  }
  return [steps[0], steps[1]];
}

function planNamedTask(
  sourceId: string,
  goalOldId: string,
  task: LegacyTask,
  members: Map<string, PlanMember>,
  artifacts: Map<string, PlanArtifact>,
  collected: PlanArtifact[],
  conflicts: Conflict[],
): PlanTask | undefined {
  const sender = members.get(String(task.sender));
  const recipient = members.get(String(task.to));
  if (!sender) {
    conflicts.push({ entity_type: "task", old_id: task.task_id, message: `发送者 ${String(task.sender)} 不在成员列表中` });
    return undefined;
  }
  if (!recipient) {
    conflicts.push({ entity_type: "task", old_id: task.task_id, message: `接收者 ${String(task.to)} 不在成员列表中` });
    return undefined;
  }
  const instruction = typeof task.instruction === "string" ? task.instruction : "";
  if (!instruction.trim()) {
    conflicts.push({ entity_type: "task", old_id: task.task_id, message: "任务指令为空" });
    return undefined;
  }
  const status = legacyStatus(task.status, `task ${task.task_id}`, conflicts);
  if (!status) return undefined;
  const inputOldIds = typeof task.input_id === "string" && task.input_id ? [task.input_id] : [];
  for (const inputId of inputOldIds) {
    const input = artifacts.get(inputId);
    if (!input) {
      conflicts.push({ entity_type: "task", old_id: task.task_id, message: `输入产物 ${inputId} 不在本 Goal 的已提交产物中` });
      return undefined;
    }
    if (task.independent && input.author === recipient.name) {
      conflicts.push({ entity_type: "task", old_id: task.task_id, message: "旧任务声明的独立审核不成立：接收者就是输入作者" });
      return undefined;
    }
  }

  let artifactOldId: string | null = null;
  if (status === "submitted") {
    artifactOldId = `${goalOldId}/${task.task_id}/v1`;
    if (typeof task.markdown !== "string" || !task.markdown.trim()) {
      conflicts.push({ entity_type: "task", old_id: task.task_id, message: "已提交任务缺少 Markdown 内容" });
      return undefined;
    }
    if (artifacts.has(artifactOldId)) {
      conflicts.push({ entity_type: "artifact", old_id: artifactOldId, message: "同一 Goal 中出现重复的产物 ID" });
      return undefined;
    }
    const artifact: PlanArtifact = {
      oldId: artifactOldId,
      id: deriveId(sourceId, "artifact", artifactOldId),
      author: recipient.name,
      markdown: task.markdown,
      digest: digestOf({ author: recipient.name, content: sha256("markdown\n" + task.markdown) }),
    };
    artifacts.set(artifactOldId, artifact);
    collected.push(artifact);
  }

  const attempt: PlanAttempt | null = status === "pending" ? null : {
    id: deriveId(sourceId, "attempt", `${task.task_id}@0`),
    status: status === "running" ? "running" : status === "blocked" ? "blocked" : "submitted",
    decision: null,
    artifactOldId,
  };
  const reason = status === "blocked" ? blockedReason(task.reason) : null;
  const stepStatus = status === "pending" ? "ready" : status;
  return {
    oldId: task.task_id,
    id: deriveId(sourceId, "task", task.task_id),
    kind: "named",
    sender: sender.name,
    title: null,
    instruction,
    plan: null,
    status: status === "submitted" ? "completed" : status === "blocked" ? "blocked" : "active",
    completed: status === "submitted",
    steps: [{
      id: deriveId(sourceId, "step", `${task.task_id}#0`),
      seq: 0,
      key: null,
      role: "task",
      assignee: recipient.name,
      status: stepStatus,
      instruction,
      decision: 0,
      onReject: null,
      independentOf: null,
      reason,
      inputOldIds,
      attempt,
    }],
    unread: status === "submitted" && task.received !== true,
    digest: digestOf({
      kind: "named",
      sender: sender.name,
      to: recipient.name,
      instruction,
      status,
      reason: task.reason ?? null,
      inputs: inputOldIds,
      independent: Boolean(task.independent),
      artifact: artifactOldId ? sha256("markdown\n" + String(task.markdown ?? "")) : null,
    }),
  };
}

function planShortcutTask(
  sourceId: string,
  goal: PlanGoal,
  steps: [LegacyStep, LegacyStep],
  members: Array<PlanMember | undefined>,
  artifacts: Map<string, PlanArtifact>,
  conflicts: Conflict[],
): PlanTask | undefined {
  const goalOldId = goal.oldId;
  const [draft, review] = steps;
  const draftMember = members[0];
  const reviewMember = members[1];
  const draftStatus = legacyStatus(draft.status, `${goalOldId}/draft`, conflicts);
  const reviewStatus = legacyStatus(review.status, `${goalOldId}/review`, conflicts);
  if (!draftStatus || !reviewStatus) return undefined;
  const conflict = (message: string) => {
    conflicts.push({ entity_type: "flow", old_id: `${goalOldId}#shortcut`, message });
  };

  // The legacy store requires a member to claim or submit a step; a memberless
  // step can only be pending, i.e. "待指定成员".
  if ((draftStatus !== "pending" && !draftMember) || (reviewStatus !== "pending" && !reviewMember)) {
    conflict("非 pending 的快捷流程步骤没有成员，身份存在歧义");
    return undefined;
  }
  const draftArtifactOldId = typeof draft.artifact?.artifact_id === "string" ? draft.artifact.artifact_id : null;
  if (draftStatus === "submitted" && !draftArtifactOldId) {
    conflict("草案已提交但缺少产物 ID");
    return undefined;
  }
  const reviewArtifactOldId = typeof review.artifact?.artifact_id === "string" ? review.artifact.artifact_id : null;
  if (reviewStatus === "submitted" && !reviewArtifactOldId) {
    conflict("审核已提交但缺少产物 ID");
    return undefined;
  }
  if (draftMember && reviewMember && draftMember.session === reviewMember.session) {
    conflict("草案与审核由同一会话承担，旧流程的独立审核条件不成立");
    return undefined;
  }
  if (reviewStatus === "submitted" && draftArtifactOldId && review.artifact?.input_id !== draftArtifactOldId) {
    conflict("审核产物引用的草案 ID 与当前草案不一致");
    return undefined;
  }
  let reviewDecision: "approve" | "changes_requested" | null = null;
  if (reviewStatus === "submitted") {
    const parsed = verdict(review.artifact?.verdict, conflicts);
    if (!parsed) return undefined;
    reviewDecision = parsed;
  }
  const draftAuthor = draftArtifactOldId ? artifacts.get(draftArtifactOldId)?.author : undefined;
  if (reviewMember && draftAuthor && reviewMember.name === draftAuthor) {
    conflict("审核者与草案作者相同，独立审核条件不成立");
    return undefined;
  }

  const reviewInputs = draftArtifactOldId && artifacts.has(draftArtifactOldId) ? [draftArtifactOldId] : [];
  const draftStep: PlanStep = {
    id: deriveId(sourceId, "step", `${goalOldId}#shortcut#0`),
    seq: 0,
    key: "draft",
    role: "draft",
    assignee: draftMember?.name ?? null,
    status: draftMember ? (draftStatus === "pending" ? "ready" : draftStatus) : "unassigned",
    instruction: DRAFT_INSTRUCTION,
    decision: 0,
    onReject: null,
    independentOf: null,
    reason: draftStatus === "blocked" ? blockedReason(draft.reason) : null,
    inputOldIds: [],
    attempt: draftStatus === "pending" ? null : {
      id: deriveId(sourceId, "attempt", `${goalOldId}#shortcut#0`),
      status: draftStatus === "running" ? "running" : draftStatus === "blocked" ? "blocked" : "submitted",
      decision: null,
      artifactOldId: draftStatus === "submitted" ? draftArtifactOldId : null,
    },
  };
  const reviewStep: PlanStep = {
    id: deriveId(sourceId, "step", `${goalOldId}#shortcut#1`),
    seq: 1,
    key: "review",
    role: "review",
    assignee: reviewMember?.name ?? null,
    status: reviewMember
      ? (reviewStatus === "pending" ? (draftStatus === "submitted" ? "ready" : "pending") : reviewStatus)
      : "unassigned",
    instruction: REVIEW_INSTRUCTION,
    decision: 1,
    onReject: "draft",
    independentOf: "draft",
    reason: reviewStatus === "blocked" ? blockedReason(review.reason) : null,
    inputOldIds: reviewInputs,
    attempt: reviewStatus === "pending" ? null : {
      id: deriveId(sourceId, "attempt", `${goalOldId}#shortcut#1`),
      status: reviewStatus === "running" ? "running" : reviewStatus === "blocked" ? "blocked" : "submitted",
      decision: reviewStatus === "submitted" ? reviewDecision : null,
      artifactOldId: reviewStatus === "submitted" ? reviewArtifactOldId : null,
    },
  };

  const plan = JSON.stringify({
    title: goal.title,
    steps: [
      {
        key: "draft", seq: 0, role: "draft", assignee_member_id: draftMember?.id ?? null,
        instruction: DRAFT_INSTRUCTION, inputs: [], decision: false, on_reject: null, independent_of: null,
      },
      {
        key: "review", seq: 1, role: "review", assignee_member_id: reviewMember?.id ?? null,
        instruction: REVIEW_INSTRUCTION, inputs: ["draft"], decision: true,
        on_reject: "draft", independent_of: "draft",
      },
    ],
  });
  const completed = draftStatus === "submitted" && reviewStatus === "submitted";
  const blocked = draftStatus === "blocked" || reviewStatus === "blocked";
  return {
    oldId: `${goalOldId}#shortcut`,
    id: deriveId(sourceId, "task", `${goalOldId}#shortcut`),
    kind: "shortcut",
    sender: goal.creator,
    title: goal.title,
    instruction: goal.title,
    plan,
    status: completed ? "completed" : blocked ? "blocked" : "active",
    completed,
    steps: [draftStep, reviewStep],
    unread: false,
    digest: digestOf({
      kind: "shortcut",
      objective: goal.title,
      creator: goal.creator,
      draft: {
        status: draftStatus,
        member: draftMember?.name ?? null,
        reason: draft.reason ?? null,
        artifact: draftArtifactOldId,
      },
      review: {
        status: reviewStatus,
        member: reviewMember?.name ?? null,
        reason: review.reason ?? null,
        artifact: reviewArtifactOldId,
        verdict: review.artifact?.verdict ?? null,
        input: review.artifact?.input_id ?? null,
      },
    }),
  };
}

function legacyStatus(
  value: unknown,
  where: string,
  conflicts: Conflict[],
): "pending" | "running" | "blocked" | "submitted" | undefined {
  if (value === "pending" || value === "running" || value === "blocked" || value === "submitted") return value;
  conflicts.push({ entity_type: "flow", old_id: where, message: `未知的旧状态 ${String(value)}` });
  return undefined;
}

function verdict(value: unknown, conflicts: Conflict[]): "approve" | "changes_requested" | undefined {
  if (value === "approved") return "approve";
  if (value === "changes_requested") return "changes_requested";
  conflicts.push({ entity_type: "flow", old_id: "review", message: `审核产物缺少可识别的 verdict（${String(value)}）` });
  return undefined;
}

function blockedReason(reason: string | undefined): string {
  return typeof reason === "string" && reason.trim() ? reason.trim() : "导入时处于阻塞状态";
}

// ------------------------------------------------------------- write planning

type PendingWrite = {
  entityType: string;
  oldId: string;
  newId: string;
  digest: string;
  goalOldId: string;
  insert: () => void;
};

function planWrites(
  plans: PlanGoal[],
  v1: DatabaseSync,
  conflicts: Conflict[],
  checkExisting: boolean,
  mappings: Map<string, MappingRow> = new Map(),
): {
  pending: PendingWrite[];
  importedByGoal: Map<string, number>;
  skippedByGoal: Map<string, number>;
} {
  const pending: PendingWrite[] = [];
  const importedByGoal = new Map<string, number>();
  const skippedByGoal = new Map<string, number>();
  const register: Registration = (entityType, oldId, newId, digest, goalOldId, insert) => {
    const existing = mappings.get(`${entityType}\u0000${oldId}`);
    if (existing) {
      if (existing.digest !== digest) {
        conflicts.push({
          entity_type: entityType,
          old_id: oldId,
          message: "该旧实体已导入过，但来源内容已变化；请先核对差异再重新导入",
        });
      } else {
        skippedByGoal.set(goalOldId, (skippedByGoal.get(goalOldId) ?? 0) + 1);
      }
      return;
    }
    pending.push({ entityType, oldId, newId, digest, goalOldId, insert });
    importedByGoal.set(goalOldId, (importedByGoal.get(goalOldId) ?? 0) + 1);
  };

  const now = nowISO();
  const membersTable = hasTable(v1, "members");
  for (const goal of plans) {
    const memberIds = new Map(goal.members.map((member) => [member.name, member.id]));
    const contextIds = new Map(goal.members.map((member) => [member.name, member.contextId]));
    const artifacts = new Map(goal.artifacts.map((artifact) => [artifact.oldId, artifact]));
    const artifactStep = new Map<string, string>();
    for (const task of goal.tasks) {
      for (const step of task.steps) {
        if (step.attempt?.artifactOldId) artifactStep.set(step.attempt.artifactOldId, step.id);
      }
    }
    const memberIdFor = (name: string): string => {
      const id = memberIds.get(name);
      if (!id) throw new WeftError("INTERNAL", `导入计划缺少成员 ${name}`);
      return id;
    };

    // Goal row: everything else hangs off it.
    if (!goal.creator) continue;
    const creator = goal.members.find((member) => member.name === goal.creator);
    if (!creator) continue;
    register("goal", goal.oldId, goal.id, digestOf({ title: goal.title, creator: goal.creator }), goal.oldId, () => {
      v1.prepare("INSERT INTO goals (id, title, creator_member_id, created_at) VALUES (?, ?, ?, ?)")
        .run(goal.id, goal.title, creator.id, now);
    });

    for (const member of goal.members) {
      const hasMapping = mappings.has(`member\u0000${member.oldKey}`);
      if (checkExisting && membersTable && !hasMapping) {
        const clash = v1.prepare("SELECT id FROM members WHERE goal_id=? AND name=? AND revoked_at IS NULL")
          .get(goal.id, member.name) as unknown as { id: string } | undefined;
        if (clash) {
          conflicts.push({
            entity_type: "member",
            old_id: member.oldKey,
            message: "v1 中该 Goal 已有同名成员；请先解决名称冲突",
          });
          continue;
        }
      }
      register("member", member.oldKey, member.id, member.digest, goal.oldId, () => {
        v1.prepare("INSERT OR IGNORE INTO contexts (id, credential_hash, created_at, revoked_at) VALUES (?, ?, ?, NULL)")
          .run(member.contextId, sha256(`weft-import\u0000${member.oldKey}`), now);
        v1.prepare("INSERT INTO members (id, goal_id, name, context_id, session_id, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)")
          .run(member.id, goal.id, member.name, member.contextId, member.session, now);
      });
    }

    for (const artifact of goal.artifacts) {
      register("artifact", artifact.oldId, artifact.id, artifact.digest, goal.oldId, () => {
        v1.prepare(`INSERT INTO artifacts
          (id, goal_id, author_member_id, source_step_id, kind, markdown, repo, commit_sha, digest, created_at)
          VALUES (?, ?, ?, ?, 'markdown', ?, NULL, NULL, ?, ?)`)
          .run(artifact.id, goal.id, memberIdFor(artifact.author),
            artifactStep.get(artifact.oldId) ?? null, artifact.markdown,
            sha256("markdown\n" + artifact.markdown), now);
      });
    }

    for (const task of goal.tasks) {
      const entityType = task.kind === "named" ? "task" : "flow";
      register(entityType, task.oldId, task.id, task.digest, goal.oldId, () => {
        const senderId = memberIdFor(task.sender);
        v1.prepare(`INSERT INTO tasks
          (id, goal_id, sender_member_id, title, instruction, plan, status, round, created_at, completed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`)
          .run(task.id, goal.id, senderId, task.title, task.instruction, task.plan,
            task.status, now, task.completed ? now : null);
        for (const step of task.steps) {
          const assigneeId = step.assignee ? memberIdFor(step.assignee) : null;
          v1.prepare(`INSERT INTO steps
            (id, task_id, seq, key, role, assignee_member_id, status, instruction, decision,
             on_reject, independent_of, round, reason, created_at, ready_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`)
            .run(step.id, task.id, step.seq, step.key, step.role, assigneeId, step.status,
              step.instruction, step.decision, step.onReject, step.independentOf, step.reason,
              now, step.status === "ready" ? now : null, now);
          for (const inputOldId of step.inputOldIds) {
            const input = artifacts.get(inputOldId);
            if (input) {
              v1.prepare("INSERT OR IGNORE INTO step_inputs (step_id, artifact_id) VALUES (?, ?)")
                .run(step.id, input.id);
            }
          }
          if (step.attempt) {
            const artifact = step.attempt.artifactOldId ? artifacts.get(step.attempt.artifactOldId) : undefined;
            const receipt = step.attempt.status === "submitted" ? JSON.stringify({
              artifact_id: artifact?.id ?? null,
              task_id: task.id,
              step_id: step.id,
              status: task.status,
              decision: step.attempt.decision,
            }) : null;
            const contextId = step.assignee ? contextIds.get(step.assignee) : undefined;
            if (!assigneeId || !contextId) throw new WeftError("INTERNAL", `导入计划缺少步骤成员 ${String(step.assignee)}`);
            v1.prepare(`INSERT INTO attempts
              (id, step_id, member_id, context_id, status, decision, receipt, created_at, ended_at, artifact_id)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
              .run(step.attempt.id, step.id, assigneeId, contextId, step.attempt.status,
                step.attempt.decision, receipt, now,
                step.attempt.status === "running" ? null : now, artifact?.id ?? null);
          }
        }
        if (task.unread) {
          const step = task.steps[task.steps.length - 1];
          const artifactOldId = step?.attempt?.artifactOldId ?? null;
          v1.prepare(`INSERT INTO mailbox
            (goal_id, member_id, kind, task_id, step_id, artifact_id, round, message, created_at)
            VALUES (?, ?, 'result', ?, ?, ?, 0, ?, ?)`)
            .run(goal.id, senderId, task.id, step?.id ?? null,
              artifactOldId ? artifacts.get(artifactOldId)?.id ?? null : null,
              "步骤结果已提交", now);
        }
      });
    }
  }

  return { pending, importedByGoal, skippedByGoal };
}

// ------------------------------------------------------------- report

function buildReport(sourcePath: string, sourceId: string, dryRun: boolean, plans: PlanGoal[]): MigrationReport {
  return {
    source: { path: sourcePath, source_id: sourceId, dry_run: dryRun },
    goals: plans.map((goal) => ({
      old_goal_id: goal.oldId,
      goal_id: goal.id,
      title: goal.title,
      members: goal.members.length,
      named_tasks: goal.tasks.filter((task) => task.kind === "named").length,
      shortcut: goal.shortcut,
      unread_results: goal.tasks.filter((task) => task.unread).length,
      imported: 0,
      skipped: 0,
      warnings: goal.warnings,
    })),
    totals: {
      goals: plans.length,
      members: plans.reduce((sum, goal) => sum + goal.members.length, 0),
      tasks: plans.reduce((sum, goal) => sum + goal.tasks.length, 0),
      steps: plans.reduce((sum, goal) => sum + goal.tasks.reduce((count, task) => count + task.steps.length, 0), 0),
      artifacts: plans.reduce((sum, goal) => sum + goal.artifacts.length, 0),
      attempts: plans.reduce((sum, goal) => sum + goal.tasks.reduce(
        (count, task) => count + task.steps.filter((step) => step.attempt !== null).length, 0), 0),
      unread_results: plans.reduce((sum, goal) => sum + goal.tasks.filter((task) => task.unread).length, 0),
      imported_entities: 0,
      skipped_entities: 0,
      conflicts: 0,
    },
    conflicts: [],
  };
}

function finishCounts(
  report: MigrationReport,
  planned: { pending: PendingWrite[]; importedByGoal: Map<string, number>; skippedByGoal: Map<string, number> },
): void {
  for (const goal of report.goals) {
    goal.imported = planned.importedByGoal.get(goal.old_goal_id) ?? 0;
    goal.skipped = planned.skippedByGoal.get(goal.old_goal_id) ?? 0;
  }
  report.totals.imported_entities = planned.pending.length;
  report.totals.skipped_entities = [...planned.skippedByGoal.values()].reduce((sum, value) => sum + value, 0);
}
