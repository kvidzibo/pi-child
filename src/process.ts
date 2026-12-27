import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import { join } from "node:path";
import { onExit as onParentExit } from "signal-exit";

const { stopShells } = createRequire(import.meta.url)("./shells.cjs") as {
  stopShells(id: string, worker?: number, keep?: number): void;
};
const windows = process.platform === "win32";
const drainMs = 1000;
export const answerFd = 4;
const lifelineFd = 5;

export async function spawnTask(file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  // Keep the group addressable even if the direct child exits before its descendants.
  // The guard's answer pipe is independent of both inherited stdout and
  // the control IPC channel, which can disconnect before the turn finishes.
  // Nothing uses the lifeline: it closes only when this process is done with
  // the worker or dies, even from SIGKILL. Windows already ends the worker
  // through libuv's job object.
  const runId = randomUUID();
  const child = spawn(file, args, {
    ...options, detached: !windows, windowsHide: true, stdio: ["pipe", "pipe", "pipe", "ipc", "pipe", "pipe"],
    env: { ...options.env, PI_CHILD_ANSWER_FD: String(answerFd),
      PI_CHILD_LIFELINE_FD: windows ? undefined : String(lifelineFd), PI_CHILD_RUN_ID: runId },
  });
  // Node can return without pipes and emit an error on the next tick.
  // once rejects on that error; only a successful spawn has usable stdio.
  try {
    await once(child, "spawn");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "EMFILE" || code === "ENFILE") {
      throw new Error(`Cannot start child: too many open files (${code}). Close unused files or raise the file limit.`,
        { cause: error });
    }
    throw error;
  }
  return Object.assign(child as ChildProcessWithoutNullStreams, { runId });
}

export function waitForTask(child: Awaited<ReturnType<typeof spawnTask>>, signal: AbortSignal) {
  return new Promise<{ code: number | null; termination: NodeJS.Signals | null }>((resolve, reject) => {
    let exited = false, stopping = false, settled = false;
    // Detached groups no longer receive terminal Ctrl+C along with the parent.
    const untrack = windows ? undefined : onParentExit(killAll);
    let drain: NodeJS.Timeout | undefined, force: NodeJS.Timeout | undefined;

    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      untrack?.();
      clearTimeout(drain);
      clearTimeout(force);
      signal.removeEventListener("abort", stop);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdio[answerFd]?.destroy();
      (child.stdio as (Socket | undefined)[])[lifelineFd]?.destroy();
      child.unref();
      if (signal.aborted) reject(signal.reason);
      else if (error) reject(error);
      else resolve({ code: child.exitCode, termination: child.signalCode });
    }

    function killGroup(termination: NodeJS.Signals) {
      if (!child.pid) return;
      if (exited) {
        // The PID stays reserved while its group has members. If a process has it now, it was reused.
        try { process.kill(child.pid, 0); return; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return; }
      }
      try { process.kill(-child.pid, termination); }
      catch { if (!exited) child.kill(termination); }
    }

    function killAll() {
      // Pi stops its shells before it exits on TERM (143). Leave a successful worker's background jobs alone.
      if (child.exitCode !== 0 && child.exitCode !== 143) stopShells(child.runId, exited ? undefined : child.pid);
      killGroup("SIGKILL");
    }

    function forceStop() {
      if (settled) return;
      if (!windows) killAll();
      else if (!exited) child.kill("SIGKILL");
      finish();
    }

    function stop() {
      if (stopping || settled) return;
      stopping = true;
      if (windows && child.pid && !exited) {
        // taskkill can walk the tree only while the root PID still exists.
        const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
        force = setTimeout(forceStop, drainMs);
        execFile(taskkill, ["/F", "/T", "/PID", String(child.pid)], { timeout: drainMs, windowsHide: true }, forceStop);
      } else if (!windows && !exited) {
        // Pi handles TERM to clean up shell jobs that it put in separate groups.
        killGroup("SIGTERM");
        force = setTimeout(forceStop, 3000);
      } else {
        forceStop();
      }
    }

    function onExit() {
      exited = true;
      if (stopping) {
        // Pi's grace period is over; don't wait for EOF or interrupt taskkill.
        if (!windows) forceStop();
      } else {
        // A nonzero or signaled exit can leave helpers with independent stdio.
        // Kill them now, but still drain the worker's buffered diagnostics.
        if (!windows && child.exitCode !== 0) killAll();
        // Use a hard deadline, not an idle timer: a descendant may keep writing.
        drain = setTimeout(forceStop, drainMs);
      }
    }

    function onClose() {
      if (!stopping) finish();
    }

    child.once("error", finish);
    child.once("exit", onExit);
    child.once("close", onClose);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
}
