import assert from "node:assert/strict";
import test from "node:test";
import { Manager } from "../src/manager.ts";

test("parallel submissions reserve budget immediately, run in FIFO order, and release on failure", async () => {
  const manager = new Manager({ concurrency: 2, launches: 3, timeoutMinutes: 10 }, () => {});
  const order: string[] = [];
  const gate = Promise.withResolvers<string>();
  const tasks = ["a", "b", "c"].map(name => manager.submit(name, undefined, async () => {
    order.push(name);
    if (name === "a") return gate.promise;
    if (name === "b") throw new Error("failed");
    return name;
  }));
  assert.deepEqual(manager.tasks.map(t => t.state), ["running", "running", "queued"]);
  const done = Promise.allSettled(tasks);
  await assert.rejects(manager.submit("d", undefined, async () => "d"), /limit reached/);
  gate.resolve("ok");
  await done;
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.deepEqual(manager.tasks.map(t => t.state), ["completed", "failed", "completed"]);
  await assert.rejects(manager.submit("d", undefined, async () => "d"), /limit reached/);
  manager.newRequest();
  assert.deepEqual(manager.tasks, []);
  assert.equal(await manager.submit("new", undefined, async () => "new"), "new");
});

test("cancelled queue entries never start, disabling stops running and pending tasks", async () => {
  const manager = new Manager({ concurrency: 1, launches: 8, timeoutMinutes: 10 }, () => {});
  const abort = new AbortController();
  const started: string[] = [];
  const run = (name: string, caller?: AbortSignal) => manager.submit(name, caller, async signal => {
    started.push(name);
    return new Promise<string>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  });
  const active = run("running");
  const queued = run("queued", abort.signal);
  const remaining = run("remaining");
  abort.abort();
  await assert.rejects(queued, /abort/i);
  manager.stop();
  await assert.rejects(active, /disabled/);
  await assert.rejects(remaining, /disabled/);
  assert.deepEqual(started, ["running"]);
  assert.ok(manager.tasks.every(t => t.state === "failed"));
});

test("each child gets its submitted timeout only when execution starts", async t => {
  const timers: AbortController[] = [];
  const delays: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    delays.push(ms);
    const timer = new AbortController();
    timers.push(timer);
    return timer.signal;
  });
  const manager = new Manager({ concurrency: 1, launches: 3, timeoutMinutes: 7 }, () => {});
  const first = manager.submit("running", undefined, signal =>
    new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  const second = manager.submit("queued", undefined, async signal => signal.aborted);
  manager.configure({ ...manager.limits, timeoutMinutes: 2 });
  await Promise.resolve();
  assert.deepEqual(delays, [420_000]);
  timers[0].abort(new Error("timed out"));
  await assert.rejects(first, /timed out/);
  assert.equal(await second, false);
  await manager.submit("new", undefined, async () => {});
  assert.deepEqual(delays, [420_000, 420_000, 120_000]);
});

test("raising concurrency starts waiting jobs without another submission", async () => {
  const manager = new Manager({ concurrency: 1, launches: 2, timeoutMinutes: 10 }, () => {});
  const gate = Promise.withResolvers<string>();
  const first = manager.submit("one", undefined, () => gate.promise);
  const second = manager.submit("two", undefined, async () => "two");
  manager.configure({ concurrency: 2, launches: 2, timeoutMinutes: 10 });
  assert.equal(await second, "two");
  gate.resolve("one");
  await first;
});
