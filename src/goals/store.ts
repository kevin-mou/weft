import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { transaction } from "../core/database.js";

import { assign, enroll, inbox, memberOf, report, type Assignment, type Collaboration } from "./collaboration.js";

export type Role = "draft" | "review";
export type Actor = { user: string; session: string; name?: string };
export type Verdict = "approved" | "changes_requested";
export type Submission = { role: Role; markdown: string; input_id?: string; verdict?: Verdict };
type Artifact = Submission & { artifact_id: string; version: number };
type Status = "pending" | "running" | "blocked" | "submitted";
type Step = { role: Role; member?: Actor; resume_key?: string; status: Status; reason?: string; artifact?: Artifact };
type Goal = Omit<Collaboration, "steps"> & {
  goal_id: string;
  objective: string;
  creator: Actor;
  steps: [Step, Step];
};

function current(goal: Goal) {
  return goal.steps.find(step => step.status !== "submitted");
}

function summary(goal: Goal, actor: Actor) {
  const step = current(goal);
  const member = goal.steps.find(s => s.member?.session === actor.session);
  const shortcut = goal.steps.some(s => s.member);
  const tasks = goal.tasks ?? [];
  const name = memberOf(goal, actor)?.name;
  return {
    members: (goal.members ?? []).map(m => m.name),
    tasks: tasks.map(t => ({ task_id: t.task_id, sender: t.sender, to: t.to, instruction: t.instruction,
      status: t.status, reason: t.reason, input_id: t.input_id, artifact_id: t.markdown ? `${goal.goal_id}/${t.task_id}/v1` : undefined })),
    goal_id: goal.goal_id, objective: goal.objective, my_role: member?.role ?? null,
    creator: goal.creator.session === actor.session,
    current_role: shortcut ? step?.role ?? null : null,
    status: shortcut && step ? step.status : tasks.some(t => t.status !== "submitted") ? "active" :
      shortcut || tasks.length ? "completed" : "idle",
    assigned: !!step?.member, my_turn: (!!step && step === member) || tasks.some(t => t.to === name && t.status !== "submitted"),
    ...(step?.reason && { reason: step.reason }),
    verdict: goal.steps[1].artifact?.verdict ?? null,
  };
}

function claim(goal: Goal, actor: Actor, resumeBlocked = false, claimLegacy = true) {
  const step = current(goal);
  const assigned = claimLegacy && step?.member?.session === actor.session;
  if (assigned && (step.status === "pending" || (resumeBlocked && step.status === "blocked"))) {
    step.status = "running";
    delete step.reason;
  }
  const member = goal.steps.find(s => s.member?.session === actor.session);
  const mine = assigned && step.status === "running";
  return {
    ...summary(goal, actor),
    ...(member?.resume_key && { resume_key: member.resume_key }),
    task: mine ? {
      role: step.role,
      instruction: step.role === "draft" ? "Write a Markdown draft addressing the objective."
        : "Review the referenced draft. Submit Markdown findings and approved or changes_requested.",
      input: step.role === "review" ? goal.steps[0].artifact : null,
    } : null,
    artifacts: mine && step.role === "review" ? [] : goal.steps.flatMap(s => s.artifact ? [s.artifact] : []),
  };
}

// A transaction covers both the artifact and the handoff.
export class Goals {
  private readonly db: DatabaseSync;

  constructor(state: string) {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(state, "goals.sqlite"));
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS local_names (name TEXT PRIMARY KEY, session TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY, creator_session TEXT NOT NULL, request_key TEXT NOT NULL,
        request TEXT NOT NULL, record TEXT NOT NULL, UNIQUE(creator_session, request_key)
      )`);
  }

  localIdentity(name: string, previousSession?: string): Actor {
    return transaction(this.db, () => {
      const previous = previousSession ? "local:" + previousSession : null;
      // Preserve pre-name creator/step ownership on the first named connection.
      const legacy = this.db.prepare(`SELECT 1 FROM goals WHERE creator_session=?
        OR json_extract(record,'$.steps[0].member.session')=? OR json_extract(record,'$.steps[1].member.session')=?
        LIMIT 1`).get(previous, previous, previous);
      const used = this.db.prepare("SELECT 1 FROM local_names WHERE session=?").get(previous);
      const session = previous && legacy && !used ? previous : "named:" + name;
      this.db.prepare("INSERT INTO local_names(name, session) VALUES (?, ?) ON CONFLICT(name) DO NOTHING").run(name, session);
      const row = this.db.prepare("SELECT session FROM local_names WHERE name=?").get(name)!;
      return { name, session: String(row.session), user: "local" };
    });
  }

  close() { this.db.close(); }

  private load(id: string): Goal {
    const row = this.db.prepare("SELECT record FROM goals WHERE id=?").get(id);
    if (!row) throw new Error("Unknown goal");
    return this.decode(String(row.record));
  }

  private decode(record: string): Goal {
    const goal: Goal = JSON.parse(record);
    if (!goal.members) {
      for (const actor of [goal.creator, ...goal.steps.flatMap(step => step.member ? [step.member] : [])]) {
        const registered = actor.user === "local" && this.db.prepare("SELECT name FROM local_names WHERE session=?").get(actor.session);
        enroll(goal, registered ? { ...actor, name: String(registered.name) } : actor);
      }
    }
    return goal;
  }

  private save(goal: Goal) {
    this.db.prepare("UPDATE goals SET record=? WHERE id=?").run(JSON.stringify(goal), goal.goal_id);
  }

  create(actor: Actor, objective: string, role: Role | "coordinator", key: string) {
    return transaction(this.db, () => {
      const request = JSON.stringify([objective, role]);
      const existing = this.db.prepare("SELECT id, request FROM goals WHERE creator_session=? AND request_key=?")
        .get(actor.session, key);
      if (existing && existing.request !== request) throw new Error("Creation key already used for a different request");
      if (existing) {
        const goal = this.load(String(existing.id));
        enroll(goal, actor);
        const response = claim(goal, actor);
        this.save(goal);
        return response;
      }
      const goal: Goal = { goal_id: randomUUID(), objective, creator: actor, steps: [
        { role: "draft", status: "pending" }, { role: "review", status: "pending" },
      ] };
      const member = goal.steps.find(s => s.role === role);
      if (member) {
        member.member = actor;
        if (actor.user === "local") member.resume_key = randomUUID();
      }
      enroll(goal, actor);
      const response = claim(goal, actor);
      this.db.prepare("INSERT INTO goals (id, creator_session, request_key, request, record) VALUES (?, ?, ?, ?, ?)")
        .run(goal.goal_id, actor.session, key, request, JSON.stringify(goal));
      return response;
    });
  }

  join(actor: Actor, id: string, role?: Role, resumeKey?: string) {
    return transaction(this.db, () => {
      const goal = this.load(id);
      if (!role) {
        enroll(goal, actor);
        return this.receive(goal, actor);
      }
      const step = goal.steps.find(s => s.role === role)!;
      if (step.member && step.member.session !== actor.session) {
        if (actor.user !== "local" || step.member.user !== "local" || !resumeKey || resumeKey !== step.resume_key) {
          throw new Error("Role already occupied by another session");
        }
        step.resume_key = randomUUID();
      }
      if (goal.steps.some(s => s.role !== role && s.member?.session === actor.session)) {
        throw new Error("Draft and review require distinct sessions");
      }
      enroll(goal, actor);
      step.member = actor;
      if (actor.user === "local") step.resume_key ??= randomUUID();
      const response = claim(goal, actor);
      this.save(goal);
      return response;
    });
  }

  private receive(goal: Goal, actor: Actor, taskId?: string, resume = false) {
    const messages = inbox(goal, actor, taskId, resume);
    const legacy = claim(goal, actor, resume && !messages.task, !messages.task && !taskId);
    this.save(goal);
    return { ...legacy, task: messages.task ?? (taskId ? null : legacy.task), results: messages.results };
  }

  next(actor: Actor, id: string, taskId?: string) {
    return transaction(this.db, () => {
      const goal = this.load(id);
      if (!memberOf(goal, actor)) {
        if (goal.creator.session !== actor.session && !goal.steps.some(s => s.member?.session === actor.session)) {
          throw new Error("Join this goal first");
        }
        enroll(goal, actor);
      }
      return this.receive(goal, actor, taskId, true);
    });
  }

  assign(actor: Actor, id: string, args: Assignment) {
    return transaction(this.db, () => {
      const goal = this.load(id);
      if (goal.creator.session === actor.session) enroll(goal, actor);
      const response = assign(goal, actor, args);
      this.save(goal);
      return response;
    });
  }

  report(actor: Actor, id: string, taskId: string, update: { markdown: string } | { reason: string }) {
    return transaction(this.db, () => {
      const goal = this.load(id);
      const response = report(goal, actor, taskId, update);
      this.save(goal);
      return { goal_id: id, ...response };
    });
  }

  submit(actor: Actor, id: string, value: Submission) {
    return transaction(this.db, () => {
      const goal = this.load(id);
      const step = goal.steps.find(s => s.role === value.role)!;
      if (step.member?.session !== actor.session) throw new Error("This step belongs to another session");
      if (value.role === "draft" && (value.input_id || value.verdict)) throw new Error("Draft takes Markdown only");
      if (value.role === "review" && (!value.verdict || !value.input_id || value.input_id !== goal.steps[0].artifact?.artifact_id)) {
        throw new Error("Review requires a verdict and the exact draft artifact_id");
      }
      if (step.artifact) {
        if (step.artifact.markdown !== value.markdown || step.artifact.verdict !== value.verdict) {
          throw new Error("A different artifact was already submitted");
        }
      } else {
        if (step !== current(goal) || step.status !== "running") throw new Error("Claim the step with next first");
        step.artifact = { ...value, artifact_id: `${id}/${step.role}/v1`, version: 1 };
        step.status = "submitted";
        this.save(goal);
      }
      return { ...summary(goal, actor), artifact_id: step.artifact.artifact_id };
    });
  }

  block(actor: Actor, id: string, role: Role, reason: string) {
    return transaction(this.db, () => {
      const goal = this.load(id);
      const step = current(goal);
      if (!step || step.role !== role || step.member?.session !== actor.session || step.status === "pending") {
        throw new Error("Only the assigned session can block its claimed step");
      }
      step.status = "blocked";
      step.reason = reason;
      this.save(goal);
      return summary(goal, actor);
    });
  }

  list(actor: Actor) {
    // The local OS account owns the store. Remote users see only their own collaborations.
    const rows = this.db.prepare(`SELECT record FROM goals WHERE ?='local' OR json_extract(record,'$.creator.user')=?
      OR json_extract(record,'$.steps[0].member.user')=? OR json_extract(record,'$.steps[1].member.user')=?
      OR EXISTS (SELECT 1 FROM json_each(record,'$.members') m WHERE json_extract(m.value,'$.user')=?)
      ORDER BY rowid DESC`).all(actor.user, actor.user, actor.user, actor.user, actor.user);
    return rows.map(row => summary(this.decode(String(row.record)), actor));
  }

  outstanding(actor: Actor) {
    return this.db.prepare(`SELECT goals.id, NULL AS task_id, json_extract(s.value,'$.role') AS role,
      json_extract(s.value,'$.status') AS status FROM goals, json_each(record,'$.steps') s
      WHERE json_extract(s.value,'$.member.session')=?
      AND json_extract(s.value,'$.status') IN ('pending','running')
      AND (s.key=0 OR json_extract(record,'$.steps[0].status')='submitted')
      UNION ALL
      SELECT goals.id, json_extract(t.value,'$.task_id'), 'task', json_extract(t.value,'$.status')
      FROM goals, json_each(record,'$.members') m, json_each(record,'$.tasks') t
      WHERE json_extract(m.value,'$.session')=? AND (
        (json_extract(m.value,'$.name')=json_extract(t.value,'$.to') AND json_extract(t.value,'$.status') IN ('pending','running'))
        OR (json_extract(m.value,'$.name')=json_extract(t.value,'$.sender') AND json_extract(t.value,'$.status')='submitted'
          AND coalesce(json_extract(t.value,'$.received'),0)=0))`).all(actor.session, actor.session);
  }
}

export function chatActor(subject: unknown, chat: unknown): Actor {
  if (typeof chat !== "string" || !chat) {
    throw new Error("ChatGPT connection requires openai/session tool metadata");
  }
  const hash = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  const session = hash(["chat", chat]);
  const user = typeof subject === "string" && subject ? hash(["subject", subject]) : session;
  return { user, session: hash([user, session]) };
}
