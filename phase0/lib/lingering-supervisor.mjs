import { spawn } from "node:child_process";

// The direct child exits quickly while its grandchild ignores SIGTERM and
// stays in the same process group. A correct supervisor kills the group after
// the direct child exits; a buggy one cancels the kill timer and the
// watchdog, leaving the grandchild behind.
const grandchild = spawn("/bin/sh", ["-c", "trap '' TERM; while :; do sleep 1; done"], {
  stdio: "ignore",
});

console.log(JSON.stringify({ grandchildPid: grandchild.pid }));

setTimeout(() => {
  process.exit(0);
}, 200);
