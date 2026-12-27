// Runs in a thread, because a synchronous tool can block the worker's own event loop.
const { Socket } = require("node:net");
const { workerData: { fd, deadline, state } } = require("node:worker_threads");
const { stopShells } = require("./shells.cjs");

const lifeline = new Socket({ fd, readable: true, writable: false });
lifeline.on("error", () => {}); // Always followed by close.
lifeline.once("close", () => {
  state[0] = 1;
  // The parent started this worker in its own process group.
  const kill = () => {
    stopShells(process.env.PI_CHILD_RUN_ID, process.pid, process.pid);
    process.kill(0, "SIGKILL");
  };
  // Before Pi handles TERM, it would end the worker but leave stubborn helpers.
  if (!state[1]) return kill();
  // Pi handles TERM to clean up shell jobs that it put in separate groups.
  const remaining = deadline - Number(process.hrtime.bigint() / 1_000_000n);
  setTimeout(kill, Math.max(100, Math.min(3000, remaining)));
  process.kill(0, "SIGTERM");
});
lifeline.resume();
