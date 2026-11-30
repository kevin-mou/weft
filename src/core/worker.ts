import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { groupAlive, processStartTime } from "../adapters/spawn.js";
import { Queue, workerLock } from "./queue.js";
import { review } from "../review/runner.js";

export async function worker(workspace: string, state: string, timeoutMs: number) {
  const lock = workerLock(state);
  let queue: Queue | undefined;
  let stopping = false;
  let active: AbortController | undefined;
  const stop = () => {
    stopping = true;
    active?.abort();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    queue = new Queue(state, workspace);
    const workerId = randomUUID();
    queue.recover((group, startedAt) => {
      if (!groupAlive(group)) return true;
      if (!startedAt) return false;
      const current = processStartTime(group);
      return current !== undefined && current !== startedAt;
    });
    process.stderr.write("Weft Worker ready\n");
    while (!stopping) {
      const job = queue.claim(workerId);
      if (!job) {
        await delay(250);
        continue;
      }
      const controller = new AbortController();
      active = controller;
      const monitor = setInterval(() => {
        try {
          if (!queue!.running(job.job_id, job.attempt)) controller.abort();
        } catch {
          controller.abort();
        }
      }, 250);
      try {
        const outcome = await review({
          ...job, workspace, state, timeoutMs, signal: controller.signal,
          onStart: (group, startedAt) => queue!.recordProcess(job.job_id, job.attempt, group, startedAt),
        });
        if (queue.running(job.job_id, job.attempt)) {
          if (stopping) queue.finish(job.job_id, job.attempt, "failed", "WORKER_STOPPED");
          else if (outcome.status === "succeeded") queue.finish(job.job_id, job.attempt, "succeeded", null, outcome.result);
          else queue.finish(job.job_id, job.attempt, outcome.status, outcome.reason);
        }
      } catch {
        queue.finish(job.job_id, job.attempt, "failed", "ADAPTER_SETUP_FAILED");
      } finally {
        clearInterval(monitor);
        active = undefined;
      }
      const completed = queue.get(job.id).jobs.find((item) => item.job_id === job.job_id);
      process.stderr.write(`${job.job_id} ${completed?.job_status ?? "unknown"}${completed?.reason ? " " + completed.reason : ""}\n`);
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    queue?.close();
    lock.close();
  }
}
