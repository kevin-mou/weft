import { spawn } from "node:child_process";

// The grandchild ignores SIGTERM; the parent exits promptly on SIGTERM.
const grandchild = spawn(
  process.execPath,
  ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
  { stdio: "ignore" },
);

console.log(JSON.stringify({ grandchildPid: grandchild.pid }));

process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
