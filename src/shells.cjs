// Pi starts each shell command in its own process group and stops only that group on TERM.
// Use this to stop everything else the worker started, or when it is dead or too blocked to act.
// Also use it after a command's time limit, because GNU `timeout` leaves the command's group.
const { execFileSync } = require("node:child_process");
const { readdirSync, readFileSync } = require("node:fs");

const { kill } = process; // Before stopSessions replaces it.
let status;
try { status = readFileSync("/proc/self/status", "utf8"); } catch { /* No procfs. */ }

function readStat(pid) {
  const text = readFileSync(`/proc/${pid}/stat`, "latin1");
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return { pid, state: fields[0], ppid: Number(fields[1]), group: Number(fields[2]), session: Number(fields[3]), started: fields[19] };
}

function listProcesses(id) {
  if (!status) {
    return execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat="], { encoding: "utf8", timeout: 1000 })
      .trim().split("\n").map(line => {
        const [pid, ppid, group, state] = line.trim().split(/\s+/);
        return { pid: Number(pid), ppid: Number(ppid), group: Number(group), state };
      });
  }
  // A procfs from an outer PID namespace lists several PIDs here. We must not signal its numbers.
  if (/^NSpid:\t\d+\t/m.test(status)) return [];
  const processes = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const entry = readStat(Number(name));
      processes.push(entry);
      // The inherited run ID still links a process once its worker is dead.
      if (id) entry.tagged = readFileSync(`/proc/${name}/environ`).includes("PI_CHILD_RUN_ID=" + id);
    } catch { /* Exited, or belongs to another user. */ }
  }
  return processes;
}

function findRun(id, worker) {
  const processes = listProcesses(id);
  // Also follow the tree, because a command can clear its environment.
  const found = new Set(processes.filter(p => p.tagged || p.pid === worker));
  for (const parent of found) for (const p of processes) if (p.ppid === parent.pid) found.add(p);
  return found;
}

// Signal groups, so that no member can escape by forking. Return how many processes were found.
function killGroups(found, keep) {
  let count = 0;
  for (const { pid, state, group, started } of found) {
    if (group === keep) continue;
    try {
      if (status) {
        // Skip a PID that was reused since the scan.
        const now = readStat(pid);
        if (now.started !== started || now.group !== group) { count++; continue; }
      }
      // A group outside this PID namespace reads as 0, which would signal our own.
      kill.call(process, group > 1 ? -group : pid, "SIGKILL");
      // Don't wait for a zombie, but its other threads may have needed the signal.
      if (!state.startsWith("Z")) count++;
    } catch { /* Exited, or belongs to another user. */ }
  }
  return count;
}

// Block until the processes are gone, so none can write after the result is reported.
function stopAll(find, keep) {
  const deadline = performance.now() + 1000;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  try {
    // A process can be missed while it is starting, so require two clear passes.
    for (let clear = 0; clear < 2 && performance.now() < deadline;) {
      clear = killGroups(find(), keep) ? 0 : clear + 1;
      if (clear < 2) Atomics.wait(pause, 0, 0, 10);
    }
  } catch { /* No descriptors, or no ps. The caller still kills the main group. */ }
}

// `worker` must be undefined once it has been reaped; `keep` is a group to leave alone.
exports.stopShells = (id, worker, keep) => stopAll(() => findRun(id, worker), keep);

// Pi starts each command in its own session, and doesn't tell extensions its PID. So whenever Pi kills
// a command's group, also stop the rest of its session. Other commands and their jobs have other sessions.
exports.stopSessions = function stopSessions() {
  if (!status || process.kill !== kill) return; // Without procfs, session IDs aren't reliable.
  process.kill = function (pid, signal) {
    try { return kill.call(process, pid, signal); }
    finally {
      if (pid < -1 && signal === "SIGKILL") stopAll(() => listProcesses().filter(p => p.session === -pid));
    }
  };
};
