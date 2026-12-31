import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Manager } from "../src/manager.ts";
import { runChild } from "../src/runner.ts";
import { defaultStalls } from "../src/stall-settings.ts";
import {
  clearedCall, complete, directWorker, freezeCall, freezeTool, shellCall, waitForFile,
} from "./fixtures/delegation.ts";

for (const action of ["killed worker", "worker that exits with an error", "cancelled worker", "worker with an aborted parent",
  "timed out worker", "cancelled blocked worker", "cancelled blocked worker with a cleared environment"]) {
  test(`a ${action} stops its shell before reporting and frees the slot`,
      { timeout: 20000, skip: process.platform !== "linux" }, async t => {
    const { agent, work, ctx, config } = await directWorker(t, (res, model) => {
      complete(res, model, "", /blocked|error/.test(action) ?
        [action.endsWith("environment") ? clearedCall : shellCall, freezeCall] : [shellCall]);
      return true;
    });
    await writeFile(join(agent, "extensions", "freeze.ts"), action === "worker that exits with an error"
      ? freezeTool.replace(/Atomics\.wait.*/, "setTimeout(() => process.exit(1), 100);") : freezeTool);
    const edits = () => readFile(join(work, "edits"), "utf8").then(text => text.length);
    // Another child's shell must survive.
    const other = spawn("sleep", ["30"], { detached: true, stdio: "ignore", env: { ...process.env, PI_CHILD_RUN_ID: "other" } });
    const pids: number[] = [];
    t.after(() => {
      for (const pid of [other.pid!, ...pids]) try { process.kill(-pid, "SIGKILL"); } catch { /* already stopped */ }
    });
    const manager = new Manager<Awaited<ReturnType<typeof runChild>> | string>(
      { concurrency: 1, launches: 2, timeoutMinutes: action === "timed out worker" ? 0.1 : 1,
        stalls: { ...defaultStalls, enabled: false } }, () => {});
    const parent = new AbortController();
    let reported: number | undefined;
    const id = manager.submit("worker", AbortSignal.any([t.signal, parent.signal]), (...args) =>
      runChild({ emit() {} }, ctx, config, "do work", work, ...args).finally(async () => { reported = await edits(); }));
    manager.submit("queued", t.signal, async () => "slot reused");
    for (const file of ["pids", "tool", "leaf"]) pids.push(Number(await waitForFile(join(work, file), t.signal)));
    await waitForFile(join(work, "edits"), t.signal);
    if (action === "killed worker") process.kill(pids[0], "SIGKILL");
    else if (action === "worker with an aborted parent") parent.abort(new Error("Parent run aborted."));
    else if (action.startsWith("cancelled")) {
      if (action.includes("blocked")) await waitForFile(join(work, "frozen"), t.signal);
      await manager.cancelTask(id);
    }
    const [first, second] = await manager.collect(true);
    assert.ok("error" in first);
    assert.match(first.error, action === "killed worker" ? /Child exited with SIGKILL/
      : action === "worker with an aborted parent" ? /Parent run aborted/ : action === "timed out worker" ? /timeout/
      : action.startsWith("cancelled") ? /Stopped by parent/ : /Child exited with 1/);
    assert.deepEqual(second, { taskId: 2, value: "slot reused" });
    assert.ok(reported);
    await delay(300);
    assert.equal(await edits(), reported, "the shell kept writing after the report");
    pids.length = 0; // Stopped, so their PIDs can be reused before teardown.
    assert.equal(other.exitCode ?? other.signalCode, null);
  });
}
