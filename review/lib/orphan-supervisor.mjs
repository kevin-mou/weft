import { spawn } from "node:child_process";

const [watchdogScript, deadlineArg] = process.argv.slice(2);

if (!watchdogScript || !deadlineArg) {
  console.error("usage: orphan-supervisor.mjs <watchdog.mjs> <deadlineMs>");
  process.exit(2);
}

// The review child runs in its own process group so the supervisor's death
// does not take it down; the detached watchdog is the only thing left that can.
const child = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
child.unref();

const watchdog = spawn(process.execPath, [watchdogScript, String(child.pid), deadlineArg, String(process.pid)], {
  detached: true,
  stdio: "ignore",
});
watchdog.unref();

console.log(JSON.stringify({ childPid: child.pid, watchdogPid: watchdog.pid }));

// Simulate a supervisor crash shortly after starting the child.
setTimeout(() => {
  process.kill(process.pid, "SIGKILL");
}, 500);
