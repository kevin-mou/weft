import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { transaction } from "../core/database.js";
import { WeftError } from "./errors.js";
import type { Auth, WireRequest } from "./protocol.js";

const NAME_PATTERN = /^[\p{L}\p{N}_-]{1,64}$/u;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const MAX_TITLE = 200;
const MAX_KEY = 100;
const MAX_INSTRUCTION = 16_000;
const MAX_REASON = 1_000;
const MAX_SESSION = 200;
const MAX_ARTIFACT = 1_000_000;
const MAX_WAIT_MS = 300_000;
const INBOX_PAGE = 100;
const RESULTS_PAGE = 50;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const nowISO = () => new Date().toISOString();
const newId = () => randomUUID();

type Payload = Record<string, unknown>;

type ContextRow = { id: string; credential_hash: string; revoked_at: string | null };
type GoalRow = { id: string; title: string; creator_member_id: string; created_at: string };
type MemberRow = {
  id: string; goal_id: string; name: string; context_id: string; session_id: string | null;
  created_at: string; revoked_at: string | null;
};
type TaskRow = {
  id: string; goal_id: string; sender_member_id: string; title: string | null;
  instruction: string; plan: string | null;
  status: string; round: number; created_at: string; completed_at: string | null;
};
type StepRow = {
  id: string; task_id: string; seq: number; key: string | null; role: string; assignee_member_id: string | null;
  status: string; instruction: string; decision: number; on_reject: string | null;
  independent_of: string | null; round: number; reason: string | null;
  created_at: string; ready_at: string | null; updated_at: string;
};
type AttemptRow = {
  id: string; step_id: string; member_id: string; context_id: string;
  status: string; decision: string | null; receipt: string | null;
  created_at: string; ended_at: string | null; artifact_id: string | null;
};
type ArtifactRow = {
  id: string; goal_id: string; author_member_id: string; source_step_id: string | null;
  kind: string; markdown: string | null; repo: string | null; commit_sha: string | null;
  digest: string; created_at: string;
};
type MailboxRow = {
  seq: number; goal_id: string; member_id: string; kind: string;
  task_id: string | null; step_id: string | null; artifact_id: string | null;
  round: number | null; message: string | null; created_at: string;
};
type IdempotencyRow = { scope: string; request: string; result: string };

type PlanStep = {
  key: string; seq: number; role: string; assignee_member_id: string | null; instruction: string;
  inputs: string[]; decision: boolean; on_reject: string | null; independent_of: string | null;
};
type TaskPlan = { title: string; steps: PlanStep[] };

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS contexts (
    id TEXT PRIMARY KEY,
    credential_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    revoked_at TEXT
  );
  CREATE TABLE IF NOT EXISTS goals (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    creator_member_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(id),
    name TEXT NOT NULL,
    context_id TEXT NOT NULL REFERENCES contexts(id),
    session_id TEXT,
    created_at TEXT NOT NULL,
    revoked_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS members_active_name ON members(goal_id, name) WHERE revoked_at IS NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS members_active_context ON members(goal_id, context_id) WHERE revoked_at IS NULL;
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(id),
    sender_member_id TEXT NOT NULL,
    title TEXT,
    instruction TEXT NOT NULL,
    plan TEXT,
    status TEXT NOT NULL,
    round INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    completed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS tasks_goal_status ON tasks(goal_id, status);
  CREATE TABLE IF NOT EXISTS steps (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    seq INTEGER NOT NULL,
    key TEXT,
    role TEXT NOT NULL DEFAULT 'task',
    assignee_member_id TEXT,
    status TEXT NOT NULL,
    instruction TEXT NOT NULL,
    decision INTEGER NOT NULL DEFAULT 0,
    on_reject TEXT,
    independent_of TEXT,
    round INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    created_at TEXT NOT NULL,
    ready_at TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS steps_assignee_status ON steps(assignee_member_id, status);
  CREATE INDEX IF NOT EXISTS steps_task_round ON steps(task_id, round, seq);
  CREATE TABLE IF NOT EXISTS step_inputs (
    step_id TEXT NOT NULL REFERENCES steps(id),
    artifact_id TEXT NOT NULL,
    PRIMARY KEY (step_id, artifact_id)
  );
  CREATE TABLE IF NOT EXISTS attempts (
    id TEXT PRIMARY KEY,
    step_id TEXT NOT NULL REFERENCES steps(id),
    member_id TEXT NOT NULL,
    context_id TEXT NOT NULL,
    status TEXT NOT NULL,
    decision TEXT,
    receipt TEXT,
    created_at TEXT NOT NULL,
    ended_at TEXT,
    artifact_id TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS attempts_active ON attempts(step_id) WHERE status = 'running';
  CREATE INDEX IF NOT EXISTS attempts_step ON attempts(step_id);
  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(id),
    author_member_id TEXT NOT NULL,
    source_step_id TEXT,
    kind TEXT NOT NULL,
    markdown TEXT,
    repo TEXT,
    commit_sha TEXT,
    digest TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS artifacts_goal ON artifacts(goal_id);
  CREATE TABLE IF NOT EXISTS mailbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    goal_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    task_id TEXT,
    step_id TEXT,
    artifact_id TEXT,
    round INTEGER,
    message TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS mailbox_member_goal ON mailbox(member_id, goal_id, seq);
  CREATE TABLE IF NOT EXISTS idempotency (
    scope TEXT PRIMARY KEY,
    request TEXT NOT NULL,
    result TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS migrations (
    source_id TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    old_id TEXT NOT NULL,
    new_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    imported_at TEXT NOT NULL,
    PRIMARY KEY (source_id, entity_type, old_id)
  );
  CREATE INDEX IF NOT EXISTS migrations_target ON migrations(entity_type, new_id);
`;

/**
 * Opens (and, when the v1 database predates a schema revision, upgrades) the
 * v1 database. Both the service and the offline legacy importer use it so the
 * two writers never disagree about the schema.
 */
export function openWeftDatabase(home: string): DatabaseSync {
  const data = path.join(home, "v1");
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(data, "weft.sqlite"));
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  // Phase ① databases predate the plan/decision columns; add them in place.
  for (const [table, column, ddl] of [
    ["tasks", "title", "title TEXT"],
    ["tasks", "plan", "plan TEXT"],
    ["steps", "key", "key TEXT"],
    ["steps", "independent_of", "independent_of TEXT"],
    ["attempts", "decision", "decision TEXT"],
    ["attempts", "receipt", "receipt TEXT"],
    ["mailbox", "round", "round INTEGER"],
    ["members", "session_id", "session_id TEXT"],
  ] as const) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
    if (!columns.some((entry) => entry.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    }
  }
  makeStepsAssigneeNullable(db);
  return db;
}

// Imported legacy flows can carry a step whose receiver has not been chosen
// yet ("待指定成员"); SQLite cannot drop NOT NULL in place, so rebuild once.
function makeStepsAssigneeNullable(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(steps)").all() as unknown as Array<{ name: string; notnull: number }>;
  const assignee = columns.find((entry) => entry.name === "assignee_member_id");
  if (!assignee || Number(assignee.notnull) === 0) return;
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec(`CREATE TABLE steps_rebuild (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      seq INTEGER NOT NULL,
      key TEXT,
      role TEXT NOT NULL DEFAULT 'task',
      assignee_member_id TEXT,
      status TEXT NOT NULL,
      instruction TEXT NOT NULL,
      decision INTEGER NOT NULL DEFAULT 0,
      on_reject TEXT,
      independent_of TEXT,
      round INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      created_at TEXT NOT NULL,
      ready_at TEXT,
      updated_at TEXT NOT NULL
    )`);
    db.exec(`INSERT INTO steps_rebuild
      (id, task_id, seq, key, role, assignee_member_id, status, instruction, decision,
       on_reject, independent_of, round, reason, created_at, ready_at, updated_at)
      SELECT id, task_id, seq, key, role, assignee_member_id, status, instruction, decision,
       on_reject, independent_of, round, reason, created_at, ready_at, updated_at FROM steps`);
    db.exec("DROP TABLE steps");
    db.exec("ALTER TABLE steps_rebuild RENAME TO steps");
    db.exec("CREATE INDEX IF NOT EXISTS steps_assignee_status ON steps(assignee_member_id, status)");
    db.exec("CREATE INDEX IF NOT EXISTS steps_task_round ON steps(task_id, round, seq)");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

/**
 * All Goal writes and reads go through this class; the socket server is the
 * only caller in production. Every mutating command is a single transaction
 * that also appends its mailbox records, so a state change and the delivery
 * record commit together.
 */
export class Weft {
  private readonly db: DatabaseSync;
  private readonly listeners = new Set<() => void>();
  private mutated = false;

  constructor(home: string) {
    this.db = openWeftDatabase(home);
  }

  close() {
    this.db.close();
  }

  async handle(request: WireRequest): Promise<unknown> {
    const payload = (request.payload ?? {}) as Payload;
    switch (request.command) {
      case "context.create":
        return this.createContext();
      case "goal.create":
        return this.goalCreate(this.auth(request.auth), payload);
      case "goal.list":
        return this.goalList(request.auth ? this.auth(request.auth) : undefined);
      case "goal.join":
        return this.goalJoin(this.auth(request.auth), payload);
      case "goal.use":
        return this.goalUse(this.auth(request.auth), payload);
      case "goal.members":
        return this.goalMembers(this.auth(request.auth), payload);
      case "goal.tasks":
        return this.goalTasks(this.auth(request.auth), payload);
      case "goal.events":
        return this.goalEvents(this.auth(request.auth), payload);
      case "status":
        return this.status(this.auth(request.auth), payload);
      case "task.send":
        return this.taskSend(this.auth(request.auth), payload);
      case "task.create":
        return this.taskCreate(this.auth(request.auth), payload);
      case "task.retry":
        return this.taskRetry(this.auth(request.auth), payload);
      case "inbox":
        return this.inbox(this.auth(request.auth), payload);
      case "task.claim":
        return this.taskClaim(this.auth(request.auth), payload);
      case "task.submit":
        return this.taskSubmit(this.auth(request.auth), payload);
      case "task.show":
        return this.taskShow(this.auth(request.auth), payload);
      case "task.block":
        return this.taskBlock(this.auth(request.auth), payload);
      case "task.resume":
        return this.taskResume(this.auth(request.auth), payload);
      case "task.bind":
        return this.taskBind(this.auth(request.auth), payload);
      case "task.cancel":
        return this.taskCancel(this.auth(request.auth), payload);
      case "artifact.put":
        return this.artifactPut(this.auth(request.auth), payload);
      case "artifact.read":
        return this.artifactRead(this.auth(request.auth), payload);
      default:
        throw new WeftError("INVALID_REQUEST", `未知命令 ${request.command}`);
    }
  }

  // ---------------------------------------------------------------- context

  private createContext() {
    return this.tx(() => {
      const contextId = newId();
      const credential = randomUUID() + randomUUID().replaceAll("-", "");
      this.db.prepare("INSERT INTO contexts (id, credential_hash, created_at, revoked_at) VALUES (?, ?, ?, NULL)")
        .run(contextId, sha256(credential), nowISO());
      return { context_id: contextId, credential };
    });
  }

  private auth(auth?: Auth): { id: string } {
    if (!auth) {
      throw new WeftError("NO_CONTEXT", "缺少上下文：为每个聊天设置独立的 WEFT_CONTEXT（或传 --context）");
    }
    const row = this.db.prepare("SELECT id, credential_hash, revoked_at FROM contexts WHERE id=?")
      .get(auth.context_id) as unknown as ContextRow | undefined;
    if (!row || row.revoked_at || sha256(auth.credential) !== row.credential_hash) {
      throw new WeftError("NO_CONTEXT", "上下文凭据无效或已撤销；请在此聊天重新初始化（goal create/join）");
    }
    return { id: row.id };
  }

  // ------------------------------------------------------------------ goals

  private goalCreate(ctx: { id: string }, payload: Payload) {
    const title = readText(payload.title, "title", MAX_TITLE);
    const name = readName(payload.name);
    const key = readText(payload.key, "key", MAX_KEY);
    const sessionId = readSession(payload.session_id);
    const canonical = JSON.stringify({ title, name });
    const scope = `ctx:${ctx.id}|goal.create|${key}`;
    return this.tx(() => {
      const hit = this.idemGet(scope);
      if (hit) {
        const result = this.idemReplay(hit, canonical, key, "创建请求") as {
          goal_id: string; member_id: string; member_name: string; title: string;
        };
        if (sessionId !== undefined) {
          this.db.prepare("UPDATE members SET session_id=? WHERE id=?").run(sessionId, result.member_id);
        }
        const row = this.db.prepare("SELECT session_id FROM members WHERE id=?").get(result.member_id) as unknown as {
          session_id: string | null;
        } | undefined;
        return { ...result, session_id: row?.session_id ?? null };
      }
      const goalId = newId();
      const memberId = newId();
      const at = nowISO();
      this.db.prepare("INSERT INTO goals (id, title, creator_member_id, created_at) VALUES (?, ?, ?, ?)")
        .run(goalId, title, memberId, at);
      this.db.prepare("INSERT INTO members (id, goal_id, name, context_id, session_id, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)")
        .run(memberId, goalId, name, ctx.id, sessionId ?? null, at);
      const result = { goal_id: goalId, member_id: memberId, member_name: name, title, session_id: sessionId ?? null };
      this.idemPut(scope, canonical, result);
      return result;
    });
  }

  private goalList(ctx?: { id: string }) {
    const rows = this.db.prepare(`SELECT g.id AS goal_id, g.title, m.id AS member_id, m.name AS member_name
      FROM goals g
      LEFT JOIN members m ON m.goal_id = g.id AND m.context_id = ? AND m.revoked_at IS NULL
      ORDER BY g.created_at DESC`).all(ctx?.id ?? "") as unknown as Array<{
        goal_id: string; title: string; member_id: string | null; member_name: string | null;
      }>;
    return {
      goals: rows.map((row) => ({
        goal_id: row.goal_id,
        title: row.title,
        joined: !!row.member_id,
        member_name: row.member_name,
      })),
    };
  }

  /**
   * Read-only observer queries for the local UI. All three require the caller
   * to be an active member of the goal; they never mutate state.
   */
  private goalMembers(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    const viewer = this.memberIn(ctx.id, goalId);
    const goal = this.goal(goalId);
    const rows = this.db.prepare(`SELECT id, name, created_at, session_id FROM members
      WHERE goal_id=? AND revoked_at IS NULL ORDER BY created_at ASC, name ASC`).all(goalId) as unknown as Array<{
        id: string; name: string; created_at: string; session_id: string | null;
      }>;
    return {
      goal: { goal_id: goal.id, title: goal.title, created_at: goal.created_at },
      viewer: { member_id: viewer.id, name: viewer.name },
      members: rows.map((row) => ({
        member_id: row.id,
        name: row.name,
        joined_at: row.created_at,
        session_id: row.session_id,
        creator: row.id === goal.creator_member_id,
      })),
    };
  }

  private goalTasks(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    this.memberIn(ctx.id, goalId);
    const goal = this.goal(goalId);
    const tasks = this.db.prepare("SELECT * FROM tasks WHERE goal_id=? ORDER BY created_at DESC, id DESC")
      .all(goalId) as unknown as TaskRow[];
    const steps = this.db.prepare(`SELECT s.id, s.task_id, s.seq, s.key, s.role, s.status, s.round,
        s.decision, s.reason, s.ready_at, s.updated_at, s.assignee_member_id, m.name AS assignee_name
      FROM steps s LEFT JOIN members m ON m.id = s.assignee_member_id
      WHERE s.task_id IN (SELECT id FROM tasks WHERE goal_id=?)
      ORDER BY s.task_id, s.round ASC, s.seq ASC`).all(goalId) as unknown as Array<{
        id: string; task_id: string; seq: number; key: string | null; role: string; status: string;
        round: number; decision: number; reason: string | null; ready_at: string | null;
        updated_at: string; assignee_member_id: string | null; assignee_name: string | null;
      }>;
    const names = new Map<string, string>();
    for (const row of this.db.prepare("SELECT id, name FROM members WHERE goal_id=?").all(goalId) as unknown as Array<{
      id: string; name: string;
    }>) names.set(row.id, row.name);
    const byTask = new Map<string, typeof steps>();
    for (const step of steps) {
      const list = byTask.get(step.task_id) ?? [];
      list.push(step);
      byTask.set(step.task_id, list);
    }
    return {
      goal: { goal_id: goal.id, title: goal.title, created_at: goal.created_at },
      tasks: tasks.map((task) => ({
        task_id: task.id,
        title: task.title,
        instruction: task.instruction,
        status: task.status,
        round: task.round,
        created_at: task.created_at,
        completed_at: task.completed_at,
        sender: names.get(task.sender_member_id) ?? task.sender_member_id,
        steps: (byTask.get(task.id) ?? []).map((step) => ({
          step_id: step.id,
          seq: step.seq,
          key: step.key,
          role: step.role,
          status: step.status,
          round: step.round,
          decision: step.decision === 1,
          assignee: step.assignee_name ?? null,
          reason: step.reason,
          ready_at: step.ready_at,
          updated_at: step.updated_at,
        })),
      })),
    };
  }

  private goalEvents(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    this.memberIn(ctx.id, goalId);
    const after = payload.after === undefined ? 0 : readInteger(payload.after, "after", 0);
    const limit = Math.min(readInteger(payload.limit, "limit", 200, 1), 500);
    const rows = this.db.prepare(`SELECT mb.seq, mb.kind, mb.task_id, mb.step_id, mb.artifact_id,
        mb.round, mb.message, mb.created_at, m.id AS member_id, m.name AS member_name
      FROM mailbox mb JOIN members m ON m.id = mb.member_id
      WHERE mb.goal_id=? AND mb.seq > ?
      ORDER BY mb.seq ASC LIMIT ?`).all(goalId, after, limit) as unknown as Array<{
        seq: number; kind: string; task_id: string | null; step_id: string | null;
        artifact_id: string | null; round: number | null; message: string | null;
        created_at: string; member_id: string; member_name: string;
      }>;
    return {
      goal: { goal_id: goalId, title: this.goal(goalId).title },
      events: rows.map((row) => ({
        seq: row.seq,
        kind: row.kind,
        task_id: row.task_id,
        step_id: row.step_id,
        artifact_id: row.artifact_id,
        round: row.round,
        message: row.message,
        recipient: { member_id: row.member_id, name: row.member_name },
        created_at: row.created_at,
      })),
      next_cursor: rows.length ? rows[rows.length - 1].seq : after,
    };
  }

  private goalJoin(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    const name = readName(payload.name);
    const recover = payload.recover === true;
    const sessionId = readSession(payload.session_id);
    return this.tx(() => {
      const goal = this.goal(goalId);
      const existing = this.db.prepare("SELECT * FROM members WHERE goal_id=? AND context_id=? AND revoked_at IS NULL")
        .get(goalId, ctx.id) as unknown as MemberRow | undefined;
      if (existing) {
        if (sessionId !== undefined && existing.session_id !== sessionId) {
          this.db.prepare("UPDATE members SET session_id=? WHERE id=?").run(sessionId, existing.id);
        }
        return {
          goal_id: goal.id, member_id: existing.id, member_name: existing.name,
          session_id: sessionId ?? existing.session_id,
        };
      }
      const taken = this.db.prepare("SELECT * FROM members WHERE goal_id=? AND name=? AND revoked_at IS NULL")
        .get(goalId, name) as unknown as MemberRow | undefined;
      if (taken) {
        if (!recover) {
          throw new WeftError("NAME_IN_USE", `名称 ${name} 已被其他绑定占用；本机可用 goal join --recover 显式恢复`);
        }
        // Rebind the same immutable member ID to this context. Only this
        // Goal's binding moves: revoking the whole old context would cut off
        // every other Goal that same chat had joined.
        this.db.prepare("UPDATE members SET context_id=?, session_id=COALESCE(?, session_id) WHERE id=?")
          .run(ctx.id, sessionId ?? null, taken.id);
        return {
          goal_id: goal.id, member_id: taken.id, member_name: taken.name,
          session_id: sessionId ?? taken.session_id,
        };
      }
      const memberId = newId();
      this.db.prepare("INSERT INTO members (id, goal_id, name, context_id, session_id, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)")
        .run(memberId, goalId, name, ctx.id, sessionId ?? null, nowISO());
      return { goal_id: goal.id, member_id: memberId, member_name: name, session_id: sessionId ?? null };
    });
  }

  private goalUse(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    const member = this.memberIn(ctx.id, goalId);
    const goal = this.goal(goalId);
    return { goal_id: goal.id, title: goal.title, member_id: member.id, member_name: member.name };
  }

  // ----------------------------------------------------------------- status

  private status(ctx: { id: string }, payload: Payload) {
    const memberships = this.db.prepare(`SELECT g.id AS goal_id, g.title, m.id AS member_id, m.name AS member_name
      FROM members m JOIN goals g ON g.id = m.goal_id
      WHERE m.context_id = ? AND m.revoked_at IS NULL
      ORDER BY m.created_at ASC`).all(ctx.id) as unknown as Array<{
        goal_id: string; title: string; member_id: string; member_name: string;
      }>;
    const requested = payload.goal_id === undefined ? undefined : readText(payload.goal_id, "goal_id", MAX_KEY);
    if (!requested) return { memberships: memberships.map(viewMembership), goal: null, counts: null };
    const member = this.memberIn(ctx.id, requested);
    const goal = this.goal(requested);
    const counts = {
      ready: this.count(`SELECT COUNT(*) AS n FROM steps s JOIN tasks t ON t.id = s.task_id
        WHERE s.assignee_member_id=? AND s.status='ready' AND t.goal_id=?`, member.id, requested),
      running: this.count(`SELECT COUNT(*) AS n FROM steps s JOIN tasks t ON t.id = s.task_id
        WHERE s.assignee_member_id=? AND s.status='running' AND t.goal_id=?`, member.id, requested),
      blocked: this.count(`SELECT COUNT(*) AS n FROM steps s JOIN tasks t ON t.id = s.task_id
        WHERE s.assignee_member_id=? AND s.status='blocked' AND t.goal_id=?`, member.id, requested),
      results: this.count(`SELECT COUNT(*) AS n FROM steps s JOIN tasks t ON t.id = s.task_id
        WHERE t.sender_member_id=? AND s.status='submitted' AND t.goal_id=?`, member.id, requested),
    };
    return {
      memberships: memberships.map(viewMembership),
      goal: { goal_id: goal.id, title: goal.title, member_id: member.id, member_name: member.name },
      counts,
    };
  }

  // ------------------------------------------------------------------ tasks

  private taskSend(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    const member = this.memberIn(ctx.id, goalId);
    const to = readName(payload.to, "to");
    const instruction = readText(payload.instruction, "instruction", MAX_INSTRUCTION);
    const key = readText(payload.key, "key", MAX_KEY);
    const inputId = payload.input_id === undefined ? null : readText(payload.input_id, "input_id", MAX_KEY);
    const recipient = this.db.prepare("SELECT * FROM members WHERE goal_id=? AND name=? AND revoked_at IS NULL")
      .get(goalId, to) as unknown as MemberRow | undefined;
    if (!recipient) throw new WeftError("INVALID_REQUEST", `接收者 ${to} 尚未加入该 Goal`);
    if (inputId) this.artifactIn(goalId, inputId);
    const canonical = JSON.stringify({ to: recipient.id, instruction, input_id: inputId });
    const scope = `goal:${goalId}|member:${member.id}|task.send|${key}`;
    return this.tx(() => {
      const hit = this.idemGet(scope);
      if (hit) return this.idemReplay(hit, canonical, key, "派工请求");
      const taskId = newId();
      const stepId = newId();
      const at = nowISO();
      this.db.prepare(`INSERT INTO tasks (id, goal_id, sender_member_id, instruction, status, round, created_at, completed_at)
        VALUES (?, ?, ?, ?, 'active', 0, ?, NULL)`).run(taskId, goalId, member.id, instruction, at);
      this.db.prepare(`INSERT INTO steps
        (id, task_id, seq, role, assignee_member_id, status, instruction, decision, on_reject, round, reason, created_at, ready_at, updated_at)
        VALUES (?, ?, 0, 'task', ?, 'ready', ?, 0, NULL, 0, NULL, ?, ?, ?)`)
        .run(stepId, taskId, recipient.id, instruction, at, at, at);
      if (inputId) this.db.prepare("INSERT INTO step_inputs (step_id, artifact_id) VALUES (?, ?)").run(stepId, inputId);
      this.notifyMember(goalId, recipient.id, "ready", {
        task_id: taskId, step_id: stepId, round: 0, message: instruction,
      });
      const result = { task_id: taskId, step_id: stepId, status: "ready" };
      this.idemPut(scope, canonical, result);
      return result;
    });
  }

  private taskCreate(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    const member = this.memberIn(ctx.id, goalId);
    const key = readText(payload.key, "key", MAX_KEY);
    const plan = this.parsePlan(goalId, payload.plan);
    const canonical = JSON.stringify(plan);
    const scope = `goal:${goalId}|member:${member.id}|task.create|${key}`;
    return this.tx(() => {
      const hit = this.idemGet(scope);
      if (hit) return this.idemReplay(hit, canonical, key, "任务计划");
      const taskId = newId();
      const at = nowISO();
      this.db.prepare(`INSERT INTO tasks
        (id, goal_id, sender_member_id, title, instruction, plan, status, round, created_at, completed_at)
        VALUES (?, ?, ?, ?, ?, ?, 'active', 0, ?, NULL)`)
        .run(taskId, goalId, member.id, plan.title, plan.title, canonical, at);
      const steps = plan.steps.map((planStep, index) =>
        this.insertPlanStep(taskId, planStep, 0, index === 0 ? "ready" : "pending", at));
      const firstAssignee = steps[0].assignee_member_id;
      if (firstAssignee) {
        this.notifyMember(goalId, firstAssignee, "ready", {
          task_id: taskId, step_id: steps[0].id, round: 0, message: plan.title,
        });
      }
      const result = {
        task_id: taskId, round: 0, title: plan.title,
        ready_step_id: steps[0].id,
        steps: steps.map((step) => ({ step_id: step.id, key: step.key, seq: step.seq, status: step.status })),
      };
      this.idemPut(scope, canonical, result);
      return result;
    });
  }

  private taskRetry(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    const taskId = readText(payload.task_id, "task_id", MAX_KEY);
    if (payload.round === undefined) throw new WeftError("INVALID_REQUEST", "缺少 round（被退回的轮次）");
    const round = readInteger(payload.round, "round", 0, 0);
    const member = this.memberIn(ctx.id, goalId);
    return this.tx(() => {
      const task = this.taskIn(goalId, taskId);
      if (task.sender_member_id !== member.id) {
        throw new WeftError("NOT_A_MEMBER", "只有任务发起者可以重开被退回的轮次");
      }
      if (task.status === "completed" || task.status === "cancelled") {
        throw new WeftError("INVALID_REQUEST", `任务已${task.status === "completed" ? "完成" : "取消"}，不能重开`);
      }
      const plan = this.planOf(task);
      if (!plan) throw new WeftError("INVALID_REQUEST", "直接派工的任务不能重开；请重新派工");
      if (task.round > round) {
        // A concurrent or repeated retry of the same rejected round converges
        // on the successor round it already created.
        if (task.round === round + 1) {
          const replay = this.reworkReplay(task, plan, round);
          if (replay) return replay;
        }
        throw new WeftError("INVALID_REQUEST", `任务当前轮次为 ${task.round}，不能重开第 ${round} 轮`);
      }
      if (task.round !== round) {
        throw new WeftError("INVALID_REQUEST", `任务当前轮次为 ${task.round}`);
      }
      if (task.status !== "blocked") {
        throw new WeftError("INVALID_REQUEST", "只有被审核退回的任务可以重开；操作性阻塞请用 task resume");
      }
      const rejection = this.rejectionIn(task, round);
      if (!rejection) throw new WeftError("INVALID_REQUEST", "该轮次没有审核退回记录");
      const target = plan.steps.find((planStep) => planStep.key === rejection.target);
      if (!target) throw new WeftError("INTERNAL", "冻结计划缺少返工步骤");
      const inputIds = new Set<string>();
      for (const inputKey of target.inputs) {
        const artifact = this.latestSubmittedArtifact(task.id, inputKey);
        if (!artifact) throw new WeftError("INVALID_REQUEST", `返工输入缺失：${inputKey}`);
        inputIds.add(artifact.id);
      }
      const rejected = this.latestSubmittedArtifact(task.id, target.key);
      if (rejected) inputIds.add(rejected.id);
      if (rejection.opinion_artifact_id) inputIds.add(rejection.opinion_artifact_id);
      const at = nowISO();
      const newRound = round + 1;
      // Unfinished steps of the rejected round never run again.
      this.db.prepare(`UPDATE steps SET status='cancelled', reason=?, updated_at=?
        WHERE task_id=? AND round=? AND status IN ('pending','ready','running','blocked')`)
        .run(`已被第 ${newRound} 轮取代`, at, task.id, round);
      const created = plan.steps
        .filter((planStep) => planStep.seq >= target.seq)
        .map((planStep) => this.insertPlanStep(
          task.id, planStep, newRound,
          planStep.seq === target.seq ? (planStep.assignee_member_id ? "ready" : "unassigned") : "pending",
          at,
        ));
      const targetStep = created[0];
      for (const artifactId of inputIds) {
        this.db.prepare("INSERT INTO step_inputs (step_id, artifact_id) VALUES (?, ?)").run(targetStep.id, artifactId);
      }
      this.db.prepare("UPDATE tasks SET round=?, status='active' WHERE id=?").run(newRound, task.id);
      if (target.assignee_member_id) {
        this.notifyMember(goalId, target.assignee_member_id, "ready", {
          task_id: task.id, step_id: targetStep.id, round: newRound, message: `返工：${target.instruction}`,
        });
      }
      return {
        task_id: task.id, round: newRound, rework_from: target.key,
        step_id: targetStep.id,
      };
    });
  }

  private reworkReplay(task: TaskRow, plan: TaskPlan, round: number) {
    const rejection = this.rejectionIn(task, round);
    if (!rejection) return undefined;
    const target = plan.steps.find((planStep) => planStep.key === rejection.target);
    if (!target) return undefined;
    const successor = this.db.prepare("SELECT * FROM steps WHERE task_id=? AND round=? AND key=?")
      .get(task.id, task.round, target.key) as unknown as StepRow | undefined;
    if (!successor) return undefined;
    return {
      task_id: task.id, round: task.round, rework_from: target.key,
      step_id: successor.id, replay: true,
    };
  }

  private parsePlan(goalId: string, raw: unknown): TaskPlan {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new WeftError("INVALID_REQUEST", "计划必须是 JSON 对象");
    }
    const source = raw as Payload;
    const title = readText(source.title, "title", MAX_TITLE);
    const stepsRaw = source.steps;
    if (!Array.isArray(stepsRaw) || !stepsRaw.length) {
      throw new WeftError("INVALID_REQUEST", "计划至少需要一个步骤");
    }
    if (stepsRaw.length > 50) throw new WeftError("INVALID_REQUEST", "计划步骤不能超过 50 个");
    const steps: PlanStep[] = [];
    const seen = new Map<string, string>();
    for (let seq = 0; seq < stepsRaw.length; seq++) {
      const entry = stepsRaw[seq];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new WeftError("INVALID_REQUEST", `steps[${seq}] 必须是对象`);
      }
      const step = entry as Payload;
      const key = readKey(step.id, `steps[${seq}].id`);
      if (seen.has(key)) throw new WeftError("INVALID_REQUEST", `重复的步骤键 ${key}`);
      const role = step.role === undefined ? "task" : readText(step.role, `steps[${seq}].role`, 64);
      const toName = readName(step.to, `steps[${seq}].to`);
      const recipient = this.db.prepare("SELECT * FROM members WHERE goal_id=? AND name=? AND revoked_at IS NULL")
        .get(goalId, toName) as unknown as MemberRow | undefined;
      if (!recipient) {
        throw new WeftError("INVALID_REQUEST", `步骤 ${key} 的接收者 ${toName} 尚未加入该 Goal`);
      }
      const instruction = readText(step.instruction, `steps[${seq}].instruction`, MAX_INSTRUCTION);
      const inputs: string[] = [];
      if (step.inputs !== undefined) {
        if (!Array.isArray(step.inputs)) {
          throw new WeftError("INVALID_REQUEST", `steps[${seq}].inputs 必须是数组`);
        }
        for (const input of step.inputs) {
          const reference = readKey(input, `steps[${seq}].inputs`);
          if (!seen.has(reference)) {
            throw new WeftError("INVALID_REQUEST", `步骤 ${key} 的输入 ${reference} 必须引用前序步骤`);
          }
          if (inputs.includes(reference)) {
            throw new WeftError("INVALID_REQUEST", `步骤 ${key} 的输入 ${reference} 重复`);
          }
          inputs.push(reference);
        }
      }
      if (step.decision !== undefined && typeof step.decision !== "boolean") {
        throw new WeftError("INVALID_REQUEST", `steps[${seq}].decision 必须是布尔值`);
      }
      const decision = step.decision === true;
      const onReject = step.onReject === undefined ? null : readKey(step.onReject, `steps[${seq}].onReject`);
      if (decision) {
        if (!onReject || !seen.has(onReject)) {
          throw new WeftError("INVALID_REQUEST", `决定步骤 ${key} 必须指定前序的 onReject`);
        }
      } else if (onReject) {
        throw new WeftError("INVALID_REQUEST", `普通步骤 ${key} 不能指定 onReject`);
      }
      const independentOf = step.independentOf === undefined
        ? null
        : readKey(step.independentOf, `steps[${seq}].independentOf`);
      if (independentOf !== null) {
        if (!decision) throw new WeftError("INVALID_REQUEST", "independentOf 只用于决定步骤");
        if (!inputs.includes(independentOf)) {
          throw new WeftError("INVALID_REQUEST", `步骤 ${key} 的 independentOf 必须是 inputs 之一`);
        }
        if (seen.get(independentOf) === recipient.id) {
          throw new WeftError("INVALID_REQUEST", `独立审核失败：步骤 ${key} 的审核者与 ${independentOf} 的作者相同`);
        }
      }
      steps.push({
        key, seq, role, assignee_member_id: recipient.id, instruction, inputs,
        decision, on_reject: onReject, independent_of: independentOf,
      });
      seen.set(key, recipient.id);
    }
    return { title, steps };
  }

  private insertPlanStep(taskId: string, planStep: PlanStep, round: number, status: string, at: string): StepRow {
    const stepId = newId();
    this.db.prepare(`INSERT INTO steps
      (id, task_id, seq, key, role, assignee_member_id, status, instruction, decision, on_reject, independent_of, round, reason, created_at, ready_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`).run(
      stepId, taskId, planStep.seq, planStep.key, planStep.role, planStep.assignee_member_id,
      status, planStep.instruction, planStep.decision ? 1 : 0, planStep.on_reject,
      planStep.independent_of, round, at, status === "ready" ? at : null, at,
    );
    return this.db.prepare("SELECT * FROM steps WHERE id=?").get(stepId) as unknown as StepRow;
  }

  private planOf(task: TaskRow): TaskPlan | undefined {
    return task.plan ? JSON.parse(task.plan) as TaskPlan : undefined;
  }

  private taskIn(goalId: string, taskId: string): TaskRow {
    const task = this.db.prepare("SELECT * FROM tasks WHERE id=? AND goal_id=?")
      .get(taskId, goalId) as unknown as TaskRow | undefined;
    if (!task) throw new WeftError("UNKNOWN_TASK", "该 Goal 中没有此任务");
    return task;
  }

  private rejectionIn(task: TaskRow, round: number) {
    const step = this.db.prepare(`SELECT s.* FROM steps s JOIN attempts a ON a.step_id = s.id
      WHERE s.task_id=? AND s.round=? AND s.decision=1 AND s.status='submitted'
        AND a.status='submitted' AND a.decision='changes_requested'
      ORDER BY s.seq ASC LIMIT 1`).get(task.id, round) as unknown as StepRow | undefined;
    if (!step) return undefined;
    const planStep = this.planOf(task)?.steps.find((entry) => entry.key === step.key);
    if (!planStep?.on_reject) return undefined;
    const attempt = this.db.prepare("SELECT * FROM attempts WHERE step_id=? AND status='submitted'")
      .get(step.id) as unknown as AttemptRow | undefined;
    return { rejecting_step: step, target: planStep.on_reject, opinion_artifact_id: attempt?.artifact_id ?? null };
  }

  private latestSubmittedArtifact(taskId: string, key: string) {
    return this.db.prepare(`SELECT ar.id AS id, ar.author_member_id AS author_member_id
      FROM steps s JOIN attempts a ON a.step_id = s.id AND a.status='submitted'
      JOIN artifacts ar ON ar.id = a.artifact_id
      WHERE s.task_id=? AND s.key=? AND s.status='submitted'
      ORDER BY s.round DESC LIMIT 1`).get(taskId, key) as unknown as { id: string; author_member_id: string } | undefined;
  }

  // ------------------------------------------------------------------ inbox

  private async inbox(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    const member = this.memberIn(ctx.id, goalId);
    if (payload.after === undefined) return this.inboxSnapshot(member);
    const after = readInteger(payload.after, "after", 0);
    const limit = Math.min(readInteger(payload.limit, "limit", INBOX_PAGE, 1), 500);
    let changes = this.inboxChanges(member, after, limit);
    if (!changes.length && payload.wait === true) {
      const timeout = Math.min(readInteger(payload.timeout_ms, "timeout_ms", 30_000, 1), MAX_WAIT_MS);
      changes = await this.waitForChanges(member, after, limit, timeout);
    }
    return {
      changes: changes.map((row) => ({
        seq: row.seq, kind: row.kind, task_id: row.task_id, step_id: row.step_id,
        artifact_id: row.artifact_id, round: row.round, message: row.message, created_at: row.created_at,
      })),
      next_cursor: changes.length ? changes[changes.length - 1].seq : after,
    };
  }

  // Snapshot and cursor are read in one synchronous pass; no write can
  // interleave, so the pair is consistent without an explicit read lock.
  private inboxSnapshot(member: MemberRow) {
    const ready = this.db.prepare(`SELECT s.id AS step_id, s.task_id, s.instruction, COALESCE(s.ready_at, s.created_at) AS ready_at, sm.name AS from_name
      FROM steps s JOIN tasks t ON t.id = s.task_id JOIN members sm ON sm.id = t.sender_member_id
      WHERE s.assignee_member_id=? AND s.status='ready' AND t.goal_id=?
      ORDER BY s.created_at ASC, s.seq ASC`).all(member.id, member.goal_id) as unknown as Array<{
        step_id: string; task_id: string; instruction: string; ready_at: string; from_name: string;
      }>;
    const claimed = this.db.prepare(`SELECT s.id AS step_id, s.task_id, s.instruction, a.id AS attempt_id,
        a.created_at AS claimed_at, sm.name AS from_name
      FROM steps s JOIN attempts a ON a.step_id = s.id AND a.status='running'
      JOIN tasks t ON t.id = s.task_id JOIN members sm ON sm.id = t.sender_member_id
      WHERE s.assignee_member_id=? AND s.status='running' AND t.goal_id=?
      ORDER BY a.created_at ASC`).all(member.id, member.goal_id) as unknown as Array<{
        step_id: string; task_id: string; instruction: string; attempt_id: string; claimed_at: string; from_name: string;
      }>;
    const results = this.db.prepare(`SELECT s.id AS step_id, s.task_id, s.updated_at AS submitted_at, s.instruction,
        a.artifact_id, am.name AS from_name
      FROM steps s JOIN tasks t ON t.id = s.task_id
      JOIN attempts a ON a.step_id = s.id AND a.status='submitted'
      JOIN members am ON am.id = s.assignee_member_id
      WHERE t.sender_member_id=? AND t.goal_id=? AND s.status='submitted'
      ORDER BY s.updated_at DESC LIMIT ${RESULTS_PAGE}`).all(member.id, member.goal_id) as unknown as Array<{
        step_id: string; task_id: string; submitted_at: string; instruction: string; artifact_id: string; from_name: string;
      }>;
    const cursor = this.count("SELECT COALESCE(MAX(seq), 0) AS n FROM mailbox WHERE member_id=? AND goal_id=?",
      member.id, member.goal_id);
    return {
      cursor,
      ready: ready.map((row) => ({ ...row, input_ids: this.inputIds(row.step_id) })),
      claimed: claimed.map((row) => ({ ...row, input_ids: this.inputIds(row.step_id) })),
      results: results.map((row) => ({ ...row })),
    };
  }

  private inboxChanges(member: MemberRow, after: number, limit: number) {
    return this.db.prepare(`SELECT * FROM mailbox
      WHERE member_id=? AND goal_id=? AND seq>? ORDER BY seq ASC LIMIT ?`)
      .all(member.id, member.goal_id, after, limit) as unknown as MailboxRow[];
  }

  private waitForChanges(member: MemberRow, after: number, limit: number, timeoutMs: number) {
    return new Promise<MailboxRow[]>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      let done = false;
      const finish = (rows: MailboxRow[]) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        this.listeners.delete(check);
        resolve(rows);
      };
      const check = () => {
        const rows = this.inboxChanges(member, after, limit);
        if (rows.length) finish(rows);
      };
      this.listeners.add(check);
      const initial = this.inboxChanges(member, after, limit);
      if (initial.length) return finish(initial);
      timer = setTimeout(() => finish([]), timeoutMs);
    });
  }

  // ------------------------------------------------------------------ claim

  private taskClaim(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    const stepId = readText(payload.step_id, "step_id", MAX_KEY);
    const member = this.memberIn(ctx.id, goalId);
    return this.tx(() => {
      const step = this.stepIn(goalId, stepId);
      if (step.assignee_member_id === null) {
        throw new WeftError("NOT_READY", "该步骤尚未指定成员：由 Goal 创建者运行 weft task bind <step_id> --to <成员>");
      }
      if (step.assignee_member_id !== member.id) {
        throw new WeftError("NOT_A_MEMBER", "该步骤不属于当前成员");
      }
      if (step.status === "running") {
        const active = this.db.prepare("SELECT * FROM attempts WHERE step_id=? AND status='running'")
          .get(step.id) as unknown as AttemptRow | undefined;
        if (active) return this.claimView(active, step);
      }
      if (step.status !== "ready") {
        throw new WeftError("NOT_READY", `步骤当前状态为 ${step.status}，不能领取`);
      }
      const attemptId = newId();
      this.db.prepare(`INSERT INTO attempts (id, step_id, member_id, context_id, status, created_at, ended_at, artifact_id)
        VALUES (?, ?, ?, ?, 'running', ?, NULL, NULL)`).run(attemptId, step.id, member.id, ctx.id, nowISO());
      this.db.prepare("UPDATE steps SET status='running', updated_at=? WHERE id=?").run(nowISO(), step.id);
      const attempt = this.db.prepare("SELECT * FROM attempts WHERE id=?").get(attemptId) as unknown as AttemptRow;
      return this.claimView(attempt, { ...step, status: "running" });
    });
  }

  private claimView(attempt: AttemptRow, step: StepRow) {
    const inputIds = this.inputIds(step.id);
    return {
      attempt_id: attempt.id,
      step_id: step.id,
      task_id: step.task_id,
      decision: step.decision === 1,
      instruction: step.instruction,
      input_ids: inputIds,
      inputs: inputIds.map((artifactId) => this.artifactMeta(artifactId)),
    };
  }

  // ----------------------------------------------------------------- submit

  private taskSubmit(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    const attemptId = readText(payload.attempt_id, "attempt_id", MAX_KEY);
    const member = this.memberIn(ctx.id, goalId);
    const decision = readDecision(payload.decision);
    const content = this.contentOf(payload);
    return this.tx(() => {
      const attempt = this.attemptIn(goalId, attemptId);
      if (attempt.member_id !== member.id) throw new WeftError("NOT_A_MEMBER", "该执行尝试属于其他成员");
      const step = this.db.prepare("SELECT * FROM steps WHERE id=?").get(attempt.step_id) as unknown as StepRow;
      if (step.decision === 0 && decision !== null) {
        throw new WeftError("INVALID_REQUEST", "普通步骤不接受决定");
      }
      if (step.decision === 1 && decision === null) {
        throw new WeftError("INVALID_REQUEST", "决定步骤必须提交 --decision approve 或 changes_requested");
      }
      if (attempt.status === "submitted") {
        const artifact = this.artifactBy(attempt.artifact_id);
        if (artifact && artifact.digest === content.digest && attempt.decision === decision) {
          const receipt = attempt.receipt ? JSON.parse(attempt.receipt) as Payload : {};
          return { ...receipt, replay: true };
        }
        throw new WeftError("SUBMISSION_CONFLICT", "该尝试已提交过不同内容或不同决定，不能覆盖");
      }
      if (attempt.status !== "running") {
        throw new WeftError("STALE_ATTEMPT", "该执行尝试已失效，请重新领取步骤");
      }
      const task = this.db.prepare("SELECT * FROM tasks WHERE id=?").get(step.task_id) as unknown as TaskRow;
      if (step.round !== task.round) {
        throw new WeftError("STALE_ATTEMPT", "该步骤属于已结束的轮次，不能推进当前任务");
      }
      if (step.status !== "running") throw new WeftError("STALE_ATTEMPT", "步骤已不处于执行状态");
      const artifactId = this.insertArtifact(goalId, member.id, step.id, content);
      this.db.prepare("UPDATE attempts SET status='submitted', ended_at=?, artifact_id=?, decision=? WHERE id=?")
        .run(nowISO(), artifactId, decision, attempt.id);
      this.db.prepare("UPDATE steps SET status='submitted', updated_at=? WHERE id=?").run(nowISO(), step.id);
      let receipt: Payload;
      if (decision === "changes_requested") {
        this.db.prepare("UPDATE tasks SET status='blocked' WHERE id=?").run(task.id);
        this.notifyMember(goalId, task.sender_member_id, "blocked", {
          task_id: task.id, step_id: step.id, artifact_id: artifactId,
          round: step.round, message: "审核退回",
        });
        receipt = { artifact_id: artifactId, task_id: task.id, step_id: step.id, status: "blocked", decision };
      } else {
        const status = this.advance(task, step);
        this.notifyMember(goalId, task.sender_member_id, "result", {
          task_id: task.id, step_id: step.id, artifact_id: artifactId,
          round: step.round, message: decision === "approve" ? "审核通过" : "步骤结果已提交",
        });
        receipt = { artifact_id: artifactId, task_id: task.id, step_id: step.id, status, decision };
      }
      this.db.prepare("UPDATE attempts SET receipt=? WHERE id=?").run(JSON.stringify(receipt), attempt.id);
      return receipt;
    });
  }

  private advance(task: TaskRow, step: StepRow): string {
    const next = this.db.prepare("SELECT * FROM steps WHERE task_id=? AND round=? AND seq=?")
      .get(task.id, step.round, step.seq + 1) as unknown as StepRow | undefined;
    if (!next) {
      this.db.prepare("UPDATE tasks SET status='completed', completed_at=? WHERE id=?").run(nowISO(), task.id);
      return "completed";
    }
    return this.unlock(task, next);
  }

  private unlock(task: TaskRow, step: StepRow): string {
    const issue = this.fixInputs(task, step);
    if (issue) return this.blockOnUnlock(task, step, issue);
    const at = nowISO();
    // A step whose receiver has not been chosen stays visibly pending: only
    // the Goal creator can bind it (legacy import completion flow).
    const status = step.assignee_member_id === null ? "unassigned" : "ready";
    this.db.prepare("UPDATE steps SET status=?, reason=NULL, ready_at=?, updated_at=? WHERE id=?")
      .run(status, status === "ready" ? at : null, at, step.id);
    if (step.assignee_member_id !== null) {
      this.notifyMember(task.goal_id, step.assignee_member_id, "ready", {
        task_id: task.id, step_id: step.id, round: step.round, message: step.instruction,
      });
    }
    return "active";
  }

  /**
   * Resolves and pins the material set of a plan step from the frozen plan.
   * Shared by unlock and resume so a structural failure (missing input or a
   * failed independence check) can never be bypassed by resuming the step.
   * Inputs already pinned are authoritative: rework rounds pin the rejected
   * version and the review opinion on top of the plan's own inputs, and a
   * block/resume must not shrink that set back to the plan list.
   */
  private fixInputs(task: TaskRow, step: StepRow): string | null {
    const planStep = this.planOf(task)?.steps.find((entry) => entry.key === step.key);
    if (!planStep) return null;
    const pinned = this.inputIds(step.id);
    if (pinned.length === 0) {
      const inputIds = new Set<string>();
      for (const inputKey of planStep.inputs) {
        const artifact = this.latestSubmittedArtifact(task.id, inputKey);
        if (!artifact) return `输入缺失：${inputKey}`;
        inputIds.add(artifact.id);
      }
      if (planStep.independent_of) {
        const independent = this.latestSubmittedArtifact(task.id, planStep.independent_of);
        if (!independent) return `独立审核输入缺失：${planStep.independent_of}`;
        if (independent.author_member_id === step.assignee_member_id) {
          return `独立审核失败：审核者与 ${planStep.independent_of} 的作者相同`;
        }
      }
      for (const artifactId of inputIds) {
        this.db.prepare("INSERT INTO step_inputs (step_id, artifact_id) VALUES (?, ?)").run(step.id, artifactId);
      }
      return null;
    }
    if (planStep.independent_of) {
      const independent = this.db.prepare(`SELECT ar.author_member_id AS author_member_id
        FROM step_inputs si JOIN artifacts ar ON ar.id = si.artifact_id
        JOIN steps s ON s.id = ar.source_step_id
        WHERE si.step_id=? AND s.task_id=? AND s.key=?
        ORDER BY s.round DESC LIMIT 1`).get(step.id, task.id, planStep.independent_of) as unknown as
        { author_member_id: string } | undefined;
      if (!independent) return `独立审核输入缺失：${planStep.independent_of}`;
      if (independent.author_member_id === step.assignee_member_id) {
        return `独立审核失败：审核者与 ${planStep.independent_of} 的作者相同`;
      }
    }
    return null;
  }

  private blockOnUnlock(task: TaskRow, step: StepRow, reason: string): string {
    this.db.prepare("UPDATE steps SET status='blocked', reason=?, updated_at=? WHERE id=?")
      .run(reason, nowISO(), step.id);
    this.db.prepare("UPDATE tasks SET status='blocked' WHERE id=?").run(task.id);
    this.notifyMember(task.goal_id, task.sender_member_id, "blocked", {
      task_id: task.id, step_id: step.id, round: step.round, message: reason,
    });
    return "blocked";
  }

  // ------------------------------------------------------------------- show

  private taskShow(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    const taskId = readText(payload.task_id, "task_id", MAX_KEY);
    this.memberIn(ctx.id, goalId);
    const task = this.taskIn(goalId, taskId);
    const sender = this.memberById(task.sender_member_id);
    const steps = this.db.prepare("SELECT * FROM steps WHERE task_id=? ORDER BY round ASC, seq ASC")
      .all(task.id) as unknown as StepRow[];
    const artifacts = new Map<string, ArtifactRow>();
    const stepViews = steps.map((step) => {
      const assignee = step.assignee_member_id === null ? null : this.memberById(step.assignee_member_id);
      const attempts = (this.db.prepare("SELECT * FROM attempts WHERE step_id=? ORDER BY created_at ASC")
        .all(step.id) as unknown as AttemptRow[]).map((attempt) => {
        if (attempt.artifact_id) {
          const artifact = this.artifactBy(attempt.artifact_id);
          if (artifact) artifacts.set(artifact.id, artifact);
        }
        return {
          attempt_id: attempt.id,
          member: this.memberName(attempt.member_id),
          status: attempt.status,
          decision: attempt.decision,
          created_at: attempt.created_at,
          ended_at: attempt.ended_at,
          artifact_id: attempt.artifact_id,
        };
      });
      const inputIds = this.inputIds(step.id);
      for (const artifactId of inputIds) {
        const artifact = this.artifactBy(artifactId);
        if (artifact) artifacts.set(artifact.id, artifact);
      }
      return {
        step_id: step.id, seq: step.seq, key: step.key, role: step.role, status: step.status,
        round: step.round, decision: step.decision === 1, on_reject: step.on_reject,
        independent_of: step.independent_of,
        assignee: assignee ? { member_id: assignee.id, name: assignee.name } : null,
        instruction: step.instruction, reason: step.reason, input_ids: inputIds,
        created_at: step.created_at, ready_at: step.ready_at, updated_at: step.updated_at,
        attempts,
      };
    });
    return {
      task: {
        task_id: task.id, goal_id: task.goal_id, title: task.title, instruction: task.instruction,
        status: task.status, round: task.round, created_at: task.created_at, completed_at: task.completed_at,
        sender: { member_id: sender.id, name: sender.name },
      },
      steps: stepViews,
      artifacts: [...artifacts.values()].map((artifact) => ({
        artifact_id: artifact.id, kind: artifact.kind, digest: artifact.digest,
        author: this.memberName(artifact.author_member_id), source_step_id: artifact.source_step_id,
        repo: artifact.repo, commit_sha: artifact.commit_sha,
        size: artifact.markdown === null ? null : artifact.markdown.length,
        created_at: artifact.created_at,
      })),
      hint: this.hint(task, stepViews),
    };
  }

  private hint(task: TaskRow, steps: Array<{
    step_id: string;
    status: string; reason: string | null; round: number;
    assignee: { name: string } | null;
    attempts: Array<{ status: string; decision: string | null; artifact_id: string | null }>;
  }>) {
    if (task.status === "completed") return "任务已完成";
    if (task.status === "cancelled") return "任务已取消";
    if (task.status === "blocked") {
      const rejected = steps
        .filter((step) => step.round === task.round)
        .reverse()
        .find((step) => step.status === "submitted" &&
          step.attempts.some((attempt) => attempt.status === "submitted" && attempt.decision === "changes_requested"));
      if (rejected) {
        const opinion = rejected.attempts.find((attempt) => attempt.decision === "changes_requested")?.artifact_id;
        return `第 ${rejected.round} 轮被 ${rejected.assignee?.name ?? "审核者"} 退回（意见 ${opinion ?? "—"}）；由发起者运行 weft task retry ${task.id} --round ${rejected.round}`;
      }
      const blocked = steps.find((step) => step.status === "blocked" && step.round === task.round);
      if (blocked) return `${blocked.assignee?.name ?? "接收者"} 报告阻塞：${blocked.reason ?? "未说明"}`;
      return "任务被阻塞";
    }
    const running = steps.find((step) => step.status === "running" && step.round === task.round);
    if (running?.assignee) return `${running.assignee.name} 正在执行`;
    const ready = steps.find((step) => step.status === "ready" && step.round === task.round);
    if (ready?.assignee) return `等待 ${ready.assignee.name} 领取`;
    const unassigned = steps.find((step) => step.status === "unassigned" && step.round === task.round);
    if (unassigned) {
      return `步骤 ${unassigned.step_id} 待指定成员；由 Goal 创建者运行 weft task bind ${unassigned.step_id} --to <成员>`;
    }
    return "没有可推进的步骤";
  }

  // ---------------------------------------------------------- block/resume

  private taskBlock(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    const attemptId = readText(payload.attempt_id, "attempt_id", MAX_KEY);
    const reason = readText(payload.reason, "reason", MAX_REASON);
    const member = this.memberIn(ctx.id, goalId);
    return this.tx(() => {
      const attempt = this.attemptIn(goalId, attemptId);
      if (attempt.member_id !== member.id) throw new WeftError("NOT_A_MEMBER", "该执行尝试属于其他成员");
      if (attempt.status !== "running") throw new WeftError("STALE_ATTEMPT", "该执行尝试已结束");
      const step = this.db.prepare("SELECT * FROM steps WHERE id=?").get(attempt.step_id) as unknown as StepRow;
      const task = this.db.prepare("SELECT * FROM tasks WHERE id=?").get(step.task_id) as unknown as TaskRow;
      this.db.prepare("UPDATE attempts SET status='blocked', ended_at=? WHERE id=?").run(nowISO(), attempt.id);
      this.db.prepare("UPDATE steps SET status='blocked', reason=?, updated_at=? WHERE id=?").run(reason, nowISO(), step.id);
      this.db.prepare("UPDATE tasks SET status='blocked' WHERE id=?").run(task.id);
      this.notifyMember(goalId, task.sender_member_id, "blocked", {
        task_id: task.id, step_id: step.id, round: step.round, message: reason,
      });
      return { task_id: task.id, step_id: step.id, status: "blocked" };
    });
  }

  private taskResume(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    const stepId = readText(payload.step_id, "step_id", MAX_KEY);
    const member = this.memberIn(ctx.id, goalId);
    return this.tx(() => {
      const step = this.stepIn(goalId, stepId);
      if (step.assignee_member_id === null) throw new WeftError("NOT_READY", "该步骤尚未指定成员，不能恢复");
      if (step.assignee_member_id !== member.id) throw new WeftError("NOT_A_MEMBER", "该步骤不属于当前成员");
      if (step.status !== "blocked") throw new WeftError("NOT_READY", `步骤当前状态为 ${step.status}，不能恢复`);
      const task = this.db.prepare("SELECT * FROM tasks WHERE id=?").get(step.task_id) as unknown as TaskRow;
      const issue = this.fixInputs(task, step);
      if (issue) throw new WeftError("INVALID_REQUEST", `该步骤无法恢复：${issue}；请由发起者取消任务后重新创建`);
      const at = nowISO();
      this.db.prepare("UPDATE steps SET status='ready', reason=NULL, ready_at=?, updated_at=? WHERE id=?")
        .run(at, at, step.id);
      this.db.prepare("UPDATE tasks SET status='active' WHERE id=?").run(step.task_id);
      this.notifyMember(goalId, task.sender_member_id, "resumed", {
        task_id: task.id, step_id: step.id, round: step.round, message: "阻塞已解除",
      });
      return { task_id: task.id, step_id: step.id, status: "ready" };
    });
  }

  // ------------------------------------------------------------------- bind

  /**
   * Legacy import completion: a migrated draft/review step can arrive without
   * a receiver ("待指定成员"). Only the Goal creator may fill that gap, and
   * only for a step that has no receiver; new tasks must name receivers when
   * they are created.
   */
  private taskBind(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    const stepId = readText(payload.step_id, "step_id", MAX_KEY);
    const to = readName(payload.to, "to");
    const member = this.memberIn(ctx.id, goalId);
    return this.tx(() => {
      const goal = this.goal(goalId);
      const step = this.stepIn(goalId, stepId);
      if (step.assignee_member_id !== null) {
        throw new WeftError("INVALID_REQUEST", "该步骤已有接收者；task bind 只用于补全导入时待指定成员的步骤");
      }
      if (goal.creator_member_id !== member.id) {
        throw new WeftError("NOT_A_MEMBER", "只有 Goal 创建者可以补全待指定成员");
      }
      const task = this.db.prepare("SELECT * FROM tasks WHERE id=?").get(step.task_id) as unknown as TaskRow;
      if (task.status === "completed" || task.status === "cancelled") {
        throw new WeftError("INVALID_REQUEST", `任务已${task.status === "completed" ? "完成" : "取消"}，不能补全成员`);
      }
      const target = this.db.prepare("SELECT * FROM members WHERE goal_id=? AND name=? AND revoked_at IS NULL")
        .get(goalId, to) as unknown as MemberRow | undefined;
      if (!target) throw new WeftError("INVALID_REQUEST", `接收者 ${to} 尚未加入该 Goal`);
      const assigned: StepRow = { ...step, assignee_member_id: target.id };
      const predecessor = step.seq === 0 ? undefined : this.db.prepare(
        "SELECT * FROM steps WHERE task_id=? AND round=? AND seq=?",
      ).get(task.id, step.round, step.seq - 1) as unknown as StepRow | undefined;
      const open = step.seq === 0 || predecessor === undefined || predecessor.status === "submitted";
      if (open) {
        const issue = this.fixInputs(task, assigned);
        if (issue) throw new WeftError("INVALID_REQUEST", `该步骤无法开放：${issue}`);
      }
      const at = nowISO();
      this.db.prepare("UPDATE steps SET assignee_member_id=?, status=?, ready_at=?, updated_at=? WHERE id=?")
        .run(target.id, open ? "ready" : "pending", open ? at : null, at, step.id);
      // Keep an imported flow's frozen plan in step with the binding so later
      // rounds and independence checks see the chosen receiver.
      const plan = this.planOf(task);
      const planStep = plan?.steps.find((entry) => entry.key === step.key);
      if (plan && planStep) {
        planStep.assignee_member_id = target.id;
        this.db.prepare("UPDATE tasks SET plan=? WHERE id=?").run(JSON.stringify(plan), task.id);
      }
      if (open) {
        this.notifyMember(goalId, target.id, "ready", {
          task_id: task.id, step_id: step.id, round: step.round, message: step.instruction,
        });
      }
      return {
        task_id: task.id, step_id: step.id, status: open ? "ready" : "pending",
        assignee: { member_id: target.id, name: target.name },
      };
    });
  }

  // ----------------------------------------------------------------- cancel

  private taskCancel(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    const taskId = readText(payload.task_id, "task_id", MAX_KEY);
    const member = this.memberIn(ctx.id, goalId);
    return this.tx(() => {
      const task = this.db.prepare("SELECT * FROM tasks WHERE id=? AND goal_id=?")
        .get(taskId, goalId) as unknown as TaskRow | undefined;
      if (!task) throw new WeftError("UNKNOWN_TASK", "该 Goal 中没有此任务");
      const goal = this.goal(goalId);
      if (task.sender_member_id !== member.id && goal.creator_member_id !== member.id) {
        throw new WeftError("NOT_A_MEMBER", "只有任务发起者或 Goal 创建者可以取消任务");
      }
      if (task.status === "cancelled") {
        return { task_id: task.id, status: "cancelled", replay: true };
      }
      if (task.status === "completed") {
        throw new WeftError("INVALID_REQUEST", "已完成任务不能取消");
      }
      const steps = this.db.prepare("SELECT * FROM steps WHERE task_id=?").all(task.id) as unknown as StepRow[];
      const at = nowISO();
      for (const step of steps) {
        if (step.status === "submitted" || step.status === "cancelled") continue;
        this.db.prepare("UPDATE attempts SET status='stale', ended_at=? WHERE step_id=? AND status='running'")
          .run(at, step.id);
        this.db.prepare("UPDATE steps SET status='cancelled', updated_at=? WHERE id=?").run(at, step.id);
        if (step.assignee_member_id !== null) {
          this.notifyMember(goalId, step.assignee_member_id, "cancelled", {
            task_id: task.id, step_id: step.id, round: step.round, message: "任务已被取消",
          });
        }
      }
      this.db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(task.id);
      return { task_id: task.id, status: "cancelled" };
    });
  }

  // -------------------------------------------------------------- artifacts

  private artifactPut(ctx: { id: string }, payload: Payload) {
    const goalId = readText(payload.goal_id, "goal_id", MAX_KEY);
    const member = this.memberIn(ctx.id, goalId);
    const content = this.contentOf(payload);
    return this.tx(() => {
      const artifactId = this.insertArtifact(goalId, member.id, null, content);
      return { artifact_id: artifactId, kind: content.kind, digest: content.digest };
    });
  }

  private artifactRead(ctx: { id: string }, payload: Payload) {
    const artifactId = readText(payload.artifact_id, "artifact_id", MAX_KEY);
    const artifact = this.artifactBy(artifactId);
    if (!artifact) throw new WeftError("UNKNOWN_ARTIFACT", "没有此产物");
    this.memberIn(ctx.id, artifact.goal_id);
    return {
      artifact_id: artifact.id,
      goal_id: artifact.goal_id,
      kind: artifact.kind,
      markdown: artifact.markdown,
      repo: artifact.repo,
      commit_sha: artifact.commit_sha,
      digest: artifact.digest,
      author: this.memberName(artifact.author_member_id),
      source_step_id: artifact.source_step_id,
      created_at: artifact.created_at,
    };
  }

  // ------------------------------------------------------------------ utils

  private tx<T>(action: () => T): T {
    this.mutated = false;
    const value = transaction(this.db, action);
    if (this.mutated) {
      this.mutated = false;
      for (const listener of [...this.listeners]) listener();
    }
    return value;
  }

  private notifyMember(
    goalId: string, memberId: string, kind: string,
    refs: { task_id?: string; step_id?: string; artifact_id?: string; round?: number; message?: string },
  ) {
    this.db.prepare(`INSERT INTO mailbox (goal_id, member_id, kind, task_id, step_id, artifact_id, round, message, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      goalId, memberId, kind, refs.task_id ?? null, refs.step_id ?? null,
      refs.artifact_id ?? null, refs.round ?? null, refs.message ?? null, nowISO(),
    );
    this.mutated = true;
  }

  private idemGet(scope: string) {
    return this.db.prepare("SELECT * FROM idempotency WHERE scope=?").get(scope) as unknown as IdempotencyRow | undefined;
  }

  private idemReplay(hit: IdempotencyRow, canonical: string, key: string, label: string) {
    if (hit.request !== canonical) {
      throw new WeftError("KEY_CONFLICT", `幂等键 ${key} 已用于不同的${label}`);
    }
    return JSON.parse(hit.result) as unknown;
  }

  private idemPut(scope: string, request: string, result: unknown) {
    this.db.prepare("INSERT INTO idempotency (scope, request, result, created_at) VALUES (?, ?, ?, ?)")
      .run(scope, request, JSON.stringify(result), nowISO());
  }

  private count(sql: string, ...params: string[]) {
    const row = this.db.prepare(sql).get(...params) as unknown as { n: number } | undefined;
    return row?.n ?? 0;
  }

  private goal(goalId: string): GoalRow {
    const row = this.db.prepare("SELECT * FROM goals WHERE id=?").get(goalId) as unknown as GoalRow | undefined;
    if (!row) throw new WeftError("UNKNOWN_GOAL", "没有此 Goal：先用 goal list 查看可加入的 Goal");
    return row;
  }

  private memberIn(contextId: string, goalId: string): MemberRow {
    this.goal(goalId);
    const row = this.db.prepare("SELECT * FROM members WHERE goal_id=? AND context_id=? AND revoked_at IS NULL")
      .get(goalId, contextId) as unknown as MemberRow | undefined;
    if (!row) throw new WeftError("NOT_A_MEMBER", `尚未加入该 Goal：先执行 weft goal join ${goalId} --as <name>`);
    return row;
  }

  private memberById(memberId: string): MemberRow {
    const row = this.db.prepare("SELECT * FROM members WHERE id=?").get(memberId) as unknown as MemberRow | undefined;
    if (!row) throw new WeftError("INTERNAL", `成员记录缺失：${memberId}`);
    return row;
  }

  private memberName(memberId: string): { member_id: string; name: string } {
    const row = this.memberById(memberId);
    return { member_id: row.id, name: row.name };
  }

  private stepIn(goalId: string, stepId: string): StepRow {
    const step = this.db.prepare(`SELECT s.* FROM steps s JOIN tasks t ON t.id = s.task_id
      WHERE s.id=? AND t.goal_id=?`).get(stepId, goalId) as unknown as StepRow | undefined;
    if (!step) throw new WeftError("INVALID_REQUEST", "该 Goal 中没有此步骤");
    return step;
  }

  private attemptIn(goalId: string, attemptId: string): AttemptRow {
    const attempt = this.db.prepare(`SELECT a.* FROM attempts a
      JOIN steps s ON s.id = a.step_id JOIN tasks t ON t.id = s.task_id
      WHERE a.id=? AND t.goal_id=?`).get(attemptId, goalId) as unknown as AttemptRow | undefined;
    if (!attempt) throw new WeftError("INVALID_REQUEST", "该 Goal 中没有此执行尝试");
    return attempt;
  }

  private artifactBy(artifactId: string | null): ArtifactRow | undefined {
    if (!artifactId) return undefined;
    return this.db.prepare("SELECT * FROM artifacts WHERE id=?").get(artifactId) as unknown as ArtifactRow | undefined;
  }

  private artifactIn(goalId: string, artifactId: string): ArtifactRow {
    const artifact = this.artifactBy(artifactId);
    if (!artifact || artifact.goal_id !== goalId) {
      throw new WeftError("UNKNOWN_ARTIFACT", "该 Goal 中没有此产物");
    }
    return artifact;
  }

  private artifactMeta(artifactId: string) {
    const artifact = this.artifactBy(artifactId);
    if (!artifact) throw new WeftError("INTERNAL", `产物记录缺失：${artifactId}`);
    return {
      artifact_id: artifact.id, kind: artifact.kind, digest: artifact.digest,
      author: this.memberName(artifact.author_member_id),
      source_step_id: artifact.source_step_id, created_at: artifact.created_at,
    };
  }

  private inputIds(stepId: string) {
    return (this.db.prepare("SELECT artifact_id FROM step_inputs WHERE step_id=? ORDER BY artifact_id")
      .all(stepId) as unknown as Array<{ artifact_id: string }>).map((row) => row.artifact_id);
  }

  private insertArtifact(
    goalId: string, authorId: string, sourceStepId: string | null,
    content: { kind: "markdown"; markdown: string; digest: string } | { kind: "git_ref"; repo: string; commit_sha: string; digest: string },
  ) {
    const artifactId = newId();
    this.db.prepare(`INSERT INTO artifacts
      (id, goal_id, author_member_id, source_step_id, kind, markdown, repo, commit_sha, digest, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      artifactId, goalId, authorId, sourceStepId, content.kind,
      content.kind === "markdown" ? content.markdown : null,
      content.kind === "git_ref" ? content.repo : null,
      content.kind === "git_ref" ? content.commit_sha : null,
      content.digest, nowISO(),
    );
    return artifactId;
  }

  private contentOf(payload: Payload):
    | { kind: "markdown"; markdown: string; digest: string }
    | { kind: "git_ref"; repo: string; commit_sha: string; digest: string } {
    const markdown = payload.markdown === undefined ? undefined : payload.markdown;
    if (markdown !== undefined && typeof markdown !== "string") {
      throw new WeftError("INVALID_REQUEST", "markdown 必须是字符串");
    }
    const repo = payload.repo === undefined ? undefined : readText(payload.repo, "repo", 200);
    const commit = payload.commit_sha === undefined ? undefined : readText(payload.commit_sha, "commit_sha", 40);
    if (markdown !== undefined && (repo !== undefined || commit !== undefined)) {
      throw new WeftError("INVALID_REQUEST", "产物不能同时包含 Markdown 与 Git 引用");
    }
    if (markdown !== undefined) {
      if (!markdown.trim()) throw new WeftError("INVALID_REQUEST", "Markdown 内容不能为空");
      if (markdown.length > MAX_ARTIFACT) {
        throw new WeftError("INVALID_REQUEST", `Markdown 超过长度上限 ${MAX_ARTIFACT}`);
      }
      return { kind: "markdown", markdown, digest: sha256("markdown\n" + markdown) };
    }
    if (repo !== undefined && commit !== undefined) {
      if (!COMMIT_SHA.test(commit)) throw new WeftError("INVALID_REQUEST", "commit SHA 必须是 40 位小写十六进制");
      return { kind: "git_ref", repo, commit_sha: commit, digest: sha256(`git\n${repo}\n${commit}`) };
    }
    throw new WeftError("INVALID_REQUEST", "产物需要 Markdown 内容，或仓库标识与完整 commit SHA");
  }
}

function readText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new WeftError("INVALID_REQUEST", `${field} 不能为空`);
  }
  const text = value.trim();
  if (text.length > max) throw new WeftError("INVALID_REQUEST", `${field} 超过长度上限 ${max}`);
  return text;
}

function readSession(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new WeftError("INVALID_REQUEST", "session_id 必须是字符串");
  const text = value.trim();
  if (!text) return undefined;
  if (text.length > MAX_SESSION) throw new WeftError("INVALID_REQUEST", `session_id 超过长度上限 ${MAX_SESSION}`);
  return text;
}

function readName(value: unknown, field = "name"): string {
  const name = readText(value, field, 64);
  if (!NAME_PATTERN.test(name)) {
    throw new WeftError("INVALID_REQUEST", `${field} 只能包含字母、数字、下划线或连字符（1–64 字符）`);
  }
  return name;
}

function readKey(value: unknown, field: string): string {
  return readName(value, field);
}

function readDecision(value: unknown): "approve" | "changes_requested" | null {
  if (value === undefined || value === null) return null;
  if (value === "approve" || value === "changes_requested") return value;
  throw new WeftError("INVALID_REQUEST", "decision 必须是 approve 或 changes_requested");
}

function readInteger(value: unknown, field: string, fallback: number, min = 0): number {
  if (value === undefined) return fallback;
  const number = typeof value === "number" ? value : Number.parseInt(String(value), 10);
  if (!Number.isSafeInteger(number) || number < min) {
    throw new WeftError("INVALID_REQUEST", `${field} 必须是 ≥${min} 的整数`);
  }
  return number;
}

function viewMembership(row: { goal_id: string; title: string; member_id: string; member_name: string }) {
  return {
    goal_id: row.goal_id, title: row.title,
    member_id: row.member_id, member_name: row.member_name,
  };
}
