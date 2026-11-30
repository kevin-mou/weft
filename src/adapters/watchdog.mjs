import { rmSync } from "node:fs";

const [pgidArg, deadlineArg, cleanupDir] = process.argv.slice(2);
const pgid = Number(pgidArg);
const deadline = Number(deadlineArg);
const acknowledge = process.env.WEFT_WATCHDOG_ACK === "1";

if (!Number.isSafeInteger(pgid) || pgid <= 1 || !Number.isSafeInteger(deadline) || deadline < 0) {
  process.exit(2);
}

setTimeout(() => {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // Group already gone.
  }
  if (cleanupDir) rmSync(cleanupDir, { recursive: true, force: true });
}, acknowledge ? Math.max(0, deadline - Date.now()) : deadline);

if (acknowledge) {
  // The gate can only open after this script has armed the deadline.
  process.stdout.on("error", () => {});
  process.stdout.write("ready\n");
}
