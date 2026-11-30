import { spawn } from "node:child_process";

const grandchild = spawn("sleep", ["30"], { stdio: "ignore" });
console.log(JSON.stringify({ childPid: grandchild.pid }));
setInterval(() => {}, 1000);
