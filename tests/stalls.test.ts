import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { defaults } from "../src/config.ts";
import { Manager } from "../src/manager.ts";
import { defaultStalls } from "../src/stall-settings.ts";
import { StallMonitor, toolLabel } from "../src/stalls.ts";

function clock(t: TestContext) {
  let now = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => now);
  return (seconds: number) => {
    now += seconds * 1000;
    t.mock.timers.tick(seconds * 1000);
  };
}

const limits = { concurrency: 2, launches: 4, timeoutMinutes: 30 };

test("startup warns at 30s, expires once at 60s and disarms on activity or cancellation", t => {
  const tick = clock(t);
  let warning = false;
  let expired = 0;
  const monitor = new StallMonitor(defaultStalls, 0, 30, activity => { warning = activity.warning; });
  const expire = () => { expired++; };
  monitor.begin(false, expire);
  tick(29);
  assert.equal(warning, false);
  tick(1);
  assert.equal(warning, true);
  tick(29);
  assert.equal(expired, 0);
  tick(1);
  assert.equal(expired, 1);
  monitor.begin(true, expire);
  assert.equal(warning, false);
  tick(59);
  monitor.event({ type: "model" });
  tick(2);
  monitor.event({ type: "model-end" });
  tick(60);
  assert.equal(expired, 1, "between turns is not startup");
  monitor.begin(true, expire);
  monitor.event({ type: "tool", id: "first" });
  tick(60);
  monitor.stop();
  const cancelled = new StallMonitor(defaultStalls, performance.now(), 30, () => {});
  cancelled.begin(false, expire);
  cancelled.stop();
  tick(60);
  assert.equal(expired, 1);
});

test("a wait returns notices and finished siblings exactly once, never claims an active child", async t => {
  const tick = clock(t);
  const manager = new Manager(limits, () => {});
  const gate = Promise.withResolvers<string>();
  manager.submit("done", undefined, async () => "answer");
  manager.submit("slow", undefined, async () => gate.promise);
  await setImmediate();
  const task = manager.tasks[1];
  const monitor = task.monitor!;
  monitor.event({ type: "tool", id: "one", label: "bash (find …)" });
  tick(59);
  assert.equal(task.activity?.warning, false);
  tick(1);
  assert.equal(task.activity?.warning, true);
  assert.equal(monitor.hasNotice, false);
  const wait = manager.collect(true);
  tick(120);
  assert.equal(monitor.hasNotice, true);
  const batch = await wait;
  assert.deepEqual(batch[0], { taskId: 1, value: "answer" });
  assert.match(JSON.stringify(batch[1]), /bash \(find …\).*180s/);
  assert.equal(manager.outstanding, true);
  assert.deepEqual(await manager.collect(false), []);
  tick(120);
  assert.match(JSON.stringify(await manager.collect(false)), /still slow/);
  monitor.event({ type: "tool-end", id: "one" });
  assert.match(JSON.stringify(await manager.collect(false)), /activity resumed/);
  gate.resolve("completed");
  assert.deepEqual(await manager.collect(true), [{ taskId: 2, value: "completed" }]);
  tick(900);
  assert.equal(monitor.hasNotice, false);
  assert.equal(task.activity, undefined);
});

test("a slow tool escalates before the default deadline", async t => {
  const tick = clock(t);
  const manager = new Manager(defaults, () => {});
  const gate = Promise.withResolvers<void>();
  manager.submit("slow", undefined, () => gate.promise);
  await setImmediate();
  tick(5);
  manager.tasks[0].monitor!.event({ type: "tool", id: "a", label: "bash" });
  tick(180);
  assert.match(JSON.stringify(await manager.collect(false)), /"slow: Tool: bash \(180s\)/);
  tick(119);
  assert.deepEqual(await manager.collect(false), []);
  tick(1);
  assert.match(JSON.stringify(await manager.collect(false)), /still slow: Tool: bash \(300s\).*295s left/);
  gate.resolve();
  await manager.collect(true);
});

test("runtime notices still report a slow tool when the deadline precedes escalation", async t => {
  const tick = clock(t);
  const manager = new Manager({ ...defaults, timeoutMinutes: 5 }, () => {});
  const gate = Promise.withResolvers<void>();
  manager.submit("slow", undefined, () => gate.promise);
  await setImmediate();
  tick(5);
  manager.tasks[0].monitor!.event({ type: "tool", id: "a", label: "bash" });
  tick(180);
  await manager.collect(false);
  tick(55);
  assert.match(JSON.stringify(await manager.collect(false)), /80% of timeout reached: Tool: bash \(235s\)/);
  tick(30);
  assert.match(JSON.stringify(await manager.collect(false)), /90% of timeout reached: Tool: bash \(265s\)/);
  gate.resolve();
  await manager.collect(true);
});

test("deferred delivery drops stale warnings, coalesces runtime and phase, preserves overlapping calls", async t => {
  const tick = clock(t);
  const manager = new Manager({ ...limits, timeoutMinutes: 10 }, () => {});
  const gate = Promise.withResolvers<void>();
  manager.submit("slow", undefined, () => gate.promise);
  await setImmediate();
  const task = manager.tasks[0];
  const monitor = task.monitor!;
  monitor.event({ type: "tool", id: "a", label: "one" });
  tick(180);
  assert.ok(monitor.hasNotice);
  monitor.event({ type: "tool-end", id: "a" });
  assert.equal(monitor.hasNotice, false);
  tick(120);
  monitor.event({ type: "tool", id: "b", label: "two" });
  assert.equal(task.activity?.warning, true, "50% runtime UI threshold");
  tick(10);
  monitor.event({ type: "tool", id: "c", label: "three" });
  monitor.event({ type: "tool-end", id: "c" });
  tick(170);
  const batch = await manager.collect(false);
  assert.equal(batch.length, 1);
  assert.match(JSON.stringify(batch), /80%.*two.*180s.*2 tools/);
  tick(60);
  assert.match(JSON.stringify(await manager.collect(false)), /90%/);
  gate.resolve();
  await manager.collect(true);
});

test("retry does not renew the deadline or change the submitted settings, even across queueing", async t => {
  const tick = clock(t);
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const manager = new Manager({ ...limits, concurrency: 1 }, () => {});
  const gate = Promise.withResolvers<void>();
  manager.submit("slot", undefined, () => gate.promise);
  manager.submit("queued", undefined, async (signal, _, __, monitor, controls) => {
    assert.equal(controls.commandTimeout, 60);
    monitor!.begin(false);
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve()));
  });
  manager.configure({ ...limits, concurrency: 1, timeoutMinutes: 1, stalls: { ...defaultStalls, enabled: false, commandTimeout: 0 } });
  tick(400);
  gate.resolve();
  await setImmediate();
  const task = manager.tasks[1];
  const monitor = task.monitor!;
  assert.equal(task.activity?.timeoutMinutes, 30);
  monitor.event({ type: "model" });
  tick(120);
  monitor.begin(true);
  monitor.event({ type: "model" });
  tick(60);
  assert.match(monitor.take()!, /Model retry.*1620s/);
  deadline.abort(new DOMException("Deadline", "TimeoutError"));
  const results = await manager.collect(true);
  assert.match(JSON.stringify(results), /Deadline.*Model retry/);
  assert.equal(timeout.mock.callCount(), 2);
  timeout.mock.restore(); // The next submission needs a fresh signal, not the expired one.
  manager.submit("new", undefined, async (_, __, ___, monitor, controls) => {
    assert.equal(monitor, undefined);
    return controls.commandTimeout;
  });
  assert.deepEqual(await manager.collect(true), [{ taskId: 3, value: 0 }]);
});

test("a targeted stop joins only that task, and parent abort discards pending notices", async t => {
  const tick = clock(t);
  const manager = new Manager(limits, () => {});
  for (const name of ["one", "two", "queued"]) manager.submit(name, undefined, async (signal, _, __, monitor) => {
    monitor!.event({ type: "tool", id: name, label: "bash" });
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve()));
  });
  await setImmediate();
  await manager.cancelTask(1);
  assert.match(JSON.stringify(await manager.collect(false)), /Stopped by parent/);
  assert.deepEqual(manager.tasks.map(t => t.state), ["cancelled", "running", "running"]);
  await assert.rejects(manager.cancelTask(1), /No active child/);
  tick(180);
  assert.ok(manager.tasks[1].monitor?.hasNotice);
  assert.deepEqual((await manager.cancel("aborted")).map(result => "cancelled" in result && result.cancelled), [true, true]);
  assert.equal(manager.outstanding, false);
});

test("no stream, command arguments, or unrecognized program names appear in summaries", () => {
  assert.equal(toolLabel("bash", { command: "  curl -u user:password https://example.com" }), "bash (curl …)");
  assert.equal(toolLabel("bash", { command: "SECRET=abcd command" }), "bash");
  assert.equal(toolLabel("write\nsecret", {}), "custom");
});

test("opt-outs preserve UI activity without waking the parent", async t => {
  const tick = clock(t);
  const manager = new Manager({ ...limits, stalls: { ...defaultStalls, notifyParent: false, retry: false } }, () => {});
  const gate = Promise.withResolvers<void>();
  manager.submit("quiet", undefined, () => gate.promise);
  await setImmediate();
  const task = manager.tasks[0];
  task.monitor!.event({ type: "model" });
  tick(1500);
  assert.equal(task.activity?.warning, true);
  assert.deepEqual(await manager.collect(false), []);
  gate.resolve();
  await manager.collect(true);
});
