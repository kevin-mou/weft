import { createHash, randomUUID } from "node:crypto";
import type { Actor, Role, Submission } from "./store.js";

type Member = Actor & { name: string };
export type Task = {
  task_id: string; sender: string; to: string; instruction: string; request_key: string;
  input_id?: string; independent: boolean; status: "pending" | "running" | "blocked" | "submitted";
  reason?: string; markdown?: string; received?: boolean;
};
export type Assignment = Pick<Task, "to" | "instruction" | "request_key" | "input_id"> & { independent?: boolean };
export type Collaboration = {
  goal_id: string; creator: Actor; members?: Member[]; tasks?: Task[];
  steps: { role: Role; member?: Actor; artifact?: Submission & { artifact_id: string; version: number } }[];
};

export function actorName(actor: Actor) {
  return actor.name ?? `agent-${createHash("sha256").update(actor.session).digest("hex").slice(0, 12)}`;
}

export function memberOf(goal: Collaboration, actor: Actor) {
  return goal.members?.find(m => m.session === actor.session && m.user === actor.user);
}

export function enroll(goal: Collaboration, actor: Actor) {
  const members = goal.members ??= [];
  const previous = memberOf(goal, actor);
  if (previous) {
    if (actor.name && previous.name !== actor.name) {
      if (members.some(m => m.name === actor.name)) throw new Error("Collaborator name already in use in this goal");
      for (const task of goal.tasks ?? []) {
        if (task.sender === previous.name) task.sender = actor.name;
        if (task.to === previous.name) task.to = actor.name;
      }
      previous.name = actor.name;
    }
    return previous;
  }
  const name = actorName(actor);
  if (members.some(m => m.name === name)) throw new Error("Collaborator name already in use in this goal");
  const member = { ...actor, name };
  members.push(member);
  return member;
}

function membership(goal: Collaboration, actor: Actor) {
  const member = memberOf(goal, actor);
  if (!member) throw new Error("Join this goal first");
  return member;
}

function artifact(goal: Collaboration, id: string) {
  const legacy = goal.steps.find(s => s.artifact?.artifact_id === id);
  if (legacy?.artifact) return { ...legacy.artifact, author: legacy.member && (memberOf(goal, legacy.member)?.name ?? actorName(legacy.member)) };
  const source = goal.tasks?.find(t => t.status === "submitted" && outputId(goal, t) === id);
  if (!source) throw new Error("Unknown input artifact in this goal");
  return { artifact_id: id, version: 1, author: source.to, markdown: source.markdown };
}

function outputId(goal: Collaboration, task: Task) {
  return `${goal.goal_id}/${task.task_id}/v1`;
}

export function assign(goal: Collaboration, actor: Actor, args: Assignment) {
  const sender = membership(goal, actor).name;
  if (!goal.members?.some(m => m.name === args.to)) throw new Error("Recipient must join the goal first");
  const input = args.input_id ? artifact(goal, args.input_id) : undefined;
  if (args.independent && (!input || input.author === args.to)) {
    throw new Error("Independent work requires input from a different author");
  }
  const tasks = goal.tasks ??= [];
  const existing = tasks.find(t => t.sender === sender && t.request_key === args.request_key);
  if (existing) {
    if (existing.to !== args.to || existing.instruction !== args.instruction ||
      existing.input_id !== args.input_id || existing.independent !== !!args.independent) throw new Error("Task key already used");
    return { goal_id: goal.goal_id, task_id: existing.task_id, status: existing.status };
  }
  const task: Task = { ...args, independent: !!args.independent, task_id: randomUUID(), sender, status: "pending" };
  tasks.push(task);
  return { goal_id: goal.goal_id, task_id: task.task_id, status: task.status };
}

export function inbox(goal: Collaboration, actor: Actor, taskId?: string, resumeBlocked = false) {
  const name = memberOf(goal, actor)?.name;
  const tasks = goal.tasks ?? [];
  const mine = tasks.filter(t => t.to === name && (!taskId || t.task_id === taskId));
  const task = mine.find(t => t.status === "running") ?? mine.find(t => t.status === "pending")
    ?? (resumeBlocked ? mine.find(t => t.status === "blocked") : undefined);
  const results = tasks.filter(t => t.sender === name && t.status === "submitted" && (taskId ? t.task_id === taskId : !t.received)).map(t => {
    t.received = true;
    return { task_id: t.task_id, from: t.to, artifact_id: outputId(goal, t), markdown: t.markdown, input_id: t.input_id };
  });
  if (taskId && !task && !results.length && !mine.some(t => t.status === "submitted")) throw new Error("No such task for this collaborator");
  if (!task) return { task: null, results };
  task.status = "running";
  delete task.reason;
  return { task: { task_id: task.task_id, sender: task.sender, to: task.to, instruction: task.instruction,
    input: task.input_id ? artifact(goal, task.input_id) : null }, results };
}

export function report(goal: Collaboration, actor: Actor, id: string, update: { markdown: string } | { reason: string }) {
  const name = membership(goal, actor).name;
  const task = goal.tasks?.find(t => t.task_id === id && t.to === name);
  if (!task) throw new Error("Task belongs to another collaborator or goal");
  if ("markdown" in update && task.status === "submitted" && task.markdown === update.markdown) {
    return { task_id: id, status: task.status, artifact_id: outputId(goal, task) };
  }
  if ("reason" in update && task.status === "blocked" && task.reason === update.reason) return { task_id: id, status: task.status };
  if (task.status !== "running") throw new Error("Only a claimed, unfinished task can be updated");
  if ("reason" in update) {
    task.status = "blocked";
    task.reason = update.reason;
    return { task_id: id, status: task.status };
  }
  task.markdown = update.markdown;
  task.status = "submitted";
  return { task_id: id, status: task.status, artifact_id: outputId(goal, task) };
}
