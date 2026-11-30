const [pgidArg, deadlineArg] = process.argv.slice(2);
const pgid = Number(pgidArg);
const deadlineMs = Number(deadlineArg);

if (!Number.isFinite(pgid) || !Number.isFinite(deadlineMs)) {
  process.exit(2);
}

setTimeout(() => {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // Group already gone.
  }
  process.exit(0);
}, deadlineMs);
