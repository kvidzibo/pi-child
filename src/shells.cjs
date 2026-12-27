// Pi starts each shell command in its own process group and stops it on TERM.
// Use this when the worker is dead or too blocked to do that.
const { execFileSync } = require("node:child_process");
const { existsSync, readdirSync, readFileSync } = require("node:fs");

const linux = existsSync("/proc/self/environ");

// Signal groups, so that no member can escape by forking. Return how many were found.
function killGroups(id, worker, keep) {
  let found = 0;
  function kill(pid, group, state) {
    if (state.startsWith("Z") || group === keep) return;
    // A group outside this PID namespace reads as 0, which would signal our own.
    process.kill(group > 1 ? -group : pid, "SIGKILL");
    found++;
  }
  if (linux) {
    // The inherited run ID survives the worker's death and identifies a process whatever its PID.
    for (const pid of readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number)) {
      try {
        if (!readFileSync(`/proc/${pid}/environ`).includes("PI_CHILD_RUN_ID=" + id)) continue;
        const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
        const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        kill(pid, Number(group), state);
      } catch { /* Exited, or belongs to another user. */ }
    }
  } else if (worker) {
    // Elsewhere only the process tree links them, and only while the worker lives.
    const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat="], { encoding: "utf8", timeout: 1000 })
      .trim().split("\n").map(line => line.trim().split(/\s+/));
    const tree = new Set([String(worker)]);
    for (const pid of tree) for (const row of rows) if (row[1] === pid) tree.add(row[0]);
    for (const [pid, , group, state] of rows) {
      if (tree.has(pid)) try { kill(Number(pid), Number(group), state); } catch { /* Exited. */ }
    }
  }
  return found;
}

// Block until the processes are gone, so none can write after the result is reported.
// `worker` must be undefined once it has been reaped; `keep` is a group to leave alone.
exports.stopShells = function stopShells(id, worker, keep) {
  const deadline = performance.now() + 1000;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  try {
    // A process can be missed while it is starting, so require two clear passes.
    for (let clear = 0; clear < 2 && performance.now() < deadline;) {
      clear = killGroups(id, worker, keep) ? 0 : clear + 1;
      if (clear < 2) Atomics.wait(pause, 0, 0, 10);
    }
  } catch { /* No descriptors, or no ps. The caller still kills the worker's group. */ }
};
