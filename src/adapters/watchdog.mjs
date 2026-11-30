import { rmSync } from "node:fs";

const [pgidArg, deadlineArg, parentPidArg, cleanupDir] = process.argv.slice(2);
const pgid = Number(pgidArg);
const deadline = Number(deadlineArg);
const parentPid = Number(parentPidArg);
const acknowledge = process.env.WEFT_WATCHDOG_ACK === "1";

if (
  !Number.isSafeInteger(pgid) || pgid <= 1 ||
  !Number.isSafeInteger(deadline) || deadline < 0 ||
  !Number.isSafeInteger(parentPid) || parentPid <= 1
) {
  process.exit(2);
}

const gone = (error) => Boolean(error && error.code === "ESRCH");

function groupGone() {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    return gone(error);
  }
}

function parentGone() {
  try {
    process.kill(parentPid, 0);
    return false;
  } catch (error) {
    return gone(error);
  }
}

let finished = false;

const cleanup = () => {
  if (!cleanupDir) return;
  try {
    rmSync(cleanupDir, { recursive: true, force: true });
  } catch {
    // Cleanup is best effort; the watchdog must still exit.
  }
};

const finish = () => {
  if (finished) return;
  finished = true;
  clearTimeout(deadlineTimer);
  clearInterval(livenessTimer);
  cleanup();
  process.exit(0);
};

const deadlineTimer = setTimeout(() => {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // Group already gone.
  }
  finish();
}, acknowledge ? Math.max(0, deadline - Date.now()) : deadline);

// Only an orphaned watchdog removes the review directory: while the parent is
// alive it may still read result.json from that directory.
const livenessTimer = setInterval(() => {
  if (parentGone() && groupGone()) finish();
}, 250);

if (acknowledge) {
  // The gate can only open after this script has armed the deadline.
  process.stdout.on("error", () => {});
  process.stdout.write("ready\n");
}
