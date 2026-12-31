import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Manager } from "../src/manager.ts";
import { runChild } from "../src/runner.ts";
import { defaultStalls } from "../src/stall-settings.ts";
import { monotonicMs } from "../src/stalls.ts";
import {
  clearedCall, complete, delegationFixture, directWorker, freezeCall, freezeTool, messageText, shellCall,
  waitForFile,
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

for (const timeout of [undefined, 1, 0]) {
  test(`child shell timeouts with commandTimeout=${timeout} let the worker continue`, { timeout: 30000 },
    t => checkCommandTimeout(t, timeout));
}

async function checkCommandTimeout(t: TestContext, commandTimeout: number | undefined) {
  // Exercise a real default timeout at 1s and an explicit shorter timeout otherwise.
  const steps = [
    ["bash", { command: "printf started >> result; sleep 5; printf late >> result", timeout: commandTimeout === 1 ? undefined : 1 }],
    ["bash", { command: "printf continued >> result" }],
    ["bash", { command: "printf explicit", timeout: 240 }],
  ] as const;
  let turn = 0;
  const { agent, work, requests, provider, print } = await delegationFixture(t, (res, model) => {
    if (model !== "worker") return false;
    const step = steps[turn++];
    if (!step) return false;
    const [name, args] = step;
    complete(res, model, "", [{ id: "step_" + turn, index: 0, type: "function",
      function: { name, arguments: JSON.stringify(args) } }]);
    return true;
  });
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { fixture: provider("models", "parent", "worker") } }));
  await writeFile(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "parent",
    defaultTools: ["+codemode"], retry: { enabled: false } }));
  await writeFile(join(agent, "pi-child.json"), JSON.stringify({ model: "fixture/worker", thinking: "off",
    stalls: { enabled: false, commandTimeout } }));
  // Observe effective arguments after execution without making the suite wait a minute.
  await writeFile(join(agent, "extensions", "observe.ts"), `
    import { appendFileSync } from "node:fs";
    export default function(pi) {
      pi.on("tool_result", ({ toolName, input }) => {
        if (toolName === "bash") appendFileSync("timeouts", input.timeout + "\\n");
      });
    }
  `);
  const { stderr } = await print(["--no-approve", "-p", "delegate"]);
  const workers = requests.filter(r => r.model === "worker");
  assert.equal(workers.length, 4, stderr);
  assert.match(messageText(workers[1].messages.at(-1).content), /Command timed out after 1 second/);
  const prompt = workers[0].messages.map(m => messageText(m.content)).join("\n");
  const addendum = prompt.match(/<addendum>\n(.*?)\n<\/addendum>/s)?.[1];
  assert.ok(addendum && addendum.length <= 410, prompt);
  assert.match(addendum, /Never delegate\..*Report blockers/);
  const seconds = commandTimeout ?? 60;
  assert.ok(addendum.includes(`Shell timeouts are in seconds (${seconds ? `default ${seconds}` : "no default"}).`));
  assert.equal(await readFile(join(work, "result"), "utf8"), "startedcontinued");
  assert.deepEqual((await readFile(join(work, "timeouts"), "utf8")).trim().split("\n"),
    ["1", String(seconds || undefined), "240"]);
  assert.match(messageText(requests.at(-1)!.messages.at(-1).content), /Child #1 completed:.*worker answer/s);
}

test("a timed-out command stops its `timeout` parts before the next step, but no other command's jobs",
    { timeout: 30000, skip: process.platform !== "linux" }, async t => {
  const job = (name: string) => `timeout 20 sh -c 'echo $$ > ${name}; while :; do echo x; sleep 0.02; done'`;
  const names = ["earlier", "parallel", "piped", "held"];
  const steps = [
    [{ command: job("earlier") + " > /dev/null 2>&1 &" }],
    // The last one's shell exits at once, but its job keeps the output open until the limit.
    [{ command: job("piped") + " | cat", timeout: 1 }, { command: job("parallel") + " > /dev/null 2>&1 & sleep 1.1" },
      { command: job("held") + " &", timeout: 1 }],
  ];
  const alive: string[] = [];
  const pids: number[] = [];
  const { work, requests, ctx, config } = await directWorker(t, (res, model) => {
    const step = steps[requests.length - 1];
    if (!step) {
      for (const name of names) {
        const pid = readFileSync(join(work, name), "utf8").trim();
        const { stdout } = spawnSync("ps", ["-o", "stat=", "-p", pid], { encoding: "utf8" });
        if (!stdout.trim() || stdout.startsWith("Z")) continue;
        alive.push(name);
        pids.push(Number(pid));
      }
      return false;
    }
    complete(res, model, "", step.map((args, index) => ({ id: `call_${requests.length}_${index}`, index, type: "function",
      function: { name: "bash", arguments: JSON.stringify(args) } })));
    return true;
  });
  t.after(() => {
    for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch { /* already stopped */ }
  });
  await runChild({ emit() {} }, ctx, config, "do work", work, t.signal, () => {}, () => {}, undefined,
    { deadline: monotonicMs() + 60_000, commandTimeout: 60, wrapUp: t.signal, toolStarted() {} });
  const results = requests.at(-1)!.messages.map(m => messageText(m.content)).join("\n");
  assert.equal(results.match(/Command timed out after 1 second/g)?.length, 2, results);
  assert.deepEqual(alive, ["earlier", "parallel"]);
});
