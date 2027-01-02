import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { Manager } from "../src/manager.ts";

test("parallel submissions reserve budget immediately, run in FIFO order, and release on failure", async () => {
  const manager = new Manager({ concurrency: 2, launches: 3, timeoutMinutes: 10 }, () => {});
  const order: string[] = [];
  const gate = Promise.withResolvers<string>();
  const ids = ["a", "b", "c"].map(name => manager.submit(name, undefined, async () => {
    order.push(name);
    if (name === "a") return gate.promise;
    if (name === "b") throw new Error("failed");
    return name;
  }));
  assert.deepEqual(ids, [1, 2, 3]);
  assert.deepEqual(manager.tasks.map(t => t.state), ["running", "running", "queued"]);
  const extra = () => manager.submit("d", undefined, async () => "d");
  assert.throws(extra, /limit reached/);
  await setImmediate();
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.deepEqual(await manager.collect(false), [{ taskId: 2, error: "failed", cancelled: false }, { taskId: 3, value: "c" }]);
  assert.equal(manager.outstanding, true);
  gate.resolve("ok");
  assert.deepEqual(await manager.collect(true), [{ taskId: 1, value: "ok" }]);
  assert.deepEqual(manager.tasks.map(t => t.state), ["completed", "failed", "completed"]);
  assert.throws(extra, /limit reached/);
  manager.newRequest();
  assert.equal(manager.tasks.length, 0);
  assert.equal(extra(), 4);
  assert.deepEqual(await manager.collect(true), [{ taskId: 4, value: "d" }]);
  manager.restore(await manager.snapshot());
  assert.deepEqual(manager.allTasks.map(t => t.taskId), [1, 2, 3, 4]);
  assert.deepEqual(manager.tasks.map(t => t.taskId), [4], "the menu still lists only this request after a steer");
});

test("profiles are captured at admission and restored without provider settings or invalid display text", async () => {
  const manager = new Manager({ concurrency: 1, launches: 2, timeoutMinutes: 10 }, () => {});
  const config = { model: "fixture/first", thinking: "off", baseUrl: "private" };
  manager.submit("test", undefined, async () => {}, config);
  config.model = "fixture/second";
  config.thinking = "high";
  manager.submit("review", undefined, async () => { throw new Error("failed"); }, config);
  config.thinking = "low";
  const expected = [{ model: "fixture/first", thinking: "off" }, { model: "fixture/second", thinking: "high" }];
  assert.equal(manager.tasks[1].state, "queued");
  assert.deepEqual(manager.tasks.map(task => task.profile), expected);
  await manager.collect(true);
  const snapshot = await manager.snapshot();
  assert.deepEqual(snapshot.tasks.map(task => task.profile), expected);
  manager.restore(JSON.parse(JSON.stringify(snapshot)));
  assert.deepEqual(manager.allTasks.map(task => task.profile), expected);
  assert.equal(manager.allTasks[1].state, "failed");
  for (const profile of [undefined, {}, { ...config, thinking: 1 }, { ...config, model: "\x1b[2J" }, { ...config, thinking: "high\n" }]) {
    manager.restore({ ...snapshot, tasks: snapshot.tasks.map(task => ({ ...task, profile })) });
    assert.deepEqual(manager.allTasks.map(task => task.profile), [undefined, undefined]);
  }
});

test("token accounting after the deadline cannot time out a finished worker or hold its slot", async t => {
  const timer = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => timer.signal);
  const manager = new Manager({ concurrency: 1, launches: 2, timeoutMinutes: 1 }, () => {});
  const usage = Promise.withResolvers<number>();
  manager.submit("first", t.signal, async (_, record) => {
    record(usage.promise.then(tokens => ({ tokens, cost: 0.123 })));
    return "answer";
  });
  manager.submit("next", t.signal, async () => "second answer");
  await setImmediate();
  timer.abort();
  assert.equal(manager.completed, 2);
  assert.deepEqual(await manager.collect(false), [{ taskId: 1, value: "answer" }, { taskId: 2, value: "second answer" }]);
  const saved = manager.snapshot();
  manager.restore(undefined); // /tree can move to a new branch before the scan finishes.
  usage.resolve(123);
  const snapshot = await saved;
  assert.equal(snapshot.completed, 2);
  assert.equal(snapshot.lastId, 2);
  assert.equal(snapshot.tasks[0].tokens, 123);
  assert.equal(snapshot.tasks[0].cost, 0.123);
  assert.deepEqual(manager.allTasks, []);
});

test("delivery charges notices and the final report once, independently of a delayed scan", async () => {
  const manager = new Manager({ concurrency: 1, launches: 1, timeoutMinutes: 1 }, () => {});
  const usage = Promise.withResolvers<{ workTokens: number }>();
  const id = manager.submit("check", undefined, async (_, record, report) => {
    report(undefined, { workTokens: 500 });
    record(usage.promise);
    return "answer";
  });
  manager.accountParent(id, 100);
  manager.accountParent(id, 10);
  await manager.wait();
  assert.equal(manager.tasks[0].estimatedContextSaved, undefined, "the report has not been collected");
  await manager.collect(false);
  assert.equal(manager.accountParent(id, 50), 340);
  const pending = manager.snapshot();
  usage.resolve({ workTokens: 500 });
  assert.equal((await pending).tasks[0].estimatedContextSaved, 340);
});

test("a late parent abort preserves a worker failure while accounting is pending", async () => {
  const manager = new Manager({ concurrency: 1, launches: 1, timeoutMinutes: 1 }, () => {});
  const usage = Promise.withResolvers<number>();
  manager.submit("failed", undefined, async (_, record) => {
    record(usage.promise.then(tokens => ({ tokens, cost: 0.456 })));
    throw new Error("worker diagnostic");
  });
  await setImmediate();
  assert.deepEqual(await manager.cancel("parent aborted"), [
    { taskId: 1, error: "worker diagnostic", cancelled: false },
  ]);
  usage.resolve(456);
  assert.partialDeepStrictEqual((await manager.snapshot()).tasks[0], { tokens: 456, cost: 0.456 });
});

test("cancelled queue entries never start, disabling stops running and pending tasks", async () => {
  const manager = new Manager({ concurrency: 1, launches: 8, timeoutMinutes: 10 }, () => {});
  const abort = new AbortController();
  const started: string[] = [];
  const run = (name: string, caller?: AbortSignal) => manager.submit(name, caller, async signal => {
    started.push(name);
    return new Promise<string>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  });
  run("running");
  run("queued", abort.signal);
  run("remaining");
  abort.abort(new Error("aborted"));
  await setImmediate();
  assert.deepEqual(await manager.collect(false), [{ taskId: 2, error: "aborted", cancelled: true, started: false }]);
  assert.deepEqual(await manager.cancel("disabled"), [
    { taskId: 1, error: "disabled", cancelled: true, started: true },
    { taskId: 3, error: "disabled", cancelled: true, started: false },
  ]);
  assert.deepEqual(started, ["running"]);
  assert.ok(manager.tasks.every(t => t.state === "cancelled"));
  assert.deepEqual([manager.failed, manager.cancelled], [0, 3]);
  assert.equal(manager.outstanding, false);
  assert.deepEqual(await manager.collect(true), []);
  manager.restore(await manager.snapshot());
  assert.deepEqual(manager.allTasks.map(t => t.name), ["running", "queued", "remaining"]);
  assert.deepEqual(manager.allTasks.map(t => t.startedAt), [0, undefined, undefined]);
  assert.ok(manager.allTasks.every(t => t.state === "cancelled"));
  assert.deepEqual([manager.failed, manager.cancelled], [0, 3]);
  assert.equal(manager.lastFinished?.taskId, 1);
});

test("a child that times out before the parent stops stays failed", async t => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal, { times: 1 });
  const manager = new Manager({ concurrency: 1, launches: 1, timeoutMinutes: 1 }, () => {});
  const cleanup = Promise.withResolvers<void>();
  manager.submit("slow", undefined, async signal => {
    await cleanup.promise;
    signal.throwIfAborted();
  });
  await setImmediate();
  deadline.abort(new Error("timed out"));
  const stopped = manager.cancel("Parent run aborted.");
  cleanup.resolve();
  assert.deepEqual(await stopped, [{ taskId: 1, error: "timed out", cancelled: false }]);
  assert.deepEqual([manager.failed, manager.cancelled], [1, 0]);
});

test("restoring incremental snapshots charges every reservation, not just the last delta", async () => {
  const limits = { concurrency: 1, launches: 3, timeoutMinutes: 1 };
  const original = new Manager(limits, () => {});
  original.submit("failed", undefined, async () => { throw new Error("failure"); });
  await original.collect(true);
  const first = await original.snapshot();
  const cancel = new AbortController();
  original.submit("running", undefined, async () => "done");
  original.submit("queued", cancel.signal, async () => assert.fail("cancelled before start"));
  cancel.abort();
  await original.collect(true);
  const last = await original.snapshot(1);
  assert.equal(last.tasks[1].elapsed, null);
  const restored = new Manager(limits, () => {});
  restored.restore(last, [first]);
  const submit = () => restored.submit("next", undefined, async () => "done");
  assert.throws(submit, /limit reached/);

  // Legacy snapshots have only the current request's task rows to go on.
  const legacy = last.tasks.map(task => ({ ...task, state: task.state === "cancelled" ? "failed" : task.state }));
  restored.restore({ completed: 1, failed: 2, tasks: [...first.tasks, ...legacy] });
  assert.throws(submit, /limit reached/);
  restored.restore(first);
  assert.equal(submit(), 2);
  assert.equal(submit(), 3);
  assert.throws(submit, /limit reached/);
  await restored.collect(true);
});

test("wrap-up is one-shot, preserves live calls and can finish normally across a steer", async t => {
  const update = t.mock.fn();
  const manager = new Manager({ concurrency: 1, launches: 1, timeoutMinutes: 1 }, update);
  const finish = Promise.withResolvers<string>();
  const id = manager.submit("wrap", t.signal, async (signal, _, __, _monitor, controls) => {
    // A request can arrive as soon as the running row is visible, before worker startup.
    assert.ok(controls.wrapUp.aborted);
    assert.ok(!signal.aborted);
    controls.toolStarted();
    return finish.promise;
  });
  assert.equal(manager.kill(id), false);
  assert.equal(manager.requestWrapUp(id), true);
  manager.newRequest();
  update.mock.resetCalls();
  assert.equal(manager.requestWrapUp(id), false);
  await setImmediate();
  assert.equal(manager.tasks[0].toolCalls, 1);
  assert.equal(update.mock.callCount(), 1, "one update for each tool start");
  finish.resolve("partial progress");
  assert.deepEqual(await manager.collect(true), [{ taskId: id, value: "partial progress" }]);
  assert.equal(manager.kill(id), false);
  const snapshot = await manager.snapshot();
  manager.restore(snapshot);
  assert.equal(manager.tasks[0].toolCalls, 1);
  assert.equal(manager.tasks[0].wrapRequested, true);
  manager.restore({ ...snapshot, tasks: [{ ...snapshot.tasks[0], toolCalls: -1 }] });
  assert.equal(manager.tasks[0].toolCalls, undefined);
  assert.equal(manager.submit("after steer", undefined, async () => "done"), 2);
  await manager.collect(true);
});

test("killing a requested child cancels it, tells the parent it failed, preserves siblings and admits the queued task", async t => {
  const manager = new Manager({ concurrency: 2, launches: 3, timeoutMinutes: 1 }, () => {});
  const stop = Promise.withResolvers<void>();
  const sibling = Promise.withResolvers<string>();
  const id = manager.submit("stop", t.signal, async (signal, _, __, _monitor, controls) => {
    controls.toolStarted();
    controls.wrapUp.addEventListener("abort", controls.toolStarted);
    signal.addEventListener("abort", () => stop.resolve());
    await stop.promise;
    return "too late";
  });
  manager.submit("keep", t.signal, () => sibling.promise);
  const queued = manager.submit("next", t.signal, async () => "started");
  await setImmediate();
  assert.equal(manager.requestWrapUp(queued), false);
  assert.equal(manager.kill(queued), false);
  assert.equal(manager.requestWrapUp(id), true);
  assert.equal(manager.tasks[0].toolCalls, 2);
  assert.equal(manager.kill(id), true);
  assert.equal(manager.kill(id), false);
  assert.equal(manager.tasks[2].state, "queued", "wait for worker teardown before reusing slot");
  await setImmediate();
  assert.equal(manager.tasks[1].state, "running");
  assert.equal(manager.tasks[1].wrapRequested, undefined);
  assert.deepEqual(await manager.collect(false), [
    { taskId: id, error: "Killed by user.", cancelled: false }, { taskId: queued, value: "started" },
  ]);
  sibling.resolve("unaffected");
  assert.deepEqual(await manager.collect(true), [{ taskId: 2, value: "unaffected" }]);
  manager.restore(await manager.snapshot());
  assert.deepEqual([manager.failed, manager.cancelled, manager.tasks[0].state], [0, 1, "cancelled"]);
  assert.equal(manager.tasks[0].killed, true);
  assert.equal(manager.tasks[0].toolCalls, 2);
  assert.equal(manager.tasks[1].toolCalls, 0);
});

test("steering refreshes the budget without losing active work or repeating results", async () => {
  const manager = new Manager({ concurrency: 1, launches: 1, timeoutMinutes: 10 }, () => {});
  const gate = Promise.withResolvers<string>();
  manager.submit("first", undefined, () => gate.promise);
  manager.newRequest();
  manager.submit("second", undefined, async () => "second");
  assert.deepEqual(manager.tasks.map(t => t.state), ["running", "queued"]);
  assert.throws(() => manager.submit("third", undefined, async () => "third"), /limit reached/);
  const waits = Promise.all([manager.collect(true), manager.collect(true)]);
  gate.resolve("first");
  assert.deepEqual((await waits).flat(), [{ taskId: 1, value: "first" }, { taskId: 2, value: "second" }]);
  assert.equal(manager.outstanding, false);
});

test("aborting one wait returns before children finish and leaves results for other collectors", async () => {
  const manager = new Manager({ concurrency: 2, launches: 2, timeoutMinutes: 10 }, () => {});
  const gate = Promise.withResolvers<void>();
  manager.submit("finished", undefined, async () => "done");
  manager.submit("running", undefined, async signal => {
    await gate.promise;
    return signal.aborted;
  });
  await setImmediate();
  assert.deepEqual(manager.tasks.map(t => t.state), ["completed", "running"]);

  const abort = new AbortController();
  const interrupted = manager.collect(true, abort.signal);
  const uninterrupted = manager.collect(true);
  abort.abort();
  assert.deepEqual(await Promise.race([interrupted, setImmediate("still waiting")]), []);
  assert.equal(manager.outstanding, true);

  const later = manager.collect(true);
  gate.resolve();
  assert.deepEqual((await Promise.all([uninterrupted, later])).flat(), [
    { taskId: 1, value: "done" }, { taskId: 2, value: false },
  ]);
  assert.equal(manager.outstanding, false);
  assert.deepEqual(await manager.collect(true), []);
});

test("a pre-aborted wait returns without waiting for a running child", async () => {
  const manager = new Manager({ concurrency: 1, launches: 1, timeoutMinutes: 10 }, () => {});
  const gate = Promise.withResolvers<string>();
  manager.submit("running", undefined, () => gate.promise);
  assert.deepEqual(await Promise.race([
    manager.collect(true, AbortSignal.abort()), setImmediate("still waiting"),
  ]), []);
  gate.resolve("done");
  assert.deepEqual(await manager.collect(true), [{ taskId: 1, value: "done" }]);
});

test("aborting as a wait settles does not claim its completed results", async () => {
  const manager = new Manager({ concurrency: 1, launches: 1, timeoutMinutes: 10 }, () => {});
  manager.submit("finished", undefined, async () => "done");
  await setImmediate();

  const abort = new AbortController();
  const interrupted = manager.collect(true, abort.signal);
  queueMicrotask(() => abort.abort());
  assert.deepEqual(await interrupted, []);
  assert.deepEqual(await manager.collect(false), [{ taskId: 1, value: "done" }]);
  assert.deepEqual(await manager.collect(true), []);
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
  let now = 1000;
  t.mock.method(process.hrtime, "bigint", () => BigInt(now) * 1_000_000n);
  const manager = new Manager({ concurrency: 1, launches: 3, timeoutMinutes: 7 }, () => {});
  manager.submit("running", undefined, signal =>
    new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  manager.submit("queued", undefined, async (signal, _, __, ___, controls) => {
    assert.equal(controls.deadline, now + 420_000);
    return signal.aborted;
  });
  now += 90_000;
  manager.configure({ ...manager.limits, timeoutMinutes: 2 });
  await Promise.resolve();
  assert.deepEqual(delays, [420_000]);
  timers[0].abort(new Error("timed out"));
  assert.deepEqual(await manager.collect(true), [{ taskId: 1, error: "timed out", cancelled: false }, { taskId: 2, value: false }]);
  manager.submit("new", undefined, async () => {});
  await manager.collect(true);
  assert.deepEqual(delays, [420_000, 420_000, 120_000]);
});

test("raising concurrency starts waiting jobs without another submission", async () => {
  const manager = new Manager({ concurrency: 1, launches: 2, timeoutMinutes: 10 }, () => {});
  const gate = Promise.withResolvers<string>();
  manager.submit("one", undefined, () => gate.promise);
  manager.submit("two", undefined, async () => "two");
  manager.configure({ concurrency: 2, launches: 2, timeoutMinutes: 10 });
  await setImmediate();
  assert.deepEqual(await manager.collect(false), [{ taskId: 2, value: "two" }]);
  gate.resolve("one");
  assert.deepEqual(await manager.collect(true), [{ taskId: 1, value: "one" }]);
});
